using System.IO.Compression;
using System.Net;
using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace McPanel.Api.Tests;

public sealed class BackupExclusionsTests
{
    [Fact]
    public void Normalize_trims_deduplicates_and_collapses_nested_paths()
    {
        var result = BackupExclusions.Normalize(["  bluemap/ ", "", "world/region", "bluemap/web", "bluemap", "world/region", "logs/latest.log"]);

        Assert.Equal(["bluemap", "logs/latest.log", "world/region"], result);
    }

    [Theory]
    [InlineData("/bluemap")]
    [InlineData("~/bluemap")]
    [InlineData("C:bluemap")]
    [InlineData("../other")]
    [InlineData("world/../../etc")]
    [InlineData("./bluemap")]
    [InlineData("world//region")]
    [InlineData("world\\region")]
    [InlineData("logs/*.gz")]
    [InlineData("bluemap?")]
    [InlineData("blue\u0001map")]
    [InlineData("/")]
    public void Normalize_rejects_paths_that_are_not_confined_literals(string path)
    {
        var exception = Assert.Throws<PanelException>(() => BackupExclusions.Normalize([path]));
        Assert.Equal("BACKUP_EXCLUSION_INVALID", exception.Code);
    }

    [Fact]
    public void Normalize_limits_the_number_of_paths()
    {
        Assert.Equal(BackupExclusions.MaxPaths, BackupExclusions.Normalize(Enumerable.Range(0, BackupExclusions.MaxPaths).Select(x => $"p{x}")).Length);
        Assert.Throws<PanelException>(() => BackupExclusions.Normalize(Enumerable.Range(0, BackupExclusions.MaxPaths + 1).Select(x => $"p{x}")));
    }

    [Fact]
    public void Stored_lists_must_already_be_normalized()
    {
        Assert.Empty(BackupExclusions.Read(null));
        Assert.Equal(["bluemap"], BackupExclusions.Read("[\"bluemap\"]"));
        Assert.Throws<InvalidDataException>(() => BackupExclusions.Read("[\"../x\"]"));
        Assert.Throws<InvalidDataException>(() => BackupExclusions.Read("[\"b\",\"a\"]"));
        Assert.Throws<InvalidDataException>(() => BackupExclusions.Read("{"));
        Assert.Null(BackupExclusions.Sanitize("[\"/etc\"]"));
        Assert.Equal("[\"a\",\"b\"]", BackupExclusions.Sanitize("[\"b\",\"a/c\",\"a\"]"));
    }

    [Fact]
    public void Covers_matches_the_path_and_its_children_only()
    {
        string[] paths = ["bluemap", "world/region"];
        Assert.True(BackupExclusions.Covers(paths, "bluemap"));
        Assert.True(BackupExclusions.Covers(paths, "bluemap/web/index.html"));
        Assert.False(BackupExclusions.Covers(paths, "bluemap2"));
        Assert.False(BackupExclusions.Covers(paths, "world"));
    }

    [Fact]
    public void Covers_and_walk_treat_a_literal_backslash_as_part_of_the_file_name()
    {
        if (Path.DirectorySeparatorChar == '\\') return; // Windows file names cannot hold a backslash.
        Assert.False(BackupExclusions.Covers(["a/b"], "a\\b"));
        Assert.False(BackupExclusions.Covers(["a"], "a\\b"));
        Assert.True(BackupExclusions.Covers(["a"], Path.Combine("a", "b")));

        var root = Path.Combine(Path.GetTempPath(), "exclusion-walk-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "a", "b"));
            File.WriteAllText(Path.Combine(root, "a", "b", "x"), "excluded");
            File.WriteAllText(Path.Combine(root, "a\\b"), "kept");
            var walked = ArchiveIO.Walk(root, new HashSet<string>(["a/b"], StringComparer.Ordinal))
                .Select(x => ArchiveIO.ToArchivePath(Path.GetRelativePath(root, x.FullName))).Order(StringComparer.Ordinal);
            Assert.Equal(["a", "a\\b"], walked);
        }
        finally { Directory.Delete(root, true); }
    }
}

