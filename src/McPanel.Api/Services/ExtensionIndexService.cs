using System.Security.Cryptography;
using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

/// <summary>
/// Keeps a durable, per-file index of the JARs in a server's mods/ or plugins/ folder. Local
/// reconciliation hashes only new or changed files. Modrinth identities are looked up once per
/// content hash and reused by the daily update check, which only records what is available.
/// </summary>
public sealed class ExtensionIndexService(
    ValidatedDownloadClient http,
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    ILogger<ExtensionIndexService>? logger = null,
    TimeProvider? clock = null)
{
    public static readonly TimeSpan CheckInterval = TimeSpan.FromHours(24);
    /// <summary>A file Modrinth did not recognize is asked about again after this long.</summary>
    public static readonly TimeSpan UnlistedRetryInterval = TimeSpan.FromDays(7);
    private const long MaximumIndexedBytes = 1_073_741_824;
    private static readonly string[] PaperLoaders = ["paper", "purpur", "spigot", "bukkit"];

    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    // Short critical sections that read and write index rows. Network calls happen outside it.
    private readonly AsyncKeyedLock _indexLock = new();
    // One refresh (identify and check) per server at a time.
    private readonly AsyncKeyedLock _refreshLock = new();

    internal static string? Folder(ServerKind kind) => kind switch
    {
        ServerKind.Fabric or ServerKind.Forge or ServerKind.NeoForge => "mods",
        ServerKind.Paper or ServerKind.Velocity => "plugins",
        _ => null
    };

    /// <summary>
    /// Brings the index in line with the folder: new files are hashed and queued for
    /// identification, changed content loses its cached identity, and removed files are dropped.
    /// A renamed file keeps the identity of the content it carries.
    /// </summary>
    public async Task<IReadOnlyList<ExtensionFileEntity>> ReconcileAsync(Guid serverId, CancellationToken cancellationToken)
    {
        var server = await ServerAsync(serverId, cancellationToken);
        var folder = Folder(server.Kind);
        if (folder is null) return [];
        using var _ = await _indexLock.AcquireAsync(serverId, cancellationToken);
        var root = paths.Instance(serverId);
        var velocity = server.Kind == ServerKind.Velocity ? VelocityProxyService.SecretScope(root) : null;
        // While velocity.toml needs repair nothing in plugins/ may be read; keep the index as it was.
        if (velocity is { ConfigTrusted: false }) return [];
        var files = ExtensionDirectory.VisibleJars(Path.Combine(root, folder), velocity)
            .Select(path => new FileInfo(path))
            .Where(file => SafeLength(file) is >= 0 and <= MaximumIndexedBytes)
            .ToList();

        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var rows = await db.ExtensionFiles
            .Where(x => x.ServerId == serverId && x.Folder == folder)
            .ToListAsync(cancellationToken);
        var byName = rows.ToDictionary(x => x.FileName, StringComparer.Ordinal);
        var present = new HashSet<string>(StringComparer.Ordinal);
        var now = _clock.GetUtcNow();
        var added = new List<ExtensionFileEntity>();
        foreach (var file in files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            FileStamp stamp;
            try { stamp = Stamp(file); }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { continue; }
            present.Add(file.Name);
            byName.TryGetValue(file.Name, out var row);
            if (row is not null && row.Size == stamp.Size && row.ModifiedAt == stamp.ModifiedAt) continue;
            string hash;
            try { hash = await Sha512Async(file.FullName, cancellationToken); }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
            {
                present.Remove(file.Name);
                continue;
            }
            if (row is null)
            {
                row = new ExtensionFileEntity
                {
                    ServerId = serverId, Folder = folder, FileName = file.Name,
                    Sha512 = hash, Size = stamp.Size, ModifiedAt = stamp.ModifiedAt, IndexedAt = now
                };
                db.ExtensionFiles.Add(row);
                added.Add(row);
                byName[file.Name] = row;
                continue;
            }
            row.Size = stamp.Size;
            row.ModifiedAt = stamp.ModifiedAt;
            row.IndexedAt = now;
            if (!row.Sha512.Equals(hash, StringComparison.Ordinal))
            {
                row.Sha512 = hash;
                ClearIdentity(row);
            }
        }
        var removed = rows.Where(x => !present.Contains(x.FileName)).ToList();
        db.ExtensionFiles.RemoveRange(removed);
        // A move or rename keeps the cached identity of identical content.
        foreach (var row in added)
        {
            var previous = removed.FirstOrDefault(x => x.Sha512 == row.Sha512 && x.IdentifiedAt is not null);
            if (previous is not null) CopyIdentity(previous, row);
        }
        await db.SaveChangesAsync(cancellationToken);
        return byName.Values.Where(x => present.Contains(x.FileName))
            .OrderBy(x => x.FileName, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    /// <summary>Reconciles, asks Modrinth about unidentified content, and returns the current rows.</summary>
    public async Task<IReadOnlyList<ExtensionFileEntity>> IdentifyAsync(Guid serverId, CancellationToken cancellationToken)
    {
        var rows = await ReconcileAsync(serverId, cancellationToken);
        var now = _clock.GetUtcNow();
        var pending = rows.Where(x => NeedsIdentity(x, now)).Select(x => x.Sha512).Distinct(StringComparer.Ordinal).ToList();
        if (pending.Count == 0) return rows;

        var found = new Dictionary<string, ModrinthVersion>(StringComparer.OrdinalIgnoreCase);
        foreach (var chunk in pending.Chunk(100))
        {
            using var json = await http.JsonPostAsync(
                new Uri("https://api.modrinth.com/v2/version_files"),
                new { hashes = chunk, algorithm = "sha512" },
                cancellationToken, DownloadPolicy.Modrinth);
            foreach (var (hash, version) in HashVersionMap(json, "installed-file metadata"))
                found[hash] = version;
        }

        using var _ = await _indexLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var current = await RowsAsync(db, serverId, rows, cancellationToken);
        var identifiedAt = _clock.GetUtcNow();
        foreach (var row in current.Where(x => pending.Contains(x.Sha512, StringComparer.Ordinal) && NeedsIdentity(x, identifiedAt)))
        {
            ClearIdentity(row);
            row.IdentifiedAt = identifiedAt;
            if (!found.TryGetValue(row.Sha512, out var version)) continue;
            SetIdentity(row, version);
        }
        await db.SaveChangesAsync(cancellationToken);
        return current.OrderBy(x => x.FileName, StringComparer.OrdinalIgnoreCase).ToList();
    }

    /// <summary>
    /// Reconciles, identifies, and checks identified files for a newer compatible version when
    /// their last check is older than a day (or always when <paramref name="force"/> is set).
    /// It never changes installed files.
    /// </summary>
    public async Task<ExtensionUpdatesDto> RefreshAsync(Guid serverId, bool force, CancellationToken cancellationToken)
    {
        using (await _refreshLock.AcquireAsync(serverId, cancellationToken))
        {
            var server = await ServerAsync(serverId, cancellationToken);
            var rows = await IdentifyAsync(serverId, cancellationToken);
            var now = _clock.GetUtcNow();
            var key = CompatibilityKey(server);
            // A result recorded for other software (a changed loader or Minecraft version) is due at once.
            var due = rows.Where(x => x.ProjectId is not null && x.VersionId is not null &&
                                      (force || x.CheckedAt is null || x.CheckedFor != key ||
                                       now - x.CheckedAt.Value >= CheckInterval))
                .ToList();
            if (due.Count > 0 && Loaders(server.Kind) is { } loaders)
            {
                var latest = new Dictionary<string, ModrinthVersion>(StringComparer.OrdinalIgnoreCase);
                // Group by the channel list's contents; each row's array is a new instance.
                foreach (var group in due.GroupBy(x => string.Join(',', VersionTypes(x.VersionType)), StringComparer.Ordinal))
                foreach (var chunk in group.Select(x => x.Sha512).Distinct(StringComparer.Ordinal).Chunk(100))
                {
                    var body = new Dictionary<string, object>
                    {
                        ["hashes"] = chunk,
                        ["algorithm"] = "sha512",
                        ["loaders"] = loaders
                    };
                    // Velocity's own version is not a Minecraft version, so its plugins are not filtered by one.
                    if (server.Kind != ServerKind.Velocity) body["game_versions"] = new[] { server.Version };
                    if (group.Key.Length > 0) body["version_types"] = group.Key.Split(',');
                    using var json = await http.JsonPostAsync(
                        new Uri("https://api.modrinth.com/v2/version_files/update"), body,
                        cancellationToken, DownloadPolicy.Modrinth);
                    foreach (var (hash, version) in HashVersionMap(json, "update metadata"))
                        latest[hash] = version;
                }

                using var _ = await _indexLock.AcquireAsync(serverId, cancellationToken);
                await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
                var current = await RowsAsync(db, serverId, due, cancellationToken);
                var checkedAt = _clock.GetUtcNow();
                foreach (var row in current)
                {
                    var original = due.FirstOrDefault(x => x.FileName == row.FileName);
                    // Skip a row whose content changed while Modrinth was being asked.
                    if (original is null || row.Sha512 != original.Sha512 || row.VersionId != original.VersionId) continue;
                    row.CheckedAt = checkedAt;
                    row.CheckedFor = key;
                    latest.TryGetValue(row.Sha512, out var candidate);
                    if (candidate is not null && IsUpdate(row, candidate))
                    {
                        row.LatestVersionId = candidate.Id;
                        row.LatestVersionNumber = Limit(candidate.Number, 128);
                        row.LatestVersionName = Limit(candidate.Name, 256);
                        row.LatestPublishedAt = candidate.PublishedAt;
                    }
                    else ClearLatest(row);
                }
                await db.SaveChangesAsync(cancellationToken);
            }
            return await SummaryAsync(serverId, cancellationToken);
        }
    }

    public async Task<ExtensionUpdatesDto> SummaryAsync(Guid serverId, CancellationToken cancellationToken)
    {
        var server = await ServerAsync(serverId, cancellationToken);
        var folder = Folder(server.Kind);
        if (folder is null) return new(null, 0, 0, 0, null);
        var key = CompatibilityKey(server);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var rows = await db.ExtensionFiles.AsNoTracking()
            .Where(x => x.ServerId == serverId && x.Folder == folder)
            .Select(x => new { x.LatestVersionId, x.SeenVersionId, x.IdentifiedAt, x.CheckedAt, x.CheckedFor })
            .ToListAsync(cancellationToken);
        // Results checked for other software no longer apply; they wait for the next check.
        var current = rows.Where(x => x.CheckedFor == key).ToList();
        return new(
            folder,
            current.Count(x => x.LatestVersionId is not null),
            current.Count(x => x.LatestVersionId is not null && x.LatestVersionId != x.SeenVersionId),
            rows.Count(x => x.IdentifiedAt is null),
            current.Where(x => x.CheckedAt is not null).Select(x => x.CheckedAt).Max());
    }

    /// <summary>
    /// Marks the updates the administrator was shown, by file and version. An update found after
    /// the list was fetched is not among them, so it stays unread.
    /// </summary>
    public async Task<ExtensionUpdatesDto> MarkSeenAsync(
        Guid serverId, IReadOnlyCollection<ExtensionUpdateSeenDto>? shown, CancellationToken cancellationToken)
    {
        if (shown is null || shown.Count > 10_000 ||
            shown.Any(x => x is null || string.IsNullOrWhiteSpace(x.FileName) || string.IsNullOrWhiteSpace(x.VersionId)))
            throw PanelProblems.Validation("The shown updates are invalid.");
        var server = await ServerAsync(serverId, cancellationToken);
        var folder = Folder(server.Kind);
        if (folder is not null && shown.Count > 0)
        {
            var key = CompatibilityKey(server);
            var versions = shown
                .GroupBy(x => x.FileName, StringComparer.Ordinal)
                .ToDictionary(x => x.Key, x => x.Select(y => y.VersionId).ToHashSet(StringComparer.Ordinal), StringComparer.Ordinal);
            var names = versions.Keys.ToList();
            using var _ = await _indexLock.AcquireAsync(serverId, cancellationToken);
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var rows = await db.ExtensionFiles
                .Where(x => x.ServerId == serverId && x.Folder == folder && names.Contains(x.FileName) &&
                            x.LatestVersionId != null && x.CheckedFor == key)
                .ToListAsync(cancellationToken);
            foreach (var row in rows)
                if (versions[row.FileName].Contains(row.LatestVersionId!)) row.SeenVersionId = row.LatestVersionId;
            await db.SaveChangesAsync(cancellationToken);
        }
        return await SummaryAsync(serverId, cancellationToken);
    }

    public async Task<ExtensionFileEntity?> FindAsync(Guid serverId, string folder, string fileName, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        return await db.ExtensionFiles.AsNoTracking()
            .SingleOrDefaultAsync(x => x.ServerId == serverId && x.Folder == folder && x.FileName == fileName, cancellationToken);
    }

    /// <summary>
    /// Records a committed Modrinth installation: replaced files leave the index and the verified
    /// files enter it with their known identity. A failure here is repaired by the next reconcile.
    /// </summary>
    public async Task RecordInstallAsync(
        Guid serverId, string folder, IReadOnlyCollection<string> removedFileNames,
        IReadOnlyCollection<(string Path, ModrinthVersion Version, ModrinthFile File)> installed,
        CancellationToken cancellationToken)
    {
        try
        {
            using var _ = await _indexLock.AcquireAsync(serverId, cancellationToken);
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var names = removedFileNames.Concat(installed.Select(x => Path.GetFileName(x.Path))).Distinct(StringComparer.Ordinal).ToList();
            var existing = await db.ExtensionFiles
                .Where(x => x.ServerId == serverId && x.Folder == folder && names.Contains(x.FileName))
                .ToListAsync(cancellationToken);
            db.ExtensionFiles.RemoveRange(existing);
            await db.SaveChangesAsync(cancellationToken);
            var now = _clock.GetUtcNow();
            foreach (var (path, version, file) in installed)
            {
                var stamp = Stamp(new FileInfo(path));
                var row = new ExtensionFileEntity
                {
                    ServerId = serverId, Folder = folder, FileName = Path.GetFileName(path),
                    Size = stamp.Size, ModifiedAt = stamp.ModifiedAt,
                    Sha512 = file.Sha512.ToLowerInvariant(), IndexedAt = now, IdentifiedAt = now
                };
                SetIdentity(row, version);
                db.ExtensionFiles.Add(row);
            }
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger?.LogWarning(exception, "Could not record installed extension files for server {ServerId}; the next scan will index them", serverId);
        }
    }

    /// <summary>The row as the inventory shows it. A check made for other software shows as not checked yet.</summary>
    internal static ExtensionIdentityDto Identity(ExtensionFileEntity row, string? compatibilityKey)
    {
        var current = row.CheckedFor == compatibilityKey;
        return new(
            row.IdentifiedAt is null ? ExtensionIdentityStatus.Pending
                : row.ProjectId is null ? ExtensionIdentityStatus.Unlisted
                : ExtensionIdentityStatus.Identified,
            row.ProjectId, row.VersionId, row.VersionNumber, current ? row.CheckedAt : null,
            !current || row.LatestVersionId is null ? null : new ExtensionUpdateDto(
                row.LatestVersionId, row.LatestVersionNumber ?? row.LatestVersionId,
                row.LatestVersionName, row.LatestPublishedAt, row.SeenVersionId == row.LatestVersionId));
    }

    /// <summary>
    /// What an update check filters by: the loaders and, except for Velocity, the Minecraft version.
    /// A cached result applies only while the server still matches it.
    /// </summary>
    internal static string? CompatibilityKey(ServerEntity server) =>
        Loaders(server.Kind) is { } loaders
            ? $"{string.Join(',', loaders)}|{(server.Kind == ServerKind.Velocity ? "" : server.Version)}"
            : null;

    internal static string[]? Loaders(ServerKind kind) => kind switch
    {
        ServerKind.Fabric => ["fabric"],
        ServerKind.Forge => ["forge"],
        ServerKind.NeoForge => ["neoforge"],
        ServerKind.Paper => PaperLoaders,
        ServerKind.Velocity => ["velocity"],
        _ => null
    };

    /// <summary>An installed release only follows releases; a beta also accepts releases; an alpha accepts anything.</summary>
    internal static string[] VersionTypes(string? installedType) => installedType?.ToLowerInvariant() switch
    {
        "release" => ["release"],
        "beta" => ["release", "beta"],
        _ => []
    };

    internal static bool IsUpdate(ExtensionFileEntity row, ModrinthVersion candidate) =>
        candidate.ProjectId == row.ProjectId &&
        candidate.Id != row.VersionId &&
        // One file can belong to several versions; the same bytes are never an update.
        !candidate.Files.Any(x => x.Sha512.Equals(row.Sha512, StringComparison.OrdinalIgnoreCase)) &&
        candidate.Files.Any(x => x.FileName.EndsWith(".jar", StringComparison.OrdinalIgnoreCase)) &&
        (row.VersionPublishedAt is null || candidate.PublishedAt > row.VersionPublishedAt);

    private static bool NeedsIdentity(ExtensionFileEntity row, DateTimeOffset now) =>
        row.IdentifiedAt is null || row.ProjectId is null && now - row.IdentifiedAt.Value >= UnlistedRetryInterval;

    private static async Task<List<ExtensionFileEntity>> RowsAsync(
        StateDbContext db, Guid serverId, IReadOnlyCollection<ExtensionFileEntity> rows, CancellationToken cancellationToken)
    {
        var folders = rows.Select(x => x.Folder).Distinct().ToList();
        var names = rows.Select(x => x.FileName).ToList();
        return await db.ExtensionFiles
            .Where(x => x.ServerId == serverId && folders.Contains(x.Folder) && names.Contains(x.FileName))
            .ToListAsync(cancellationToken);
    }

    private static IEnumerable<(string Hash, ModrinthVersion Version)> HashVersionMap(JsonDocument json, string description)
    {
        if (json.RootElement.ValueKind != JsonValueKind.Object)
            throw new PanelException(502, "UPSTREAM_UNAVAILABLE", $"Modrinth returned unexpected {description}.");
        var result = new List<(string, ModrinthVersion)>();
        foreach (var item in json.RootElement.EnumerateObject())
        {
            if (item.Value.ValueKind != JsonValueKind.Object) continue;
            ModrinthVersion version;
            try { version = ModrinthService.ParseVersion(item.Value); }
            catch (Exception exception) when (exception is KeyNotFoundException or InvalidOperationException or FormatException or UriFormatException)
            {
                continue;
            }
            if (version.Id.Length == 0 || version.ProjectId.Length == 0) continue;
            result.Add((item.Name, version));
        }
        return result;
    }

    private static void SetIdentity(ExtensionFileEntity row, ModrinthVersion version)
    {
        row.ProjectId = Limit(version.ProjectId, 64);
        row.VersionId = Limit(version.Id, 64);
        row.VersionNumber = Limit(version.Number, 128);
        row.VersionType = Limit(version.Type, 16);
        row.VersionPublishedAt = version.PublishedAt;
    }

    private static void CopyIdentity(ExtensionFileEntity source, ExtensionFileEntity target)
    {
        target.IdentifiedAt = source.IdentifiedAt;
        target.ProjectId = source.ProjectId;
        target.VersionId = source.VersionId;
        target.VersionNumber = source.VersionNumber;
        target.VersionType = source.VersionType;
        target.VersionPublishedAt = source.VersionPublishedAt;
        target.CheckedAt = source.CheckedAt;
        target.CheckedFor = source.CheckedFor;
        target.LatestVersionId = source.LatestVersionId;
        target.LatestVersionNumber = source.LatestVersionNumber;
        target.LatestVersionName = source.LatestVersionName;
        target.LatestPublishedAt = source.LatestPublishedAt;
        target.SeenVersionId = source.SeenVersionId;
    }

    private static void ClearIdentity(ExtensionFileEntity row)
    {
        row.IdentifiedAt = null;
        row.SeenVersionId = null;
        row.ProjectId = null;
        row.VersionId = null;
        row.VersionNumber = null;
        row.VersionType = null;
        row.VersionPublishedAt = null;
        row.CheckedAt = null;
        row.CheckedFor = null;
        ClearLatest(row);
    }

    private static void ClearLatest(ExtensionFileEntity row)
    {
        row.LatestVersionId = null;
        row.LatestVersionNumber = null;
        row.LatestVersionName = null;
        row.LatestPublishedAt = null;
    }

    private async Task<ServerEntity> ServerAsync(Guid id, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        return await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, cancellationToken)
               ?? throw PanelProblems.NotFound("Server");
    }

    private readonly record struct FileStamp(long Size, DateTimeOffset ModifiedAt);

    private static FileStamp Stamp(FileInfo file)
    {
        file.Refresh();
        // Stored with millisecond precision, so compare at that precision.
        var modified = DateTimeOffset.FromUnixTimeMilliseconds(new DateTimeOffset(file.LastWriteTimeUtc).ToUnixTimeMilliseconds());
        return new(file.Length, modified);
    }

    private static long SafeLength(FileInfo file)
    {
        try { return file.Length; }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException) { return -1; }
    }

    private static string? Limit(string? value, int length) =>
        value is null ? null : value.Length <= length ? value : value[..length];

    private static async Task<string> Sha512Async(string path, CancellationToken cancellationToken)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 128 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
        return Convert.ToHexString(await SHA512.HashDataAsync(stream, cancellationToken)).ToLowerInvariant();
    }
}

