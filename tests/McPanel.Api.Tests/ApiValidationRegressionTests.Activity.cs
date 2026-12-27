using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    [Fact]
    public async Task Activity_pages_history_separately_from_an_old_open_incident_and_links_jobs()
    {
        var jobId = Guid.NewGuid();
        await WithStateDbAsync(async db =>
        {
            db.Incidents.Add(new()
            {
                ServerId = _serverId,
                Code = "SCHEDULE_" + Guid.NewGuid().ToString("N"),
                Message = "Needs review",
                OpenedAt = DateTimeOffset.UtcNow.AddYears(-1)
            });
            for (var index = 0; index < 204; index++)
                db.Incidents.Add(new() { Code = "EXAMPLE", Message = $"Closed {index}", ResolvedAt = DateTimeOffset.UtcNow });
            db.Jobs.Add(new() { Id = jobId, Type = "Backup", State = JobState.Failed, ServerId = _serverId, Error = "No disk space" });
            await db.SaveChangesAsync();
        });
        var root = "/api/v1/activity/";
        var dashboard = await _client!.GetFromJsonAsync<IncidentEntity[]>("/api/v1/incidents");
        Assert.Equal("Needs review", Assert.Single(dashboard!, i => i.ResolvedAt is null).Message);
        var open = await _client!.GetFromJsonAsync<ActivityPage<IncidentEntity>>(root + $"incidents?kind=SCHEDULE&serverId={_serverId}");
        Assert.Equal("Needs review", Assert.Single(open!.Items).Message);
        Assert.Equal(1, open.OpenCount);
        var closed = await _client!.GetFromJsonAsync<ActivityPage<IncidentEntity>>(root + "incidents?state=resolved&page=11&hours=1");
        Assert.Equal(204, closed!.Total);
        Assert.Equal(1, closed.OpenCount);
        Assert.Equal(4, closed.Items.Count);
        var jobs = await _client!.GetFromJsonAsync<JsonElement>(root + $"jobs?serverId={_serverId}&state=Failed&kind=Backup&q=disk");
        Assert.Equal(jobId, jobs.GetProperty("items")[0].GetProperty("id").GetGuid());
        using var invalid = await _client!.GetAsync(root + "jobs?hours=-1");
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
    }

    [Fact]
    public async Task Activity_accepted_rejected_and_historical_commands_do_not_expose_arguments()
    {
        if (OperatingSystem.IsWindows()) return;
        const string command = "{\"command\":\"say audit-marker\"}";
        var url = $"/api/v1/servers/{_serverId}/console";
        using (var stopped = await SendJsonAsync(HttpMethod.Post, url, command)) Assert.False(stopped.IsSuccessStatusCode);
        var supervisor = _factory!.Services.GetRequiredService<ProcessSupervisor>();
        await supervisor.StartAsync(_serverId, false, default);
        try
        {
            using var accepted = await SendJsonAsync(HttpMethod.Post, url, command);
            Assert.Equal(HttpStatusCode.NoContent, accepted.StatusCode);
        }
        finally { await supervisor.StopAsync(_serverId, default); }
        await WithStateDbAsync(async db =>
        {
            var commands = await db.AuditEvents.Where(a => a.Action == "console-command").ToListAsync();
            Assert.Equal(2, commands.Count);
            Assert.All(commands, a => Assert.Equal(_serverId.ToString(), a.Target));
            db.AuditEvents.Add(new() { Actor = "admin", Action = "console-command", Target = $"{_serverId}: say audit-marker", Outcome = "403" });
            await db.SaveChangesAsync();
        });
        var audit = await _client!.GetStringAsync("/api/v1/audit");
        Assert.DoesNotContain("audit-marker", audit);
        var history = await _client!.GetFromJsonAsync<ActivityPage<AuditEventEntity>>($"/api/v1/activity/audit?serverId={_serverId}&state=failed&kind=console-command");
        Assert.Equal(2, history!.Total);
        Assert.All(history.Items, a => Assert.Equal(_serverId.ToString(), a.Target));
        var search = await _client!.GetFromJsonAsync<ActivityPage<AuditEventEntity>>("/api/v1/activity/audit?q=audit-marker");
        Assert.Empty(search!.Items);
    }

    [Fact]
    public async Task Activity_monitor_retires_deleted_schedules_servers_and_jobs_preserving_original_reasons()
    {
        var monitor = _factory!.Services.GetRequiredService<OperationsMonitor>();
        var schedule = new ScheduleEntity
        {
            Id = Guid.NewGuid(),
            ServerId = _serverId,
            Name = "Weekly",
            Frequency = "Weekly",
            LastResult = "Failed: Could not copy"
        };
        var missing = Guid.NewGuid();
        await WithStateDbAsync(async db =>
        {
            db.Schedules.Add(schedule);
            db.Jobs.Add(new() { Id = Guid.NewGuid(), ServerId = _serverId, Type = "Backup", State = JobState.Failed, Error = "Offline" });
            await db.SaveChangesAsync();
        });
        await monitor.SetIncidentAsync("RUNTIME_STORAGE", missing, "Lost server", true, default);
        var dir = Path.Combine(_paths!.Runtime, "incidents");
        Directory.CreateDirectory(dir);
        await File.WriteAllTextAsync(Path.Combine(dir, "invalid.json"), "{");
        await File.WriteAllTextAsync(Path.Combine(dir, "missing.json"), JsonSerializer.Serialize(new RuntimeIncident(missing, "RUNTIME_STORAGE", "Lost server", DateTimeOffset.UtcNow)));
        await monitor.InspectAsync(default);
        var code = "SCHEDULE_" + schedule.Id.ToString("N");
        await WithStateDbAsync(async db =>
        {
            Assert.True(await db.Incidents.AnyAsync(i => i.Code == code && i.ResolvedAt == null));
            Assert.True(await db.Incidents.AnyAsync(i => i.Code == "BACKUP_FAILED" && i.ResolvedAt == null));
            await db.Schedules.ExecuteDeleteAsync();
            await db.Jobs.Where(j => j.Type == "Backup").ExecuteDeleteAsync();
        });
        await monitor.InspectAsync(default);
        await WithStateDbAsync(async db =>
        {
            var closed = await db.Incidents.Where(i => i.ResolvedAt != null).ToListAsync();
            var retired = Assert.Single(closed, i => i.Code == code);
            Assert.Contains("Could not copy", retired.Message);
            Assert.Contains("deleted", retired.Message);
            Assert.Contains("no longer retained", Assert.Single(closed, i => i.Code == "BACKUP_FAILED").Message);
            Assert.Contains("removed", Assert.Single(closed, i => i.ServerId == missing).Message);
        });
    }

    [Fact]
    public async Task Activity_backup_deadlines_track_schedules_new_servers_offhost_grace_and_manual_targets()
    {
        var monitor = _factory!.Services.GetRequiredService<OperationsMonitor>();
        var url = $"/api/v1/servers/{_serverId}/backup-target";
        var initial = await _client!.GetFromJsonAsync<BackupDeadlineDto>(url);
        Assert.False(initial!.Overdue);
        Assert.NotNull(initial.Deadline);
        var now = DateTimeOffset.UtcNow;
        var options = new PanelOptions { ReplicationDirectory = "configured", RecoveryIntervalMinutes = 1440, ReplicationGraceMinutes = 20 };
        Assert.Equal(now.AddMinutes(1460), BackupDeadlines.RemoteDeadline(options, now, now.AddDays(-3)));
        Assert.Equal(now.AddMinutes(20), BackupDeadlines.RemoteDeadline(options, null, now));
        var scheduler = _factory.Services.GetRequiredService<SchedulerService>();
        var created = await scheduler.CreateAsync(_serverId, new("Daily", "Daily", "UTC", true, null, null,
            now.AddHours(1).ToString("HH:mm"), null, null, [new("Backup")]), default);
        await WithStateDbAsync(async db =>
        {
            Directory.CreateDirectory(_paths!.ServerBackups(_serverId));
            await File.WriteAllTextAsync(Path.Combine(_paths.ServerBackups(_serverId), "ok.zip"), "test");
            db.Backups.Add(new()
            {
                Id = Guid.NewGuid(),
                ServerId = _serverId,
                Reason = "Manual",
                State = "Completed",
                FileName = "ok.zip",
                Size = 4,
                CreatedAt = now.AddHours(-22),
                VerifiedAt = now.AddHours(-22)
            });
            db.Backups.Add(new()
            {
                Id = Guid.NewGuid(),
                ServerId = _serverId,
                Reason = "Manual",
                State = "Completed",
                FileName = "missing.zip",
                Size = 4,
                CreatedAt = now,
                VerifiedAt = now
            });
            await db.SaveChangesAsync();
        });
        var scheduled = await _client!.GetFromJsonAsync<BackupDeadlineDto>(url);
        Assert.False(scheduled!.Overdue);
        Assert.Equal(created.NextRunAt, scheduled.DueAt);
        Assert.True(scheduled.LastCopyAt < now.AddHours(-21));
        using var saved = await SendJsonAsync(HttpMethod.Put, url, JsonSerializer.Serialize(new SaveBackupTargetRequest(30, 5, initial.Revision)));
        saved.EnsureSuccessStatusCode();
        var custom = await saved.Content.ReadFromJsonAsync<BackupDeadlineDto>();
        Assert.True(custom!.Overdue);
        await monitor.InspectAsync(default);
        var alert = await WithStateDbAsync(db => db.Incidents.SingleAsync(i => i.Code == "BACKUP_OVERDUE" && i.ResolvedAt == null));
        Assert.Contains(BackupDeadlines.Stamp(custom.Deadline), alert.Message);
        using var stale = await SendJsonAsync(HttpMethod.Put, url, JsonSerializer.Serialize(new SaveBackupTargetRequest(0, 0, initial.Revision)));
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
        using var off = await SendJsonAsync(HttpMethod.Put, url, JsonSerializer.Serialize(new SaveBackupTargetRequest(0, 0, custom.Revision)));
        off.EnsureSuccessStatusCode();
        await monitor.InspectAsync(default);
        Assert.False(await WithStateDbAsync(db => db.Incidents.AnyAsync(i => i.Code == "BACKUP_OVERDUE" && i.ResolvedAt == null)));
    }

    private sealed class ExampleAlerts : HttpMessageHandler, IHttpClientFactory
    {
        public List<string> Bodies { get; } = [];
        public HttpClient CreateClient(string name) => new(this, disposeHandler: false);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Bodies.Add(await request.Content!.ReadAsStringAsync(token));
            return new(Bodies.Count == 1 ? HttpStatusCode.TooManyRequests : HttpStatusCode.OK);
        }
    }

    [Fact]
    public async Task Activity_notice_failures_back_off_independently_and_history_cleanup_continues()
    {
        using var alerts = new ExampleAlerts();
        var options = Options.Create(new PanelOptions { AlertWebhookFile = Path.Combine(_root, "alert.test") });
        await File.WriteAllTextAsync(options.Value.AlertWebhookFile!, "https://example.invalid/test");
        var monitor = ActivatorUtilities.CreateInstance<OperationsMonitor>(_factory!.Services, alerts, options);
        await WithStateDbAsync(async db =>
        {
            db.Incidents.Add(new() { Code = "FIRST", Message = "Example", OpenedAt = DateTimeOffset.UtcNow.AddMinutes(-1) });
            db.Incidents.Add(new() { Code = "SECOND", Message = "Another" });
            db.AuditEvents.Add(new() { Action = "ancient", Timestamp = DateTimeOffset.UtcNow.AddYears(-1), Actor = "test", Target = "test", Outcome = "200" });
            await db.SaveChangesAsync();
        });
        await monitor.DeliverAlertsAsync(default);
        await monitor.InspectAsync(default);
        await WithStateDbAsync(async db =>
        {
            var first = await db.Incidents.SingleAsync(i => i.Code == "FIRST");
            Assert.Null(first.NotifiedAt);
            Assert.Contains("429", first.NoticeError);
            Assert.True(first.NextNoticeAt > DateTimeOffset.UtcNow);
            Assert.NotNull((await db.Incidents.SingleAsync(i => i.Code == "SECOND")).NotifiedAt);
            Assert.False(await db.AuditEvents.AnyAsync(a => a.Action == "ancient"));
        });
        await monitor.SetIncidentAsync("SECOND", null, "Done", false, default);
        await monitor.DeliverAlertsAsync(default);
        Assert.Equal(2, alerts.Bodies.Count(b => b.Contains("SECOND")));
        Assert.Contains("resolved", alerts.Bodies.Last(b => b.Contains("SECOND")));
        Assert.Single(alerts.Bodies, b => b.Contains("FIRST"));
        await WithStateDbAsync(async db => await db.Incidents.Where(i => i.Code == "FIRST").ExecuteUpdateAsync(s =>
            s.SetProperty(i => i.NextNoticeAt, DateTimeOffset.UtcNow.AddMinutes(-1))));
        await monitor.DeliverAlertsAsync(default);
        Assert.Equal(2, alerts.Bodies.Count(b => b.Contains("FIRST")));
        Assert.Null(await WithStateDbAsync(db => db.Incidents.Where(i => i.Code == "FIRST").Select(i => i.NoticeError).SingleAsync()));
    }
}
