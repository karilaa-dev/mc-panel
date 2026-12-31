using System.Formats.Tar;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace McPanel.Api.Tests;

internal static class CalciteFixture
{
    private const string Index = """
        {
          "releases": [
            {"tag":"v1.0.2","version":"1.0.2","minecraft":"26.4.1"},
            {"tag":"v1.0.1","version":"1.0.1","minecraft":"26.4.1"}
          ],
          "lines": [
            {"version":"26.4.1","builds":[{"tag":"nightly-2026-12-30"},{"tag":"../other"}]},
            {"version":"26.3","builds":[{"tag":"nightly-26.3"}]}
          ]
        }
        """;

    internal static byte[] Archive(params string[] names)
    {
        using var buffer = new MemoryStream();
        using (var gzip = new GZipStream(buffer, CompressionLevel.Fastest, true))
        using (var tar = new TarWriter(gzip))
        {
            foreach (var name in names)
            {
                const string launcher = """
                    #!/bin/sh
                    [ "$*" = "--nogui --port 32191" ] || exit 1
                    echo 'Done (0.01s)! For help, type "help"'
                    while IFS= read -r command; do
                      case "$command" in
                        "save-all flush") echo 'Saved the game' ;;
                        "save-on") echo 'Automatic saving is now enabled' ;;
                        stop) exit 0 ;;
                      esac
                    done
                    """;
                using var data = new MemoryStream(Encoding.UTF8.GetBytes(name == "calcite/calcite" ? launcher : "library"));
                tar.WriteEntry(new PaxTarEntry(TarEntryType.RegularFile, name) { DataStream = data });
            }
        }
        return buffer.ToArray();
    }

    internal static ValidatedDownloadClient Downloads(string? sums = null, bool stableOnly = false)
    {
        var archive = Archive("calcite/calcite", "calcite/libwasmtime.so");
        var fileName = CalciteDistribution.ArchiveName();
        var handler = new DelegateHttpHandler(request =>
        {
            var uri = request.RequestUri!;
            HttpContent content = uri.AbsoluteUri switch
            {
                "https://calcitemc.com/api/releases.json" => new StringContent(stableOnly ? Index.Replace("nightly-2026-12-30", "invalid") : Index),
                "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json" => new StringContent("""{"versions":[]}"""),
                "https://fill.papermc.io/v3/projects/paper" => new StringContent("""{"versions":{}}"""),
                "https://fill.papermc.io/v3/projects/velocity/versions" => new StringContent("""{"versions":[]}"""),
                _ when uri.Host == "meta.fabricmc.net" => new StringContent("[]"),
                _ when uri.Host == "files.minecraftforge.net" => new StringContent("""{"promos":{}}"""),
                _ when uri.Host is "maven.minecraftforge.net" or "maven.neoforged.net" => new StringContent("<metadata/>"),
                _ when uri.Host == "github.com" && uri.AbsolutePath.EndsWith("/SHA256SUMS") =>
                    new StringContent(sums ?? $"{Convert.ToHexString(SHA256.HashData(archive))}  {fileName}\n"),
                _ when uri.Host == "github.com" && uri.AbsolutePath.EndsWith("/" + fileName) => new ByteArrayContent(archive),
                _ => throw new InvalidOperationException($"Unexpected request for {uri}")
            };
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = content };
        });
        return new ValidatedDownloadClient(new StubHttpClientFactory(handler));
    }
}

public sealed class CalciteTests
{
    [Fact]
    public async Task Stable_catalog_hides_nightlies_and_versions_with_only_nightlies()
    {
        if (!OperatingSystem.IsLinux()) return;
        var catalog = new DistributionCatalogService(CalciteFixture.Downloads(), NullLogger<DistributionCatalogService>.Instance);
        var stable = await catalog.GetCatalogAsync(false, default);
        Assert.Equal(["26.4.1"], stable.Calcite);
        Assert.All(Assert.Single(stable.CalciteBuilds!).Value, build => Assert.False(build.Experimental));
        var all = await catalog.GetCatalogAsync(true, default);
        Assert.Contains("26.3", all.Calcite!);
        Assert.Equal(["v1.0.2", "v1.0.1", "nightly-2026-12-30"], all.CalciteBuilds!["26.4.1"].Select(x => x.Id));
    }

