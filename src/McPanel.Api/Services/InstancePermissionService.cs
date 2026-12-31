using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed class InstancePermissionService(
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory)
{
    /// <param name="preserved">
    /// Slash-separated instance paths whose entries keep their current modes, such as live data a backup restore
    /// kept in place. They are ignored while velocity.toml is untrusted, and Velocity secrets are always protected.
    /// </param>
    public async Task NormalizeInstanceAsync(Guid serverId, CancellationToken cancellationToken = default,
        IReadOnlyCollection<string>? preserved = null)
    {
        if (OperatingSystem.IsWindows()) return;
        var kind = await KindAsync(serverId, cancellationToken);
        if (kind is null) return;
        var root = paths.Instance(serverId);
        var velocity = kind == ServerKind.Velocity ? VelocityProxyService.SecretScope(root) : null;
        var skip = velocity is { ConfigTrusted: false } || preserved is null
            ? null
            : new HashSet<string>(preserved, StringComparer.Ordinal);
        NormalizeTree(root, kind == ServerKind.Gate, velocity: velocity, skip: skip);
        if (velocity is not null) ProtectVelocitySecret(velocity);
    }

    public Task NormalizeMutationAsync(
        Guid serverId,
        string changedPath,
        CancellationToken cancellationToken = default) =>
        NormalizeMutationsAsync(serverId, [changedPath], cancellationToken);

    public async Task NormalizeMutationsAsync(
        Guid serverId,
        IEnumerable<string> changedPaths,
        CancellationToken cancellationToken = default)
    {
        if (OperatingSystem.IsWindows()) return;
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(paths.Instance(serverId)));
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var mutations = changedPaths.Select(Path.GetFullPath).Distinct(StringComparerFrom(comparison)).ToArray();
        if (mutations.Length == 0) return;
        foreach (var mutation in mutations)
        {
            if (!mutation.Equals(root, comparison) &&
                !mutation.StartsWith(root + Path.DirectorySeparatorChar, comparison))
                throw new InvalidOperationException("A permission mutation path escaped the server instance.");
        }

        var kind = await KindAsync(serverId, cancellationToken);
        if (kind is null) return;
        var privateInstance = kind == ServerKind.Gate;
        var velocity = kind == ServerKind.Velocity ? VelocityProxyService.SecretScope(root) : null;
        if (velocity is not null && (!velocity.ConfigTrusted || mutations.Contains(velocity.ConfigPath, StringComparerFrom(comparison))))
        {
            // velocity.toml decides which files hold the secret. When it changes, or cannot be trusted, the whole
            // instance is re-normalized against what it now says, so entering an untrusted state removes group access
            // from every file and repairing it restores group access everywhere except the secret files.
            NormalizeTree(root, privateInstance, tolerateMissing: true, velocity: velocity);
            ProtectVelocitySecret(velocity);
            return;
        }
        foreach (var mutation in mutations)
        {
            cancellationToken.ThrowIfCancellationRequested();
            NormalizeAncestors(root, mutation, privateInstance);
            NormalizeEntry(mutation, velocity is null ? Level(privateInstance) : Level(velocity, mutation, privateInstance));
        }
        if (velocity is not null) ProtectVelocitySecret(velocity);
    }

    internal static void ApplyExportPermissions(ServerKind kind, string stagedRoot, string instanceRoot)
    {
        if (kind == ServerKind.Calcite) CalciteDistribution.MakeExecutable(stagedRoot);
        if (kind != ServerKind.Velocity || OperatingSystem.IsWindows()) return;
        var scope = VelocityProxyService.SecretScope(stagedRoot, instanceRoot);
        if (!scope.ConfigTrusted) NormalizeTree(stagedRoot, privateInstance: true, velocity: scope);
        ProtectVelocitySecret(scope);
    }

    // Velocity runs as the panel user, so its forwarding secret never needs group access. Files that hold it are
    // never widened to group access, even briefly, and are then forced back to 0600.
    private static void ProtectVelocitySecret(VelocitySecretScope velocity)
    {
        if (OperatingSystem.IsWindows()) return;
        var resolver = new SafePathResolver();
        foreach (var secret in velocity.SecretPaths)
        {
            try
            {
                // Same confinement as Files: never follow a link at the secret or any of its parent directories.
                var path = resolver.Resolve(velocity.Root, Path.GetRelativePath(velocity.Root, secret));
                if (File.Exists(path) && (File.GetAttributes(path) & (FileAttributes.ReparsePoint | FileAttributes.Directory)) == 0)
                    File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            }
            catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException or PanelException) { }
        }
    }

    private async Task<ServerKind?> KindAsync(Guid serverId, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        return await db.Servers.AsNoTracking().Where(x => x.Id == serverId)
            .Select(x => (ServerKind?)x.Kind).SingleOrDefaultAsync(cancellationToken);
    }

