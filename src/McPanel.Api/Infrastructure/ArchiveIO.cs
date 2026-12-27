using System.ComponentModel;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace McPanel.Api.Infrastructure;

public static class ArchiveIO
{
    public static IEnumerable<string> Files(string root) => Directory.EnumerateFiles(root, "*", new EnumerationOptions
    { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = false });

    public static IEnumerable<string> Directories(string root) => Directory.EnumerateDirectories(root, "*", new EnumerationOptions
    { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = false });

    /// <summary>
    /// Converts a native relative path to the slash-separated form used by archive entries and exclusion lists.
    /// Only the platform's own separator is converted, so on Linux a literal backslash stays part of its file name
    /// instead of turning into a folder boundary.
    /// </summary>
    public static string ToArchivePath(string nativeRelative) =>
        Path.DirectorySeparatorChar == '/' ? nativeRelative : nativeRelative.Replace(Path.DirectorySeparatorChar, '/');

    /// <summary>
    /// Walks a tree without following links, skipping every entry whose slash-separated relative path is in
    /// <paramref name="excluded"/>. An excluded directory is never opened, so its size does not matter.
    /// </summary>
    public static IEnumerable<FileSystemInfo> Walk(string root, IReadOnlySet<string> excluded)
    {
        var options = new EnumerationOptions { RecurseSubdirectories = false, AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = false };
        var pending = new Stack<DirectoryInfo>();
        pending.Push(new DirectoryInfo(root));
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var entry in directory.EnumerateFileSystemInfos("*", options))
            {
                if (excluded.Contains(ToArchivePath(Path.GetRelativePath(root, entry.FullName)))) continue;
                yield return entry;
                if (entry is DirectoryInfo child) pending.Push(child);
            }
        }
    }

    public static (long Bytes, int Entries) Measure(string root) => Measure(root, null);

    public static (long Bytes, int Entries) Measure(string root, IReadOnlySet<string>? excluded)
    {
        long bytes = 0; var entries = 0;
        if (!Directory.Exists(root)) return (0, 0);
        if (excluded is { Count: > 0 })
        {
            foreach (var file in Walk(root, excluded).OfType<FileInfo>()) { bytes = checked(bytes + file.Length); entries = checked(entries + 1); }
            return (bytes, entries);
        }
        foreach (var file in Files(root)) { bytes = checked(bytes + new FileInfo(file).Length); entries = checked(entries + 1); }
        return (bytes, entries);
    }

    public static DriveInfo DataDrive(string directory)
    {
        var fullPath = Path.GetFullPath(directory);
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var drive = DriveInfo.GetDrives()
            .Where(candidate =>
            {
                var mount = Path.GetFullPath(candidate.RootDirectory.FullName);
                var trimmed = Path.TrimEndingDirectorySeparator(mount);
                var prefix = Path.EndsInDirectorySeparator(mount) ? mount : mount + Path.DirectorySeparatorChar;
                return fullPath.Equals(trimmed, comparison) || fullPath.StartsWith(prefix, comparison);
            })
            .OrderByDescending(candidate => Path.GetFullPath(candidate.RootDirectory.FullName).Length)
            .FirstOrDefault() ?? throw new DriveNotFoundException($"No mounted filesystem contains {fullPath}.");
        return drive.IsReady ? drive : throw new DriveNotFoundException($"The filesystem containing {fullPath} is not ready.");
    }

    public static void RequireSpace(string directory, long bytes, long reserve)
    {
        if (DataDrive(directory).AvailableFreeSpace < checked(bytes + Math.Max(0, reserve)))
            throw new PanelException(409, "INSUFFICIENT_DISK_SPACE", "There is not enough free space for this operation and its recovery reserve.");
    }

    private static readonly object SpaceGate = new();
    private static readonly Dictionary<string, long> Reservations = new();
    public static (long Free, long Reserved) Space(string directory)
    {
        var drive = DataDrive(directory);
        lock (SpaceGate) return (drive.AvailableFreeSpace, Reservations.GetValueOrDefault(drive.Name));
    }

    public static IDisposable ReserveSpace(string directory, long bytes, long reserve)
    {
        var drive = DataDrive(directory);
        lock (SpaceGate)
        {
            var current = Reservations.GetValueOrDefault(drive.Name);
            if (bytes < 0 || drive.AvailableFreeSpace < checked(current + bytes + Math.Max(0, reserve)))
                throw new PanelException(409, "INSUFFICIENT_DISK_SPACE", "Concurrent operations would exceed the data filesystem capacity and recovery reserve.");
            Reservations[drive.Name] = checked(current + bytes);
            return new SpaceReservation(drive.Name, bytes);
        }
    }
    private sealed class SpaceReservation(string drive, long bytes) : IDisposable
    {
        private int _disposed;
        public void Dispose() { if (Interlocked.Exchange(ref _disposed, 1) == 0) lock (SpaceGate) Reservations[drive] -= bytes; }
    }

    private static async Task CopyStreamAsync(Stream input, Stream output, CancellationToken token, Func<long, Task>? progress)
    {
        if (progress is null) { await input.CopyToAsync(output, token); return; }
        var buffer = new byte[128 * 1024]; long copied = 0; int read;
        while ((read = await input.ReadAsync(buffer, token)) != 0)
        { await output.WriteAsync(buffer.AsMemory(0, read), token); copied += read; await progress(copied); }
    }

    public static async Task CopyAsync(string source, string destination, CancellationToken token, Func<long, Task>? progress = null, IReadOnlySet<string>? excluded = null)
    {
        Directory.CreateDirectory(destination);
        IEnumerable<string> files;
        if (excluded is { Count: > 0 })
        {
            var entries = Walk(source, excluded).ToArray();
            foreach (var directory in entries.OfType<DirectoryInfo>()) Directory.CreateDirectory(Path.Combine(destination, Path.GetRelativePath(source, directory.FullName)));
            files = entries.OfType<FileInfo>().Select(x => x.FullName);
        }
        else
        {
            foreach (var directory in Directories(source)) Directory.CreateDirectory(Path.Combine(destination, Path.GetRelativePath(source, directory)));
            files = Files(source);
        }
        long copied = 0;
        foreach (var file in files)
        {
            token.ThrowIfCancellationRequested();
            if (Path.GetFileName(file).Equals("session.lock", StringComparison.OrdinalIgnoreCase)) continue;
            var target = Path.Combine(destination, Path.GetRelativePath(source, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            await using var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 128 * 1024, true);
            await using var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, true);
            await CopyStreamAsync(input, output, token, progress is null ? null : bytes => progress(copied + bytes)); copied += input.Length;
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(target, File.GetUnixFileMode(file) & (UnixFileMode)511);
            if (progress is not null) await progress(copied);
        }
    }

    public static async Task CompressAsync(string source, string destination, CancellationToken token, Func<long, Task>? progress = null)
    {
        await using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, true);
        using var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true);
        foreach (var directory in Directories(source)) archive.CreateEntry(ToArchivePath(Path.GetRelativePath(source, directory)) + "/");
        long copied = 0;
        foreach (var file in Files(source))
        {
            token.ThrowIfCancellationRequested();
            var entry = archive.CreateEntry(ToArchivePath(Path.GetRelativePath(source, file)), CompressionLevel.Fastest);
            await using var entryStream = entry.Open();
            await using var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, true);
            await CopyStreamAsync(input, entryStream, token, progress is null ? null : bytes => progress(copied + bytes)); copied += input.Length;
            if (progress is not null) await progress(copied);
        }
    }

    public static async Task<long> CopyToNewFileAsync(
        Stream source, string path, long limit, Func<Exception> onExceeded, CancellationToken token)
    {
        await using var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 128 * 1024, true);
        var size = await CopyWithLimitAsync(source, output, 0, limit, onExceeded, token);
        await output.FlushAsync(token);
        return size;
    }

    public static async Task<long> CopyWithLimitAsync(
        Stream source, Stream destination, long total, long limit, Func<Exception> onExceeded, CancellationToken token)
    {
        var buffer = new byte[128 * 1024];
        int read;
        while ((read = await source.ReadAsync(buffer, token)) > 0)
        {
            total = checked(total + read);
            if (total > limit) throw onExceeded();
            await destination.WriteAsync(buffer.AsMemory(0, read), token);
        }
        return total;
    }

    public static async Task<string> Sha256Async(string file, CancellationToken token)
    {
        await using var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 128 * 1024, true);
        return Convert.ToHexString(await SHA256.HashDataAsync(input, token)).ToLowerInvariant();
    }

    public static async Task<string> Sha512Async(string file, CancellationToken token, bool uppercase = false)
    {
        await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 128 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
        var hex = Convert.ToHexString(await SHA512.HashDataAsync(stream, token));
        return uppercase ? hex : hex.ToLowerInvariant();
    }
}

