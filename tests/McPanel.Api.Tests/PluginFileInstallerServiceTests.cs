using System.IO.Compression;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Hubs;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Tests;

public sealed class PluginFileInstallerServiceTests : IDisposable
{
    private const string VelocityDescriptor = """{"id":"motd","name":"MOTD","version":"2.2.5","authors":["Ada"]}""";
    private const string PaperDescriptor = "name: Motd\nversion: 1.0\nmain: example.Motd\n";
    private readonly string _root = Path.Combine(Path.GetTempPath(), $"mcpanel-plugin-file-tests-{Guid.NewGuid():N}");
    private ServiceProvider? _provider;

    [Fact]
    public async Task Files_jar_is_copied_into_a_missing_plugins_folder_and_running_proxy_requires_restart()
    {
        var fixture = await CreateAsync(ServerKind.Velocity, ServerState.Running, running: true);
        var source = Path.Combine(fixture.Root, "uploads", "motd.jar");
        CreateJar(source, ("velocity-plugin.json", VelocityDescriptor));
        Assert.False(Directory.Exists(Path.Combine(fixture.Root, "plugins")));

        var result = await fixture.Installer.InstallFromFilesAsync(fixture.ServerId, "uploads/motd.jar", CancellationToken.None);

        Assert.False(result.AlreadyInstalled);
        Assert.True(result.RestartRequired);
        Assert.Equal("motd.jar", result.FileName);
        Assert.Equal("motd", Assert.Single(result.Plugin.Mods).Id);
        Assert.True(File.Exists(source), "The Files source must be preserved.");
        Assert.Equal(await File.ReadAllBytesAsync(source), await File.ReadAllBytesAsync(Path.Combine(fixture.Root, "plugins", "motd.jar")));
        Assert.Empty(Directory.EnumerateFiles(Path.Combine(fixture.Root, "plugins"), ".*"));
        var listed = Assert.Single(await fixture.Metadata.ListPluginsAsync(fixture.ServerId, CancellationToken.None));
        Assert.Equal(ModParseStatus.Parsed, listed.Status);
        await using var db = await fixture.State.CreateDbContextAsync();
        Assert.True((await db.Servers.SingleAsync(x => x.Id == fixture.ServerId)).RestartRequired);
    }

