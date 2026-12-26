using System.Globalization;
using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed record ScheduleTrigger(DateTimeOffset? RunAt, int? IntervalMinutes, string? TimeOfDay,
    IReadOnlyList<int>? DaysOfWeek, string? Cron, DateTimeOffset? ManualOccurrence = null, bool CatchUp = false);

public sealed partial class SchedulerService(
    IDbContextFactory<StateDbContext> stateFactory,
    ProcessSupervisor supervisor,
    BackupService backups,
    PlayerInventoryService playerInventories,
    ServerInstallerService installer,
    OperationQueue operations,
    ILogger<SchedulerService> logger) : BackgroundService
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<Guid, Task> _runs = new();
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public async Task<IReadOnlyList<ScheduleDto>> ListAsync(Guid serverId, CancellationToken cancellationToken)
    {
        await EnsureServerAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var entities = await db.Schedules.Where(x => x.ServerId == serverId).OrderBy(x => x.Name).ToListAsync(cancellationToken);
        return entities.Select(Map).ToList();
    }

    public async Task<ScheduleDto> CreateAsync(Guid serverId, SaveScheduleRequest request, CancellationToken cancellationToken)
    {
        await EnsureServerAsync(serverId, cancellationToken);
        var normalized = Normalize(request);
        await ValidateStepsAsync(serverId, normalized.Actions, 0, cancellationToken);
        var now = DateTimeOffset.UtcNow;
        DateTimeOffset? next = request.Enabled ? RequiredNext(request.Frequency, normalized.Trigger, request.TimeZone, now) : null;
        var entity = new ScheduleEntity
        {
            Id = Guid.NewGuid(), ServerId = serverId, Name = request.Name.Trim(), Frequency = NormalizeFrequency(request.Frequency),
            TimeZone = string.IsNullOrWhiteSpace(request.TimeZone) ? "UTC" : request.TimeZone, Enabled = request.Enabled,
            TriggerJson = JsonSerializer.Serialize(normalized.Trigger, JsonOptions), ActionsJson = JsonSerializer.Serialize(normalized.Actions, JsonOptions), NextRunAt = next
        };
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        db.Schedules.Add(entity); await db.SaveChangesAsync(cancellationToken); return Map(entity);
    }

    public async Task<ScheduleDto> UpdateAsync(Guid serverId, Guid id, SaveScheduleRequest request, CancellationToken cancellationToken)
    {
        var normalized = Normalize(request);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var entity = await EditableAsync(db, serverId, id, request.Revision, cancellationToken);
        await ValidateStepsAsync(serverId, normalized.Actions, InventoryStepCount(Actions(entity)), cancellationToken);
        entity.Name = request.Name.Trim(); entity.Frequency = NormalizeFrequency(request.Frequency);
        entity.TimeZone = string.IsNullOrWhiteSpace(request.TimeZone) ? "UTC" : request.TimeZone; entity.Enabled = request.Enabled;
        entity.TriggerJson = JsonSerializer.Serialize(normalized.Trigger, JsonOptions); entity.ActionsJson = JsonSerializer.Serialize(normalized.Actions, JsonOptions);
        entity.NextRunAt = request.Enabled ? RequiredNext(entity.Frequency, normalized.Trigger, entity.TimeZone, DateTimeOffset.UtcNow) : null;
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
        return Map(entity);
    }

    private static async Task<ScheduleEntity> EditableAsync(StateDbContext db, Guid serverId, Guid id, string? revision, CancellationToken token)
    {
        var entity = await db.Schedules.SingleOrDefaultAsync(x => x.ServerId == serverId && x.Id == id, token) ?? throw PanelProblems.NotFound("Schedule");
        if (entity.IsRunning || Trigger(entity).ManualOccurrence.HasValue)
            throw PanelProblems.Conflict("SCHEDULE_RUNNING", "Wait for the pending run to finish before editing.");
        if (revision is not null && revision != Revision(entity))
            throw PanelProblems.Conflict("SCHEDULE_CHANGED", "This schedule changed. Review its latest settings before saving.");
        return entity;
    }

    public async Task ToggleAsync(Guid serverId, Guid id, bool enabled, CancellationToken cancellationToken, string? revision = null)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var entity = await EditableAsync(db, serverId, id, revision, cancellationToken);
        if (enabled) await ValidateStepsAsync(serverId, Actions(entity), 0, cancellationToken);
        entity.Enabled = enabled;
        entity.NextRunAt = enabled ? RequiredNext(entity.Frequency, Trigger(entity), entity.TimeZone, DateTimeOffset.UtcNow) : null;
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    }

    public async Task DeleteAsync(Guid serverId, Guid id, CancellationToken cancellationToken, string? revision = null)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var entity = await EditableAsync(db, serverId, id, revision, cancellationToken);
        db.Schedules.Remove(entity);
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await SkipMissedAsync(stoppingToken);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await using var db = await stateFactory.CreateDbContextAsync(stoppingToken);
                var now = DateTimeOffset.UtcNow;
                var due = await db.Schedules.AsNoTracking().Where(Waiting)
                    .Where(x => x.NextRunAt != null && x.NextRunAt <= now)
                    .OrderBy(x => x.NextRunAt)
                    .Take(20)
                    .ToListAsync(stoppingToken);
                foreach (var schedule in due) StartTracked(schedule.Id, Revision(schedule), stoppingToken);
            }
            catch (Exception exception) when (exception is not OperationCanceledException) { logger.LogError(exception, "Schedule polling failed"); }
            await Task.Delay(TimeSpan.FromSeconds(15), stoppingToken);
        }
    }

    // A one-shot schedule disables future runs as soon as it is claimed.
    // Its current run still takes precedence until the worker records an outcome.
    private enum SchedulePhase { Disabled, Waiting, Running }
    private static SchedulePhase Phase(ScheduleEntity schedule) =>
        schedule.IsRunning ? SchedulePhase.Running : schedule.Enabled ? SchedulePhase.Waiting : SchedulePhase.Disabled;

    private static readonly System.Linq.Expressions.Expression<Func<ScheduleEntity, bool>> Waiting =
        schedule => schedule.Enabled && !schedule.IsRunning;

    private void StartTracked(Guid id, string revision, CancellationToken token)
    {
        // Reserve the tracking slot before the task can finish or another poll can claim it.
        var completion = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!_runs.TryAdd(id, completion.Task)) return;
        _ = Task.Run(async () =>
        {
            try { await RunAsync(id, revision, token); }
            catch (Exception exception) when (exception is not OperationCanceledException) { logger.LogError(exception, "Schedule execution could not be recorded"); }
            finally { _runs.TryRemove(id, out _); completion.TrySetResult(); }
        }, CancellationToken.None);
    }

    public async Task RunNowAsync(Guid serverId, Guid id, CancellationToken token, RunScheduleRequest? request = null)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        await using var transaction = await db.Database.BeginTransactionAsync(token);
        var schedule = await EditableAsync(db, serverId, id, request?.Revision, token);
        if (!schedule.Enabled || schedule.NextRunAt is not { } due)
            throw PanelProblems.Conflict("SCHEDULE_DISABLED", "Enable or reschedule this sequence first.");
        var now = DateTimeOffset.UtcNow;
        if (due <= now || (request?.ExpectedNextRunAt.HasValue == true && request.ExpectedNextRunAt != due))
            throw PanelProblems.Conflict("SCHEDULE_CHANGED", "The selected occurrence is pending or already consumed. Refresh the schedule.");
        schedule.TriggerJson = JsonSerializer.Serialize(Trigger(schedule) with { ManualOccurrence = due }, JsonOptions);
        schedule.NextRunAt = now;
        await db.SaveChangesAsync(token);
        await transaction.CommitAsync(token);
    }

    public async Task<IReadOnlyList<ScheduleRunDto>> HistoryAsync(Guid serverId, Guid id, CancellationToken token)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var history = await db.ScheduleRuns.AsNoTracking().Where(x => x.ScheduleId == id && x.ServerId == serverId)
            .OrderByDescending(x => x.StartedAt).Take(100).ToArrayAsync(token);
        return history.Select(History).ToArray();
    }

    public override async Task StopAsync(CancellationToken token)
    {
        await base.StopAsync(token);
        await Task.WhenAll(_runs.Values).WaitAsync(token);
    }

    private async Task ExecuteActionAsync(Guid serverId, ScheduleActionDto action, CancellationToken cancellationToken)
    {
        switch (action.Action.ToLowerInvariant())
        {
            case "start": await supervisor.StartAsync(serverId, false, cancellationToken); break;
            case "stop": await supervisor.StopAsync(serverId, cancellationToken); break;
            case "restart": await supervisor.RestartAsync(serverId, cancellationToken); break;
            case "command": await supervisor.CommandAsync(serverId, action.Command ?? throw PanelProblems.Validation("Command action needs a command."), cancellationToken); break;
            case "backup": await backups.RunScheduledAsync(serverId, cancellationToken); break;
            case "inventorybackup":
                await EnsureNotVelocityAsync(serverId, cancellationToken);
                await playerInventories.CreateScheduledBackupsAsync(serverId, cancellationToken);
                break;
            case "update":
                var job = await installer.QueueUpdateAsync(serverId, cancellationToken);
                await WaitJobAsync(job.Id, cancellationToken); break;
            default: throw PanelProblems.Validation($"Unknown schedule action '{action.Action}'.");
        }
    }

    private async Task WaitJobAsync(Guid id, CancellationToken cancellationToken)
    {
        while (true)
        {
            var job = await operations.GetAsync(id, cancellationToken) ?? throw PanelProblems.NotFound("Job");
            if (job.State == JobState.Completed) return;
            if (OperationQueue.IsTerminal(job.State)) throw new PanelException(500, "OPERATION_FAILED", "Scheduled action failed.", job.Error);
            await Task.Delay(500, cancellationToken);
        }
    }

    private static (ScheduleTrigger Trigger, IReadOnlyList<ScheduleActionDto> Actions) Normalize(SaveScheduleRequest request)
    {
        if (request is null || string.IsNullOrWhiteSpace(request.Name) || string.IsNullOrWhiteSpace(request.Frequency) || string.IsNullOrWhiteSpace(request.TimeZone))
            throw PanelProblems.Validation("Schedule name, frequency, and time zone are required.");
        if (request.Name.Trim().Length > 96)
            throw PanelProblems.Validation("Schedule names may contain at most 96 characters.");
        if (request.Name.Any(char.IsControl))
            throw PanelProblems.Validation("Schedule names cannot contain control characters.");
        if (request.TimeZone.Length > 128 || request.TimeZone.Any(char.IsControl))
            throw PanelProblems.Validation("Schedule time zones may contain at most 128 characters and cannot contain control characters.");
        if (request.Cron is { Length: > 256 } || request.Cron?.Any(char.IsControl) == true)
            throw PanelProblems.Validation("Cron expressions may contain at most 256 characters and cannot contain control characters.");
        if (request.DaysOfWeek is { } days &&
            (days.Count > 7 || days.Any(x => x is < 0 or > 6) || days.Distinct().Count() != days.Count))
            throw PanelProblems.Validation("Schedule days must contain at most seven unique values from 0 through 6.");
        if (request.Actions?.Any(x => x is null || string.IsNullOrWhiteSpace(x.Action)) == true)
            throw PanelProblems.Validation("Choose an action for every step.");
        if (request.Actions is { Count: > 20 })
            throw PanelProblems.Validation("A schedule needs between one and twenty actions.");
        var actions = request.Actions?.Where(x => !string.IsNullOrWhiteSpace(x!.Action)).ToList() ?? [];
        if (actions.Count == 0 && !string.IsNullOrWhiteSpace(request.Action)) actions.Add(new ScheduleActionDto(request.Action, request.Command));
        if (actions.Count is < 1 or > 20) throw PanelProblems.Validation("A schedule needs between one and twenty actions.");
        foreach (var action in actions)
        {
            if (action.DelaySeconds is < 0 or > 3600) throw PanelProblems.Validation("A step delay must be between 0 and 3600 seconds.");
            if (!new[] { "start", "stop", "restart", "backup", "inventorybackup", "update", "command" }.Contains(action.Action, StringComparer.OrdinalIgnoreCase))
                throw PanelProblems.Validation($"Unknown schedule action '{action.Action}'.");
            if (action.Action.Equals("command", StringComparison.OrdinalIgnoreCase) && (string.IsNullOrWhiteSpace(action.Command) || action.Command.Length > 4096 || action.Command.Any(c => c is '\r' or '\n' or '\0')))
                throw PanelProblems.Validation("Scheduled commands must be one line of at most 4096 characters.");
        }
        if (request.Frequency.Equals("weekly", StringComparison.OrdinalIgnoreCase) && request.DaysOfWeek is not { Count: > 0 })
            throw PanelProblems.Validation("A weekly schedule must select at least one valid day.");
        var (trigger, preview) = ScheduleCalculator.ResolveTiming(new(request.Frequency, request.TimeZone, request.RunAt,
            request.IntervalMinutes, request.TimeOfDay, request.DaysOfWeek, request.Cron, request.UtcOffsetMinutes), DateTimeOffset.UtcNow);
        if (preview.Occurrences.Length == 0)
            throw PanelProblems.Validation("This hour occurs twice. Choose which UTC offset to use.");
        return (trigger, actions);
    }

    private static string NormalizeFrequency(string value) => CultureInfo.InvariantCulture.TextInfo.ToTitleCase(value.Trim().ToLowerInvariant());
    internal static ScheduleTrigger Trigger(ScheduleEntity entity) => JsonSerializer.Deserialize<ScheduleTrigger>(entity.TriggerJson, JsonOptions) ?? new(null, null, null, null, null);
    internal static IReadOnlyList<ScheduleActionDto> Actions(ScheduleEntity entity) => JsonSerializer.Deserialize<List<ScheduleActionDto>>(entity.ActionsJson, JsonOptions) ?? [];
    private static ScheduleDto Map(ScheduleEntity entity)
    {
        var trigger = Trigger(entity); var actions = Actions(entity); var first = actions.FirstOrDefault();
        DateTimeOffset? local = trigger.RunAt;
        if (local.HasValue)
        {
            try { local = TimeZoneInfo.ConvertTime(local.Value, ScheduleCalculator.Zone(entity.TimeZone)); }
            catch (PanelException) { /* Keep invalid legacy schedules visible for repair. */ }
        }
        return new(entity.Id, entity.Name, entity.Frequency, entity.TimeZone, entity.Enabled, local, trigger.IntervalMinutes,
            trigger.TimeOfDay, trigger.DaysOfWeek, trigger.Cron, actions, entity.NextRunAt, entity.LastRunAt, entity.LastResult, first?.Action, first?.Command,
            Revision(entity), entity.IsRunning, entity.Enabled && entity.NextRunAt <= DateTimeOffset.UtcNow && !entity.IsRunning,
            entity.Frequency == "Once" && !entity.IsRunning && !entity.Enabled && (trigger.RunAt <= DateTimeOffset.UtcNow || entity.LastRunAt.HasValue),
            local is null ? null : (int)local.Value.Offset.TotalMinutes);
    }

    private static DateTimeOffset RequiredNext(string frequency, ScheduleTrigger trigger, string timeZone, DateTimeOffset now) =>
        ScheduleCalculator.Next(frequency, trigger, timeZone, now) ?? throw PanelProblems.Validation("No future run is possible. Edit the date or trigger.");

    internal static string Revision(ScheduleEntity entity) => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
        JsonSerializer.SerializeToUtf8Bytes(new { entity.Id, entity.Name, entity.Enabled, entity.TriggerJson, entity.ActionsJson, entity.TimeZone, entity.Frequency, Next = entity.NextRunAt?.UtcTicks })));

    private async Task ValidateStepsAsync(Guid serverId, IReadOnlyList<ScheduleActionDto> actions, int previousInventorySteps, CancellationToken token)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var kind = await db.Servers.Where(x => x.Id == serverId).Select(x => (ServerKind?)x.Kind).SingleOrDefaultAsync(token) ?? throw PanelProblems.NotFound("Server");
        if (kind == ServerKind.Velocity && InventoryStepCount(actions) > previousInventorySteps)
            throw PanelProblems.Conflict("ACTION_UNAVAILABLE", "Velocity proxies keep no player inventories. Remove the inventory step from this schedule.");
        if (kind == ServerKind.Gate) throw PanelProblems.Conflict("ACTION_UNAVAILABLE", "Gate does not support server schedules.");
        bool? running = null;
        foreach (var (step, index) in actions.Select((action, i) => (action, i)))
        {
            var verb = step.Action.ToLowerInvariant();
            if (verb == "update" && kind == ServerKind.CustomJar)
                throw PanelProblems.Conflict("ACTION_UNAVAILABLE", "A custom JAR must be replaced in Software.");
            if (running == true && verb is "update" or "start")
                throw PanelProblems.Validation($"Step {index + 1} needs a stopped server. Add Stop first.");
            if (running == false && verb is "command" or "restart" or "stop")
                throw PanelProblems.Validation($"Step {index + 1} needs a running server. Add Start first.");
            running = verb switch { "start" or "restart" or "command" => true, "stop" or "update" => false, _ => running };
        }
    }

    private static int InventoryStepCount(IReadOnlyList<ScheduleActionDto> actions) =>
        actions.Count(step => step.Action.Equals("InventoryBackup", StringComparison.OrdinalIgnoreCase));

    private async Task EnsureNotVelocityAsync(Guid id, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (await db.Servers.AnyAsync(x => x.Id == id && x.Kind == ServerKind.Velocity, cancellationToken))
            throw PanelProblems.Conflict("ACTION_UNAVAILABLE", "Velocity proxies keep no player inventories. Remove the inventory step from this schedule.");
    }

    private async Task EnsureServerAsync(Guid id, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (!await db.Servers.AnyAsync(x => x.Id == id, cancellationToken)) throw PanelProblems.NotFound("Server");
    }
}
