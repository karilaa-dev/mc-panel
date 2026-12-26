using System.IO.Compression;
using System.Text.Json;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

internal sealed record RepairFile(string Relative, string Target, string Archive, string? Entry,
    ModpackService.PackFile? Download, string Sha512, long Size, long? CurrentSize, string Revision,
    string Name, string Version);

public sealed partial class ModpackService
{
    private static Uri DownloadFor(PackFile file)
    {
        foreach (var value in file.Downloads)
        {
            if (!Uri.TryCreate(value, UriKind.Absolute, out var uri)) continue;
            try { ValidatedDownloadClient.Validate(uri, DownloadPolicy.Mrpack); return uri; }
            catch (PanelException) { }
        }
        throw new PanelException(502, "INSTALL_DOWNLOAD_REJECTED", $"No allowed download URL was provided for {file.Path}.");
    }

    internal async Task<RepairFile> RepairFileAsync(Guid id, string relative, CancellationToken token)
    {
        var path = NormalizeTarget(relative);
        if (path.Split('/')[0].Equals("server.properties", StringComparison.OrdinalIgnoreCase))
            throw PanelProblems.Conflict("MANAGED_CONFIGURATION", "Review server.properties in the Properties editor.");
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(s => s.Id == id, token)
            ?? throw PanelProblems.NotFound("Server");
        if (server.State != ServerState.Stopped || server.RecoveryRequired)
            throw PanelProblems.Conflict("SERVER_NOT_STOPPED", "Stop the server and finish any recovery before repairing a pack file.");
        if (server.Kind is ServerKind.Velocity or ServerKind.Gate || string.IsNullOrEmpty(server.ModpackName))
            throw PanelProblems.Validation("This instance does not have an installed modpack.");
        var baselineFile = resolver.Resolve(paths.Modpacks, $"{id:N}/baseline.json", false);
        var archive = resolver.Resolve(paths.Modpacks, $"{id:N}/source.mrpack", false);
        var baseline = JsonSerializer.Deserialize<PackBaseline>(await File.ReadAllTextAsync(baselineFile, token), JsonOptions);
        var expected = baseline?.Files.SingleOrDefault(f => f.Path == path) ?? throw PanelProblems.NotFound("Tracked file");
        if (expected.Size < 0 || expected.Size > options.Value.MaxExtractedBytes)
            throw PanelProblems.Validation("This file exceeds the configured extraction limit.");
        var parsed = await ParseAsync(archive, token);
        if (baseline!.Modpack.Version != server.ModpackVersion || baseline.Modpack.Name != server.ModpackName ||
            parsed.Version != baseline.Modpack.Version || parsed.Name != baseline.Modpack.Name ||
            parsed.MinecraftVersion != server.Version || parsed.Kind != server.Kind)
            throw PanelProblems.Conflict("PACK_CHANGED", "The source pack does not match this server and its installed version. Review the current software before repairing.");
        using var zip = ZipFile.OpenRead(archive);
        // Layer priority mirrors installation. Only the selected baseline entry is ever extracted.
        var entry = zip.GetEntry("server-overrides/" + path) ?? zip.GetEntry("overrides/" + path);
        var download = entry is null ? parsed.Files.SingleOrDefault(f => f.Path == path && f.Server != PackEnvironment.Unsupported) : null;
        if (entry is not null ? entry.Length != expected.Size : download is null || download.Size != expected.Size ||
            !string.Equals(download.Sha512, expected.Sha512, StringComparison.OrdinalIgnoreCase))
            throw PanelProblems.Conflict("PACK_ORIGINAL_UNAVAILABLE", "The source pack does not contain a matching original. Use a verified backup.");
        if (download is not null) _ = DownloadFor(download);
        var target = resolver.Resolve(paths.Instance(id), path);
        if (Directory.Exists(target)) throw PanelProblems.Conflict("PATH_CHANGED", "A directory now occupies this file path.");
        var info = new FileInfo(target);
        string? current = info.Exists ? await Sha512Async(target, token) : null;
        if (string.Equals(current, expected.Sha512, StringComparison.OrdinalIgnoreCase))
            throw PanelProblems.Conflict("PACK_MATCH", "This file already matches the original. Rescan changes.");
        var revision = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            JsonSerializer.SerializeToUtf8Bytes(new { id, path, server.ModpackVersion, server.Version, current, expected.Sha512, entry = entry?.FullName })));
        return new(path, target, archive, entry?.FullName, download, expected.Sha512, expected.Size,
            info.Exists ? info.Length : null, revision, parsed.Name, parsed.Version);
    }

    internal async Task WriteOriginalAsync(RepairFile file, string destination, CancellationToken token)
    {
        if (file.Entry is not null)
        {
            using var archive = ZipFile.OpenRead(file.Archive);
            var entry = archive.GetEntry(file.Entry) ?? throw PanelProblems.NotFound("Original file");
            await using var stream = entry.Open();
            await using var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None, 131072, true);
            await ArchiveIO.CopyWithLimitAsync(stream, output, 0, file.Size, () =>
                PanelProblems.Validation("The pack entry exceeds its original size."), token);
        }
        else if (file.Download is { } download)
        {
            await downloads.DownloadAsync(new(DownloadFor(download), "sha512", file.Sha512, file.Size,
                Path.GetFileName(file.Relative), DownloadPolicy.Mrpack), destination, token);
        }
        if (new FileInfo(destination).Length != file.Size ||
            !string.Equals(await Sha512Async(destination, token), file.Sha512, StringComparison.OrdinalIgnoreCase))
            throw PanelProblems.Conflict("PACK_FILE_CHANGED", "The source bytes do not match the original installation. No file was replaced.");
    }
}
