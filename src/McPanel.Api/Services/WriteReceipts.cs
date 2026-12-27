using System.Security.Claims;
using McPanel.Api.Infrastructure;

namespace McPanel.Api.Services;

// Short-lived acknowledgement only. Never store a body, URL, returned data or credentials.
// Long operations have their own persistent job IDs. Absence is never proof of failure.
internal sealed class WriteReceipts(TimeProvider clock)
{
    internal const string Header = "X-McPanel-Write-Id";
    private readonly Dictionary<Guid, Receipt> receipts = new();
    private readonly Queue<Guid> order = new();
    private readonly Lock sync = new();
    private sealed record Receipt(string Owner, DateTimeOffset Expires, int? Status);

    private void Trim()
    {
        var now = clock.GetUtcNow();
        while (order.TryPeek(out var key) && receipts[key].Expires <= now) receipts.Remove(order.Dequeue());
    }

    internal void Begin(Guid id, string owner)
    {
        lock (sync)
        {
            Trim();
            if (receipts.ContainsKey(id))
                throw PanelProblems.Conflict("WRITE_ALREADY_SENT", "This request was already sent. Check its receipt.");
            if (order.Count >= 4096) receipts.Remove(order.Dequeue());
            receipts.Add(id, new(owner, clock.GetUtcNow().AddMinutes(30), null));
            order.Enqueue(id);
        }
    }

    internal void Complete(Guid id, string owner, int status)
    {
        lock (sync)
        {
            if (receipts.TryGetValue(id, out var item) && item.Owner == owner && status is >= 200 and < 300)
                receipts[id] = item with { Status = status };
        }
    }

    internal int? Read(Guid id, string owner)
    {
        lock (sync)
        {
            Trim();
            return receipts.TryGetValue(id, out var item) && item.Owner == owner ? item.Status : null;
        }
    }

    public static async Task TrackAsync(HttpContext context, RequestDelegate next)
    {
        var request = context.Request;
        if (request.Method is not ("POST" or "PUT" or "PATCH" or "DELETE") ||
            !request.Path.StartsWithSegments("/api/v1") ||
            !Guid.TryParseExact(request.Headers[Header], "D", out var id) ||
            context.User.FindFirstValue(ClaimTypes.NameIdentifier) is not { } owner)
        {
            await next(context);
            return;
        }
        var registry = context.RequestServices.GetRequiredService<WriteReceipts>();
        registry.Begin(id, owner);
        await next(context);
        registry.Complete(id, owner, context.Response.StatusCode);
    }
}