public static class DurableFile
{
    private const int AtCurrentWorkingDirectory = -100;
    private static readonly bool ArmLinux = RuntimeInformation.ProcessArchitecture is Architecture.Arm64 or Architecture.Arm;
    internal static readonly int LinuxOpenDirectoryFlag = ArmLinux ? 0x4000 : 0x10000;
    internal static readonly int LinuxOpenNoFollowFlag = ArmLinux ? 0x8000 : 0x20000;
    internal const int LinuxOpenCloseOnExecFlag = 0x80000;
    private static readonly int OpenReadOnlyDirectoryNoFollow = LinuxOpenCloseOnExecFlag | LinuxOpenNoFollowFlag | LinuxOpenDirectoryFlag;

    public static void FlushDirectory(string directory)
    {
        if (!OperatingSystem.IsLinux()) return;
        var descriptor = OpenAt(AtCurrentWorkingDirectory, directory, OpenReadOnlyDirectoryNoFollow);
        if (descriptor < 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
        using var handle = new SafeFileHandle((IntPtr)descriptor, ownsHandle: true);
        if (Fsync(descriptor) != 0) throw new Win32Exception(Marshal.GetLastPInvokeError());
    }

    public static void WriteJournal<T>(string destination, T value, JsonSerializerOptions options, bool overwrite = true, bool uniqueTemp = true)
    {
        var directory = Path.GetDirectoryName(destination)!;
        Directory.CreateDirectory(directory);
        var temporary = uniqueTemp ? $"{destination}.{Guid.NewGuid():N}.tmp" : destination + ".tmp";
        try
        {
            using (var stream = new FileStream(temporary, uniqueTemp ? FileMode.CreateNew : FileMode.Create, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(stream, value, options);
                stream.Flush(true);
            }
            File.Move(temporary, destination, overwrite);
            FlushDirectory(directory);
        }
        finally { try { if (File.Exists(temporary)) File.Delete(temporary); } catch { } }
    }

    public static async Task WriteAtomicTextAsync(string destination, string content, CancellationToken token, UnixFileMode? mode = null, string tempSuffix = "tmp")
    {
        Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
        var temporary = $"{destination}.{tempSuffix}.{Guid.NewGuid():N}.tmp";
        try
        {
            await File.WriteAllTextAsync(temporary, content, new UTF8Encoding(false), token);
#pragma warning disable CA1416
            if (mode is { } unixMode && !OperatingSystem.IsWindows()) File.SetUnixFileMode(temporary, unixMode);
#pragma warning restore CA1416
            File.Move(temporary, destination, true);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }

    public static async Task WriteAtomicJsonAsync<T>(string destination, T value, JsonSerializerOptions? options, CancellationToken token, UnixFileMode? mode = null, bool flush = false)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
        var temporary = $"{destination}.{Guid.NewGuid():N}.tmp";
        try
        {
            await using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.Asynchronous))
            {
                await JsonSerializer.SerializeAsync(file, value, options, token);
                await file.FlushAsync(token);
                if (flush) file.Flush(true);
            }
#pragma warning disable CA1416
            if (mode is { } unixMode && !OperatingSystem.IsWindows()) File.SetUnixFileMode(temporary, unixMode);
#pragma warning restore CA1416
            File.Move(temporary, destination, true);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }

    public static async Task ReplaceWithCommitAsync(
        string destination,
        string temporary,
        string rollback,
        bool destinationExisted,
        string missingRollbackMessage,
        Func<CancellationToken, Task> writeTemp,
        Func<Task> commitDb,
        CancellationToken requestCancellationToken)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
        var activated = false;
        var committed = false;
        try
        {
            await writeTemp(requestCancellationToken);
            requestCancellationToken.ThrowIfCancellationRequested();
            if (destinationExisted) File.Replace(temporary, destination, rollback);
            else File.Move(temporary, destination);
            activated = true;
            await commitDb();
            committed = true;
        }
        finally
        {
            if (activated && !committed)
            {
                if (destinationExisted)
                {
                    if (!File.Exists(rollback)) throw new IOException(missingRollbackMessage);
                    if (File.Exists(destination)) File.Replace(rollback, destination, null);
                    else File.Move(rollback, destination);
                }
                else if (File.Exists(destination)) File.Delete(destination);
            }
            if (File.Exists(temporary)) File.Delete(temporary);
            if (File.Exists(rollback)) File.Delete(rollback);
        }
    }

    [DllImport("libc", EntryPoint = "openat", SetLastError = true)]
    private static extern int OpenAt(int dirfd, string pathname, int flags);

    [DllImport("libc", EntryPoint = "fsync", SetLastError = true)]
    private static extern int Fsync(int fd);
}