public sealed partial class ApiValidationRegressionTests
{
    [Fact]
    public async Task Backup_settings_round_trip_normalized_paths_and_reject_invalid_input()
    {
        var service = _factory!.Services.GetRequiredService<BackupService>();
        var revision = (await service.GetSettingsAsync(_serverId,default)).Revision;
        using (var saved = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/backups/settings",
                   JsonSerializer.Serialize(new { revision, excludedPaths = new[] { "bluemap/", "bluemap/web", "logs/latest.log" } })))
        {
            Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
            using var body = JsonDocument.Parse(await saved.Content.ReadAsStringAsync());
            Assert.Equal(["bluemap", "logs/latest.log"], body.RootElement.GetProperty("excludedPaths").EnumerateArray().Select(x => x.GetString()));
        }
        using (var stale = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/backups/settings",
                   JsonSerializer.Serialize(new { revision, excludedPaths = new[] { "new" } })))
            await AssertProblemAsync(stale,HttpStatusCode.Conflict,"BACKUP_EXCLUSIONS_CHANGED");

        using (var invalidSpace = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/backups/settings",
                   JsonSerializer.Serialize(new { excludedPaths = new[] { "maps /" } })))
            await AssertProblemAsync(invalidSpace, HttpStatusCode.BadRequest, "BACKUP_EXCLUSION_INVALID");

        using (var read = await _client!.GetAsync($"/api/v1/servers/{_serverId}/backups/settings"))
        {
            using var body = JsonDocument.Parse(await read.Content.ReadAsStringAsync());
            Assert.Equal(["bluemap", "logs/latest.log"], body.RootElement.GetProperty("excludedPaths").EnumerateArray().Select(x => x.GetString()));
        }

        using (var invalid = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/backups/settings",
                   JsonSerializer.Serialize(new { excludedPaths = new[] { "../outside" } })))
            await AssertProblemAsync(invalid, HttpStatusCode.BadRequest, "BACKUP_EXCLUSION_INVALID");
        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateSymbolicLink(Path.Combine(_paths!.Instance(_serverId), "linked"), _root);
            using var linked = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/backups/settings",
                JsonSerializer.Serialize(new { excludedPaths = new[] { "linked/data" } }));
            await AssertProblemAsync(linked, HttpStatusCode.BadRequest, "BACKUP_EXCLUSION_INVALID");
        }
        Assert.Equal("[\"bluemap\",\"logs/latest.log\"]", (await ReadServerAsync()).BackupExclusionsJson);
    }

    [Fact]
    public async Task Configured_backups_leave_out_excluded_paths_while_exports_stay_complete()
    {
        var instance = _paths!.Instance(_serverId);
        WriteFile(instance, "bluemap/web/tiles/0.png", "tile");
        WriteFile(instance, "logs/latest.log", "log");
        WriteFile(instance, "logs/keep.log", "keep");
        await SetExclusionsAsync("bluemap", "logs/latest.log");
        var backups = _factory!.Services.GetRequiredService<BackupService>();

        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var manual = await ReadBackupAsync(x => x.Reason == "Manual");
        Assert.Equal("[\"bluemap\",\"logs/latest.log\"]", manual.ExcludedPathsJson);
        var entries = ArchiveEntries(manual);
        Assert.Contains("server.jar", entries);
        Assert.Contains("logs/keep.log", entries);
        Assert.DoesNotContain(entries, x => x.StartsWith("bluemap", StringComparison.Ordinal) || x == "logs/latest.log");
        var listed = Assert.Single(await backups.ListAsync(_serverId, default));
        Assert.Equal(["bluemap", "logs/latest.log"], listed.ExcludedPaths);

        // Exports call the locked capture directly without exclusions and stay complete.
        var complete = await backups.CreateLockedAsync(_serverId, Guid.NewGuid(), "Server export", default);
        Assert.Null(complete.ExcludedPathsJson);
        Assert.Contains("bluemap/web/tiles/0.png", ArchiveEntries(complete));
    }

    [Fact]
    public async Task Core_change_backup_applies_exclusions_while_server_and_instance_exports_include_excluded_files()
    {
        var instance = _paths!.Instance(_serverId);
        WriteFile(instance, "bluemap/web/tiles/0.png", "tile");
        WriteFile(instance, "logs/latest.log", "log");
        WriteFile(instance, "logs/keep.log", "keep");
        await File.WriteAllBytesAsync(Path.Combine(instance, "existing-custom.jar"), CreateExecutableJar());
        await SetExclusionsAsync("bluemap", "logs/latest.log");

        // Pre-core-change backup applies the instance's configured exclusions.
        var changeRequest = new
        {
            kind = "CustomJar",
            version = "1.21.8",
            javaRuntimeId = JavaId,
            includeExperimental = false,
            createBackup = true,
            existingJarPath = "existing-custom.jar",
            clientRequestId = Guid.NewGuid()
        };
        using (var response = await SendJsonAsync(HttpMethod.Post,
                   $"/api/v1/servers/{_serverId}/software/change", JsonSerializer.Serialize(changeRequest)))
        {
            Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
            using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            var completed = await WaitForJobAsync(document.RootElement.GetProperty("id").GetGuid());
            Assert.Equal("Completed", completed.GetProperty("state").GetString());
        }

        var preChange = await ReadBackupAsync(x => x.Reason == "Before server core change");
        Assert.Equal("[\"bluemap\",\"logs/latest.log\"]", preChange.ExcludedPathsJson);
        var preChangeEntries = ArchiveEntries(preChange);
        Assert.Contains("logs/keep.log", preChangeEntries);
        Assert.DoesNotContain(preChangeEntries, x => x.StartsWith("bluemap", StringComparison.Ordinal) || x == "logs/latest.log");

        // Single-server export and multi-instance export always include backup-excluded files.
        var serverExports = _factory!.Services.GetRequiredService<ServerExportService>();
        var serverExportJob = await serverExports.QueueAsync(_serverId, default);
        var serverExportOutcome = await WaitForJobAsync(serverExportJob.Id);
        Assert.Equal("Completed", serverExportOutcome.GetProperty("state").GetString());

        var singleStage = Path.Combine(_root, "inspect-single-export-exclusions");
        await RecoveryArchive.ExtractAsync(serverExports.FilePath(serverExportJob.Id), singleStage,
            long.MaxValue, int.MaxValue, 0, default);
        Assert.Equal("tile", await File.ReadAllTextAsync(Path.Combine(singleStage, "instance", "bluemap", "web", "tiles", "0.png")));
        Assert.Equal("log", await File.ReadAllTextAsync(Path.Combine(singleStage, "instance", "logs", "latest.log")));

        var instanceExports = _factory.Services.GetRequiredService<InstanceExportService>();
        var instanceExportJob = await instanceExports.QueueAsync(new(false, [_serverId]), default);
        var instanceExportOutcome = await WaitForJobAsync(instanceExportJob.Id);
        Assert.Equal("Completed", instanceExportOutcome.GetProperty("state").GetString());

        var multiStage = Path.Combine(_root, "inspect-multi-export-exclusions");
        await RecoveryArchive.ExtractAsync(instanceExports.FilePath(instanceExportJob.Id), multiStage,
            long.MaxValue, int.MaxValue, 0, default);
        var exportedInstance = Path.Combine(multiStage, "instances", _serverId.ToString("N"));
        Assert.Equal("tile", await File.ReadAllTextAsync(Path.Combine(exportedInstance, "bluemap", "web", "tiles", "0.png")));
        Assert.Equal("log", await File.ReadAllTextAsync(Path.Combine(exportedInstance, "logs", "latest.log")));
    }

    [Fact]
    public async Task Core_change_with_backup_requires_the_current_launch_target()
    {
        var original = await ReadServerAsync();
        var instance = _paths!.Instance(_serverId);
        await File.WriteAllBytesAsync(Path.Combine(instance, "existing-custom.jar"), CreateExecutableJar());
        await SetExclusionsAsync(original.LaunchTarget);
        var request = new ChangeServerSoftwareRequest(ServerKind.CustomJar, "1.21.8", JavaId,
            ExistingJarPath: "existing-custom.jar");

        var software = _factory!.Services.GetRequiredService<ServerSoftwareService>();
        var job = await software.QueueChangeAsync(_serverId, request, default);
        var outcome = await WaitForJobAsync(job.Id);

        Assert.Equal("Failed", outcome.GetProperty("state").GetString());
        Assert.Contains("pre-change backup must include the current launch target", outcome.GetProperty("error").GetString());
        var current = await ReadServerAsync();
        Assert.Equal(original.LaunchTarget, current.LaunchTarget);
        Assert.Equal(original.Kind, current.Kind);
        Assert.Equal(ServerState.Stopped, current.State);
        Assert.Empty(await _factory.Services.GetRequiredService<BackupService>().ListAsync(_serverId, default));
    }

    [Fact]
    public async Task Core_change_with_backup_preserves_an_excluded_file_the_installer_would_replace()
    {
        var original = await ReadServerAsync();
        var instance = _paths!.Instance(_serverId);
        const string stagedPath = "custom-server.jar";
        Assert.NotEqual(stagedPath, original.LaunchTarget);
        WriteFile(instance, stagedPath, "original content");
        await SetExclusionsAsync(stagedPath);
        using var upload = await UploadCustomJarAsync(stagedPath, CreateExecutableJar());
        Assert.Equal(HttpStatusCode.OK, upload.StatusCode);
        using var document = JsonDocument.Parse(await upload.Content.ReadAsStringAsync());
        var request = new ChangeServerSoftwareRequest(ServerKind.CustomJar, "1.21.8", JavaId,
            CustomJarImportToken: document.RootElement.GetProperty("token").GetString());

        var software = _factory!.Services.GetRequiredService<ServerSoftwareService>();
        var job = await software.QueueChangeAsync(_serverId, request, default);
        var outcome = await WaitForJobAsync(job.Id);

        Assert.Equal("Failed", outcome.GetProperty("state").GetString());
        Assert.Contains($"pre-change backup must include the staged core path ({stagedPath})", outcome.GetProperty("error").GetString());
        var current = await ReadServerAsync();
        Assert.Equal(original.LaunchTarget, current.LaunchTarget);
        Assert.Equal(ServerState.Stopped, current.State);
        Assert.Equal("original content", await File.ReadAllTextAsync(Path.Combine(instance, stagedPath)));
    }

    [Fact]
    public async Task Restore_keeps_live_excluded_data_even_after_the_settings_change()
    {
        var instance = _paths!.Instance(_serverId);
        WriteFile(instance, "bluemap/web/tiles/0.png", "old tile");
        WriteFile(instance, "world/level.dat", "backed up world");
        await SetExclusionsAsync("bluemap");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");

        WriteFile(instance, "bluemap/web/tiles/0.png", "changed tile");
        WriteFile(instance, "bluemap/web/tiles/1.png", "new tile");
        WriteFile(instance, "world/level.dat", "changed world");
        WriteFile(instance, "new-file.txt", "added after the backup");
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(Path.Combine(instance, "bluemap", "web", "tiles", "1.png"), UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead);
            File.SetUnixFileMode(Path.Combine(instance, "bluemap"), UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute | UnixFileMode.GroupRead | UnixFileMode.GroupExecute);
        }
        var keptModified = File.GetLastWriteTimeUtc(Path.Combine(instance, "bluemap", "web", "tiles", "1.png"));
        await SetExclusionsAsync();

        await backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default);

        Assert.Equal("backed up world", await File.ReadAllTextAsync(Path.Combine(instance, "world", "level.dat")));
        Assert.False(File.Exists(Path.Combine(instance, "new-file.txt")));
        Assert.Equal("changed tile", await File.ReadAllTextAsync(Path.Combine(instance, "bluemap", "web", "tiles", "0.png")));
        Assert.Equal("new tile", await File.ReadAllTextAsync(Path.Combine(instance, "bluemap", "web", "tiles", "1.png")));
        Assert.Equal(keptModified, File.GetLastWriteTimeUtc(Path.Combine(instance, "bluemap", "web", "tiles", "1.png")));
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead,
                File.GetUnixFileMode(Path.Combine(instance, "bluemap", "web", "tiles", "1.png")));
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute | UnixFileMode.GroupRead | UnixFileMode.GroupExecute,
                File.GetUnixFileMode(Path.Combine(instance, "bluemap")));
            // Restored files outside the kept path are still normalized.
            Assert.True((File.GetUnixFileMode(Path.Combine(instance, "world", "level.dat")) & UnixFileMode.GroupWrite) != 0);
        }
        var safety = await ReadBackupAsync(x => x.Reason == "Pre-restore safety");
        Assert.Equal("[\"bluemap\"]", safety.ExcludedPathsJson);
        Assert.DoesNotContain(ArchiveEntries(safety), x => x.StartsWith("bluemap", StringComparison.Ordinal));
        Assert.Contains("new-file.txt", ArchiveEntries(safety));
        Assert.Empty(Directory.EnumerateFileSystemEntries(_paths.Staging, "backup-restore-*"));
    }

    [Fact]
    public async Task Restoring_a_complete_backup_replaces_paths_the_settings_now_exclude()
    {
        var instance = _paths!.Instance(_serverId);
        WriteFile(instance, "bluemap/web/0.png", "backed up");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");
        Assert.Null(source.ExcludedPathsJson);
        WriteFile(instance, "bluemap/web/0.png", "changed");
        WriteFile(instance, "bluemap/web/1.png", "new");
        await SetExclusionsAsync("bluemap");

        await backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default);

        Assert.Equal("backed up", await File.ReadAllTextAsync(Path.Combine(instance, "bluemap", "web", "0.png")));
        Assert.False(File.Exists(Path.Combine(instance, "bluemap", "web", "1.png")));
        Assert.Null((await ReadBackupAsync(x => x.Reason == "Pre-restore safety")).ExcludedPathsJson);
    }

    [Fact]
    public async Task Restore_refuses_to_apply_old_core_metadata_to_an_excluded_launch_target()
    {
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await SetExclusionsAsync("server.jar");
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");
        var root = _paths!.Instance(_serverId);
        WriteFile(root, "server.jar", "upgraded server");
        await using (var db = await CreateStateAsync())
        {
            var server = await db.Servers.SingleAsync(x => x.Id == _serverId);
            server.Version = "1.21.8";
            server.RequiredJavaMajor = 21;
            await db.SaveChangesAsync();
        }

        var exception = await Assert.ThrowsAsync<PanelException>(() => backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default));

        Assert.Equal("BACKUP_EXCLUSION_CONFLICT", exception.Code);
        Assert.Equal("1.21.8", (await ReadServerAsync()).Version);
        Assert.Equal("upgraded server", File.ReadAllText(Path.Combine(root, "server.jar")));
        Assert.Single(await backups.ListAsync(_serverId, default));
    }

    [Fact]
    public async Task Restore_refuses_a_kept_path_blocked_by_a_backed_up_file_without_changing_anything()
    {
        var instance = _paths!.Instance(_serverId);
        WriteFile(instance, "maps", "a file in the backup");
        await SetExclusionsAsync("maps/web");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");
        File.Delete(Path.Combine(instance, "maps"));
        WriteFile(instance, "maps/web/index.html", "live");

        var exception = await Assert.ThrowsAsync<PanelException>(() => backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default));

        Assert.Equal("BACKUP_EXCLUSION_CONFLICT", exception.Code);
        Assert.Equal("live", await File.ReadAllTextAsync(Path.Combine(instance, "maps", "web", "index.html")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(_paths.Staging, "backup-restore-*"));
    }

    [Fact]
    public async Task Restore_refuses_a_kept_path_under_a_live_symbolic_link()
    {
        if (OperatingSystem.IsWindows()) return;
        var instance = _paths!.Instance(_serverId);
        await SetExclusionsAsync("maps/web");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");
        var outside = Path.Combine(_root, "outside-maps");
        WriteFile(outside, "web/index.html", "outside");
        Directory.CreateSymbolicLink(Path.Combine(instance, "maps"), outside);

        var exception = await Assert.ThrowsAsync<PanelException>(() => backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default));

        Assert.Equal("BACKUP_EXCLUSION_CONFLICT", exception.Code);
        Assert.Equal("outside", await File.ReadAllTextAsync(Path.Combine(outside, "web", "index.html")));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public async Task Restore_recovery_returns_or_keeps_excluded_live_data(bool commitRecorded, bool crashBeforeStageActivation)
    {
        var instance = _paths!.Instance(_serverId);
        WriteFile(instance, "bluemap/web/0.png", "live tile");
        WriteFile(instance, "world/level.dat", "live world");
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(Path.Combine(instance, "bluemap", "web", "0.png"), UnixFileMode.UserRead | UnixFileMode.UserWrite);
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        var original = SoftwareActivationService.SoftwareMetadataSnapshot.Capture(await ReadServerAsync());
        var transaction = new BackupService.RestoreTransaction(
            _paths, Guid.NewGuid(), _serverId, original, original, false, false, ["bluemap"]);
        WriteFile(transaction.Stage, "server.jar", "");
        WriteFile(transaction.Stage, "world/level.dat", "restored world");
        WriteFile(transaction.Stage, "bluemap/web/0.png", "stale staged tile");
        transaction.PrepareExcludedPaths();
        Assert.False(Directory.Exists(Path.Combine(transaction.Stage, "bluemap")));
        transaction.Activate();
        var journal = Assert.Single(Directory.EnumerateFiles(_paths.Staging, "backup-restore-*.json"));
        using (var document = JsonDocument.Parse(await File.ReadAllTextAsync(journal)))
        {
            Assert.Equal(2, document.RootElement.GetProperty("version").GetInt32());
            Assert.Equal("bluemap", Assert.Single(document.RootElement.GetProperty("excludedPaths").EnumerateArray()).GetString());
        }
        if (crashBeforeStageActivation) Directory.Move(instance, transaction.Stage);
        if (commitRecorded) transaction.MarkCommitted();
        await using (var db = await CreateStateAsync())
            Assert.Empty(await backups.RecoverInterruptedRestoresAsync(db, CancellationToken.None));

        Assert.Equal(commitRecorded ? "restored world" : "live world", await File.ReadAllTextAsync(Path.Combine(instance, "world", "level.dat")));
        Assert.Equal("live tile", await File.ReadAllTextAsync(Path.Combine(instance, "bluemap", "web", "0.png")));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(Path.Combine(instance, "bluemap", "web", "0.png")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(_paths.Staging, "backup-restore-*"));
    }

    [Fact]
    public async Task Recovery_retries_a_partial_rollback_with_kept_entries_split_between_trees()
    {
        var instance = _paths!.Instance(_serverId);
        var operation = Guid.NewGuid();
        var old = Path.Combine(_paths.Staging, $"backup-restore-old-{operation:N}");
        var original = SoftwareActivationService.SoftwareMetadataSnapshot.Capture(await ReadServerAsync());
        var transaction = new BackupService.RestoreTransaction(
            _paths, operation, _serverId, original, original, false, false, ["a", "b", "c"]);
        foreach (var name in transaction.ExcludedPaths) WriteFile(instance, name, "live " + name);
        Directory.CreateDirectory(transaction.Stage);
        transaction.PrepareExcludedPaths();
        transaction.Activate();

        // Model interruption after a and b moved to Stage, while c was still in Old.
        Directory.Move(instance, transaction.Stage);
        File.Move(Path.Combine(transaction.Stage, "c"), Path.Combine(old, "c"));
        // Force recovery to stop after returning a by blocking b's destination.
        WriteFile(old, "b", "blocker");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await using var db = await CreateStateAsync();
        Assert.Contains(_serverId, await backups.RecoverInterruptedRestoresAsync(db, default));
        Assert.Equal("live a", File.ReadAllText(Path.Combine(old, "a")));
        Assert.Equal("live b", File.ReadAllText(Path.Combine(transaction.Stage, "b")));
        Assert.Equal("live c", File.ReadAllText(Path.Combine(old, "c")));

        File.Delete(Path.Combine(old, "b"));
        Assert.Empty(await backups.RecoverInterruptedRestoresAsync(db, default));
        foreach (var name in transaction.ExcludedPaths)
            Assert.Equal("live " + name, File.ReadAllText(Path.Combine(instance, name)));
        Assert.Empty(Directory.EnumerateFileSystemEntries(_paths.Staging, "backup-restore-*"));
    }

    [Fact]
    public async Task Restore_journals_without_exclusions_keep_the_original_format()
    {
        var original = SoftwareActivationService.SoftwareMetadataSnapshot.Capture(await ReadServerAsync());
        var transaction = new BackupService.RestoreTransaction(_paths!, Guid.NewGuid(), _serverId, original, original, false, false);
        WriteFile(transaction.Stage, "server.jar", "");
        transaction.Activate();
        var journal = Assert.Single(Directory.EnumerateFiles(_paths!.Staging, "backup-restore-*.json"));
        using (var document = JsonDocument.Parse(await File.ReadAllTextAsync(journal)))
        {
            Assert.Equal(1, document.RootElement.GetProperty("version").GetInt32());
            Assert.False(document.RootElement.TryGetProperty("excludedPaths", out var excluded) && excluded.ValueKind != JsonValueKind.Null);
        }
        transaction.MarkCommitted();
        transaction.Commit();
    }

    [Fact]
    public async Task Restore_keeps_a_kept_symbolic_link_as_a_link()
    {
        if (OperatingSystem.IsWindows()) return;
        var instance = _paths!.Instance(_serverId);
        var outside = Path.Combine(_root, "outside-cache");
        WriteFile(outside, "data.bin", "outside");
        await SetExclusionsAsync("cache", "pointer");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");
        Directory.CreateSymbolicLink(Path.Combine(instance, "cache"), outside);
        File.CreateSymbolicLink(Path.Combine(instance, "pointer"), Path.Combine(outside, "data.bin"));

        await backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default);

        Assert.Equal(outside, new DirectoryInfo(Path.Combine(instance, "cache")).LinkTarget);
        Assert.Equal(Path.Combine(outside, "data.bin"), new FileInfo(Path.Combine(instance, "pointer")).LinkTarget);
        Assert.Equal("outside", await File.ReadAllTextAsync(Path.Combine(outside, "data.bin")));
    }

    [Fact]
    public async Task Backup_and_restore_round_trip_a_literal_backslash_file_name_beside_an_excluded_path()
    {
        if (Path.DirectorySeparatorChar == '\\') return; // Windows file names cannot hold a backslash.
        var instance = _paths!.Instance(_serverId);
        WriteFile(instance, "a/b/x.txt", "excluded live data");
        await File.WriteAllTextAsync(Path.Combine(instance, "a\\b"), "backed up literal name");
        await File.WriteAllTextAsync(Path.Combine(instance, "c\\d"), "backed up sibling");
        await SetExclusionsAsync("a/b");
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");
        var entries = ArchiveEntries(source);
        Assert.Contains("a\\b", entries);
        Assert.Contains("c\\d", entries);
        Assert.DoesNotContain(entries, x => x.StartsWith("a/b", StringComparison.Ordinal));

        await File.WriteAllTextAsync(Path.Combine(instance, "a\\b"), "changed literal name");
        File.Delete(Path.Combine(instance, "c\\d"));
        WriteFile(instance, "a/b/x.txt", "changed excluded live data");

        await backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default);

        Assert.Equal("backed up literal name", await File.ReadAllTextAsync(Path.Combine(instance, "a\\b")));
        Assert.Equal("backed up sibling", await File.ReadAllTextAsync(Path.Combine(instance, "c\\d")));
        Assert.False(Directory.Exists(Path.Combine(instance, "c")));
        Assert.Equal("changed excluded live data", await File.ReadAllTextAsync(Path.Combine(instance, "a", "b", "x.txt")));
        var safety = await ReadBackupAsync(x => x.Reason == "Pre-restore safety");
        Assert.Contains("a\\b", ArchiveEntries(safety));
    }

    [Fact]
    public async Task Velocity_restore_keeps_the_live_port_when_velocity_toml_is_excluded()
    {
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await ConvertToVelocityAsync(BackupPort);
        await SetExclusionsAsync(VelocityToml.FileName);
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Manual", default);
        var source = await ReadBackupAsync(x => x.Reason == "Manual");
        Assert.Equal(BackupPort, ReadSnapshot(source).VelocityPort);
        await ConvertToVelocityAsync(SwitchedPort);
        // The backup's old port now belongs to another server; it must not block a restore that keeps the live config.
        await using (var db = await CreateStateAsync())
        {
            db.Servers.Add(new ServerEntity
            {
                Id = Guid.NewGuid(), Name = "Port Holder", Kind = ServerKind.Paper, Version = "1.20.4",
                State = ServerState.Stopped, Port = BackupPort, MemoryMb = McPanel.Api.Configuration.PanelOptions.MinimumServerMemoryMb,
                InitialMemoryMb = McPanel.Api.Configuration.PanelOptions.MinimumServerMemoryMb,
                MemoryLimitMb = McPanel.Api.Configuration.PanelOptions.MinimumServerMemoryMb, JavaRuntimeId = JavaId
            });
            await db.SaveChangesAsync();
        }

        await backups.RestoreAsync(_serverId, source.Id, Guid.NewGuid(), default);

        Assert.Equal(SwitchedPort, (await ReadServerAsync()).Port);
        Assert.Equal(SwitchedPort, VelocityToml.BindPort(await File.ReadAllTextAsync(VelocityConfigPath())));
        var safety = await ReadBackupAsync(x => x.Reason == "Pre-restore safety");
        Assert.Equal("[\"velocity.toml\"]", safety.ExcludedPathsJson);
        Assert.Equal(SwitchedPort, ReadSnapshot(safety).VelocityPort);
        Assert.DoesNotContain(VelocityToml.FileName, ArchiveEntries(safety));

        // Restoring the safety copy keeps the live config and port too.
        await backups.RestoreAsync(_serverId, safety.Id, Guid.NewGuid(), default);
        Assert.Equal(SwitchedPort, (await ReadServerAsync()).Port);
        Assert.Empty(Directory.EnumerateFileSystemEntries(_paths!.Staging, "backup-restore-*"));
    }

    private async Task SetExclusionsAsync(params string[] excluded)
    {
        await using var db = await CreateStateAsync();
        var server = await db.Servers.SingleAsync(x => x.Id == _serverId);
        server.BackupExclusionsJson = BackupExclusions.Write(BackupExclusions.Normalize(excluded));
        await db.SaveChangesAsync();
    }

    private string[] ArchiveEntries(BackupEntity backup)
    {
        using var archive = ZipFile.OpenRead(Path.Combine(_paths!.ServerBackups(_serverId), backup.FileName));
        return archive.Entries.Select(x => x.FullName).ToArray();
    }

    private static void WriteFile(string root, string relative, string content)
    {
        var path = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }
}