#pragma warning disable CA1416 // Guarded by the public non-Windows entry points and import call site.
    internal static void NormalizeTree(string root, bool privateInstance, bool tolerateMissing = false, VelocitySecretScope? velocity = null,
        IReadOnlySet<string>? skip = null)
    {
        if (!Directory.Exists(root)) return;
        var enumeration = new EnumerationOptions
        {
            RecurseSubdirectories = true,
            AttributesToSkip = FileAttributes.ReparsePoint,
            IgnoreInaccessible = false
        };
        string[] files;
        string[] directories;
        try
        {
            if (skip is { Count: > 0 })
            {
                // Skipped entries are never opened, so a large preserved tree is not walked or rewritten.
                var entries = ArchiveIO.Walk(root, skip).ToArray();
                files = entries.OfType<FileInfo>().Select(x => x.FullName).ToArray();
                directories = entries.OfType<DirectoryInfo>().Select(x => x.FullName).Prepend(root).ToArray();
            }
            else
            {
                files = Directory.EnumerateFiles(root, "*", enumeration).ToArray();
                directories = Directory.EnumerateDirectories(root, "*", enumeration).Prepend(root).ToArray();
            }
        }
        catch (Exception exception) when (tolerateMissing && exception is FileNotFoundException or DirectoryNotFoundException)
        { return; }
        foreach (var file in files)
            NormalizeEntry(file, velocity is null ? Level(privateInstance) : Level(velocity, file, privateInstance), tolerateMissing);
        foreach (var directory in directories) NormalizeEntry(directory, Level(privateInstance), tolerateMissing);
    }

    private static void NormalizeAncestors(string root, string path, bool privateInstance)
    {
        var directory = Directory.Exists(path) ? path : Path.GetDirectoryName(path);
        while (directory is not null)
        {
            var normalized = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
            if (normalized != root && !normalized.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                return;
            NormalizeEntry(directory, Level(privateInstance), tolerateMissing: true);
            if (normalized == root) return;
            directory = Path.GetDirectoryName(directory);
        }
    }

    private static void NormalizeEntry(string path, FileAccessLevel access, bool tolerateMissing = true)
    {
        var privateInstance = access != FileAccessLevel.Shared;
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & FileAttributes.ReparsePoint) != 0) return;
            if ((attributes & FileAttributes.Directory) != 0)
            {
                var mode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
                if (!privateInstance)
                    mode |= UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute | UnixFileMode.SetGroup;
                File.SetUnixFileMode(path, mode);
                return;
            }

            var current = File.GetUnixFileMode(path);
            var executable = (current & (UnixFileMode.UserExecute | UnixFileMode.GroupExecute)) != 0;
            var fileMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            if (access == FileAccessLevel.Secret)
            {
                File.SetUnixFileMode(path, fileMode);
                return;
            }
            if (executable) fileMode |= UnixFileMode.UserExecute;
            if (access == FileAccessLevel.Shared)
            {
                fileMode |= UnixFileMode.GroupRead | UnixFileMode.GroupWrite;
                if (executable) fileMode |= UnixFileMode.GroupExecute;
            }
            File.SetUnixFileMode(path, fileMode);
        }
        catch (Exception exception) when (tolerateMissing && exception is FileNotFoundException or DirectoryNotFoundException)
        { }
    }

    private static FileAccessLevel Level(bool privateInstance) => privateInstance ? FileAccessLevel.Private : FileAccessLevel.Shared;

    // Secret files are exactly 0600. Without a trustworthy velocity.toml any file might be the configured secret,
    // so every regular file loses group access until velocity.toml is repaired.
    private static FileAccessLevel Level(VelocitySecretScope velocity, string file, bool privateInstance) =>
        velocity.IsSecretFile(file) ? FileAccessLevel.Secret
        : !velocity.ConfigTrusted ? FileAccessLevel.Private
        : Level(privateInstance);

    private static StringComparer StringComparerFrom(StringComparison comparison) =>
        comparison == StringComparison.OrdinalIgnoreCase ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
#pragma warning restore CA1416
}

/// <summary>How much access a normalized instance entry gets.</summary>
internal enum FileAccessLevel
{
    /// <summary>Owner and the mcpanel group, keeping executable bits.</summary>
    Shared,
    /// <summary>Owner only, keeping the owner executable bit (Gate instances, untrusted Velocity files).</summary>
    Private,
    /// <summary>Exactly owner read/write (Velocity forwarding secrets).</summary>
    Secret,
}
