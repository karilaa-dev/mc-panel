using System.Security.Cryptography;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

/// <summary>
/// Installs a Paper or Velocity plugin from a JAR the administrator uploads or one already inside the instance.
/// The JAR is copied to staging under the upload limit, its plugin descriptor is checked against the server
/// kind, and the copy is activated under the server lock. A Files source is copied, never moved.
/// </summary>
public sealed class PluginFileInstallerService(
    PanelPaths paths,
    SafePathResolver resolver,
    IOptions<PanelOptions> options,
    IDbContextFactory<StateDbContext> stateFactory,
    AsyncKeyedLock keyedLock,
    IServerProcessStatus processStatus,
    ModMetadataService metadata,
    ConsoleService console,
    InstancePermissionService? permissions = null)
{
    public async Task<PluginInstallResultDto> InstallUploadAsync(
        Guid serverId, IFormFile file, CancellationToken cancellationToken,
        IReadOnlyList<ConfirmedExtensionReplacementDto>? replace = null)
    {
        var confirmations = ExtensionConflicts.Confirmations(replace);
        if (file is null || file.Length <= 0) throw PanelProblems.Validation("Choose a non-empty plugin JAR.");
        if (file.Length > options.Value.MaxUploadBytes) throw TooLarge();
        var clientName = file.FileName ?? "";
        var fileName = ExtensionDirectory.NormalizeJarName(Path.GetFileName(clientName.Replace('\\', '/')));
        await RequirePluginServerAsync(serverId, cancellationToken);
        var stage = CreateStage(serverId);
        try
        {
            var staged = Path.Combine(stage, fileName);
            await using (var source = file.OpenReadStream())
                await CopyToStageAsync(source, staged, cancellationToken);
            using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
            return await ActivateAsync(serverId, staged, fileName, "an upload", confirmations, cancellationToken);
        }
        finally { DeleteStage(stage); }
    }

    public async Task<PluginInstallResultDto> InstallFromFilesAsync(
        Guid serverId, string relativePath, CancellationToken cancellationToken,
        IReadOnlyList<ConfirmedExtensionReplacementDto>? replace = null)
    {
        if (string.IsNullOrWhiteSpace(relativePath)) throw PanelProblems.Validation("A file path is required.");
        var confirmations = ExtensionConflicts.Confirmations(replace);
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        var kind = await RequirePluginServerAsync(serverId, cancellationToken);
        var root = paths.Instance(serverId);
        if (!Directory.Exists(root)) throw PanelProblems.NotFound("Server directory");
        // Apply the Files read rules: confined, no links, and never the Velocity secret.
        var velocity = kind == ServerKind.Velocity ? VelocityProxyService.SecretScope(root) : null;
        if (velocity is { ConfigTrusted: false }) throw ExtensionDirectory.VelocityRepairRequired();
        var source = resolver.Resolve(root, relativePath, false);
        if (velocity?.IsProtected(source) == true || !File.Exists(source)) throw PanelProblems.NotFound("File");
        var fileName = ExtensionDirectory.NormalizeJarName(Path.GetFileName(source));
        if (new FileInfo(source).Length > options.Value.MaxUploadBytes) throw TooLarge();
        var stage = CreateStage(serverId);
        try
        {
            var staged = Path.Combine(stage, fileName);
            await using (var input = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite,
                             128 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan))
                await CopyToStageAsync(input, staged, cancellationToken);
            return await ActivateAsync(serverId, staged, fileName, $"Files ({resolver.Relative(root, source)})", confirmations, cancellationToken);
        }
        finally { DeleteStage(stage); }
    }

    private async Task<PluginInstallResultDto> ActivateAsync(
        Guid serverId, string staged, string fileName, string origin,
        IReadOnlyDictionary<string, (string Installed, string Incoming)> confirmations, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
                     ?? throw PanelProblems.NotFound("Server");
        if (server.Kind is not (ServerKind.Paper or ServerKind.Velocity))
            throw PanelProblems.Validation("Plugins are available only for Paper and Velocity servers.");
        if (!ServerLifecycle.IsStable(server.State, processStatus.IsRunning(serverId)))
            throw PanelProblems.Conflict("SERVER_BUSY", "Plugins cannot be changed while the server is changing state.");
        var velocityKind = server.Kind == ServerKind.Velocity;
        var plugin = await metadata.ReadPluginFileAsync(staged, cancellationToken, velocityKind);
        await RequireCompatibleAsync(plugin, staged, velocityKind, cancellationToken);
        var pluginId = plugin.Mods[0].Id!;
        var hash = await ExtensionDirectory.Sha512Async(staged, cancellationToken);
        var root = paths.Instance(serverId);
        if (!Directory.Exists(root)) throw PanelProblems.NotFound("Server directory");
        var velocity = velocityKind ? VelocityProxyService.SecretScope(root) : null;
        var directory = ExtensionDirectory.Prepare(resolver, root, "plugins", velocity);
        var target = ExtensionDirectory.Target(resolver, root, "plugins", fileName, velocity);
        var displayName = plugin.Mods[0].Name ?? pluginId;

        var incoming = new ExtensionReplacementFileDto(fileName, displayName, plugin.Mods[0].Version);
        // Every installed file this JAR would collide with: the same file name with other content,
        // or the same plugin ID in another file. Identical content is already installed.
        var conflicts = new List<(string Path, ExtensionReplacementDto Replacement)>();
        if (File.Exists(target))
        {
            var targetHash = await ExtensionDirectory.Sha512Async(target, cancellationToken);
            if (string.Equals(targetHash, hash, StringComparison.OrdinalIgnoreCase))
                return new PluginInstallResultDto(fileName, true, server.RestartRequired, plugin);
            var current = await metadata.ReadPluginFileAsync(target, cancellationToken, velocityKind);
            conflicts.Add((target, new(Side(current, fileName), targetHash, incoming, "same-file-name", hash)));
        }
        foreach (var existing in ExtensionDirectory.VisibleJars(directory, velocity))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (existing.Equals(target, StringComparison.Ordinal)) continue;
            var installed = await metadata.ReadPluginFileAsync(existing, cancellationToken, velocityKind);
            if (!installed.Mods.Any(x => string.Equals(x.Id, pluginId, StringComparison.OrdinalIgnoreCase))) continue;
            var existingHash = await ExtensionDirectory.Sha512Async(existing, cancellationToken);
            if (string.Equals(existingHash, hash, StringComparison.OrdinalIgnoreCase))
                return new PluginInstallResultDto(installed.FileName, true, server.RestartRequired, installed);
            conflicts.Add((existing, new(Side(installed, Path.GetFileName(existing)), existingHash, incoming, "same-plugin-id", hash)));
        }
        if (conflicts.Count > 0)
        {
            // The staged bytes are what replaces the installed files, so a JAR that changed in Files (or
            // an upload of other content) since the prompt is offered again rather than swapped in.
            if (conflicts.Any(x => !ExtensionConflicts.IsConfirmed(
                    confirmations, x.Replacement.Installed.FileName, x.Replacement.InstalledSha512, hash)))
            {
                var sameName = conflicts.Any(x => x.Path.Equals(target, StringComparison.Ordinal));
                throw ExtensionConflicts.ReplaceRequired(
                    sameName ? "PLUGIN_FILE_EXISTS" : "PLUGIN_ALREADY_INSTALLED",
                    sameName
                        ? $"A different plugin file named {fileName} is already installed."
                        : $"{displayName} is already installed in a different file.",
                    conflicts.Select(x => x.Replacement).ToList());
            }
            return await ReplaceAsync(serverId, db, server, root, directory, velocity, staged, target, hash, plugin,
                displayName, origin, fileName, conflicts.Select(x => x.Replacement).ToList(),
                conflicts.Select(x => x.Path).ToList(), cancellationToken);
        }

        var temporary = Path.Combine(directory, $".plugin-{Guid.NewGuid():N}.tmp");
        var activated = false;
        try
        {
            File.Copy(staged, temporary);
            File.Move(temporary, target, false);
            activated = true;
            server.RestartRequired |= server.State == ServerState.Running;
            server.UpdatedAt = DateTimeOffset.UtcNow;
            if (permissions is not null) await permissions.NormalizeMutationsAsync(serverId, [directory, target], CancellationToken.None);
            await db.SaveChangesAsync(CancellationToken.None);
        }
        catch
        {
            try { if (File.Exists(temporary)) File.Delete(temporary); } catch { }
            if (activated) { try { File.Delete(target); } catch { } }
            throw;
        }
        await console.LogInstallAsync(serverId,
            $"Installed plugin {displayName}{(plugin.Mods[0].Version is { } version ? $" ({version})" : "")} from {origin} as plugins/{fileName}.");
        return new PluginInstallResultDto(fileName, false, server.RestartRequired, plugin);
    }

    private static ExtensionReplacementFileDto Side(ModFileDto file, string fileName) =>
        new(fileName, file.Mods.FirstOrDefault()?.Name ?? file.Mods.FirstOrDefault()?.Id, file.Mods.FirstOrDefault()?.Version);

    /// <summary>
    /// Swaps confirmed files for the new JAR through the same durable journal Modrinth replacements
    /// use: each replaced file is saved and checked against the content that was confirmed, the JAR
    /// moves in, the replaced files leave, and the database commits before the commit marker. A
    /// failure before the marker puts the original files back.
    /// </summary>
    private async Task<PluginInstallResultDto> ReplaceAsync(
        Guid serverId, StateDbContext db, ServerEntity server, string root, string directory, VelocitySecretScope? velocity,
        string staged, string target, string hash, ModFileDto plugin, string displayName, string origin, string fileName,
        IReadOnlyList<ExtensionReplacementDto> replacements, IReadOnlyList<string> replaced, CancellationToken cancellationToken)
    {
        if (ExtensionReplacement.HasPending(paths.Staging, serverId))
            throw PanelProblems.Conflict("RECOVERY_REQUIRED", "An interrupted mod or plugin replacement must be recovered first.");
        var expected = replacements.ToDictionary(x => x.Installed.FileName, x => x.InstalledSha512, StringComparer.Ordinal);
        ExtensionReplacement journal;
        try
        {
            journal = await ExtensionReplacement.BeginAsync(
                ExtensionReplacement.PathFor(paths.Staging, serverId, Guid.NewGuid()), serverId, root, "plugins", velocity,
                [(target, hash)], replaced, cancellationToken, expected);
        }
        catch (ExtensionContentChangedException changed)
        {
            throw PanelProblems.Conflict("PLUGIN_CHANGED",
                $"{changed.FileName} changed on disk while it was being replaced. Nothing was replaced; try again.");
        }
        try
        {
            await ModrinthModInstallerService.SwapAsync(journal, [(staged, target)], replaced,
                async moved =>
                {
                    server.RestartRequired |= server.State == ServerState.Running;
                    server.UpdatedAt = DateTimeOffset.UtcNow;
                    if (permissions is not null) await permissions.NormalizeMutationsAsync(serverId, [directory, .. moved], CancellationToken.None);
                    await db.SaveChangesAsync(CancellationToken.None);
                },
                async restored =>
                {
                    if (permissions is not null) await permissions.NormalizeMutationsAsync(serverId, restored, CancellationToken.None);
                });
        }
        catch (PanelException exception) when (exception.Code == "RECOVERY_REQUIRED")
        {
            await ModrinthModInstallerService.BlockForRecoveryAsync(stateFactory, serverId, exception);
            throw;
        }
        var previous = string.Join(", ", replacements.Select(x =>
            x.Installed.Version is { Length: > 0 } version ? $"{version} (plugins/{x.Installed.FileName})" : $"plugins/{x.Installed.FileName}"));
        await console.LogInstallAsync(serverId,
            $"Replaced {previous} with plugin {displayName}{(plugin.Mods[0].Version is { } incoming ? $" ({incoming})" : "")} from {origin} as plugins/{fileName}.");
        return new PluginInstallResultDto(fileName, false, server.RestartRequired, plugin)
        {
            ReplacedFiles = replacements.Select(x => x.Installed.FileName).ToList()
        };
    }

    private async Task RequireCompatibleAsync(ModFileDto plugin, string staged, bool velocity, CancellationToken cancellationToken)
    {
        var target = velocity ? "Velocity proxy" : "Paper server";
        if (plugin.Status == ModParseStatus.Invalid)
            throw PanelProblems.Validation($"The JAR could not be read as a plugin: {plugin.Message}");
        if (plugin.Status == ModParseStatus.Unrecognized)
        {
            var other = await metadata.ReadPluginFileAsync(staged, cancellationToken, !velocity);
            throw PanelProblems.Validation(other.Status is ModParseStatus.Parsed or ModParseStatus.Partial
                ? $"This JAR is a {(velocity ? "Paper or Bukkit" : "Velocity")} plugin and cannot be installed on a {target}."
                : velocity
                    ? "This JAR is not a Velocity plugin: it has no velocity-plugin.json descriptor."
                    : "This JAR is not a Paper plugin: it has no plugin.yml or paper-plugin.yml descriptor.");
        }
        if (plugin.Mods.Count == 0 || string.IsNullOrWhiteSpace(plugin.Mods[0].Id))
            throw PanelProblems.Validation(velocity
                ? "The Velocity plugin descriptor does not declare an id."
                : "The plugin descriptor does not declare a name.");
    }

    private async Task<ServerKind> RequirePluginServerAsync(Guid serverId, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
                     ?? throw PanelProblems.NotFound("Server");
        if (server.Kind is not (ServerKind.Paper or ServerKind.Velocity))
            throw PanelProblems.Validation("Plugins are available only for Paper and Velocity servers.");
        return server.Kind;
    }

    private async Task CopyToStageAsync(Stream source, string staged, CancellationToken cancellationToken)
    {
        await using var output = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None,
            128 * 1024, FileOptions.Asynchronous);
        var buffer = new byte[128 * 1024];
        long total = 0;
        int read;
        while ((read = await source.ReadAsync(buffer, cancellationToken)) > 0)
        {
            total += read;
            if (total > options.Value.MaxUploadBytes) throw TooLarge();
            await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
        }
        await output.FlushAsync(cancellationToken);
        if (total == 0) throw PanelProblems.Validation("Choose a non-empty plugin JAR.");
    }

    private string CreateStage(Guid serverId)
    {
        var stage = Path.Combine(paths.Staging, $"plugin-file-{serverId:N}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(stage);
        return stage;
    }

    private static void DeleteStage(string stage)
    {
        try { if (Directory.Exists(stage)) Directory.Delete(stage, true); } catch { }
    }

    private static PanelException TooLarge() =>
        new(413, "FILE_TOO_LARGE", "The plugin JAR exceeds the configured upload limit.");

}