    [Fact]
    public async Task Resolution_matches_the_game_version_build_channel_and_host()
    {
        if (!OperatingSystem.IsLinux()) return;
        var catalog = new DistributionCatalogService(CalciteFixture.Downloads(), NullLogger<DistributionCatalogService>.Instance);
        Task<InstallPlan> Resolve(string version, string? build, bool experimental) =>
            catalog.ResolveAsync(ServerKind.Calcite, version, build, null, null, experimental, default);

        var stable = await Resolve("26.4.1", null, false);
        Assert.Equal("v1.0.2", stable.Build);
        Assert.Equal(0, stable.RequiredJavaMajor);
        Assert.Equal(DownloadPolicy.Calcite, stable.Artifact.Policy);
        Assert.Equal($"https://github.com/ellipog/calcite/releases/download/v1.0.2/{CalciteDistribution.ArchiveName()}",
            stable.Artifact.Url.AbsoluteUri);
        Assert.False((await Resolve("26.4.1", "v1.0.1", true)).Experimental);
        Assert.Equal("v1.0.2", (await Resolve("26.4.1", null, true)).Build);
        Assert.Equal("nightly-26.3", (await Resolve("26.3", null, true)).Build);
        var server = new ServerEntity { Name = "Test", Kind = ServerKind.Calcite, Version = "26.4.1", JavaRuntimeId = "", IsExperimental = true };
        Assert.Equal("nightly-2026-12-30", (await catalog.ResolveUpdateAsync(server, default)).Build);
        var stableOnly = new DistributionCatalogService(CalciteFixture.Downloads(stableOnly: true), NullLogger<DistributionCatalogService>.Instance);
        Assert.Equal("v1.0.2", (await stableOnly.ResolveAsync(server.Kind, server.Version, null, null, null, true, default)).Build);
        await Assert.ThrowsAsync<PanelException>(() => stableOnly.ResolveUpdateAsync(server, default));
        Assert.True((await Resolve("26.3", "nightly-26.3", true)).Experimental);
        await Assert.ThrowsAsync<PanelException>(() => Resolve("26.4.1", "nightly-2026-12-30", false));
        await Assert.ThrowsAsync<PanelException>(() => Resolve("26.3", "v1.0.2", true));
        await Assert.ThrowsAsync<PanelException>(() => Resolve("26.4.1", "../other", true));
        Assert.Throws<PanelException>(() => ValidatedDownloadClient.Validate(new("https://untrusted.invalid/"), DownloadPolicy.Calcite));
    }

    [Fact]
    public async Task Resolution_rejects_missing_or_ambiguous_checksums()
    {
        if (!OperatingSystem.IsLinux()) return;
        var line = $"{new string('a', 64)}  {CalciteDistribution.ArchiveName()}\n";
        foreach (var sums in new[] { "", line + line, line.Replace("calcite-", "other-"), line[1..] })
        {
            var error = await Assert.ThrowsAsync<PanelException>(() => CalciteDistribution.ResolveAsync(
                CalciteFixture.Downloads(sums), "26.4.1", null, false, default));
            Assert.Equal("INSTALL_CHECKSUM_FAILED", error.Code);
        }
    }

    [Theory]
    [InlineData("calcite/../../outside")]
    [InlineData("calcite/server.properties")]
    [InlineData("calcite/calcite")]
    public async Task Extraction_rejects_unexpected_or_duplicate_files(string extra)
    {
        if (!OperatingSystem.IsLinux()) return;
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var archive = Path.Combine(root.FullName, "release.tar.gz");
            await File.WriteAllBytesAsync(archive, CalciteFixture.Archive("calcite/calcite", extra));
            await Assert.ThrowsAsync<InvalidDataException>(() => CalciteDistribution.ExtractAsync(archive, root.FullName, default));
        }
        finally { root.Delete(true); }
    }
}

