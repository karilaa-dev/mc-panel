using System.Formats.Tar;
using System.Globalization;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Runtime.Intrinsics.X86;
using System.Text.Json;
using System.Text.RegularExpressions;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;

namespace McPanel.Api.Services;

internal static partial class CalciteDistribution
{
    private const string BinDirectory = "calcite-bin";
    internal const string LaunchTarget = BinDirectory + "/calcite";
    internal const string ArchiveMarker = BinDirectory + "/archive-name";
    private static readonly Uri Index = new("https://calcitemc.com/api/releases.json");

    // Match the Linux installer's x86-64-v3 requirement, with the legacy build for older hosts.
    internal static string ArchiveName() => (OperatingSystem.IsLinux(), RuntimeInformation.ProcessArchitecture) switch
    {
        (true, Architecture.Arm64) => "calcite-linux-arm64.tar.gz",
        (true, Architecture.X64) => Avx2.IsSupported && Bmi1.IsSupported && Bmi2.IsSupported &&
            Fma.IsSupported && Lzcnt.IsSupported && (X86Base.CpuId(1, 0).Ecx & (1 << 22)) != 0 // MOVBE
                ? "calcite-linux-x64.tar.gz" : "calcite-linux-x64-v2.tar.gz",
        _ => throw PanelProblems.Validation("Calcite requires a Linux x86-64 or ARM64 host.")
    };

    internal static async Task<IReadOnlyDictionary<string, IReadOnlyList<PaperBuildDto>>> CatalogAsync(
        ValidatedDownloadClient http, CancellationToken token)
    {
        var archive = ArchiveName();
        using var index = await http.JsonAsync(Index, token, DownloadPolicy.Calcite);
        var builds = new Dictionary<string, List<PaperBuildDto>>(StringComparer.Ordinal);
        void Add(JsonElement item, string? version, bool nightly)
        {
            var tag = item.GetProperty("tag").GetString();
            if (string.IsNullOrEmpty(version) || version.Length > 64 || string.IsNullOrEmpty(tag) ||
                tag.Length > 64 || !(nightly ? NightlyTag() : StableTag()).IsMatch(tag)) return;
            if (!builds.TryGetValue(version, out var list)) builds[version] = list = [];
            list.Add(new(tag, nightly ? "Nightly" : "Stable", nightly, archive));
        }

        // Both lists are newest first. A stable release's own "version" is not its Minecraft version.
        foreach (var release in index.RootElement.GetProperty("releases").EnumerateArray())
            Add(release, release.GetProperty("minecraft").GetString(), false);
        foreach (var line in index.RootElement.GetProperty("lines").EnumerateArray())
            foreach (var build in line.GetProperty("builds").EnumerateArray())
                Add(build, line.GetProperty("version").GetString(), true);
        return builds.ToDictionary(x => x.Key, x => (IReadOnlyList<PaperBuildDto>)x.Value, StringComparer.Ordinal);
    }

