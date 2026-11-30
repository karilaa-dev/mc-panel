using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

/// <summary>
/// Durable journal for one mod or plugin replacement. Before any installed file moves, the replaced
/// files are copied aside and the journal names every file that will change with its expected
/// content hash. The database commit is followed by a durable commit marker; without the marker,
/// the replacement is undone. Undoing is idempotent and decides from the bytes on disk: a file
/// holding the new content is removed or restored, a file holding the original content is left,
/// and a file holding anything else is somebody else's change, so it is never overwritten and the
/// journal and its copies stay until an administrator repairs the folder and retries recovery.
/// </summary>
internal sealed class ExtensionReplacement
{
    internal const string Prefix = "extension-replace-";
    internal const string RecoveryReasonPrefix = "An interrupted mod or plugin replacement";
    internal const string CleanupPrefix = "extension-replace-cleanup-";
    private const string ManifestName = "replacement.json";
    private const string BackupsName = "backups";
    private const int ManifestVersion = 1;
    private static readonly SafePathResolver Resolver = new();
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string _journal;
    private readonly string _root;
    private Manifest _manifest;

    private ExtensionReplacement(string journal, string root, Manifest manifest)
    {
        _journal = Path.GetFullPath(journal);
        _root = Path.GetFullPath(root);
        _manifest = manifest;
    }

    public Guid ServerId => _manifest.ServerId;
    public bool IsCommitRecorded => _manifest.CommitRecorded;
    public string JournalDirectory => _journal;

    public static string PathFor(string staging, Guid serverId, Guid jobId) =>
        Path.Combine(staging, $"{Prefix}{serverId:N}-{jobId:N}");

    /// <summary>Whether a replacement for this server still waits for recovery.</summary>
    public static bool HasPending(string staging, Guid serverId, string? exceptJournal = null) =>
        Directory.Exists(staging) &&
        Directory.EnumerateDirectories(staging, $"{Prefix}{serverId:N}-*", SearchOption.TopDirectoryOnly).Any(path => path != exceptJournal);

    /// <summary>
    /// Copies each replaced file aside, then records the journal. Nothing in the instance has changed
    /// until this returns, so a journal directory without a manifest can simply be removed.
    /// </summary>
    public static async Task<ExtensionReplacement> BeginAsync(
        string journal, Guid serverId, string root, string folder, VelocitySecretScope? velocity,
        IReadOnlyList<(string Destination, string Sha512)> added, IReadOnlyList<string> replaced,
        CancellationToken cancellationToken, IReadOnlyDictionary<string, string>? expectedReplaced = null)
    {
        if (Directory.Exists(journal))
            throw PanelProblems.Conflict("RECOVERY_REQUIRED", "An earlier replacement of these files still needs recovery.");
        var backups = Path.Combine(journal, BackupsName);
        Directory.CreateDirectory(backups);
        try
        {
            var replacedFiles = new List<ReplacedFile>();
            foreach (var path in replaced)
            {
                var backupName = $"{replacedFiles.Count}.jar";
                var backup = Path.Combine(backups, backupName);
                await CopyDurablyAsync(path, backup, cancellationToken);
                var name = Path.GetFileName(path);
                var hash = await ExtensionDirectory.Sha512Async(backup, cancellationToken);
                // The saved copy is exactly what will be replaced. When it is not the content the plan
                // was made for, the file changed outside the panel (possibly keeping its size and time).
                if (expectedReplaced is not null &&
                    (!expectedReplaced.TryGetValue(name, out var expected) ||
                     !string.Equals(expected, hash, StringComparison.OrdinalIgnoreCase)))
                    throw new ExtensionContentChangedException(name, hash);
                replacedFiles.Add(new(name, hash, backupName));
            }
            ServerImportService.FlushJournalDirectory(backups);
            var replacement = new ExtensionReplacement(journal, root, new Manifest(
                ManifestVersion, serverId, folder, false, velocity is not null,
                velocity?.SecretPaths.Select(x => Resolver.Relative(root, x)).ToList() ?? [],
                replacedFiles,
                added.Select(x => new AddedFile(Path.GetFileName(x.Destination), x.Sha512)).ToList()));
            replacement.WriteManifest();
            ServerImportService.FlushJournalDirectory(Path.GetDirectoryName(journal)!);
            return replacement;
        }
        catch
        {
            // Nothing moved yet; the copies are not needed.
            try { Directory.Delete(journal, true); } catch { }
            throw;
        }
    }

