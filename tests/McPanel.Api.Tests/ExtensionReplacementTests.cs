using System.Security.Cryptography;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;

namespace McPanel.Api.Tests;

/// <summary>Failure modes of a mod or plugin replacement: failed rollback, interruption mid-swap, and repeated recovery.</summary>
public sealed class ExtensionReplacementTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), $"mcpanel-extension-replace-tests-{Guid.NewGuid():N}");
    private readonly PanelPaths _paths;
    private readonly DbContextOptions<StateDbContext> _state;
    private readonly Guid _serverId = Guid.NewGuid();

    public ExtensionReplacementTests()
    {
        _paths = new PanelPaths(new PanelOptions { DataDirectory = Path.Combine(_root, "data"), ConfigDirectory = Path.Combine(_root, "config") });
        _paths.EnsureCreated();
        _state = new DbContextOptionsBuilder<StateDbContext>()
            .UseSqlite($"Data Source={Path.Combine(_root, "data", "state.db")};Cache=Shared").Options;
        using var db = new StateDbContext(_state);
        db.Database.EnsureCreated();
        db.Servers.Add(new ServerEntity
        {
            Id = _serverId, Name = "Replace", Kind = ServerKind.Fabric, Version = "1.21.1", JavaRuntimeId = "java",
            EulaAcceptedAt = DateTimeOffset.UtcNow, State = ServerState.Stopped
        });
        db.SaveChanges();
        Directory.CreateDirectory(Folder);
    }

    private string Root => _paths.Instance(_serverId);
    private string Folder => Path.Combine(Root, "mods");
    private string Stage => Path.Combine(_root, "stage");
    private string Journal => ExtensionReplacement.PathFor(_paths.Staging, _serverId, JobId);
    private static readonly Guid JobId = Guid.NewGuid();

    private string Mod(string name) => Path.Combine(Folder, name);

    /// <summary>
    /// Folder before: same-name.jar (replaced in place) and old-name.jar (replaced by new-name.jar).
    /// Staged: new versions of same-name.jar and new-name.jar.
    /// </summary>
    private async Task<(ExtensionReplacement Journal, List<(string Source, string Destination)> Activations, List<string> Replaced)> BeginAsync(
        VelocitySecretScope? velocity = null)
    {
        Directory.CreateDirectory(Stage);
        await File.WriteAllTextAsync(Mod("same-name.jar"), "old same-name");
        await File.WriteAllTextAsync(Mod("old-name.jar"), "old renamed");
        await File.WriteAllTextAsync(Path.Combine(Stage, "same-name.jar"), "new same-name");
        await File.WriteAllTextAsync(Path.Combine(Stage, "new-name.jar"), "new renamed");
        List<(string, string)> activations =
        [
            (Path.Combine(Stage, "same-name.jar"), Mod("same-name.jar")),
            (Path.Combine(Stage, "new-name.jar"), Mod("new-name.jar"))
        ];
        List<string> replaced = [Mod("same-name.jar"), Mod("old-name.jar")];
        var journal = await ExtensionReplacement.BeginAsync(
            Journal, _serverId, Root, "mods", velocity,
            [(Mod("same-name.jar"), Hash("new same-name")), (Mod("new-name.jar"), Hash("new renamed"))],
            replaced, CancellationToken.None);
        return (journal, activations, replaced);
    }

    private async Task AssertOriginalFolderAsync()
    {
        Assert.Equal(["old-name.jar", "same-name.jar"], Files());
        Assert.Equal("old same-name", await File.ReadAllTextAsync(Mod("same-name.jar")));
        Assert.Equal("old renamed", await File.ReadAllTextAsync(Mod("old-name.jar")));
    }

    private string[] Files() =>
        Directory.GetFiles(Folder).Select(x => Path.GetFileName(x)!).Order(StringComparer.Ordinal).ToArray();

    private async Task<IReadOnlySet<Guid>> RecoverAsync()
    {
        await using var db = new StateDbContext(_state);
        var permissions = new InstancePermissionService(_paths, new TestFactory(_state));
        return await ExtensionReplacement.RecoverInterruptedAsync(_paths, db, permissions, NullLogger.Instance, CancellationToken.None);
    }

    private sealed class TestFactory(DbContextOptions<StateDbContext> options) : IDbContextFactory<StateDbContext>
    {
        public StateDbContext CreateDbContext() => new(options);
    }

    private async Task<ServerEntity> ServerAsync()
    {
        await using var db = new StateDbContext(_state);
        return await db.Servers.AsNoTracking().SingleAsync(x => x.Id == _serverId);
    }

    [Fact]
    public async Task Failed_commit_restores_replaced_files_removes_new_ones_and_discards_the_journal()
    {
        var (journal, activations, replaced) = await BeginAsync();

        await Assert.ThrowsAsync<IOException>(() => ModrinthModInstallerService.SwapAsync(
            journal, activations, replaced, _ => throw new IOException("commit failed")));

        await AssertOriginalFolderAsync();
        Assert.False(Directory.Exists(Journal));
    }

    [Fact]
    public async Task Failed_rollback_keeps_the_backups_reports_and_never_overwrites_an_unrelated_change()
    {
        var (journal, activations, replaced) = await BeginAsync();

        var failure = await Assert.ThrowsAsync<PanelException>(() => ModrinthModInstallerService.SwapAsync(
            journal, activations, replaced, async _ =>
            {
                // Someone else writes the replaced file before the commit fails.
                await File.WriteAllTextAsync(Mod("same-name.jar"), "edited by hand");
                throw new IOException("commit failed");
            }));

        Assert.Equal("RECOVERY_REQUIRED", failure.Code);
        Assert.StartsWith(ExtensionReplacement.RecoveryReasonPrefix, failure.Message);
        Assert.Contains("commit failed", failure.Message);
        Assert.Contains("same-name.jar changed", failure.Message);
        Assert.Contains(Journal, failure.Message);
        // The unrelated edit stays; what could be undone was undone; the backups remain.
        Assert.Equal("edited by hand", await File.ReadAllTextAsync(Mod("same-name.jar")));
        Assert.Equal("old renamed", await File.ReadAllTextAsync(Mod("old-name.jar")));
        Assert.False(File.Exists(Mod("new-name.jar")));
        Assert.Equal(2, Directory.GetFiles(Path.Combine(Journal, "backups")).Length);
        Assert.True(ExtensionReplacement.HasPending(_paths.Staging, _serverId));

        // Startup cleanup never removes the journal, and startup recovery reports instead of guessing.
        new SoftwareActivationService(_paths, NullLogger<SoftwareActivationService>.Instance).CleanupOrphanedStaging();
        Assert.True(Directory.Exists(Journal));
        Assert.Contains(_serverId, await RecoverAsync());
        var blocked = await ServerAsync();
        Assert.True(blocked.RecoveryRequired);
        Assert.Equal(ServerState.Error, blocked.State);
        Assert.StartsWith(ExtensionReplacement.RecoveryReasonPrefix, blocked.RecoveryReason);
        Assert.Contains("same-name.jar", blocked.RecoveryReason);
        Assert.Equal("edited by hand", await File.ReadAllTextAsync(Mod("same-name.jar")));

        // The administrator removes the stray edit and retries: recovery finishes and unblocks the server.
        File.Delete(Mod("same-name.jar"));
        // A second interruption after filesystem rollback must leave a journal to clear the DB gate.
        await journal.RollbackAsync(CancellationToken.None);
        Assert.True(Directory.Exists(Journal));
        Assert.True((await ServerAsync()).RecoveryRequired);
        if (OperatingSystem.IsLinux())
            File.SetUnixFileMode(Mod("same-name.jar"), UnixFileMode.UserRead | UnixFileMode.UserWrite);
        Assert.Empty(await RecoverAsync());
        if (OperatingSystem.IsLinux())
            Assert.True(File.GetUnixFileMode(Mod("same-name.jar")).HasFlag(UnixFileMode.GroupRead | UnixFileMode.GroupWrite));
        await AssertOriginalFolderAsync();
        Assert.False(Directory.Exists(Journal));
        var recovered = await ServerAsync();
        Assert.False(recovered.RecoveryRequired);
        Assert.Null(recovered.RecoveryReason);
        Assert.Equal(ServerState.Stopped, recovered.State);
    }

    [Theory]
    [InlineData(0)] // before anything moved
    [InlineData(1)] // after the in-place overwrite
    [InlineData(2)] // after both new files moved in
    [InlineData(3)] // after the old file left, before the commit
    public async Task Interrupted_swap_is_undone_at_startup_and_recovery_is_idempotent(int steps)
    {
        var (_, activations, replaced) = await BeginAsync();
        // The process dies after some of the swap's steps.
        if (steps >= 1) File.Move(activations[0].Source, activations[0].Destination, true);
        if (steps >= 2) File.Move(activations[1].Source, activations[1].Destination);
        if (steps >= 3) File.Delete(replaced[1]);

        new SoftwareActivationService(_paths, NullLogger<SoftwareActivationService>.Instance).CleanupOrphanedStaging();
        Assert.True(Directory.Exists(Journal));

        Assert.Empty(await RecoverAsync());
        await AssertOriginalFolderAsync();
        Assert.False(Directory.Exists(Journal));
        Assert.False((await ServerAsync()).RecoveryRequired);

        // Running again finds nothing to do.
        Assert.Empty(await RecoverAsync());
        await AssertOriginalFolderAsync();
    }

    [Fact]
    public async Task Recovery_interrupted_part_way_finishes_on_the_next_attempt()
    {
        var (_, activations, replaced) = await BeginAsync();
        File.Move(activations[0].Source, activations[0].Destination, true);
        File.Move(activations[1].Source, activations[1].Destination);
        File.Delete(replaced[1]);
        // An earlier recovery removed the new file and restored one replaced file, then stopped.
        File.Delete(Mod("new-name.jar"));
        await File.WriteAllTextAsync(Mod("old-name.jar"), "old renamed");

        Assert.Empty(await RecoverAsync());
        await AssertOriginalFolderAsync();
        Assert.False(Directory.Exists(Journal));
    }

    [Fact]
    public async Task Committed_replacement_is_finalized_rather_than_undone()
    {
        var (journal, activations, replaced) = await BeginAsync();
        File.Move(activations[0].Source, activations[0].Destination, true);
        File.Move(activations[1].Source, activations[1].Destination);
        File.Delete(replaced[1]);
        journal.MarkCommitted();
        // The process dies before the journal is removed.

        Assert.Empty(await RecoverAsync());
        Assert.Equal(["new-name.jar", "same-name.jar"], Files());
        Assert.Equal("new same-name", await File.ReadAllTextAsync(Mod("same-name.jar")));
        Assert.False(Directory.Exists(Journal));
    }

    [Fact]
    public async Task Journal_without_a_manifest_changed_nothing_and_is_removed()
    {
        Directory.CreateDirectory(Path.Combine(Journal, "backups"));
        await File.WriteAllTextAsync(Path.Combine(Journal, "backups", "0.jar"), "partial copy");
        await File.WriteAllTextAsync(Mod("keep.jar"), "untouched");

        Assert.Empty(await RecoverAsync());
        Assert.False(Directory.Exists(Journal));
        Assert.Equal("untouched", await File.ReadAllTextAsync(Mod("keep.jar")));
    }

    [Fact]
    public async Task Damaged_backup_blocks_the_server_and_keeps_the_journal()
    {
        var (_, activations, _) = await BeginAsync();
        File.Move(activations[0].Source, activations[0].Destination, true);
        await File.WriteAllTextAsync(Path.Combine(Journal, "backups", "0.jar"), "corrupted");

        Assert.Contains(_serverId, await RecoverAsync());
        var server = await ServerAsync();
        Assert.True(server.RecoveryRequired);
        Assert.Contains("saved copy of same-name.jar", server.RecoveryReason);
        // The new content is left in place rather than replaced with damaged bytes.
        Assert.Equal("new same-name", await File.ReadAllTextAsync(Mod("same-name.jar")));
        Assert.True(Directory.Exists(Journal));
    }

    [Fact]
    public async Task Recovery_does_not_follow_a_link_placed_at_a_journaled_path()
    {
        var (_, activations, _) = await BeginAsync();
        File.Move(activations[0].Source, activations[0].Destination, true);
        var outside = Path.Combine(_root, "outside.txt");
        await File.WriteAllTextAsync(outside, "outside the instance");
        File.Delete(Mod("same-name.jar"));
        File.CreateSymbolicLink(Mod("same-name.jar"), outside);

        Assert.Contains(_serverId, await RecoverAsync());
        Assert.Contains("Symbolic links", (await ServerAsync()).RecoveryReason);
        Assert.Equal("outside the instance", await File.ReadAllTextAsync(outside));
        Assert.NotNull(new FileInfo(Mod("same-name.jar")).LinkTarget);
        Assert.True(Directory.Exists(Journal));
    }

    [Fact]
    public async Task Recorded_velocity_secret_stays_protected_when_velocity_toml_is_unreadable()
    {
        // The secret location known when the replacement began still applies during recovery.
        var secret = Mod("old-name.jar");
        var (_, _, replaced) = await BeginAsync(new VelocitySecretScope(Root, true, [secret]));
        File.Delete(replaced[1]);
        Assert.False(File.Exists(Path.Combine(Root, "velocity.toml")));

        Assert.Contains(_serverId, await RecoverAsync());
        Assert.True((await ServerAsync()).RecoveryRequired);
        Assert.False(File.Exists(secret));
        await File.WriteAllTextAsync(Path.Combine(Root, "velocity.toml"), "config-version = \"2.7\"\n");
        Assert.Contains(_serverId, await RecoverAsync());
        Assert.Contains("reserved for the Velocity forwarding secret", (await ServerAsync()).RecoveryReason);
        Assert.False(File.Exists(secret));
        Assert.True(Directory.Exists(Journal));
    }

    private static string Hash(string text) =>
        Convert.ToHexString(SHA512.HashData(System.Text.Encoding.UTF8.GetBytes(text))).ToLowerInvariant();

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }
}