    internal static async Task<InstallPlan> ResolveAsync(ValidatedDownloadClient http, string version,
        string? requestedBuild, bool includeExperimental, CancellationToken token, bool update = false)
    {
        var catalog = await CatalogAsync(http, token);
        // Installations prefer stable builds. Only updates are pinned to the installed channel.
        var build = catalog.GetValueOrDefault(version)?.FirstOrDefault(x => update
            ? x.Experimental == includeExperimental
            : (!x.Experimental || includeExperimental) && (requestedBuild is null || x.Id == requestedBuild))
            ?? throw PanelProblems.Validation("The selected Calcite build is unavailable for this Minecraft version or requires experimental builds.");
        var root = new Uri($"https://github.com/ellipog/calcite/releases/download/{build.Id}/");
        var sums = await http.StringAsync(new Uri(root, "SHA256SUMS"), token, DownloadPolicy.Calcite, 64 * 1024);
        var archive = build.DownloadName!;
        var matches = sums.Split('\n').Select(line => line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            .Where(parts => parts.Length == 2 && parts[1] == archive).ToList();
        if (matches.Count != 1 || matches[0][0].Length != 64 || !matches[0][0].All(Uri.IsHexDigit))
            throw new PanelException(502, "INSTALL_CHECKSUM_FAILED", $"Calcite did not publish a unique SHA-256 checksum for {archive}.");
        return new(ServerKind.Calcite, version, 0,
            new(new Uri(root, archive), "sha256", matches[0][0], null, archive, DownloadPolicy.Calcite),
            build.Id, Experimental: build.Experimental);
    }

    internal static async Task ExtractAsync(string archive, string stage, CancellationToken token)
    {
        if (!OperatingSystem.IsLinux()) throw PanelProblems.Validation("Calcite requires a Linux host.");
        var directory = Directory.CreateDirectory(Path.Combine(stage, BinDirectory));
        await using var input = File.OpenRead(archive);
        await using var gzip = new GZipStream(input, CompressionMode.Decompress);
        await using var tar = new TarReader(gzip);
        var extracted = new HashSet<string>(StringComparer.Ordinal);
        long remaining = 512L * 1024 * 1024;
        while (await tar.GetNextEntryAsync(cancellationToken: token) is { } entry)
        {
            if (entry.EntryType == TarEntryType.Directory && entry.Name is "calcite/" or "calcite") continue;
            if (entry.EntryType is not (TarEntryType.RegularFile or TarEntryType.V7RegularFile) ||
                entry.Name is not ("calcite/calcite" or "calcite/libwasmtime.so" or "calcite/LICENSE" or
                    "calcite/NOTICE" or "calcite/README.txt" or "calcite/THIRD_PARTY.txt") ||
                !extracted.Add(entry.Name) || entry.Length <= 0 || entry.Length > remaining || entry.DataStream is null)
                throw new InvalidDataException("Unexpected entry in the Calcite release archive.");
            remaining -= entry.Length;
            var target = Path.Combine(directory.FullName, Path.GetFileName(entry.Name));
            await using var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None, 131072, true);
            await entry.DataStream.CopyToAsync(output, token);
            if (output.Length != entry.Length) throw new InvalidDataException("Truncated Calcite release archive.");
        }
        if (!extracted.Contains("calcite/calcite")) throw new InvalidDataException("The Calcite executable is missing.");
        await File.WriteAllTextAsync(Path.Combine(stage, ArchiveMarker), Path.GetFileName(archive), token);
        MakeExecutable(stage);
    }

    internal static void ValidatePlatform(string root)
    {
        var host = ArchiveName();
        var marker = new FileInfo(new SafePathResolver().Resolve(root, ArchiveMarker));
        if (!marker.Exists || marker.Length is < 1 or > 64)
            throw new InvalidDataException("The Calcite export is missing a valid platform marker.");
        var archive = File.ReadAllText(marker.FullName);
        // The baseline x64 build also runs on hosts that support the newer instruction set.
        if (archive != host && !(archive == "calcite-linux-x64-v2.tar.gz" && host == "calcite-linux-x64.tar.gz"))
            throw new InvalidDataException($"The exported Calcite build is incompatible with this host. It requires {host}.");
    }

    internal static string Executable(string root)
    {
        if (!OperatingSystem.IsLinux() || new DirectoryInfo(root).LinkTarget is not null)
            throw PanelProblems.Validation("Calcite requires a local Linux instance directory.");
        var path = new SafePathResolver().Resolve(root, LaunchTarget);
        if (!File.Exists(path) || !File.GetUnixFileMode(path).HasFlag(UnixFileMode.UserExecute))
            throw PanelProblems.Conflict("OPERATION_FAILED", "The Calcite launcher is missing or not executable. Reinstall it from Runtime.");
        return path;
    }

    internal static void MakeExecutable(string root)
    {
        if (OperatingSystem.IsLinux())
            File.SetUnixFileMode(new SafePathResolver().Resolve(root, LaunchTarget, false),
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }

    internal static void ValidateSettings(string? javaRuntimeId, string? loader, string? installer)
    {
        if (!string.IsNullOrEmpty(javaRuntimeId) || loader is not null || installer is not null)
            throw PanelProblems.Validation("Calcite runs natively and does not use Java, a loader or an installer.");
    }

    internal static string[] Arguments(int port) => ["--nogui", "--port", port.ToString(CultureInfo.InvariantCulture)];

    [GeneratedRegex(@"\Av[0-9]+\.[0-9]+\.[0-9]+\z")]
    private static partial Regex StableTag();

    [GeneratedRegex(@"\A(?:(?:nightly|[0-9]+(?:\.[0-9]+){1,2})-[0-9]{4}-[0-9]{2}-[0-9]{2}(?:\.[0-9]+)?|nightly-[0-9]+(?:\.[0-9]+){1,2})\z")]
    private static partial Regex NightlyTag();
}