    /// <summary>Called after the database commit. From here on, recovery finishes the replacement instead of undoing it.</summary>
    public void MarkCommitted()
    {
        if (_manifest.CommitRecorded) return;
        var committed = _manifest with { CommitRecorded = true };
        WriteManifest(committed);
        _manifest = committed;
    }

    /// <summary>Removes the journal once the replacement is committed or fully undone.</summary>
    public void Discard()
    {
        if (!Directory.Exists(_journal)) return;
        var staging = Path.GetDirectoryName(_journal)!;
        var cleanup = Path.Combine(staging, $"{CleanupPrefix}{Guid.NewGuid():N}");
        Directory.Move(_journal, cleanup);
        ServerImportService.FlushJournalDirectory(staging);
        try { Directory.Delete(cleanup, true); }
        catch { /* Startup removes leftover cleanup directories. */ }
    }

    /// <summary>
    /// Returns the folder to its state before the replacement. The caller discards the journal after persisting recovery state. Safe to repeat
    /// after an interruption at any point. Throws, keeping the journal and its copies, when any file
    /// cannot be returned safely; the files that could be returned are returned.
    /// </summary>
    public async Task<IReadOnlyList<string>> RollbackAsync(CancellationToken cancellationToken)
    {
        if (_manifest.CommitRecorded) throw new InvalidOperationException("A committed replacement is finished, not undone.");
        var velocity = Velocity();
        var directory = ExtensionDirectory.Prepare(Resolver, _root, _manifest.Folder, velocity);
        var problems = new List<string>();
        var restored = new List<string>();
        var replacedNames = _manifest.Replaced.Select(x => x.FileName).ToHashSet(StringComparer.Ordinal);

        foreach (var file in _manifest.Added.Where(x => !replacedNames.Contains(x.FileName)))
        {
            try
            {
                var target = ExtensionDirectory.Target(Resolver, _root, _manifest.Folder, file.FileName, velocity);
                if (IsLink(target)) { problems.Add($"{file.FileName} is a link"); continue; }
                if (!File.Exists(target)) continue;
                if (!SameHash(await ExtensionDirectory.Sha512Async(target, cancellationToken), file.Sha512))
                {
                    problems.Add($"{file.FileName} changed");
                    continue;
                }
                File.Delete(target);
            }
            catch (Exception error) when (error is not OperationCanceledException)
            { problems.Add($"{file.FileName}: {error.Message}"); }
        }

        foreach (var file in _manifest.Replaced)
        {
            try
            {
                var target = ExtensionDirectory.Target(Resolver, _root, _manifest.Folder, file.FileName, velocity);
                if (IsLink(target)) { problems.Add($"{file.FileName} is a link"); continue; }
                if (File.Exists(target))
                {
                    var current = await ExtensionDirectory.Sha512Async(target, cancellationToken);
                    if (SameHash(current, file.Sha512))
                    {
                        // An earlier attempt may have restored the bytes and stopped before setting permissions.
                        restored.Add(target);
                        continue;
                    }
                    // Only the content this replacement wrote may be overwritten.
                    var incoming = _manifest.Added.FirstOrDefault(x => x.FileName.Equals(file.FileName, StringComparison.Ordinal));
                    if (incoming is null || !SameHash(current, incoming.Sha512))
                    {
                        problems.Add($"{file.FileName} changed");
                        continue;
                    }
                }
                var backup = Path.Combine(_journal, BackupsName, file.Backup);
                if (!File.Exists(backup) || IsLink(backup) ||
                    !SameHash(await ExtensionDirectory.Sha512Async(backup, cancellationToken), file.Sha512))
                {
                    problems.Add($"the saved copy of {file.FileName} is missing or damaged");
                    continue;
                }
                await RestoreAsync(backup, directory, target, cancellationToken);
                restored.Add(target);
            }
            catch (Exception error) when (error is not OperationCanceledException)
            { problems.Add($"{file.FileName}: {error.Message}"); }
        }

        if (problems.Count > 0) throw new ExtensionReplacementRecoveryException(_journal, problems);
        ServerImportService.FlushJournalDirectory(directory);
        return restored;
    }

