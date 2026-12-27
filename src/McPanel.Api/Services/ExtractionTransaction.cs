using System.Security.Cryptography;
using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

// One transaction per server under the mutation lock. A staged file and its original
// occupy distinct slots so a second interruption during rollback is safe to resume.
internal sealed class ExtractionTransaction(PanelPaths paths, Guid id)
{
    internal const string Prefix = "zip-transaction-";
    internal const string Reason = "ZIP extraction was interrupted. Stop the server and retry recovery. Changed files and originals are preserved for review.";
    private sealed record Entry(string Source, string Target, string Digest, string? Original);
    private sealed record Plan(Guid ServerId, string[] Directories, Entry[] Entries);
    private readonly SafePathResolver resolver = new();
    private readonly string root = paths.Instance(id);
    internal string Work { get; } = Path.Combine(paths.Staging, Prefix + id.ToString("N"));
    internal string Stage => Path.Combine(Work, "incoming");
    private string Journal => Path.Combine(Work, "plan.json");
    private string Committed => Path.Combine(Work, "committed");
    private bool HasOriginals => Directory.EnumerateFiles(Work, "old-*").Any();
    private string Original(int index) => Path.Combine(Work, $"old-{index}");

    private static async Task<string> DigestAsync(string path, CancellationToken token)
    {
        await using var input = File.OpenRead(path);
        return Convert.ToHexString(await SHA256.HashDataAsync(input, token));
    }

    internal async Task PrepareAsync(string destination, IReadOnlyList<FileRevisionDto> replacements, CancellationToken token)
    {
        var originals = replacements.ToDictionary(x => x.Path, x => x.Revision, StringComparer.Ordinal);
        var directories = new HashSet<string>(StringComparer.Ordinal);
        var entries = new List<Entry>();
        foreach (var dir in Directory.EnumerateDirectories(Stage, "*", SearchOption.AllDirectories).Prepend(Stage))
        {
            token.ThrowIfCancellationRequested();
            var target = Path.GetFullPath(Path.Combine(destination, Path.GetRelativePath(Stage, dir)));
            resolver.Resolve(root, Path.GetRelativePath(root, target));
            while (!Directory.Exists(target))
            {
                directories.Add(resolver.Relative(root, target));
                target = Path.GetDirectoryName(target)!;
            }
            DurableFile.FlushDirectory(dir);
        }
        foreach (var file in Directory.EnumerateFiles(Stage, "*", SearchOption.AllDirectories))
        {
            var source = resolver.Relative(Stage, file);
            var relative = resolver.Relative(root, Path.Combine(destination, source));
            var target = resolver.Resolve(root, relative);
            var original = originals.GetValueOrDefault(relative);
            if (File.Exists(target) != (original is not null)) throw Changed();
            entries.Add(new(source, relative, await DigestAsync(file, token), original));
        }
        DurableFile.FlushDirectory(paths.Staging);
        DurableFile.WriteJournal(Journal, new Plan(id, directories.OrderBy(x => x.Length).ToArray(), entries.ToArray()), JsonSerializerOptions.Default, false);
    }

    private Plan Read()
    {
        var plan = JsonSerializer.Deserialize<Plan>(File.ReadAllBytes(Journal));
        if (plan?.ServerId != id || !Directory.Exists(root) || !Directory.Exists(Stage))
            throw new InvalidDataException("Extraction journal does not match the instance.");
        return plan;
    }

    private static PanelException Changed() =>
        PanelProblems.Conflict("ARCHIVE_CHANGED", "The destination changed during extraction. Review the current files.");

    private static void Move(string source, string destination)
    {
        File.Move(source, destination);
        DurableFile.FlushDirectory(Path.GetDirectoryName(destination)!);
        DurableFile.FlushDirectory(Path.GetDirectoryName(source)!);
    }

    internal async Task ApplyAsync(CancellationToken token)
    {
        var plan = Read();
        foreach (var dir in plan.Directories)
        {
            token.ThrowIfCancellationRequested();
            var target = resolver.Resolve(root, dir);
            Directory.CreateDirectory(target);
            DurableFile.FlushDirectory(Path.GetDirectoryName(target)!);
        }
        for (var i = 0; i < plan.Entries.Length; ++i)
        {
            token.ThrowIfCancellationRequested();
            var entry = plan.Entries[i];
            var target = resolver.Resolve(root, entry.Target);
            if (entry.Original is not null)
            {
                if (!File.Exists(target) || await DigestAsync(target, token) != entry.Original) throw Changed();
                Move(target, Original(i));
            }
            Move(resolver.Resolve(Stage, entry.Source, false), target);
        }
    }

