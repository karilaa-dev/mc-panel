using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed class OperationsMonitor(IDbContextFactory<StateDbContext> factory, PanelPaths paths,
    IOptions<PanelOptions> options, IHttpClientFactory clients, ILogger<OperationsMonitor> logger, PersistentRuntimeClient runtime) : BackgroundService
{
    private readonly SemaphoreSlim _incidentLock = new(1, 1);
    private readonly Dictionary<Guid, long> _lastDrops = new();

    public async Task SetIncidentAsync(string code, Guid? serverId, string message, bool active, CancellationToken token)
    {
        await _incidentLock.WaitAsync(token);
        try
        {
            await using var db = await factory.CreateDbContextAsync(token);
            var incident = await db.Incidents.Where(x => x.Code == code && x.ServerId == serverId && x.ResolvedAt == null).FirstOrDefaultAsync(token);
            if (incident is null && !active) return;
            if (incident is null) { incident = new() { Code = code, ServerId = serverId, Message = message }; db.Incidents.Add(incident); }
            if (active && incident.Message == message && db.Entry(incident).State != EntityState.Added) return;
            incident.UpdatedAt = DateTimeOffset.UtcNow;
            if (!active)
            {
                incident.ResolvedAt = incident.UpdatedAt;
                if (incident.NotifiedAt is null)
                {
                    incident.NoticeFailures = 0;
                    incident.NextNoticeAt = null;
                    incident.NoticeError = null;
                }
            }
            incident.Message = !active && incident.Message != message ? $"{incident.Message} Resolved. {message}" : message;
            await db.SaveChangesAsync(token);
        }
        finally { _incidentLock.Release(); }
    }

    public async Task AuditAsync(string actor, string action, string target, string outcome, string? correlation, string? remote, CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        db.AuditEvents.Add(new() { Actor = Limit(actor, 128), Action = Limit(action, 128), Target = Limit(AuditTarget(action, target), 4608), Outcome = Limit(outcome, 64), CorrelationId = correlation, RemoteAddress = remote });
        await db.SaveChangesAsync(token);
    }
    private static string Limit(string value, int length) => value[..Math.Min(value.Length, length)];

    internal static string AuditTarget(string action, string target)
    {
        if (!string.Equals(action, "console-command", StringComparison.OrdinalIgnoreCase)) return target;
        // Older records used "{serverId}: {arguments}". Never display or index the latter.
        return Guid.TryParse(target.Split(':', 2)[0], out var id) ? id.ToString() : "Server console";
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        Task.WhenAll(RepeatAsync(InspectAsync, "inspection", stoppingToken),
                     RepeatAsync(DeliverAlertsAsync, "notification", stoppingToken));

    private async Task RepeatAsync(Func<CancellationToken, Task> work, string name, CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try { await work(token); }
            catch (Exception exception) when (!token.IsCancellationRequested)
            {
                // HttpRequestException can include a credential-bearing URL.
                if (name == "notification") logger.LogWarning("Alert delivery unavailable. Check the alert credential and network.");
                else logger.LogError(exception, "Operational monitoring failed");
            }
            await Task.Delay(TimeSpan.FromSeconds(30), token);
        }
    }

    internal async Task InspectAsync(CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        var now = DateTimeOffset.UtcNow;
        var auditCutoff = now.AddDays(-Math.Max(1, options.Value.AuditRetentionDays));
        var historyCutoff = now.AddDays(-30);
        await db.AuditEvents.Where(x => x.Timestamp < auditCutoff).ExecuteDeleteAsync(token);
        await db.ExtensionBatches.Where(x => x.CreatedAt < historyCutoff).ExecuteDeleteAsync(token);
        await db.ScheduleRuns.Where(x => x.FinishedAt < historyCutoff).ExecuteDeleteAsync(token);
        await db.Incidents.Where(x => x.ResolvedAt < historyCutoff).ExecuteDeleteAsync(token);

        var servers = await db.Servers.AsNoTracking().ToListAsync(token);
        var active = servers.Select(s => s.Id).ToHashSet();
        var schedules = await db.Schedules.AsNoTracking().ToListAsync(token);
        var scheduleIds = schedules.Select(s => (s.ServerId, "SCHEDULE_" + s.Id.ToString("N"))).ToHashSet();
        var conditions = await db.Incidents.AsNoTracking().Where(i => i.ResolvedAt == null && i.ServerId != null)
            .Select(i => new { i.Code, ServerId = i.ServerId!.Value }).Distinct().ToListAsync(token);
        foreach (var incident in conditions)
        {
            if (!active.Contains(incident.ServerId))
                await SetIncidentAsync(incident.Code, incident.ServerId, "The server was removed.", false, token);
            else if (incident.Code.StartsWith("SCHEDULE_", StringComparison.Ordinal) &&
                     !scheduleIds.Contains((incident.ServerId, incident.Code)))
                await SetIncidentAsync(incident.Code, incident.ServerId, "The schedule was deleted.", false, token);
        }
        var drive = ArchiveIO.DataDrive(paths.Data);
        await SetIncidentAsync("LOW_DISK_SPACE", null, "The data filesystem is below its free-space reserve.",
            drive.AvailableFreeSpace < Math.Max(options.Value.ReservedDiskBytes * 2, drive.TotalSize / 10), token);
        var byServer = schedules.ToLookup(s => s.ServerId);
        foreach (var server in servers)
        {
            await SetIncidentAsync("RECOVERY_REQUIRED", server.Id, server.RecoveryReason ?? "Recovery completed.", server.RecoveryRequired, token);
            if (server.Kind == ServerKind.Gate) continue;
            var target = await BackupDeadlines.ForServerAsync(server, byServer[server.Id], db, paths, now, token);
            await SetIncidentAsync("BACKUP_OVERDUE", server.Id, target.Deadline is null ? target.Source :
                $"Last verified copy — {BackupDeadlines.Stamp(target.LastCopyAt)}. Deadline — {BackupDeadlines.Stamp(target.Deadline)}. {target.Source}, plus {target.GraceMinutes} min grace.",
                target.Overdue, token);

            // Check each server's most recent terminal backup. Another busy server cannot push
            // the source job out of a global "latest N" list.
            var recent = await db.Jobs.AsNoTracking().Where(j => j.ServerId == server.Id && j.Type == "Backup" &&
                    (j.State == JobState.Completed || j.State == JobState.Failed))
                .OrderByDescending(j => j.CreatedAt).ThenByDescending(j => j.UpdatedAt)
                .Select(j => new { j.State, j.Error, j.CreatedAt }).FirstOrDefaultAsync(token);
            var failed = recent?.State == JobState.Failed && !(target.LastCopyAt > recent.CreatedAt);
            var detail = failed ? recent!.Error ?? "A backup failed." : recent is null
                ? "The source job is no longer retained." : "A newer backup completed.";
            await SetIncidentAsync("BACKUP_FAILED", server.Id, detail, failed, token);
        }
        foreach (var schedule in schedules.Where(s => active.Contains(s.ServerId)))
            await SetIncidentAsync("SCHEDULE_" + schedule.Id.ToString("N"), schedule.ServerId,
                $"Schedule “{schedule.Name}” · {schedule.LastResult}", schedule.LastResult?.StartsWith("Failed", StringComparison.Ordinal) == true, token);

        var lastRemote = await db.RecoveryPoints.Where(x => x.ReplicatedAt != null && x.VerifiedAt != null)
            .MaxAsync(x => (DateTimeOffset?)x.CreatedAt, token);
        var first = await db.RecoveryPoints.MinAsync(x => (DateTimeOffset?)x.CreatedAt, token);
        var deadline = BackupDeadlines.RemoteDeadline(options.Value, lastRemote, first);
        var configured = !string.IsNullOrWhiteSpace(options.Value.ReplicationDirectory);
        await SetIncidentAsync("OFF_HOST_RECOVERY_OVERDUE", null, !configured ? "Replication is disabled." :
            $"Last verified off-host copy — {BackupDeadlines.Stamp(lastRemote)}. Deadline — {(deadline.HasValue ? BackupDeadlines.Stamp(deadline) : "first capture required")}. Check the replication destination.",
            configured && (deadline is null || deadline <= now), token);

        foreach (var id in _lastDrops.Keys.Where(id => !active.Contains(id)).ToList()) _lastDrops.Remove(id);
        if (runtime.Enabled)
        {
            foreach (var snapshot in await runtime.RefreshAsync(token))
            {
                if (!active.Contains(snapshot.ServerId)) continue;
                await SetIncidentAsync("RUNTIME_STORAGE", snapshot.ServerId, snapshot.StorageError ?? "Runtime storage is available.", snapshot.StorageError is not null, token);
                await SetIncidentAsync("RUNTIME_LOGS_DROPPED", snapshot.ServerId, $"The runtime dropped {snapshot.DroppedLogLines:N0} console lines. Check storage and log volume.", snapshot.DroppedLogLines > _lastDrops.GetValueOrDefault(snapshot.ServerId), token);
                _lastDrops[snapshot.ServerId] = snapshot.DroppedLogLines;
            }
        }
        var runtimeIncidents = Path.Combine(paths.Runtime, "incidents");
        if (!Directory.Exists(runtimeIncidents)) return;
        foreach (var file in Directory.EnumerateFiles(runtimeIncidents, "*.json"))
        {
            try
            {
                var incident = JsonSerializer.Deserialize<RuntimeIncident>(await File.ReadAllTextAsync(file, token));
                if (incident is not null && active.Contains(incident.ServerId) &&
                    !string.IsNullOrWhiteSpace(incident.Code) && !string.IsNullOrWhiteSpace(incident.Message))
                    await SetIncidentAsync(incident.Code, incident.ServerId, incident.Message, !incident.Resolved, token);
            }
            catch (Exception error) when (error is JsonException or IOException or UnauthorizedAccessException)
            {
                logger.LogWarning("Could not read runtime incident {File}. Other incidents will still be processed.", Path.GetFileName(file));
            }
        }
    }

    private enum IncidentNotice { None, Opened, Resolved }

    internal async Task DeliverAlertsAsync(CancellationToken token)
    {
        if (options.Value.AlertWebhookFile is not { Length: > 0 } file || !File.Exists(file)) return;
        var value = (await File.ReadAllTextAsync(file, token)).Trim();
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != "https" || !string.IsNullOrEmpty(uri.UserInfo))
        { logger.LogWarning("Alert webhook credential must contain an HTTPS URL"); return; }
        await using var db = await factory.CreateDbContextAsync(token);
        var now = DateTimeOffset.UtcNow;
        var pending = await db.Incidents.Where(i => i.NextNoticeAt == null || i.NextNoticeAt <= now).Select(incident => new
        {
            Incident = incident,
            Notice = incident.ResolvedAt == null && incident.NotifiedAt == null ? IncidentNotice.Opened
                : incident.ResolvedAt != null && incident.NotifiedAt != null && incident.RecoveryNotifiedAt == null
                    ? IncidentNotice.Resolved : IncidentNotice.None
        }).Where(item => item.Notice != IncidentNotice.None)
            .OrderBy(item => item.Incident.OpenedAt).Take(20).ToListAsync(token);
        foreach (var item in pending)
        {
            var incident = item.Incident;
            try
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, uri)
                {
                    Content = JsonContent.Create(new { id = incident.Id, code = incident.Code, serverId = incident.ServerId, status = item.Notice == IncidentNotice.Opened ? "open" : "resolved", message = incident.Message, timestamp = incident.UpdatedAt })
                };
                using var response = await clients.CreateClient("alerts").SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
                response.EnsureSuccessStatusCode();
                if (item.Notice == IncidentNotice.Opened) incident.NotifiedAt = DateTimeOffset.UtcNow;
                else incident.RecoveryNotifiedAt = DateTimeOffset.UtcNow;
                incident.NoticeFailures = 0;
                incident.NextNoticeAt = null;
                incident.NoticeError = null;
            }
            catch (Exception e) when (!token.IsCancellationRequested)
            {
                incident.NoticeFailures = Math.Min(incident.NoticeFailures + 1, 10);
                incident.NextNoticeAt = DateTimeOffset.UtcNow.AddMinutes(Math.Min(60, 1 << (incident.NoticeFailures - 1)));
                incident.NoticeError = e is HttpRequestException { StatusCode: { } status }
                    ? $"Delivery returned HTTP {(int)status}." : "Delivery timed out or could not connect.";
                logger.LogWarning("Alert {IncidentId} could not be delivered. Retry at {Retry}", incident.Id, incident.NextNoticeAt);
            }
            await db.SaveChangesAsync(token);
        }
    }
}
