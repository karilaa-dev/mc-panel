using System.IO.Compression;
using System.Text;
using System.Security.Cryptography;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed partial class FileManagerService(
    PanelPaths paths,
    SafePathResolver resolver,
    IOptions<PanelOptions> options,
    IDbContextFactory<StateDbContext> stateFactory,
    AsyncKeyedLock keyedLock,
    IServerProcessStatus processStatus,
    InstancePermissionService? permissions = null)
{
    public IReadOnlyList<FileEntryDto> List(Guid serverId, string relativePath)
    {
        var access = RequireAccess(serverId);
        var root = access.Root;
        var directory = resolver.Resolve(root, relativePath ?? "", false);
        RejectProtectedGatePath(access, directory);
        if (!Directory.Exists(directory)) throw PanelProblems.NotFound("Directory");
        return Directory.EnumerateFileSystemEntries(directory)
            .Where(path => !IsProtected(access.Root, access.IsGate, access.Velocity, path))
            .Select(path =>
        {
            var info = new FileInfo(path);
            var isDirectory = (info.Attributes & FileAttributes.Directory) != 0;
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0) return null;
            return new FileEntryDto(info.Name, resolver.Relative(root, path), isDirectory, isDirectory ? 0 : info.Length, info.LastWriteTimeUtc,
                !isDirectory && info.Length <= options.Value.MaxTextFileBytes,
                ManagedPropertyFile(root, path, access.IsGate, access.Velocity) ? "properties" : null);
        }).Where(x => x is not null).Select(x => x!).OrderByDescending(x => x.IsDirectory).ThenBy(x => x.Name, StringComparer.OrdinalIgnoreCase).ToList();
    }

    public async Task<string> ReadTextAsync(Guid serverId, string relativePath, CancellationToken cancellationToken) =>
        (await ReadSnapshotAsync(serverId, relativePath, cancellationToken)).Content;

    public async Task<FileContentDto> ReadSnapshotAsync(Guid serverId, string relativePath, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(relativePath)) throw PanelProblems.Validation("A file path is required.");
        var access = RequireAccess(serverId);
        var path = resolver.Resolve(access.Root, relativePath, false);
        RejectProtectedGatePath(access, path);
        var info = new FileInfo(path);
        if (!info.Exists) throw PanelProblems.NotFound("File");
        if (info.Length > options.Value.MaxTextFileBytes) throw new PanelException(413, "FILE_TOO_LARGE", "The file is too large for the text editor.");
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
        using var reader = new StreamReader(stream, new UTF8Encoding(false, true), true);
        try
        {
            var content = await reader.ReadToEndAsync(cancellationToken);
            if (content.Contains('\0')) throw PanelProblems.Validation("This file contains binary data. Download it instead.");
            var encoding = reader.CurrentEncoding.WebName;
            if (encoding == "utf-8" && stream.Length > Encoding.UTF8.GetByteCount(content)) encoding += " with BOM";
            return new FileContentDto(content, Revision(encoding, content), encoding);
        }
        catch (DecoderFallbackException) { throw PanelProblems.Validation("The file is not valid UTF-8 text."); }
    }

    private static string Revision(string encoding, string content) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(encoding + "\0" + content))).ToLowerInvariant();

    public async Task WriteTextAsync(Guid serverId, string relativePath, string content, CancellationToken cancellationToken, string? expectedRevision = null)
    {
        if (string.IsNullOrWhiteSpace(relativePath) || content is null) throw PanelProblems.Validation("A file path and content are required.");
        if (Encoding.UTF8.GetByteCount(content) > options.Value.MaxTextFileBytes) throw new PanelException(413, "FILE_TOO_LARGE", "The text is too large.");
        using var mutation = await AcquireMutationAsync(serverId, cancellationToken);
        var target = resolver.Resolve(mutation.Root, relativePath);
        RejectProtectedGatePath(mutation, target);
        if (expectedRevision is not null)
        {
            if (!File.Exists(target) || (await ReadSnapshotAsync(serverId, relativePath, cancellationToken)).Revision != expectedRevision)
                throw PanelProblems.Conflict("FILE_REVISION_CONFLICT", "This file changed since it was opened. Your draft is preserved; reload the current file before saving.");
        }
        await DurableFile.WriteAtomicTextAsync(target, content, cancellationToken, tempSuffix: "mcpanel");
        if (permissions is not null) await permissions.NormalizeMutationAsync(serverId, target, CancellationToken.None);
    }

    public async Task CreateAsync(Guid serverId, string relativePath, bool directory, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(relativePath)) throw PanelProblems.Validation("A path is required.");
        using var mutation = await AcquireMutationAsync(serverId, cancellationToken);
        var path = resolver.Resolve(mutation.Root, relativePath);
        RejectProtectedGatePath(mutation, path);
        if (File.Exists(path) || Directory.Exists(path)) throw PanelProblems.Conflict("VALIDATION_FAILED", "The path already exists.");
        if (directory) Directory.CreateDirectory(path);
        else { Directory.CreateDirectory(Path.GetDirectoryName(path)!); using var _ = new FileStream(path, FileMode.CreateNew); }
        if (permissions is not null) await permissions.NormalizeMutationAsync(serverId, path, CancellationToken.None);
    }

    public async Task UploadAsync(Guid serverId, string relativeDirectory, IFormFile file, CancellationToken cancellationToken, bool overwrite = false, string? expectedRevision = null)
    {
        if (file.Length > options.Value.MaxUploadBytes) throw new PanelException(413, "FILE_TOO_LARGE", "The uploaded file exceeds the configured limit.");
        var fileName = Path.GetFileName(file.FileName);
        if (string.IsNullOrWhiteSpace(fileName) || fileName != file.FileName.Replace('\\', '/').Split('/').Last())
            throw PanelProblems.Validation("The upload file name is invalid.");
        using var mutation = await AcquireMutationAsync(serverId, cancellationToken);
        var directory = resolver.Resolve(mutation.Root, relativeDirectory ?? "", false);
        RejectProtectedGatePath(mutation, directory);
        if (!Directory.Exists(directory)) throw PanelProblems.NotFound("Directory");
        var target = resolver.Resolve(directory, fileName);
        RejectProtectedGatePath(mutation, target);
        if (File.Exists(target) && !overwrite) throw PanelProblems.Conflict("FILE_EXISTS", "A file with this name already exists. Confirm replacement before uploading.");
        var temporary = target + $".mcpanel-{Guid.NewGuid():N}.upload";
        try
        {
            await using var source = file.OpenReadStream();
            await using var destination = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, true);
            var buffer = new byte[128 * 1024];
            long total = 0;
            int read;
            while ((read = await source.ReadAsync(buffer, cancellationToken)) > 0)
            {
                total += read;
                if (total > options.Value.MaxUploadBytes) throw new PanelException(413, "FILE_TOO_LARGE", "The uploaded file exceeds the configured limit.");
                await destination.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
            }
            await destination.FlushAsync(cancellationToken);
            if (overwrite && (!File.Exists(target) || string.IsNullOrEmpty(expectedRevision) ||
                (await DescribeAsync(mutation.Root, target, cancellationToken)).Revision != expectedRevision))
                throw PanelProblems.Conflict("FILE_REVISION_CONFLICT", "The replacement target changed. Review its current version before replacing it.");
            File.Move(temporary, target, overwrite);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
        if (permissions is not null) await permissions.NormalizeMutationAsync(serverId, target, CancellationToken.None);
    }

    public (string Path, string Name) Download(Guid serverId, string relativePath)
    {
        var access = RequireAccess(serverId);
        var path = resolver.Resolve(access.Root, relativePath, false);
        RejectProtectedGatePath(access, path);
        if (!File.Exists(path)) throw PanelProblems.NotFound("File");
        return (path, Path.GetFileName(path));
    }

    public async Task MoveAsync(Guid serverId, string sourceRelative, string destinationRelative, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(sourceRelative) || string.IsNullOrWhiteSpace(destinationRelative)) throw PanelProblems.Validation("Source and destination paths are required.");
        using var mutation = await AcquireMutationAsync(serverId, cancellationToken);
        var root = mutation.Root;
        var source = resolver.Resolve(root, sourceRelative, false);
        RejectProtectedGatePath(mutation, source);
        RejectProtectedContainer(mutation, source);
        var sourceIsFile = File.Exists(source);
        var sourceIsDirectory = Directory.Exists(source);
        if (!sourceIsFile && !sourceIsDirectory) throw PanelProblems.NotFound("Path");
        var destination = resolver.Resolve(root, destinationRelative);
        RejectProtectedGatePath(mutation, destination);
        RejectProtectedContainer(mutation, destination);
        if (File.Exists(destination) || Directory.Exists(destination)) throw PanelProblems.Conflict("VALIDATION_FAILED", "The destination already exists.");
        if (sourceIsDirectory && IsDescendant(destination, source))
            throw PanelProblems.Validation("A directory cannot be moved inside itself.");
        Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
        if (sourceIsFile) File.Move(source, destination);
        else Directory.Move(source, destination);
        if (permissions is not null) await permissions.NormalizeMutationsAsync(serverId, [source, destination], CancellationToken.None);
    }

    public async Task<DeletePreviewDto> PreviewDeleteAsync(Guid serverId, string relativePath, CancellationToken token)
    {
        using var mutation = await AcquireMutationAsync(serverId, token);
        return await InspectDeletionAsync(mutation, relativePath, token);
    }

    // Hash only the selected subtree, with stable ordering and unambiguous record boundaries.
    private async Task<DeletePreviewDto> InspectDeletionAsync(MutationLease mutation, string relativePath, CancellationToken token)
    {
        var path = resolver.Resolve(mutation.Root, relativePath, false);
        var relative = resolver.Relative(mutation.Root, path);
        if (relative == ".") throw PanelProblems.Validation("The server root cannot be deleted through the file manager.");
        RejectProtectedGatePath(mutation, path);
        RejectProtectedContainer(mutation, path);
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var pending = new Stack<string>();
        pending.Push(path);
        long size = 0;
        var files = 0;
        var modified = File.GetLastWriteTimeUtc(path);
        while (pending.TryPop(out var entry))
        {
            token.ThrowIfCancellationRequested();
            var attributes = File.GetAttributes(entry);
            if (attributes.HasFlag(FileAttributes.ReparsePoint))
                throw PanelProblems.Validation("Cannot confirm a deletion containing symbolic links.");
            var directory = attributes.HasFlag(FileAttributes.Directory);
            var name = resolver.Relative(mutation.Root, entry);
            var timestamp = File.GetLastWriteTimeUtc(entry);
            string? content = null;
            if (directory)
            {
                foreach (var child in Directory.EnumerateFileSystemEntries(entry).Order(StringComparer.Ordinal))
                    pending.Push(child);
            }
            else
            {
                var snapshot = await DescribeAsync(mutation.Root, entry, token);
                content = snapshot.Revision;
                size += snapshot.Size;
                files++;
            }
            digest.AppendData(System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(new { name, timestamp, content }));
        }
        return new(relative, Directory.Exists(path), size, files, modified, Convert.ToHexString(digest.GetHashAndReset()));
    }

    public async Task DeleteAsync(Guid serverId, string relativePath, CancellationToken cancellationToken, string? expectedRevision = null)
    {
        using var mutation = await AcquireMutationAsync(serverId, cancellationToken);
        var current = await InspectDeletionAsync(mutation, relativePath, cancellationToken);
        if (current.Revision != expectedRevision)
            throw PanelProblems.Conflict("FILE_REVISION_CONFLICT", "Deletion needs a fresh confirmation. Review the current contents before deleting.");
        var path = resolver.Resolve(mutation.Root, current.Path, false);
        if (File.Exists(path)) File.Delete(path);
        else if (Directory.Exists(path)) Directory.Delete(path, true);
        else throw PanelProblems.NotFound("Path");
        if (permissions is not null && path == mutation.Velocity?.ConfigPath)
            await permissions.NormalizeMutationAsync(serverId, path, CancellationToken.None);
    }

    private static void ValidateActivation(string source, string destination)
    {
        var destinationAttributes = Attributes(destination);
        if (destinationAttributes.HasValue)
        {
            RejectActivationLink(destinationAttributes.Value);
            if ((destinationAttributes.Value & FileAttributes.Directory) == 0)
                throw ArchivePathConflict();
        }

        foreach (var sourceFile in Directory.EnumerateFiles(source))
        {
            var targetAttributes = Attributes(Path.Combine(destination, Path.GetFileName(sourceFile)));
            if (!targetAttributes.HasValue) continue;
            RejectActivationLink(targetAttributes.Value);
            if ((targetAttributes.Value & FileAttributes.Directory) != 0)
                throw ArchivePathConflict();
        }

        foreach (var sourceDirectory in Directory.EnumerateDirectories(source))
        {
            var target = Path.Combine(destination, Path.GetFileName(sourceDirectory));
            var targetAttributes = Attributes(target);
            if (!targetAttributes.HasValue) continue;
            RejectActivationLink(targetAttributes.Value);
            if ((targetAttributes.Value & FileAttributes.Directory) == 0)
                throw ArchivePathConflict();
            ValidateActivation(sourceDirectory, target);
        }
    }

    private static FileAttributes? Attributes(string path)
    {
        try { return File.GetAttributes(path); }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    private static void RejectActivationLink(FileAttributes attributes)
    {
        if ((attributes & FileAttributes.ReparsePoint) != 0)
            throw new PanelException(400, "PATH_OUTSIDE_SERVER", "Extraction cannot merge through a symbolic link.");
    }

    private static PanelException ArchivePathConflict() =>
        PanelProblems.Conflict("VALIDATION_FAILED", "The archive contains a file that conflicts with an existing directory, or a directory that conflicts with an existing file.");

    private static bool IsDescendant(string candidate, string parent)
    {
        var prefix = parent.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        return candidate.StartsWith(prefix, comparison);
    }

    private ServerFileAccess RequireAccess(Guid serverId)
    {
        using (var db = stateFactory.CreateDbContext())
        {
            var server = db.Servers.AsNoTracking().SingleOrDefault(x => x.Id == serverId)
                ?? throw PanelProblems.NotFound("Server");
            var root = paths.Instance(serverId);
            if (!Directory.Exists(root)) throw PanelProblems.NotFound("Server directory");
            return new ServerFileAccess(root, server.Kind == ServerKind.Gate, VelocityScope(server.Kind, root));
        }
    }

    private async Task<MutationLease> AcquireMutationAsync(Guid serverId, CancellationToken cancellationToken)
    {
        var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        try
        {
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
                ?? throw PanelProblems.NotFound("Server");
            var processRunning = processStatus.IsRunning(serverId);
            var stateMatchesProcess = ServerLifecycle.IsStable(server.State, processRunning);
            if (server.RecoveryRequired) throw PanelProblems.Conflict("RECOVERY_REQUIRED", "Complete server recovery before changing files.");
            if (!stateMatchesProcess)
                throw PanelProblems.Conflict("SERVER_BUSY", "Files cannot be changed while the server is changing state.");

            var root = paths.Instance(serverId);
            if (!Directory.Exists(root)) throw PanelProblems.NotFound("Server directory");
            return new MutationLease(root, server.Kind == ServerKind.Gate, VelocityScope(server.Kind, root), serverLock);
        }
        catch
        {
            serverLock.Dispose();
            throw;
        }
    }

    private static void ValidateProtectedActivation(MutationLease mutation, string source, string destination)
    {
        foreach (var entry in Directory.EnumerateFileSystemEntries(source, "*", SearchOption.AllDirectories))
        {
            var relative = Path.GetRelativePath(source, entry);
            var target = Path.GetFullPath(Path.Combine(destination, relative));
            RejectProtectedGatePath(mutation, target);
        }
    }

    private static void RejectProtectedGatePath(ServerFileAccess access, string path) =>
        RejectProtected(access.Root, access.IsGate, access.Velocity, path);

    // The properties editor owns the port, advertised route and restart invariants.
    private static bool ManagedPropertyFile(string root, string path, bool gate, VelocitySecretScope? velocity) =>
        !gate && velocity is null && string.Equals(Path.GetRelativePath(root, path).Split(Path.DirectorySeparatorChar)[0],
            "server.properties", OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    private static void RejectProtectedGatePath(MutationLease mutation, string path)
    {
        RejectProtected(mutation.Root, mutation.IsGate, mutation.Velocity, path);
        if (ManagedPropertyFile(mutation.Root, path, mutation.IsGate, mutation.Velocity))
            throw PanelProblems.Conflict("MANAGED_CONFIGURATION", "Change server.properties in the Properties editor to keep ports and restart status consistent.");
    }

    private static void RejectProtected(string root, bool isGate, VelocitySecretScope? velocity, string path)
    {
        if (!IsProtected(root, isGate, velocity, path)) return;
        throw velocity is { ConfigTrusted: false } ? VelocityRepairRequired() : PanelProblems.NotFound("Path");
    }

    // Moving or deleting a directory that holds the Velocity secret would expose or replace it under another name.
    private static void RejectProtectedContainer(MutationLease mutation, string path)
    {
        if (mutation.Velocity is not { } velocity || !velocity.ContainsProtected(path)) return;
        throw velocity.ConfigTrusted ? PanelProblems.NotFound("Path") : VelocityRepairRequired();
    }

    // Without a trustworthy velocity.toml the configured secret file is unknown, so only velocity.toml stays reachable.
    // The same error covers every other path, so it reveals nothing about which file holds the secret.
    private static PanelException VelocityRepairRequired() =>
        PanelProblems.Conflict("VELOCITY_CONFIG_REPAIR_REQUIRED",
            "Files can only open velocity.toml until the panel can identify the forwarding secret safely. Check the TOML and its forwarding-secret-file path.");

    // Gate keeps secrets under keys/. Velocity reads its forwarding secret from a single file;
    // the Backends page reveals and replaces it, so the file browser never exposes it.
    private static bool IsProtected(string root, bool isGate, VelocitySecretScope? velocity, string path)
    {
        if (velocity is not null) return velocity.IsProtected(path);
        if (!isGate) return false;
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var candidate = Path.GetFullPath(path);
        var protectedRoot = Path.GetFullPath(Path.Combine(root, "keys"));
        return candidate.Equals(protectedRoot, comparison)
            || candidate.StartsWith(protectedRoot + Path.DirectorySeparatorChar, comparison);
    }

    // Never throws, so an invalid velocity.toml can still be opened and repaired from Files.
    private static VelocitySecretScope? VelocityScope(ServerKind kind, string root) =>
        kind == ServerKind.Velocity ? VelocityProxyService.SecretScope(root) : null;

    private record ServerFileAccess(string Root, bool IsGate, VelocitySecretScope? Velocity);

    private sealed class MutationLease(string root, bool isGate, VelocitySecretScope? velocity, IDisposable serverLock) : IDisposable
    {
        public string Root { get; } = root;
        public bool IsGate { get; } = isGate;
        public VelocitySecretScope? Velocity { get; } = velocity;
        public void Dispose() => serverLock.Dispose();
    }
}