    internal async Task RollbackAsync(CancellationToken token)
    {
        if (File.Exists(Committed)) throw new InvalidOperationException("Extraction already has a commit marker.");
        var plan = Read();
        for (var i = plan.Entries.Length - 1; i >= 0; --i)
        {
            token.ThrowIfCancellationRequested();
            var entry = plan.Entries[i];
            var target = resolver.Resolve(root, entry.Target);
            var staged = resolver.Resolve(Stage, entry.Source);
            var original = Original(i);
            if (!File.Exists(staged))
            {
                // Never remove a later edit, even when recovering a file that was originally absent.
                if (entry.Original is not null && !File.Exists(original)) throw Changed();
                if (!File.Exists(target) || await DigestAsync(target, token) != entry.Digest) throw Changed();
                Move(target, staged);
            }
            if (File.Exists(original))
            {
                if (File.Exists(target) || await DigestAsync(original, token) != entry.Original) throw Changed();
                Move(original, target);
            }
        }
        foreach (var dir in plan.Directories.Reverse())
        {
            var target = resolver.Resolve(root, dir);
            if (dir != "." && Directory.Exists(target) && !Directory.EnumerateFileSystemEntries(target).Any())
            {
                Directory.Delete(target);
                DurableFile.FlushDirectory(Path.GetDirectoryName(target)!);
            }
        }
    }

    internal void Commit()
    {
        DurableFile.WriteJournal(Committed, id, JsonSerializerOptions.Default, false);
        // Cleanup is independent of the successful commit. Startup can finish it.
        try { Finish(); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    internal void CleanupUnprepared()
    {
        if (Directory.Exists(Work) && !File.Exists(Journal) && !HasOriginals) Finish();
    }

    internal void Finish()
    {
        var retired = Path.Combine(paths.Staging, $"finished-zip-{Guid.NewGuid():N}");
        Directory.Move(Work, retired);
        DurableFile.FlushDirectory(paths.Staging);
        try { Directory.Delete(retired, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    internal static async Task RecoverAsync(PanelPaths paths, StateDbContext db, ILogger logger,
        CancellationToken token, Guid? onlyServer = null, bool persistent = false)
    {
        foreach (var work in Directory.EnumerateDirectories(paths.Staging, Prefix + "*"))
        {
            if (!Guid.TryParseExact(Path.GetFileName(work)[Prefix.Length..], "N", out var id) ||
                onlyServer.HasValue && id != onlyServer) continue;
            var transaction = new ExtractionTransaction(paths, id);
            var server = await db.Servers.SingleOrDefaultAsync(x => x.Id == id, token);
            if (server is null) continue;
            try
            {
                if (File.Exists(transaction.Committed))
                {
                    if (JsonSerializer.Deserialize<Guid>(File.ReadAllBytes(transaction.Committed)) != id)
                        throw new InvalidDataException("Invalid extraction commit marker.");
                }
                else if (File.Exists(transaction.Journal))
                {
                    if (persistent && (server.State != ServerState.Stopped || server.ProcessId.HasValue))
                        throw new InvalidOperationException("Confirm the persistent workload has stopped before rollback.");
                    await transaction.RollbackAsync(token);
                }
                else if (transaction.HasOriginals)
                {
                    throw new InvalidDataException("Extraction originals exist without their journal.");
                }
                if (server.RecoveryReason == Reason)
                {
                    server.ClearRecovery();
                    server.State = ServerState.Stopped;
                    await db.SaveChangesAsync(token);
                }
                transaction.Finish();
            }
            catch (Exception error) when (error is not OperationCanceledException)
            {
                logger.LogError(error, "Preserving interrupted ZIP extraction for {Id}", id);
                if (!server.RecoveryRequired) server.RequireRecovery(Reason);
                await db.SaveChangesAsync(token);
            }
        }
    }
}
