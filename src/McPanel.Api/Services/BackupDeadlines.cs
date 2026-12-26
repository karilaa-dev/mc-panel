using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed record SaveBackupTargetRequest(int? TargetMinutes, int GraceMinutes, string Revision);
public sealed record BackupDeadlineDto(int? TargetMinutes, int GraceMinutes, string Revision,
    DateTimeOffset? LastCopyAt, DateTimeOffset? DueAt, DateTimeOffset? Deadline, string Source, bool Overdue);

/// <summary>A target monitors the age of a verified copy. It never creates or modifies a schedule.</summary>
internal static class BackupDeadlines
{
    private static string Revision(ServerEntity server) =>
        $"{server.BackupTargetMinutes?.ToString() ?? "auto"}/{server.BackupGraceMinutes ?? 15}";

    // A source archive cannot silence warnings on its destination host.
    internal static void ResetForImport(ServerEntity server)
    {
        server.BackupTargetMinutes = null;
        server.BackupGraceMinutes = null;
    }

    internal static async Task<BackupDeadlineDto> TargetAsync(Guid id, StateDbContext db, PanelPaths paths,
        SaveBackupTargetRequest? change, CancellationToken token)
    {
        await using var transaction = change is null ? null : await db.Database.BeginTransactionAsync(token);
        var server = await db.Servers.SingleOrDefaultAsync(s => s.Id == id, token) ?? throw PanelProblems.NotFound("Server");
        if (server.Kind == ServerKind.Gate) throw PanelProblems.Validation("Back up Gate as part of panel recovery.");
        if (change is not null)
        {
            if (change.TargetMinutes is < 0 or > 525600 || change.GraceMinutes is < 0 or > 10080)
                throw PanelProblems.Validation("Use a target of up to one year and a grace period of up to one week, in minutes.");
            if (change.Revision != Revision(server))
                throw PanelProblems.Conflict("TARGET_CHANGED", "This backup target changed. Reload the current settings and review your edit.");
            server.BackupTargetMinutes = change.TargetMinutes;
            server.BackupGraceMinutes = change.GraceMinutes;
            await db.SaveChangesAsync(token);
            await transaction!.CommitAsync(token);
        }
        var schedules = await db.Schedules.AsNoTracking().Where(s => s.ServerId == id && s.Enabled).ToListAsync(token);
        return await ForServerAsync(server, schedules, db, paths, DateTimeOffset.UtcNow, token);
    }

    internal static async Task<BackupDeadlineDto> ForServerAsync(ServerEntity server, IEnumerable<ScheduleEntity> schedules,
        StateDbContext db, PanelPaths paths, DateTimeOffset now, CancellationToken token)
    {
        var candidates = db.Backups.AsNoTracking().Where(b => b.ServerId == server.Id && b.VerifiedAt != null)
            .OrderByDescending(b => b.CreatedAt).Select(b => new { b.CreatedAt, b.FileName, b.Size });
        DateTimeOffset? last = null;
        foreach (var copy in await candidates.ToListAsync(token))
        {
            var file = new FileInfo(Path.Combine(paths.ServerBackups(server.Id), copy.FileName));
            if (file.Exists && file.Length == copy.Size) { last = copy.CreatedAt; break; }
        }

        var baseline = last ?? server.CreatedAt;
        var grace = server.BackupGraceMinutes ?? 15;
        DateTimeOffset? due = null;
        var source = "Overdue warnings are off";
        if (server.BackupTargetMinutes is > 0 and <= 525600)
        {
            due = baseline.AddMinutes(server.BackupTargetMinutes.Value);
            source = "Custom maximum age";
        }
        else if (server.BackupTargetMinutes is null && server.Kind == ServerKind.Velocity)
            source = "Optional for Velocity";
        else if (server.BackupTargetMinutes is null)
        {
            // Recompute the first promised occurrence after the last good capture, not after 'now'.
            // A failed run must not keep moving the goal forward.
            foreach (var schedule in schedules.Where(s => s.Enabled && s.Frequency != "Once"))
            {
                try
                {
                    if (!SchedulerService.Actions(schedule).Any(a => string.Equals(a?.Action, "Backup", StringComparison.OrdinalIgnoreCase))) continue;
                    var next = ScheduleCalculator.Next(schedule.Frequency, SchedulerService.Trigger(schedule), schedule.TimeZone, baseline);
                    // A newly created schedule is not retroactive.
                    if (!schedule.LastRunAt.HasValue && schedule.NextRunAt > next) next = schedule.NextRunAt;
                    if (next.HasValue && (due is null || next < due))
                    {
                        due = next;
                        source = $"Schedule “{schedule.Name}”";
                    }
                }
                catch (Exception e) when (e is PanelException or JsonException or ArgumentException)
                {
                    // A malformed legacy trigger cannot suspend the fallback target.
                }
            }
            if (due is null)
            {
                due = baseline.AddHours(1);
                source = "Hourly default without a recurring backup schedule";
            }
        }
        var deadline = due?.AddMinutes(grace);
        return new(server.BackupTargetMinutes, grace, Revision(server), last, due, deadline, source, now >= deadline);
    }

    internal static string Stamp(DateTimeOffset? date) =>
        date is null ? "none" : date.Value.UtcDateTime.ToString("yyyy-MM-dd HH:mm 'UTC'", System.Globalization.CultureInfo.InvariantCulture);

    internal static DateTimeOffset? RemoteDeadline(PanelOptions options, DateTimeOffset? replicated, DateTimeOffset? firstLocal)
    {
        if (string.IsNullOrWhiteSpace(options.ReplicationDirectory)) return null;
        // Allow a first local capture to finish replicating. Later deadlines follow the last verified capture.
        var start = replicated?.AddMinutes(Math.Clamp(options.RecoveryIntervalMinutes, 1, 525600)) ?? firstLocal;
        return start?.AddMinutes(Math.Clamp(options.ReplicationGraceMinutes, 0, 10080));
    }
}