public sealed partial class ApiValidationRegressionTests
{
    [Fact]
    public async Task Changing_a_Java_server_to_Calcite_preserves_the_world_and_ignores_JVM_options()
    {
        if (!OperatingSystem.IsLinux()) return;
        var services = _factory!.Services;
        var downloads = CalciteFixture.Downloads();
        var catalog = ActivatorUtilities.CreateInstance<DistributionCatalogService>(services, downloads);
        var installer = ActivatorUtilities.CreateInstance<ServerInstallerService>(services, downloads, catalog);
        var software = ActivatorUtilities.CreateInstance<ServerSoftwareService>(services, installer, catalog);
        var root = _paths!.Instance(_serverId);
        WriteFile(root, "world/level.dat", "world data");
        await using (var db = await CreateStateAsync())
        {
            var server = await db.Servers.SingleAsync(x => x.Id == _serverId);
            server.JvmArguments = "-Dtest=true";
            server.UseAikarFlags = true;
            await db.SaveChangesAsync();
        }
        var job = await software.QueueChangeAsync(_serverId, new(ServerKind.Calcite, "26.4.1", "", IncludeExperimental: true), default);
        var result = await WaitForJobAsync(job.Id);
        Assert.True(result.GetProperty("state").GetString() == "Completed", result.ToString());
        Assert.Equal("world data", await File.ReadAllTextAsync(Path.Combine(root, "world/level.dat")));
        Assert.True(File.Exists(Path.Combine(root, "server.jar")));
        Assert.Contains("crash-guard=false", await File.ReadAllTextAsync(Path.Combine(root, "calcite.properties")));
        var changed = await ReadServerAsync();
        Assert.Equal(ServerKind.Calcite, changed.Kind);
        Assert.Empty(changed.JavaRuntimeId);
        Assert.Equal("v1.0.2", changed.DistributionBuild);
        Assert.False(changed.IsExperimental);
        var runtime = await services.GetRequiredService<PropertiesService>().ReadRuntimeAsync(_serverId, default);
        Assert.Empty(runtime.JvmArguments);
        Assert.False(runtime.UseAikarFlags);
        Assert.Equal(runtime.LaunchArguments, ProcessSupervisor.BuildStartInfo(changed, CalciteDistribution.Executable(root), root).ArgumentList);
    }

