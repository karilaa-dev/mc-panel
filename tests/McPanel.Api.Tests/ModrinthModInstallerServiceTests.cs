using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Hubs;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Tests;

public sealed class ModrinthModInstallerServiceTests : IDisposable
{
    private readonly string _root = Path.Combine(
        Path.GetTempPath(), $"mcpanel-modrinth-installer-tests-{Guid.NewGuid():N}");

    [Fact]
    public async Task Selected_required_dependencies_are_verified_and_installed_with_the_mod()
    {
        var (options, paths) = TestSupport.CreatePaths(_root);
        var (stateFactory, consoleFactory, serverId) = await TestSupport.CreateServerDatabasesAsync(
            paths, ServerKind.Fabric, "1.21.1", "Dependency install");

        var mainBytes = Encoding.UTF8.GetBytes("verified main mod");
        var dependencyBytes = Encoding.UTF8.GetBytes("verified dependency");
        var secondMainBytes = Encoding.UTF8.GetBytes("verified second main mod");
        var newerDependencyBytes = Encoding.UTF8.GetBytes("different dependency version");
        var handler = new ModrinthHandler(
            mainBytes, dependencyBytes, secondMainBytes, newerDependencyBytes);
        var downloads = new ValidatedDownloadClient(new StubHttpClientFactory(handler));
        var modrinth = new ModrinthService(downloads, paths, stateFactory);

        var (provider, queue, console) = TestSupport.CreateQueueAndConsole(stateFactory, consoleFactory, options);
        await using var _ = provider;
        var installer = new ModrinthModInstallerService(
            paths, modrinth, downloads, queue, new AsyncKeyedLock(), stateFactory,
            new FixedProcessStatus(), console, new ModMetadataService(paths, stateFactory, Options.Create(options)));

        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueAsync(
                serverId,
                new InstallModrinthModRequest(
                    "main-project", "main-version", ["dependency-project"]),
                CancellationToken.None);
            var completed = await WaitForJobAsync(queue, job.Id);

            Assert.Equal(JobState.Completed, completed.State);
            Assert.Equal(mainBytes, await File.ReadAllBytesAsync(
                Path.Combine(paths.Instance(serverId), "mods", "main.jar")));
            Assert.Equal(dependencyBytes, await File.ReadAllBytesAsync(
                Path.Combine(paths.Instance(serverId), "mods", "dependency.jar")));

            var skipped = new InstallModrinthModRequest("second-main-project", "second-main-version", []);
            var review = await installer.PreviewInstallAsync(serverId,false,skipped.ProjectId,skipped.VersionId,[],false,default);
            Assert.True(review.Plan!.NeedsOverride);
            Assert.Contains(review.Plan.Files,x => x.Action == "Skip" && x.Warning!.Contains("newer-dependency-version"));
            var unconfirmed = await installer.QueueAsync(serverId,skipped,default);
            var refused = await WaitForJobAsync(queue,unconfirmed.Id);
            Assert.Equal("MISSING_REQUIREMENTS",refused.ErrorCode);
            Assert.False(File.Exists(Path.Combine(paths.Instance(serverId),"mods","second-main.jar")));
            var stale = await installer.QueueAsync(serverId,skipped with { PlanRevision = "stale", AllowMissingRequirements = true },default);
            Assert.Equal("INSTALL_PLAN_CHANGED",(await WaitForJobAsync(queue,stale.Id)).ErrorCode);
            var secondJob = await installer.QueueAsync(serverId,
                skipped with { PlanRevision = review.Plan.Revision, AllowMissingRequirements = true },CancellationToken.None);
            var secondCompleted = await WaitForJobAsync(queue, secondJob.Id);

            Assert.Equal(JobState.Completed, secondCompleted.State);
            Assert.Equal(secondMainBytes, await File.ReadAllBytesAsync(
                Path.Combine(paths.Instance(serverId), "mods", "second-main.jar")));
            Assert.Equal(dependencyBytes, await File.ReadAllBytesAsync(
                Path.Combine(paths.Instance(serverId), "mods", "dependency.jar")));
            Assert.False(File.Exists(Path.Combine(
                paths.Instance(serverId), "mods", "newer-dependency.jar")));
            Assert.DoesNotContain(
                "/data/dependency-project/newer-dependency.jar",
                handler.DownloadedPaths);

            var conflictingJob = await installer.QueueAsync(
                serverId,
                new InstallModrinthModRequest(
                    "second-main-project", "second-main-version", ["dependency-project"]),
                CancellationToken.None);
            var conflict = await WaitForJobAsync(queue, conflictingJob.Id);

            Assert.Equal(JobState.Failed, conflict.State);
            Assert.Contains("already installed", conflict.Error, StringComparison.OrdinalIgnoreCase);
            Assert.Equal("PROJECT_ALREADY_INSTALLED", conflict.ErrorCode);
            Assert.Equal("dependency-version", Assert.Single(conflict.Replacements!).Reason);
            Assert.DoesNotContain(
                "/data/dependency-project/newer-dependency.jar",
                handler.DownloadedPaths);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    private static Task<JobDto> WaitForJobAsync(OperationQueue queue, Guid jobId) => TestSupport.WaitForJobAsync(queue, jobId, 10);

    private static string VersionJson(
        string versionId,
        string projectId,
        string fileName,
        byte[] contents,
        string dependencies = "[]")
    {
        var hash = Convert.ToHexString(SHA512.HashData(contents));
        return $$"""
            {
              "id":"{{versionId}}","project_id":"{{projectId}}","name":"{{projectId}} 1.0",
              "version_number":"1.0.0","version_type":"release","date_published":"2026-07-01T12:00:00Z",
              "game_versions":["1.21.1"],"loaders":["fabric"],
              "files":[{
                "url":"https://cdn.modrinth.com/data/{{projectId}}/{{fileName}}",
                "filename":"{{fileName}}","size":{{contents.Length}},"primary":true,
                "hashes":{
                  "sha1":"0000000000000000000000000000000000000000",
                  "sha512":"{{hash}}"
                }
              }],
              "dependencies":{{dependencies}}
            }
            """;
    }

    private sealed class ModrinthHandler(
        byte[] mainBytes,
        byte[] dependencyBytes,
        byte[] secondMainBytes,
        byte[] newerDependencyBytes)
        : HttpMessageHandler
    {
        public ConcurrentBag<string> DownloadedPaths { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path.EndsWith(".jar", StringComparison.Ordinal))
            {
                DownloadedPaths.Add(path);
                var bytes = path switch
                {
                    "/data/main-project/main.jar" => mainBytes,
                    "/data/dependency-project/dependency.jar" => dependencyBytes,
                    "/data/second-main-project/second-main.jar" => secondMainBytes,
                    "/data/dependency-project/newer-dependency.jar" => newerDependencyBytes,
                    _ => throw new InvalidOperationException(
                        $"Unexpected Modrinth download: {request.RequestUri}")
                };
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new ByteArrayContent(bytes)
                });
            }
            var body = path switch
            {
                "/v2/version/main-version" => VersionJson(
                    "main-version", "main-project", "main.jar", mainBytes,
                    """[{"project_id":"dependency-project","version_id":"dependency-version","dependency_type":"required"}]"""),
                "/v2/version/dependency-version" => VersionJson(
                    "dependency-version", "dependency-project", "dependency.jar", dependencyBytes),
                "/v2/version/second-main-version" => VersionJson(
                    "second-main-version", "second-main-project", "second-main.jar",
                    secondMainBytes,
                    """[{"project_id":"dependency-project","version_id":"newer-dependency-version","dependency_type":"required"}]"""),
                "/v2/version/newer-dependency-version" => VersionJson(
                    "newer-dependency-version", "dependency-project",
                    "newer-dependency.jar", newerDependencyBytes),
                "/v2/version_files" => InstalledDependencyResponse(dependencyBytes),
                "/v2/projects" => """[{"id":"dependency-project","title":"Dependency"}]""",
                _ => throw new InvalidOperationException($"Unexpected Modrinth request: {request.RequestUri}")
            };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(body)
            });
        }

        private static string InstalledDependencyResponse(byte[] contents)
        {
            var hash = Convert.ToHexString(
                SHA512.HashData(contents)).ToLowerInvariant();
            return $"{{\"{hash}\":" +
                   VersionJson(
                       "dependency-version", "dependency-project",
                       "dependency.jar", contents) +
                   "}";
        }
    }

    public void Dispose() => TestSupport.CleanupDirectory(_root);
}