    [Fact]
    public async Task Completed_install_returns_success_when_console_logging_is_unavailable()
    {
        var fixture = await CreateAsync(ServerKind.Velocity, ServerState.Running, running: true);
        await using var db = await fixture.ConsoleDb.CreateDbContextAsync();
        await db.Database.ExecuteSqlRawAsync("CREATE TRIGGER unavailable BEFORE INSERT ON Lines BEGIN SELECT RAISE(FAIL, 'fixture'); END");
        var result = await fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("plugin.jar", ("velocity-plugin.json", VelocityDescriptor)), CancellationToken.None);
        Assert.False(result.AlreadyInstalled);
        Assert.True(result.RestartRequired);
        Assert.Equal("plugin.jar", Assert.Single(await fixture.Metadata.ListPluginsAsync(fixture.ServerId, default)).FileName);
    }

    [Fact]
    public async Task Upload_accepts_version_optional_and_multi_platform_jars_and_normalizes_the_extension()
    {
        var velocity = await CreateAsync(ServerKind.Velocity);
        var partial = await velocity.Installer.InstallUploadAsync(velocity.ServerId,
            FormFile("Both.JAR", ("velocity-plugin.json", """{"id":"both"}"""), ("plugin.yml", PaperDescriptor)), CancellationToken.None);
        Assert.Equal("Both.jar", partial.FileName);
        Assert.Equal(ModParseStatus.Partial, partial.Plugin.Status);
        Assert.False(partial.RestartRequired);
        Assert.True(File.Exists(Path.Combine(velocity.Root, "plugins", "Both.jar")));

        var paper = await CreateAsync(ServerKind.Paper);
        var installed = await paper.Installer.InstallUploadAsync(paper.ServerId,
            FormFile("both.jar", ("velocity-plugin.json", VelocityDescriptor), ("plugin.yml", PaperDescriptor)), CancellationToken.None);
        Assert.Equal("Motd", installed.Plugin.Mods[0].Name);
    }

    [Fact]
    public async Task Rejects_jars_built_for_another_platform_or_without_a_plugin_descriptor()
    {
        var velocity = await CreateAsync(ServerKind.Velocity);
        var paperOnly = await Assert.ThrowsAsync<PanelException>(() => velocity.Installer.InstallUploadAsync(
            velocity.ServerId, FormFile("paper.jar", ("plugin.yml", PaperDescriptor)), CancellationToken.None));
        Assert.Contains("Paper or Bukkit plugin", paperOnly.Message);

        var paper = await CreateAsync(ServerKind.Paper);
        var velocityOnly = await Assert.ThrowsAsync<PanelException>(() => paper.Installer.InstallUploadAsync(
            paper.ServerId, FormFile("proxy.jar", ("velocity-plugin.json", VelocityDescriptor)), CancellationToken.None));
        Assert.Contains("Velocity plugin", velocityOnly.Message);

        await Assert.ThrowsAsync<PanelException>(() => paper.Installer.InstallUploadAsync(
            paper.ServerId, FormFile("mod.jar", ("fabric.mod.json", "{}")), CancellationToken.None));
        var notZip = new FormFile(new MemoryStream("not a zip"u8.ToArray()), 0, 9, "file", "broken.jar");
        await Assert.ThrowsAsync<PanelException>(() => paper.Installer.InstallUploadAsync(paper.ServerId, notZip, CancellationToken.None));
        await Assert.ThrowsAsync<PanelException>(() => paper.Installer.InstallUploadAsync(
            paper.ServerId, FormFile("plugin.zip", ("plugin.yml", PaperDescriptor)), CancellationToken.None));
        var plugins = Path.Combine(paper.Root, "plugins");
        if (Directory.Exists(plugins)) Assert.Empty(Directory.EnumerateFileSystemEntries(plugins));

        var vanilla = await CreateAsync(ServerKind.Vanilla);
        await Assert.ThrowsAsync<PanelException>(() => vanilla.Installer.InstallUploadAsync(
            vanilla.ServerId, FormFile("motd.jar", ("plugin.yml", PaperDescriptor)), CancellationToken.None));
    }

    [Fact]
    public async Task Identical_files_are_reported_installed_and_differing_collisions_are_rejected()
    {
        var fixture = await CreateAsync(ServerKind.Paper);
        CreateJar(Path.Combine(fixture.Root, "plugins", "motd.jar"), ("plugin.yml", PaperDescriptor));

        var same = await fixture.Installer.InstallFromFilesAsync(fixture.ServerId, "plugins/motd.jar", CancellationToken.None);
        Assert.True(same.AlreadyInstalled);

        var differentName = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd.jar", ("plugin.yml", PaperDescriptor + "description: newer\n")), CancellationToken.None));
        Assert.Equal("PLUGIN_FILE_EXISTS", differentName.Code);

        var duplicateId = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-2.jar", ("plugin.yml", "name: MOTD # bundled build\nversion: 2.0\nmain: example.Motd\n")), CancellationToken.None));
        Assert.Equal("PLUGIN_ALREADY_INSTALLED", duplicateId.Code);
        Assert.False(File.Exists(Path.Combine(fixture.Root, "plugins", "motd-2.jar")));
    }

    [Fact]
    public async Task A_collision_lists_its_replacements_and_only_a_matching_confirmation_replaces_them()
    {
        var fixture = await CreateAsync(ServerKind.Paper);
        var installed = Path.Combine(fixture.Root, "plugins", "motd.jar");
        CreateJar(installed, ("plugin.yml", PaperDescriptor));
        var installedHash = await ExtensionDirectory.Sha512Async(installed, CancellationToken.None);
        const string newer = "name: Motd\nversion: 2.0\nmain: example.Motd\n";

        var conflict = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-paper.jar", ("plugin.yml", newer)), CancellationToken.None));
        Assert.Equal("PLUGIN_ALREADY_INSTALLED", conflict.Code);
        var replacement = Assert.Single((IReadOnlyList<ExtensionReplacementDto>)conflict.Extensions!["replacements"]!);
        Assert.Equal(new ExtensionReplacementFileDto("motd.jar", "Motd", "1.0"), replacement.Installed);
        Assert.Equal(new ExtensionReplacementFileDto("motd-paper.jar", "Motd", "2.0"), replacement.Incoming);
        Assert.Equal(installedHash, replacement.InstalledSha512);
        Assert.Contains("motd.jar", conflict.Detail);

        // A confirmation for other content is not a confirmation of this file.
        await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-paper.jar", ("plugin.yml", newer)), CancellationToken.None, [new("motd.jar", new string('0', 128), replacement.IncomingSha512)]));
        Assert.True(File.Exists(installed));
        // Nor is a confirmation of this file for another incoming JAR, nor one without the incoming content.
        await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-paper.jar", ("plugin.yml", newer + "description: changed\n")), CancellationToken.None,
            [new("motd.jar", installedHash, replacement.IncomingSha512)]));
        var missing = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-paper.jar", ("plugin.yml", newer)), CancellationToken.None, [new("motd.jar", installedHash)]));
        Assert.Equal("VALIDATION_FAILED", missing.Code);
        Assert.True(File.Exists(installed));

        var result = await fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-paper.jar", ("plugin.yml", newer)), CancellationToken.None, [new("motd.jar", installedHash, replacement.IncomingSha512)]);
        Assert.False(result.AlreadyInstalled);
        Assert.Equal(["motd.jar"], result.ReplacedFiles);
        Assert.False(File.Exists(installed));
        Assert.True(File.Exists(Path.Combine(fixture.Root, "plugins", "motd-paper.jar")));
        Assert.Empty(Directory.GetDirectories(Path.Combine(fixture.Root, "..", "..", "staging"), "extension-replace-*"));

        // The same file name with other content is offered too, and replaced in place once confirmed.
        var sameName = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-paper.jar", ("plugin.yml", newer + "description: rebuilt\n")), CancellationToken.None));
        Assert.Equal("PLUGIN_FILE_EXISTS", sameName.Code);
        var inPlace = Assert.Single((IReadOnlyList<ExtensionReplacementDto>)sameName.Extensions!["replacements"]!);
        await fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd-paper.jar", ("plugin.yml", newer + "description: rebuilt\n")), CancellationToken.None,
            [new(inPlace.Installed.FileName, inPlace.InstalledSha512, inPlace.IncomingSha512)]);
        Assert.Single(Directory.GetFiles(Path.Combine(fixture.Root, "plugins")));
        Assert.NotEqual(inPlace.InstalledSha512,
            await ExtensionDirectory.Sha512Async(Path.Combine(fixture.Root, "plugins", "motd-paper.jar"), CancellationToken.None));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Protects_the_velocity_secret_as_source_and_target_and_waits_for_a_repaired_config(bool absolute)
    {
        var fixture = await CreateAsync(ServerKind.Velocity);
        var secret = absolute ? Path.Combine(fixture.Root, "plugins", "secret.jar") : "plugins/secret.jar";
        await File.WriteAllTextAsync(Path.Combine(fixture.Root, "velocity.toml"),
            $"config-version = \"2.7\"\nforwarding-secret-file = {VelocityToml.Quote(secret)}\n");
        CreateJar(Path.Combine(fixture.Root, "forwarding.secret"), ("velocity-plugin.json", VelocityDescriptor));

        var source = await Assert.ThrowsAsync<PanelException>(() =>
            fixture.Installer.InstallFromFilesAsync(fixture.ServerId, "forwarding.secret", CancellationToken.None));
        Assert.Equal(404, source.StatusCode);
        var target = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("secret.jar", ("velocity-plugin.json", VelocityDescriptor)), CancellationToken.None));
        Assert.Equal("PLUGIN_TARGET_PROTECTED", target.Code);
        Assert.False(File.Exists(Path.Combine(fixture.Root, "plugins", "secret.jar")));

        CreateJar(Path.Combine(fixture.Root, "plugins", "secret.jar"), ("velocity-plugin.json", VelocityDescriptor));
        var hiddenSource = await Assert.ThrowsAsync<PanelException>(() =>
            fixture.Installer.InstallFromFilesAsync(fixture.ServerId, "plugins/secret.jar", CancellationToken.None));
        Assert.Equal(404, hiddenSource.StatusCode);
        CreateJar(Path.Combine(fixture.Root, "plugins", "visible.jar"), ("velocity-plugin.json", VelocityDescriptor));
        var visible = await fixture.Metadata.ListPluginsAsync(fixture.ServerId, CancellationToken.None);
        Assert.Equal("visible.jar", Assert.Single(visible).FileName);
        await File.WriteAllTextAsync(Path.Combine(fixture.Root, "velocity.toml"), "config-version = [\n");
        Assert.Empty(await fixture.Metadata.ListPluginsAsync(fixture.ServerId, CancellationToken.None));
        var repair = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("motd.jar", ("velocity-plugin.json", VelocityDescriptor)), CancellationToken.None));
        Assert.Equal("VELOCITY_CONFIG_REPAIR_REQUIRED", repair.Code);
        File.Delete(Path.Combine(fixture.Root, "velocity.toml"));
        CreateJar(Path.Combine(fixture.Root, "motd.jar"), ("velocity-plugin.json", VelocityDescriptor));
        var missing = await Assert.ThrowsAsync<PanelException>(() =>
            fixture.Installer.InstallFromFilesAsync(fixture.ServerId, "motd.jar", CancellationToken.None));
        Assert.Equal("VELOCITY_CONFIG_REPAIR_REQUIRED", missing.Code);
        Assert.False(File.Exists(Path.Combine(fixture.Root, "plugins", "motd.jar")));
    }

    [Fact]
    public async Task Rejects_path_escapes_links_and_unstable_servers()
    {
        var fixture = await CreateAsync(ServerKind.Paper);
        var outside = Path.Combine(_root, "outside");
        CreateJar(Path.Combine(outside, "escape.jar"), ("plugin.yml", PaperDescriptor));

        var escape = await Assert.ThrowsAsync<PanelException>(() =>
            fixture.Installer.InstallFromFilesAsync(fixture.ServerId, "../../../../outside/escape.jar", CancellationToken.None));
        Assert.Equal("PATH_OUTSIDE_SERVER", escape.Code);
        File.CreateSymbolicLink(Path.Combine(fixture.Root, "linked.jar"), Path.Combine(outside, "escape.jar"));
        var linkedSource = await Assert.ThrowsAsync<PanelException>(() =>
            fixture.Installer.InstallFromFilesAsync(fixture.ServerId, "linked.jar", CancellationToken.None));
        Assert.Equal("PATH_OUTSIDE_SERVER", linkedSource.Code);

        Directory.CreateSymbolicLink(Path.Combine(fixture.Root, "plugins"), outside);
        var linkedTarget = await Assert.ThrowsAsync<PanelException>(() => fixture.Installer.InstallUploadAsync(fixture.ServerId,
            FormFile("other.jar", ("plugin.yml", "name: Other\nversion: 1\n")), CancellationToken.None));
        Assert.Equal("PATH_OUTSIDE_SERVER", linkedTarget.Code);
        Assert.False(File.Exists(Path.Combine(outside, "other.jar")));
        Assert.Empty(await fixture.Metadata.ListPluginsAsync(fixture.ServerId, CancellationToken.None));

        var starting = await CreateAsync(ServerKind.Paper, ServerState.Starting, running: true);
        var busy = await Assert.ThrowsAsync<PanelException>(() => starting.Installer.InstallUploadAsync(starting.ServerId,
            FormFile("motd.jar", ("plugin.yml", PaperDescriptor)), CancellationToken.None));
        Assert.Equal("SERVER_BUSY", busy.Code);
    }

    [Fact]
    public void Shared_destination_rules_confine_modrinth_installs_too()
    {
        var root = Path.Combine(_root, "instance");
        Directory.CreateDirectory(root);
        var resolver = new SafePathResolver();
        File.WriteAllText(Path.Combine(root, "velocity.toml"), "forwarding-secret-file = \"plugins/secret.jar\"\n");
        var velocity = VelocityProxyService.SecretScope(root);

        var directory = ExtensionDirectory.Prepare(resolver, root, "plugins", velocity);
        Assert.True(Directory.Exists(directory));
        Assert.Equal("PLUGIN_TARGET_PROTECTED", Assert.Throws<PanelException>(() =>
            ExtensionDirectory.Target(resolver, root, "plugins", "secret.jar", velocity)).Code);
        Assert.Throws<PanelException>(() => ExtensionDirectory.Target(resolver, root, "plugins", "../escape.jar", velocity));
        Assert.Throws<PanelException>(() => ExtensionDirectory.Target(resolver, root, "plugins", ".hidden.jar", velocity));
        File.WriteAllText(Path.Combine(root, "velocity.toml"), "[broken");
        Assert.Equal("VELOCITY_CONFIG_REPAIR_REQUIRED", Assert.Throws<PanelException>(() =>
            ExtensionDirectory.Prepare(resolver, root, "plugins", VelocityProxyService.SecretScope(root))).Code);
    }

    private async Task<Fixture> CreateAsync(ServerKind kind, ServerState state = ServerState.Stopped, bool running = false)
    {
        var suffix = Guid.NewGuid().ToString("N");
        var options = new PanelOptions
        {
            DataDirectory = Path.Combine(_root, suffix, "data"),
            ConfigDirectory = Path.Combine(_root, suffix, "config")
        };
        var paths = new PanelPaths(options);
        paths.EnsureCreated();
        var state_ = new Factory<StateDbContext>(new DbContextOptionsBuilder<StateDbContext>()
            .UseSqlite($"Data Source={Path.Combine(options.DataDirectory, "state.db")}").Options, o => new StateDbContext(o));
        var consoleFactory = new Factory<ConsoleDbContext>(new DbContextOptionsBuilder<ConsoleDbContext>()
            .UseSqlite($"Data Source={Path.Combine(options.DataDirectory, "console.db")}").Options, o => new ConsoleDbContext(o));
        var serverId = Guid.NewGuid();
        await using (var db = await state_.CreateDbContextAsync())
        {
            await db.Database.EnsureCreatedAsync();
            db.Servers.Add(new ServerEntity
            {
                Id = serverId, Name = "Plugins", Kind = kind, Version = kind == ServerKind.Velocity ? "3.4.0" : "1.21.1",
                JavaRuntimeId = "java", EulaAcceptedAt = DateTimeOffset.UtcNow, State = state
            });
            await db.SaveChangesAsync();
        }
        await using (var db = await consoleFactory.CreateDbContextAsync()) await db.Database.EnsureCreatedAsync();
        var root = paths.Instance(serverId);
        Directory.CreateDirectory(root);
        if (kind == ServerKind.Velocity)
            await File.WriteAllTextAsync(Path.Combine(root, "velocity.toml"), "config-version = \"2.7\"\n");

        if (_provider is null)
        {
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddSignalR();
            _provider = services.BuildServiceProvider();
        }
        var console = new ConsoleService(consoleFactory, state_, _provider.GetRequiredService<IHubContext<PanelHub>>(),
            new SessionAudience(), Options.Create(options), NullLogger<ConsoleService>.Instance);
        var metadata = new ModMetadataService(paths, state_, Options.Create(options));
        var installer = new PluginFileInstallerService(paths, new SafePathResolver(), Options.Create(options), state_,
            new AsyncKeyedLock(), new FixedProcessStatus(running), metadata, console);
        return new Fixture(installer, metadata, state_, consoleFactory, serverId, root);
    }

    private static FormFile FormFile(string name, params (string Path, string Content)[] entries)
    {
        var buffer = new MemoryStream();
        using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
            foreach (var item in entries)
            {
                using var writer = new StreamWriter(archive.CreateEntry(item.Path).Open());
                writer.Write(item.Content);
            }
        buffer.Position = 0;
        return new FormFile(buffer, 0, buffer.Length, "file", name);
    }

    private static void CreateJar(string path, params (string Path, string Content)[] entries)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using var archive = ZipFile.Open(path, ZipArchiveMode.Create);
        foreach (var item in entries)
        {
            using var writer = new StreamWriter(archive.CreateEntry(item.Path).Open());
            writer.Write(item.Content);
        }
    }

    private sealed record Fixture(
        PluginFileInstallerService Installer, ModMetadataService Metadata, IDbContextFactory<StateDbContext> State, IDbContextFactory<ConsoleDbContext> ConsoleDb,
        Guid ServerId, string Root);

    private sealed class Factory<T>(DbContextOptions<T> options, Func<DbContextOptions<T>, T> create) : IDbContextFactory<T>
        where T : DbContext
    {
        public T CreateDbContext() => create(options);
        public Task<T> CreateDbContextAsync(CancellationToken cancellationToken = default) => Task.FromResult(CreateDbContext());
    }

    private sealed class FixedProcessStatus(bool running) : IServerProcessStatus
    {
        public bool IsRunning(Guid id) => running;
    }

    public void Dispose()
    {
        _provider?.Dispose();
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }
}
