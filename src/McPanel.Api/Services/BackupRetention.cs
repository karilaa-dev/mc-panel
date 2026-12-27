using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed partial class BackupService
{
    private async Task ApplyRetentionLockedAsync(Guid serverId, CancellationToken token)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var backups = await db.Backups.Where(x => x.ServerId == serverId).OrderByDescending(x => x.CreatedAt).ToListAsync(token);
        var (_, cleanup) = RetentionPlan(serverId, backups);
        foreach (var backup in backups.Where(x => cleanup.Contains(x.Id)))
        {
            token.ThrowIfCancellationRequested();
            var file = Path.Combine(paths.ServerBackups(serverId), backup.FileName);
            if (File.Exists(file)) File.Delete(file);
            var modpack = BackupModpackState(serverId, backup.Id);
            if (Directory.Exists(modpack)) Directory.Delete(modpack, true);
            db.Backups.Remove(backup);
        }
        await db.SaveChangesAsync(token);
    }

    private (Guid? Protected, HashSet<Guid> Cleanup) RetentionPlan(Guid serverId, IReadOnlyList<BackupEntity> backups, long? newBytes = null, Guid? pin = null)
    {
        HashSet<Guid> cleanup = [];
        // Keep the newest verified copy even when it exceeds the configured budget.
        Guid? protectedId = newBytes.HasValue ? null : backups.FirstOrDefault(x => x.VerifiedAt != null && File.Exists(Path.Combine(paths.ServerBackups(serverId), x.FileName)))?.Id;
        long retainedBytes = newBytes ?? 0;
        var retainedCount = newBytes.HasValue ? 1 : 0;
        var oldestAllowed = DateTimeOffset.UtcNow.AddDays(-Math.Max(1, options.Value.BackupRetentionDays));
        foreach (var backup in backups)
        {
            var keep = backup.Pinned || backup.Id == pin || backup.Id == protectedId ||
                (retainedCount < Math.Max(1, options.Value.BackupRetentionCount) &&
                 backup.CreatedAt >= oldestAllowed &&
                 retainedBytes + backup.Size <= Math.Max(0, options.Value.BackupRetentionBytes));
            if (keep) { retainedBytes = checked(retainedBytes + backup.Size); retainedCount++; }
            else cleanup.Add(backup.Id);
        }
        return (protectedId, cleanup);
    }

    public async Task SetPinnedAsync(Guid serverId, Guid backupId, bool pinned, CancellationToken token)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, token);
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var backup = await db.Backups.SingleOrDefaultAsync(x => x.Id == backupId && x.ServerId == serverId, token) ?? throw PanelProblems.NotFound("Backup");
        backup.Pinned = pinned;
        await db.SaveChangesAsync(token);
    }
}
