using System.IO.Compression;
using System.Security.Cryptography;
using McPanel.Api.Contracts;
using McPanel.Api.Infrastructure;

namespace McPanel.Api.Services;

public sealed partial class FileManagerService
{
    public async Task<FileRevisionDto> FileRevisionAsync(Guid id, string relative, CancellationToken token)
    {
        var access = RequireAccess(id);
        var path = resolver.Resolve(access.Root, relative, false);
        RejectProtectedGatePath(access, path);
        return await DescribeAsync(access.Root, path, token);
    }

    // Hash only a file selected for replacement, never every file in a directory listing.
    private async Task<FileRevisionDto> DescribeAsync(string root, string path, CancellationToken token)
    {
        var info = new FileInfo(path);
        if (!info.Exists) throw PanelProblems.NotFound("File");
        await using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, true);
        var digest = Convert.ToHexString(await SHA256.HashDataAsync(input, token));
        return new(resolver.Relative(root, path), info.Length, info.LastWriteTimeUtc, digest);
    }

    public async Task<ArchivePreviewDto> PreviewArchiveAsync(Guid id, string relative, string destination, CancellationToken token)
    {
        using var mutation = await AcquireMutationAsync(id, token);
        try { return await InspectAsync(mutation, relative, destination, token); }
        catch (Exception e) when (e is InvalidDataException or NotSupportedException)
        { throw PanelProblems.Validation("The archive is not a valid ZIP file."); }
    }

    private async Task<ArchivePreviewDto> InspectAsync(MutationLease mutation, string relative, string output, CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(relative) || output is null) throw PanelProblems.Validation("Archive and destination paths are required.");
        var root = mutation.Root;
        var source = resolver.Resolve(root, relative, false);
        RejectProtectedGatePath(mutation, source);
        var destination = resolver.Resolve(root, output);
        RejectProtectedGatePath(mutation, destination);
        if (!File.Exists(source)) throw PanelProblems.NotFound("Archive");
        if (File.Exists(destination)) throw ArchivePathConflict();
        using var archive = ZipFile.OpenRead(source);
        if (archive.Entries.Count > options.Value.MaxArchiveEntries)
            throw new PanelException(400, "ZIP_LIMIT_EXCEEDED", "The archive contains too many entries.");
        var replaced = new List<FileRevisionDto>();
        var unique = new HashSet<string>(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        var requiredDirectories = new HashSet<string>(unique.Comparer);
        var fileTargets = new HashSet<string>(unique.Comparer);
        var count = 0;
        long bytes = 0;
        foreach (var entry in archive.Entries)
        {
            token.ThrowIfCancellationRequested();
            if (((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000)
                throw new PanelException(400, "PATH_OUTSIDE_SERVER", "Archives containing symbolic links are rejected.");
            if (entry.Length > options.Value.MaxExtractedBytes - bytes ||
                entry.CompressedLength > 0 && entry.Length > Math.Max(100L * entry.CompressedLength, 100L * 1024 * 1024))
                throw new PanelException(400, "ZIP_LIMIT_EXCEEDED", "The archive expands beyond the safe extraction limit.");
            bytes += entry.Length;
            var target = resolver.Resolve(destination, entry.FullName.Replace('/', Path.DirectorySeparatorChar));
            var normalized = Path.TrimEndingDirectorySeparator(target);
            for (var parent = Path.GetDirectoryName(normalized); parent is not null && requiredDirectories.Add(parent); parent = Path.GetDirectoryName(parent))
            {
                if (File.Exists(parent) || fileTargets.Contains(parent)) throw ArchivePathConflict();
                if (parent == destination || parent == root) break;
            }
            if (!unique.Add(normalized))
                throw PanelProblems.Validation("The archive contains duplicate paths.");
            RejectProtectedGatePath(mutation, target);
            if (Attributes(target) is { } attributes) RejectActivationLink(attributes);
            if (entry.FullName.EndsWith('/'))
            {
                if (File.Exists(Path.TrimEndingDirectorySeparator(target))) throw ArchivePathConflict();
                continue;
            }
            if (Directory.Exists(target) || unique.Comparer.Equals(target, source) || requiredDirectories.Contains(normalized)) throw ArchivePathConflict();
            fileTargets.Add(normalized);
            count++;
            if (File.Exists(target)) replaced.Add(await DescribeAsync(root, target, token));
        }
        var archiveInfo = await DescribeAsync(root, source, token);
        var stamp = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(new { archiveInfo, output, replaced });
        return new(output, count, bytes, replaced, Convert.ToHexString(SHA256.HashData(stamp)));
    }

    public async Task ExtractAsync(Guid serverId, string archiveRelative, string destinationRelative, CancellationToken cancellationToken,
        string? previewRevision = null, bool confirmReplacements = false)
    {
        using var mutation = await AcquireMutationAsync(serverId, cancellationToken);
        var stage = Path.Combine(paths.Staging, $"extract-{serverId:N}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(stage);
        try
        {
            var preview = await InspectAsync(mutation, archiveRelative, destinationRelative, cancellationToken);
            if (previewRevision is not null && preview.Revision != previewRevision)
                throw PanelProblems.Conflict("ARCHIVE_CHANGED", "The archive or destination changed. Preview it again.");
            if (preview.Replacements.Count > 0 && (!confirmReplacements || previewRevision is null))
                throw PanelProblems.Conflict("CONFIRM_REPLACEMENTS", "Review and confirm the files being replaced before extracting.");
            var sourcePath = resolver.Resolve(mutation.Root, archiveRelative, false);
            var destination = resolver.Resolve(mutation.Root, destinationRelative);
            using (var archive = ZipFile.OpenRead(sourcePath))
            {
                long actual = 0;
                foreach (var entry in archive.Entries)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    var output = resolver.Resolve(stage, entry.FullName.Replace('/', Path.DirectorySeparatorChar));
                    if (entry.FullName.EndsWith('/')) { Directory.CreateDirectory(output); continue; }
                    Directory.CreateDirectory(Path.GetDirectoryName(output)!);
                    await using var source = entry.Open();
                    await using var target = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, true);
                    actual = await CopyWithLimitAsync(source, target, actual, options.Value.MaxExtractedBytes, cancellationToken);
                }
            }
            ValidateProtectedActivation(mutation, stage, destination);
            ValidateActivation(stage, destination);
            if ((await InspectAsync(mutation, archiveRelative, destinationRelative, cancellationToken)).Revision != preview.Revision)
                throw PanelProblems.Conflict("ARCHIVE_CHANGED", "The archive or destination changed. Preview it again.");
            var changed = Directory.EnumerateFileSystemEntries(stage, "*", SearchOption.AllDirectories)
                .Select(path => Path.Combine(destination, Path.GetRelativePath(stage, path))).Append(destination).ToArray();
            var approved = preview.Replacements.Select(file => file.Path).ToHashSet(StringComparer.Ordinal);
            var rollback = Path.Combine(paths.Data, "extraction-recovery", $"{serverId:N}-{Guid.NewGuid():N}");
            var undo = new Stack<Action>();
            try
            {
                if (!Directory.Exists(destination))
                {
                    Directory.Move(stage, destination);
                    undo.Push(() => Directory.Move(destination, stage));
                }
                else ActivateDirectory(stage, destination, mutation.Root, rollback, approved, undo);
                if (permissions is not null) await permissions.NormalizeMutationsAsync(serverId, changed, CancellationToken.None);
            }
            catch (Exception original)
            {
                List<Exception> failed = [];
                while (undo.TryPop(out var restore))
                {
                    try { restore(); } catch (Exception e) { failed.Add(e); }
                }
                if (failed.Count > 0)
                    throw new AggregateException($"Extraction rollback requires review. Preserved recovery files under {rollback}.", [original, .. failed]);
                if (Directory.Exists(rollback)) Directory.Delete(rollback, true);
                throw;
            }
            if (Directory.Exists(rollback)) Directory.Delete(rollback, true);
        }
        catch (Exception exception) when (exception is InvalidDataException or NotSupportedException)
        { throw PanelProblems.Validation("The archive is not a valid ZIP file."); }
        finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
    }

    private void ActivateDirectory(string source, string destination, string root, string backup,
        HashSet<string> replacements, Stack<Action> undo)
    {
        if (Attributes(destination) is { } attributes) RejectActivationLink(attributes);
        foreach (var entry in Directory.EnumerateFileSystemEntries(source))
        {
            var target = resolver.Resolve(destination, Path.GetFileName(entry));
            if (Directory.Exists(entry))
            {
                if (Directory.Exists(target)) ActivateDirectory(entry, target, root, backup, replacements, undo);
                else { Directory.Move(entry, target); undo.Push(() => Directory.Move(target, entry)); }
                continue;
            }
            if (File.Exists(target))
            {
                if (!replacements.Contains(resolver.Relative(root, target)))
                    throw PanelProblems.Conflict("ARCHIVE_CHANGED", "A file appeared during extraction.");
                var old = Path.Combine(backup, Path.GetRelativePath(root, target));
                Directory.CreateDirectory(Path.GetDirectoryName(old)!);
                File.Move(target, old);
                undo.Push(() => File.Move(old, target));
            }
            File.Move(entry, target);
            undo.Push(() => File.Move(target, entry));
        }
    }

    private static Task<long> CopyWithLimitAsync(Stream source, Stream target, long total, long limit, CancellationToken cancellationToken) =>
        ArchiveIO.CopyWithLimitAsync(source, target, total, limit, () => new PanelException(400, "ZIP_LIMIT_EXCEEDED", "The archive expands beyond the safe extraction limit."), cancellationToken);
}
