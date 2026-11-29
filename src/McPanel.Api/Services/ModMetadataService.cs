using System.IO.Compression;
using System.Text;
using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Tomlyn;
using Tomlyn.Model;
using YamlDotNet.Core;
using YamlDotNet.RepresentationModel;

namespace McPanel.Api.Services;

public sealed class ModMetadataService(
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    IOptions<PanelOptions> options,
    ExtensionIndexService? index = null,
    ILogger<ModMetadataService>? logger = null)
{
    public Task<IReadOnlyList<ModFileDto>> ListAsync(Guid serverId, CancellationToken cancellationToken) =>
        ListDirectoryAsync(serverId, plugin: false, cancellationToken);

    public Task<IReadOnlyList<ModFileDto>> ListPluginsAsync(Guid serverId, CancellationToken cancellationToken) =>
        ListDirectoryAsync(serverId, plugin: true, cancellationToken);

    private async Task<IReadOnlyList<ModFileDto>> ListDirectoryAsync(
        Guid serverId, bool plugin, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
            ?? throw PanelProblems.NotFound("Server");
        if (!plugin && server.Kind is not (ServerKind.Fabric or ServerKind.Forge or ServerKind.NeoForge))
            throw PanelProblems.Validation("Mods are available only for Fabric, Forge, and NeoForge servers.");
        if (plugin && server.Kind is not (ServerKind.Paper or ServerKind.Velocity))
            throw PanelProblems.Validation("Plugins are available only for Paper and Velocity servers.");

        var root = paths.Instance(serverId);
        var directory = Path.Combine(root, plugin ? "plugins" : "mods");
        // A Velocity forwarding secret may be configured inside plugins/; never open it.
        var velocity = plugin && server.Kind == ServerKind.Velocity ? VelocityProxyService.SecretScope(root) : null;
        var files = ExtensionDirectory.VisibleJars(directory, velocity)
            .OrderBy(Path.GetFileName, StringComparer.OrdinalIgnoreCase)
            .ToList();
        var result = new List<ModFileDto>(files.Count);
        foreach (var file in files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            result.Add(plugin
                ? await ReadPluginFileAsync(file, cancellationToken, server.Kind == ServerKind.Velocity)
                : await ReadFileAsync(server.Kind, file, cancellationToken));
        }
        if (index is null) return result;
        // Attach the cached Modrinth identity and any available update. Reconciling here is local:
        // it hashes only new or changed JARs and never contacts Modrinth.
        try
        {
            var key = ExtensionIndexService.CompatibilityKey(server);
            var rows = (await index.ReconcileAsync(serverId, cancellationToken))
                .ToDictionary(x => x.FileName, StringComparer.Ordinal);
            return result
                .Select(file => rows.TryGetValue(file.FileName, out var row)
                    ? file with { Modrinth = ExtensionIndexService.Identity(row, key) }
                    : file)
                .ToList();
        }
        catch (Exception exception) when (exception is not OperationCanceledException and not PanelException)
        {
            logger?.LogWarning(exception, "Could not reconcile the extension index for server {ServerId}", serverId);
            return result;
        }
    }

    internal async Task<ModFileDto> ReadFileAsync(ServerKind kind, string path, CancellationToken cancellationToken)
    {
        var info = new FileInfo(path);
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0 || info.LinkTarget is not null)
            return Invalid(info, "Symbolic-link mod files are not scanned.");
        try
        {
            using var archive = ZipFile.OpenRead(path);
            if (archive.Entries.Count > options.Value.MaxArchiveEntries)
                return Invalid(info, "The JAR contains too many archive entries.");
            var manifest = await ReadManifestAsync(archive, cancellationToken);
            var result = await ReadMetadataAsync(kind, info, archive, manifest, cancellationToken);
            var icon = await IconEntryAsync(archive, cancellationToken);
            return result with { HasIcon = icon is not null, IconRevision = icon is null ? null : IconRevision(icon) };
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception exception) when (exception is InvalidDataException or JsonException or IOException or UnauthorizedAccessException or TomlException)
        {
            return Invalid(info, CleanMessage(exception.Message));
        }
    }

    internal async Task<ModFileDto> ReadPluginFileAsync(string path, CancellationToken cancellationToken, bool velocity = false)
    {
        var info = new FileInfo(path);
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0 || info.LinkTarget is not null)
            return Invalid(info, "Symbolic-link plugin files are not scanned.");
        try
        {
            using var archive = ZipFile.OpenRead(path);
            if (archive.Entries.Count > options.Value.MaxArchiveEntries)
                return Invalid(info, "The JAR contains too many archive entries.");
            if (velocity)
            {
                var velocityDescriptor = FindEntry(archive, "velocity-plugin.json");
                if (velocityDescriptor is null) return Unrecognized(info, "No Velocity plugin descriptor was found.");
                using var json = JsonDocument.Parse(await ReadTextAsync(velocityDescriptor, cancellationToken));
                var root = json.RootElement;
                if (root.ValueKind != JsonValueKind.Object) return Invalid(info, "velocity-plugin.json must contain a JSON object.");
                var id = JsonString(root, "id");
                return Parsed(info, velocityDescriptor.FullName, null, [new ModDeclarationDto(
                    id, JsonString(root, "name") ?? id, JsonString(root, "version"), JsonString(root, "description"), ReadJsonAuthors(root))]);
            }
            var descriptor = FindEntry(archive, "paper-plugin.yml") ?? FindEntry(archive, "plugin.yml");
            if (descriptor is null) return Unrecognized(info, "No Paper or Bukkit plugin descriptor was found.");
            var declaration = ParsePluginDescriptor(await ReadTextAsync(descriptor, cancellationToken));
            return Parsed(info, descriptor.FullName, null, [declaration]);
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception exception) when (exception is InvalidDataException or IOException or UnauthorizedAccessException or JsonException or YamlException or DecoderFallbackException)
        {
            return Invalid(info, CleanMessage(exception.Message));
        }
    }

    internal const long MaximumIconBytes = 1024 * 1024;

    /// <summary>
    /// The logo a mod JAR names in its own metadata: Fabric's <c>icon</c> (the largest size when it
    /// lists several) or a Forge or NeoForge <c>logoFile</c>. Only a PNG or JPEG entry that exists
    /// and fits the size limit counts. Unreadable metadata simply has no icon.
    /// </summary>
    internal async Task<ZipArchiveEntry?> IconEntryAsync(ZipArchive archive, CancellationToken cancellationToken)
    {
        foreach (var name in new[] { "fabric.mod.json", "quilt.mod.json", "META-INF/neoforge.mods.toml", "META-INF/mods.toml" })
        {
            var metadata = FindEntry(archive, name);
            if (metadata is null) continue;
            string? path;
            try
            {
                var text = await ReadTextAsync(metadata, cancellationToken);
                path = name.EndsWith(".json", StringComparison.Ordinal) ? JsonIconPath(text) : TomlIconPath(text);
            }
            catch (Exception exception) when (exception is InvalidDataException or JsonException or TomlException or DecoderFallbackException or IOException)
            {
                continue;
            }
            if (string.IsNullOrWhiteSpace(path)) continue;
            path = path.Replace('\\', '/').TrimStart('/');
            if (!(path.EndsWith(".png", StringComparison.OrdinalIgnoreCase) ||
                  path.EndsWith(".jpg", StringComparison.OrdinalIgnoreCase) ||
                  path.EndsWith(".jpeg", StringComparison.OrdinalIgnoreCase))) continue;
            var entry = FindEntry(archive, path);
            if (entry is { Length: > 0 and <= MaximumIconBytes }) return entry;
        }
        return null;
    }

    private static string? JsonIconPath(string text)
    {
        using var json = JsonDocument.Parse(text);
        var root = json.RootElement;
        if (root.ValueKind != JsonValueKind.Object) return null;
        // Quilt keeps its metadata under quilt_loader.metadata.
        if (root.TryGetProperty("quilt_loader", out var quilt) && quilt.ValueKind == JsonValueKind.Object &&
            quilt.TryGetProperty("metadata", out var metadata) && metadata.ValueKind == JsonValueKind.Object)
            root = metadata;
        if (!root.TryGetProperty("icon", out var icon)) return null;
        if (icon.ValueKind == JsonValueKind.String) return icon.GetString();
        if (icon.ValueKind != JsonValueKind.Object) return null;
        string? best = null;
        var bestSize = 0;
        foreach (var item in icon.EnumerateObject())
        {
            // Sizes are plain positive integers ("16", "128"); signs, spaces, separators and zero are not sizes.
            if (item.Value.ValueKind != JsonValueKind.String ||
                !int.TryParse(item.Name, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var size) ||
                size <= 0 || size <= bestSize) continue;
            best = item.Value.GetString();
            bestSize = size;
        }
        return best;
    }

    /// <summary>
    /// Changes whenever the logo's bytes do, even when the JAR keeps its name and size, so the
    /// browser never shows a cached copy of other art.
    /// </summary>
    internal static string IconRevision(ZipArchiveEntry entry) =>
        $"{entry.Crc32:x8}{entry.Length:x}";

    private static string? TomlIconPath(string text)
    {
        var model = TomlSerializer.Deserialize<TomlTable>(text);
        if (model is null) return null;
        if (TomlValue(model, "mods") is TomlTableArray mods)
            foreach (var mod in mods)
                if (ValueString(TomlValue(mod, "logoFile")) is { Length: > 0 } logo) return logo;
        return ValueString(TomlValue(model, "logoFile"));
    }

    /// <summary>
    /// The logo embedded in one installed mod JAR, read with the inventory's confinement rules. The
    /// bytes must look like a PNG or JPEG; anything else is reported as missing.
    /// </summary>
    public async Task<(byte[] Content, string ContentType)> ReadIconAsync(
        Guid serverId, string fileName, CancellationToken cancellationToken)
    {
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
                ?? throw PanelProblems.NotFound("Server");
            if (server.Kind is not (ServerKind.Fabric or ServerKind.Forge or ServerKind.NeoForge))
                throw PanelProblems.Validation("Mods are available only for Fabric, Forge, and NeoForge servers.");
        }
        var path = ExtensionDirectory.Target(IconResolver, paths.Instance(serverId), "mods", fileName, null);
        var info = new FileInfo(path);
        if (!info.Exists || (info.Attributes & FileAttributes.ReparsePoint) != 0 || info.LinkTarget is not null)
            throw PanelProblems.NotFound("Mod icon");
        try
        {
            using var archive = ZipFile.OpenRead(path);
            if (archive.Entries.Count > options.Value.MaxArchiveEntries) throw PanelProblems.NotFound("Mod icon");
            var entry = await IconEntryAsync(archive, cancellationToken) ?? throw PanelProblems.NotFound("Mod icon");
            await using var stream = entry.Open();
            using var buffer = new MemoryStream((int)entry.Length);
            var chunk = new byte[16 * 1024];
            int read;
            while ((read = await stream.ReadAsync(chunk, cancellationToken)) > 0)
            {
                buffer.Write(chunk, 0, read);
                if (buffer.Length > MaximumIconBytes) throw PanelProblems.NotFound("Mod icon");
            }
            var content = buffer.ToArray();
            var type = content is [0x89, 0x50, 0x4E, 0x47, ..] ? "image/png"
                : content is [0xFF, 0xD8, 0xFF, ..] ? "image/jpeg"
                : null;
            return type is null ? throw PanelProblems.NotFound("Mod icon") : (content, type);
        }
        catch (Exception exception) when (exception is InvalidDataException or IOException or UnauthorizedAccessException)
        {
            throw PanelProblems.NotFound("Mod icon");
        }
    }

    private static readonly SafePathResolver IconResolver = new();

    private async Task<ModFileDto> ReadMetadataAsync(
        ServerKind kind,
        FileInfo file,
        ZipArchive archive,
        IReadOnlyDictionary<string, string> manifest,
        CancellationToken cancellationToken)
    {
        var fabric = FindEntry(archive, "fabric.mod.json");
        var forge = FindEntry(archive, "META-INF/mods.toml");
        var neoForge = FindEntry(archive, "META-INF/neoforge.mods.toml");
        var legacyForge = FindEntry(archive, "mcmod.info");

        if (kind == ServerKind.Fabric && fabric is not null)
            return await ReadFabricAsync(file, fabric, cancellationToken);
        if (kind == ServerKind.Forge)
        {
            if (forge is not null) return await ReadTomlAsync(file, forge, "mods.toml", manifest, cancellationToken);
            if (legacyForge is not null) return await ReadLegacyForgeAsync(file, legacyForge, cancellationToken);
        }
        if (kind == ServerKind.NeoForge)
        {
            if (neoForge is not null) return await ReadTomlAsync(file, neoForge, "neoforge.mods.toml", manifest, cancellationToken);
            if (forge is not null) return await ReadTomlAsync(file, forge, "mods.toml", manifest, cancellationToken);
        }

        // Still expose valid metadata from a JAR built for a different loader. The inventory is
        // intentionally descriptive; it does not claim compatibility or perform dependency checks.
        if (fabric is not null) return await ReadFabricAsync(file, fabric, cancellationToken);
        if (neoForge is not null) return await ReadTomlAsync(file, neoForge, "neoforge.mods.toml", manifest, cancellationToken);
        if (forge is not null) return await ReadTomlAsync(file, forge, "mods.toml", manifest, cancellationToken);
        if (legacyForge is not null) return await ReadLegacyForgeAsync(file, legacyForge, cancellationToken);
        return Unrecognized(file);
    }

    private async Task<ModFileDto> ReadFabricAsync(FileInfo file, ZipArchiveEntry entry, CancellationToken cancellationToken)
    {
        var text = await ReadTextAsync(entry, cancellationToken);
        using var json = JsonDocument.Parse(text);
        var root = json.RootElement;
        var declaration = new ModDeclarationDto(
            JsonString(root, "id"), JsonString(root, "name"), JsonString(root, "version"),
            JsonString(root, "description"), ReadJsonAuthors(root));
        var license = ReadJsonStringOrArray(root, "license");
        return Parsed(file, "fabric.mod.json", license, [declaration]);
    }

    private async Task<ModFileDto> ReadTomlAsync(
        FileInfo file,
        ZipArchiveEntry entry,
        string format,
        IReadOnlyDictionary<string, string> manifest,
        CancellationToken cancellationToken)
    {
        var text = await ReadTextAsync(entry, cancellationToken);
        var model = TomlSerializer.Deserialize<TomlTable>(text)
            ?? throw new InvalidDataException("The TOML metadata is empty.");
        var license = ValueString(TomlValue(model, "license"));
        var properties = TomlValue(model, "properties") as TomlTable;
        var declarations = new List<ModDeclarationDto>();
        if (TomlValue(model, "mods") is TomlTableArray mods)
        {
            foreach (var mod in mods)
            {
                var version = ResolveVersion(ValueString(TomlValue(mod, "version")), properties, manifest);
                declarations.Add(new ModDeclarationDto(
                    ValueString(TomlValue(mod, "modId")),
                    ValueString(TomlValue(mod, "displayName")),
                    version,
                    ValueString(TomlValue(mod, "description")),
                    ReadTomlAuthors(TomlValue(mod, "authors"))));
            }
        }
        return Parsed(file, format, license, declarations);
    }

    private async Task<ModFileDto> ReadLegacyForgeAsync(FileInfo file, ZipArchiveEntry entry, CancellationToken cancellationToken)
    {
        var text = await ReadTextAsync(entry, cancellationToken);
        using var json = JsonDocument.Parse(text);
        var root = json.RootElement;
        var list = root.ValueKind == JsonValueKind.Array
            ? root
            : root.ValueKind == JsonValueKind.Object && root.TryGetProperty("modList", out var modList) ? modList : default;
        if (list.ValueKind != JsonValueKind.Array) throw new InvalidDataException("mcmod.info does not contain a mod list.");
        var declarations = new List<ModDeclarationDto>();
        foreach (var mod in list.EnumerateArray())
        {
            declarations.Add(new ModDeclarationDto(
                JsonString(mod, "modid"), JsonString(mod, "name"), JsonString(mod, "version"),
                JsonString(mod, "description"), ReadJsonAuthors(mod, "authorList", "authors")));
        }
        return Parsed(file, "mcmod.info", null, declarations);
    }

    private ModFileDto Parsed(FileInfo file, string format, string? license, IReadOnlyList<ModDeclarationDto> mods)
    {
        var partial = mods.Count == 0 || mods.Any(x => IsMissingOrUnresolved(x.Id) || IsMissingOrUnresolved(x.Version));
        return new ModFileDto(file.Name, file.Length, format,
            partial ? ModParseStatus.Partial : ModParseStatus.Parsed,
            mods.Count == 0 ? "No mod declarations were found in the metadata." : partial ? "Some metadata fields are missing or unresolved." : null,
            license, mods);
    }

    private static ModFileDto Invalid(FileInfo file, string message) =>
        new(file.Name, SafeLength(file), null, ModParseStatus.Invalid, message, null, []);

    private static ModFileDto Unrecognized(FileInfo file, string message = "No supported loader metadata was found.") =>
        new(file.Name, SafeLength(file), null, ModParseStatus.Unrecognized, message, null, []);

    private async Task<string> ReadTextAsync(ZipArchiveEntry entry, CancellationToken cancellationToken)
    {
        var limit = Math.Min(options.Value.MaxTextFileBytes, 2L * 1024 * 1024);
        if (entry.Length < 0 || entry.Length > limit) throw new InvalidDataException("A metadata entry exceeds the safe size limit.");
        await using var stream = entry.Open();
        using var reader = new StreamReader(stream, new UTF8Encoding(false, true), true, 16 * 1024, leaveOpen: false);
        var buffer = new char[16 * 1024];
        var builder = new StringBuilder((int)Math.Min(entry.Length, 64 * 1024));
        int read;
        while ((read = await reader.ReadAsync(buffer.AsMemory(), cancellationToken)) > 0)
        {
            builder.Append(buffer, 0, read);
            if (builder.Length > limit)
                throw new InvalidDataException("A metadata entry exceeds the safe size limit.");
        }
        return builder.ToString();
    }

    private async Task<IReadOnlyDictionary<string, string>> ReadManifestAsync(ZipArchive archive, CancellationToken cancellationToken)
    {
        var entry = FindEntry(archive, "META-INF/MANIFEST.MF");
        if (entry is null) return new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var text = await ReadTextAsync(entry, cancellationToken);
        var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        string? current = null;
        foreach (var line in text.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n'))
        {
            if (line.StartsWith(' ') && current is not null) { values[current] += line[1..]; continue; }
            var separator = line.IndexOf(':');
            if (separator <= 0) { current = null; continue; }
            current = line[..separator].Trim();
            values[current] = line[(separator + 1)..].Trim();
        }
        return values;
    }

    private static string? ResolveVersion(string? value, TomlTable? properties, IReadOnlyDictionary<string, string> manifest)
    {
        if (value == "${file.jarVersion}") return manifest.GetValueOrDefault("Implementation-Version") ?? value;
        if (value is { Length: > 9 } && value.StartsWith("${file.", StringComparison.Ordinal) && value.EndsWith('}'))
        {
            var key = value[7..^1];
            return properties is not null ? ValueString(TomlValue(properties, key)) ?? value : value;
        }
        return value;
    }

    private static IReadOnlyList<string> ReadTomlAuthors(object? value) => value switch
    {
        string text => SplitAuthors(text),
        TomlArray array => array.Select(ValueString).Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => x!).ToList(),
        _ => []
    };

    private static IReadOnlyList<string> ReadJsonAuthors(JsonElement root, params string[] names)
    {
        if (names.Length == 0) names = ["authors"];
        foreach (var name in names)
        {
            if (!root.TryGetProperty(name, out var value)) continue;
            if (value.ValueKind == JsonValueKind.String) return SplitAuthors(value.GetString());
            if (value.ValueKind != JsonValueKind.Array) continue;
            return value.EnumerateArray().Select(x => x.ValueKind switch
                {
                    JsonValueKind.String => x.GetString(),
                    JsonValueKind.Object when x.TryGetProperty("name", out var authorName)
                        && authorName.ValueKind == JsonValueKind.String => authorName.GetString(),
                    _ => null
                })
                .Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => x!).ToList();
        }
        return [];
    }

    private static IReadOnlyList<string> SplitAuthors(string? value) => string.IsNullOrWhiteSpace(value)
        ? []
        : value.Split([',', ';'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);

    private static ModDeclarationDto ParsePluginDescriptor(string text)
    {
        var yaml = new YamlStream();
        yaml.Load(new StringReader(text));
        if (yaml.Documents.Count != 1 || yaml.Documents[0].RootNode is not YamlMappingNode fields)
            throw new InvalidDataException("A Paper plugin descriptor must contain one YAML mapping.");

        YamlNode? Field(string key) => fields.Children.TryGetValue(new YamlScalarNode(key), out var value) ? value : null;
        string? Scalar(string key) => (Field(key) as YamlScalarNode)?.Value;

        var name = Scalar("name");
        var authors = (Field("authors") ?? Field("author")) switch
        {
            YamlSequenceNode list => list.Children.OfType<YamlScalarNode>().Select(node => node.Value)
                .OfType<string>().Where(value => !string.IsNullOrWhiteSpace(value)).ToArray(),
            YamlScalarNode { Value: { Length: > 0 } author } => [author],
            _ => Array.Empty<string>()
        };
        return new ModDeclarationDto(name, name, Scalar("version"), Scalar("description"), authors);
    }

    private static string? ReadJsonStringOrArray(JsonElement root, string name)
    {
        if (!root.TryGetProperty(name, out var value)) return null;
        if (value.ValueKind == JsonValueKind.String) return value.GetString();
        return value.ValueKind == JsonValueKind.Array
            ? string.Join(", ", value.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()))
            : null;
    }

    private static string? JsonString(JsonElement root, string name) =>
        root.TryGetProperty(name, out var value) && value.ValueKind is JsonValueKind.String or JsonValueKind.Number
            ? value.ToString()
            : null;

    private static string? ValueString(object? value) => value switch
    {
        null => null,
        string text => text,
        _ => Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture)
    };

    private static object? TomlValue(TomlTable table, string key) => table.TryGetValue(key, out var value) ? value : null;

    private static ZipArchiveEntry? FindEntry(ZipArchive archive, string path) =>
        archive.Entries.FirstOrDefault(x => x.FullName.Equals(path, StringComparison.OrdinalIgnoreCase));

    private static long SafeLength(FileInfo file) { try { return file.Length; } catch { return 0; } }
    private static bool IsMissingOrUnresolved(string? value) =>
        string.IsNullOrWhiteSpace(value) || value.StartsWith("${", StringComparison.Ordinal);
    private static string CleanMessage(string value) => string.IsNullOrWhiteSpace(value) ? "The mod metadata could not be read." : value.Length <= 256 ? value : value[..256];
}