    public static ExtensionReplacement? Open(PanelPaths paths, string journal)
    {
        var manifestPath = Path.Combine(journal, ManifestName);
        if (!File.Exists(manifestPath)) return null;
        var manifest = JsonSerializer.Deserialize<Manifest>(File.ReadAllText(manifestPath), JsonOptions)
                       ?? throw new InvalidDataException("The replacement journal is empty.");
        if (manifest.Version != ManifestVersion || manifest.ServerId == Guid.Empty ||
            manifest.Folder is not ("mods" or "plugins") || manifest.Replaced is null || manifest.Added is null ||
            manifest.ProtectedPaths is null ||
            manifest.Replaced.Any(x => x.Backup is null || x.Backup != Path.GetFileName(x.Backup) || x.Backup.StartsWith('.') ||
                                       string.IsNullOrEmpty(x.Sha512)) ||
            manifest.Added.Any(x => string.IsNullOrEmpty(x.Sha512)) ||
            TryServerId(journal) is { } named && named != manifest.ServerId)
            throw new InvalidDataException("The replacement journal is invalid.");
        return new ExtensionReplacement(journal, paths.Instance(manifest.ServerId), manifest);
    }

    /// <summary>
    /// Finishes or undoes every interrupted replacement. A server whose files cannot be returned is
    /// blocked with a recovery reason, and its journal and saved copies stay for the next attempt.
    /// </summary>
    public static async Task<IReadOnlySet<Guid>> RecoverInterruptedAsync(
        PanelPaths paths, StateDbContext state, InstancePermissionService? permissions, ILogger logger,
        CancellationToken cancellationToken, Guid? onlyServerId = null)
    {
        var unrecovered = new HashSet<Guid>();
        if (!Directory.Exists(paths.Staging)) return unrecovered;
        foreach (var journal in Directory.EnumerateDirectories(paths.Staging, $"{Prefix}*", SearchOption.TopDirectoryOnly).ToList())
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (Path.GetFileName(journal).StartsWith(CleanupPrefix, StringComparison.Ordinal)) continue;
            var serverId = TryServerId(journal);
            if (onlyServerId.HasValue && serverId != onlyServerId) continue;
            try
            {
                var replacement = Open(paths, journal);
                if (replacement is null)
                {
                    // Interrupted while copying aside: nothing in the instance changed.
                    Directory.Delete(journal, true);
                    continue;
                }
                serverId = replacement.ServerId;
                var server = await state.Servers.SingleOrDefaultAsync(x => x.Id == replacement.ServerId, cancellationToken);
                if (server is null)
                {
                    replacement.Discard();
                    continue;
                }
                if (replacement.IsCommitRecorded)
                {
                    logger.LogInformation("Finalized interrupted mod or plugin replacement for {ServerId}", replacement.ServerId);
                }
                else
                {
                    var restored = await replacement.RollbackAsync(cancellationToken);
                    if (permissions is not null && restored.Count > 0)
                        await permissions.NormalizeMutationsAsync(replacement.ServerId, restored, cancellationToken);
                    logger.LogWarning("Rolled back interrupted mod or plugin replacement for {ServerId}", replacement.ServerId);
                }
                // Clear only the block this workflow set; another workflow's reason stays.
                if (server.RecoveryRequired && server.RecoveryReason?.StartsWith(RecoveryReasonPrefix, StringComparison.Ordinal) == true &&
                    !HasPending(paths.Staging, server.Id, journal))
                {
                    server.ClearRecovery();
                    // Reconciliation reports a running process again from its observation.
                    if (server.State == ServerState.Error) server.State = ServerState.Stopped;
                    server.UpdatedAt = DateTimeOffset.UtcNow;
                    await state.SaveChangesAsync(cancellationToken);
                }
                replacement.Discard();
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                logger.LogError(exception, "Could not recover mod or plugin replacement {Journal}; preserving it for recovery", journal);
                if (serverId is not { } id) continue;
                unrecovered.Add(id);
                try
                {
                    var server = await state.Servers.SingleOrDefaultAsync(x => x.Id == id, cancellationToken);
                    if (server is not null)
                    {
                        server.RequireRecovery(RecoveryReason(exception));
                        server.UpdatedAt = DateTimeOffset.UtcNow;
                        await state.SaveChangesAsync(cancellationToken);
                    }
                }
                catch (Exception stateException) when (stateException is not OperationCanceledException)
                { logger.LogError(stateException, "Could not block server {ServerId} after replacement recovery failed", id); }
            }
        }
        return unrecovered;
    }

    internal static string RecoveryReason(Exception exception) =>
        exception is ExtensionReplacementRecoveryException recovery
            ? $"{RecoveryReasonPrefix} could not be undone: {string.Join("; ", recovery.Problems.Take(5))}. " +
              $"The original files are preserved in {recovery.Journal}. Repair these files, then retry recovery."
            : $"{RecoveryReasonPrefix} could not be undone. Its saved files are preserved; retry recovery.";

    private static Guid? TryServerId(string journal)
    {
        var name = Path.GetFileName(journal);
        if (!name.StartsWith(Prefix, StringComparison.Ordinal) || name.Length < Prefix.Length + 32) return null;
        return Guid.TryParseExact(name.AsSpan(Prefix.Length, 32), "N", out var id) ? id : null;
    }

    /// <summary>
    /// Preserve both the current and original forwarding secret paths. An unreadable config blocks recovery.
    /// </summary>
    private VelocitySecretScope? Velocity()
    {
        if (!_manifest.Velocity) return null;
        var current = VelocityProxyService.SecretScope(_root);
        if (!current.ConfigTrusted) return current;
        var recorded = _manifest.ProtectedPaths.Select(x => Resolver.Resolve(_root, x));
        return new VelocitySecretScope(current.Root, true,
            current.SecretPaths.Concat(recorded)
            .Distinct(StringComparer.Ordinal).ToList());
    }

    private static async Task RestoreAsync(string backup, string directory, string target, CancellationToken cancellationToken)
    {
        // Write beside the target, then rename over it: a rename replaces a link instead of following it.
        var temporary = Path.Combine(directory, $".mcpanel-restore-{Guid.NewGuid():N}");
        try
        {
            await CopyDurablyAsync(backup, temporary, cancellationToken);
            File.Move(temporary, target, true);
            ServerImportService.FlushJournalDirectory(directory);
        }
        finally
        {
            try { File.Delete(temporary); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // Preserve the restore result if cleanup of the temporary copy also fails.
            }
        }
    }

    private static async Task CopyDurablyAsync(string source, string destination, CancellationToken cancellationToken)
    {
        await using var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, FileOptions.Asynchronous);
        await using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, FileOptions.Asynchronous);
        await input.CopyToAsync(output, cancellationToken);
        output.Flush(true);
    }

    private static bool IsLink(string path)
    {
        try { return new FileInfo(path).LinkTarget is not null; }
        catch (IOException) { return false; }
    }

    private static bool SameHash(string left, string right) => left.Equals(right, StringComparison.OrdinalIgnoreCase);

    private void WriteManifest(Manifest? manifest = null)
    {
        var path = Path.Combine(_journal, ManifestName);
        var temporary = path + ".tmp";
        using (var stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            JsonSerializer.Serialize(stream, manifest ?? _manifest, JsonOptions);
            stream.Flush(true);
        }
        File.Move(temporary, path, true);
        ServerImportService.FlushJournalDirectory(_journal);
    }

    private sealed record Manifest(
        int Version, Guid ServerId, string Folder, bool CommitRecorded, bool Velocity,
        List<string> ProtectedPaths, List<ReplacedFile> Replaced, List<AddedFile> Added);

    private sealed record ReplacedFile(string FileName, string Sha512, string Backup);

    private sealed record AddedFile(string FileName, string Sha512);
}

/// <summary>A replacement could not be undone. Its journal and saved copies are kept for recovery.</summary>
internal sealed class ExtensionReplacementRecoveryException(string journal, IReadOnlyList<string> problems)
    : IOException($"Some files could not be restored: {string.Join("; ", problems)}.")
{
    public string Journal { get; } = journal;
    public IReadOnlyList<string> Problems { get; } = problems;
}

/// <summary>A file chosen for replacement no longer holds the content its plan was made for. Nothing has moved.</summary>
internal sealed class ExtensionContentChangedException(string fileName, string actualSha512)
    : Exception($"{fileName} changed on disk after it was indexed.")
{
    public string FileName { get; } = fileName;
    public string ActualSha512 { get; } = actualSha512;
}
