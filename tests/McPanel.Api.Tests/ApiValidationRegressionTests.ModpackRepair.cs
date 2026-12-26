using System.IO.Compression;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using McPanel.Api.Data;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    private async Task<string> SeedModpackAsync(bool removed)
    {
        var dir = _paths!.ServerModpack(_serverId);
        Directory.CreateDirectory(dir);
        var index = new
        {
            formatVersion = 1,
            game = "minecraft",
            name = "Fixture Pack",
            versionId = "5.7",
            dependencies = new Dictionary<string, string> { ["minecraft"] = "1.21", ["fabric-loader"] = "0.16.0" },
            files = Array.Empty<object>()
        };
        File.WriteAllBytes(Path.Combine(dir, "source.mrpack"), TestArchives.CreateTextZipBytes(
            ("modrinth.index.json", JsonSerializer.Serialize(index)),
            ("overrides/config/main.cfg", "wrong layer"),
            ("server-overrides/config/main.cfg", "original")));
        var baseline = new
        {
            modpack = new { name = "Fixture Pack", version = "5.7", source = "Upload" },
            files = new[] { new { path = "config/main.cfg", size = 8, sha512 = Convert.ToHexString(SHA512.HashData("original"u8)) } },
            excludedOptionalFiles = Array.Empty<string>()
        };
        await File.WriteAllTextAsync(Path.Combine(dir, "baseline.json"), JsonSerializer.Serialize(baseline));
        await WithStateDbAsync(async db =>
        {
            var server = await db.Servers.SingleAsync(x => x.Id == _serverId);
            server.Kind = ServerKind.Fabric;
            server.Version = "1.21";
            server.LoaderVersion = "0.16.0";
            server.ModpackName = "Fixture Pack";
            server.ModpackVersion = "5.7";
            server.BackupExclusionsJson = "[\"config\"]";
            await db.SaveChangesAsync();
        });
        var folder = Path.Combine(_paths.Instance(_serverId), "config");
        Directory.CreateDirectory(folder);
        await File.WriteAllTextAsync(Path.Combine(folder, "user.cfg"), "personal");
        var target = Path.Combine(folder, "main.cfg");
        if (!removed) await File.WriteAllTextAsync(target, "replaced");
        return target;
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Modpack_repair_only_restores_the_reviewed_file_after_a_pinned_complete_snapshot(bool removed)
    {
        var target = await SeedModpackAsync(removed);
        var endpoint = $"/api/v1/servers/{_serverId}/modpack/repair";
        var plan = await _client!.GetFromJsonAsync<ModpackRepairPreviewDto>(endpoint + "?path=config/main.cfg");
        Assert.True(plan!.Ready);
        Assert.Equal(removed ? (long?)null : 8, plan.CurrentBytes);
        Assert.Equal(8, plan.OriginalBytes);
        using var queued = await SendJsonAsync(HttpMethod.Post, endpoint, JsonSerializer.Serialize(new { plan.Path, plan.Revision, confirmBackup = true }));
        Assert.Equal(HttpStatusCode.Accepted, queued.StatusCode);
        var job = await WaitForJobAsync((await queued.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
        Assert.True(job.GetProperty("state").GetString() == "Completed", job.ToString());
        Assert.Equal("original", await File.ReadAllTextAsync(target));
        Assert.Equal("personal", await File.ReadAllTextAsync(Path.Combine(Path.GetDirectoryName(target)!, "user.cfg")));
        var id = job.GetProperty("resultBackupId").GetGuid();
        var backup = await WithStateDbAsync(db => db.Backups.SingleAsync(x => x.Id == id));
        Assert.True(backup.Pinned);
        using var archive = ZipFile.OpenRead(Path.Combine(_paths!.ServerBackups(_serverId), backup.FileName));
        Assert.NotNull(archive.GetEntry("config/user.cfg"));
        if (!removed)
        {
            using var reader = new StreamReader(archive.GetEntry("config/main.cfg")!.Open());
            Assert.Equal("replaced", await reader.ReadToEndAsync());
        }
        using var identical = await _client!.GetAsync(endpoint + "?path=config/main.cfg");
        await AssertProblemAsync(identical, HttpStatusCode.Conflict, "PACK_MATCH");
    }

    [Fact]
    public async Task Modpack_repair_refuses_untracked_managed_changed_and_running_targets()
    {
        var target = await SeedModpackAsync(false);
        var endpoint = $"/api/v1/servers/{_serverId}/modpack/repair";
        var plan = await _client!.GetFromJsonAsync<ModpackRepairPreviewDto>(endpoint + "?path=config/main.cfg");
        using var unmanaged = await _client!.GetAsync(endpoint + "?path=config/user.cfg");
        Assert.Equal(HttpStatusCode.NotFound, unmanaged.StatusCode);
        using var properties = await _client!.GetAsync(endpoint + "?path=server.properties");
        await AssertProblemAsync(properties, HttpStatusCode.Conflict, "MANAGED_CONFIGURATION");
        using var unconfirmed = await SendJsonAsync(HttpMethod.Post, endpoint, JsonSerializer.Serialize(new { plan!.Path, plan.Revision, confirmBackup = false }));
        Assert.Equal(HttpStatusCode.BadRequest, unconfirmed.StatusCode);
        await File.WriteAllTextAsync(target, "different");
        using var queued = await SendJsonAsync(HttpMethod.Post, endpoint, JsonSerializer.Serialize(new { plan.Path, plan.Revision, confirmBackup = true }));
        var job = await WaitForJobAsync((await queued.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
        Assert.Equal("Failed", job.GetProperty("state").GetString());
        Assert.Equal("different", await File.ReadAllTextAsync(target));
        Assert.Empty(await WithStateDbAsync(db => db.Backups.Where(x => x.ServerId == _serverId).ToListAsync()));
        await SetServerStateAsync(ServerState.Running);
        using var running = await _client!.GetAsync(endpoint + "?path=config/main.cfg");
        await AssertProblemAsync(running, HttpStatusCode.Conflict, "SERVER_NOT_STOPPED");
    }
}
