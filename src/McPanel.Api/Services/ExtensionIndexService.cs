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
    /// <summary>A project's cached icon, or its lack of one, is read again after this long.</summary>
    public static readonly TimeSpan ProjectRefreshInterval = TimeSpan.FromDays(7);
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

    /// <summary>
    /// Reconciles, asks Modrinth about unidentified content, and returns the current rows. With
    /// <paramref name="describeProjects"/> it also looks up project icons; a caller that holds the
    /// server lock passes false so that lock never waits on that extra request.
    /// </summary>
    public async Task<IReadOnlyList<ExtensionFileEntity>> IdentifyAsync(
        Guid serverId, CancellationToken cancellationToken, bool describeProjects = true)
    {
        var rows = await ReconcileAsync(serverId, cancellationToken);
        var now = _clock.GetUtcNow();
        var pending = rows.Where(x => NeedsIdentity(x, now)).Select(x => x.Sha512).Distinct(StringComparer.Ordinal).ToList();
        if (pending.Count == 0) return describeProjects ? await DescribeProjectsAsync(serverId, rows, cancellationToken) : rows;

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

        List<ExtensionFileEntity> current;
        // The index lock is not reentrant: release it and the context before the project lookup,
        // which makes its own network call and takes the lock again for its write.
        using (await _indexLock.AcquireAsync(serverId, cancellationToken))
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            current = await RowsAsync(db, serverId, rows, cancellationToken);
            var identifiedAt = _clock.GetUtcNow();
            foreach (var row in current.Where(x => pending.Contains(x.Sha512, StringComparer.Ordinal) && NeedsIdentity(x, identifiedAt)))
            {
                ClearIdentity(row);
                row.IdentifiedAt = identifiedAt;
                if (!found.TryGetValue(row.Sha512, out var version)) continue;
                SetIdentity(row, version);
            }
            await db.SaveChangesAsync(cancellationToken);
        }
        var ordered = current.OrderBy(x => x.FileName, StringComparer.OrdinalIgnoreCase).ToList();
        return describeProjects ? await DescribeProjectsAsync(serverId, ordered, cancellationToken) : ordered;
    }

    /// <summary>
    /// Reads the icon of each identified project the index has not described yet, in one batch. The
    /// icon is decoration: when Modrinth cannot answer, the rows are returned as they are and asked
    /// about again next time.
    /// </summary>
    private async Task<IReadOnlyList<ExtensionFileEntity>> DescribeProjectsAsync(
        Guid serverId, IReadOnlyList<ExtensionFileEntity> rows, CancellationToken cancellationToken)
    {
        var now = _clock.GetUtcNow();
        var projectIds = rows.Where(x => x.ProjectId is not null && NeedsDescription(x, now))
            .Select(x => x.ProjectId!).Distinct(StringComparer.Ordinal).ToList();
        if (projectIds.Count == 0) return rows;
        var icons = new Dictionary<string, string?>(StringComparer.Ordinal);
        try
        {
            foreach (var chunk in projectIds.Chunk(100))
            {
                using var json = await http.JsonAsync(
                    new Uri("https://api.modrinth.com/v2/projects?ids=" + Uri.EscapeDataString(JsonSerializer.Serialize(chunk))),
                    cancellationToken, DownloadPolicy.Modrinth);
                if (json.RootElement.ValueKind != JsonValueKind.Array) continue;
                // A project Modrinth no longer lists is recorded without an icon rather than asked about again.
                foreach (var id in chunk) icons[id] = null;
                foreach (var project in json.RootElement.EnumerateArray())
                {
                    if (project.ValueKind != JsonValueKind.Object ||
                        !project.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.String) continue;
                    icons[id.GetString()!] = project.TryGetProperty("icon_url", out var icon) && icon.ValueKind == JsonValueKind.String
                        ? SafeIconUrl(icon.GetString())
                        : null;
                }
            }
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger?.LogInformation(exception, "Could not read Modrinth project icons for server {ServerId}", serverId);
            return rows;
        }
        if (icons.Count == 0) return rows;

        using var _ = await _indexLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var current = await RowsAsync(db, serverId, rows, cancellationToken);
        var checkedAt = _clock.GetUtcNow();
        foreach (var row in current)
        {
            // Only a row that still names a project that was asked about, and still needs it, takes the answer.
            if (row.ProjectId is null || !NeedsDescription(row, checkedAt) || !icons.TryGetValue(row.ProjectId, out var icon)) continue;
            row.ProjectIconUrl = icon;
            row.ProjectCheckedAt = checkedAt;
        }
        await db.SaveChangesAsync(cancellationToken);
        return current.OrderBy(x => x.FileName, StringComparer.OrdinalIgnoreCase).ToList();
    }

    /// <summary>
    /// Describes the projects of rows that have none yet, outside every lock the caller may hold.
    /// An installer calls this after its durable commit; failures only postpone the icon.
    /// </summary>
    public async Task DescribeInstalledAsync(Guid serverId, CancellationToken cancellationToken)
    {
        try
        {
            var server = await ServerAsync(serverId, cancellationToken);
            var folder = Folder(server.Kind);
            if (folder is null) return;
            List<ExtensionFileEntity> rows;
            await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
                rows = await db.ExtensionFiles.AsNoTracking()
                    .Where(x => x.ServerId == serverId && x.Folder == folder && x.ProjectId != null)
                    .ToListAsync(cancellationToken);
            var now = _clock.GetUtcNow();
            rows = rows.Where(x => NeedsDescription(x, now)).ToList();
            if (rows.Count > 0) await DescribeProjectsAsync(serverId, rows, cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger?.LogInformation(exception, "Could not describe installed extensions for server {ServerId}", serverId);
        }
    }

    /// <summary>The longest icon address the index stores (the column's limit).</summary>
    internal const int MaximumIconUrlLength = 512;

    /// <summary>
    /// Only an absolute HTTPS address is shown as an image; anything else falls back to the default
    /// icon. The canonical form is what is stored, so it must fit the column too.
    /// </summary>
    internal static string? SafeIconUrl(string? value) =>
        value is { Length: > 0 and <= MaximumIconUrlLength } &&
        Uri.TryCreate(value, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps &&
        string.IsNullOrEmpty(uri.UserInfo) &&
        uri.AbsoluteUri is { Length: <= MaximumIconUrlLength } canonical
            ? canonical
            : null;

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
            if (due.Count > 0 && LoaderTiers(server.Kind) is { } tiers)
            {
                var platforms = ModrinthService.JarPlatforms(server.Kind);
                // The offered version per content hash, and whether it came from the server's own platform.
                var latest = new Dictionary<string, (ModrinthVersion Version, bool Preferred)>(StringComparer.OrdinalIgnoreCase);
                // A project's exclusive-tier versions, read at most once per refresh.
                var projectVersions = new Dictionary<string, IReadOnlyList<ModrinthVersion>>(StringComparer.Ordinal);
                // Group by the channel list's contents; each row's array is a new instance.
                foreach (var group in due.GroupBy(x => string.Join(',', VersionTypes(x.VersionType)), StringComparer.Ordinal))
                {
                    // Ask for the server's own platform first, as the catalog does. On Paper the
                    // Paper tier is exclusive: any installable Paper build for the Minecraft version
                    // and channel settles the file, offered only when it is an update or the Paper
                    // build of the installed release, so Spigot is never asked for it, even for a
                    // newer release. The update endpoint answers with the newest Paper version only;
                    // when that one cannot be installed (a ZIP, say), the project's Paper versions
                    // are read to find an older installable one before falling through. Only a file
                    // with no such Paper build falls through, and the later tiers keep falling
                    // through when they have nothing newer.
                    var rowsByHash = group
                        .GroupBy(x => x.Sha512, StringComparer.OrdinalIgnoreCase)
                        .ToDictionary(x => x.Key, x => x.First(), StringComparer.OrdinalIgnoreCase);
                    var pending = rowsByHash.Keys.ToList();
                    for (var tier = 0; tier < tiers.Length; tier++)
                    {
                        var loaders = tiers[tier];
                        var preferred = tier == 0 && tiers.Length > 1;
                        var exclusive = preferred && ExclusiveFirstTier(server.Kind);
                        if (pending.Count == 0) break;
                        var answered = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                        // Files the update endpoint answered without an installable version of this tier.
                        var unusable = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                        // Records an installable candidate of this tier for a file; false when it neither
                        // settles the file nor is offered, so the next tier is still asked.
                        bool Consider(string hash, ExtensionFileEntity asked, ModrinthVersion version)
                        {
                            // A Paper build settles the file whether or not it is offered.
                            var settled = exclusive;
                            if (IsInstalledVersion(asked, version))
                            {
                                // The installed version is this platform's newest: nothing to offer,
                                // unless the installed file is another platform's build of it.
                                if (IsBuildCorrection(asked, version, platforms)) latest[hash] = (version, preferred);
                                return true;
                            }
                            if (!IsOffer(asked, version, preferred, platforms)) return settled;
                            latest[hash] = (version, preferred);
                            return true;
                        }

                        foreach (var chunk in pending.Chunk(100))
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
                            var usable = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                            foreach (var (hash, version) in HashVersionMap(json, "update metadata"))
                            {
                                if (!rowsByHash.TryGetValue(hash, out var asked) ||
                                    !IsInstallableCandidate(server, asked, version, loaders, platforms)) continue;
                                usable.Add(hash);
                                if (Consider(hash, asked, version)) answered.Add(hash);
                            }
                            // An answer that is present but unusable (another project, no JAR, malformed)
                            // does not prove the tier has no build; a missing answer does.
                            if (exclusive)
                                foreach (var item in json.RootElement.EnumerateObject())
                                    if (rowsByHash.ContainsKey(item.Name) && !usable.Contains(item.Name))
                                        unusable.Add(item.Name);
                        }
                        foreach (var hash in unusable)
                        {
                            var asked = rowsByHash[hash];
                            if (asked.ProjectId is not { Length: > 0 } projectId) continue;
                            if (!projectVersions.TryGetValue(projectId, out var versions))
                                projectVersions[projectId] = versions =
                                    await ProjectTierVersionsAsync(server, projectId, loaders, cancellationToken);
                            // The project's newest installable build of this tier for the file's channel.
                            if (versions.FirstOrDefault(x => IsInstallableCandidate(server, asked, x, loaders, platforms)) is { } version &&
                                Consider(hash, asked, version))
                                answered.Add(hash);
                        }
                        pending.RemoveAll(answered.Contains);
                    }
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
                    if (latest.TryGetValue(row.Sha512, out var offer) && IsOffer(row, offer.Version, offer.Preferred, platforms))
                    {
                        var candidate = offer.Version;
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
            // A replaced file's project keeps its icon, so a reinstall or update shows it at once.
            var projects = await db.ExtensionFiles.AsNoTracking()
                .Where(x => x.ServerId == serverId && x.Folder == folder && x.ProjectCheckedAt != null)
                .Select(x => new { x.ProjectId, x.ProjectIconUrl, x.ProjectCheckedAt })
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
                var project = projects.FirstOrDefault(x => x.ProjectId == row.ProjectId);
                if (project is not null)
                {
                    row.ProjectIconUrl = project.ProjectIconUrl;
                    row.ProjectCheckedAt = project.ProjectCheckedAt;
                }
                db.ExtensionFiles.Add(row);
            }
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger?.LogWarning(exception, "Could not record installed extension files for server {ServerId}; the next scan will index them", serverId);
        }
    }

    /// <summary>
    /// Records content found on disk that the index did not know about, for a file whose size and
    /// modification time did not change. The file loses its cached identity and is identified again.
    /// </summary>
    public async Task RecordChangedAsync(
        Guid serverId, string folder, string fileName, string sha512, CancellationToken cancellationToken)
    {
        try
        {
            using var _ = await _indexLock.AcquireAsync(serverId, cancellationToken);
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var row = await db.ExtensionFiles.SingleOrDefaultAsync(
                x => x.ServerId == serverId && x.Folder == folder && x.FileName == fileName, cancellationToken);
            if (row is null || row.Sha512.Equals(sha512, StringComparison.OrdinalIgnoreCase)) return;
            row.Sha512 = sha512.ToLowerInvariant();
            row.IndexedAt = _clock.GetUtcNow();
            ClearIdentity(row);
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            logger?.LogWarning(exception, "Could not record changed content of {FileName} for server {ServerId}", fileName, serverId);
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
                row.LatestVersionName, row.LatestPublishedAt, row.SeenVersionId == row.LatestVersionId))
        {
            IconUrl = row.ProjectId is null ? null : row.ProjectIconUrl
        };
    }

    /// <summary>
    /// What an update check filters by: the loaders and, except for Velocity, the Minecraft version.
    /// A cached result applies only while the server still matches it.
    /// </summary>
    internal static string? CompatibilityKey(ServerEntity server) =>
        LoaderTiers(server.Kind) is { } tiers
            ? $"{string.Join('>', tiers.Select((x, i) => string.Join(',', x) + (i == 0 && tiers.Length > 1 && ExclusiveFirstTier(server.Kind) ? "!" : "")))}|{(server.Kind == ServerKind.Velocity ? "" : server.Version)}"
            : null;

    /// <summary>
    /// A project's versions for the given loaders on the server's Minecraft version, newest first.
    /// Malformed entries and those without a version or project ID are skipped; the caller filters
    /// by project, channel and installable JAR.
    /// </summary>
    private async Task<IReadOnlyList<ModrinthVersion>> ProjectTierVersionsAsync(
        ServerEntity server, string projectId, IReadOnlyCollection<string> loaders, CancellationToken cancellationToken)
    {
        var query = $"loaders={Uri.EscapeDataString(JsonSerializer.Serialize(loaders))}&include_changelog=false";
        if (server.Kind != ServerKind.Velocity)
            query = $"game_versions={Uri.EscapeDataString(JsonSerializer.Serialize(new[] { server.Version }))}&{query}";
        using var json = await http.JsonAsync(
            new Uri($"https://api.modrinth.com/v2/project/{Uri.EscapeDataString(projectId)}/version?{query}"),
            cancellationToken, DownloadPolicy.Modrinth);
        if (json.RootElement.ValueKind != JsonValueKind.Array)
            throw new PanelException(502, "UPSTREAM_UNAVAILABLE", "Modrinth returned unexpected project versions.");
        var result = new List<ModrinthVersion>();
        foreach (var item in json.RootElement.EnumerateArray())
            if (TryParseVersion(item) is { } version) result.Add(version);
        return result.OrderByDescending(x => x.PublishedAt).ToList();
    }

    /// <summary>
    /// Whether the first loader tier, when it has an installable build, rules out every later one
    /// (marked "!" in the compatibility key). On Paper a project's Paper build always wins over its
    /// Spigot, Bukkit or Purpur builds, even an older one; it is then simply not an update.
    /// </summary>
    internal static bool ExclusiveFirstTier(ServerKind kind) => kind == ServerKind.Paper;

    /// <summary>
    /// Whether an update answer is usable at all: it belongs to the asked file's project, carries a
    /// loader of the tier asked for, matches the server's Minecraft version (except on Velocity) and
    /// the installed channel, and has a JAR the installer would download. Anything else is ignored,
    /// so it neither is offered nor stops a fallback to the next tier.
    /// </summary>
    internal static bool IsInstallableCandidate(
        ServerEntity server, ExtensionFileEntity row, ModrinthVersion candidate,
        IReadOnlyCollection<string> loaders, IReadOnlyList<string> platforms) =>
        candidate.ProjectId.Equals(row.ProjectId, StringComparison.Ordinal) &&
        candidate.Loaders.Any(x => loaders.Contains(x, StringComparer.OrdinalIgnoreCase)) &&
        (server.Kind == ServerKind.Velocity || candidate.GameVersions.Contains(server.Version, StringComparer.Ordinal)) &&
        (VersionTypes(row.VersionType) is not { Length: > 0 } types ||
         types.Contains(candidate.Type, StringComparer.OrdinalIgnoreCase)) &&
        ModrinthService.PreferredJar(candidate.Files, platforms) is not null;

    /// <summary>
    /// The loaders an update check asks for, most preferred first, in the order automatic dependency
    /// selection uses (<see cref="ModrinthService.PluginLoaderPreference"/>): Paper prefers Paper builds,
    /// then Spigot and Bukkit builds it runs unchanged, then Purpur builds. The order is part of the
    /// compatibility key, so results recorded under another preference are checked again at once.
    /// </summary>
    internal static string[][]? LoaderTiers(ServerKind kind) => kind switch
    {
        ServerKind.Paper => ModrinthService.PluginLoaderPreference(kind).Select(x => new[] { x }).ToArray(),
        _ => Loaders(kind) is { } loaders ? [loaders] : null
    };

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

    private static bool IsInstalledVersion(ExtensionFileEntity row, ModrinthVersion candidate) =>
        candidate.Id == row.VersionId ||
        candidate.Files.Any(x => x.Sha512.Equals(row.Sha512, StringComparison.OrdinalIgnoreCase));

    /// <summary>
    /// Whether a check result is offered: a newer release, or, from the server's own platform only,
    /// that platform's build of the release already installed. Release numbers are the evidence; a
    /// Paper build of 1.2 corrects an installed Spigot 1.2 even when it was published first, while an
    /// older Paper release is never offered over a newer build for another platform.
    /// On a server that chooses among platform builds (<paramref name="platforms"/>, Paper), a release
    /// whose number is plainly lower than the installed one (1.1 against 1.2) is never an update, even
    /// when it was published later; numbers that do not compare that way keep the date rule. The
    /// installed version's own build for the preferred platform is offered when the installed file is
    /// clearly another platform's build of it (<see cref="IsBuildCorrection"/>).
    /// </summary>
    internal static bool IsOffer(
        ExtensionFileEntity row, ModrinthVersion candidate, bool preferredPlatform, IReadOnlyList<string> platforms) =>
        IsUpdate(row, candidate) &&
        !(platforms.Count > 0 && CompareReleaseNumbers(candidate.Number, row.VersionNumber) < 0) ||
        preferredPlatform && IsPlatformCorrection(row, candidate) ||
        IsBuildCorrection(row, candidate, platforms);

    /// <summary>
    /// Whether the installed file is the wrong build of its own version: the version ships one JAR per
    /// platform, the installed bytes are one of them, and the build the installer now picks names the
    /// server's own platform while the installed one does not (plugin-spigot.jar installed from a
    /// version that also ships plugin-paper.jar). Once the preferred build is installed it no longer applies.
    /// </summary>
    internal static bool IsBuildCorrection(ExtensionFileEntity row, ModrinthVersion candidate, IReadOnlyList<string> platforms) =>
        platforms.Count > 0 && candidate.Id == row.VersionId && candidate.ProjectId == row.ProjectId &&
        candidate.Files.FirstOrDefault(x => x.Sha512.Equals(row.Sha512, StringComparison.OrdinalIgnoreCase)) is { } installed &&
        ModrinthService.PreferredJar(candidate.Files, platforms) is { } preferred &&
        !preferred.Sha512.Equals(row.Sha512, StringComparison.OrdinalIgnoreCase) &&
        ModrinthService.NamesPlatform(preferred.FileName, platforms[0]) &&
        !ModrinthService.NamesPlatform(installed.FileName, platforms[0]);

    /// <summary>
    /// Compares release numbers made only of dot-separated integers (an optional leading "v"), so
    /// 1.10 is above 1.9; null when either is not such a number.
    /// </summary>
    internal static int? CompareReleaseNumbers(string? left, string? right)
    {
        static int[]? Parse(string? value)
        {
            if (string.IsNullOrWhiteSpace(value)) return null;
            var text = value.Trim();
            if (text.StartsWith('v') || text.StartsWith('V')) text = text[1..];
            var parts = text.Split('.');
            var numbers = new int[parts.Length];
            for (var i = 0; i < parts.Length; i++)
                if (parts[i].Length is 0 or > 9 || !parts[i].All(char.IsAsciiDigit) || !int.TryParse(parts[i], out numbers[i]))
                    return null;
            return numbers;
        }
        if (Parse(left) is not { } a || Parse(right) is not { } b) return null;
        for (var i = 0; i < Math.Max(a.Length, b.Length); i++)
        {
            var difference = (i < a.Length ? a[i] : 0).CompareTo(i < b.Length ? b[i] : 0);
            if (difference != 0) return difference;
        }
        return 0;
    }

    /// <summary>Another build of the installed release: same project and release number, other version and bytes.</summary>
    internal static bool IsPlatformCorrection(ExtensionFileEntity row, ModrinthVersion candidate) =>
        candidate.ProjectId == row.ProjectId &&
        !IsInstalledVersion(row, candidate) &&
        row.VersionNumber is { Length: > 0 } installed &&
        candidate.Number.Equals(installed, StringComparison.Ordinal) &&
        candidate.Files.Any(x => x.FileName.EndsWith(".jar", StringComparison.OrdinalIgnoreCase));

    internal static bool IsUpdate(ExtensionFileEntity row, ModrinthVersion candidate) =>
        candidate.ProjectId == row.ProjectId &&
        candidate.Id != row.VersionId &&
        // One file can belong to several versions; the same bytes are never an update.
        !candidate.Files.Any(x => x.Sha512.Equals(row.Sha512, StringComparison.OrdinalIgnoreCase)) &&
        candidate.Files.Any(x => x.FileName.EndsWith(".jar", StringComparison.OrdinalIgnoreCase)) &&
        (row.VersionPublishedAt is null || candidate.PublishedAt > row.VersionPublishedAt);

    /// <summary>
    /// A project's icon is read once and again after <see cref="ProjectRefreshInterval"/>, so changed
    /// art, or art added to a project that had none, replaces the cached answer.
    /// </summary>
    private static bool NeedsDescription(ExtensionFileEntity row, DateTimeOffset now) =>
        row.ProjectCheckedAt is null || now - row.ProjectCheckedAt.Value >= ProjectRefreshInterval;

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
            if (TryParseVersion(item.Value) is { } version) result.Add((item.Name, version));
        return result;
    }

    /// <summary>A Modrinth version object, or null when it is malformed or lacks a version or project ID.</summary>
    private static ModrinthVersion? TryParseVersion(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object) return null;
        ModrinthVersion version;
        try { version = ModrinthService.ParseVersion(value); }
        catch (Exception exception) when (exception is KeyNotFoundException or InvalidOperationException or FormatException or UriFormatException)
        {
            return null;
        }
        return version.Id.Length == 0 || version.ProjectId.Length == 0 ? null : version;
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
        target.ProjectIconUrl = source.ProjectIconUrl;
        target.ProjectCheckedAt = source.ProjectCheckedAt;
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
        row.ProjectIconUrl = null;
        row.ProjectCheckedAt = null;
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