    private async Task PrepareCalciteAsync()
    {
        var root = _paths!.Instance(_serverId);
        WriteFile(root, CalciteDistribution.LaunchTarget, "#!/bin/sh\nexit 0\n");
        WriteFile(root, CalciteDistribution.ArchiveMarker, CalciteDistribution.ArchiveName());
        WriteFile(root, "server.properties", $"server-port={BackupPort}\n");
        CalciteDistribution.MakeExecutable(root);
        await using (var db = await CreateStateAsync())
        {
            var server = await db.Servers.SingleAsync(x => x.Id == _serverId);
            server.Kind = ServerKind.Calcite;
            server.Port = BackupPort;
            server.LaunchMode = LaunchMode.Native;
            server.LaunchTarget = CalciteDistribution.LaunchTarget;
            server.JavaRuntimeId = string.Empty;
            server.RequiredJavaMajor = 0;
            await db.SaveChangesAsync();
        }
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task Calcite_export_import_validates_platform_before_committing(bool multi, bool incompatible)
    {
        if (!OperatingSystem.IsLinux()) return;
        await PrepareCalciteAsync();
        if (incompatible)
        {
            var other = CalciteDistribution.ArchiveName().Contains("arm64") ? "calcite-linux-x64.tar.gz" : "calcite-linux-arm64.tar.gz";
            WriteFile(_paths!.Instance(_serverId), CalciteDistribution.ArchiveMarker, other);
        }
        var single = _factory!.Services.GetRequiredService<ServerExportService>();
        var multiple = _factory.Services.GetRequiredService<InstanceExportService>();
        var job = multi ? await multiple.QueueAsync(new(false, [_serverId]), default) : await single.QueueAsync(_serverId, default);
        var outcome = await WaitForJobAsync(job.Id);
        Assert.True(outcome.GetProperty("state").GetString() == "Completed", outcome.ToString());
        var archive = multi ? multiple.FilePath(job.Id) : single.FilePath(job.Id);
        var options = new PanelOptions
        {
            DataDirectory = Path.Combine(_root, "import-data"),
            ConfigDirectory = Path.Combine(_root, "import-config"),
            ReservedDiskBytes = 0
        };
        var restored = new PanelPaths(options);
        if (incompatible)
        {
            var error = await Assert.ThrowsAsync<InvalidDataException>(() => ServerExportService.ImportAsync(archive, restored, options, default));
            Assert.Contains("incompatible", error.Message);
            Assert.False(Directory.Exists(restored.Instance(_serverId)));
            return;
        }
        await ServerExportService.ImportAsync(archive, restored, options, default);
        var executable = CalciteDistribution.Executable(restored.Instance(_serverId));
        Assert.True(File.GetUnixFileMode(executable).HasFlag(UnixFileMode.UserExecute));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task Calcite_restore_keeps_the_launcher_and_properties_on_the_same_free_port(bool exclude, bool occupied)
    {
        if (!OperatingSystem.IsLinux()) return;
        await PrepareCalciteAsync();
        if (exclude) await SetExclusionsAsync("server.properties");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var backup = await ReadBackupAsync(x => x.Reason == "Manual");
        Assert.Equal(BackupPort, ReadSnapshot(backup).RestoredPort);
        await using (var db = await CreateStateAsync())
        {
            (await db.Servers.SingleAsync(x => x.Id == _serverId)).Port = SwitchedPort;
            if (occupied)
                db.Servers.Add(new ServerEntity { Id = Guid.NewGuid(), Name = "Other", Version = "26.4.1",
                    Kind = ServerKind.Paper, Port = BackupPort, JavaRuntimeId = JavaId, State = ServerState.Stopped });
            await db.SaveChangesAsync();
        }
        var root = _paths!.Instance(_serverId);
        WriteFile(root, "server.properties", $"server-port={SwitchedPort}\n");
        Task Restore() => backups.RestoreAsync(_serverId, backup.Id, Guid.NewGuid(), default);
        if (occupied && !exclude)
        {
            Assert.Equal("PORT_IN_USE", (await Assert.ThrowsAsync<PanelException>(Restore)).Code);
            Assert.Single(await backups.ListAsync(_serverId, default));
        }
        else
        {
            await Restore();
            var safety = await ReadBackupAsync(x => x.Reason == "Pre-restore safety");
            Assert.Equal(SwitchedPort, ReadSnapshot(safety).RestoredPort);
        }
        var expected = occupied || exclude ? SwitchedPort : BackupPort;
        var restored = await ReadServerAsync();
        Assert.Equal(expected, restored.Port);
        var settings = await _factory.Services.GetRequiredService<PropertiesService>().ReadRuntimeAsync(_serverId, default);
        Assert.Equal(CalciteDistribution.Arguments(expected), settings.LaunchArguments);
        Assert.Contains($"server-port={expected}", await File.ReadAllTextAsync(Path.Combine(root, "server.properties")));
    }

    [Fact]
    public async Task Calcite_installs_without_Java_updates_starts_and_restores_a_runnable_backup()
    {
        if (!OperatingSystem.IsLinux()) return;
        var services = _factory!.Services;
        var downloads = CalciteFixture.Downloads();
        var catalog = ActivatorUtilities.CreateInstance<DistributionCatalogService>(services, downloads);
        var installer = ActivatorUtilities.CreateInstance<ServerInstallerService>(services, downloads, catalog);
        var request = new CreateServerRequest("Native server", ServerKind.Calcite, "26.4.1", null, 1024, 32191, true, Build: "v1.0.1");
        await Assert.ThrowsAsync<PanelException>(() => installer.CreateAsync(request with { EulaAccepted = false }, default));
        await Assert.ThrowsAsync<PanelException>(() => installer.CreateAsync(request with { LoaderVersion = "fabric" }, default));
        await Assert.ThrowsAsync<PanelException>(() => installer.CreateAsync(request with { Kind = ServerKind.Paper }, default));
        var (server, job) = await installer.CreateAsync(request, default);
        var id = server.Id;
        var result = await WaitForJobAsync(job.Id);
        Assert.True(result.GetProperty("state").GetString() == "Completed", result.ToString());
        var root = _paths!.Instance(id);
        Assert.Contains("eula=true", await File.ReadAllTextAsync(Path.Combine(root, "eula.txt")));
        Assert.Contains("server-port=32191", await File.ReadAllTextAsync(Path.Combine(root, "server.properties")));
        Assert.True(File.Exists(Path.Combine(root, "calcite-bin", "libwasmtime.so")));
        Assert.False(File.Exists(Path.Combine(root, "server.jar")));
        Assert.Equal(CalciteDistribution.ArchiveName(), await File.ReadAllTextAsync(Path.Combine(root, CalciteDistribution.ArchiveMarker)));
        var properties = services.GetRequiredService<PropertiesService>();
        var settings = await properties.ReadRuntimeAsync(id, default);
        Assert.Empty(settings.JavaRuntimeId);
        Assert.Equal(["--nogui", "--port", "32191"], settings.LaunchArguments);
        await properties.SaveRuntimeAsync(id, settings with { MaximumMemoryMb = 1536 }, default);
        await Assert.ThrowsAsync<PanelException>(() => properties.SaveRuntimeAsync(id, settings with { JvmArguments = "-Dtest" }, default));
        var config = Path.Combine(root, "calcite.properties");
        await File.AppendAllTextAsync(config, "custom=value\n");
        var update = await installer.QueueUpdateAsync(id, default);
        var updated = await WaitForJobAsync(update.Id);
        Assert.True(updated.GetProperty("state").GetString() == "Completed", updated.ToString());
        await using var db = await CreateStateAsync();
        var stored = await db.Servers.SingleAsync(x => x.Id == id);
        Assert.Equal(LaunchMode.Native, stored.LaunchMode);
        Assert.Equal("v1.0.2", stored.DistributionBuild);
        Assert.Equal(1536, stored.MemoryMb);
        Assert.Contains("custom=value", await File.ReadAllTextAsync(config));
        var supervisor = services.GetRequiredService<ProcessSupervisor>();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await supervisor.StartAsync(id, false, timeout.Token);
        var backups = services.GetRequiredService<BackupService>();
        try { await backups.CreateAsync(id, Guid.NewGuid(), "Manual", timeout.Token); }
        finally { await supervisor.StopAsync(id, default); }
        var backup = Assert.Single(await backups.ListAsync(id, default));
        await backups.RestoreAsync(id, backup.Id, Guid.NewGuid(), timeout.Token);
        var executable = CalciteDistribution.Executable(root);
        Assert.True(File.GetUnixFileMode(executable).HasFlag(UnixFileMode.UserExecute));

        await using var engine = ActivatorUtilities.CreateInstance<RuntimeEngine>(services);
        await engine.InitializeAsync(timeout.Token);
        var launch = new RuntimeLaunchRequest(id, executable, root, settings.LaunchArguments!, 512, 3,
            RuntimeWorkloadKind.Calcite, GamePort: stored.Port);
        await Assert.ThrowsAsync<InvalidDataException>(() => engine.StartAsync(launch with { Arguments = ["-jar", "server.jar"] }, default));
        Assert.Equal(RuntimeProcessState.Running, (await engine.StartAsync(launch, timeout.Token)).State);
        try
        {
            var lease = await engine.AcquireSaveLeaseAsync(id, timeout.Token);
            await engine.ReleaseSaveLeaseAsync(lease, timeout.Token);
        }
        finally { await engine.StopAsync(id, false, default); }
    }
}
