using System.IO.Compression;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Tests;

public sealed class FileManagerServiceTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "mcpanel-files-tests-" + Guid.NewGuid().ToString("N"));

    [Fact]
    public async Task Managed_properties_cannot_bypass_the_settings_editor()
    {
        var (paths, options) = CreatePaths(); var id = Guid.NewGuid();
        var root = paths.Instance(id);
        Directory.CreateDirectory(root);
        await File.WriteAllTextAsync(Path.Combine(root, "server.properties"), "server-port=25565");
        var service = CreateService(paths, options, id, ServerState.Stopped, false);
        var snapshot = await service.ReadSnapshotAsync(id, "server.properties", default);
        Assert.Equal("properties", Assert.Single(service.List(id, "")).ManagedBy);
        await Assert.ThrowsAsync<PanelException>(() => service.WriteTextAsync(id, "server.properties", "server-port=25566", default, snapshot.Revision));
        await Assert.ThrowsAsync<PanelException>(() => service.DeleteAsync(id, "server.properties", default));
        await Assert.ThrowsAsync<PanelException>(() => service.MoveAsync(id, "server.properties", "server.old", default));
        CreateArchive(Path.Combine(root, "config.zip"), ("server.properties", "server-port=25566"));
        await Assert.ThrowsAsync<PanelException>(() => service.PreviewArchiveAsync(id, "config.zip", "", default));
        Assert.Equal("server-port=25565", await File.ReadAllTextAsync(Path.Combine(root, "server.properties")));
    }

    [Fact]
    public async Task Replacement_upload_requires_the_version_the_operator_reviewed()
    {
        var (paths, options) = CreatePaths();
        var id = Guid.NewGuid();
        Directory.CreateDirectory(paths.Instance(id));
        var filePath = Path.Combine(paths.Instance(id), "notes");
        await File.WriteAllTextAsync(filePath, "old");
        var service = CreateService(paths, options, id, ServerState.Stopped, false);
        var reviewed = await service.FileRevisionAsync(id, "notes", default);
        using var contents = new MemoryStream("new"u8.ToArray());
        var file = new Microsoft.AspNetCore.Http.FormFile(contents, 0, 3, "file", "notes");
        await File.WriteAllTextAsync(filePath, "alt");
        var error = await Assert.ThrowsAsync<PanelException>(() => service.UploadAsync(id, "", file, default, true, reviewed.Revision));
        Assert.Equal("FILE_REVISION_CONFLICT", error.Code);
        Assert.Equal("alt", await File.ReadAllTextAsync(filePath));
        await service.UploadAsync(id, "", file, default, true, (await service.FileRevisionAsync(id, "notes", default)).Revision);
        Assert.Equal("new", await File.ReadAllTextAsync(filePath));
    }

    [Fact]
    public async Task Concurrent_file_edit_is_rejected_without_overwriting_the_newer_content()
    {
        var (paths, options) = CreatePaths(); var id = Guid.NewGuid();
        Directory.CreateDirectory(paths.Instance(id));
        await File.WriteAllTextAsync(Path.Combine(paths.Instance(id), "notes.txt"), "motd=old");
        var service = CreateService(paths, options, id, ServerState.Stopped, false);
        var first = await service.ReadSnapshotAsync(id, "notes.txt", default);
        await service.WriteTextAsync(id, "notes.txt", "motd=other-admin", default, first.Revision);
        var error = await Assert.ThrowsAsync<PanelException>(() => service.WriteTextAsync(id, "notes.txt", "motd=my-draft", default, first.Revision));
        Assert.Equal("FILE_REVISION_CONFLICT", error.Code);
        Assert.Equal("motd=other-admin", await File.ReadAllTextAsync(Path.Combine(paths.Instance(id), "notes.txt")));
    }

    [Fact]
    public async Task Moves_directories_without_treating_them_as_files()
    {
        var options = new PanelOptions
        {
            DataDirectory = Path.Combine(_root, "data"),
            ConfigDirectory = Path.Combine(_root, "config")
        };
        var paths = new PanelPaths(options);
        paths.EnsureCreated();
        var serverId = Guid.NewGuid();
        var source = Path.Combine(paths.Instance(serverId), "source");
        Directory.CreateDirectory(source);
        File.WriteAllText(Path.Combine(source, "level.dat"), "world");
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false);

        await service.MoveAsync(serverId, "source", "renamed", CancellationToken.None);

        Assert.False(Directory.Exists(source));
        Assert.Equal("world", File.ReadAllText(Path.Combine(paths.Instance(serverId), "renamed", "level.dat")));
    }

    [Fact]
    public async Task Rejects_moving_a_directory_inside_itself_without_creating_destination_parents()
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var source = Path.Combine(paths.Instance(serverId), "source");
        Directory.CreateDirectory(source);
        await File.WriteAllTextAsync(Path.Combine(source, "level.dat"), "world");
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.MoveAsync(serverId, "source", "source/new-parent/renamed", CancellationToken.None));

        Assert.Equal(400, exception.StatusCode);
        Assert.Equal("VALIDATION_FAILED", exception.Code);
        Assert.Equal("world", await File.ReadAllTextAsync(Path.Combine(source, "level.dat")));
        Assert.False(Directory.Exists(Path.Combine(source, "new-parent")));
    }

    [Fact]
    public async Task Rejects_non_zip_archives_as_structured_validation_errors()
    {
        var options = new PanelOptions
        {
            DataDirectory = Path.Combine(_root, "data"),
            ConfigDirectory = Path.Combine(_root, "config")
        };
        var paths = new PanelPaths(options);
        paths.EnsureCreated();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        Directory.CreateDirectory(instance);
        await File.WriteAllTextAsync(Path.Combine(instance, "invalid.zip"), "not a zip archive");
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.ExtractAsync(serverId, "invalid.zip", "invalid-out", CancellationToken.None));

        Assert.Equal(400, exception.StatusCode);
        Assert.Equal("VALIDATION_FAILED", exception.Code);
        Assert.Equal("The archive is not a valid ZIP file.", exception.Detail);
        Assert.False(Directory.Exists(Path.Combine(instance, "invalid-out")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(paths.Staging));
    }

    [Fact]
    public async Task Rejects_staged_directory_over_existing_file_without_partial_overwrites()
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        var destination = Path.Combine(instance, "destination");
        Directory.CreateDirectory(destination);
        await File.WriteAllTextAsync(Path.Combine(destination, "a.txt"), "original-a");
        await File.WriteAllTextAsync(Path.Combine(destination, "blocked"), "original-blocked");
        CreateArchive(Path.Combine(instance, "conflict.zip"),
            ("a.txt", "replacement-a"),
            ("blocked/child.txt", "new-child"));
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.ExtractAsync(serverId, "conflict.zip", "destination", CancellationToken.None));

        Assert.Equal(409, exception.StatusCode);
        Assert.Equal("VALIDATION_FAILED", exception.Code);
        Assert.Equal("original-a", await File.ReadAllTextAsync(Path.Combine(destination, "a.txt")));
        Assert.Equal("original-blocked", await File.ReadAllTextAsync(Path.Combine(destination, "blocked")));
        Assert.False(Directory.Exists(Path.Combine(destination, "blocked", "child.txt")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(paths.Staging));
    }

    [Fact]
    public async Task Rejects_staged_file_over_existing_directory_without_partial_overwrites()
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        var destination = Path.Combine(instance, "destination");
        Directory.CreateDirectory(Path.Combine(destination, "blocked"));
        await File.WriteAllTextAsync(Path.Combine(destination, "a.txt"), "original-a");
        await File.WriteAllTextAsync(Path.Combine(destination, "blocked", "kept.txt"), "keep-me");
        CreateArchive(Path.Combine(instance, "conflict.zip"),
            ("a.txt", "replacement-a"),
            ("blocked", "replacement-blocked"));
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.ExtractAsync(serverId, "conflict.zip", "destination", CancellationToken.None));

        Assert.Equal(409, exception.StatusCode);
        Assert.Equal("VALIDATION_FAILED", exception.Code);
        Assert.Equal("original-a", await File.ReadAllTextAsync(Path.Combine(destination, "a.txt")));
        Assert.Equal("keep-me", await File.ReadAllTextAsync(Path.Combine(destination, "blocked", "kept.txt")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(paths.Staging));
    }

    [Fact]
    public async Task Merges_compatible_archive_trees_and_overwrites_regular_files()
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        var destination = Path.Combine(instance, "destination");
        Directory.CreateDirectory(Path.Combine(destination, "nested"));
        await File.WriteAllTextAsync(Path.Combine(destination, "replace.txt"), "old");
        await File.WriteAllTextAsync(Path.Combine(destination, "keep.txt"), "keep");
        await File.WriteAllTextAsync(Path.Combine(destination, "nested", "existing.txt"), "existing");
        CreateArchive(Path.Combine(instance, "compatible.zip"),
            ("replace.txt", "new"),
            ("nested/new.txt", "nested-new"));
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false);

        var preview = await service.PreviewArchiveAsync(serverId, "compatible.zip", "destination", default);
        Assert.Equal("destination/replace.txt", Assert.Single(preview.Replacements).Path);
        var unconfirmed = await Assert.ThrowsAsync<PanelException>(() => service.ExtractAsync(serverId, "compatible.zip", "destination", default));
        Assert.Equal("CONFIRM_REPLACEMENTS", unconfirmed.Code);
        await File.WriteAllTextAsync(Path.Combine(destination, "replace.txt"), "changed");
        var stale = await Assert.ThrowsAsync<PanelException>(() => service.ExtractAsync(serverId, "compatible.zip", "destination", default, preview.Revision, true));
        Assert.Equal("ARCHIVE_CHANGED", stale.Code);
        Assert.Equal("changed", await File.ReadAllTextAsync(Path.Combine(destination, "replace.txt")));
        preview = await service.PreviewArchiveAsync(serverId, "compatible.zip", "destination", default);
        await service.ExtractAsync(serverId, "compatible.zip", "destination", CancellationToken.None, preview.Revision, true);

        Assert.Equal("new", await File.ReadAllTextAsync(Path.Combine(destination, "replace.txt")));
        Assert.Equal("keep", await File.ReadAllTextAsync(Path.Combine(destination, "keep.txt")));
        Assert.Equal("existing", await File.ReadAllTextAsync(Path.Combine(destination, "nested", "existing.txt")));
        Assert.Equal("nested-new", await File.ReadAllTextAsync(Path.Combine(destination, "nested", "new.txt")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(paths.Staging));
    }

    [Fact]
    public async Task Rejects_archive_merge_over_symbolic_link_without_changing_link_target()
    {
        if (OperatingSystem.IsWindows()) return;
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        var destination = Path.Combine(instance, "destination");
        Directory.CreateDirectory(destination);
        var outside = Path.Combine(_root, "outside.txt");
        await File.WriteAllTextAsync(outside, "outside-original");
        File.CreateSymbolicLink(Path.Combine(destination, "linked.txt"), outside);
        CreateArchive(Path.Combine(instance, "linked.zip"), ("linked.txt", "replacement"));
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.ExtractAsync(serverId, "linked.zip", "destination", CancellationToken.None));

        Assert.Equal(400, exception.StatusCode);
        Assert.Equal("PATH_OUTSIDE_SERVER", exception.Code);
        Assert.Equal("outside-original", await File.ReadAllTextAsync(outside));
        Assert.NotNull(File.ResolveLinkTarget(Path.Combine(destination, "linked.txt"), false));
        Assert.Empty(Directory.EnumerateFileSystemEntries(paths.Staging));
    }

    [Theory]
    [InlineData(ServerState.Installing)]
    [InlineData(ServerState.Starting)]
    [InlineData(ServerState.Stopping)]
    [InlineData(ServerState.BackingUp)]
    [InlineData(ServerState.Updating)]
    public async Task Transitional_states_reject_mutations_without_filesystem_changes(ServerState state)
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        Directory.CreateDirectory(instance);
        await File.WriteAllTextAsync(Path.Combine(instance, "unchanged.txt"), "original");
        var service = CreateService(paths, options, serverId, state, false);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.CreateAsync(serverId, "new/blocked.txt", false, CancellationToken.None));

        Assert.Equal(409, exception.StatusCode);
        Assert.Equal("SERVER_BUSY", exception.Code);
        Assert.Equal("original", await File.ReadAllTextAsync(Path.Combine(instance, "unchanged.txt")));
        Assert.Equal(["unchanged.txt"], Directory.EnumerateFileSystemEntries(instance).Select(Path.GetFileName));
    }

    [Theory]
    [InlineData(ServerState.Stopped, false)]
    [InlineData(ServerState.Running, true)]
    [InlineData(ServerState.Crashed, false)]
    public async Task Stable_consistent_states_allow_mutations(ServerState state, bool processRunning)
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        Directory.CreateDirectory(paths.Instance(serverId));
        var service = CreateService(paths, options, serverId, state, processRunning);

        await service.CreateAsync(serverId, "created.txt", false, CancellationToken.None);

        Assert.True(File.Exists(Path.Combine(paths.Instance(serverId), "created.txt")));
    }

    [Fact]
    public async Task Gate_servers_expose_regular_files_but_keep_forwarding_secrets_hidden()
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        Directory.CreateDirectory(Path.Combine(instance, "keys"));
        await File.WriteAllTextAsync(Path.Combine(instance, "config.json"), "{\"mode\":\"lite\"}");
        await File.WriteAllTextAsync(Path.Combine(instance, "keys", "velocity.secret"), "do-not-expose");
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false, ServerKind.Gate);

        var entries = service.List(serverId, "");
        var config = await service.ReadTextAsync(serverId, "config.json", CancellationToken.None);
        await service.WriteTextAsync(serverId, "config.json", "{\"mode\":\"classic\"}", CancellationToken.None);

        Assert.Contains(entries, item => item.Name == "config.json");
        Assert.DoesNotContain(entries, item => item.Name == "keys");
        Assert.Equal("{\"mode\":\"lite\"}", config);
        Assert.Equal("{\"mode\":\"classic\"}", await File.ReadAllTextAsync(Path.Combine(instance, "config.json")));
        var readSecret = await Assert.ThrowsAsync<PanelException>(() =>
            service.ReadTextAsync(serverId, "keys/velocity.secret", CancellationToken.None));
        var writeSecret = await Assert.ThrowsAsync<PanelException>(() =>
            service.WriteTextAsync(serverId, "keys/velocity.secret", "replacement", CancellationToken.None));
        Assert.Equal(404, readSecret.StatusCode);
        Assert.Equal(404, writeSecret.StatusCode);
        Assert.Equal("do-not-expose", await File.ReadAllTextAsync(Path.Combine(instance, "keys", "velocity.secret")));
    }

    [Fact]
    public async Task Gate_archive_extraction_cannot_create_or_replace_forwarding_keys()
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var instance = paths.Instance(serverId);
        Directory.CreateDirectory(Path.Combine(instance, "keys"));
        await File.WriteAllTextAsync(Path.Combine(instance, "keys", "velocity.secret"), "original-secret");
        CreateArchive(Path.Combine(instance, "payload.zip"),
            ("readme.txt", "safe"),
            ("keys/velocity.secret", "replacement-secret"));
        var service = CreateService(paths, options, serverId, ServerState.Stopped, false, ServerKind.Gate);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.ExtractAsync(serverId, "payload.zip", "", CancellationToken.None));

        Assert.Equal(404, exception.StatusCode);
        Assert.False(File.Exists(Path.Combine(instance, "readme.txt")));
        Assert.Equal("original-secret", await File.ReadAllTextAsync(Path.Combine(instance, "keys", "velocity.secret")));
    }

    [Theory]
    [InlineData(ServerState.Stopped, true)]
    [InlineData(ServerState.Running, false)]
    public async Task Process_and_state_mismatches_reject_mutations(ServerState state, bool processRunning)
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        Directory.CreateDirectory(paths.Instance(serverId));
        var service = CreateService(paths, options, serverId, state, processRunning);

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.CreateAsync(serverId, "blocked.txt", false, CancellationToken.None));

        Assert.Equal(409, exception.StatusCode);
        Assert.Equal("SERVER_BUSY", exception.Code);
        Assert.False(File.Exists(Path.Combine(paths.Instance(serverId), "blocked.txt")));
    }

    [Fact]
    public async Task Unknown_server_rejects_mutation_without_creating_an_instance_directory()
    {
        var (paths, options) = CreatePaths();
        var serverId = Guid.NewGuid();
        var factory = TestDbFactory<StateDbContext>.State(Path.Combine(options.DataDirectory, $"file-tests-{Guid.NewGuid():N}.db"));
        await using (var db = await factory.CreateDbContextAsync()) await db.Database.EnsureCreatedAsync();
        var service = new FileManagerService(paths, new SafePathResolver(), Options.Create(options), factory, new AsyncKeyedLock(), new FixedProcessStatus(false));

        var exception = await Assert.ThrowsAsync<PanelException>(() =>
            service.CreateAsync(serverId, "blocked.txt", false, CancellationToken.None));

        Assert.Equal(404, exception.StatusCode);
        Assert.Equal("NOT_FOUND", exception.Code);
        Assert.False(Directory.Exists(paths.Instance(serverId)));
    }

    [Theory]
    [InlineData("note.txt")]
    [InlineData("world")]
    public async Task Delete_requires_a_current_confirmation_including_nested_content(string path)
    {
        var (paths, options) = CreatePaths();
        var id = Guid.NewGuid();
        var root = paths.Instance(id);
        Directory.CreateDirectory(Path.Combine(root, "world", "region"));
        var file = Path.Combine(root, path == "world" ? "world/region/note.txt" : path);
        await File.WriteAllTextAsync(file, "first");
        var service = CreateService(paths, options, id, ServerState.Stopped, false);
        var preview = await service.PreviewDeleteAsync(id, path, default);
        Assert.Equal(1, preview.Files);
        Assert.Equal(5, preview.Size);
        await Assert.ThrowsAsync<PanelException>(() => service.DeleteAsync(id, path, default));
        await File.WriteAllTextAsync(file, "other");
        File.SetLastWriteTimeUtc(file, preview.ModifiedAt.UtcDateTime);
        var conflict = await Assert.ThrowsAsync<PanelException>(() => service.DeleteAsync(id, path, default, preview.Revision));
        Assert.Equal("FILE_REVISION_CONFLICT", conflict.Code);
        Assert.Equal("other", await File.ReadAllTextAsync(file));
        var fresh = await service.PreviewDeleteAsync(id, path, default);
        await service.DeleteAsync(id, path, default, fresh.Revision);
        Assert.False(File.Exists(file));
        await Assert.ThrowsAsync<PanelException>(() => service.PreviewDeleteAsync(id, ".", default));
        Assert.True(Directory.Exists(root));
    }

    [Theory]
    [InlineData("before")]
    [InlineData("replaced")]
    [InlineData("restoring")]
    [InlineData("missing-plan")]
    [InlineData("conflict")]
    [InlineData("committed")]
    [InlineData("running")]
    public async Task Startup_resumes_interrupted_extractions_without_clobbering_new_edits(string interruption)
    {
        var (paths, options) = CreatePaths();
        var id = Guid.NewGuid();
        var root = paths.Instance(id);
        Directory.CreateDirectory(root);
        var target = Path.Combine(root, "existing.txt");
        await File.WriteAllTextAsync(target, "original");
        var service = CreateService(paths, options, id, ServerState.Stopped, false);
        var original = await service.FileRevisionAsync(id, "existing.txt", default);
        var transaction = new ExtractionTransaction(paths, id);
        Directory.CreateDirectory(Path.Combine(transaction.Stage, "nested"));
        await File.WriteAllTextAsync(Path.Combine(transaction.Stage, "existing.txt"), "replacement");
        await File.WriteAllTextAsync(Path.Combine(transaction.Stage, "nested/new.txt"), "new");
        await transaction.PrepareAsync(root, [original], default);
        if (interruption != "before") await transaction.ApplyAsync(default);
        var plan = Path.Combine(transaction.Work, "plan.json");
        if (interruption == "missing-plan") File.Move(plan, plan + ".saved");
        if (interruption == "committed")
            DurableFile.WriteJournal(Path.Combine(transaction.Work, "committed"), id, System.Text.Json.JsonSerializerOptions.Default);
        if (interruption == "restoring") File.Move(target, Path.Combine(transaction.Stage, "existing.txt"));
        if (interruption == "conflict") await File.WriteAllTextAsync(target, "later edit");
        var factory = TestDbFactory<StateDbContext>.State(Directory.GetFiles(options.DataDirectory, "file-tests-*.db").Single());
        await using var state = factory.CreateDbContext();
        var server = await state.Servers.SingleAsync();
        if (interruption == "running") { server.State = ServerState.Running; await state.SaveChangesAsync(); }
        var logger = Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance;
        await ExtractionTransaction.RecoverAsync(paths, state, logger, default, persistent: true);
        if (interruption is "conflict" or "running" or "missing-plan")
        {
            Assert.True(server.RecoveryRequired);
            Assert.True(Directory.Exists(transaction.Work));
            Assert.Equal(interruption == "conflict" ? "later edit" : "replacement", await File.ReadAllTextAsync(target));
            if (interruption == "missing-plan") File.Move(plan + ".saved", plan);
            if (interruption == "conflict") await File.WriteAllTextAsync(target, "replacement");
            await ExtractionTransaction.RecoverAsync(paths, state, logger, default, id);
        }
        await ExtractionTransaction.RecoverAsync(paths, state, logger, default);
        Assert.False(server.RecoveryRequired);
        Assert.False(Directory.Exists(transaction.Work));
        Assert.Equal(interruption == "committed" ? "replacement" : "original", await File.ReadAllTextAsync(target));
        Assert.Equal(interruption == "committed", Directory.Exists(Path.Combine(root, "nested")));
    }

    private (PanelPaths Paths, PanelOptions Options) CreatePaths()
    {
        var (options, paths) = TestSupport.CreatePaths(_root);
        return (paths, options);
    }

    private static void CreateArchive(string path, params (string Path, string Content)[] entries) =>
        TestArchives.WriteTextZip(path, entries);

    private FileManagerService CreateService(PanelPaths paths, PanelOptions options, Guid serverId, ServerState state, bool processRunning, ServerKind kind = ServerKind.Vanilla)
    {
        var factory = TestDbFactory<StateDbContext>.State(Path.Combine(options.DataDirectory, $"file-tests-{Guid.NewGuid():N}.db"));
        using (var db = factory.CreateDbContext())
        {
            db.Database.EnsureCreated();
            db.Servers.Add(new ServerEntity
            {
                Id = serverId, Name = "File test", Kind = kind, Version = kind == ServerKind.Gate ? "0.71.1" : "1.20.4",
                State = state, JavaRuntimeId = kind == ServerKind.Gate ? "gate" : "test-java", EulaAcceptedAt = DateTimeOffset.UtcNow
            });
            db.SaveChanges();
        }
        return new FileManagerService(paths, new SafePathResolver(), Options.Create(options), factory, new AsyncKeyedLock(), new FixedProcessStatus(processRunning));
    }

    public void Dispose() => TestSupport.CleanupDirectory(_root);
}
