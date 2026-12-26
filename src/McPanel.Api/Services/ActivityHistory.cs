using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed record ActivityFilter(Guid? ServerId, int? Page, int? Hours, string? State, string? Kind, string? Q);
public sealed record ActivityPage<T>(IReadOnlyList<T> Items, int Total, int Page, int PageSize,
    int OpenCount, IReadOnlyList<string> Kinds, int RetentionDays);

internal static class ActivityHistory
{
    private const int PageSize = 20;

    internal static async Task<IResult> ReadAsync(string view, [AsParameters] ActivityFilter filter,
        IDbContextFactory<StateDbContext> factory, IOptions<PanelOptions> options, OperationQueue queue, CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        var text = filter.Q?.Trim().ToLowerInvariant();
        if (text?.Length > 160 || filter.Kind?.Length > 128 || filter.State?.Length > 40)
            throw PanelProblems.Validation("Shorten the activity search.");
        var page = Math.Clamp(filter.Page ?? 1, 1, 1000000);
        var hours = filter.Hours ?? 0;
        if (hours is not (0 or 1 or 24 or 168 or 720 or 2160)) throw PanelProblems.Validation("Choose a supported time range.");
        var since = DateTimeOffset.UtcNow.AddHours(-hours);
        var open = await db.Incidents.CountAsync(i => i.ResolvedAt == null, token);
        var retention = Math.Max(1, options.Value.AuditRetentionDays);

        async Task<(List<T> Rows, int Total)> SliceAsync<T>(IQueryable<T> query) where T : class
        {
            var total = await query.CountAsync(token);
            page = Math.Min(page, Math.Max(1, (int)Math.Ceiling((double)total / PageSize)));
            return (await query.Skip((page - 1) * PageSize).Take(PageSize).ToListAsync(token), total);
        }
        IResult Result<T>(IReadOnlyList<T> list, int total, List<string> kinds) =>
            Results.Ok(new ActivityPage<T>(list, total, page, PageSize, open, kinds, retention));

        if (view == "incidents")
        {
            var query = db.Incidents.AsNoTracking();
            if (filter.ServerId is { } id) query = query.Where(i => i.ServerId == id);
            if (hours > 0) query = query.Where(i => i.OpenedAt >= since);
            var kinds = await query.Select(i => i.Code.StartsWith("SCHEDULE_") ? "SCHEDULE" : i.Code)
                .Distinct().Order().ToListAsync(token);
            if (!string.IsNullOrEmpty(filter.Kind))
                query = filter.Kind == "SCHEDULE" ? query.Where(i => i.Code.StartsWith("SCHEDULE_")) : query.Where(i => i.Code == filter.Kind);
            query = filter.State switch
            {
                "all" => query,
                "resolved" => query.Where(i => i.ResolvedAt != null),
                "open" or null or "" => query.Where(i => i.ResolvedAt == null),
                _ => throw PanelProblems.Validation("Choose an incident state.")
            };
            if (!string.IsNullOrEmpty(text))
                query = query.Where(i => i.Message.ToLower().Contains(text) || i.Code.ToLower().Contains(text));
            var (rows, total) = await SliceAsync(query.OrderBy(i => i.ResolvedAt != null)
                .ThenByDescending(i => i.ResolvedAt ?? i.OpenedAt).ThenBy(i => i.Id));
            return Result(rows, total, kinds);
        }
        if (view == "jobs")
        {
            var query = db.Jobs.AsNoTracking();
            if (filter.ServerId is { } id) query = query.Where(j => j.ServerId == id);
            if (hours > 0) query = query.Where(j => j.CreatedAt >= since);
            var kinds = await query.Select(j => j.Type).Distinct().Order().ToListAsync(token);
            if (!string.IsNullOrEmpty(filter.Kind)) query = query.Where(j => j.Type == filter.Kind);
            if (!string.IsNullOrEmpty(filter.State) && filter.State != "all")
            {
                if (!Enum.TryParse<JobState>(filter.State, true, out var state) || !Enum.IsDefined(state))
                    throw PanelProblems.Validation("Choose an operation state.");
                query = query.Where(j => j.State == state);
            }
            if (!string.IsNullOrEmpty(text))
                query = query.Where(j => j.Type.ToLower().Contains(text) || (j.Message ?? "").ToLower().Contains(text) ||
                    (j.Error ?? "").ToLower().Contains(text) || j.Id.ToString().ToLower().Contains(text));
            var (rows, total) = await SliceAsync(query.OrderByDescending(j => j.CreatedAt).ThenBy(j => j.Id));
            return Result(await queue.DescribeAsync(db, rows, token), total, kinds);
        }
        if (view == "audit")
        {
            var query = db.AuditEvents.AsNoTracking();
            if (filter.ServerId is { } id)
            {
                var identifier = id.ToString();
                query = query.Where(e => e.Action == "console-command" ? e.Target.ToLower().StartsWith(identifier) :
                    e.Target.ToLower().Contains(identifier));
            }
            if (hours > 0) query = query.Where(e => e.Timestamp >= since);
            var kinds = await query.Select(e => e.Action).Distinct().Order().ToListAsync(token);
            if (!string.IsNullOrEmpty(filter.Kind)) query = query.Where(e => e.Action == filter.Kind);
            query = filter.State switch
            {
                "succeeded" => query.Where(e => e.Outcome.StartsWith("2") || e.Outcome == "succeeded"),
                "failed" => query.Where(e => e.Outcome.StartsWith("4") || e.Outcome.StartsWith("5") ||
                    e.Outcome == "failed" || e.Outcome == "denied" || e.Outcome == "error"),
                "all" or null or "" => query,
                _ => throw PanelProblems.Validation("Choose an audit outcome.")
            };
            if (!string.IsNullOrEmpty(text))
                query = query.Where(e => e.Actor.ToLower().Contains(text) || e.Action.ToLower().Contains(text) ||
                    e.Outcome.ToLower().Contains(text) || (e.CorrelationId ?? "").ToLower().Contains(text) ||
                    (e.Action != "console-command" && e.Target.ToLower().Contains(text)));
            var (rows, total) = await SliceAsync(query.OrderByDescending(e => e.Timestamp).ThenByDescending(e => e.Id));
            foreach (var item in rows) item.Target = OperationsMonitor.AuditTarget(item.Action, item.Target);
            return Result(rows, total, kinds);
        }
        throw PanelProblems.NotFound("Activity view");
    }
}
