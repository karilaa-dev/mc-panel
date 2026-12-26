using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed record ModrinthFile(
    Uri Url, string FileName, long Size, string Sha1, string Sha512, bool Primary);
public sealed record ModrinthVersion(
    string Id, string ProjectId, string Name, string Number, string Type,
    DateTimeOffset PublishedAt, IReadOnlyList<string> GameVersions,
    IReadOnlyList<string> Loaders, IReadOnlyList<ModrinthFile> Files,
    IReadOnlyList<ModrinthDependencyDto> Dependencies);
public sealed record InstalledModrinthArtifact(
    string ProjectId, string VersionId, string VersionNumber, string FileName, DateTimeOffset? PublishedAt = null,
    string? Sha512 = null);

public sealed class ModrinthService(
    ValidatedDownloadClient http,
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    ExtensionIndexService? index = null)
{
    private readonly ExtensionIndexService _index = index ?? new ExtensionIndexService(http, paths, stateFactory);
    internal ExtensionIndexService Index => _index;

    private static readonly HashSet<string> SupportedModLoaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "fabric", "forge", "neoforge"
    };
    private static readonly HashSet<string> SupportedPluginLoaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "paper", "purpur", "spigot", "bukkit"
    };
    private static readonly HashSet<string> VelocityPluginLoaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "velocity"
    };
    private static readonly HashSet<string> SupportedPackLoaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "fabric", "forge", "neoforge", "minecraft"
    };

    public async Task<ModrinthSearchDto> SearchAsync(
        string projectType, string? query, int offset, int? requestedLimit, Guid? serverId,
        string? gameVersion, string? loader,
        CancellationToken cancellationToken)
    {
        projectType = projectType?.Trim().ToLowerInvariant() ?? "";
        if (projectType is not ("mod" or "modpack" or "plugin"))
            throw PanelProblems.Validation("Project type must be 'mod', 'modpack', or 'plugin'.");
        offset = Math.Max(0, offset);
        var limit = requestedLimit ?? 20;
        if (limit is < 1 or > 100) throw PanelProblems.Validation("The Modrinth page size must be between 1 and 100.");
        var facets = new List<string[]>
        {
            new[] { projectType == "plugin" ? "all_project_types:plugin" : $"project_type:{projectType}" }
        };
        if (projectType is "mod" or "plugin")
        {
            if (!serverId.HasValue) throw PanelProblems.Validation($"A server is required when searching for {projectType}s.");
            var server = await ServerAsync(serverId.Value, cancellationToken);
            var defaultLoader = projectType == "mod"
                ? Loader(server.Kind) ?? throw PanelProblems.Validation("Modrinth mod browsing is only available for Fabric, Forge, and NeoForge servers.")
                : PluginLoader(server.Kind) ?? throw PanelProblems.Validation("Modrinth plugin browsing is only available for Paper and Velocity servers.");
            // Velocity's own version is not a Minecraft version, so its plugins are only filtered by game version on request.
            var selectedVersion = GameVersionFilter(server, gameVersion);
            var selectedLoader = FilterValue(loader, defaultLoader, "loader").ToLowerInvariant();
            var supported = projectType == "mod" ? SupportedModLoaders : PluginLoaders(server.Kind);
            if (!supported.Contains(selectedLoader))
                throw PanelProblems.Validation($"The selected Modrinth {projectType} loader is unsupported.");
            if (selectedVersion is not null) facets.Add(new[] { $"versions:{selectedVersion}" });
            facets.Add(new[] { $"categories:{selectedLoader}" });
            facets.Add(new[] { "server_side!=unsupported" });
        }
        var url = $"https://api.modrinth.com/v2/search?query={Uri.EscapeDataString(query?.Trim() ?? "")}" +
                  $"&facets={Uri.EscapeDataString(JsonSerializer.Serialize(facets))}&index=downloads&offset={offset}&limit={limit}";
        using var json = await http.JsonAsync(new Uri(url), cancellationToken, DownloadPolicy.Modrinth);
        var root = json.RootElement;
        var projects = new List<ModrinthProjectDto>();
        foreach (var hit in root.GetProperty("hits").EnumerateArray())
        {
            var categories = Strings(hit, "categories");
            if (projectType == "modpack" && categories.Count > 0 &&
                !categories.Any(x => SupportedPackLoaders.Contains(x))) continue;
            projects.Add(new(
                String(hit, "project_id"), String(hit, "slug"), String(hit, "title"),
                String(hit, "description"), projectType,
                String(hit, "author"), NullableString(hit, "icon_url"),
                hit.TryGetProperty("downloads", out var downloads) ? downloads.GetInt64() : 0,
                Strings(hit, "versions"), categories, NullableString(hit, "featured_gallery"),
                hit.TryGetProperty("follows", out var follows) ? follows.GetInt64() : 0,
                NullableDateTimeOffset(hit, "date_modified")));
        }
        return new(projects, root.GetProperty("offset").GetInt32(),
            root.GetProperty("limit").GetInt32(), root.GetProperty("total_hits").GetInt32());
    }

    public async Task<IReadOnlyList<ModrinthVersionDto>> VersionsAsync(
        string projectId, Guid? serverId, string? projectType, string? gameVersion,
        string? loader, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(projectId)) throw PanelProblems.Validation("A Modrinth project is required.");
        string suffix;
        ServerEntity? server = null;
        IReadOnlyList<string> platforms = [];
        if (serverId.HasValue)
        {
            server = await ServerAsync(serverId.Value, cancellationToken);
            projectType = string.IsNullOrWhiteSpace(projectType) ? "mod" : projectType.Trim().ToLowerInvariant();
            if (projectType is not ("mod" or "plugin"))
                throw PanelProblems.Validation("Server-filtered versions must be for mods or plugins.");
            var defaultLoader = projectType == "mod"
                ? Loader(server.Kind) ?? throw PanelProblems.Validation("This server does not support mods.")
                : PluginLoader(server.Kind) ?? throw PanelProblems.Validation("This server does not support plugins.");
            var selectedVersion = GameVersionFilter(server, gameVersion);
            var selectedLoader = FilterValue(loader, defaultLoader, "loader").ToLowerInvariant();
            var supported = projectType == "mod" ? SupportedModLoaders : PluginLoaders(server.Kind);
            if (!supported.Contains(selectedLoader))
                throw PanelProblems.Validation($"The selected Modrinth {projectType} loader is unsupported.");
            // Show the file the installer downloads, whatever loader the list is filtered by.
            if (projectType == "plugin") platforms = JarPlatforms(server.Kind);
            suffix = (selectedVersion is null ? "?" : $"?game_versions={Uri.EscapeDataString(JsonSerializer.Serialize(new[] { selectedVersion }))}&") +
                     $"loaders={Uri.EscapeDataString(JsonSerializer.Serialize(new[] { selectedLoader }))}&include_changelog=false";
        }
        else suffix = "?include_changelog=false";
        var uri = new Uri($"https://api.modrinth.com/v2/project/{Uri.EscapeDataString(projectId.Trim())}/version{suffix}");
        using var json = await http.JsonAsync(uri, cancellationToken, DownloadPolicy.Modrinth);
        var versions = json.RootElement.EnumerateArray().Select(ParseVersion)
            .Where(x => server is not null || x.Loaders.Count == 0 || x.Loaders.Any(y => SupportedPackLoaders.Contains(y)))
            .OrderByDescending(x => x.PublishedAt)
            .ToList();
        var results = (await EnrichRequiredDependenciesAsync(versions, cancellationToken))
            .Select(x => ToDto(x, platforms)).ToList();
        if (server is not null)
        {
            var installed = await InstalledArtifactsAsync(
                server.Id, projectType == "plugin", cancellationToken);
            return AttachInstalledVersions(results, installed);
        }
        return results;
    }

    public async Task<ModrinthVersion> VersionAsync(string versionId, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(versionId)) throw PanelProblems.Validation("A Modrinth version is required.");
        using var json = await http.JsonAsync(
            new Uri($"https://api.modrinth.com/v2/version/{Uri.EscapeDataString(versionId.Trim())}"),
            cancellationToken, DownloadPolicy.Modrinth);
        return ParseVersion(json.RootElement);
    }

    public Task<(ServerEntity Server, ModrinthVersion Version, ModrinthFile File)> ResolveModAsync(
        Guid serverId, string projectId, string versionId, CancellationToken cancellationToken) =>
        ResolveExtensionAsync(serverId, projectId, versionId, plugin: false, cancellationToken);

    public Task<(ServerEntity Server, ModrinthVersion Version, ModrinthFile File)> ResolvePluginAsync(
        Guid serverId, string projectId, string versionId, CancellationToken cancellationToken) =>
        ResolveExtensionAsync(serverId, projectId, versionId, plugin: true, cancellationToken);

    private async Task<(ServerEntity Server, ModrinthVersion Version, ModrinthFile File)> ResolveExtensionAsync(
        Guid serverId, string projectId, string versionId, bool plugin, CancellationToken cancellationToken)
    {
        var server = await ServerAsync(serverId, cancellationToken);
        if ((plugin ? PluginLoader(server.Kind) : Loader(server.Kind)) is null)
            throw PanelProblems.Validation($"This server does not support Modrinth {(plugin ? "plugins" : "mods")}.");
        var version = await VersionAsync(versionId, cancellationToken);
        if (!version.ProjectId.Equals(projectId, StringComparison.Ordinal) || !Compatible(server, version, plugin))
        {
            var target = !plugin ? "this server" : server.Kind == ServerKind.Velocity ? "this Velocity proxy" : "this Paper server";
            var published = string.Join(", ", version.Loaders.Take(6));
            var game = server.Kind == ServerKind.Velocity ? "" : $" for Minecraft {server.Version}";
            throw PanelProblems.Validation($"The selected Modrinth version is not compatible with {target}. Choose a {server.Kind} build{game}. Published loaders include {published}.");
        }
        return (server, version, InstallableJar(version, plugin ? JarPlatforms(server.Kind) : []));
    }

    /// <summary>The Modrinth projects a version requires, including those it names only by version.</summary>
    public async Task<IReadOnlyList<string>> RequiredDependencyProjectIdsAsync(
        ModrinthVersion version, CancellationToken cancellationToken)
    {
        var enriched = (await EnrichRequiredDependenciesAsync([version], cancellationToken)).Single();
        return enriched.Dependencies
            .Where(x => x.Type.Equals("required", StringComparison.OrdinalIgnoreCase) &&
                        !string.IsNullOrWhiteSpace(x.ProjectId) &&
                        !x.ProjectId.Equals(version.ProjectId, StringComparison.Ordinal))
            .Select(x => x.ProjectId!)
            .Distinct(StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>
    /// The version picked automatically for a project, as the catalog lists it: the newest version for
    /// the server's own platform, and only when there is none, the newest for a platform it also runs,
    /// in <see cref="PluginLoaderPreference"/> order. A Paper server takes a Spigot build only when the
    /// project publishes no installable Paper build for its Minecraft version; a Paper build always
    /// wins, however much newer a Spigot build is. Only a version of the requested project, for the
    /// loader and Minecraft version asked, with a JAR to install counts.
    /// </summary>
    public async Task<ModrinthVersionDto?> PreferredVersionAsync(
        string projectId, Guid serverId, bool plugin, CancellationToken cancellationToken)
    {
        var server = await ServerAsync(serverId, cancellationToken);
        var loaders = plugin ? PluginLoaderPreference(server.Kind) : Loader(server.Kind) is { } loader ? [loader] : [];
        foreach (var candidate in loaders)
        {
            var versions = await VersionsAsync(
                projectId, serverId, plugin ? "plugin" : "mod", null, candidate, cancellationToken);
            if (versions.FirstOrDefault(x => IsInstallableChoice(server, projectId, candidate, x)) is { } preferred)
                return preferred;
        }
        return null;
    }

    private static bool IsInstallableChoice(ServerEntity server, string projectId, string loader, ModrinthVersionDto version) =>
        version.ProjectId.Equals(projectId, StringComparison.Ordinal) &&
        version.Loaders.Contains(loader, StringComparer.OrdinalIgnoreCase) &&
        (server.Kind == ServerKind.Velocity || version.GameVersions.Contains(server.Version, StringComparer.Ordinal)) &&
        version.FileSha512 is { Length: > 0 };

    /// <summary>The plugin loaders a server runs, its own platform first.</summary>
    internal static IReadOnlyList<string> PluginLoaderPreference(ServerKind kind) => kind switch
    {
        ServerKind.Paper => ["paper", "spigot", "bukkit", "purpur"],
        ServerKind.Velocity => ["velocity"],
        _ => []
    };

    /// <summary>
    /// Whether a version runs on the server's current software: its loader and, except on Velocity,
    /// its Minecraft version. Checked when resolving and again under the server lock before activation.
    /// </summary>
    internal static bool Compatible(ServerEntity server, ModrinthVersion version, bool plugin)
    {
        if (plugin)
            return PluginLoader(server.Kind) is not null &&
                   (server.Kind == ServerKind.Velocity || version.GameVersions.Contains(server.Version, StringComparer.Ordinal)) &&
                   version.Loaders.Any(PluginLoaders(server.Kind).Contains);
        return Loader(server.Kind) is { } loader &&
               version.GameVersions.Contains(server.Version, StringComparer.Ordinal) &&
               version.Loaders.Contains(loader, StringComparer.OrdinalIgnoreCase);
    }

    internal static PanelException AlreadyInstalledConflict(
        string artifact, string requestedName, IReadOnlyList<InstalledModrinthArtifact> installed)
    {
        var versions = string.Join(", ", installed.Select(x => $"{x.VersionNumber} ({x.FileName})"));
        return PanelProblems.Conflict(
            "PROJECT_ALREADY_INSTALLED",
            $"{requestedName} is already installed as {versions}. Remove the existing {artifact} before installing a different version.");
    }

    /// <summary>
    /// Resolves the selected required dependencies and theirs. With <paramref name="keepInstalled"/>
    /// an installed project satisfies a dependency that names no version and is not walked further;
    /// one that names a different version than the installed one is rejected, never replaced.
    /// </summary>
    public async Task<IReadOnlyList<(ModrinthVersion Version, ModrinthFile File)>> ResolveDependenciesAsync(
        Guid serverId,
        ModrinthVersion parent,
        IReadOnlyCollection<string>? selectedProjectIds,
        bool plugin,
        CancellationToken cancellationToken,
        IReadOnlyList<InstalledModrinthArtifact>? keepInstalled = null,
        ICollection<(string ProjectId, string VersionId)>? retained = null,
        bool replacePinned = false, ICollection<ModrinthDependencyDto>? requirements = null)
    {
        var selected = (selectedProjectIds ?? [])
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Select(x => x.Trim())
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        if (selected.Length == 0 && requirements is null) return [];
        if (selected.Length > 100 || selected.Any(x => x.Length > 64 || x.Any(char.IsControl)))
            throw PanelProblems.Validation("The selected Modrinth dependencies are invalid.");

        var enriched = (await EnrichRequiredDependenciesAsync([parent], cancellationToken)).Single();
        void RecordRequirements(ModrinthVersion source)
        {
            if (requirements is null) return;
            foreach (var dependency in source.Dependencies.Where(d => d.Type.Equals("required", StringComparison.OrdinalIgnoreCase)))
                requirements.Add(dependency);
        }
        RecordRequirements(enriched);
        if (selected.Length == 0) return [];
        var required = enriched.Dependencies
            .Where(x => x.Type.Equals("required", StringComparison.OrdinalIgnoreCase) &&
                        !string.IsNullOrWhiteSpace(x.ProjectId))
            .GroupBy(x => x.ProjectId!, StringComparer.Ordinal)
            .ToDictionary(x => x.Key, x => x.First(), StringComparer.Ordinal);
        var unknown = selected.Where(x => !required.ContainsKey(x)).ToArray();
        if (unknown.Length > 0)
            throw PanelProblems.Validation("A selected project is not a required dependency of this Modrinth version.");

        var pending = new Queue<ModrinthDependencyDto>(
            selected.Select(projectId => required[projectId]));
        var resolved = new List<(ModrinthVersion Version, ModrinthFile File)>();
        var visitedProjects = new HashSet<string>(StringComparer.Ordinal)
        {
            parent.ProjectId
        };
        var visitedVersions = new HashSet<string>(StringComparer.Ordinal)
        {
            parent.Id
        };
        var versionByProject = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            [parent.ProjectId] = parent.Id
        };
        while (pending.TryDequeue(out var dependency))
        {
            var projectId = dependency.ProjectId!;
            if (visitedProjects.Contains(projectId))
            {
                if (!string.IsNullOrWhiteSpace(dependency.VersionId) &&
                    versionByProject.TryGetValue(projectId, out var existingVersionId) &&
                    !dependency.VersionId.Equals(existingVersionId, StringComparison.Ordinal))
                    throw PanelProblems.Validation(
                        "Required Modrinth dependencies request conflicting versions of the same project.");
                continue;
            }
            if (resolved.Count >= 100)
                throw PanelProblems.Validation("The Modrinth dependency graph is too large.");
            var installed = keepInstalled?
                .Where(x => x.ProjectId.Equals(projectId, StringComparison.Ordinal))
                .ToList();
            var pinnedElsewhere = installed is { Count: > 0 } && !string.IsNullOrWhiteSpace(dependency.VersionId) &&
                                  !installed.Any(x => x.VersionId.Equals(dependency.VersionId, StringComparison.Ordinal));
            if (pinnedElsewhere && !replacePinned)
                throw AlreadyInstalledConflict("dependency", dependency.ProjectTitle ?? projectId, installed!);
            // With replacePinned a pin to another version is resolved like a missing project; the
            // installer's plan then treats the installed copy as a conflict that only a confirmed
            // replacement resolves.
            if (installed is { Count: > 0 } && !pinnedElsewhere)
            {
                visitedProjects.Add(projectId);
                versionByProject[projectId] = string.IsNullOrWhiteSpace(dependency.VersionId)
                    ? installed[0].VersionId
                    : dependency.VersionId;
                retained?.Add((projectId, versionByProject[projectId]));
                continue;
            }

            var versionId = dependency.VersionId;
            if (string.IsNullOrWhiteSpace(versionId))
            {
                versionId = (await PreferredVersionAsync(projectId, serverId, plugin, cancellationToken))?.Id ??
                            throw PanelProblems.Validation(
                                $"{dependency.ProjectTitle ?? projectId} has no compatible version for this server.");
            }
            var item = plugin
                ? await ResolvePluginAsync(serverId, projectId, versionId, cancellationToken)
                : await ResolveModAsync(serverId, projectId, versionId, cancellationToken);
            visitedProjects.Add(item.Version.ProjectId);
            if (!visitedVersions.Add(item.Version.Id))
                throw PanelProblems.Validation(
                    "The Modrinth dependency graph contains duplicate version identifiers.");
            versionByProject[item.Version.ProjectId] = item.Version.Id;
            resolved.Add((item.Version, item.File));

            var enrichedDependency = (await EnrichRequiredDependenciesAsync(
                [item.Version], cancellationToken)).Single();
            RecordRequirements(enrichedDependency);
            foreach (var child in enrichedDependency.Dependencies.Where(
                         child => child.Type.Equals("required", StringComparison.OrdinalIgnoreCase) &&
                                  !string.IsNullOrWhiteSpace(child.ProjectId)))
                pending.Enqueue(child);
        }
        return resolved;
    }

    /// <summary>
    /// Installed files Modrinth recognizes, from the durable index. Only new or changed JARs are
    /// hashed, and only content without a cached identity is sent to Modrinth.
    /// </summary>
    public async Task<IReadOnlyList<InstalledModrinthArtifact>> InstalledArtifactsAsync(
        Guid serverId, bool plugin, CancellationToken cancellationToken, bool describeProjects = true)
    {
        var server = await ServerAsync(serverId, cancellationToken);
        if (ExtensionIndexService.Folder(server.Kind) != (plugin ? "plugins" : "mods")) return [];
        var rows = await _index.IdentifyAsync(serverId, cancellationToken, describeProjects);
        return rows
            .Where(x => x.ProjectId is not null && x.VersionId is not null)
            .Select(x => new InstalledModrinthArtifact(
                x.ProjectId!, x.VersionId!, x.VersionNumber ?? x.VersionId!, x.FileName, x.VersionPublishedAt, x.Sha512))
            .DistinctBy(x => new { x.ProjectId, x.VersionId, x.FileName })
            .ToList();
    }

    private async Task<ServerEntity> ServerAsync(Guid id, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        return await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, cancellationToken)
               ?? throw PanelProblems.NotFound("Server");
    }

    internal static string? Loader(ServerKind kind) => kind switch
    {
        ServerKind.Fabric => "fabric",
        ServerKind.Forge => "forge",
        ServerKind.NeoForge => "neoforge",
        _ => null
    };

    internal static string? PluginLoader(ServerKind kind) => kind switch
    {
        ServerKind.Paper => "paper",
        ServerKind.Velocity => "velocity",
        _ => null
    };

    private static HashSet<string> PluginLoaders(ServerKind kind) => kind == ServerKind.Velocity ? VelocityPluginLoaders : SupportedPluginLoaders;

    private static string? GameVersionFilter(ServerEntity server, string? requested) =>
        server.Kind == ServerKind.Velocity && string.IsNullOrWhiteSpace(requested)
            ? null
            : FilterValue(requested, server.Version, "Minecraft version");

    internal static ModrinthVersion ParseVersion(JsonElement value)
    {
        var files = new List<ModrinthFile>();
        foreach (var file in value.GetProperty("files").EnumerateArray())
        {
            var hashes = file.GetProperty("hashes");
            files.Add(new(
                new Uri(String(file, "url")), Path.GetFileName(String(file, "filename")),
                file.GetProperty("size").GetInt64(),
                String(hashes, "sha1"), String(hashes, "sha512"),
                file.TryGetProperty("primary", out var primary) && primary.GetBoolean()));
        }
        var dependencies = new List<ModrinthDependencyDto>();
        if (value.TryGetProperty("dependencies", out var dependencyArray))
        foreach (var dependency in dependencyArray.EnumerateArray())
            dependencies.Add(new(
                String(dependency, "dependency_type"),
                NullableString(dependency, "project_id"),
                NullableString(dependency, "version_id"),
                NullableString(dependency, "file_name"),
                null,
                null,
                []));
        return new(
            String(value, "id"), String(value, "project_id"), String(value, "name"),
            String(value, "version_number"), String(value, "version_type"),
            value.GetProperty("date_published").GetDateTimeOffset(),
            Strings(value, "game_versions"), Strings(value, "loaders"), files, dependencies);
    }

    private static ModrinthVersionDto ToDto(ModrinthVersion version, IReadOnlyList<string> platforms)
    {
        var file = (platforms.Count == 0 ? null : PreferredJar(version.Files, platforms))
                   ?? version.Files.FirstOrDefault(x => x.Primary) ?? version.Files.FirstOrDefault();
        return new(
            version.Id, version.ProjectId, version.Name, version.Number, version.Type,
            version.PublishedAt, version.GameVersions, version.Loaders,
            file?.FileName ?? "", file?.Size ?? 0, version.Dependencies)
        {
            // The bytes the installer downloads, which an install's confirmation of the project's copies names.
            FileSha512 = PreferredJar(version.Files, platforms)?.Sha512
        };
    }

    private async Task<IReadOnlyList<ModrinthVersion>> EnrichRequiredDependenciesAsync(
        IReadOnlyList<ModrinthVersion> versions,
        CancellationToken cancellationToken)
    {
        var required = versions.SelectMany(x => x.Dependencies)
            .Where(x => x.Type.Equals("required", StringComparison.OrdinalIgnoreCase))
            .ToList();
        if (required.Count == 0) return versions;

        var projectIdByVersion = new Dictionary<string, string>(StringComparer.Ordinal);
        var unresolvedVersionIds = required
            .Where(x => string.IsNullOrWhiteSpace(x.ProjectId) && !string.IsNullOrWhiteSpace(x.VersionId))
            .Select(x => x.VersionId!)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        foreach (var ids in unresolvedVersionIds.Chunk(100))
        {
            using var versionJson = await http.JsonAsync(
                BatchUri("versions", ids), cancellationToken, DownloadPolicy.Modrinth);
            foreach (var version in versionJson.RootElement.EnumerateArray())
            {
                var id = String(version, "id");
                var dependencyProjectId = String(version, "project_id");
                if (id.Length > 0 && dependencyProjectId.Length > 0)
                    projectIdByVersion[id] = dependencyProjectId;
            }
        }

        var projectIds = required
            .Select(x => x.ProjectId ??
                         (x.VersionId is not null && projectIdByVersion.TryGetValue(x.VersionId, out var resolved)
                             ? resolved
                             : null))
            .Where(x => !string.IsNullOrWhiteSpace(x))
            .Select(x => x!)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        var projectTitles = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var ids in projectIds.Chunk(100))
        {
            using var projectJson = await http.JsonAsync(
                BatchUri("projects", ids), cancellationToken, DownloadPolicy.Modrinth);
            foreach (var project in projectJson.RootElement.EnumerateArray())
            {
                var id = String(project, "id");
                var title = String(project, "title");
                if (id.Length > 0 && title.Length > 0) projectTitles[id] = title;
            }
        }

        return versions.Select(version => version with
        {
            Dependencies = version.Dependencies.Select(dependency =>
            {
                var dependencyProjectId = dependency.ProjectId ??
                    (dependency.VersionId is not null &&
                     projectIdByVersion.TryGetValue(dependency.VersionId, out var resolved)
                        ? resolved
                        : null);
                projectTitles.TryGetValue(dependencyProjectId ?? "", out var title);
                return dependency with
                {
                    ProjectId = dependencyProjectId,
                    ProjectTitle = title,
                    ProjectUrl = dependencyProjectId is null
                        ? null
                        : $"https://modrinth.com/project/{Uri.EscapeDataString(dependencyProjectId)}"
                };
            }).ToList()
        }).ToList();
    }

    private static List<ModrinthVersionDto> AttachInstalledVersions(
        IReadOnlyList<ModrinthVersionDto> versions,
        IReadOnlyList<InstalledModrinthArtifact> installed)
    {
        var byProject = installed
            .GroupBy(x => x.ProjectId, StringComparer.Ordinal)
            .ToDictionary(
                group => group.Key,
                group => (IReadOnlyList<InstalledModrinthVersionDto>)group
                    .Select(x => new InstalledModrinthVersionDto(
                        x.VersionId, x.VersionNumber, x.FileName, x.PublishedAt, x.Sha512))
                    .ToList(),
                StringComparer.Ordinal);
        return versions.Select(version => version with
        {
            InstalledVersions = byProject.GetValueOrDefault(version.ProjectId) ?? [],
            Dependencies = version.Dependencies.Select(dependency => dependency with
            {
                InstalledVersions = dependency.ProjectId is not null &&
                                    byProject.TryGetValue(dependency.ProjectId, out var matches)
                    ? matches
                    : []
            }).ToList()
        }).ToList();
    }

    private static Uri BatchUri(string resource, IReadOnlyCollection<string> ids) =>
        new($"https://api.modrinth.com/v2/{resource}?ids=" +
            Uri.EscapeDataString(JsonSerializer.Serialize(ids)));

    private static string String(JsonElement value, string property) =>
        value.TryGetProperty(property, out var item) && item.ValueKind == JsonValueKind.String
            ? item.GetString() ?? "" : "";

    private static string? NullableString(JsonElement value, string property) =>
        value.TryGetProperty(property, out var item) && item.ValueKind == JsonValueKind.String
            ? item.GetString() : null;

    private static DateTimeOffset? NullableDateTimeOffset(JsonElement value, string property) =>
        value.TryGetProperty(property, out var item) && item.ValueKind == JsonValueKind.String &&
        item.TryGetDateTimeOffset(out var result) ? result : null;

    private static IReadOnlyList<string> Strings(JsonElement value, string property) =>
        value.TryGetProperty(property, out var items) && items.ValueKind == JsonValueKind.Array
            ? items.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList()
            : [];

    private static string FilterValue(string? requested, string fallback, string label)
    {
        var value = string.IsNullOrWhiteSpace(requested) ? fallback : requested.Trim();
        if (value.Length > 64 || value.Any(char.IsControl))
            throw PanelProblems.Validation($"The selected {label} is invalid.");
        return value;
    }

    private static ModrinthFile InstallableJar(ModrinthVersion version, IReadOnlyList<string> platforms) =>
        PreferredJar(version.Files, platforms)
        ?? throw PanelProblems.Validation("The selected Modrinth version does not contain an installable JAR.");

    /// <summary>
    /// The platforms whose builds a server installs, most preferred first, when a version ships one
    /// JAR per platform. Only Paper chooses among them (its own builds, then Spigot and Bukkit builds
    /// it runs unchanged, then Purpur builds); every other server keeps the primary JAR.
    /// </summary>
    internal static IReadOnlyList<string> JarPlatforms(ServerKind kind) =>
        kind == ServerKind.Paper ? PluginLoaderPreference(kind) : [];

    private static readonly string[] PlatformTokens =
    [
        "paper", "purpur", "folia", "spigot", "bukkit", "velocity", "bungee", "bungeecord", "waterfall",
        "sponge", "fabric", "forge", "neoforge", "quilt"
    ];
    // Sources and javadoc JARs are never runnable; an api, dev or deobf JAR sometimes is, so it ranks
    // between them and a plain build (Motd-2.0-dev.jar beats Motd-paper-2.0-dev-sources.jar).
    private static readonly string[] SourceTokens = ["sources", "javadoc"];
    private static readonly string[] AuxiliaryTokens = ["api", "dev", "deobf"];

    /// <summary>
    /// The JAR a version installs. Without <paramref name="platforms"/> it is the primary JAR, or the
    /// first JAR. With them (a Paper server), a version that ships one build per platform names them
    /// by file (plugin-paper.jar, plugin-spigot.jar). A runnable JAR always beats a sources, javadoc,
    /// API or dev JAR, whatever platform the latter names, so plugin.jar beats plugin-paper-sources.jar,
    /// and an API or dev JAR beats a sources or javadoc JAR.
    /// Among the rest the build named for the most preferred platform wins, then a file that names no
    /// platform the server cannot run, then the primary file. So a Spigot build beats a primary
    /// Velocity build. The catalog shows the same file the installer downloads.
    /// </summary>
    internal static ModrinthFile? PreferredJar(IReadOnlyList<ModrinthFile> files, IReadOnlyList<string> platforms)
    {
        var jars = files.Where(x => x.FileName.EndsWith(".jar", StringComparison.OrdinalIgnoreCase)).ToList();
        if (platforms.Count == 0 || jars.Count <= 1) return jars.FirstOrDefault(x => x.Primary) ?? jars.FirstOrDefault();
        var foreign = PlatformTokens.Where(t => !platforms.Contains(t, StringComparer.Ordinal)).ToList();
        return jars
            .Select((file, order) => (File: file, Order: order, Tokens: FileNameTokens(file.FileName)))
            .OrderBy(x => x.Tokens.Overlaps(SourceTokens) ? 2 : x.Tokens.Overlaps(AuxiliaryTokens) ? 1 : 0)
            .ThenBy(x => platforms.Select((platform, tier) => x.Tokens.Contains(platform) ? tier : int.MaxValue).Min())
            .ThenBy(x => x.Tokens.Overlaps(foreign))
            .ThenByDescending(x => x.File.Primary)
            .ThenBy(x => x.Order)
            .First().File;
    }

    /// <summary>Whether a file name names a platform as one of its words (plugin-paper.jar names paper).</summary>
    internal static bool NamesPlatform(string fileName, string platform) => FileNameTokens(fileName).Contains(platform);

    private static HashSet<string> FileNameTokens(string fileName) =>
        Path.GetFileNameWithoutExtension(fileName)
            .ToLowerInvariant()
            .Split(['-', '_', '.', '+', ' ', '(', ')', '[', ']'], StringSplitOptions.RemoveEmptyEntries)
            .ToHashSet(StringComparer.Ordinal);

}