/// <summary>
/// Destination rules shared by every mod and plugin installer: the folder and file stay inside the instance with
/// no symbolic link on the path, the folder is created when missing, and a Velocity proxy never writes over its
/// forwarding secret. Without a trustworthy velocity.toml the secret's location is unknown, so installs wait for repair.
/// </summary>
internal static class ExtensionDirectory
{
    // Inventory and Modrinth fingerprinting must honor the same read restrictions as Files.
    public static IEnumerable<string> VisibleJars(string directory, VelocitySecretScope? velocity)
    {
        if (velocity is { ConfigTrusted: false } || !Directory.Exists(directory) ||
            (File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0) return [];
        return Directory.EnumerateFiles(directory, "*.jar", SearchOption.TopDirectoryOnly)
            .Where(path => velocity?.IsProtected(path) != true && IsRegularFile(path));
    }

    private static bool IsRegularFile(string path)
    {
        try
        {
            var file = new FileInfo(path);
            return file.Exists && (file.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0 && file.LinkTarget is null;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    public static async Task<string> Sha512Async(string path, CancellationToken cancellationToken)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 128 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
        return Convert.ToHexString(await SHA512.HashDataAsync(stream, cancellationToken));
    }

    private static string ValidateFileName(string? fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName) || fileName.Length > 255 || fileName != fileName.Trim() ||
            fileName.StartsWith('.') || fileName.Any(c => char.IsControl(c) || c is '/' or '\\') ||
            !fileName.EndsWith(".jar", StringComparison.OrdinalIgnoreCase) || fileName.Length == 4)
            throw PanelProblems.Validation("Plugin and mod files must have a plain .jar file name.");
        return fileName;
    }

    // Plugin loaders and the inventory scan "*.jar" case-sensitively on Linux, so FOO.JAR is installed as FOO.jar.
    public static string NormalizeJarName(string? fileName)
    {
        var valid = ValidateFileName(fileName);
        return valid[..^4] + ".jar";
    }

    public static string Prepare(SafePathResolver resolver, string root, string folder, VelocitySecretScope? velocity)
    {
        var directory = resolver.Resolve(root, folder);
        RejectVelocity(velocity, directory);
        if (File.Exists(directory) && !Directory.Exists(directory))
            throw PanelProblems.Conflict("VALIDATION_FAILED", $"The {folder} path exists but is not a folder.");
        Directory.CreateDirectory(directory);
        // Re-resolve after creation so a link raced into place is still refused.
        return resolver.Resolve(root, folder, false);
    }

    public static string Target(SafePathResolver resolver, string root, string folder, string fileName, VelocitySecretScope? velocity)
    {
        var target = resolver.Resolve(root, $"{folder}/{ValidateFileName(fileName)}");
        RejectVelocity(velocity, target);
        if (Directory.Exists(target))
            throw PanelProblems.Conflict("VALIDATION_FAILED", $"A folder named {fileName} already exists in {folder}.");
        return target;
    }

    private static void RejectVelocity(VelocitySecretScope? velocity, string path)
    {
        if (velocity is null) return;
        if (!velocity.ConfigTrusted) throw VelocityRepairRequired();
        if (velocity.IsProtected(path))
            throw PanelProblems.Conflict("PLUGIN_TARGET_PROTECTED",
                "This location is reserved for the Velocity forwarding secret. Choose a different file name.");
    }

    public static PanelException VelocityRepairRequired() =>
        PanelProblems.Conflict("VELOCITY_CONFIG_REPAIR_REQUIRED",
            "The panel must be able to identify the forwarding secret before installing plugins. Check velocity.toml and its forwarding-secret-file path.");
}
