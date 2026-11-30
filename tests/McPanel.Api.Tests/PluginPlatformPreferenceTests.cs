using System.Collections.Concurrent;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Hubs;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Tests;

/// <summary>
/// A Paper server picks Paper builds automatically, as the catalog does, and an install that would
/// collide with a different copy of a plugin asks for a confirmed replacement instead of failing.
/// </summary>
public sealed class PluginPlatformPreferenceTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), $"mcpanel-plugin-platform-tests-{Guid.NewGuid():N}");

    private static readonly byte[] InstalledPaper = Jar("name: Motd\nversion: 1.0\nmain: example.Motd\n# paper 1.0\n");
    private static readonly byte[] PaperUpdate = Jar("name: Motd\nversion: 1.1\nmain: example.Motd\n# paper 1.1\n");
    private static readonly byte[] SpigotUpdate = Jar("name: Motd\nversion: 1.1\nmain: example.Motd\n# spigot 1.1\n");
    private static readonly byte[] LocalSpigot = Jar("name: Motd\nversion: 0.9\nmain: example.Motd\n# local spigot build\n");
    private static readonly byte[] VelocityBuild = Jar("name: Motd\nversion: 1.1\nmain: example.Motd\n# velocity 1.1\n");

    [Fact]
    public async Task Paper_update_check_prefers_the_paper_build_over_a_newer_spigot_build_of_the_same_release()
    {
        var fixture = await CreateAsync();
        fixture.Handler.Identities[Sha512(InstalledPaper)] = Version("motd-1.0-paper", "1.0", "Motd-1.0-paper.jar", InstalledPaper, "2026-06-01T00:00:00Z", "paper");
        // The Spigot build was published after the Paper build; the old single any-loader query picked it.
        fixture.Handler.UpdateByLoader["paper"] = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        fixture.Handler.UpdateByLoader["spigot"] = Version("motd-1.1-spigot", "1.1", "Motd-1.1-spigot.jar", SpigotUpdate, "2026-07-02T00:00:00Z", "spigot", "bukkit");
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.0-paper.jar"), InstalledPaper);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        var row = await SingleRowAsync(fixture);
        Assert.Equal("motd-1.1-paper", row.LatestVersionId);
        // The preferred tier answered, so broader platforms were never asked.
        var request = Assert.Single(fixture.Handler.UpdateRequests);
        Assert.Equal(["paper"], request);
        Assert.StartsWith("paper!>spigot>bukkit>purpur|", row.CheckedFor);
    }

    [Fact]
    public async Task Paper_update_check_falls_back_to_a_spigot_build_only_when_no_paper_build_exists()
    {
        var fixture = await CreateAsync();
        fixture.Handler.Identities[Sha512(InstalledPaper)] = Version("motd-1.0", "1.0", "Motd-1.0.jar", InstalledPaper, "2026-06-01T00:00:00Z", "spigot");
        fixture.Handler.UpdateByLoader["spigot"] = Version("motd-1.1-spigot", "1.1", "Motd-1.1.jar", SpigotUpdate, "2026-07-02T00:00:00Z", "spigot");
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.0.jar"), InstalledPaper);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        Assert.Equal("motd-1.1-spigot", (await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal([["paper"], ["spigot"]], fixture.Handler.UpdateRequests.ToArray());
    }

    [Fact]
    public async Task A_result_recorded_under_the_old_any_loader_check_is_checked_again_at_once()
    {
        var fixture = await CreateAsync();
        fixture.Handler.Identities[Sha512(InstalledPaper)] = Version("motd-1.0-paper", "1.0", "Motd-1.0-paper.jar", InstalledPaper, "2026-06-01T00:00:00Z", "paper");
        fixture.Handler.UpdateByLoader["paper"] = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.0-paper.jar"), InstalledPaper);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        await using (var db = await fixture.State.CreateDbContextAsync())
        {
            var row = await db.ExtensionFiles.SingleAsync(x => x.ServerId == fixture.ServerId);
            row.LatestVersionId = "motd-1.1-spigot";
            row.CheckedFor = "paper,purpur,spigot,bukkit|1.21.1";
            await db.SaveChangesAsync();
        }

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        Assert.Equal("motd-1.1-paper", (await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal(2, fixture.Handler.UpdateRequests.Count);
    }

    [Fact]
    public async Task An_installed_spigot_build_is_offered_the_paper_build_of_the_same_release_even_if_published_first()
    {
        var fixture = await CreateAsync();
        fixture.Handler.Identities[Sha512(SpigotUpdate)] = Version("motd-1.1-spigot", "1.1", "Motd-1.1-spigot.jar", SpigotUpdate, "2026-07-02T00:00:00Z", "spigot", "bukkit");
        fixture.Handler.UpdateByLoader["paper"] = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.1-spigot.jar"), SpigotUpdate);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        var row = await SingleRowAsync(fixture);
        Assert.Equal("motd-1.1-paper", row.LatestVersionId);
        Assert.Equal("1.1", row.LatestVersionNumber);
        Assert.Equal([["paper"]], fixture.Handler.UpdateRequests.ToArray());
    }

    [Fact]
    public async Task An_older_paper_build_rules_out_a_newer_spigot_release_until_no_paper_build_exists()
    {
        var fixture = await CreateAsync();
        var installed = Jar("name: Motd\nversion: 1.2\nmain: example.Motd\n# spigot 1.2\n");
        var newer = Jar("name: Motd\nversion: 1.3\nmain: example.Motd\n# spigot 1.3\n");
        fixture.Handler.Identities[Sha512(installed)] = Version("motd-1.2-spigot", "1.2", "Motd-1.2-spigot.jar", installed, "2026-08-01T00:00:00Z", "spigot");
        // Paper builds stopped at 1.1, while Spigot has a newer 1.3.
        fixture.Handler.UpdateByLoader["paper"] = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        fixture.Handler.UpdateByLoader["spigot"] = Version("motd-1.3-spigot", "1.3", "Motd-1.3-spigot.jar", newer, "2026-09-01T00:00:00Z", "spigot");
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.2-spigot.jar"), installed);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        // The Paper build settles it: no downgrade, and Spigot is never asked.
        Assert.Null((await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal([["paper"]], fixture.Handler.UpdateRequests.ToArray());

        // With no compatible Paper build, the newer Spigot release is offered.
        fixture.Handler.UpdateByLoader.TryRemove("paper", out _);
        await fixture.Index.RefreshAsync(fixture.ServerId, force: true, CancellationToken.None);
        Assert.Equal("motd-1.3-spigot", (await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal([["paper"], ["paper"], ["spigot"]], fixture.Handler.UpdateRequests.ToArray());
    }

    [Theory]
    [InlineData("other-project")]
    [InlineData("no-jar")]
    [InlineData("other-minecraft")]
    [InlineData("other-loader")]
    public async Task A_paper_answer_that_is_not_installable_for_the_file_does_not_stop_the_spigot_fallback(string defect)
    {
        var fixture = await CreateAsync();
        var newer = Jar("name: Motd\nversion: 1.3\nmain: example.Motd\n# spigot 1.3\n");
        fixture.Handler.Identities[Sha512(InstalledPaper)] = Version("motd-1.0", "1.0", "Motd-1.0.jar", InstalledPaper, "2026-06-01T00:00:00Z", "spigot");
        var paper = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        fixture.Handler.UpdateByLoader["paper"] = defect switch
        {
            "other-project" => paper.Replace("\"project_id\":\"motd\"", "\"project_id\":\"other\""),
            "no-jar" => paper.Replace("Motd-1.1-paper.jar", "Motd-1.1-paper.zip"),
            "other-minecraft" => paper.Replace("\"game_versions\":[\"1.21.1\"]", "\"game_versions\":[\"1.20.4\"]"),
            _ => paper.Replace("\"loaders\":[\"paper\"]", "\"loaders\":[\"fabric\"]")
        };
        fixture.Handler.UpdateByLoader["spigot"] = Version("motd-1.3-spigot", "1.3", "Motd-1.3-spigot.jar", newer, "2026-09-01T00:00:00Z", "spigot");
        // The project's Paper listing has nothing installable either, so there is no Paper build.
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|paper"] = $"[{fixture.Handler.UpdateByLoader["paper"]}]";
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.0.jar"), InstalledPaper);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        Assert.Equal("motd-1.3-spigot", (await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal([["paper"], ["spigot"]], fixture.Handler.UpdateRequests.ToArray());
        Assert.Equal(["paper"], fixture.Handler.VersionListLoaders.ToArray());
    }

    [Fact]
    public async Task A_zip_only_newest_paper_release_falls_back_to_the_newest_installable_paper_jar_not_spigot()
    {
        var fixture = await CreateAsync();
        var copy = Jar("name: MotdCopy\nversion: 1.0\nmain: example.MotdCopy\n# paper 1.0 copy\n");
        var newer = Jar("name: Motd\nversion: 1.3\nmain: example.Motd\n# spigot 1.3\n");
        var beta = Jar("name: Motd\nversion: 1.2.5\nmain: example.Motd\n# paper beta\n");
        fixture.Handler.Identities[Sha512(InstalledPaper)] = Version("motd-1.0", "1.0", "Motd-1.0.jar", InstalledPaper, "2026-06-01T00:00:00Z", "paper");
        fixture.Handler.Identities[Sha512(copy)] = Version("motd-1.0-copy", "1.0", "MotdCopy-1.0.jar", copy, "2026-06-01T00:00:00Z", "paper");
        // The update endpoint answers with the newest Paper release only, and it ships a ZIP.
        var zipOnly = Version("motd-1.2-paper", "1.2", "Motd-1.2-paper.zip", PaperUpdate, "2026-08-01T00:00:00Z", "paper");
        fixture.Handler.UpdateByLoader["paper"] = zipOnly;
        fixture.Handler.UpdateByLoader["spigot"] = Version("motd-1.3-spigot", "1.3", "Motd-1.3-spigot.jar", newer, "2026-09-01T00:00:00Z", "spigot");
        // Newest first: a beta JAR the release channel ignores, another project, a malformed entry,
        // the ZIP release, a Paper JAR without a version ID, then the installable Paper 1.1 JAR.
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|paper"] = $$"""
            [
              {{Version("motd-1.2.5-beta", "1.2.5", "Motd-1.2.5-paper.jar", beta, "2026-08-20T00:00:00Z", "paper").Replace("\"version_type\":\"release\"", "\"version_type\":\"beta\"")}},
              {{Version("other-1.4", "1.4", "Other-1.4.jar", newer, "2026-08-15T00:00:00Z", "paper").Replace("\"project_id\":\"motd\"", "\"project_id\":\"other\"")}},
              {"id":"broken","project_id":"motd"},
              {{zipOnly}},
              {{Version("motd-1.1.5-paper", "1.1.5", "Motd-1.1.5-paper.jar", PaperUpdate, "2026-07-15T00:00:00Z", "paper").Replace("\"id\":\"motd-1.1.5-paper\",", "")}},
              {{Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper")}}
            ]
            """;
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.0.jar"), InstalledPaper);
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "MotdCopy-1.0.jar"), copy);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        await using var db = await fixture.State.CreateDbContextAsync();
        var rows = await db.ExtensionFiles.AsNoTracking().OrderBy(x => x.FileName).ToListAsync();
        Assert.Equal(2, rows.Count);
        Assert.All(rows, row => Assert.Equal("motd-1.1-paper", row.LatestVersionId));
        // Spigot is never asked, and the project's Paper versions are read once for both files.
        Assert.Equal([["paper"]], fixture.Handler.UpdateRequests.ToArray());
        Assert.Equal(["paper"], fixture.Handler.VersionListLoaders.ToArray());
    }

    [Fact]
    public async Task An_older_installable_paper_jar_behind_a_zip_only_release_still_rules_out_a_newer_spigot_release()
    {
        var fixture = await CreateAsync();
        var installed = Jar("name: Motd\nversion: 1.2\nmain: example.Motd\n# spigot 1.2\n");
        var newer = Jar("name: Motd\nversion: 1.3\nmain: example.Motd\n# spigot 1.3\n");
        fixture.Handler.Identities[Sha512(installed)] = Version("motd-1.2-spigot", "1.2", "Motd-1.2-spigot.jar", installed, "2026-08-01T00:00:00Z", "spigot");
        var zipOnly = Version("motd-1.4-paper", "1.4", "Motd-1.4-paper.zip", PaperUpdate, "2026-10-01T00:00:00Z", "paper");
        fixture.Handler.UpdateByLoader["paper"] = zipOnly;
        fixture.Handler.UpdateByLoader["spigot"] = Version("motd-1.3-spigot", "1.3", "Motd-1.3-spigot.jar", newer, "2026-09-01T00:00:00Z", "spigot");
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|paper"] =
            $"[{zipOnly},{Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper")}]";
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.2-spigot.jar"), installed);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        // Paper 1.1 is installable, so it settles the file: no downgrade, and no Spigot.
        Assert.Null((await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal([["paper"]], fixture.Handler.UpdateRequests.ToArray());
        Assert.Equal(["paper"], fixture.Handler.VersionListLoaders.ToArray());
    }

    [Fact]
    public async Task No_paper_answer_at_all_falls_back_to_spigot_without_reading_the_project()
    {
        var fixture = await CreateAsync();
        var newer = Jar("name: Motd\nversion: 1.3\nmain: example.Motd\n# spigot 1.3\n");
        fixture.Handler.Identities[Sha512(InstalledPaper)] = Version("motd-1.0", "1.0", "Motd-1.0.jar", InstalledPaper, "2026-06-01T00:00:00Z", "spigot");
        fixture.Handler.UpdateByLoader["spigot"] = Version("motd-1.3-spigot", "1.3", "Motd-1.3-spigot.jar", newer, "2026-09-01T00:00:00Z", "spigot");
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.0.jar"), InstalledPaper);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        Assert.Equal("motd-1.3-spigot", (await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal([["paper"], ["spigot"]], fixture.Handler.UpdateRequests.ToArray());
        Assert.Empty(fixture.Handler.VersionListLoaders);
    }

    [Fact]
    public async Task Automatic_selection_takes_an_older_paper_build_over_a_newer_spigot_one_and_spigot_only_without_paper()
    {
        var fixture = await CreateAsync();
        var newer = Jar("name: Motd\nversion: 1.3\nmain: example.Motd\n# spigot 1.3\n");
        var paper = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        var spigot = Version("motd-1.3-spigot", "1.3", "Motd-1.3-spigot.jar", newer, "2026-09-01T00:00:00Z", "spigot");
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|paper"] = $"[{paper}]";
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|spigot"] = $"[{spigot}]";

        var chosen = await fixture.Modrinth.PreferredVersionAsync("motd", fixture.ServerId, plugin: true, CancellationToken.None);
        Assert.Equal("motd-1.1-paper", chosen?.Id);
        Assert.Equal(["paper"], fixture.Handler.VersionListLoaders.ToArray());

        // A Paper listing with nothing installable (no JAR) does not count as a Paper build.
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|paper"] = $"[{paper.Replace("Motd-1.1-paper.jar", "Motd-1.1-paper.zip")}]";
        chosen = await fixture.Modrinth.PreferredVersionAsync("motd", fixture.ServerId, plugin: true, CancellationToken.None);
        Assert.Equal("motd-1.3-spigot", chosen?.Id);

        // Nor does a Paper listing of another project's version.
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|paper"] = $"[{paper.Replace("\"project_id\":\"motd\"", "\"project_id\":\"other\"")}]";
        chosen = await fixture.Modrinth.PreferredVersionAsync("motd", fixture.ServerId, plugin: true, CancellationToken.None);
        Assert.Equal("motd-1.3-spigot", chosen?.Id);

        // No Paper build at all: Spigot.
        fixture.Handler.VersionsByLoader["/v2/project/motd/version|paper"] = "[]";
        chosen = await fixture.Modrinth.PreferredVersionAsync("motd", fixture.ServerId, plugin: true, CancellationToken.None);
        Assert.Equal("motd-1.3-spigot", chosen?.Id);
    }

    [Theory]
    [InlineData(ServerKind.Paper, "Motd-spigot.jar*,Motd-paper.jar", "Motd-paper.jar")]
    [InlineData(ServerKind.Paper, "Motd.jar*,Motd-sources.jar", "Motd.jar")]
    [InlineData(ServerKind.Paper, "Motd-bukkit.jar*,Motd-sources.jar", "Motd-bukkit.jar")]
    [InlineData(ServerKind.Paper, "Motd-sources.jar,Motd-spigot.jar", "Motd-spigot.jar")]
    // A sources or API JAR named for Paper never beats the runnable build beside it.
    [InlineData(ServerKind.Paper, "Motd.jar*,Motd-paper-sources.jar", "Motd.jar")]
    [InlineData(ServerKind.Paper, "Motd-paper-api.jar,Motd-spigot.jar", "Motd-spigot.jar")]
    // A dev or API build shares those words with its sources and javadoc JARs but still beats them.
    [InlineData(ServerKind.Paper, "Motd-2.0-dev.jar*,Motd-paper-2.0-dev-sources.jar", "Motd-2.0-dev.jar")]
    [InlineData(ServerKind.Paper, "Motd-paper-2.0-dev-sources.jar,Motd-2.0-dev.jar", "Motd-2.0-dev.jar")]
    [InlineData(ServerKind.Paper, "Motd-paper-api-javadoc.jar,Motd-api.jar*", "Motd-api.jar")]
    [InlineData(ServerKind.Velocity, "Motd-paper-sources.jar*,Motd.jar", "Motd-paper-sources.jar")]
    [InlineData(ServerKind.Paper, "Motd-velocity.jar,Motd-1.0.jar", "Motd-1.0.jar")]
    // No Paper build: a Spigot build it runs beats a primary build for a platform it cannot run.
    [InlineData(ServerKind.Paper, "Motd-velocity.jar*,Motd-spigot.jar", "Motd-spigot.jar")]
    [InlineData(ServerKind.Paper, "Motd-velocity.jar*,Motd-purpur.jar,Motd-bukkit.jar", "Motd-bukkit.jar")]
    // Every other server keeps the primary JAR, or the first one, as before.
    [InlineData(ServerKind.Velocity, "Motd-paper.jar*,Motd-velocity.jar", "Motd-paper.jar")]
    [InlineData(ServerKind.Velocity, "Motd-paper.jar,Motd-velocity.jar", "Motd-paper.jar")]
    [InlineData(ServerKind.Forge, "Mod-neoforge.jar*,Mod-forge.jar", "Mod-neoforge.jar")]
    [InlineData(ServerKind.NeoForge, "Mod-forge.jar*,Mod-neoforge.jar", "Mod-forge.jar")]
    public void The_installed_jar_is_the_build_named_for_the_server_platform(ServerKind kind, string files, string expected)
    {
        var parsed = files.Split(',').Select(x => new ModrinthFile(
            new Uri($"https://cdn.modrinth.com/data/x/{x.TrimEnd('*')}"), x.TrimEnd('*'), 1, "", "", x.EndsWith('*'))).ToList();
        Assert.Equal(expected, ModrinthService.PreferredJar(parsed, ModrinthService.JarPlatforms(kind))!.FileName);
    }

    [Fact]
    public async Task The_catalog_lists_the_file_the_installer_downloads_on_paper()
    {
        var fixture = await CreateAsync();
        var version = MultiFileVersion("motd-1.1", "1.1", "2026-07-01T00:00:00Z", ["paper", "spigot", "velocity"],
            ("Motd-1.1-velocity.jar", VelocityBuild, true), ("Motd-1.1-spigot.jar", SpigotUpdate, false));
        fixture.Handler.Responses["/v2/project/motd/version"] = $"[{version}]";
        fixture.Handler.Responses["/v2/version/motd-1.1"] = version;

        // Filtered by the Spigot loader or not, the list shows the build the installer picks.
        foreach (var loader in new string?[] { null, "spigot" })
        {
            var listed = Assert.Single(await fixture.Modrinth.VersionsAsync(
                "motd", fixture.ServerId, "plugin", null, loader, CancellationToken.None));
            Assert.Equal("Motd-1.1-spigot.jar", listed.FileName);
            Assert.Equal(Sha512(SpigotUpdate), listed.FileSha512, ignoreCase: true);
        }
        var (_, _, file) = await fixture.Modrinth.ResolvePluginAsync(fixture.ServerId, "motd", "motd-1.1", CancellationToken.None);
        Assert.Equal("Motd-1.1-spigot.jar", file.FileName);
    }

    [Theory]
    [InlineData("1.1", "1.2", -1)]
    [InlineData("1.10", "1.9", 1)]
    [InlineData("v1.2", "1.2.0", 0)]
    [InlineData("1.2-beta", "1.1", null)]
    [InlineData("1.21.1-2.0", "2.1", null)]
    public void Release_numbers_compare_only_when_both_are_plain_numbers(string left, string right, int? expected) =>
        Assert.Equal(expected, ExtensionIndexService.CompareReleaseNumbers(left, right) is { } value ? Math.Sign(value) : null);

    [Fact]
    public async Task A_plainly_older_paper_release_published_later_is_not_offered_over_a_newer_spigot_build()
    {
        var fixture = await CreateAsync();
        var installed = Jar("name: Motd\nversion: 1.2\nmain: example.Motd\n# spigot 1.2\n");
        fixture.Handler.Identities[Sha512(installed)] = Version("motd-1.2-spigot", "1.2", "Motd-1.2-spigot.jar", installed, "2026-08-01T00:00:00Z", "spigot");
        // A 1.1 backport for Paper, published after the installed 1.2.
        fixture.Handler.UpdateByLoader["paper"] = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-09-01T00:00:00Z", "paper");
        fixture.Handler.UpdateByLoader["spigot"] = fixture.Handler.Identities[Sha512(installed)];
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.2-spigot.jar"), installed);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);

        Assert.Null((await SingleRowAsync(fixture)).LatestVersionId);
        Assert.Equal([["paper"]], fixture.Handler.UpdateRequests.ToArray());

        // Numbers that do not compare that way keep the date rule.
        await File.WriteAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.2-spigot.jar"), installed);
        fixture.Handler.UpdateByLoader["paper"] = Version("motd-r2-paper", "build-r2", "Motd-r2-paper.jar", PaperUpdate, "2026-09-01T00:00:00Z", "paper");
        await fixture.Index.RefreshAsync(fixture.ServerId, force: true, CancellationToken.None);
        Assert.Equal("motd-r2-paper", (await SingleRowAsync(fixture)).LatestVersionId);
    }

    [Fact]
    public async Task An_installed_spigot_jar_of_a_version_that_also_ships_a_paper_jar_is_offered_the_paper_jar_until_it_is_installed()
    {
        var fixture = await CreateAsync();
        var version = MultiFileVersion("motd-1.1", "1.1", "2026-07-01T00:00:00Z", ["paper", "spigot"],
            ("Motd-1.1-spigot.jar", SpigotUpdate, true), ("Motd-1.1-paper.jar", PaperUpdate, false));
        // The older chooser installed the primary Spigot JAR; both JARs identify as the same version.
        fixture.Handler.Identities[Sha512(SpigotUpdate)] = version;
        fixture.Handler.Identities[Sha512(PaperUpdate)] = version;
        fixture.Handler.UpdateByLoader["paper"] = version;
        fixture.Handler.Responses["/v2/version/motd-1.1"] = version;
        var spigot = Path.Combine(fixture.Folder, "Motd-1.1-spigot.jar");
        await File.WriteAllBytesAsync(spigot, SpigotUpdate);

        await fixture.Index.RefreshAsync(fixture.ServerId, force: false, CancellationToken.None);
        var row = await SingleRowAsync(fixture);
        Assert.Equal("motd-1.1", row.LatestVersionId);
        Assert.Equal("1.1", row.LatestVersionNumber);

        var (queue, installer) = Installer(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var job = await WaitForJobAsync(queue, (await installer.QueueUpdateAsync(fixture.ServerId, true,
                new("Motd-1.1-spigot.jar", "motd-1.1", "motd-1.1"), CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, job.State);
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
        Assert.False(File.Exists(spigot));
        Assert.Equal(PaperUpdate, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.1-paper.jar")));
        row = await SingleRowAsync(fixture);
        Assert.Equal("Motd-1.1-paper.jar", row.FileName);
        Assert.Null(row.LatestVersionId);

        // The Paper JAR is the build it was offered, so a new check offers nothing.
        await fixture.Index.RefreshAsync(fixture.ServerId, force: true, CancellationToken.None);
        Assert.Null((await SingleRowAsync(fixture)).LatestVersionId);
    }

    [Fact]
    public void A_build_correction_needs_the_preferred_jar_to_name_paper_and_the_installed_one_not_to()
    {
        var platforms = ModrinthService.JarPlatforms(ServerKind.Paper);
        ModrinthVersion Make(params (string Name, string Hash, bool Primary)[] files) => new(
            "v", "motd", "Motd", "1.1", "release", DateTimeOffset.UnixEpoch, [], ["paper", "spigot"],
            files.Select(x => new ModrinthFile(new Uri($"https://cdn.modrinth.com/{x.Name}"), x.Name, 1, "", x.Hash, x.Primary)).ToList(), []);
        var row = new ExtensionFileEntity { ProjectId = "motd", VersionId = "v", Sha512 = "a", VersionNumber = "1.1", FileName = "x.jar", Folder = "plugins" };
        Assert.True(ExtensionIndexService.IsBuildCorrection(row, Make(("m-spigot.jar", "a", true), ("m-paper.jar", "b", false)), platforms));
        // Two unnamed JARs are no evidence of a wrong build.
        Assert.False(ExtensionIndexService.IsBuildCorrection(row, Make(("m.jar", "a", true), ("m-all.jar", "b", false)), platforms));
        // The Paper build is the one installed.
        Assert.False(ExtensionIndexService.IsBuildCorrection(row, Make(("m-spigot.jar", "b", true), ("m-paper.jar", "a", false)), platforms));
        // Never outside Paper.
        Assert.False(ExtensionIndexService.IsBuildCorrection(row, Make(("m-spigot.jar", "a", true), ("m-paper.jar", "b", false)), []));
    }

    [Fact]
    public async Task A_same_name_conflict_also_reports_the_plugin_id_collision_of_the_incoming_file()
    {
        var fixture = await CreateAsync();
        fixture.Handler.Responses["/v2/version/motd-1.1-paper"] =
            Version("motd-1.1-paper", "1.1", "Motd.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        // Motd.jar is an unrelated plugin; a local build declares the incoming plugin's ID under another name.
        var other = Jar("name: Other\nversion: 3.0\nmain: example.Other\n");
        var sameName = Path.Combine(fixture.Folder, "Motd.jar");
        var sameId = Path.Combine(fixture.Folder, "Motd-local.jar");
        await File.WriteAllBytesAsync(sameName, other);
        await File.WriteAllBytesAsync(sameId, LocalSpigot);
        var (queue, installer) = Installer(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var preview = await installer.PreviewInstallAsync(
                fixture.ServerId, true, "motd", "motd-1.1-paper", null, false, CancellationToken.None);
            Assert.Equal(["Motd-local.jar", "Motd.jar"], preview.Replacements.Select(x => x.Installed.FileName).Order(StringComparer.Ordinal));
            Assert.Equal(["same-file-name", "same-plugin-id"], preview.Replacements.Select(x => x.Reason).Order(StringComparer.Ordinal));

            // The job reports both at once too, so confirming the first never leads to a second prompt.
            var unconfirmed = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.1-paper"), CancellationToken.None)).Id);
            Assert.Contains("Motd.jar", unconfirmed.Error);
            Assert.Contains("Motd-local.jar", unconfirmed.Error);

            var confirmed = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.1-paper", Replace: preview.Replacements
                    .Select(x => new ConfirmedExtensionReplacementDto(x.Installed.FileName, x.InstalledSha512, x.IncomingSha512)).ToList()),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, confirmed.State);
            Assert.Equal(PaperUpdate, await File.ReadAllBytesAsync(sameName));
            Assert.False(File.Exists(sameId));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task A_catalog_install_replaces_only_the_project_copies_it_was_shown()
    {
        var fixture = await CreateAsync();
        fixture.Handler.Identities[Sha512(InstalledPaper)] = Version("motd-1.0-paper", "1.0", "Motd-1.0-paper.jar", InstalledPaper, "2026-06-01T00:00:00Z", "paper");
        fixture.Handler.Identities[Sha512(SpigotUpdate)] = Version("motd-1.1-spigot", "1.1", "Motd-1.1-spigot.jar", SpigotUpdate, "2026-07-02T00:00:00Z", "spigot");
        fixture.Handler.Responses["/v2/version/motd-1.2-paper"] =
            Version("motd-1.2-paper", "1.2", "Motd-1.2-paper.jar", PaperUpdate, "2026-08-01T00:00:00Z", "paper");
        var shown = Path.Combine(fixture.Folder, "Motd-1.0-paper.jar");
        await File.WriteAllBytesAsync(shown, InstalledPaper);
        ConfirmedExtensionReplacementDto[] copies = [new("Motd-1.0-paper.jar", Sha512(InstalledPaper), Sha512(PaperUpdate))];
        var (queue, installer) = Installer(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            // Another copy of the project appeared after the dialog showed only the first one.
            var appeared = Path.Combine(fixture.Folder, "Motd-1.1-spigot.jar");
            await File.WriteAllBytesAsync(appeared, SpigotUpdate);
            var stale = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.2-paper", ProjectCopies: copies), CancellationToken.None)).Id);
            Assert.Equal(JobState.Failed, stale.State);
            Assert.Contains("changed since the versions were loaded", stale.Error);
            Assert.Equal(InstalledPaper, await File.ReadAllBytesAsync(shown));
            Assert.Equal(SpigotUpdate, await File.ReadAllBytesAsync(appeared));
            File.Delete(appeared);

            // The shown copy, for other incoming bytes than the version now resolves to, is not replaced either.
            var otherIncoming = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.2-paper", ProjectCopies: [copies[0] with { IncomingSha512 = Sha512(SpigotUpdate) }]),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Failed, otherIncoming.State);
            Assert.Equal(InstalledPaper, await File.ReadAllBytesAsync(shown));

            // Exactly what was shown: replaced with no further prompt.
            var confirmed = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.2-paper", ProjectCopies: copies), CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, confirmed.State);
            Assert.False(File.Exists(shown));
            Assert.Equal(PaperUpdate, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.2-paper.jar")));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task A_catalog_install_colliding_with_the_same_plugin_id_is_replaced_only_as_confirmed()
    {
        var fixture = await CreateAsync();
        var paperBuild = Version("motd-1.1-paper", "1.1", "Motd-1.1-paper.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        fixture.Handler.Responses["/v2/version/motd-1.1-paper"] = paperBuild;
        var local = Path.Combine(fixture.Folder, "Motd-spigot.jar");
        await File.WriteAllBytesAsync(local, LocalSpigot);
        var (queue, installer) = Installer(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var unconfirmed = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(
                fixture.ServerId, new("motd", "motd-1.1-paper"), CancellationToken.None)).Id);
            Assert.Equal(JobState.Failed, unconfirmed.State);
            Assert.Contains("Motd-spigot.jar", unconfirmed.Error);
            // The browser recognizes a conflict found while the job ran by this closing sentence.
            Assert.EndsWith(ExtensionConflicts.ConfirmSingle, unconfirmed.Error);
            Assert.Equal(LocalSpigot, await File.ReadAllBytesAsync(local));
            var downloadsBefore = fixture.Handler.JarDownloads;

            var preview = await installer.PreviewInstallAsync(
                fixture.ServerId, true, "motd", "motd-1.1-paper", null, false, CancellationToken.None);
            var replacement = Assert.Single(preview.Replacements);
            Assert.Equal(new ExtensionReplacementFileDto("Motd-spigot.jar", "Motd", "0.9"), replacement.Installed);
            Assert.Equal(new ExtensionReplacementFileDto("Motd-1.1-paper.jar", "Motd", "1.1"), replacement.Incoming);
            Assert.Equal(Sha512(LocalSpigot), replacement.InstalledSha512, ignoreCase: true);
            Assert.Equal(Sha512(PaperUpdate), replacement.IncomingSha512, ignoreCase: true);
            Assert.Equal(LocalSpigot, await File.ReadAllBytesAsync(local));
            // Reading the incoming plugin ID needs the JAR itself, once.
            Assert.Equal(downloadsBefore + 1, fixture.Handler.JarDownloads);

            // A confirmation shown for other incoming bytes (a different build resolved since) replaces nothing.
            var otherIncoming = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.1-paper", Replace: [new("Motd-spigot.jar", replacement.InstalledSha512, Sha512(SpigotUpdate))]),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Failed, otherIncoming.State);
            Assert.Equal(LocalSpigot, await File.ReadAllBytesAsync(local));

            // A confirmation for other content (the file changed after the prompt) replaces nothing.
            var stale = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.1-paper", Replace: [new("Motd-spigot.jar", Sha512(InstalledPaper), replacement.IncomingSha512)]),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Failed, stale.State);
            Assert.Equal(LocalSpigot, await File.ReadAllBytesAsync(local));

            var confirmed = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.1-paper", Replace: [new("Motd-spigot.jar", replacement.InstalledSha512, replacement.IncomingSha512)]),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, confirmed.State);
            Assert.False(File.Exists(local));
            Assert.Equal(PaperUpdate, await File.ReadAllBytesAsync(Path.Combine(fixture.Folder, "Motd-1.1-paper.jar")));
            Assert.False(ExtensionReplacement.HasPending(fixture.Paths.Staging, fixture.ServerId));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task A_catalog_install_over_a_different_file_with_the_same_name_is_replaced_only_as_confirmed()
    {
        var fixture = await CreateAsync();
        fixture.Handler.Responses["/v2/version/motd-1.1-paper"] =
            Version("motd-1.1-paper", "1.1", "Motd.jar", PaperUpdate, "2026-07-01T00:00:00Z", "paper");
        var local = Path.Combine(fixture.Folder, "Motd.jar");
        await File.WriteAllBytesAsync(local, LocalSpigot);
        var (queue, installer) = Installer(fixture);
        await queue.StartAsync(CancellationToken.None);
        try
        {
            var preview = await installer.PreviewInstallAsync(
                fixture.ServerId, true, "motd", "motd-1.1-paper", null, false, CancellationToken.None);
            var replacement = Assert.Single(preview.Replacements);
            Assert.Equal("Motd.jar", replacement.Installed.FileName);
            // The conflict is found from Modrinth's published hash; the JAR is read once for its plugin ID.
            Assert.Equal(1, fixture.Handler.JarDownloads);

            var confirmed = await WaitForJobAsync(queue, (await installer.QueuePluginAsync(fixture.ServerId,
                new("motd", "motd-1.1-paper", Replace: [new("Motd.jar", replacement.InstalledSha512, replacement.IncomingSha512)]),
                CancellationToken.None)).Id);
            Assert.Equal(JobState.Completed, confirmed.State);
            Assert.Equal(PaperUpdate, await File.ReadAllBytesAsync(local));
            Assert.Single(Directory.GetFiles(fixture.Folder));
        }
        finally
        {
            await queue.StopAsync(CancellationToken.None);
        }
    }

    private static async Task<ExtensionFileEntity> SingleRowAsync(Fixture fixture)
    {
        await using var db = await fixture.State.CreateDbContextAsync();
        return await db.ExtensionFiles.AsNoTracking().SingleAsync(x => x.ServerId == fixture.ServerId);
    }

    private sealed record Fixture(
        Guid ServerId, PanelOptions Options, PanelPaths Paths, StateFactory State, ConsoleFactory Console,
        Handler Handler, ValidatedDownloadClient Downloads, ExtensionIndexService Index, ModMetadataService Metadata,
        ModrinthService Modrinth)
    {
        public string Folder => Path.Combine(Paths.Instance(ServerId), "plugins");
    }

    private async Task<Fixture> CreateAsync()
    {
        var options = new PanelOptions
        {
            DataDirectory = Path.Combine(_root, "data"),
            ConfigDirectory = Path.Combine(_root, "config")
        };
        var paths = new PanelPaths(options);
        paths.EnsureCreated();
        var state = new StateFactory(new DbContextOptionsBuilder<StateDbContext>()
            .UseSqlite($"Data Source={Path.Combine(options.DataDirectory, "state.db")};Cache=Shared").Options);
        var console = new ConsoleFactory(new DbContextOptionsBuilder<ConsoleDbContext>()
            .UseSqlite($"Data Source={Path.Combine(options.DataDirectory, "console.db")};Cache=Shared").Options);
        var serverId = Guid.NewGuid();
        await using (var db = await state.CreateDbContextAsync())
        {
            await db.Database.EnsureCreatedAsync();
            db.Servers.Add(new ServerEntity
            {
                Id = serverId, Name = "Paper", Kind = ServerKind.Paper, Version = "1.21.1", JavaRuntimeId = "java",
                EulaAcceptedAt = DateTimeOffset.UtcNow, State = ServerState.Stopped
            });
            await db.SaveChangesAsync();
        }
        await using (var db = await console.CreateDbContextAsync()) await db.Database.EnsureCreatedAsync();
        Directory.CreateDirectory(Path.Combine(paths.Instance(serverId), "plugins"));
        var handler = new Handler();
        var downloads = new ValidatedDownloadClient(new StubHttpClientFactory(handler));
        var index = new ExtensionIndexService(downloads, paths, state);
        var metadata = new ModMetadataService(paths, state, Options.Create(options), index);
        return new(serverId, options, paths, state, console, handler, downloads, index, metadata,
            new ModrinthService(downloads, paths, state, index));
    }

    private static (OperationQueue Queue, ModrinthModInstallerService Installer) Installer(Fixture fixture)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSignalR();
        var provider = services.BuildServiceProvider();
        var queue = new OperationQueue(
            provider, fixture.State, provider.GetRequiredService<IHubContext<PanelHub>>(),
            new SessionAudience(), new TestApplicationLifetime(), NullLogger<OperationQueue>.Instance);
        var console = new ConsoleService(
            fixture.Console, fixture.State, provider.GetRequiredService<IHubContext<PanelHub>>(),
            new SessionAudience(), Options.Create(fixture.Options), NullLogger<ConsoleService>.Instance);
        return (queue, new ModrinthModInstallerService(
            fixture.Paths, fixture.Modrinth, fixture.Downloads, queue, new AsyncKeyedLock(), fixture.State,
            new StoppedProcessStatus(), console, fixture.Metadata, null, fixture.Index));
    }

    private static async Task<JobDto> WaitForJobAsync(OperationQueue queue, Guid jobId)
    {
        var deadline = DateTimeOffset.UtcNow.AddSeconds(15);
        while (DateTimeOffset.UtcNow < deadline)
        {
            var job = await queue.GetAsync(jobId, CancellationToken.None);
            if (job is not null && OperationQueue.IsTerminal(job.State)) return job;
            await Task.Delay(25);
        }
        throw new TimeoutException("The Modrinth job did not finish.");
    }

    private static byte[] Jar(string pluginYml)
    {
        using var buffer = new MemoryStream();
        using (var archive = new ZipArchive(buffer, ZipArchiveMode.Create, leaveOpen: true))
        using (var writer = new StreamWriter(archive.CreateEntry("plugin.yml").Open()))
            writer.Write(pluginYml);
        return buffer.ToArray();
    }

    private static string Sha512(byte[] bytes) => Convert.ToHexString(SHA512.HashData(bytes)).ToLowerInvariant();

    private static string Version(string id, string number, string fileName, byte[] bytes, string published, params string[] loaders) => $$"""
        {
          "id":"{{id}}","project_id":"motd","name":"Motd {{number}}",
          "version_number":"{{number}}","version_type":"release","date_published":"{{published}}",
          "game_versions":["1.21.1"],"loaders":{{JsonSerializer.Serialize(loaders)}},
          "files":[{
            "url":"https://cdn.modrinth.com/data/motd/{{fileName}}",
            "filename":"{{fileName}}","size":{{bytes.Length}},"primary":true,
            "hashes":{"sha1":"0000000000000000000000000000000000000000","sha512":"{{Sha512(bytes)}}"}
          }],
          "dependencies":[]
        }
        """;

    private static string MultiFileVersion(
        string id, string number, string published, string[] loaders, params (string Name, byte[] Bytes, bool Primary)[] files) =>
        JsonSerializer.Serialize(new
        {
            id, project_id = "motd", name = $"Motd {number}", version_number = number, version_type = "release",
            date_published = published, game_versions = new[] { "1.21.1" }, loaders,
            files = files.Select(file => new
            {
                url = $"https://cdn.modrinth.com/data/motd/{file.Name}", filename = file.Name, size = file.Bytes.Length,
                primary = file.Primary,
                hashes = new { sha1 = "0000000000000000000000000000000000000000", sha512 = Sha512(file.Bytes) }
            }),
            dependencies = Array.Empty<object>()
        });

    private sealed class Handler : HttpMessageHandler
    {
        /// <summary>Identities by content hash, update answers by the single loader asked for, and JSON by path.</summary>
        public ConcurrentDictionary<string, string> Identities { get; } = new(StringComparer.OrdinalIgnoreCase);
        public ConcurrentDictionary<string, string> UpdateByLoader { get; } = new(StringComparer.Ordinal);
        public ConcurrentDictionary<string, string> Responses { get; } = new(StringComparer.Ordinal);
        public ConcurrentQueue<string[]> UpdateRequests { get; } = new();
        /// <summary>Project version lists by "path|loader", and the loaders they were asked for.</summary>
        public ConcurrentDictionary<string, string> VersionsByLoader { get; } = new(StringComparer.Ordinal);
        public ConcurrentQueue<string> VersionListLoaders { get; } = new();
        public int JarDownloads => _jarDownloads;
        private int _jarDownloads;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            if (path.EndsWith(".jar", StringComparison.Ordinal))
            {
                Interlocked.Increment(ref _jarDownloads);
                var name = Path.GetFileName(path);
                var jar = name.Contains("spigot") ? SpigotUpdate : PaperUpdate;
                return new(HttpStatusCode.OK) { Content = new ByteArrayContent(jar) };
            }
            string response;
            if (path is "/v2/version_files" or "/v2/version_files/update")
            {
                var root = JsonDocument.Parse(body!).RootElement;
                var hashes = root.GetProperty("hashes").EnumerateArray().Select(x => x.GetString()!).ToList();
                var entries = new List<string>();
                if (path.EndsWith("/update"))
                {
                    var loaders = root.GetProperty("loaders").EnumerateArray().Select(x => x.GetString()!).ToArray();
                    UpdateRequests.Enqueue(loaders);
                    var answer = loaders.Select(x => UpdateByLoader.GetValueOrDefault(x)).FirstOrDefault(x => x is not null);
                    if (answer is not null)
                        entries.AddRange(hashes.Where(Identities.ContainsKey).Select(hash => $"\"{hash}\":{answer}"));
                }
                else
                    entries.AddRange(hashes.Where(Identities.ContainsKey).Select(hash => $"\"{hash}\":{Identities[hash]}"));
                response = "{" + string.Join(",", entries) + "}";
            }
            else if (VersionListLoader(request.RequestUri) is { } listLoader &&
                     VersionsByLoader.TryGetValue($"{path}|{listLoader}", out var listed))
            {
                VersionListLoaders.Enqueue(listLoader);
                response = listed;
            }
            else if (Responses.TryGetValue(path, out var configured)) response = configured;
            else if (path == "/v2/projects") response = "[]";
            else throw new InvalidOperationException($"Unexpected Modrinth request: {request.RequestUri}");
            return new(HttpStatusCode.OK) { Content = new StringContent(response) };
        }
    }

    private static string? VersionListLoader(Uri uri)
    {
        var query = System.Web.HttpUtility.ParseQueryString(uri.Query)["loaders"];
        return query is null ? null : JsonSerializer.Deserialize<string[]>(query)?.SingleOrDefault();
    }

    private sealed class StubHttpClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class StateFactory(DbContextOptions<StateDbContext> options) : IDbContextFactory<StateDbContext>
    {
        public StateDbContext CreateDbContext() => new(options);
        public Task<StateDbContext> CreateDbContextAsync(CancellationToken cancellationToken = default) => Task.FromResult(CreateDbContext());
    }

    private sealed class ConsoleFactory(DbContextOptions<ConsoleDbContext> options) : IDbContextFactory<ConsoleDbContext>
    {
        public ConsoleDbContext CreateDbContext() => new(options);
        public Task<ConsoleDbContext> CreateDbContextAsync(CancellationToken cancellationToken = default) => Task.FromResult(CreateDbContext());
    }

    private sealed class StoppedProcessStatus : IServerProcessStatus
    {
        public bool IsRunning(Guid id) => false;
    }

    private sealed class TestApplicationLifetime : IHostApplicationLifetime
    {
        private readonly CancellationTokenSource _stopping = new();
        public CancellationToken ApplicationStarted => CancellationToken.None;
        public CancellationToken ApplicationStopping => _stopping.Token;
        public CancellationToken ApplicationStopped => CancellationToken.None;
        public void StopApplication() => _stopping.Cancel();
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }
}
