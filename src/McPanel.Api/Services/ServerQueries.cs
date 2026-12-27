using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

internal static class ServerQueries
{
    public static async Task<ServerEntity> ReadServerAsync(
        this IDbContextFactory<StateDbContext> factory, Guid id, CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        return await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, token)
            ?? throw PanelProblems.NotFound("Server");
    }

    public static async Task<ServerKind> RequireServerKindAsync(this StateDbContext db, Guid id, CancellationToken token) =>
        await db.Servers.Where(x => x.Id == id).Select(x => (ServerKind?)x.Kind).SingleOrDefaultAsync(token)
            ?? throw PanelProblems.NotFound("Server");
}
