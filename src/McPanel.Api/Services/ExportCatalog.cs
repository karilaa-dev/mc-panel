using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed record ExportRecord(Guid Id, string Type, Guid[] ServerIds, string[] Names, DateTimeOffset CreatedAt,
    long? Size, DateTimeOffset? VerifiedAt, Guid? CheckJobId, string? CheckState);

/// <summary>Export lifetime is independent of the recent-activity window. Only a completed
/// export job can name a file and the file name is always computed from its job id.</summary>
public sealed class ExportCatalog(PanelPaths paths, IDbContextFactory<StateDbContext> factory, OperationQueue operations,
    ServerExportService single, InstanceExportService instances, AsyncKeyedLock locks, IOptions<PanelOptions> options)
{
    private FileInfo FileFor(JobEntity job) => new(job.Type == "ServerExport" ? single.FilePath(job.Id) : instances.FilePath(job.Id));

    private static Guid[] Scope(JobEntity job)
    {
        if (job.ServerId is { } id) return [id];
        try { return JsonSerializer.Deserialize<InstanceExportRequest>(job.InputJson ?? "{}")?.ServerIds ?? []; }
        catch (JsonException) { return []; }
    }

    public async Task<ExportRecord[]> ListAsync(CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        var names = await db.Servers.AsNoTracking().ToDictionaryAsync(s => s.Id, s => s.Name, token);
        var exports = await db.Jobs.AsNoTracking()
            .Where(x => (x.Type == "ServerExport" || x.Type == "InstancesExport") && x.State == JobState.Completed)
            .OrderByDescending(x => x.UpdatedAt).ToListAsync(token);
        var checks = (await db.Jobs.AsNoTracking().Where(x => x.Type == "ExportVerify")
            .OrderByDescending(x => x.CreatedAt).ToListAsync(token)).ToLookup(x => x.InputJson);
        return exports.Select(job =>
        {
            var ids = Scope(job);
            var file = FileFor(job);
            var check = checks[JsonSerializer.Serialize(job.Id)].FirstOrDefault();
            DateTimeOffset? verified = file.Exists && check?.State == JobState.Completed && file.LastWriteTimeUtc <= check.UpdatedAt
                ? check.UpdatedAt : null;
            return new ExportRecord(job.Id, job.Type, ids, ids.Select(id => names.GetValueOrDefault(id, $"Removed instance {id:N}")).ToArray(),
                job.UpdatedAt, file.Exists ? file.Length : null, verified, check?.Id, check?.State.ToString());
        }).ToArray();
    }

    private async Task<FileInfo> RequireFileAsync(Guid id, CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        var job = await db.Jobs.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id && x.State == JobState.Completed &&
            (x.Type == "ServerExport" || x.Type == "InstancesExport"), token) ?? throw PanelProblems.NotFound("Completed export");
        var file = FileFor(job);
        if (!file.Exists || file.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw PanelProblems.NotFound("Export file");
        return file;
    }

    private async Task EnsureIdleAsync(Guid id, CancellationToken token)
    {
        await using var db = await factory.CreateDbContextAsync(token);
        var key = JsonSerializer.Serialize(id);
        if (await db.Jobs.AsNoTracking().Where(JobLifecycle.Active).AnyAsync(j => j.Type == "ExportVerify" && j.InputJson == key, token))
            throw PanelProblems.Conflict("EXPORT_VERIFY_ACTIVE", "Wait for archive verification to finish.");
    }

    public async Task DeleteAsync(Guid id, CancellationToken token)
    {
        using var lease = await locks.AcquireAsync(id, token);
        await EnsureIdleAsync(id, token);
        (await RequireFileAsync(id, token)).Delete();
    }

    public async Task<JobDto> CheckAsync(Guid id, CancellationToken token)
    {
        using var lease = await locks.AcquireAsync(id, token);
        await EnsureIdleAsync(id, token);
        var archive = await RequireFileAsync(id, token);
        return await operations.EnqueueAsync("ExportVerify", null, async (_, jobId, ct) =>
        {
            var stage = Path.Combine(paths.Staging, $"verify-export-{jobId:N}");
            try
            {
                await operations.ProgressAsync(jobId, 10, "Checking the manifest and every file checksum", ct);
                var manifest = await RecoveryArchive.ExtractAsync(archive.FullName, stage, options.Value.MaxBackupBytes,
                    options.Value.MaxBackupEntries, options.Value.ReservedDiskBytes, ct);
                if (manifest.Kind is not ("server" or "instances")) throw new InvalidDataException("Unexpected export type.");
            }
            finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
        }, token, inputJson: JsonSerializer.Serialize(id));
    }
}
