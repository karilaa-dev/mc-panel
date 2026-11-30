using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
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

public sealed class ExtensionIndexServiceTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), $"mcpanel-extension-index-tests-{Guid.NewGuid():N}");
    private static readonly byte[] OldBytes = Encoding.UTF8.GetBytes("sodium 0.5 build");
    private static readonly byte[] NewBytes = Encoding.UTF8.GetBytes("sodium 0.6 build");
    private static readonly byte[] LocalBytes = Encoding.UTF8.GetBytes("a local build Modrinth has never seen");

    [Fact]
    public async Task Preexisting_files_are_indexed_once_and_cached_identities_survive_renames()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium.jar"), OldBytes);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "local.jar"), LocalBytes);

        var rows = await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);

        Assert.Equal(1, fixture.Handler.Count("/v2/version_files"));
        var sodium = Assert.Single(rows, x => x.FileName == "sodium.jar");
        Assert.Equal("sodium", sodium.ProjectId);
        Assert.Equal("sodium-old", sodium.VersionId);
        var local = Assert.Single(rows, x => x.FileName == "local.jar");
        Assert.NotNull(local.IdentifiedAt);
        Assert.Null(local.ProjectId);

        // Unchanged files are neither hashed into new identities nor sent to Modrinth again.
        await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal(1, fixture.Handler.Count("/v2/version_files"));

        // A rename keeps the identity of identical content without another lookup.
        File.Move(Path.Combine(fixture.Folder, "sodium.jar"), Path.Combine(fixture.Folder, "sodium-renamed.jar"));
        rows = await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal(1, fixture.Handler.Count("/v2/version_files"));
        Assert.Equal("sodium-old", Assert.Single(rows, x => x.FileName == "sodium-renamed.jar").VersionId);
        Assert.DoesNotContain(rows, x => x.FileName == "sodium.jar");

        // Changed content loses its cached identity and is looked up again.
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-renamed.jar"), NewBytes);
        File.SetLastWriteTimeUtc(Path.Combine(fixture.Folder, "sodium-renamed.jar"), DateTime.UtcNow.AddMinutes(1));
        rows = await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal(2, fixture.Handler.Count("/v2/version_files"));
        Assert.Equal("sodium-new", Assert.Single(rows, x => x.FileName == "sodium-renamed.jar").VersionId);

        // Removed files leave the index.
        File.Delete(Path.Combine(fixture.Folder, "local.jar"));
        rows = await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None);
        Assert.DoesNotContain(rows, x => x.FileName == "local.jar");
        await using var db = await fixture.State.CreateDbContextAsync();
        Assert.Equal(1, await db.ExtensionFiles.CountAsync(x => x.ServerId == fixture.ServerId));
    }

    [Fact]
    public async Task Opening_an_empty_folder_removes_the_last_unread_update()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        var path = Path.Combine(fixture.Folder, "sodium.jar");
        await File.WriteAllBytesAsync(path, OldBytes);
        Assert.Equal(1, (await fixture.Index.RefreshAsync(fixture.ServerId, false, CancellationToken.None)).Unseen);

        File.Delete(path);
        Assert.Empty(await fixture.Metadata.ListAsync(fixture.ServerId, CancellationToken.None));
        Assert.Equal(0, (await fixture.Index.SummaryAsync(fixture.ServerId, CancellationToken.None)).Unseen);
    }

    [Fact]
    public async Task Daily_check_uses_cached_hashes_records_updates_and_tracks_unread_state()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium.jar"), OldBytes);

        var summary = await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        Assert.Equal(new ExtensionUpdatesDto("mods", 1, 1, 0, fixture.Clock.Now), summary);
        var request = Assert.Single(fixture.Handler.Bodies("/v2/version_files/update"));
        Assert.Equal("sha512", request.GetProperty("algorithm").GetString());
        Assert.Equal(["fabric"], Strings(request, "loaders"));
        Assert.Equal(["1.21.1"], Strings(request, "game_versions"));
        // An installed release only follows releases.
        Assert.Equal(["release"], Strings(request, "version_types"));
        Assert.Equal([Sha512(OldBytes)], Strings(request, "hashes"));

        var listed = await fixture.Metadata.ListAsync(fixture.ServerId, CancellationToken.None);
        var identity = Assert.Single(listed).Modrinth!;
        Assert.Equal(ExtensionIdentityStatus.Identified, identity.Status);
        Assert.Equal("sodium-new", identity.Update!.VersionId);
        Assert.Equal("0.6.0", identity.Update.VersionNumber);
        Assert.False(identity.Update.Seen);

        // Seeing the list clears the unread indicator, but the update stays available.
        Assert.Equal(new ExtensionUpdatesDto("mods", 1, 0, 0, fixture.Clock.Now),
            await fixture.Index.MarkSeenAsync(fixture.ServerId, [new("sodium.jar", "sodium-new")], CancellationToken.None));

        // Within a day nothing is asked again; after a day the cached identity is checked again.
        fixture.Clock.Now = fixture.Clock.Now.AddHours(23);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        Assert.Single(fixture.Handler.Bodies("/v2/version_files/update"));
        fixture.Clock.Now = fixture.Clock.Now.AddHours(2);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        Assert.Equal(2, fixture.Handler.Bodies("/v2/version_files/update").Count);
        Assert.Equal(1, fixture.Handler.Count("/v2/version_files"));
        // The same update stays read.
        Assert.Equal(0, (await fixture.Index.SummaryAsync(fixture.ServerId, CancellationToken.None)).Unseen);
    }

    [Fact]
    public async Task Background_monitor_checks_servers_without_a_browser_and_never_changes_files()
    {
        var fixture = await CreateAsync(ServerKind.Velocity, version: "3.4.0");
        var plugins = Path.Combine(fixture.Instance, "plugins");
        Directory.CreateDirectory(plugins);
        await File.WriteAllTextAsync(Path.Combine(fixture.Instance, "velocity.toml"), "config-version = \"2.7\"\n");
        await File.WriteAllBytesAsync(Path.Combine(plugins, "sodium.jar"), OldBytes);
        var monitor = new ExtensionUpdateMonitor(fixture.Index, fixture.State, NullLogger<ExtensionUpdateMonitor>.Instance);

        await monitor.RunOnceAsync(CancellationToken.None);

        var request = Assert.Single(fixture.Handler.Bodies("/v2/version_files/update"));
        Assert.Equal(["velocity"], Strings(request, "loaders"));
        // Velocity's version is not a Minecraft version, so no game version filter is sent.
        Assert.False(request.TryGetProperty("game_versions", out _));
        Assert.Equal(1, (await fixture.Index.SummaryAsync(fixture.ServerId, CancellationToken.None)).Unseen);
        Assert.Equal(OldBytes, await File.ReadAllBytesAsync(Path.Combine(plugins, "sodium.jar")));
        Assert.Empty(fixture.Handler.Downloads);

        // While velocity.toml needs repair, plugins/ is unreadable and the cached index is kept as it was.
        await File.WriteAllTextAsync(Path.Combine(fixture.Instance, "velocity.toml"), "[broken");
        Assert.Empty(await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None));
        Assert.Equal(1, (await fixture.Index.SummaryAsync(fixture.ServerId, CancellationToken.None)).Available);
    }

    [Fact]
    public void Same_bytes_or_an_older_version_is_not_an_update()
    {
        var row = new ExtensionFileEntity
        {
            ServerId = Guid.NewGuid(), Folder = "mods", FileName = "a.jar", Sha512 = Sha512(OldBytes),
            ProjectId = "sodium", VersionId = "sodium-old", VersionPublishedAt = DateTimeOffset.Parse("2026-06-01T00:00:00Z")
        };
        ModrinthVersion Version(string id, byte[] bytes, string published, string project = "sodium") =>
            new(id, project, id, "1", "release", DateTimeOffset.Parse(published), ["1.21.1"], ["fabric"],
                [new(new Uri("https://cdn.modrinth.com/data/x/a.jar"), "a.jar", bytes.Length, "", Sha512(bytes), true)], []);

        Assert.True(ExtensionIndexService.IsUpdate(row, Version("sodium-new", NewBytes, "2026-07-01T00:00:00Z")));
        Assert.False(ExtensionIndexService.IsUpdate(row, Version("sodium-alias", OldBytes, "2026-07-01T00:00:00Z")));
        Assert.False(ExtensionIndexService.IsUpdate(row, Version("sodium-older", NewBytes, "2026-05-01T00:00:00Z")));
        Assert.False(ExtensionIndexService.IsUpdate(row, Version("other", NewBytes, "2026-07-01T00:00:00Z", "other")));
        Assert.Equal(["release", "beta"], ExtensionIndexService.VersionTypes("beta"));
        Assert.Empty(ExtensionIndexService.VersionTypes("alpha"));
    }

    [Fact]
    public async Task Applying_an_update_replaces_a_preexisting_jar_in_place_and_rejects_stale_versions()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        // Placed by hand before the panel indexed anything.
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var stale = await Assert.ThrowsAsync<PanelException>(() => installer.QueueUpdateAsync(
                fixture.ServerId, false, new("sodium-0.5.jar", "sodium-older"), CancellationToken.None));
            Assert.Equal("UPDATE_CHANGED", stale.Code);

            var job = await installer.QueueUpdateAsync(
                fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
            var completed = await WaitForJobAsync(queue, job.Id);

            Assert.Equal(JobState.Completed, completed.State);
            Assert.Equal(["sodium-0.6.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);
            Assert.Equal(NewBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.6.jar")));
            await using var db = await fixture.State.CreateDbContextAsync();
            var row = Assert.Single(await db.ExtensionFiles.Where(x => x.ServerId == fixture.ServerId).ToListAsync());
            Assert.Equal(("sodium-0.6.jar", "sodium-new"), (row.FileName, row.VersionId));
            Assert.Null(row.LatestVersionId);
            Assert.Equal(0, (await fixture.Index.SummaryAsync(fixture.ServerId, CancellationToken.None)).Available);

            // Installing the same project again from the catalog is idempotent rather than a duplicate.
            var again = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-new"), CancellationToken.None);
            Assert.Equal(JobState.Completed, (await WaitForJobAsync(queue, again.Id)).State);
            Assert.Single(Directory.GetFiles(fixture.Folder));
            Assert.Single(fixture.Handler.Downloads);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task Update_all_admits_each_confirmed_file_once_and_rejects_a_changed_source()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        var lifetime = new TestApplicationLifetime();
        var (_, installer) = await InstallerAsync(fixture, lifetime: lifetime);
        try
        {
            // A malformed snapshot is rejected whole; so is a server that is missing or uses plugins.
            foreach (var invalid in new ApplyExtensionUpdatesRequest?[]
                     {
                         null, new([]), new([new("sodium-0.5.jar", "sodium-new")])
                     })
                Assert.Equal("VALIDATION_FAILED", (await Assert.ThrowsAsync<PanelException>(() =>
                    installer.QueueUpdatesAsync(fixture.ServerId, false, invalid!, CancellationToken.None))).Code);
            Assert.Equal("NOT_FOUND", (await Assert.ThrowsAsync<PanelException>(() => installer.QueueUpdatesAsync(
                Guid.NewGuid(), false, new([new("sodium-0.5.jar", "sodium-new", "sodium-old")]), CancellationToken.None))).Code);
            Assert.Equal("VALIDATION_FAILED", (await Assert.ThrowsAsync<PanelException>(() => installer.QueueUpdatesAsync(
                fixture.ServerId, true, new([new("sodium-0.5.jar", "sodium-new", "sodium-old")]), CancellationToken.None))).Code);

            // Large modpacks can submit their entire confirmation in one request.
            var large = Enumerable.Range(0, 250)
                .Select(i => new ApplyExtensionUpdateRequest($"{i}.jar", "new", "old")).ToArray();
            var largeResult = await installer.QueueUpdatesAsync(fixture.ServerId, false, new(large), CancellationToken.None);
            Assert.Equal(large.Length, largeResult.Results.Count);
            Assert.All(largeResult.Results, result => Assert.Equal("NOT_FOUND", result.Error?.Code));

            // The same file name now holds another version than the one confirmed: nothing is bound to its hash.
            Assert.Equal("UPDATE_CHANGED", (await Assert.ThrowsAsync<PanelException>(() => installer.QueueUpdateAsync(
                fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new", "sodium-older"), CancellationToken.None))).Code);
            var stale = Assert.Single((await installer.QueueUpdatesAsync(fixture.ServerId, false,
                new([new("sodium-0.5.jar", "sodium-new", "sodium-older")]), CancellationToken.None)).Results);
            Assert.Equal(("sodium-0.5.jar", "UPDATE_CHANGED"), (stale.FileName, stale.Error?.Code));
            Assert.Null(stale.Job);
            Assert.Equal(0, await JobCountAsync(fixture));

            // Each file gets its own result in order; a repeat within one snapshot is never queued twice.
            var results = (await installer.QueueUpdatesAsync(fixture.ServerId, false, new([
                new("sodium-0.5.jar", "sodium-new", "sodium-old"),
                new("sodium-0.5.jar", "sodium-new", "sodium-old"),
                new("missing.jar", "other-new", "other-old"),
            ]), CancellationToken.None)).Results;
            Assert.Equal(["sodium-0.5.jar", "sodium-0.5.jar", "missing.jar"], results.Select(x => x.FileName));
            Assert.Equal(JobState.Queued, results[0].Job?.State);
            Assert.Null(results[0].Error);
            Assert.Equal([null, "DUPLICATE_UPDATE", "NOT_FOUND"], results.Select(x => x.Error?.Code));
            Assert.Equal(1, await JobCountAsync(fixture));

            // The browser disconnects once the snapshot is accepted: the response is lost, the admission is not.
            using var aborted = new CancellationTokenSource();
            await aborted.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => installer.QueueUpdatesAsync(fixture.ServerId, false,
                new([new("sodium-0.5.jar", "sodium-new", "sodium-old")]), aborted.Token));
            Assert.Equal(2, await JobCountAsync(fixture));
            Assert.Equal("NOT_FOUND", (await Assert.ThrowsAsync<PanelException>(() => installer.QueueUpdatesAsync(
                Guid.NewGuid(), false, new([new("sodium-0.5.jar", "sodium-new", "sodium-old")]), aborted.Token))).Code);

            // Host shutdown stops admission; every file reports that it was not queued.
            lifetime.StopApplication();
            var stopped = (await installer.QueueUpdatesAsync(fixture.ServerId, false,
                new([new("sodium-0.5.jar", "sodium-new", "sodium-old")]), CancellationToken.None)).Results;
            Assert.Equal("PANEL_STOPPING", Assert.Single(stopped).Error?.Code);
            Assert.Equal(2, await JobCountAsync(fixture));
        }
        finally
        {
            lifetime.StopApplication();
        }
    }

    [Fact]
    public async Task Update_all_runs_a_dependency_and_its_dependent_one_after_another()
    {
        // Sodium's new version requires lib-a at any version, and lib-a has its own update. Run side by
        // side, sodium would keep lib-a 1 while the lib-a update replaced it, and fail.
        var fixture = await DependencyFixtureAsync($"[{Dependency("lib-a")}]");
        await using (var db = await fixture.State.CreateDbContextAsync())
        {
            var rows = await db.ExtensionFiles.Where(x => x.ServerId == fixture.ServerId).ToListAsync();
            var libA = rows.Single(x => x.FileName == "lib-a.jar");
            libA.LatestVersionId = "lib-a-2";
            libA.CheckedFor = rows.Single(x => x.FileName == "sodium-0.5.jar").CheckedFor;
            var libB = rows.Single(x => x.FileName == "lib-b.jar");
            libB.LatestVersionId = "lib-b-2";
            libB.CheckedFor = libA.CheckedFor;
            await db.SaveChangesAsync();
        }
        var serverLock = new AsyncKeyedLock();
        var lifetime = new TestApplicationLifetime();
        var (queue, installer) = await InstallerAsync(fixture, serverLock, lifetime);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            IReadOnlyList<ExtensionUpdateAdmissionDto> results;
            using (await serverLock.AcquireAsync(fixture.ServerId))
            {
                results = (await installer.QueueUpdatesAsync(fixture.ServerId, false, new([
                    new("lib-a.jar", "lib-a-2", "lib-a-1"),
                    new("lib-b.jar", "lib-b-2", "lib-b-1"),
                    new("sodium-0.5.jar", "sodium-new", "sodium-old"),
                ]), CancellationToken.None)).Results;
                Assert.All(results, x => Assert.NotNull(x.Job));
                // The first update waits for the lock; the second is not handed to a worker until it ends.
                await WaitForStateAsync(queue, results[0].Job!.Id, JobState.Running);
                await Task.Delay(200);
                Assert.Equal(JobState.Queued, (await queue.GetAsync(results[1].Job!.Id, CancellationToken.None))!.State);
                await queue.CancelAsync(results[1].Job!.Id, CancellationToken.None);
            }
            foreach (var result in results)
            {
                var job = await WaitForJobAsync(queue, result.Job!.Id);
                var expected = result.FileName == "lib-b.jar" ? JobState.Canceled : JobState.Completed;
                Assert.True(job.State == expected, $"{result.FileName}: {job.State} {job.Error}");
            }
            Assert.Equal(["lib-a-2.jar", "lib-b.jar", "sodium-0.6.jar"],
                Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)!).Order(StringComparer.Ordinal));
        }
        finally
        {
            lifetime.StopApplication();
            await queue.StopAsync(CancellationToken.None);
        }
    }

    private static async Task<int> JobCountAsync(Fixture fixture)
    {
        await using var db = await fixture.State.CreateDbContextAsync();
        return await db.Jobs.CountAsync();
    }

    private static async Task WaitForStateAsync(OperationQueue queue, Guid jobId, JobState state)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(15);
        while ((await queue.GetAsync(jobId, CancellationToken.None))?.State != state)
        {
            if (DateTimeOffset.UtcNow > deadline) throw new TimeoutException($"Job {jobId} did not reach {state}.");
            await Task.Delay(25);
        }
    }

    [Fact]
    public async Task Installing_another_version_from_the_catalog_replaces_the_installed_one()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.6.jar"), NewBytes);
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            // A downgrade chosen from the catalog is also an in-place change, never a second copy.
            var job = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-old"), CancellationToken.None);
            Assert.Equal(JobState.Completed, (await WaitForJobAsync(queue, job.Id)).State);
            Assert.Equal(["sodium-0.5.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);
            Assert.Equal(OldBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar")));
            Assert.Contains("Downgraded sodium 0.5.0 from 0.6.0 to 0.5.0 from Modrinth.", await ConsoleTextAsync(fixture));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task Reinstalling_the_installed_version_downloads_and_swaps_it_through_the_journal()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        // The installed copy has another name, so a real replacement is visible on disk.
        var installed = Path.Combine(fixture.Folder, "sodium-renamed.jar");
        await File.WriteAllBytesAsync(installed, OldBytes);
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            // Without the reinstall flag the same version is left alone.
            var plain = await WaitForJobAsync(queue, (await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-old"), CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, plain.State);
            Assert.DoesNotContain(fixture.Handler.Downloads, x => x.EndsWith("sodium-0.5.jar", StringComparison.Ordinal));
            Assert.Equal(["sodium-renamed.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);

            var job = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-old", Reinstall: true), CancellationToken.None);
            Assert.Equal(JobState.Completed, (await WaitForJobAsync(queue, job.Id)).State);
            Assert.Single(fixture.Handler.Downloads, x => x.EndsWith("sodium-0.5.jar", StringComparison.Ordinal));
            Assert.Equal(["sodium-0.5.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);
            Assert.Equal(OldBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar")));
            Assert.False(ExtensionReplacement.HasPending(fixture.Paths.Staging, fixture.ServerId));
            Assert.Contains("Reinstalled sodium 0.5.0 (0.5.0) from Modrinth.", await ConsoleTextAsync(fixture));
            var row = Assert.Single(await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None));
            Assert.Equal(("sodium-0.5.jar", "sodium-old"), (row.FileName, row.VersionId));

            // Reinstalling over a file of the same name overwrites it in place.
            var target = Path.Combine(fixture.Folder, "sodium-0.5.jar");
            var aged = DateTime.UtcNow.AddDays(-1);
            File.SetLastWriteTimeUtc(target, aged);
            await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None);
            job = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-old", Reinstall: true), CancellationToken.None);
            Assert.Equal(JobState.Completed, (await WaitForJobAsync(queue, job.Id)).State);
            Assert.Equal(2, fixture.Handler.Downloads.Count(x => x.EndsWith("sodium-0.5.jar", StringComparison.Ordinal)));
            Assert.True(File.GetLastWriteTimeUtc(target) > aged.AddHours(1));
            Assert.Equal(["sodium-0.5.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task Catalog_versions_report_when_each_installed_copy_was_published()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.6.jar"), NewBytes);
        fixture.Handler.Responses["/v2/project/sodium/version"] = $"[{NewVersion},{OldVersion}]";

        var versions = await fixture.Modrinth.VersionsAsync("sodium", fixture.ServerId, "mod", null, null, CancellationToken.None);

        Assert.Equal(2, versions.Count);
        Assert.All(versions, version =>
        {
            var copy = Assert.Single(version.InstalledVersions);
            Assert.Equal(("sodium-new", "sodium-0.6.jar", (DateTimeOffset?)DateTimeOffset.Parse("2026-07-01T00:00:00Z")),
                (copy.VersionId, copy.FileName, copy.PublishedAt));
        });
    }

    [Fact]
    public async Task Identified_projects_get_their_https_icon_once_and_keep_it_across_installs()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar"), LibABytes);
        fixture.Handler.Identities[Sha512(LibABytes)] = LibA1;
        fixture.Handler.Responses["/v2/projects"] = """
            [{"id":"sodium","title":"Sodium","icon_url":"https://cdn.modrinth.com/data/sodium/icon.png"},
             {"id":"lib-a","title":"Lib A","icon_url":"http://insecure.example/icon.png"}]
            """;

        var rows = await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("https://cdn.modrinth.com/data/sodium/icon.png", Assert.Single(rows, x => x.ProjectId == "sodium").ProjectIconUrl);
        Assert.Null(Assert.Single(rows, x => x.ProjectId == "lib-a").ProjectIconUrl);
        Assert.All(rows, row => Assert.NotNull(row.ProjectCheckedAt));
        await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(1, fixture.Handler.Count("/v2/projects"));

        var listed = await fixture.Metadata.ListAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal("https://cdn.modrinth.com/data/sodium/icon.png", Assert.Single(listed, x => x.FileName == "sodium-0.5.jar").Modrinth!.IconUrl);

        // A replacement keeps the project's icon without asking Modrinth again.
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-new"), CancellationToken.None);
            Assert.Equal(JobState.Completed, (await WaitForJobAsync(queue, job.Id)).State);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
        rows = await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal("https://cdn.modrinth.com/data/sodium/icon.png", Assert.Single(rows, x => x.FileName == "sodium-0.6.jar").ProjectIconUrl);
        Assert.Contains("Updated sodium 0.6.0 from 0.5.0 to 0.6.0 from Modrinth.", await ConsoleTextAsync(fixture));
    }

    [Fact]
    public async Task Identifying_new_files_releases_the_index_lock_before_looking_up_project_icons()
    {
        // Regression: the identity write used to hold the non-reentrant index lock while the icon
        // lookup took it again, so a list with new files never returned.
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        fixture.Handler.Responses["/v2/projects"] = """[{"id":"sodium","icon_url":"https://cdn.modrinth.com/data/sodium/icon.png"}]""";
        var lockFreeDuringLookup = false;
        fixture.Handler.BeforeResponse = async path =>
        {
            if (path != "/v2/projects") return;
            // Another index writer must get through while Modrinth is being asked.
            await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5));
            lockFreeDuringLookup = true;
        };

        var rows = await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10));

        Assert.True(lockFreeDuringLookup);
        var row = Assert.Single(rows);
        Assert.Equal(("sodium-old", "https://cdn.modrinth.com/data/sodium/icon.png"), (row.VersionId, row.ProjectIconUrl));
        Assert.Equal(1, fixture.Handler.Count("/v2/version_files"));
        Assert.Equal(1, fixture.Handler.Count("/v2/projects"));

        // Concurrent callers on fresh content finish too.
        fixture.Handler.BeforeResponse = null;
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar"), LibABytes);
        fixture.Handler.Identities[Sha512(LibABytes)] = LibA1;
        await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None)))
            .WaitAsync(TimeSpan.FromSeconds(10));
    }

    [Fact]
    public async Task Project_icons_are_read_again_after_the_refresh_interval_so_changed_art_replaces_the_cache()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar"), LibABytes);
        fixture.Handler.Identities[Sha512(LibABytes)] = LibA1;
        // lib-a has no icon yet (a cached miss); sodium has one (a cached hit).
        fixture.Handler.Responses["/v2/projects"] = """[{"id":"sodium","icon_url":"https://cdn.modrinth.com/data/sodium/old.png"},{"id":"lib-a","icon_url":null}]""";
        await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);

        fixture.Handler.Responses["/v2/projects"] = """[{"id":"sodium","icon_url":"https://cdn.modrinth.com/data/sodium/new.png"},{"id":"lib-a","icon_url":"https://cdn.modrinth.com/data/lib-a/icon.png"}]""";
        fixture.Clock.Now += ExtensionIndexService.ProjectRefreshInterval - TimeSpan.FromMinutes(1);
        var rows = await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal(1, fixture.Handler.Count("/v2/projects"));
        Assert.Equal("https://cdn.modrinth.com/data/sodium/old.png", Assert.Single(rows, x => x.ProjectId == "sodium").ProjectIconUrl);
        Assert.Null(Assert.Single(rows, x => x.ProjectId == "lib-a").ProjectIconUrl);

        fixture.Clock.Now += TimeSpan.FromMinutes(1);
        rows = await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal(2, fixture.Handler.Count("/v2/projects"));
        Assert.Equal("https://cdn.modrinth.com/data/sodium/new.png", Assert.Single(rows, x => x.ProjectId == "sodium").ProjectIconUrl);
        Assert.Equal("https://cdn.modrinth.com/data/lib-a/icon.png", Assert.Single(rows, x => x.ProjectId == "lib-a").ProjectIconUrl);
        var listed = await fixture.Metadata.ListAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal("https://cdn.modrinth.com/data/sodium/new.png", Assert.Single(listed, x => x.FileName == "sodium-0.5.jar").Modrinth!.IconUrl);
    }

    [Theory]
    [InlineData("https://cdn.modrinth.com/data/a/icon.png", "https://cdn.modrinth.com/data/a/icon.png")]
    [InlineData("HTTPS://CDN.modrinth.com/data/a/icon.png", "https://cdn.modrinth.com/data/a/icon.png")]
    [InlineData("http://cdn.modrinth.com/icon.png", null)]
    [InlineData("https://user:pass@cdn.modrinth.com/icon.png", null)]
    [InlineData("/data/icon.png", null)]
    [InlineData("javascript:alert(1)", null)]
    [InlineData("", null)]
    public void Only_canonical_https_icon_addresses_are_kept(string value, string? expected) =>
        Assert.Equal(expected, ExtensionIndexService.SafeIconUrl(value));

    [Fact]
    public void An_icon_address_whose_canonical_form_outgrows_the_column_is_dropped()
    {
        // 500 characters as given, but each space escapes to three characters.
        var raw = "https://cdn.modrinth.com/" + new string(' ', 20) + new string('a', 500 - 25 - 20);
        Assert.Equal(500, raw.Length);
        Assert.Null(ExtensionIndexService.SafeIconUrl(raw));
        var fits = "https://cdn.modrinth.com/" + new string('a', ExtensionIndexService.MaximumIconUrlLength - 25);
        Assert.Equal(fits, ExtensionIndexService.SafeIconUrl(fits));
        Assert.Null(ExtensionIndexService.SafeIconUrl(fits + "a"));
    }

    [Fact]
    public async Task A_new_install_and_its_dependencies_get_project_icons_before_the_job_completes_without_holding_the_server_lock()
    {
        var fixture = await DependencyFixtureAsync($"[{Dependency("lib-c")}]");
        fixture.Handler.Responses["/v2/projects"] = """
            [{"id":"sodium","icon_url":"https://cdn.modrinth.com/data/sodium/icon.png"},
             {"id":"lib-a","icon_url":null},{"id":"lib-b","icon_url":null},
             {"id":"lib-c","icon_url":"https://cdn.modrinth.com/data/lib-c/icon.png"}]
            """;
        // Forget what the fixture's refresh learned, so the installed projects are new to the index.
        await using (var db = await fixture.State.CreateDbContextAsync())
            await db.ExtensionFiles.ExecuteUpdateAsync(x => x.SetProperty(p => p.ProjectCheckedAt, (DateTimeOffset?)null).SetProperty(p => p.ProjectIconUrl, (string?)null));
        File.Delete(Path.Combine(fixture.Folder, "sodium-0.5.jar"));
        await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None);
        var serverLock = new AsyncKeyedLock();
        var lookupsUnderLock = 0;
        fixture.Handler.BeforeResponse = path =>
        {
            if (path == "/v2/projects")
            {
                using var held = serverLock.TryAcquire(fixture.ServerId);
                if (held is null) Interlocked.Increment(ref lookupsUnderLock);
            }
            return Task.CompletedTask;
        };
        var (queue, installer) = await InstallerAsync(fixture, serverLock);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-new", ["lib-c"]), CancellationToken.None);
            Assert.Equal(JobState.Completed, (await WaitForJobAsync(queue, job.Id)).State);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }

        Assert.Equal(0, lookupsUnderLock);
        Assert.True(fixture.Handler.Count("/v2/projects") >= 1);
        // The inventory, which never contacts Modrinth, already shows both new icons.
        var listed = (await fixture.Metadata.ListAsync(fixture.ServerId, CancellationToken.None)).ToDictionary(x => x.FileName);
        Assert.Equal("https://cdn.modrinth.com/data/sodium/icon.png", listed["sodium-0.6.jar"].Modrinth!.IconUrl);
        Assert.Equal("https://cdn.modrinth.com/data/lib-c/icon.png", listed["lib-c.jar"].Modrinth!.IconUrl);
    }

    [Fact]
    public async Task An_install_still_completes_when_the_icon_lookup_fails_after_the_commit()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        fixture.Handler.Responses["/v2/project/sodium/version"] = $"[{NewVersion}]";
        fixture.Handler.BeforeResponse = path => path == "/v2/projects" ? throw new HttpRequestException("offline") : Task.CompletedTask;
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-new"), CancellationToken.None);
            Assert.Equal(JobState.Completed, (await WaitForJobAsync(queue, job.Id)).State);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
        Assert.Equal(NewBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.6.jar")));
        var row = Assert.Single(await fixture.Index.ReconcileAsync(fixture.ServerId, CancellationToken.None));
        // Asked about again later.
        Assert.Null(row.ProjectCheckedAt);
    }

    [Theory]
    [InlineData("sodium-new", false)]
    [InlineData("sodium-old", true)]
    public async Task A_replacement_rejects_a_file_changed_outside_the_panel_with_the_same_size_and_time(string versionId, bool reinstall)
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        var installed = Path.Combine(fixture.Folder, "sodium-0.5.jar");
        await File.WriteAllBytesAsync(installed, OldBytes);
        await fixture.Index.IdentifyAsync(fixture.ServerId, CancellationToken.None);
        var stamp = File.GetLastWriteTimeUtc(installed);
        // Same length as OldBytes, different content.
        var tampered = Encoding.UTF8.GetBytes("sodium 0.5 BUILD");
        Assert.Equal(OldBytes.Length, tampered.Length);
        fixture.Handler.BeforeResponse = async path =>
        {
            if (!path.EndsWith(".jar", StringComparison.Ordinal)) return;
            await File.WriteAllBytesAsync(installed, tampered);
            File.SetLastWriteTimeUtc(installed, stamp);
        };
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueAsync(fixture.ServerId, new("sodium", versionId, Reinstall: reinstall), CancellationToken.None);
            var failed = await WaitForJobAsync(queue, job.Id);
            Assert.Equal(JobState.Failed, failed.State);
            Assert.Contains("changed on disk", failed.Error, StringComparison.Ordinal);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
        // Nothing moved, no journal was left, and the index now knows the real content.
        Assert.Equal(["sodium-0.5.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);
        Assert.Equal(tampered, await File.ReadAllBytesAsync(installed));
        Assert.False(ExtensionReplacement.HasPending(fixture.Paths.Staging, fixture.ServerId));
        await using var db = await fixture.State.CreateDbContextAsync();
        var row = await db.ExtensionFiles.SingleAsync(x => x.ServerId == fixture.ServerId);
        Assert.Equal((Sha512(tampered), (string?)null), (row.Sha512, row.ProjectId));
        await using var state = await fixture.State.CreateDbContextAsync();
        Assert.False((await state.Servers.SingleAsync(x => x.Id == fixture.ServerId)).RecoveryRequired);
    }

    private static ModrinthVersion At(string id, string? published) => new(
        id, "sodium", id, id, "release", published is null ? DateTimeOffset.MinValue : DateTimeOffset.Parse(published),
        ["1.21.1"], ["fabric"], [], []);

    private static InstalledModrinthArtifact Copy(string versionId, string? published) => new(
        "sodium", versionId, versionId, $"{versionId}.jar", published is null ? null : DateTimeOffset.Parse(published));

    [Theory]
    // No copy, only the same version, newer than all, older than all.
    [InlineData("v2", "2026-02-01", "", "Install")]
    [InlineData("v2", "2026-02-01", "v2@2026-02-01", "Reinstall")]
    [InlineData("v2", "2026-02-01", "v1@2026-01-01", "Update")]
    [InlineData("v1", "2026-01-01", "v2@2026-02-01", "Downgrade")]
    // The same version beside an older copy is an update of the other copy.
    [InlineData("v2", "2026-02-01", "v1@2026-01-01,v2@2026-02-01", "Update")]
    // No direction: a tie, copies on both sides, or a missing date.
    [InlineData("v2", "2026-02-01", "v1@2026-02-01", "Replace")]
    [InlineData("v2", "2026-02-01T12:00:00.123456Z", "v1@2026-02-01T12:00:00.123Z", "Replace")]
    [InlineData("v2", "2026-02-01", "v1@2026-01-01,v3@2026-03-01", "Replace")]
    [InlineData("v2", "2026-02-01", "v1@", "Replace")]
    [InlineData("v2", "2026-02-01", "v1@2026-01-01,v0@", "Replace")]
    public void The_change_is_classified_against_every_installed_copy(string selected, string published, string copies, string expected)
    {
        var installed = copies.Split(',', StringSplitOptions.RemoveEmptyEntries)
            .Select(x => x.Split('@')).Select(x => Copy(x[0], x[1].Length == 0 ? null : x[1])).ToList();
        Assert.Equal(expected, ModrinthModInstallerService.Change(At(selected, published), installed).ToString());
    }

    private static async Task<string> ConsoleTextAsync(Fixture fixture)
    {
        await using var db = await fixture.Console.CreateDbContextAsync();
        return string.Join('\n', await db.Lines.Where(x => x.ServerId == fixture.ServerId).Select(x => x.Text).ToListAsync());
    }

    [Fact]
    public async Task Rows_with_the_same_release_channel_share_one_update_request()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        foreach (var name in new[] { "a.jar", "b.jar", "c.jar" })
            await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, name), OldBytes);
        fixture.Handler.Identities[Sha512(LibABytes)] = LibA1;
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar"), LibABytes);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        // Four release rows are one batch, not one request per file.
        var request = Assert.Single(fixture.Handler.Bodies("/v2/version_files/update"));
        Assert.Equal(["release"], Strings(request, "version_types"));
        Assert.Equal(new[] { Sha512(OldBytes), Sha512(LibABytes) }.Order(), Strings(request, "hashes").Order());
    }

    [Fact]
    public async Task A_check_for_former_software_is_ignored_and_the_next_check_uses_the_new_criteria()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        Assert.Equal(1, (await fixture.Index.SummaryAsync(fixture.ServerId, CancellationToken.None)).Available);

        await using (var db = await fixture.State.CreateDbContextAsync())
        {
            var server = await db.Servers.SingleAsync(x => x.Id == fixture.ServerId);
            server.Version = "1.21.4";
            await db.SaveChangesAsync();
        }

        // Read: the cached result was checked for 1.21.1, so it is neither counted nor listed.
        Assert.Equal(new ExtensionUpdatesDto("mods", 0, 0, 0, null),
            await fixture.Index.SummaryAsync(fixture.ServerId, CancellationToken.None));
        var identity = Assert.Single(await fixture.Metadata.ListAsync(fixture.ServerId, CancellationToken.None)).Modrinth!;
        Assert.Null(identity.Update);
        Assert.Null(identity.CheckedAt);
        // Seen cannot be recorded for it either.
        await fixture.Index.MarkSeenAsync(fixture.ServerId, [new("sodium-0.5.jar", "sodium-new")], CancellationToken.None);
        // Apply: it is no longer the update that was shown.
        var (queue, installer) = await InstallerAsync(fixture);
        var stale = await Assert.ThrowsAsync<PanelException>(() => installer.QueueUpdateAsync(
            fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None));
        Assert.Equal("UPDATE_CHANGED", stale.Code);

        // Check: due at once, well inside the daily interval, and filtered by the new version.
        // A result must name the new Minecraft version to count.
        fixture.Handler.UpdateVersion = NewVersion.Replace("\"game_versions\":[\"1.21.1\"]", "\"game_versions\":[\"1.21.4\"]");
        fixture.Clock.Now = fixture.Clock.Now.AddMinutes(5);
        var summary = await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        var requests = fixture.Handler.Bodies("/v2/version_files/update");
        Assert.Equal(2, requests.Count);
        Assert.Equal(["1.21.4"], Strings(requests[1], "game_versions"));
        // The result for the new software is shown and unread again.
        Assert.Equal(new ExtensionUpdatesDto("mods", 1, 1, 0, fixture.Clock.Now), summary);
        await queue.StopAsync(CancellationToken.None);
    }

    [Fact]
    public async Task Marking_seen_records_only_the_updates_that_were_shown()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium.jar"), OldBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        // The list on screen was fetched before the check found sodium-new; it showed an older offer.
        var summary = await fixture.Index.MarkSeenAsync(
            fixture.ServerId, [new("sodium.jar", "sodium-older"), new("missing.jar", "sodium-new")], CancellationToken.None);
        Assert.Equal(1, summary.Unseen);
        Assert.False(Assert.Single(await fixture.Metadata.ListAsync(fixture.ServerId, CancellationToken.None)).Modrinth!.Update!.Seen);

        // Nothing shown, nothing marked.
        Assert.Equal(1, (await fixture.Index.MarkSeenAsync(fixture.ServerId, [], CancellationToken.None)).Unseen);

        summary = await fixture.Index.MarkSeenAsync(fixture.ServerId, [new("sodium.jar", "sodium-new")], CancellationToken.None);
        Assert.Equal(0, summary.Unseen);
        Assert.Equal(1, summary.Available);
    }

    [Fact]
    public async Task An_update_replaces_only_the_bytes_it_was_found_for()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        var installedPath = Path.Combine(fixture.Folder, "sodium-0.5.jar");
        await File.WriteAllBytesAsync(installedPath, OldBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            // Rewritten in place with the same size and modification time, so the index's stat cache
            // still believes it holds 0.5. The installer hashes the bytes and leaves them alone.
            var modified = File.GetLastWriteTimeUtc(installedPath);
            var patched = Encoding.UTF8.GetBytes("sodium 0.5 patch");
            Assert.Equal(OldBytes.Length, patched.Length);
            await File.WriteAllBytesAsync(installedPath, patched);
            File.SetLastWriteTimeUtc(installedPath, modified);
            var job = await installer.QueueUpdateAsync(fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
            var failed = await WaitForJobAsync(queue, job.Id);
            Assert.Equal(JobState.Failed, failed.State);
            Assert.Contains("update changed", failed.Error, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(["sodium-0.5.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);
            Assert.Equal(patched, await File.ReadAllBytesAsync(installedPath));

            // Removed after the update was queued: the update is not installed as a new file.
            await File.WriteAllBytesAsync(installedPath, OldBytes);
            File.SetLastWriteTimeUtc(installedPath, modified);
            job = await installer.QueueUpdateAsync(fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
            File.Delete(installedPath);
            failed = await WaitForJobAsync(queue, job.Id);
            Assert.Equal(JobState.Failed, failed.State);
            Assert.Empty(Directory.GetFiles(fixture.Folder));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task An_update_queued_for_an_older_install_does_not_downgrade_a_newer_one()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        var serverLock = new AsyncKeyedLock();
        var (queue, installer) = await InstallerAsync(fixture, serverLock);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            IDisposable? held = await serverLock.AcquireAsync(fixture.ServerId);
            var job = await installer.QueueUpdateAsync(fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
            await WaitUntilAsync(() => fixture.Handler.Downloads.Count > 0);
            // Meanwhile someone installs a build of the same project by hand under another name.
            File.Delete(Path.Combine(fixture.Folder, "sodium-0.5.jar"));
            await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-custom.jar"), NewBytes);
            held.Dispose();

            var failed = await WaitForJobAsync(queue, job.Id);
            Assert.Equal(JobState.Failed, failed.State);
            Assert.Contains("update changed", failed.Error, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(["sodium-custom.jar"], Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).ToArray()!);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task Software_changed_while_an_update_downloaded_is_rechecked_before_activation()
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        var serverLock = new AsyncKeyedLock();
        var (queue, installer) = await InstallerAsync(fixture, serverLock);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var held = await serverLock.AcquireAsync(fixture.ServerId);
            var job = await installer.QueueUpdateAsync(fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
            await WaitUntilAsync(() => fixture.Handler.Downloads.Count > 0);
            await using (var db = await fixture.State.CreateDbContextAsync())
            {
                var server = await db.Servers.SingleAsync(x => x.Id == fixture.ServerId);
                server.Version = "1.21.4";
                await db.SaveChangesAsync();
            }
            held.Dispose();

            var failed = await WaitForJobAsync(queue, job.Id);
            Assert.Equal(JobState.Failed, failed.State);
            Assert.Contains("not compatible", failed.Error, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(OldBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar")));
            Assert.Single(Directory.GetFiles(fixture.Folder));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task Update_aborts_if_a_retained_dependency_disappears_during_download()
    {
        var fixture = await DependencyFixtureAsync($"[{Dependency("lib-a", "lib-a-1")}]");
        var serverLock = new AsyncKeyedLock();
        var (queue, installer) = await InstallerAsync(fixture, serverLock);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            JobDto job;
            using (await serverLock.AcquireAsync(fixture.ServerId))
            {
                job = await installer.QueueUpdateAsync(fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
                await WaitUntilAsync(() => fixture.Handler.Downloads.Count > 0);
                File.Delete(Path.Combine(fixture.Folder, "lib-a.jar"));
            }
            var result = await WaitForJobAsync(queue, job.Id);
            Assert.Equal(JobState.Failed, result.State);
            Assert.Contains("dependency changed", result.Error);
            Assert.Equal(OldBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar")));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task An_update_keeps_installed_dependencies_and_installs_missing_ones()
    {
        var fixture = await DependencyFixtureAsync(
            $"[{Dependency("lib-a")},{Dependency("lib-b", "lib-b-1")},{Dependency("lib-c")}]");
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueUpdateAsync(fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
            var completed = await WaitForJobAsync(queue, job.Id);

            Assert.Equal(JobState.Completed, completed.State);
            Assert.Equal(["lib-a.jar", "lib-b.jar", "lib-c.jar", "sodium-0.6.jar"],
                Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).Order(StringComparer.Ordinal).ToArray()!);
            // The installed libraries were not touched: an unpinned and a matching pinned requirement.
            Assert.Equal(LibABytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar")));
            Assert.Equal(LibBBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "lib-b.jar")));
            Assert.DoesNotContain(fixture.Handler.Downloads, x => x.EndsWith("lib-a-2.jar", StringComparison.Ordinal));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task An_update_rejects_a_transitive_pin_to_another_version_of_an_installed_library()
    {
        // sodium-new needs lib-c (missing), and lib-c pins lib-a 2 while lib-a 1 is installed.
        var fixture = await DependencyFixtureAsync($"[{Dependency("lib-c")}]", libCDependencies: $"[{Dependency("lib-a", "lib-a-2")}]");
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueUpdateAsync(fixture.ServerId, false, new("sodium-0.5.jar", "sodium-new"), CancellationToken.None);
            var failed = await WaitForJobAsync(queue, job.Id);

            Assert.Equal(JobState.Failed, failed.State);
            Assert.Contains("already installed", failed.Error, StringComparison.OrdinalIgnoreCase);
            Assert.Empty(fixture.Handler.Downloads);
            Assert.Equal(["lib-a.jar", "lib-b.jar", "sodium-0.5.jar"],
                Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).Order(StringComparer.Ordinal).ToArray()!);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task A_catalog_install_never_replaces_a_shared_library_even_transitively()
    {
        // lib-c needs lib-a with no pin; the newest compatible lib-a is 2, while 1 is installed.
        var fixture = await DependencyFixtureAsync($"[{Dependency("lib-c")}]", libCDependencies: $"[{Dependency("lib-a")}]");
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await installer.QueueAsync(fixture.ServerId, new("sodium", "sodium-new", ["lib-c"]), CancellationToken.None);
            var failed = await WaitForJobAsync(queue, job.Id);

            Assert.Equal(JobState.Failed, failed.State);
            Assert.Contains("already installed", failed.Error, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(LibABytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar")));
            Assert.Equal(["lib-a.jar", "lib-b.jar", "sodium-0.5.jar"],
                Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).Order(StringComparer.Ordinal).ToArray()!);

            // The administrator can confirm the replacement the conflict listed, and only then is it replaced.
            var preview = await installer.PreviewInstallAsync(fixture.ServerId, false, "sodium", "sodium-new", ["lib-c"], false, CancellationToken.None);
            var replacement = Assert.Single(preview.Replacements);
            Assert.Equal("lib-a.jar", replacement.Installed.FileName);
            Assert.Equal("lib-a-2.jar", replacement.Incoming.FileName);
            Assert.Equal("dependency-version", replacement.Reason);
            var confirmed = await WaitForJobAsync(queue, (await installer.QueueAsync(fixture.ServerId,
                new("sodium", "sodium-new", ["lib-c"], Replace: [new("lib-a.jar", replacement.InstalledSha512, replacement.IncomingSha512)]),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, confirmed.State);
            Assert.Equal(["lib-a-2.jar", "lib-b.jar", "lib-c.jar", "sodium-0.6.jar"],
                Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)).Order(StringComparer.Ordinal).ToArray()!);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task A_dependency_bump_onto_an_occupied_file_name_is_confirmed_in_one_prompt()
    {
        // lib-a 2 replaces the installed lib-a 1, and an unrelated local file already holds lib-a-2.jar.
        var fixture = await DependencyFixtureAsync($"[{Dependency("lib-c")}]", libCDependencies: $"[{Dependency("lib-a")}]");
        var squatter = Encoding.UTF8.GetBytes("an unrelated local build");
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "lib-a-2.jar"), squatter);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: true, CancellationToken.None);
        var (queue, installer) = await InstallerAsync(fixture);
        await queue.StartAsync(CancellationToken.None);
        string[] Files() => Directory.GetFiles(fixture.Folder).Select(x => Path.GetFileName(x)!).Order(StringComparer.Ordinal).ToArray();
        string[] before = ["lib-a-2.jar", "lib-a.jar", "lib-b.jar", "sodium-0.5.jar"];
        async Task AssertUnchangedAsync()
        {
            Assert.Equal(before, Files());
            Assert.Equal(LibABytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar")));
            Assert.Equal(squatter, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "lib-a-2.jar")));
        }
        try
        {
            // One preview lists both the library bump and the file it would overwrite.
            var preview = await installer.PreviewInstallAsync(fixture.ServerId, false, "sodium", "sodium-new", ["lib-c"], false, CancellationToken.None);
            var replacements = preview.Replacements.OrderBy(x => x.Installed.FileName, StringComparer.Ordinal).ToList();
            Assert.Equal(["lib-a-2.jar", "lib-a.jar"], replacements.Select(x => x.Installed.FileName).ToArray());
            Assert.Equal(["same-file-name", "dependency-version"], replacements.Select(x => x.Reason).ToArray());
            Assert.All(replacements, x => Assert.Equal("lib-a-2.jar", x.Incoming.FileName));
            await AssertUnchangedAsync();

            // Cancelled: queued without confirmations, nothing is written.
            var cancelled = await WaitForJobAsync(queue, (await installer.QueueAsync(fixture.ServerId,
                new("sodium", "sodium-new", ["lib-c"]), CancellationToken.None)).Id);
            Assert.Equal(JobState.Failed, cancelled.State);
            await AssertUnchangedAsync();

            // Either confirmation alone still writes nothing.
            foreach (var only in replacements)
            {
                var partial = await WaitForJobAsync(queue, (await installer.QueueAsync(fixture.ServerId,
                    new("sodium", "sodium-new", ["lib-c"], Replace: [new(only.Installed.FileName, only.InstalledSha512, only.IncomingSha512)]),
                    CancellationToken.None)).Id);
                Assert.Equal(JobState.Failed, partial.State);
                await AssertUnchangedAsync();
                var again = await installer.PreviewInstallAsync(fixture.ServerId, false, "sodium", "sodium-new", ["lib-c"], false, CancellationToken.None);
                Assert.Equal(2, again.Replacements.Count);
            }

            // Both confirmed: the install completes on the first retry.
            var confirmed = await WaitForJobAsync(queue, (await installer.QueueAsync(fixture.ServerId,
                new("sodium", "sodium-new", ["lib-c"],
                    Replace: replacements.Select(x => new ConfirmedExtensionReplacementDto(x.Installed.FileName, x.InstalledSha512, x.IncomingSha512)).ToList()),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, confirmed.State);
            Assert.Equal(["lib-a-2.jar", "lib-b.jar", "lib-c.jar", "sodium-0.6.jar"], Files());
            Assert.Equal(LibA2Bytes, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "lib-a-2.jar")));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    private static readonly byte[] LibABytes = Encoding.UTF8.GetBytes("library a build 1");
    private static readonly byte[] LibA2Bytes = Encoding.UTF8.GetBytes("library a build 2");
    private static readonly byte[] LibBBytes = Encoding.UTF8.GetBytes("library b build 1");
    private static readonly byte[] LibCBytes = Encoding.UTF8.GetBytes("library c build 1");
    private static readonly string LibA1 = VersionJson("lib-a-1", "1.0.0", "lib-a.jar", LibABytes, "2026-06-01T00:00:00Z", "lib-a");

    /// <summary>sodium 0.5 with lib-a 1 and lib-b 1 installed; lib-c and lib-a 2 are available.</summary>
    private async Task<Fixture> DependencyFixtureAsync(string sodiumDependencies, string libCDependencies = "[]")
    {
        var fixture = await CreateAsync(ServerKind.Fabric);
        var handler = fixture.Handler;
        var libA2 = VersionJson("lib-a-2", "2.0.0", "lib-a-2.jar", LibA2Bytes, "2026-07-01T00:00:00Z", "lib-a");
        var libB1 = VersionJson("lib-b-1", "1.0.0", "lib-b.jar", LibBBytes, "2026-06-01T00:00:00Z", "lib-b");
        var libC1 = VersionJson("lib-c-1", "1.0.0", "lib-c.jar", LibCBytes, "2026-06-01T00:00:00Z", "lib-c", libCDependencies);
        handler.UpdateVersion = VersionJson("sodium-new", "0.6.0", "sodium-0.6.jar", NewBytes, "2026-07-01T00:00:00Z", dependencies: sodiumDependencies);
        handler.Identities[Sha512(LibABytes)] = LibA1;
        handler.Identities[Sha512(LibBBytes)] = libB1;
        handler.Responses["/v2/version/lib-a-1"] = LibA1;
        handler.Responses["/v2/version/lib-a-2"] = libA2;
        handler.Responses["/v2/version/lib-b-1"] = libB1;
        handler.Responses["/v2/version/lib-c-1"] = libC1;
        handler.Responses["/v2/project/lib-a/version"] = $"[{libA2},{LibA1}]";
        handler.Responses["/v2/project/lib-c/version"] = $"[{libC1}]";
        handler.Jars["lib-a-2.jar"] = LibA2Bytes;
        handler.Jars["lib-c.jar"] = LibCBytes;
        Directory.CreateDirectory(fixture.Folder);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "sodium-0.5.jar"), OldBytes);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "lib-a.jar"), LibABytes);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "lib-b.jar"), LibBBytes);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        return fixture;
    }

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(15);
        while (!condition())
        {
            if (DateTimeOffset.UtcNow > deadline) throw new TimeoutException("The condition was not met.");
            await Task.Delay(25);
        }
    }

    private sealed record Fixture(
        Guid ServerId, PanelOptions Options, PanelPaths Paths, StateFactory State, ConsoleFactory Console,
        ModrinthHandler Handler, ValidatedDownloadClient Downloads, ManualClock Clock,
        ExtensionIndexService Index, ModMetadataService Metadata, ModrinthService Modrinth)
    {
        public string Instance => Paths.Instance(ServerId);
        public string Folder => Path.Combine(Instance, "mods");
    }

    private async Task<Fixture> CreateAsync(ServerKind kind, string version = "1.21.1")
    {
        var options = new PanelOptions
        {
            DataDirectory = Path.Combine(_root, "data"),
            ConfigDirectory = Path.Combine(_root, "config")
        };
        var paths = new PanelPaths(options);
        paths.EnsureCreated();
        var state = new StateFactory(new DbContextOptionsBuilder<StateDbContext>()
            .UseSqlite($"Data Source={Path.Combine(options.DataDirectory, "state.db")};Cache=Shared").Options);
        var console = new ConsoleFactory(new DbContextOptionsBuilder<ConsoleDbContext>()
            .UseSqlite($"Data Source={Path.Combine(options.DataDirectory, "console.db")};Cache=Shared").Options);
        var serverId = Guid.NewGuid();
        await using (var db = await state.CreateDbContextAsync())
        {
            await db.Database.EnsureCreatedAsync();
            db.Servers.Add(new ServerEntity
            {
                Id = serverId, Name = "Updates", Kind = kind, Version = version, JavaRuntimeId = "java",
                EulaAcceptedAt = DateTimeOffset.UtcNow, State = ServerState.Stopped
            });
            await db.SaveChangesAsync();
        }
        await using (var db = await console.CreateDbContextAsync()) await db.Database.EnsureCreatedAsync();
        Directory.CreateDirectory(paths.Instance(serverId));
        var handler = new ModrinthHandler();
        var downloads = new ValidatedDownloadClient(new StubHttpClientFactory(handler));
        var clock = new ManualClock();
        var index = new ExtensionIndexService(downloads, paths, state, null, clock);
        var metadata = new ModMetadataService(paths, state, Options.Create(options), index);
        return new(serverId, options, paths, state, console, handler, downloads, clock, index, metadata,
            new ModrinthService(downloads, paths, state, index));
    }

    private static async Task<(OperationQueue Queue, ModrinthModInstallerService Installer)> InstallerAsync(
        Fixture fixture, AsyncKeyedLock? serverLock = null, IHostApplicationLifetime? lifetime = null)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSignalR();
        var provider = services.BuildServiceProvider();
        var queue = new OperationQueue(
            provider, fixture.State, provider.GetRequiredService<IHubContext<PanelHub>>(),
            new SessionAudience(), lifetime ?? new TestApplicationLifetime(), NullLogger<OperationQueue>.Instance);
        var console = new ConsoleService(
            fixture.Console, fixture.State, provider.GetRequiredService<IHubContext<PanelHub>>(),
            new SessionAudience(), Options.Create(fixture.Options), NullLogger<ConsoleService>.Instance);
        await Task.CompletedTask;
        return (queue, new ModrinthModInstallerService(
            fixture.Paths, fixture.Modrinth, fixture.Downloads, queue, serverLock ?? new AsyncKeyedLock(), fixture.State,
            new StoppedProcessStatus(), console, fixture.Metadata, null, fixture.Index));
    }

    private static async Task<JobDto> WaitForJobAsync(OperationQueue queue, Guid jobId)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(15);
        while (DateTimeOffset.UtcNow < deadline)
        {
            var job = await queue.GetAsync(jobId, CancellationToken.None);
            if (job is not null && OperationQueue.IsTerminal(job.State)) return job;
            await Task.Delay(25);
        }
        throw new TimeoutException("The Modrinth job did not finish.");
    }

    private static string Sha512(byte[] bytes) => Convert.ToHexString(SHA512.HashData(bytes)).ToLowerInvariant();

    private static string[] Strings(JsonElement value, string property) =>
        value.GetProperty(property).EnumerateArray().Select(x => x.GetString()!).ToArray();

    private static string VersionJson(
        string id, string number, string fileName, byte[] bytes, string published,
        string project = "sodium", string dependencies = "[]") => $$"""
        {
          "id":"{{id}}","project_id":"{{project}}","name":"{{project}} {{number}}",
          "version_number":"{{number}}","version_type":"release","date_published":"{{published}}",
          "game_versions":["1.21.1"],"loaders":["fabric","velocity"],
          "files":[{
            "url":"https://cdn.modrinth.com/data/sodium/{{fileName}}",
            "filename":"{{fileName}}","size":{{bytes.Length}},"primary":true,
            "hashes":{"sha1":"0000000000000000000000000000000000000000","sha512":"{{Sha512(bytes)}}"}
          }],
          "dependencies":{{dependencies}}
        }
        """;

    private static string Dependency(string project, string? version = null) =>
        $$"""{"dependency_type":"required","project_id":"{{project}}","version_id":{{(version is null ? "null" : $"\"{version}\"")}}}""";

    private static readonly string OldVersion = VersionJson("sodium-old", "0.5.0", "sodium-0.5.jar", OldBytes, "2026-06-01T00:00:00Z");
    private static readonly string NewVersion = VersionJson("sodium-new", "0.6.0", "sodium-0.6.jar", NewBytes, "2026-07-01T00:00:00Z");

    private sealed class ModrinthHandler : HttpMessageHandler
    {
        private readonly ConcurrentQueue<(string Path, string? Body)> _requests = new();
        public ConcurrentBag<string> Downloads { get; } = [];
        /// <summary>What an update check offers for sodium content, and what /v2/version/sodium-new returns.</summary>
        public string UpdateVersion { get; set; } = NewVersion;
        /// <summary>Other projects: identities by content hash, JSON by request path, and JAR bytes by file name.</summary>
        public ConcurrentDictionary<string, string> Identities { get; } = new(StringComparer.OrdinalIgnoreCase);
        public ConcurrentDictionary<string, string> Responses { get; } = new(StringComparer.Ordinal);
        public ConcurrentDictionary<string, byte[]> Jars { get; } = new(StringComparer.Ordinal);
        public int Count(string path) => _requests.Count(x => x.Path == path);
        /// <summary>Runs before each response, while the caller awaits it.</summary>
        public Func<string, Task>? BeforeResponse { get; set; }
        public List<JsonElement> Bodies(string path) => _requests.Where(x => x.Path == path)
            .Select(x => JsonDocument.Parse(x.Body!).RootElement.Clone()).ToList();

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            _requests.Enqueue((path, body));
            if (BeforeResponse is { } hook) await hook(path);
            if (path.EndsWith(".jar", StringComparison.Ordinal))
            {
                Downloads.Add(path);
                var jar = Jars.TryGetValue(Path.GetFileName(path), out var bytes) ? bytes : path.EndsWith("0.6.jar") ? NewBytes : OldBytes;
                return new(HttpStatusCode.OK) { Content = new ByteArrayContent(jar) };
            }
            string response;
            if (path == "/v2/version_files" || path == "/v2/version_files/update")
            {
                var hashes = JsonDocument.Parse(body!).RootElement.GetProperty("hashes").EnumerateArray().Select(x => x.GetString()!).ToList();
                var entries = new List<string>();
                foreach (var hash in hashes)
                {
                    var known = hash.Equals(Sha512(OldBytes), StringComparison.OrdinalIgnoreCase) ? OldVersion
                        : hash.Equals(Sha512(NewBytes), StringComparison.OrdinalIgnoreCase) ? NewVersion : null;
                    if (known is not null) entries.Add($"\"{hash}\":{(path.EndsWith("/update") ? UpdateVersion : known)}");
                    // Other projects are identified but have no update.
                    else if (!path.EndsWith("/update") && Identities.TryGetValue(hash, out var other)) entries.Add($"\"{hash}\":{other}");
                }
                response = "{" + string.Join(",", entries) + "}";
            }
            else if (Responses.TryGetValue(path, out var configured)) response = configured;
            else response = path switch
            {
                "/v2/projects" => "[]",
                "/v2/version/sodium-new" => UpdateVersion,
                "/v2/version/sodium-old" => OldVersion,
                _ => throw new InvalidOperationException($"Unexpected Modrinth request: {request.RequestUri}")
            };
            return new(HttpStatusCode.OK) { Content = new StringContent(response) };
        }
    }

    private sealed class ManualClock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.FromUnixTimeMilliseconds(
            DateTimeOffset.Parse("2026-11-29T08:00:00Z").ToUnixTimeMilliseconds());
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class StubHttpClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class StateFactory(DbContextOptions<StateDbContext> options) : IDbContextFactory<StateDbContext>
    {
        public StateDbContext CreateDbContext() => new(options);
        public Task<StateDbContext> CreateDbContextAsync(CancellationToken cancellationToken = default) => Task.FromResult(CreateDbContext());
    }

    private sealed class ConsoleFactory(DbContextOptions<ConsoleDbContext> options) : IDbContextFactory<ConsoleDbContext>
    {
        public ConsoleDbContext CreateDbContext() => new(options);
        public Task<ConsoleDbContext> CreateDbContextAsync(CancellationToken cancellationToken = default) => Task.FromResult(CreateDbContext());
    }

    private sealed class StoppedProcessStatus : IServerProcessStatus
    {
        public bool IsRunning(Guid id) => false;
    }

    private sealed class TestApplicationLifetime : IHostApplicationLifetime
    {
        private readonly CancellationTokenSource _stopping = new();
        public CancellationToken ApplicationStarted => CancellationToken.None;
        public CancellationToken ApplicationStopping => _stopping.Token;
        public CancellationToken ApplicationStopped => CancellationToken.None;
        public void StopApplication() => _stopping.Cancel();
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }
}
