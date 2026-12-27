using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed partial class SchedulerService
{
    // Keep the old text history readable. New entries carry bounded step metadata
    // in the existing result field, with no command arguments or action payloads.
    private sealed record Progress(string Result, string Trigger, DateTimeOffset? ScheduledFor, ScheduleStepDto[] Steps);
    private static ScheduleRunDto History(ScheduleRunEntity row)
    {
        Progress? progress = null;
        if (row.Result.StartsWith('{'))
        {
            try { progress = JsonSerializer.Deserialize<Progress>(row.Result, JsonOptions); }
            catch (JsonException) { /* A legacy result can contain arbitrary text. */ }
        }
        return new(row.Id, row.ServerId, row.ScheduleId, progress?.Result ?? row.Result, row.StartedAt, row.FinishedAt,
            progress?.Trigger, progress?.ScheduledFor, progress?.Steps ?? []);
    }

    internal static DateTimeOffset? Advance(ScheduleEntity entity, ScheduleTrigger timing, DateTimeOffset? anchor, DateTimeOffset now)
    {
        if (entity.Frequency.Equals("Once", StringComparison.OrdinalIgnoreCase)) return null;
        if (entity.Frequency.Equals("Interval", StringComparison.OrdinalIgnoreCase) && anchor is { } original)
        {
            if (original > now) return original;
            var minutes = timing.IntervalMinutes ?? 0;
            if (minutes is < 1 or > 525600) throw PanelProblems.Validation("Interval must be between 1 and 525600 minutes.");
            var period = TimeSpan.FromMinutes(minutes).Ticks;
            return original.AddTicks(checked(((now - original).Ticks / period + 1) * period));
        }
        var after = anchor.HasValue && anchor.Value > now ? anchor.Value : now;
        return RequiredNext(entity.Frequency, timing, entity.TimeZone, after);
    }

    internal async Task RunAsync(Guid id, string observedRevision, CancellationToken token)
    {
        ScheduleEntity entity;
        var record = new ScheduleRunEntity { ScheduleId = id, Result = "Running" };
        Progress progress;
        IReadOnlyList<ScheduleActionDto> actions;
        await using (var db = await stateFactory.CreateDbContextAsync(token))
        {
            // Begin the SQLite writer transaction before reading the due time and revision.
            await using var transaction = await db.Database.BeginTransactionAsync(token);
            var found = await db.Schedules.SingleOrDefaultAsync(x => x.Id == id, token);
            var now = DateTimeOffset.UtcNow;
            if (found is null || Phase(found) != SchedulePhase.Waiting || found.NextRunAt is not { } due ||
                due > now || Revision(found) != observedRevision) return;
            entity = found;
            actions = Actions(entity);
            var timing = Trigger(entity);
            var trigger = timing.ManualOccurrence.HasValue ? "Run early" : timing.CatchUp ? "Downtime catch-up" : "Scheduled";
            progress = new("Running", trigger, timing.ManualOccurrence ?? due, actions.Select(item => new ScheduleStepDto(item.Action, item.DelaySeconds, "Pending")).ToArray());
            var anchor = entity.Frequency == "Interval" ? due : timing.ManualOccurrence ?? due;
            entity.TriggerJson = JsonSerializer.Serialize(timing with { ManualOccurrence = null, CatchUp = false }, JsonOptions);
            try { entity.NextRunAt = Advance(entity, timing, anchor, now); }
            catch (PanelException e)
            {
                // A previously accepted, now invalid cron must not execute or block polling.
                entity.Enabled = false; entity.NextRunAt = null;
                entity.LastResult = "Failed: " + e.Message;
                await db.SaveChangesAsync(token);
                await transaction.CommitAsync(token);
                return;
            }
            entity.IsRunning = true;
            entity.LastRunAt = now;
            if (!entity.NextRunAt.HasValue) entity.Enabled = false;
            record.ServerId = entity.ServerId;
            record.StartedAt = now;
            record.Result = JsonSerializer.Serialize(progress, JsonOptions);
            db.ScheduleRuns.Add(record);
            await db.SaveChangesAsync(token);
            await transaction.CommitAsync(token);
        }

        var current = 0;
        var outcome = "Completed";
        async Task RecordAsync()
        {
            await using var connection = await stateFactory.CreateDbContextAsync(token);
            var json = JsonSerializer.Serialize(progress, JsonOptions);
            await connection.ScheduleRuns.Where(r => r.Id == record.Id && r.FinishedAt == null)
                .ExecuteUpdateAsync(update => update.SetProperty(r => r.Result, json), token);
        }
        try
        {
            for (; current < actions.Count; current++)
            {
                var action = actions[current];
                var step = progress.Steps[current];
                if (step.DelaySeconds is < 0 or > 3600) throw PanelProblems.Validation("Invalid scheduled delay.");
                if (step.DelaySeconds > 0)
                {
                    progress.Steps[current] = step with { State = "Waiting", StartedAt = DateTimeOffset.UtcNow };
                    await RecordAsync();
                    await Task.Delay(TimeSpan.FromSeconds(step.DelaySeconds), token);
                }
                var running = step with { State = "Running", StartedAt = DateTimeOffset.UtcNow };
                progress.Steps[current] = running;
                await RecordAsync();
                await ExecuteActionAsync(entity.ServerId, action, token);
                progress.Steps[current] = running with
                {
                    State = action.Action.Equals("Command", StringComparison.OrdinalIgnoreCase)
                    ? "Command sent" : "Completed",
                    FinishedAt = DateTimeOffset.UtcNow
                };
            }
        }
        catch (Exception error)
        {
            var step = progress.Steps[current];
            var message = error is OperationCanceledException ? "Execution interrupted. Check the server before running again." :
                step.Action.Equals("Command", StringComparison.OrdinalIgnoreCase) ? "The server did not accept the command. Check the server state." :
                error.Message[..Math.Min(850, error.Message.Length)];
            outcome = "Failed: " + message;
            progress.Steps[current] = step with { State = error is OperationCanceledException ? "Interrupted" : "Failed", Error = message, FinishedAt = DateTimeOffset.UtcNow };
            for (var i = current + 1; i < progress.Steps.Length; i++) progress.Steps[i] = progress.Steps[i] with { State = "Skipped" };
            logger.LogWarning("Schedule {ScheduleId} stopped at step {Step} ({Type})", id, current + 1, error.GetType().Name);
        }
        finally
        {
            await using var db = await stateFactory.CreateDbContextAsync(CancellationToken.None);
            await using var transaction = await db.Database.BeginTransactionAsync(CancellationToken.None);
            var schedule = await db.Schedules.FindAsync(id);
            var finished = DateTimeOffset.UtcNow;
            if (schedule is not null)
            {
                schedule.IsRunning = false;
                schedule.LastResult = outcome;
                if (schedule.Enabled && schedule.NextRunAt <= finished)
                    schedule.NextRunAt = Advance(schedule, Trigger(schedule), schedule.NextRunAt, finished);
            }
            var row = await db.ScheduleRuns.FindAsync(record.Id);
            if (row is not null)
            {
                row.FinishedAt = finished;
                row.Result = JsonSerializer.Serialize(progress with { Result = outcome }, JsonOptions);
            }
            await db.SaveChangesAsync(CancellationToken.None);
            await transaction.CommitAsync();
        }
    }

    internal async Task SkipMissedAsync(CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var now = DateTimeOffset.UtcNow;
        const string interruptedResult = "Interrupted by panel restart. Inspect operation history.";
        var schedules = await db.Schedules.Where(x => x.IsRunning || x.Enabled && (x.NextRunAt == null || x.NextRunAt <= now)).ToListAsync(cancellationToken);
        foreach (var entity in schedules)
        {
            entity.IsRunning = false;
            // RunAsync already reserved the next occurrence when it claimed the interrupted run.
            if (entity.NextRunAt > now || !entity.Enabled)
            {
                entity.LastResult = interruptedResult;
                continue;
            }
            var timing = Trigger(entity);
            var clean = timing with { ManualOccurrence = null, CatchUp = false };
            entity.TriggerJson = JsonSerializer.Serialize(clean, JsonOptions);
            try
            {
                var actions = Actions(entity);
                if (entity.NextRunAt <= now && actions.Count > 0 && actions.All(a => a.Action.Equals("Backup", StringComparison.OrdinalIgnoreCase)))
                {
                    entity.LastResult = "One overdue backup will run after downtime.";
                    entity.TriggerJson = JsonSerializer.Serialize(clean with { CatchUp = true }, JsonOptions);
                    entity.NextRunAt = now;
                    continue;
                }
                entity.LastResult = "Missed while the panel was offline. Skipped.";
                entity.NextRunAt = Advance(entity, clean, entity.NextRunAt, now);
                if (entity.NextRunAt is null) entity.Enabled = false;
            }
            catch (PanelException error)
            {
                entity.LastResult = "Failed: " + error.Message;
                entity.NextRunAt = null;
                entity.Enabled = false;
            }
        }
        var interrupted = await db.ScheduleRuns.Where(x => x.FinishedAt == null).ToListAsync(cancellationToken);
        foreach (var run in interrupted)
        {
            var old = History(run);
            run.FinishedAt = now;
            run.Result = JsonSerializer.Serialize(new Progress(interruptedResult, old.Trigger ?? "Unknown", old.ScheduledFor, old.Steps.Select(s => s.State switch
            {
                "Pending" => s with { State = "Skipped" },
                "Running" or "Waiting" => s with { State = "Interrupted", FinishedAt = now },
                _ => s
            }).ToArray()), JsonOptions);
        }
        await db.SaveChangesAsync(cancellationToken);
    }
}
