using System.IO.Compression;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed record ArchivePlanRequest(string Operation, Guid[] ServerIds, Guid? BackupId = null);
public sealed record ArchivePlanRow(Guid Id, string Name, long Bytes, bool RetainedBackup, string[] Cleanup,
    IReadOnlyCollection<string> ExcludedPaths, string? Blocker, bool Velocity);
public sealed record OmittedDependency(Guid Id, string Name, string Proxy, bool DefaultRoute, bool MissingProxy);
public sealed record ArchivePlanDto(long SourceBytes, long PeakBytes, long FreeBytes, long ReserveBytes, long InFlightBytes,
    bool Ready, IReadOnlyList<ArchivePlanRow> Instances, IReadOnlyList<OmittedDependency> Omitted);

internal static class ArchiveBudget
{
    public static long Backup(long source) => checked(source * 2 + 16 * 1024 * 1024);
    // A full retained copy, expanded staging and the final archive share a single reservation.
    public static long Export(long source) => checked(source * 3 + 64 * 1024 * 1024);
    public static long Source(PanelPaths paths, Guid id) =>
        checked(ArchiveIO.Measure(paths.Instance(id)).Bytes + ArchiveIO.Measure(paths.ServerModpack(id)).Bytes);
}

public sealed partial class BackupService
{
    public async Task<ArchivePlanDto> PlanAsync(ArchivePlanRequest request, CancellationToken token)
    {
        if (request.ServerIds is not { Length: > 0 } ||
            request.Operation is not ("Backup" or "Restore" or "ServerExport" or "InstancesExport") ||
            request.Operation != "InstancesExport" && request.ServerIds.Length != 1 ||
            (request.Operation == "Restore") != request.BackupId.HasValue)
            throw PanelProblems.Validation("Select the instances and archive operation to preview.");

        var ids = request.ServerIds.Distinct().ToArray();
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var servers = await db.Servers.AsNoTracking().Where(s => ids.Contains(s.Id)).OrderBy(s => s.Name).ToListAsync(token);
        if (servers.Count != ids.Length) throw PanelProblems.NotFound("Selected instance");
        var busy = (await db.Jobs.AsNoTracking().Where(JobLifecycle.Active)
            .Where(x => x.ServerId.HasValue && ids.Contains(x.ServerId.Value)).Select(x => x.ServerId).ToListAsync(token)).ToHashSet();
        var backups = (await db.Backups.AsNoTracking().Where(x => ids.Contains(x.ServerId))
            .OrderByDescending(x => x.CreatedAt).ToListAsync(token)).ToLookup(x => x.ServerId);
        List<ArchivePlanRow> rows = [];
        var exporting = request.Operation is "ServerExport" or "InstancesExport";
        long total = 0, extracted = 0;
        foreach (var server in servers)
        {
            token.ThrowIfCancellationRequested();
            var existing = backups[server.Id].ToList();
            var source = request.BackupId.HasValue
                ? existing.FirstOrDefault(x => x.Id == request.BackupId) ?? throw PanelProblems.NotFound("Restore source") : null;
            string[] excluded = source is not null ? ReadExcludedPaths(source)
                : exporting ? [] : BackupExclusions.ReadOrEmpty(server.BackupExclusionsJson);
            var retained = server.Kind != ServerKind.Gate;
            string? blocked = server.RecoveryRequired ? "Recovery required" : busy.Contains(server.Id) ? "Another operation is active" :
                !retained && request.Operation != "InstancesExport" ? "Gate requires an instance export" :
                server.State is not (ServerState.Running or ServerState.Stopped) ? "Instance is busy or unavailable" :
                source is not null && server.State != ServerState.Stopped ? "Stop this instance before restoring" :
                !Directory.Exists(paths.Instance(server.Id)) ? "Instance directory missing" : null;
            long bytes = 0;
            string[] cleanup = [];
            if (blocked is null)
            {
                try
                {
                    var measured = ArchiveIO.Measure(paths.Instance(server.Id), excluded.ToHashSet(StringComparer.Ordinal));
                    var modpack = ArchiveIO.Measure(paths.ServerModpack(server.Id));
                    bytes = checked(measured.Bytes + modpack.Bytes);
                    if (retained && (measured.Entries > options.Value.MaxBackupEntries || measured.Bytes > options.Value.MaxBackupBytes))
                        blocked = "Capture exceeds configured backup limits";
                    if (source is not null)
                    {
                        using var archive = ZipFile.OpenRead(Path.Combine(paths.ServerBackups(server.Id), source.FileName));
                        ValidateArchiveLimits(archive);
                        extracted = checked(archive.Entries.Sum(entry => entry.Length) + ArchiveIO.Measure(BackupModpackState(server.Id, source.Id)).Bytes);
                    }
                    if (retained)
                    {
                        var (_, candidates) = RetentionPlan(server.Id, existing, measured.Bytes, source?.Id);
                        cleanup = existing.Where(b => candidates.Contains(b.Id)).Select(b => b.FileName).ToArray();
                    }
                }
                catch (Exception error) when (error is IOException or InvalidDataException or UnauthorizedAccessException)
                { blocked = "Unable to read the source or archive. Check the files and retry."; }
            }
            total = checked(total + bytes);
            rows.Add(new(server.Id, server.Name, bytes, retained, cleanup, excluded, blocked, server.Kind == ServerKind.Velocity));
        }
        var omitted = new List<OmittedDependency>();
        if (exporting)
        {
            var edges = await db.GateBackends.AsNoTracking()
                .Where(g => ids.Contains(g.GateServerId) != ids.Contains(g.BackendServerId)).ToListAsync(token);
            var names = await db.Servers.AsNoTracking().ToDictionaryAsync(s => s.Id, s => s.Name, token);
            var defaults = await db.GateSettings.AsNoTracking().ToDictionaryAsync(s => s.ServerId, s => s.DefaultBackendServerId, token);
            foreach (var edge in edges)
            {
                var missingProxy = !ids.Contains(edge.GateServerId);
                var omittedId = missingProxy ? edge.GateServerId : edge.BackendServerId;
                omitted.Add(new(omittedId, names.GetValueOrDefault(omittedId, "Unavailable"), names.GetValueOrDefault(edge.GateServerId, "Gate"),
                    defaults.GetValueOrDefault(edge.GateServerId) == edge.BackendServerId, missingProxy));
            }
        }
        var peak = exporting ? ArchiveBudget.Export(total) : checked(ArchiveBudget.Backup(total) + extracted);
        var reserve = Math.Max(0, options.Value.ReservedDiskBytes);
        var (free, inFlight) = ArchiveIO.Space(paths.Data);
        return new(total, peak, free, reserve, inFlight, rows.All(x => x.Blocker is null) && free - inFlight - reserve >= peak, rows, omitted);
    }
}
