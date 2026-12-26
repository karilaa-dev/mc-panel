using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Infrastructure;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed record RepairModpackFileRequest(string Path, string Revision, bool ConfirmBackup);
public sealed record ModpackRepairPreviewDto(string Path, string Revision, string Pack, string Version, string Source,
    long OriginalBytes, long? CurrentBytes, long BackupSourceBytes, long PeakBytes, long AvailableBytes, bool Ready);

public sealed class ModpackRepairService(PanelPaths paths, IOptions<PanelOptions> options, SafePathResolver resolver,
    ModpackService packs, BackupService backups, IServerProcessStatus status, AsyncKeyedLock keyedLock,
    InstancePermissionService permissions, OperationQueue operations)
{
    public async Task<ModpackRepairPreviewDto> PreviewAsync(Guid id, string path, CancellationToken token)
    {
        using var lease = await keyedLock.AcquireAsync(id, token);
        var file = await CheckAsync(id, path, null, token);
        var source = ArchiveBudget.Source(paths, id);
        var peak = Budget(source, file.Size);
        var (free, held) = ArchiveIO.Space(paths.Data);
        var available = Math.Max(0, free - held - options.Value.ReservedDiskBytes);
        return new(file.Relative, file.Revision, file.Name, file.Version,
            file.Entry is null ? "Verified pack download" : "Original pack archive",
            file.Size, file.CurrentSize, source, peak, available, available >= peak);
    }

    public Task<JobDto> QueueAsync(Guid id, RepairModpackFileRequest request, CancellationToken token)
    {
        if (!request.ConfirmBackup || string.IsNullOrWhiteSpace(request.Path) || string.IsNullOrWhiteSpace(request.Revision))
            throw PanelProblems.Validation("Review the selected file and confirm the safety backup.");
        return operations.EnqueueAsync("ModpackRepair", id, (_, job, cancellation) => RepairAsync(id, request, job, cancellation), token);
    }

    private static long Budget(long source, long file) => checked(ArchiveBudget.Backup(source) + 2 * file);

    private async Task<RepairFile> CheckAsync(Guid id, string path, string? revision, CancellationToken token)
    {
        if (status.IsRunning(id)) throw PanelProblems.Conflict("SERVER_NOT_STOPPED", "Stop the server before repairing a pack file.");
        var file = await packs.RepairFileAsync(id, path, token);
        if (revision is not null && file.Revision != revision)
            throw PanelProblems.Conflict("PACK_FILE_CHANGED", "The file changed after review. Rescan the pack and compare it again.");
        return file;
    }

    internal async Task RepairAsync(Guid id, RepairModpackFileRequest request, Guid job, CancellationToken token)
    {
        using var lease = await keyedLock.AcquireAsync(id, token);
        var file = await CheckAsync(id, request.Path, request.Revision, token);
        var source = ArchiveBudget.Source(paths, id);
        using var reservation = ArchiveIO.ReserveSpace(paths.Data, Budget(source, file.Size), options.Value.ReservedDiskBytes);
        var verified = Path.Combine(paths.Staging, $"modpack-original-{Guid.NewGuid():N}");
        try
        {
            await operations.ProgressAsync(job, 4, "Checking the original pack file", token);
            await packs.WriteOriginalAsync(file, verified, token);
            // Capture even paths the normal retention policy excludes from scheduled backups.
            await backups.CreateLockedAsync(id, job, "Before modpack repair", token, reservedSourceBytes: source, pin: true);
            await operations.ProgressAsync(job, 96, "Rechecking the selected file", token);
            file = await CheckAsync(id, request.Path, request.Revision, token);
            var folder = Path.GetDirectoryName(file.Target)!;
            Directory.CreateDirectory(folder);
            var temporary = Path.Combine(folder, $".mcpanel-repair-{Guid.NewGuid():N}.tmp");
            try
            {
                // Prepare permissions on the temporary file before a same-directory atomic rename.
                File.Copy(verified, temporary, false);
                await permissions.NormalizeMutationAsync(id, temporary, token);
                var target = resolver.Resolve(paths.Instance(id), file.Relative);
                _ = await CheckAsync(id, request.Path, request.Revision, token);
                token.ThrowIfCancellationRequested();
                File.Move(temporary, target, overwrite: file.CurrentSize.HasValue);
            }
            finally { if (File.Exists(temporary)) File.Delete(temporary); }
        }
        finally { if (File.Exists(verified)) File.Delete(verified); }
    }
}
