using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed class RecoveryBundleService(PanelPaths paths, IDbContextFactory<StateDbContext> factory,
    OperationQueue jobs, IOptions<PanelOptions> options,
    OperationsMonitor monitor, ILogger<RecoveryBundleService> logger) : BackgroundService
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    public string DirectoryPath => Path.Combine(paths.Data, "recovery");

    public Task<Contracts.JobDto> QueueAsync(CancellationToken token) => jobs.EnqueueAsync("PanelRecovery", null,
        (_, job, cancellation) => CreateAsync(job, cancellation), token, inputJson: "{}");

    private bool Configured => !string.IsNullOrWhiteSpace(options.Value.ReplicationDirectory);

    private async Task<(DateTimeOffset Due, Guid? Retry)> NextAsync(StateDbContext db, CancellationToken token)
    {
        var latest = await db.RecoveryPoints.AsNoTracking().OrderByDescending(x => x.CreatedAt).FirstOrDefaultAsync(token);
        var lastAttempt = await db.Jobs.AsNoTracking().Where(x => x.Type == "PanelRecovery" || x.Type == "PanelReplication")
            .OrderByDescending(x => x.CreatedAt).Select(x => (DateTimeOffset?)x.CreatedAt).FirstOrDefaultAsync(token);
        var now = DateTimeOffset.UtcNow;
        var cooldown = (lastAttempt ?? DateTimeOffset.MinValue).AddMinutes(5);
        var capture = latest?.CreatedAt.AddMinutes(options.Value.RecoveryIntervalMinutes) ?? now;
        if (latest is not null && latest.VerifiedAt is null && File.Exists(Path.Combine(DirectoryPath, latest.FileName)))
        {
            var retry = latest.CreatedAt.AddMinutes(5);
            if (cooldown > retry) retry = cooldown;
            // A split local/remote failure should reuse the archive until the next scheduled capture.
            if (retry < capture && now < capture) return (retry, latest.Id);
        }
        return (cooldown > capture ? cooldown : capture, null);
    }

    public async Task<object> StatusAsync(CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        var points = await db.RecoveryPoints.AsNoTracking().OrderByDescending(x => x.CreatedAt).ToListAsync(token);
        var (when, retry) = await NextAsync(db, token);
        var (free, inFlight) = ArchiveIO.Space(paths.Data);
        var files = points.Select(point => new
        {
            point.Id,
            point.FileName,
            point.Sha256,
            point.CreatedAt,
            point.Size,
            point.VerifiedAt,
            point.ReplicatedAt,
            point.Error,
            available = File.Exists(Path.Combine(DirectoryPath, point.FileName)),
            includesInstances = !point.FileName.StartsWith("panel-settings-", StringComparison.Ordinal)
        }).ToArray();
        return new
        {
            configured = Configured,
            intervalMinutes = options.Value.RecoveryIntervalMinutes,
            points = files,
            graceMinutes = Math.Clamp(options.Value.ReplicationGraceMinutes, 0, 10080),
            remoteDeadline = BackupDeadlines.RemoteDeadline(options.Value,
                files.FirstOrDefault(x => x.VerifiedAt != null && x.ReplicatedAt != null)?.CreatedAt, files.LastOrDefault()?.CreatedAt),
            lastLocalAt = files.FirstOrDefault(x => x.available)?.CreatedAt,
            lastVerifiedAt = files.Max(x => x.VerifiedAt),
            nextAt = Configured ? (DateTimeOffset?)when : null,
            retryId = Configured ? retry : null,
            freeBytes = free,
            reservedBytes = options.Value.ReservedDiskBytes,
            inFlightBytes = inFlight,
            usedBytes = files.Where(x => x.available).Sum(x => x.Size)
        };
    }

    public async Task<Contracts.JobDto> RetryReplicationAsync(Guid id, CancellationToken token)
    {
        if (!Configured) throw PanelProblems.Conflict("REPLICATION_DISABLED", "Configure off-host replication first.");
        await using var db = await factory.CreateDbContextAsync(token);
        if (await db.Jobs.Where(JobLifecycle.Active).AnyAsync(x => x.Type == "PanelRecovery" || x.Type == "PanelReplication", token))
            throw PanelProblems.Conflict("REPLICATION_ACTIVE", "A panel backup or copy is already active.");
        var point = await db.RecoveryPoints.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, token) ?? throw PanelProblems.NotFound("Recovery point");
        if (point.VerifiedAt.HasValue) throw PanelProblems.Conflict("ALREADY_VERIFIED", "This copy was verified already.");
        if (!File.Exists(Path.Combine(DirectoryPath, point.FileName))) throw PanelProblems.NotFound("Local recovery file");
        return await jobs.EnqueueAsync("PanelReplication", null, (_, job, ct) => RetryAsync(id, job, ct), token);
    }

    private async Task RetryAsync(Guid id, Guid job, CancellationToken token)
    {
        await _gate.WaitAsync(token);
        try
        {
            await using var db = await factory.CreateDbContextAsync(token);
            var point = await db.RecoveryPoints.SingleOrDefaultAsync(x => x.Id == id, token) ?? throw PanelProblems.NotFound("Recovery point");
            if (point.VerifiedAt.HasValue) return;
            var source = Path.Combine(DirectoryPath, point.FileName);
            try
            {
                if (!Configured) throw PanelProblems.Conflict("REPLICATION_DISABLED", "Configure off-host replication first.");
                await jobs.ProgressAsync(job, 10, "Checking the saved local archive", token);
                if (await ArchiveIO.Sha256Async(source, token) != point.Sha256) throw new IOException("Local checksum changed. Capture a new panel backup.");
                await jobs.ProgressAsync(job, 40, "Copying and verifying the existing archive", token);
                await ReplicateAsync(source, options.Value.ReplicationDirectory!, point.Sha256, token);
                point.ReplicatedAt = point.VerifiedAt = DateTimeOffset.UtcNow;
                point.Error = null;
                await db.SaveChangesAsync(token);
                if (!await db.RecoveryPoints.AnyAsync(x => x.CreatedAt > point.CreatedAt && x.Error != null, token))
                    await monitor.SetIncidentAsync("RECOVERY_BUNDLE_FAILED", null, "Saved panel backup copied and verified.", false, token);
            }
            catch (Exception error)
            {
                point.Error = error.Message;
                await db.SaveChangesAsync(CancellationToken.None);
                await monitor.SetIncidentAsync("RECOVERY_BUNDLE_FAILED", null, error.Message, true, CancellationToken.None);
                throw;
            }
        }
        finally { _gate.Release(); }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (Configured)
                {
                    await using var db = await factory.CreateDbContextAsync(stoppingToken);
                    var (when, retry) = await NextAsync(db, stoppingToken);
                    if (DateTimeOffset.UtcNow >= when && !await db.Jobs.Where(JobLifecycle.Active)
                        .AnyAsync(x => x.Type == "PanelRecovery" || x.Type == "PanelReplication", stoppingToken))
                    {
                        if (retry.HasValue) await RetryReplicationAsync(retry.Value, stoppingToken);
                        else await QueueAsync(stoppingToken);
                    }
                }
            }
            catch (Exception exception) when (exception is not OperationCanceledException) { logger.LogError(exception, "Recovery scheduling failed"); }
            await Task.Delay(TimeSpan.FromSeconds(30), stoppingToken);
        }
    }

    internal async Task CreateAsync(Guid jobId, CancellationToken token)
    {
        await _gate.WaitAsync(token);
        var id = Guid.NewGuid(); var stage = Path.Combine(paths.Staging, $"recovery-{id:N}");
        var temporary = Path.Combine(DirectoryPath, $".{id:N}.partial");
        try
        {
            await using var db = await factory.CreateDbContextAsync(token);
            var required = checked(ArchiveIO.Measure(paths.Keys).Bytes + ArchiveIO.Measure(paths.Icons).Bytes + ArchiveIO.Measure(paths.Config).Bytes);
            foreach (var file in new[] { paths.StateDatabase, paths.StateDatabase + "-wal" })
                if (File.Exists(file)) required = checked(required + new FileInfo(file).Length);
            using var diskReservation = ArchiveIO.ReserveSpace(paths.Data, checked(required * 3 + 64 * 1024 * 1024), options.Value.ReservedDiskBytes);
            Directory.CreateDirectory(stage); Directory.CreateDirectory(DirectoryPath);
            if (!OperatingSystem.IsWindows()) { File.SetUnixFileMode(stage, (UnixFileMode)448); File.SetUnixFileMode(DirectoryPath, (UnixFileMode)448); }
            var data = Path.Combine(stage, "data"); Directory.CreateDirectory(data);
            var capturedAt = DateTimeOffset.UtcNow;
            foreach (var name in new[] { "keys", "icons" })
                if (Directory.Exists(Path.Combine(paths.Data, name))) await ArchiveIO.CopyAsync(Path.Combine(paths.Data, name), Path.Combine(data, name), token);
            await ArchiveIO.CopyAsync(paths.Config, Path.Combine(stage, "config"), token);
            foreach (var name in new[] { "state.db" })
            {
                if (!File.Exists(Path.Combine(paths.Data, name))) continue;
                await using var source = new SqliteConnection($"Data Source={Path.Combine(paths.Data, name)};Mode=ReadOnly;Pooling=False");
                await source.OpenAsync(token);
                await SchemaMigration.SnapshotAsync(source, Path.Combine(data, name), token);
            }
            // Only panel-owned state belongs to this archive. Instances are exported separately.
            await using (var snapshot = new StateDbContext(new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={Path.Combine(data, "state.db")};Pooling=False").Options))
            {
                await snapshot.ExtensionFiles.ExecuteDeleteAsync(token);
                await snapshot.Servers.ExecuteDeleteAsync(token);
                await snapshot.Backups.ExecuteDeleteAsync(token);
                await snapshot.Schedules.ExecuteDeleteAsync(token);
                await snapshot.ScheduleRuns.ExecuteDeleteAsync(token);
                await snapshot.Players.ExecuteDeleteAsync(token);
                await snapshot.GateBackends.ExecuteDeleteAsync(token);
                await snapshot.GateExternalBackends.ExecuteDeleteAsync(token);
                await snapshot.GateSettings.ExecuteDeleteAsync(token);
                await snapshot.Jobs.ExecuteDeleteAsync(token);
                await snapshot.Incidents.ExecuteDeleteAsync(token);
                await snapshot.RecoveryPoints.ExecuteDeleteAsync(token);
                await snapshot.Admins.ExecuteUpdateAsync(update => update.SetProperty(x => x.LastConsoleSequence, 0), token);
                // Deleted instance records must not remain in SQLite's free pages.
                await snapshot.Database.ExecuteSqlRawAsync("VACUUM;", token);
                await snapshot.Database.ExecuteSqlRawAsync("PRAGMA wal_checkpoint(TRUNCATE);", token);
            }
            await jobs.ProgressAsync(jobId, 80, "Packaging and checksumming recovery data", token);
            await RecoveryArchive.PackAsync(stage, temporary, "panel-settings", capturedAt, token);
            var fileName = $"panel-settings-{capturedAt:yyyyMMddTHHmmss}-{id:N}.zip";
            var destination = Path.Combine(DirectoryPath, fileName); File.Move(temporary, destination);
            var point = new RecoveryPointEntity { Id = id, CreatedAt = capturedAt, FileName = fileName, Size = new FileInfo(destination).Length, Sha256 = await ArchiveIO.Sha256Async(destination, token) };
            db.RecoveryPoints.Add(point); await db.SaveChangesAsync(token);
            try
            {
                if (options.Value.ReplicationDirectory is { Length: > 0 } remote)
                {
                    await jobs.ProgressAsync(jobId, 90, "Replicating recovery bundle and verifying destination", token);
                    await ReplicateAsync(destination, remote, point.Sha256, token);
                    point.ReplicatedAt = DateTimeOffset.UtcNow; point.VerifiedAt = DateTimeOffset.UtcNow;
                }
                await db.SaveChangesAsync(token);
                await RetainAsync(db, token);
                await monitor.SetIncidentAsync("RECOVERY_BUNDLE_FAILED", null, "Panel recovery completed.", false, token);
            }
            catch (Exception exception)
            {
                point.Error = exception.Message;
                await db.SaveChangesAsync(CancellationToken.None);
                await RetainAsync(db, CancellationToken.None);
                throw;
            }
        }
        catch (Exception exception)
        {
            try { await monitor.SetIncidentAsync("RECOVERY_BUNDLE_FAILED", null, exception.Message, true, CancellationToken.None); } catch { }
            throw;
        }
        finally
        {
            try { if (Directory.Exists(stage)) Directory.Delete(stage, true); if (File.Exists(temporary)) File.Delete(temporary); }
            finally { _gate.Release(); }
        }
    }

    internal static async Task ReplicateAsync(string source, string remote, string sha256, CancellationToken token)
    {
        if (!Directory.Exists(remote)) throw new IOException("Replication destination must already exist; check the off-host mount.");
        if (ArchiveIO.DataDrive(remote).DriveType != DriveType.Network || ArchiveIO.DataDrive(source).Name == ArchiveIO.DataDrive(remote).Name)
            throw new IOException("Replication requires an off-host network filesystem such as NFS or SMB. Local filesystems do not count as off-host recovery.");
        var destination = Path.Combine(remote, Path.GetFileName(source));
        if (File.Exists(destination))
        {
            if (await ArchiveIO.Sha256Async(destination, token) == sha256) return;
            throw new IOException("The remote archive already exists with a different checksum. Preserve it for review.");
        }
        ArchiveIO.RequireSpace(remote, new FileInfo(source).Length, 0);
        var temporary = destination + $".{Guid.NewGuid():N}.partial";
        try
        {
            await using (var input = File.OpenRead(source))
            await using (var output = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, true))
            { await input.CopyToAsync(output, token); output.Flush(true); }
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(temporary, (UnixFileMode)384);
            if (await ArchiveIO.Sha256Async(temporary, token) != sha256) throw new IOException("Replicated recovery checksum failed.");
            File.Move(temporary, destination, false);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }

    private async Task RetainAsync(StateDbContext db, CancellationToken token)
    {
        var points = await db.RecoveryPoints.OrderByDescending(x => x.CreatedAt).ToListAsync(token);
        var protectedId = points.FirstOrDefault(x => x.VerifiedAt != null)?.Id;
        var newest = points.FirstOrDefault(x => File.Exists(Path.Combine(DirectoryPath, x.FileName)))?.Id;
        long bytes = 0; int count = 0;
        foreach (var point in points)
        {
            if (point.Id == newest || point.Id == protectedId || count < Math.Max(2, options.Value.BackupRetentionCount) && bytes + point.Size <= options.Value.BackupRetentionBytes && point.CreatedAt > DateTimeOffset.UtcNow.AddDays(options.Value.BackupRetentionDays * -1))
            { bytes += point.Size; count++; continue; }
            File.Delete(Path.Combine(DirectoryPath, point.FileName));
            // Remote retention belongs to the destination administrator: never prune the off-host last copy.
            db.RecoveryPoints.Remove(point);
        }
        await db.SaveChangesAsync(token);
    }
}
