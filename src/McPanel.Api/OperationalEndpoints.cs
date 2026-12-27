using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api;

public static class OperationalEndpoints
{
    public static void MapOperationalEndpoints(this WebApplication app)
    {
        app.MapGet("/health/live", () => Results.Ok(new { status = "live" })).AllowAnonymous();
        app.MapGet("/health/ready", async (PanelPaths paths, PersistentRuntimeClient runtime, CancellationToken token) =>
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token); deadline.CancelAfter(TimeSpan.FromSeconds(3));
            try
            {
                await using var db = new SqliteConnection($"Data Source={paths.StateDatabase};Mode=ReadOnly;Default Timeout=1");
                await db.OpenAsync(deadline.Token);
                await using var command = db.CreateCommand(); command.CommandText = "SELECT Version FROM __McPanelSchema ORDER BY Version DESC LIMIT 1;";
                if (Convert.ToInt32(await command.ExecuteScalarAsync(deadline.Token)) != SchemaMigration.CurrentVersion) throw new InvalidDataException("Database migration is incomplete.");
                var capabilities = runtime.Enabled ? await runtime.CapabilitiesAsync(deadline.Token) : null;
                if (runtime.Enabled && (capabilities?.ConsoleSchema != SchemaMigration.ConsoleVersion || (!capabilities.Features.Contains("save-leases") || !capabilities.Features.Contains("gate-feature-memory"))))
                    throw new InvalidDataException("The active runtime needs a compatible update.");
                return Results.Ok(new { status = "ready", schema = SchemaMigration.CurrentVersion, panelVersion = RecoveryArchive.Version, runtimeVersion = capabilities?.Version });
            }
            catch (Exception exception) when (exception is not OperationCanceledException || !token.IsCancellationRequested)
            { return Results.Json(new { status = "unavailable", message = "Database or runtime readiness could not be confirmed." }, statusCode: 503); }
        }).AllowAnonymous();
        var api = app.MapGroup("/api/v1").RequireAuthorization();
        api.MapGet("/write-receipts/{id:guid}", (Guid id, HttpContext context, WriteReceipts receipts) =>
        {
            context.Response.Headers.CacheControl = "no-store";
            var owner = context.User.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value;
            return Results.Ok(new { status = owner is null ? null : receipts.Read(id, owner) });
        });
        api.MapPost("/archives/plan", (ArchivePlanRequest request, BackupService backups, CancellationToken token) =>
            backups.PlanAsync(request, token));
        api.MapPost("/servers/{id:guid}/export", async (Guid id, HttpRequest http, ServerExportService exports, CancellationToken token) =>
            Results.Accepted(value: await exports.QueueAsync(id, token, ApiEndpoints.OperationRequestId(http))));
        api.MapPost("/exports/instances", async (InstanceExportRequest request, HttpRequest http, InstanceExportService exports, CancellationToken token) =>
            Results.Accepted(value: await exports.QueueAsync(request, token, ApiEndpoints.OperationRequestId(http))));
        api.MapGet("/exports", (ExportCatalog catalog, CancellationToken token) => catalog.ListAsync(token));
        api.MapPost("/exports/{id:guid}/verify", async (Guid id, ExportCatalog catalog, CancellationToken token) =>
            Results.Accepted(value: await catalog.CheckAsync(id, token)));
        api.MapDelete("/exports/{id:guid}", async (Guid id, ExportCatalog catalog, CancellationToken token) =>
        {
            await catalog.DeleteAsync(id, token);
            return Results.NoContent();
        });
        api.MapGet("/exports/{id:guid}/download", async (Guid id, ServerExportService exports, InstanceExportService instances, OperationQueue jobs, CancellationToken token) =>
        {
            var job = await jobs.GetAsync(id, token) ?? throw PanelProblems.NotFound("Export");
            var file = job.Type == "InstancesExport" ? instances.FilePath(id) : exports.FilePath(id);
            if (job.Type is not ("ServerExport" or "InstancesExport") || job.State != JobState.Completed || !File.Exists(file)) throw PanelProblems.NotFound("Completed export");
            return Results.File(file, "application/zip", Path.GetFileName(file), enableRangeProcessing: true);
        });
        api.MapGet("/recovery", (RecoveryBundleService recovery, CancellationToken token) => recovery.StatusAsync(token));
        api.MapPost("/recovery/{id:guid}/replicate", async (Guid id, RecoveryBundleService recovery, CancellationToken token) =>
            Results.Accepted(value: await recovery.RetryReplicationAsync(id, token)));
        api.MapPost("/recovery", async (RecoveryBundleService recovery, CancellationToken token) => Results.Accepted(value: await recovery.QueueAsync(token)));
        api.MapGet("/recovery/{id:guid}/download", async (Guid id, RecoveryBundleService recovery, IDbContextFactory<StateDbContext> factory, CancellationToken token) =>
        {
            await using var db = await factory.CreateDbContextAsync(token);
            var point = await db.RecoveryPoints.FindAsync([id], token) ?? throw PanelProblems.NotFound("Recovery point");
            var file = Path.Combine(recovery.DirectoryPath, point.FileName);
            if (!File.Exists(file)) throw PanelProblems.NotFound("Recovery bundle");
            return Results.File(file, "application/zip", point.FileName, enableRangeProcessing: true);
        });
        api.MapGet("/servers/{id:guid}/backup-target", async (Guid id, IDbContextFactory<StateDbContext> factory, PanelPaths paths, CancellationToken token) =>
        {
            await using var db = await factory.CreateDbContextAsync(token);
            return await BackupDeadlines.TargetAsync(id, db, paths, null, token);
        });
        api.MapPut("/servers/{id:guid}/backup-target", async (Guid id, SaveBackupTargetRequest request, IDbContextFactory<StateDbContext> factory, PanelPaths paths, CancellationToken token) =>
        {
            await using var db = await factory.CreateDbContextAsync(token);
            return await BackupDeadlines.TargetAsync(id, db, paths, request, token);
        });
        api.MapGet("/activity/{view}", ActivityHistory.ReadAsync);
        api.MapGet("/incidents", async (IDbContextFactory<StateDbContext> factory, CancellationToken token) =>
        {
            await using var db = await factory.CreateDbContextAsync(token);
            var incidents = db.Incidents.AsNoTracking();
            var active = await incidents.Where(x => x.ResolvedAt == null).OrderByDescending(x => x.OpenedAt).ToListAsync(token);
            var history = await incidents.Where(x => x.ResolvedAt != null).OrderByDescending(x => x.OpenedAt).Take(200).ToListAsync(token);
            return active.Concat(history).DistinctBy(x => x.Id).ToList();
        });
        api.MapGet("/audit", async (IDbContextFactory<StateDbContext> factory, CancellationToken token) =>
        {
            await using var db = await factory.CreateDbContextAsync(token);
            var page = await db.AuditEvents.AsNoTracking().OrderByDescending(x => x.Timestamp).Take(200).ToListAsync(token);
            foreach (var item in page) item.Target = OperationsMonitor.AuditTarget(item.Action, item.Target);
            return page;
        });
        api.MapPost("/servers/{id:guid}/recover", async (Guid id, IDbContextFactory<StateDbContext> factory, AsyncKeyedLock keyedLock,
            BackupService backups, SoftwareActivationService software, ProcessSupervisor supervisor, PanelPaths paths, ILoggerFactory loggers, InstancePermissionService permissions, CancellationToken token) =>
        {
            using var serverLock = await keyedLock.AcquireAsync(id, token);
            if (supervisor.IsRunning(id)) throw PanelProblems.Conflict("SERVER_NOT_STOPPED", "Stop the workload before attempting recovery.");
            await using var db = await factory.CreateDbContextAsync(token);
            await ServerImportService.RecoverInterruptedActivationsAsync(paths, db, loggers.CreateLogger<ServerImportService>(), token, id);
            await backups.RecoverInterruptedRestoresAsync(db, token, id);
            await software.RecoverInterruptedAsync(db, token, id);
            await ExtensionReplacement.RecoverInterruptedAsync(paths, db, permissions, loggers.CreateLogger<ModrinthModInstallerService>(), token, id);
            await ExtractionTransaction.RecoverAsync(paths, db, loggers.CreateLogger<ExtractionTransaction>(), token, id);
            var server = await db.Servers.SingleOrDefaultAsync(x => x.Id == id, token) ?? throw PanelProblems.NotFound("Server");
            if (server.RecoveryRequired) throw PanelProblems.Conflict("RECOVERY_REQUIRED", server.RecoveryReason ?? "Recovery still requires repair. Artifacts were preserved.");
            return Results.Ok(new { recovered = true });
        });
    }
}