/// <summary>Reconciles every eligible server's index at startup and checks for updates at most daily, without a browser.</summary>
public sealed class ExtensionUpdateMonitor(
    ExtensionIndexService index,
    IDbContextFactory<StateDbContext> stateFactory,
    ILogger<ExtensionUpdateMonitor> logger) : BackgroundService
{
    internal static readonly TimeSpan StartupDelay = TimeSpan.FromSeconds(30);
    internal static readonly TimeSpan Tick = TimeSpan.FromMinutes(30);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try { await Task.Delay(StartupDelay, stoppingToken); }
        catch (OperationCanceledException) { return; }
        while (!stoppingToken.IsCancellationRequested)
        {
            try { await RunOnceAsync(stoppingToken); }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                logger.LogWarning(exception, "Extension update scan failed");
            }
            try { await Task.Delay(Tick, stoppingToken); }
            catch (OperationCanceledException) { return; }
        }
    }

    internal async Task RunOnceAsync(CancellationToken cancellationToken)
    {
        List<Guid> servers;
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            var kinds = new[] { ServerKind.Fabric, ServerKind.Forge, ServerKind.NeoForge, ServerKind.Paper, ServerKind.Velocity };
            servers = await db.Servers.AsNoTracking()
                .Where(x => kinds.Contains(x.Kind) && !x.RecoveryRequired && x.State != ServerState.Installing && x.State != ServerState.Updating)
                .Select(x => x.Id)
                .ToListAsync(cancellationToken);
        }
        foreach (var serverId in servers)
        {
            try { await index.RefreshAsync(serverId, force: false, cancellationToken); }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                logger.LogInformation(exception, "Extension update check for server {ServerId} will be retried", serverId);
            }
        }
    }
}
