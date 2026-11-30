using System.Text.Json;
using McPanel.Api.Infrastructure;

namespace McPanel.Api.Services;

/// <summary>
/// Literal, instance-relative paths that server backups (manual, scheduled, retried and pre-core-change) leave out,
/// while server and instance exports stay complete. A backup records the list it was captured with, and restoring
/// that backup keeps the live content at those paths instead of replacing it.
/// </summary>
internal static class BackupExclusions
{
    public const int MaxPaths = 64;
    public const int MaxPathLength = 512;
    private const int MaxInputLines = 1_000;
    private const int MaxSegmentLength = 255;

    /// <summary>
    /// Validates and normalizes administrator input: trims each line, drops blank lines and trailing slashes,
    /// removes duplicates and paths already covered by an excluded parent folder, then sorts ordinally.
    /// </summary>
    public static string[] Normalize(IEnumerable<string?> input)
    {
        var accepted = new HashSet<string>(StringComparer.Ordinal);
        var lines = 0;
        foreach (var raw in input)
        {
            if (++lines > MaxInputLines) throw Invalid($"Enter at most {MaxPaths} paths.");
            if (raw is null) throw Invalid("A path is missing.");
            var path = raw.Trim();
            if (path.Length == 0) continue;
            if (path.Any(char.IsControl)) throw Invalid("Paths cannot contain control characters.");
            if (path.Contains('\\')) throw Invalid($"“{path}” uses a backslash. Separate folders with /.");
            if (path.Contains('*') || path.Contains('?'))
                throw Invalid($"“{path}” contains a wildcard. Enter the exact file or folder path.");
            if (path.StartsWith('/') || path.StartsWith('~') || (path.Length > 1 && path[1] == ':'))
                throw Invalid($"“{path}” is absolute. Enter a path relative to the server folder.");
            path = path.TrimEnd('/');
            if (char.IsWhiteSpace(path[^1]))
                throw Invalid($"“{raw}” contains whitespace before the trailing slash. Remove that whitespace and try again.");
            if (path.Length > MaxPathLength) throw Invalid($"Paths can be at most {MaxPathLength} characters.");
            foreach (var segment in path.Split('/'))
            {
                if (segment.Length == 0) throw Invalid($"“{path}” contains an empty folder name.");
                if (segment is "." or "..") throw Invalid($"“{path}” must stay inside the server folder without . or .. segments.");
                if (segment.Length > MaxSegmentLength) throw Invalid($"“{path}” has a name longer than {MaxSegmentLength} characters.");
            }
            accepted.Add(path);
        }
        var ordered = accepted.Order(StringComparer.Ordinal).ToArray();
        var result = ordered.Where(path => !ordered.Any(other => IsWithin(path, other))).ToArray();
        if (result.Length > MaxPaths) throw Invalid($"Enter at most {MaxPaths} paths.");
        return result;
    }

    /// <summary>Reads a stored list. Stored lists are always normalized, so anything else is rejected.</summary>
    public static string[] Read(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return [];
        string?[]? stored;
        try { stored = JsonSerializer.Deserialize<string?[]>(json); }
        catch (JsonException exception) { throw new InvalidDataException("The stored backup exclusions are invalid.", exception); }
        if (stored is null) throw new InvalidDataException("The stored backup exclusions are invalid.");
        string[] normalized;
        try { normalized = Normalize(stored); }
        catch (PanelException exception) { throw new InvalidDataException("The stored backup exclusions are invalid.", exception); }
        if (!normalized.SequenceEqual(stored, StringComparer.Ordinal))
            throw new InvalidDataException("The stored backup exclusions are invalid.");
        return normalized;
    }

    /// <summary>Reads a stored list for display, returning an empty list when it cannot be trusted.</summary>
    public static string[] ReadOrEmpty(string? json)
    {
        try { return Read(json); }
        catch (InvalidDataException) { return []; }
    }

    /// <summary>Normalizes a list carried by an imported export, dropping it when it is not valid.</summary>
    public static string? Sanitize(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        try
        {
            var stored = JsonSerializer.Deserialize<string?[]>(json);
            return stored is null ? null : Write(Normalize(stored));
        }
        catch (Exception exception) when (exception is JsonException or PanelException) { return null; }
    }

    public static string? Write(IReadOnlyCollection<string> paths) =>
        paths.Count == 0 ? null : JsonSerializer.Serialize(paths);

    /// <summary>
    /// True when <paramref name="relative"/>, a native relative path, is an excluded path or inside one. Only the
    /// platform separator counts as a folder boundary, so a Linux file named <c>a\b</c> is not inside <c>a</c>.
    /// </summary>
    public static bool Covers(IReadOnlyCollection<string> paths, string relative)
    {
        relative = ArchiveIO.ToArchivePath(relative);
        return paths.Any(path => path == relative || IsWithin(relative, path));
    }

    private static bool IsWithin(string path, string ancestor) =>
        path.Length > ancestor.Length && path[ancestor.Length] == '/' && path.StartsWith(ancestor, StringComparison.Ordinal);

    private static PanelException Invalid(string message) => new(400, "BACKUP_EXCLUSION_INVALID", message);
}
