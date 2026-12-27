using System.IO.Compression;
using System.Text.Json;
using System.Text.Json.Serialization;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed partial class BackupService(
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    ProcessSupervisor supervisor,
    ConsoleService console,
    OperationQueue operations,
    AsyncKeyedLock keyedLock,
    SafePathResolver resolver,
    IOptions<PanelOptions> options,
    InstancePermissionService? permissions = null,
    ILogger<BackupService>? logger = null)
{
    private static readonly JsonSerializerOptions MetadataJsonOptions = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter() }
    };

    public async Task<IReadOnlyList<BackupDto>> ListAsync(Guid serverId, CancellationToken cancellationToken)
    {
        await EnsureServerAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var rows = await db.Backups.AsNoTracking().Where(x => x.ServerId == serverId).OrderByDescending(x => x.CreatedAt)
            .ToListAsync(cancellationToken);
        var (protectedId, cleanup) = RetentionPlan(serverId, rows);
        return rows.Select(x => new BackupDto(x.Id, x.FileName, x.Size, x.CreatedAt, x.Reason, x.State, x.Pinned, x.VerifiedAt,
            BackupExclusions.ReadOrEmpty(x.ExcludedPathsJson), File.Exists(Path.Combine(paths.ServerBackups(serverId), x.FileName)),
            x.Id == protectedId, cleanup.Contains(x.Id))).ToList();
    }

    public async Task<BackupSettingsDto> GetSettingsAsync(Guid serverId, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var json = await db.Servers.AsNoTracking().Where(x => x.Id == serverId).Select(x => new { x.BackupExclusionsJson })
            .SingleOrDefaultAsync(cancellationToken) ?? throw PanelProblems.NotFound("Server");
        return Settings(json.BackupExclusionsJson);
    }

    private BackupSettingsDto Settings(string? json) => new(BackupExclusions.ReadOrEmpty(json),
        Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(json ?? "[]"))),
        Math.Max(1, options.Value.BackupRetentionCount), Math.Max(1, options.Value.BackupRetentionDays), Math.Max(0, options.Value.BackupRetentionBytes));

    // Not under the server lock: a running backup already read its list, and the next capture reads the new one.
    public async Task<BackupSettingsDto> SaveSettingsAsync(Guid serverId, SaveBackupSettingsRequest request, CancellationToken cancellationToken)
    {
        if (request?.ExcludedPaths is null) throw PanelProblems.Validation("Excluded paths are required.");
        var excluded = BackupExclusions.Normalize(request.ExcludedPaths);
        var root = paths.Instance(serverId);
        foreach (var path in excluded)
        {
            try { _ = resolver.Resolve(root, path); }
            catch (PanelException exception) when (exception.Code == "PATH_OUTSIDE_SERVER")
            { throw new PanelException(400, "BACKUP_EXCLUSION_INVALID", $"“{path}” is or passes through a symbolic link. Exclude a real file or folder."); }
        }
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (string.IsNullOrWhiteSpace(request.Revision))
            throw new PanelException(428, "BACKUP_REVISION_REQUIRED", "Reload the current backup exclusions before saving.");
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var server = await db.Servers.FindAsync([serverId], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        if (Settings(server.BackupExclusionsJson).Revision != request.Revision)
            throw PanelProblems.Conflict("BACKUP_EXCLUSIONS_CHANGED", "Another administrator changed backup exclusions. Review the latest paths and try again.");
        server.BackupExclusionsJson = BackupExclusions.Write(excluded);
        server.UpdatedAt = DateTimeOffset.UtcNow;
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return Settings(server.BackupExclusionsJson);
    }

    public async Task<JobDto> QueueCreateAsync(Guid serverId, string reason, CancellationToken cancellationToken, string? clientRequestId = null)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        var input = JsonSerializer.Serialize(new { reason });
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (!string.IsNullOrWhiteSpace(clientRequestId) &&
            await OperationQueue.ExistingRequestAsync(db, clientRequestId.Trim(), "Backup", serverId, input, cancellationToken) is { } existing)
            return existing;
        var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken) ?? throw PanelProblems.NotFound("Server");
        EnsureCreateAllowed(server.State, supervisor.IsRunning(serverId));
        return await operations.EnqueueAsync("Backup", serverId, (_, jobId, token) => CreateAsync(serverId, jobId, reason, token),
            cancellationToken, clientRequestId, inputJson: input);
    }

    public Task<JobDto> QueueRestoreAsync(Guid serverId, Guid backupId, CancellationToken cancellationToken, string? clientRequestId = null) =>
        operations.EnqueueAsync("Restore", serverId, (_, jobId, token) => RestoreAsync(serverId, backupId, jobId, token), cancellationToken, clientRequestId, inputJson: System.Text.Json.JsonSerializer.Serialize(new { backupId }));

    public async Task RunScheduledAsync(Guid serverId, CancellationToken cancellationToken)
    {
        var job = await QueueCreateAsync(serverId, "Scheduled", cancellationToken);
        await WaitJobAsync(job.Id, cancellationToken);
    }

    public async Task<(string Path, string Name)> DownloadAsync(Guid serverId, Guid backupId, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var backup = await db.Backups.AsNoTracking().SingleOrDefaultAsync(x => x.ServerId == serverId && x.Id == backupId, cancellationToken) ?? throw PanelProblems.NotFound("Backup");
        var path = Path.Combine(paths.ServerBackups(serverId), backup.FileName);
        if (!File.Exists(path)) throw PanelProblems.NotFound("Backup file");
        return (path, backup.FileName);
    }

    public async Task DeleteAsync(Guid serverId, Guid backupId, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var backup = await db.Backups.SingleOrDefaultAsync(x => x.ServerId == serverId && x.Id == backupId, cancellationToken) ?? throw PanelProblems.NotFound("Backup");
        if (backup.Pinned) throw PanelProblems.Conflict("BACKUP_PINNED", "Unpin this recovery copy before deleting it.");
        var path = Path.Combine(paths.ServerBackups(serverId), backup.FileName);
        if (File.Exists(path)) File.Delete(path);
        var modpack = BackupModpackState(serverId, backupId);
        if (Directory.Exists(modpack)) Directory.Delete(modpack, true);
        db.Backups.Remove(backup); await db.SaveChangesAsync(cancellationToken);
    }

    // Manual, scheduled, retried and pre-core-change backups apply the instance's configured exclusions.
    internal async Task CreateAsync(Guid serverId, Guid jobId, string reason, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        await CreateConfiguredLockedAsync(serverId, jobId, reason, cancellationToken);
    }

    internal async Task<BackupEntity> CreateConfiguredLockedAsync(Guid serverId, Guid jobId, string reason,
        CancellationToken cancellationToken, bool requireLaunchTarget = false)
    {
        string[] excluded;
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken) ?? throw PanelProblems.NotFound("Server");
            try { excluded = BackupExclusions.Read(server.BackupExclusionsJson); }
            catch (InvalidDataException)
            { throw new PanelException(409, "BACKUP_EXCLUSION_INVALID", "The saved backup exclusions are invalid. Review them on the Backups page."); }
            if (requireLaunchTarget && excluded.Length > 0)
            {
                var instance = paths.Instance(serverId);
                var target = Path.GetRelativePath(instance, ProcessSupervisor.ResolveLaunchTarget(instance, server.LaunchTarget));
                if (BackupExclusions.Covers(excluded, target))
                    throw new PanelException(409, "BACKUP_EXCLUSION_CONFLICT",
                        $"The pre-change backup must include the current launch target ({target}). Include it on the Backups page and retry the core change.");
            }
        }
        return await CreateLockedAsync(serverId, jobId, reason, cancellationToken, excluded);
    }

    /// <param name="excludedPaths">
    /// Normalized paths to leave out (see <see cref="BackupExclusions"/>). Server and instance exports pass none,
    /// so exported archives always stay complete.
    /// </param>
    internal async Task<BackupEntity> CreateLockedAsync(Guid serverId, Guid jobId, string reason, CancellationToken cancellationToken,
        IReadOnlyCollection<string>? excludedPaths = null, long? reservedSourceBytes = null, bool pin = false)
    {
        var excluded = new HashSet<string>(BackupExclusions.Normalize(excludedPaths ?? []), StringComparer.Ordinal);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.FindAsync([serverId], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        var running = supervisor.IsRunning(serverId);
        EnsureCreateAllowed(server.State, running);
        // A proxy has no world to flush; Velocity rejects save-off and the runtime save lease.
        var pauseSaves = running && server.Kind != ServerKind.Velocity;
        var softwareMetadataJson = JsonSerializer.Serialize(
            SoftwareActivationService.SoftwareMetadataSnapshot.Capture(server), MetadataJsonOptions);
        var measured = ArchiveIO.Measure(paths.Instance(serverId), excluded);
        var modpackMeasured = ArchiveIO.Measure(paths.ServerModpack(serverId));
        if (measured.Bytes > options.Value.MaxBackupBytes || measured.Entries > options.Value.MaxBackupEntries)
            throw new PanelException(409, "BACKUP_LIMIT_EXCEEDED", "The server exceeds the configured trusted backup limits.");
        var sourceBytes = checked(measured.Bytes + modpackMeasured.Bytes);
        // Export already reserved staging, backup and final archive. Recheck under the
        // instance lock and require a new estimate if the input has grown substantially.
        if (reservedSourceBytes is { } budget && sourceBytes > budget)
            throw PanelProblems.Conflict("EXPORT_CHANGED", "The instance grew during export planning. Refresh the storage estimate and retry.");
        using var diskReservation = reservedSourceBytes.HasValue ? null :
            ArchiveIO.ReserveSpace(paths.Data, ArchiveBudget.Backup(sourceBytes), options.Value.ReservedDiskBytes);
        var capturedAt = DateTimeOffset.UtcNow;
        var id = Guid.NewGuid();
        var stage = Path.Combine(paths.Staging, $"backup-{serverId:N}-{id:N}");
        var modpackStage = stage + "-modpack";
        Directory.CreateDirectory(stage);
        server.State = ServerState.BackingUp; await db.SaveChangesAsync(cancellationToken);
        var saveDisabled = false;
        RuntimeSaveLease? lease = null;
        using var snapshotCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        using var renewalCancellation = new CancellationTokenSource();
        Exception? leaseFailure = null;
        Task renewal = Task.CompletedTask;
        try
        {
            try
            {
                if (pauseSaves)
                {
                    await operations.ProgressAsync(jobId, 10, "Pausing world saves", cancellationToken);
                    if (supervisor.UsesPersistentRuntime)
                    {
                        lease = await supervisor.AcquireSaveLeaseAsync(serverId, cancellationToken);
                        renewal = Task.Run(async () =>
                        {
                            try
                            {
                                while (!renewalCancellation.IsCancellationRequested)
                                {
                                    await Task.Delay(TimeSpan.FromSeconds(Math.Max(1, options.Value.BackupLeaseSeconds / 3)), renewalCancellation.Token);
                                    lease = await supervisor.RenewSaveLeaseAsync(lease, renewalCancellation.Token);
                                }
                            }
                            catch (OperationCanceledException) when (renewalCancellation.IsCancellationRequested) { }
                            catch (Exception exception) { leaseFailure = exception; await snapshotCancellation.CancelAsync(); }
                        });
                    }
                    else
                    {
                    var cursor = await console.LatestSequenceAsync(serverId, cancellationToken);
                    saveDisabled = true;
                    await supervisor.CommandAsync(serverId, "save-off", cancellationToken);
                    await supervisor.CommandAsync(serverId, "save-all flush", cancellationToken);
                    var saved = await console.WaitForAsync(serverId, cursor,
                        line => line.Text.Contains("Saved the game", StringComparison.OrdinalIgnoreCase) || line.Text.Contains("Saved the world", StringComparison.OrdinalIgnoreCase),
                        TimeSpan.FromSeconds(30), cancellationToken);
                    if (!saved) throw new PanelException(504, "OPERATION_FAILED", "Minecraft did not confirm a flushed save within 30 seconds.");
                    }
                }
                await operations.ProgressAsync(jobId, 35, ProgressText(server.Kind).Staging, cancellationToken);
                var lastProgress = DateTimeOffset.MinValue;
                await ArchiveIO.CopyAsync(paths.Instance(serverId), stage, snapshotCancellation.Token, async bytes =>
                {
                    if (DateTimeOffset.UtcNow - lastProgress < TimeSpan.FromSeconds(1)) return;
                    lastProgress = DateTimeOffset.UtcNow;
                    await operations.ProgressAsync(jobId, 35 + (int)Math.Min(25, bytes * 25 / Math.Max(1, measured.Bytes)), $"Copied {bytes:N0} of {measured.Bytes:N0} bytes", snapshotCancellation.Token);
                }, excluded);
                if (Directory.Exists(paths.ServerModpack(serverId)))
                    await ArchiveIO.CopyAsync(paths.ServerModpack(serverId), modpackStage, snapshotCancellation.Token);
            }
            finally
            {
                try
                {
                    await renewalCancellation.CancelAsync();
                    await renewal;
                    if (lease is not null) await supervisor.ReleaseSaveLeaseAsync(lease, CancellationToken.None);
                    if (saveDisabled)
                    {
                        var cursor = await console.LatestSequenceAsync(serverId, CancellationToken.None);
                        await supervisor.CommandAsync(serverId, "save-on", CancellationToken.None);
                        if (!await console.WaitForAsync(serverId, cursor, line => line.Text.Contains("saving", StringComparison.OrdinalIgnoreCase) && (line.Text.Contains("enabled", StringComparison.OrdinalIgnoreCase) || line.Text.Contains("turned on", StringComparison.OrdinalIgnoreCase)), TimeSpan.FromSeconds(5), CancellationToken.None))
                            throw new IOException("Minecraft did not confirm save-on after backup.");
                    }
                    if (leaseFailure is not null) throw new IOException("The save suspension was lost; the snapshot was discarded.", leaseFailure);
                }
                catch
                {
                    try { await console.AppendAsync(serverId, "system", "WARNING: backup save resumption could not be confirmed. Inspect saving state before continuing."); } catch { }
                    throw;
                }
                finally
                {
                    server.State = running ? ServerState.Running : ServerState.Stopped;
                    await db.SaveChangesAsync(CancellationToken.None);
                }
            }
            await operations.ProgressAsync(jobId, 65, ProgressText(server.Kind).Compressing, cancellationToken);
            var directory = paths.ServerBackups(serverId); Directory.CreateDirectory(directory);
            var fileName = $"{DateTimeOffset.UtcNow:yyyyMMdd-HHmmss}-{id:N}.zip";
            var destination = Path.Combine(directory, fileName);
            var modpackDestination = BackupModpackState(serverId, id);
            var temporary = Path.Combine(directory, $".{fileName}.{Guid.NewGuid():N}.tmp");
            var committed = false;
            try
            {
                var lastCompressionProgress = DateTimeOffset.MinValue;
                await ArchiveIO.CompressAsync(stage, temporary, cancellationToken, async bytes =>
                {
                    if (DateTimeOffset.UtcNow - lastCompressionProgress < TimeSpan.FromSeconds(1)) return;
                    lastCompressionProgress = DateTimeOffset.UtcNow;
                    await operations.ProgressAsync(jobId, 65 + (int)Math.Min(25, bytes * 25 / Math.Max(1, measured.Bytes)), $"Compressed {bytes:N0} of {measured.Bytes:N0} bytes", cancellationToken);
                });
                using (var archive = ZipFile.OpenRead(temporary)) ValidateArchiveLimits(archive);
                File.Move(temporary, destination);
                if (Directory.Exists(modpackStage)) Directory.Move(modpackStage, modpackDestination);
                var backup = new BackupEntity
                {
                    Id = id,
                    CreatedAt = capturedAt,
                    ServerId = serverId,
                    FileName = fileName,
                    Size = new FileInfo(destination).Length,
                    Reason = reason,
                    SoftwareMetadataJson = softwareMetadataJson,
                    ExcludedPathsJson = BackupExclusions.Write(excluded.Order(StringComparer.Ordinal).ToArray()),
                    Sha256 = await ArchiveIO.Sha256Async(destination, cancellationToken),
                    VerifiedAt = DateTimeOffset.UtcNow,
                    Pinned = pin || reason.Contains("restore", StringComparison.OrdinalIgnoreCase)
                };
                var sourceJob = await db.Jobs.SingleOrDefaultAsync(j => j.Id == jobId && (j.Type == "Backup" || j.Type == "ModpackRepair") && j.ServerId == serverId, cancellationToken);
                if (sourceJob != null) sourceJob.ResultBackupId = backup.Id;
                db.Backups.Add(backup);
                await db.SaveChangesAsync(cancellationToken);
                committed = true;
                try { await console.AppendAsync(serverId, "system", $"Backup {fileName} completed.", cancellationToken); }
                catch (Exception exception) { logger?.LogWarning(exception, "Backup committed; console logging failed"); }
                await ApplyRetentionLockedAsync(serverId, cancellationToken);
                return backup;
            }
            finally
            {
                if (File.Exists(temporary)) File.Delete(temporary);
                if (!committed && File.Exists(destination)) File.Delete(destination);
                if (!committed && Directory.Exists(modpackDestination)) Directory.Delete(modpackDestination, true);
            }
        }
        finally
        {
            if (Directory.Exists(stage)) Directory.Delete(stage, true);
            if (Directory.Exists(modpackStage)) Directory.Delete(modpackStage, true);
        }
    }

    // Velocity never pauses saves, so its progress names proxy files rather than resumed world saves.
    internal static (string Staging, string Compressing) ProgressText(ServerKind kind) => kind == ServerKind.Velocity
        ? ("Copying proxy files", "Compressing proxy snapshot")
        : ("Staging a consistent file snapshot", "Compressing snapshot after saves resumed");

    internal Task ExtractForRecoveryAsync(string archive, string stage, CancellationToken token)
    { Directory.CreateDirectory(stage); return ExtractSafeAsync(archive, stage, token); }

    internal async Task RestoreAsync(Guid serverId, Guid backupId, Guid jobId, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.FindAsync([serverId], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        if (server.State != ServerState.Stopped || supervisor.IsRunning(serverId)) throw PanelProblems.Conflict("SERVER_NOT_STOPPED", "Stop the server before restoring a backup.");
        var backup = await db.Backups.AsNoTracking().SingleOrDefaultAsync(x => x.ServerId == serverId && x.Id == backupId, cancellationToken) ?? throw PanelProblems.NotFound("Backup");
        if (server.RecoveryRequired) throw PanelProblems.Conflict("RECOVERY_REQUIRED", "Resolve the recovery incident before restoring.");
        var backupMetadata = ReadSoftwareMetadata(backup);
        // The paths this capture left out keep their live content, whatever the instance's settings say now.
        var excluded = ReadExcludedPaths(backup);
        var excludedSet = new HashSet<string>(excluded, StringComparer.Ordinal);
        var originalMetadata = SoftwareActivationService.SoftwareMetadataSnapshot.Capture(server);
        var modpackBackup = BackupModpackState(serverId, backupId);
        var restoreModpack = backupMetadata?.ModpackName is not null && Directory.Exists(modpackBackup);
        var targetMetadata = (backupMetadata ?? originalMetadata) with { RestartRequired = false };
        var instance = paths.Instance(serverId);
        var liveLaunchTarget = ProcessSupervisor.ResolveLaunchTarget(instance, targetMetadata.LaunchTarget);
        var keepLaunchTarget = BackupExclusions.Covers(excluded, Path.GetRelativePath(instance, liveLaunchTarget));
        if (keepLaunchTarget && !targetMetadata.HasSameLaunchConfiguration(originalMetadata))
            throw new PanelException(409, "BACKUP_EXCLUSION_CONFLICT",
                "This backup excluded the launch target and uses different server software or Java settings. Select a backup that includes the launch target or matches the current installation.");
        if (backupMetadata?.ModpackName is not null && !restoreModpack)
            targetMetadata = WithoutModpack(targetMetadata);
        // The port lives in velocity.toml too. When that file is kept live, so is the port it binds, so the
        // backup's port is neither applied, journaled nor checked for collisions.
        if (BackupExclusions.Covers(excluded, VelocityToml.FileName))
            targetMetadata = targetMetadata with { VelocityPort = originalMetadata.VelocityPort };
        await EnsureRestoredPortAvailableAsync(db, server, targetMetadata, cancellationToken);
        var archivePath = Path.Combine(paths.ServerBackups(serverId), backup.FileName);
        if (!File.Exists(archivePath)) throw PanelProblems.NotFound("Backup file");
        if (backup.Sha256 is not null && await ArchiveIO.Sha256Async(archivePath, cancellationToken) != backup.Sha256)
            throw new InvalidDataException("The backup checksum does not match. Preserve the file and select another recovery copy.");
        using (var archive = ZipFile.OpenRead(archivePath))
        { ValidateArchiveLimits(archive); ArchiveIO.RequireSpace(paths.Data, checked(archive.Entries.Sum(x => x.Length) + ArchiveIO.Measure(paths.Instance(serverId), excludedSet).Bytes * 2), options.Value.ReservedDiskBytes); }
        // Retention during the safety backup must not delete the selected restore source.
        await db.Backups.Where(x => x.Id == backupId).ExecuteUpdateAsync(setters => setters.SetProperty(x => x.Pinned, true), cancellationToken);
        await operations.ProgressAsync(jobId, 5, "Creating mandatory safety backup", cancellationToken);
        // Preserved paths are never replaced, so the safety copy leaves out the same paths.
        await CreateLockedAsync(serverId, jobId, "Pre-restore safety", cancellationToken, excluded);
        var restore = new RestoreTransaction(paths, Guid.NewGuid(), serverId, originalMetadata,
            targetMetadata, backupMetadata is not null, restoreModpack, excluded);
        Directory.CreateDirectory(restore.Stage);
        try
        {
            await operations.ProgressAsync(jobId, 40, "Validating and extracting backup", cancellationToken);
            await ExtractSafeAsync(archivePath, restore.Stage, cancellationToken);
            if (restoreModpack) await ArchiveIO.CopyAsync(modpackBackup, restore.ModpackStage, cancellationToken);
            restore.PrepareExcludedPaths();
            var launchTarget = ProcessSupervisor.ResolveLaunchTarget(restore.Stage, targetMetadata.LaunchTarget);
            if (!File.Exists(keepLaunchTarget ? liveLaunchTarget : launchTarget))
                throw new PanelException(400, "OPERATION_FAILED", "The backup does not contain this server's launch target.");
            // Another server's lock may have claimed the port while the safety backup ran.
            await EnsureRestoredPortAvailableAsync(db, server, targetMetadata, cancellationToken);
            restore.Activate();
            if (permissions is not null) await permissions.NormalizeInstanceAsync(serverId, cancellationToken, excluded);
            targetMetadata.Restore(server);
            await db.SaveChangesAsync(cancellationToken);
            restore.MarkCommitted();
            try { restore.Commit(); }
            catch (Exception exception)
            {
                logger?.LogWarning(exception,
                    "Backup restore committed for {ServerId}, but cleanup will be retried at startup", serverId);
            }
            try { await console.AppendAsync(serverId, "system", $"Restored backup {backup.FileName}.", cancellationToken); }
            catch (Exception exception)
            { logger?.LogWarning(exception, "Could not append backup restore log for {ServerId}", serverId); }
        }
        catch (Exception exception)
        {
            if (restore.CanRollback)
            {
                try
                {
                    restore.RollbackFiles();
                    originalMetadata.Restore(server);
                    await db.SaveChangesAsync(CancellationToken.None);
                    restore.FinishRollback();
                }
                catch (Exception rollbackException)
                {
                    server.RequireRecovery("Interrupted recovery could not restore the original files. Recovery artifacts have been preserved.");
                    server.ProcessId = null;
                    try { await db.SaveChangesAsync(CancellationToken.None); } catch { }
                    throw new AggregateException(
                        "The backup restore failed and the original server could not be fully recovered.",
                        exception, rollbackException);
                }
            }
            throw;
        }
        finally
        {
            if (!restore.HasJournal) restore.CleanupStaging();
        }
    }

    private static async Task EnsureRestoredPortAvailableAsync(StateDbContext db, ServerEntity server,
        SoftwareActivationService.SoftwareMetadataSnapshot target, CancellationToken cancellationToken)
    {
        if (target.VelocityPort is not { } port || port == server.Port) return;
        if (await db.Servers.AnyAsync(x => x.Id != server.Id && x.Port == port, cancellationToken))
            throw PanelProblems.Conflict("PORT_IN_USE",
                $"The backup's Velocity listener port {port} is now assigned to another server. Free that port, then restore again.");
    }

    private static SoftwareActivationService.SoftwareMetadataSnapshot? ReadSoftwareMetadata(BackupEntity backup)
    {
        if (string.IsNullOrWhiteSpace(backup.SoftwareMetadataJson)) return null;
        try
        {
            var metadata = JsonSerializer.Deserialize<SoftwareActivationService.SoftwareMetadataSnapshot>(
                               backup.SoftwareMetadataJson, MetadataJsonOptions)
                           ?? throw new JsonException("The metadata document is empty.");
            if (metadata.VelocityPort is < 1 or > 65535) throw new JsonException("The Velocity listener port is out of range.");
            return metadata;
        }
        catch (JsonException)
        {
            throw new PanelException(400, "BACKUP_METADATA_INVALID",
                "The backup's server core metadata is invalid.");
        }
    }

    private static string[] ReadExcludedPaths(BackupEntity backup)
    {
        try { return BackupExclusions.Read(backup.ExcludedPathsJson); }
        catch (InvalidDataException)
        { throw new PanelException(400, "BACKUP_METADATA_INVALID", "The backup's excluded path list is invalid."); }
    }

    private static SoftwareActivationService.SoftwareMetadataSnapshot WithoutModpack(
        SoftwareActivationService.SoftwareMetadataSnapshot metadata) => metadata with
    {
        ModpackName = null,
        ModpackVersion = null,
        ProjectId = null,
        VersionId = null,
        ModpackSource = null
    };

    private string BackupModpackState(Guid serverId, Guid backupId) =>
        Path.Combine(paths.ServerBackups(serverId), $".modpack-{backupId:N}");

    public async Task<IReadOnlySet<Guid>> RecoverInterruptedRestoresAsync(
        StateDbContext state, CancellationToken cancellationToken, Guid? onlyServerId = null)
    {
        var unrecovered = new HashSet<Guid>();
        if (!Directory.Exists(paths.Staging)) return unrecovered;
        foreach (var journal in Directory.EnumerateFiles(
                     paths.Staging, "backup-restore-*.json", SearchOption.TopDirectoryOnly))
        {
            cancellationToken.ThrowIfCancellationRequested();
            RestoreTransaction? restore = null;
            Guid? serverId = null;
            try
            {
                restore = RestoreTransaction.Open(paths, journal);
                serverId = restore.ServerId;
                if (onlyServerId.HasValue && serverId != onlyServerId) continue;
                var server = await state.Servers.SingleOrDefaultAsync(
                                 entity => entity.Id == restore.ServerId, cancellationToken)
                             ?? throw new InvalidDataException("The restored server no longer exists.");
                if (restore.IsCommitRecorded)
                {
                    restore.TargetMetadata.Restore(server);
                    await state.SaveChangesAsync(cancellationToken);
                    if (permissions is not null)
                        await permissions.NormalizeInstanceAsync(restore.ServerId, cancellationToken, restore.ExcludedPaths);
                    restore.Commit();
                    server.ClearRecovery();
                    await state.SaveChangesAsync(cancellationToken);
                    logger?.LogInformation("Finalized interrupted backup restore for {ServerId}", restore.ServerId);
                }
                else
                {
                    restore.RollbackFiles();
                    restore.OriginalMetadata.Restore(server);
                    await state.SaveChangesAsync(cancellationToken);
                    restore.FinishRollback();
                    server.ClearRecovery();
                    await state.SaveChangesAsync(cancellationToken);
                    logger?.LogWarning("Rolled back interrupted backup restore for {ServerId}", restore.ServerId);
                }
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                if (serverId is { } id)
                {
                    unrecovered.Add(id);
                    try
                    {
                        var server = await state.Servers.SingleOrDefaultAsync(
                            entity => entity.Id == id, cancellationToken);
                        if (server is not null)
                        {
                            server.RequireRecovery("Interrupted recovery could not restore the original files. Recovery artifacts have been preserved.");
                            server.ProcessId = null;
                            server.UpdatedAt = DateTimeOffset.UtcNow;
                            await state.SaveChangesAsync(cancellationToken);
                        }
                    }
                    catch (Exception stateException) when (stateException is not OperationCanceledException)
                    { logger?.LogError(stateException, "Could not block server {ServerId} after backup restore recovery failed", id); }
                }
                logger?.LogError(exception,
                    "Could not recover backup restore journal {Journal}; preserving it for recovery", journal);
            }
        }
        return unrecovered;
    }

    internal sealed class RestoreTransaction
    {
        // Version 2 journals carry excluded paths. A restore without them still writes version 1, which older
        // panels can recover; they reject version 2 and keep it for repair instead of dropping preserved data.
        private const int JournalVersion = 1;
        private const int ExcludedPathsJournalVersion = 2;
        private readonly PanelPaths _paths;
        private RestoreJournal _journal;
        private enum RestorePhase { Staged, Activated, CommitRecorded, Committed, FilesRestored, RolledBack }
        private RestorePhase _phase;

        public RestoreTransaction(
            PanelPaths paths,
            Guid operationId,
            Guid serverId,
            SoftwareActivationService.SoftwareMetadataSnapshot originalMetadata,
            SoftwareActivationService.SoftwareMetadataSnapshot targetMetadata,
            bool changeModpackState,
            bool restoreModpack,
            IReadOnlyCollection<string>? excludedPaths = null)
        {
            _paths = paths;
            var excluded = BackupExclusions.Normalize(excludedPaths ?? []);
            _journal = new RestoreJournal(excluded.Length == 0 ? JournalVersion : ExcludedPathsJournalVersion,
                operationId, serverId, false, originalMetadata, targetMetadata, changeModpackState, restoreModpack,
                Directory.Exists(paths.ServerModpack(serverId)), excluded.Length == 0 ? null : excluded);
        }

        private RestoreTransaction(PanelPaths paths, RestoreJournal journal)
        {
            _paths = paths;
            _journal = journal;
            _phase = journal.CommitRecorded ? RestorePhase.CommitRecorded : RestorePhase.Activated;
        }

        public Guid ServerId => _journal.ServerId;
        public bool CanRollback => _phase == RestorePhase.Activated;
        public bool IsCommitRecorded => _phase is RestorePhase.CommitRecorded or RestorePhase.Committed;
        public bool HasJournal => File.Exists(JournalPath);
        public SoftwareActivationService.SoftwareMetadataSnapshot OriginalMetadata => _journal.OriginalMetadata;
        public SoftwareActivationService.SoftwareMetadataSnapshot TargetMetadata => _journal.TargetMetadata;
        public IReadOnlyList<string> ExcludedPaths => _journal.ExcludedPaths ?? [];
        public string Stage => Path.Combine(_paths.Staging, $"backup-restore-stage-{_journal.OperationId:N}");
        public string ModpackStage => Path.Combine(_paths.Staging, $"backup-restore-modpack-stage-{_journal.OperationId:N}");
        private string Old => Path.Combine(_paths.Staging, $"backup-restore-old-{_journal.OperationId:N}");
        private string ModpackOld => Path.Combine(_paths.Staging, $"backup-restore-modpack-old-{_journal.OperationId:N}");
        private string Current => _paths.Instance(ServerId);
        private string CurrentModpack => _paths.ServerModpack(ServerId);
        private string JournalPath => Path.Combine(_paths.Staging, $"backup-restore-{_journal.OperationId:N}.json");

        /// <summary>
        /// Clears staged content at excluded paths and checks that each live entry there can move into the stage.
        /// Runs before activation, so after the journal exists anything at an excluded stage path is live data.
        /// </summary>
        public void PrepareExcludedPaths()
        {
            if (_phase != RestorePhase.Staged) throw new InvalidOperationException("The backup restore is already activated.");
            foreach (var path in ExcludedPaths)
            {
                RequireNoLinkedAncestors(Current, path);
                var staged = Combine(Stage, path);
                if (!RequireDirectoryAncestors(Stage, path, create: false))
                {
                    if (EntryExists(Combine(Current, path)))
                        throw new PanelException(409, "BACKUP_EXCLUSION_CONFLICT",
                            $"The backup has a file where the folder above “{path}” belongs, so the live “{path}” cannot be kept. Restore a different backup or move that live data first.");
                    continue;
                }
                if (!EntryExists(staged)) continue;
                if (IsRealDirectory(staged)) Directory.Delete(staged, true);
                else File.Delete(staged);
            }
        }

        public void Activate()
        {
            if (_phase != RestorePhase.Staged) throw new InvalidOperationException("The backup restore is already activated.");
            WriteJournal(_journal);
            _phase = RestorePhase.Activated;
            Directory.Move(Current, Old);
            // Excluded live entries are renamed, never copied, so their content and metadata stay as they are.
            foreach (var path in ExcludedPaths)
            {
                var live = Combine(Old, path);
                if (!EntryExists(live)) continue;
                RequireNoLinkedAncestors(Old, path);
                RequireDirectoryAncestors(Stage, path, create: true);
                MoveEntry(live, Combine(Stage, path));
            }
            Directory.Move(Stage, Current);
            if (!_journal.ChangeModpackState) return;
            if (Directory.Exists(CurrentModpack)) Directory.Move(CurrentModpack, ModpackOld);
            if (_journal.RestoreModpack) Directory.Move(ModpackStage, CurrentModpack);
        }

        public void MarkCommitted()
        {
            if (_phase is not (RestorePhase.Activated or RestorePhase.CommitRecorded)) throw new InvalidOperationException("The backup restore is not active.");
            var committed = _journal with { CommitRecorded = true };
            WriteJournal(committed);
            _journal = committed;
            _phase = RestorePhase.CommitRecorded;
        }

        public void Commit()
        {
            if (_phase is RestorePhase.Committed or RestorePhase.RolledBack) return;
            if (_phase != RestorePhase.CommitRecorded) throw new InvalidOperationException("The backup restore is not committed.");
            DeleteDirectory(Old);
            DeleteDirectory(ModpackOld);
            DeleteDirectory(Stage);
            DeleteDirectory(ModpackStage);
            File.Delete(JournalPath);
            _phase = RestorePhase.Committed;
        }

        public void RollbackFiles()
        {
            if (!CanRollback)
                throw new InvalidOperationException("The backup restore cannot be rolled back.");
            ReturnExcludedPaths();
            RestoreOriginal(Current, Old, originalRequired: true);
            if (_journal.ChangeModpackState)
                RestoreOriginal(CurrentModpack, ModpackOld, _journal.HadOriginalModpack);
            DeleteDirectory(Stage);
            DeleteDirectory(ModpackStage);
            _phase = RestorePhase.FilesRestored;
        }

        public void FinishRollback()
        {
            if (_phase == RestorePhase.RolledBack) return;
            if (_phase != RestorePhase.FilesRestored) throw new InvalidOperationException("Restore the original files before finishing rollback.");
            File.Delete(JournalPath);
            _phase = RestorePhase.RolledBack;
        }

        public void CleanupStaging()
        {
            if (HasJournal) return;
            DeleteDirectory(Stage);
            DeleteDirectory(ModpackStage);
        }

        public static RestoreTransaction Open(PanelPaths paths, string journalPath)
        {
            var name = Path.GetFileNameWithoutExtension(journalPath);
            const string prefix = "backup-restore-";
            if (!name.StartsWith(prefix, StringComparison.Ordinal) ||
                !Guid.TryParseExact(name.AsSpan(prefix.Length), "N", out var operationId))
                throw new InvalidDataException("The backup restore journal name is invalid.");
            var journal = JsonSerializer.Deserialize<RestoreJournal>(
                              File.ReadAllText(journalPath), MetadataJsonOptions)
                          ?? throw new InvalidDataException("The backup restore journal is empty.");
            if (journal.Version is not (JournalVersion or ExcludedPathsJournalVersion) || journal.OperationId != operationId ||
                journal.ServerId == Guid.Empty || journal.OriginalMetadata is null || journal.TargetMetadata is null ||
                journal.RestoreModpack && !journal.ChangeModpackState ||
                (journal.Version == JournalVersion) != (journal.ExcludedPaths is null))
                throw new InvalidDataException("The backup restore journal is invalid.");
            if (journal.ExcludedPaths is { } excluded)
            {
                string[] normalized;
                try { normalized = BackupExclusions.Normalize(excluded); }
                catch (PanelException exception) { throw new InvalidDataException("The backup restore journal is invalid.", exception); }
                if (normalized.Length == 0 || !normalized.SequenceEqual(excluded, StringComparer.Ordinal))
                    throw new InvalidDataException("The backup restore journal is invalid.");
            }
            return new RestoreTransaction(paths, journal);
        }

        private void WriteJournal(RestoreJournal journal) =>
            DurableFile.WriteJournal(JournalPath, journal, MetadataJsonOptions);

        // Puts each kept live entry back into the original tree before that tree returns. Until the stage becomes
        // current a kept entry is in the original tree or the stage; afterwards it is in the original or current tree.
        private void ReturnExcludedPaths()
        {
            if (!Directory.Exists(Old)) return;
            var holder = Directory.Exists(Stage) ? Stage : Current;
            foreach (var path in ExcludedPaths)
            {
                var kept = Combine(holder, path);
                if (!Directory.Exists(holder) || !RequireDirectoryAncestors(holder, path, create: false) || !EntryExists(kept)) continue;
                RequireNoLinkedAncestors(holder, path);
                var original = Combine(Old, path);
                if (EntryExists(original))
                    throw new IOException($"Both the original and restored trees hold the kept path {path}.");
                RequireNoLinkedAncestors(Old, path);
                if (!RequireDirectoryAncestors(Old, path, create: true))
                    throw new IOException($"A file blocks returning the kept path {path}.");
                MoveEntry(kept, original);
            }
        }

        private static string Combine(string root, string relative) =>
            Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));

        private static bool EntryExists(string path)
        {
            try { _ = File.GetAttributes(path); return true; }
            catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException) { return false; }
        }

        private static bool IsRealDirectory(string path) =>
            (File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == FileAttributes.Directory;

        // A link is renamed as the link itself; a real directory moves as a whole. Neither is ever followed.
        private static void MoveEntry(string source, string destination)
        {
            if (EntryExists(destination)) throw new IOException($"A restore destination already exists: {destination}");
            if (IsRealDirectory(source) || (File.GetAttributes(source) & FileAttributes.ReparsePoint) != 0 && Directory.Exists(source))
                Directory.Move(source, destination);
            else File.Move(source, destination);
        }

        // Refuses a kept path whose parent folders include a link: its content would live outside the instance.
        private static void RequireNoLinkedAncestors(string root, string relative)
        {
            var current = root;
            var segments = relative.Split('/');
            foreach (var segment in segments[..^1])
            {
                current = Path.Combine(current, segment);
                if (!EntryExists(current)) return;
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                    throw new PanelException(409, "BACKUP_EXCLUSION_CONFLICT",
                        $"The kept path “{relative}” passes through a symbolic link, so it cannot be preserved safely.");
                if (!IsRealDirectory(current)) return;
            }
        }

        // Returns false when a parent of the path is not a real directory. With create, missing parents are made.
        private static bool RequireDirectoryAncestors(string root, string relative, bool create)
        {
            var current = root;
            var segments = relative.Split('/');
            foreach (var segment in segments[..^1])
            {
                current = Path.Combine(current, segment);
                if (!EntryExists(current))
                {
                    if (!create) return true;
                    Directory.CreateDirectory(current);
                    continue;
                }
                if (!IsRealDirectory(current)) return false;
            }
            return true;
        }

        private static void RestoreOriginal(string current, string old, bool originalRequired)
        {
            if (Directory.Exists(old))
            {
                DeleteDirectory(current);
                Directory.Move(old, current);
                return;
            }
            if (!originalRequired)
            {
                DeleteDirectory(current);
                return;
            }
            if (!Directory.Exists(current))
                throw new DirectoryNotFoundException($"The original restore directory is missing: {current}");
        }

        private static void DeleteDirectory(string directory)
        {
            if (Directory.Exists(directory)) Directory.Delete(directory, true);
            else if (File.Exists(directory)) throw new IOException($"A file blocks restore recovery: {directory}");
        }

        private sealed record RestoreJournal(
            int Version,
            Guid OperationId,
            Guid ServerId,
            bool CommitRecorded,
            SoftwareActivationService.SoftwareMetadataSnapshot OriginalMetadata,
            SoftwareActivationService.SoftwareMetadataSnapshot TargetMetadata,
            bool ChangeModpackState,
            bool RestoreModpack,
            bool HadOriginalModpack,
            string[]? ExcludedPaths = null);
    }

    private async Task ExtractSafeAsync(string archivePath, string destination, CancellationToken cancellationToken)
    {
        using var archive = ZipFile.OpenRead(archivePath);
        ValidateArchiveLimits(archive);
        foreach (var entry in archive.Entries)
        {
            _ = resolver.Resolve(destination, entry.FullName.Replace('/', Path.DirectorySeparatorChar));
        }
        long actual = 0;
        foreach (var entry in archive.Entries)
        {
            if (((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000) throw new PanelException(400, "PATH_OUTSIDE_SERVER", "Backup contains a symbolic link.");
            var output = resolver.Resolve(destination, entry.FullName.Replace('/', Path.DirectorySeparatorChar));
            if (entry.FullName.EndsWith('/')) { Directory.CreateDirectory(output); continue; }
            Directory.CreateDirectory(Path.GetDirectoryName(output)!);
            await using var source = entry.Open(); await using var target = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, true);
            actual = await ArchiveIO.CopyWithLimitAsync(source, target, actual, options.Value.MaxBackupBytes,
                () => new PanelException(400, "ZIP_LIMIT_EXCEEDED", "The backup expands beyond the safe limit."), cancellationToken);
        }
    }

    private void ValidateArchiveLimits(ZipArchive archive)
    {
        if (archive.Entries.Count > options.Value.MaxBackupEntries)
            throw new PanelException(400, "ZIP_LIMIT_EXCEEDED", "The backup contains too many entries.");
        long declared = 0;
        foreach (var entry in archive.Entries)
        {
            try { declared = checked(declared + entry.Length); }
            catch (OverflowException) { throw new PanelException(400, "ZIP_LIMIT_EXCEEDED", "The backup expands beyond the safe limit."); }
            if (declared > options.Value.MaxBackupBytes)
                throw new PanelException(400, "ZIP_LIMIT_EXCEEDED", "The backup expands beyond the safe limit.");
        }
    }

    private async Task EnsureServerAsync(Guid id, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (!await db.Servers.AnyAsync(x => x.Id == id, cancellationToken)) throw PanelProblems.NotFound("Server");
    }

    private static void EnsureCreateAllowed(ServerState state, bool processRunning)
    {
        if ((state == ServerState.Running && processRunning) || (state == ServerState.Stopped && !processRunning)) return;
        throw PanelProblems.Conflict("SERVER_BUSY", "The server cannot be backed up in its current state.");
    }

    private async Task WaitJobAsync(Guid jobId, CancellationToken cancellationToken)
    {
        while (true)
        {
            var job = await operations.GetAsync(jobId, cancellationToken) ?? throw PanelProblems.NotFound("Job");
            if (job.State == JobState.Completed) return;
            if (OperationQueue.IsTerminal(job.State)) throw new PanelException(500, "OPERATION_FAILED", "Scheduled backup failed.", job.Error);
            await Task.Delay(500, cancellationToken);
        }
    }
}
