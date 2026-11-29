using System.IO.Compression;
using System.Net;
using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.Extensions.Logging.Abstractions;

namespace McPanel.Api.Tests;

public sealed class VelocityProxyTests : IDisposable
{
    // Condensed from Velocity 4.x default-velocity.toml: comments, a table before [servers],
    // a multi-line try array and sample forced hosts all appear in the shipped template.
    internal const string Template = """
        # Config version. Do not change this
        config-version = "2.9"

        # What port should the proxy be bound to?
        bind = "0.0.0.0:25565"

        motd = "<#09add3>A Velocity Server"
        show-max-players = 500
        online-mode = true
        player-info-forwarding-mode = "NONE"
        forwarding-secret-file = "forwarding.secret"

        [ping-passthrough]
        # Should Velocity pass the version number from the backend server?
        version = false

        [servers]
        # Configure your servers here. Each key represents the server's name, and the value
        # represents the IP address of the server to connect to.
        lobby = "127.0.0.1:30066"
        factions = "127.0.0.1:30067"
        minigames = "127.0.0.1:30068"

        # In what order we should try servers when a player logs in or is kicked from a server.
        try = [
            "lobby"
        ]

        [forced-hosts]
        # Configure your forced hosts here.
        "lobby.example.com" = [
            "lobby"
        ]
        "factions.example.com" = [
            "factions"
        ]

        [advanced]
        # How large a Minecraft packet has to be before we compress it.
        compression-threshold = 256

        [query]
        enabled = false
        port = 25565
        """;

    private readonly string _root = Path.Combine(Path.GetTempPath(), "mcpanel-velocity-tests-" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }

    [Fact]
    public void Initial_configuration_keeps_defaults_but_drops_sample_backends()
    {
        var text = VelocityToml.PrepareInitial(Template, 25577);

        Assert.Equal("0.0.0.0:25577", VelocityToml.RootString(text, "bind"));
        var routing = VelocityToml.ReadRouting(text);
        Assert.Empty(routing.Servers);
        Assert.Empty(routing.Try);
        Assert.Empty(routing.ForcedHosts);
        // Unmanaged settings, tables and their comments survive verbatim.
        Assert.Contains("motd = \"<#09add3>A Velocity Server\"", text);
        Assert.Contains("[ping-passthrough]\n# Should Velocity pass the version number from the backend server?\nversion = false", text);
        Assert.Contains("[advanced]\n# How large a Minecraft packet has to be before we compress it.\ncompression-threshold = 256", text);
        Assert.Contains("# Configure your servers here.", text);
        Assert.Contains("[query]\nenabled = false\nport = 25565", text);
        Assert.Equal(25565L, ((Tomlyn.Model.TomlTable)VelocityToml.Parse(text)["query"])["port"]);
    }

    [Fact]
    public void Routing_round_trips_and_only_rewrites_managed_tables()
    {
        var routing = new VelocityRouting(
            [new("survival", "127.0.0.1:25566"), new("creative.world", "[2001:db8::1]:25570")],
            ["survival", "creative.world"],
            [new("play.example.com", ["creative.world", "survival"])]);

        var text = VelocityToml.WriteRouting(Template, routing);
        var read = VelocityToml.ReadRouting(text);

        Assert.Equal(routing.Servers, read.Servers);
        Assert.Equal(routing.Try, read.Try);
        Assert.Equal("play.example.com", Assert.Single(read.ForcedHosts).Key);
        Assert.Equal(["creative.world", "survival"], read.ForcedHosts[0].Value);
        Assert.Contains("\"creative.world\" = \"[2001:db8::1]:25570\"", text);
        Assert.DoesNotContain("factions", text);
        Assert.Equal(Template[..Template.IndexOf("[servers]", StringComparison.Ordinal)], text[..text.IndexOf("[servers]", StringComparison.Ordinal)]);
        Assert.EndsWith(Template[Template.IndexOf("[advanced]", StringComparison.Ordinal)..], text);
        VelocityToml.Verify(VelocityToml.SetBindPort(text, 25565), routing, "NONE", true, 25565);
    }

    [Fact]
    public void Root_values_are_replaced_in_place_or_inserted_after_the_config_version()
    {
        var text = VelocityToml.SetRootValue(Template, "player-info-forwarding-mode", VelocityToml.Quote("MODERN"));
        text = VelocityToml.SetRootValue(text, "kick-existing-players", "true");
        text = VelocityToml.SetBindPort(text, 25600);

        Assert.Equal("MODERN", VelocityToml.RootString(text, "player-info-forwarding-mode"));
        Assert.True(VelocityToml.RootBoolean(text, "kick-existing-players"));
        Assert.Equal(25600, VelocityToml.BindPort(text));
        Assert.Contains("config-version = \"2.9\"\nkick-existing-players = true\n", text);
        // A key with the same name inside a table is not a root key.
        Assert.Equal(25565L, ((Tomlyn.Model.TomlTable)VelocityToml.Parse(text)["query"])["port"]);
    }

    [Fact]
    public void Layouts_the_line_editor_cannot_own_are_rejected_instead_of_corrupted()
    {
        var inline = Template.Replace("[servers]\n", "[unused]\n", StringComparison.Ordinal)
            .Replace("config-version = \"2.9\"", "config-version = \"2.9\"\nservers = { lobby = \"127.0.0.1:1\" }", StringComparison.Ordinal);
        var routing = new VelocityRouting([new("lobby", "127.0.0.1:25566")], ["lobby"], []);

        var exception = Assert.Throws<PanelException>(() =>
            VelocityToml.Verify(VelocityToml.WriteRouting(inline, routing), routing, "NONE", true, 25565));

        Assert.Equal("VELOCITY_CONFIG_UNSUPPORTED", exception.Code);
        Assert.Equal(409, exception.StatusCode);
    }

    [Fact]
    public void Array_of_tables_after_a_managed_table_survive_an_edit()
    {
        var text = Template.Replace("[forced-hosts]", "[[extra]]\nname = \"first\"\n\n[[extra]]\nname = \"second\"\n\n[forced-hosts]", StringComparison.Ordinal);
        var routing = new VelocityRouting([new("lobby", "127.0.0.1:25566")], ["lobby"], []);

        var updated = VelocityToml.ApplyManaged(text, routing, "MODERN", false, 25577);

        var extra = Assert.IsType<Tomlyn.Model.TomlTableArray>(VelocityToml.Parse(updated)["extra"]);
        Assert.Equal(["first", "second"], extra.Select(x => (string)x["name"]!));
        Assert.Equal("127.0.0.1:25566", Assert.Single(VelocityToml.ReadRouting(updated).Servers).Value);
    }

    [Fact]
    public void Headers_and_keys_inside_multiline_strings_are_not_edited()
    {
        var text = Template.Replace("motd = \"<#09add3>A Velocity Server\"",
            "motd = \"\"\"\n[servers]\nonline-mode = false\nfake = \"x\"\n\"\"\"\nnotes = '''\n[forced-hosts]\n'''", StringComparison.Ordinal);
        var before = VelocityToml.Parse(text);
        var routing = new VelocityRouting([new("hub", "127.0.0.1:25570")], ["hub"], [new("hub.example.com", ["hub"])]);

        var updated = VelocityToml.ApplyManaged(text, routing, "NONE", false, 25565);

        var model = VelocityToml.Parse(updated);
        Assert.Equal(before["motd"], model["motd"]);
        Assert.Equal(before["notes"], model["notes"]);
        Assert.Contains("[servers]\nonline-mode = false\nfake = \"x\"\n\"\"\"", updated);
        Assert.False(VelocityToml.RootBoolean(updated, "online-mode"));
        Assert.Equal("hub", Assert.Single(VelocityToml.ReadRouting(updated).Servers).Key);
        Assert.Equal("hub.example.com", Assert.Single(VelocityToml.ReadRouting(updated).ForcedHosts).Key);
    }

    [Fact]
    public void Root_values_that_span_lines_are_rejected_without_editing()
    {
        var text = Template.Replace("online-mode = true", "online-mode = [\n  true\n]", StringComparison.Ordinal);

        var exception = Assert.Throws<PanelException>(() => VelocityToml.SetRootValue(text, "online-mode", "false"));

        Assert.Equal("VELOCITY_CONFIG_UNSUPPORTED", exception.Code);
    }

    [Fact]
    public void Any_change_to_unmanaged_values_rejects_the_whole_edit()
    {
        var before = VelocityToml.Parse(Template);
        VelocityToml.VerifyUnmanagedUnchanged(before, VelocityToml.Parse(VelocityToml.SetBindPort(Template, 25600)));

        foreach (var changed in new[]
                 {
                     Template.Replace("compression-threshold = 256", "compression-threshold = 257", StringComparison.Ordinal),
                     Template.Replace("[query]\nenabled = false\nport = 25565", "", StringComparison.Ordinal),
                     Template + "\n[extra]\nvalue = 1",
                 })
        {
            var exception = Assert.Throws<PanelException>(() => VelocityToml.VerifyUnmanagedUnchanged(before, VelocityToml.Parse(changed)));
            Assert.Equal("VELOCITY_CONFIG_UNSUPPORTED", exception.Code);
        }
    }

    [Fact]
    public void Secret_scope_fails_closed_when_velocity_toml_cannot_be_trusted()
    {
        Directory.CreateDirectory(_root);
        var config = Path.Combine(_root, VelocityToml.FileName);
        var defaultSecret = Path.Combine(_root, VelocityToml.DefaultSecretFile);
        var custom = Path.Combine(_root, "secrets", "proxy.secret");

        // Missing, malformed (even with an escaped name a line scan would misread), non-UTF-8 and oversized files
        // leave the configured secret unknown, so only velocity.toml and the instance root stay reachable.
        foreach (var write in new Action[]
                 {
                     () => { },
                     () => File.WriteAllText(config, "forwarding-secret-file = \"secr\\u0065ts/proxy.secret\"\n[broken"),
                     () => File.WriteAllBytes(config, [0x66, 0x3d, 0xff, 0xfe]),
                     () => File.WriteAllText(config, "forwarding-secret-file = \"secrets/proxy.secret\"\n" + new string('#', 1024 * 1024 + 1)),
                 })
        {
            if (File.Exists(config)) File.Delete(config);
            write();
            var scope = VelocityProxyService.SecretScope(_root);
            Assert.False(scope.ConfigTrusted);
            Assert.Equal([defaultSecret], scope.SecretPaths);
            Assert.False(scope.IsProtected(_root));
            Assert.False(scope.IsProtected(config));
            Assert.True(scope.IsProtected(custom));
            Assert.True(scope.IsProtected(Path.Combine(_root, "plugins")));
            Assert.True(scope.ContainsProtected(_root));
        }
        Assert.Null(VelocityProxyService.ShowMaxPlayers(_root));

        // A valid file is decoded by the TOML parser, so escapes name the real file.
        File.WriteAllText(config, "forwarding-secret-file = \"secr\\u0065ts/proxy.secret\"\n");
        var trusted = VelocityProxyService.SecretScope(_root);
        Assert.True(trusted.ConfigTrusted);
        Assert.Equal([defaultSecret, custom], trusted.SecretPaths);
        Assert.True(trusted.IsProtected(custom));
        Assert.True(trusted.ContainsProtected(Path.Combine(_root, "secrets")));
        Assert.False(trusted.ContainsProtected(Path.Combine(_root, "plugins")));
        Assert.False(trusted.IsProtected(Path.Combine(_root, "plugins")));

        // velocity.toml itself and outside paths are never hidden; Velocity's default secret always is.
        File.WriteAllText(config, "forwarding-secret-file = \"velocity.toml\"\n");
        Assert.Equal([defaultSecret], VelocityProxyService.SecretScope(_root).SecretPaths);
        File.WriteAllText(config, "forwarding-secret-file = \"../outside.secret\"\nshow-max-players = 42\n");
        Assert.Equal([defaultSecret], VelocityProxyService.SecretScope(_root).SecretPaths);
        Assert.False(VelocityProxyService.SecretScope(_root).ConfigTrusted);
        Assert.Equal(42, VelocityProxyService.ShowMaxPlayers(_root));

        foreach (var path in new[] { Path.GetFullPath(Path.Combine(_root, "..", "outside.secret")), Path.Combine(_root, "secrets", "..", "proxy.secret"), "secrets/../proxy.secret" })
        {
            File.WriteAllText(config, $"forwarding-secret-file = {VelocityToml.Quote(path)}");
            Assert.False(VelocityProxyService.SecretScope(_root).ConfigTrusted);
        }
        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(Path.Combine(_root, "secrets"));
            Directory.CreateSymbolicLink(Path.Combine(_root, "alias"), Path.Combine(_root, "secrets"));
            File.WriteAllText(config, "forwarding-secret-file = \"alias/proxy.secret\"");
            Assert.False(VelocityProxyService.SecretScope(_root).ConfigTrusted);
        }
    }

    [Theory]
    [InlineData("/etc/velocity.secret")]
    [InlineData("../outside.secret")]
    [InlineData("velocity.toml")]
    [InlineData("plugins")]
    public void Secret_paths_outside_the_instance_are_rejected(string configured)
    {
        Directory.CreateDirectory(Path.Combine(_root, "plugins"));
        var exception = Assert.Throws<PanelException>(() =>
            VelocityProxyService.ResolveSecret(_root, $"forwarding-secret-file = {VelocityToml.Quote(configured)}"));
        Assert.Equal("VELOCITY_CONFIG_UNSUPPORTED", exception.Code);
    }

    [Fact]
    public async Task Secrets_are_owner_only_from_creation_and_never_written_through_links()
    {
        Directory.CreateDirectory(_root);
        var path = Path.Combine(_root, "nested", VelocityToml.DefaultSecretFile);

        var secret = await VelocityProxyService.WriteSecretAsync(_root, path, default);

        Assert.Equal(secret, await File.ReadAllTextAsync(path));
        Assert.Equal([path], Directory.GetFiles(Path.GetDirectoryName(path)!));
        if (OperatingSystem.IsWindows()) return;
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));

        var outside = _root + "-outside";
        Directory.CreateDirectory(outside);
        try
        {
            Directory.CreateSymbolicLink(Path.Combine(_root, "linked"), outside);
            await Assert.ThrowsAsync<PanelException>(() =>
                VelocityProxyService.WriteSecretAsync(_root, Path.Combine(_root, "linked", "proxy.secret"), default));
            Assert.Empty(Directory.GetFileSystemEntries(outside));
        }
        finally { Directory.Delete(outside, true); }
    }

    [Theory]
    [InlineData(true, "proxies.velocity.online-mode=true")]
    [InlineData(false, "proxies.velocity.online-mode=false")]
    public void Modern_guidance_matches_the_proxy_online_mode_and_disables_bungeecord(bool onlineMode, string expected)
    {
        var guidance = VelocityProxyService.ForwardingGuidance("MODERN", onlineMode);

        Assert.Contains(expected, guidance);
        Assert.Contains("settings.bungeecord=false", guidance);
        Assert.Contains("online-mode=false in server.properties", guidance);
    }

    [Fact]
    public async Task Bundled_template_is_read_from_the_velocity_jar()
    {
        Directory.CreateDirectory(_root);
        var jar = Path.Combine(_root, "velocity.jar");
        using (var archive = ZipFile.Open(jar, ZipArchiveMode.Create))
        {
            await using var writer = new StreamWriter(archive.CreateEntry("default-velocity.toml").Open());
            await writer.WriteAsync(Template);
        }

        Assert.Equal(Template, await VelocityToml.ReadBundledDefaultAsync(jar, default));
    }

    [Theory]
    [InlineData("127.0.0.1:25566", "127.0.0.1:25566")]
    [InlineData("backend.internal", "backend.internal:25565")]
    [InlineData("[2001:db8::1]:25570", "[2001:db8::1]:25570")]
    public void Backend_addresses_are_normalized_with_explicit_ports(string input, string expected) =>
        Assert.Equal(expected, VelocityProxyService.NormalizeAddress(input));

    [Theory]
    [InlineData("shutdown", true)]
    [InlineData("/end", true)]
    [InlineData("stop", true)]
    [InlineData("shutdown <red>Maintenance", true)]
    [InlineData("velocity reload", false)]
    [InlineData("send Alex lobby", false)]
    public void Velocity_shutdown_aliases_are_supervised_stops(string command, bool expected) =>
        Assert.Equal(expected, ProcessSupervisor.IsVelocityShutdown(command));

    [Fact]
    public void Velocity_launches_with_the_panel_port_and_without_nogui()
    {
        var server = new ServerEntity
        {
            Name = "Proxy", Kind = ServerKind.Velocity, Version = "4.3.1", JavaRuntimeId = "java", Port = 25601,
            MemoryMb = 1024, LaunchTarget = "server.jar"
        };

        var arguments = ProcessSupervisor.BuildStartInfo(server, "/usr/bin/java", _root).ArgumentList.ToList();

        Assert.Equal(["-Xms1024M", "-Xmx1024M", "-jar", "server.jar", "--port", "25601"], arguments);
        server.Kind = ServerKind.Paper;
        Assert.Equal("nogui", ProcessSupervisor.BuildStartInfo(server, "/usr/bin/java", _root).ArgumentList.Last());
    }

    [Theory]
    [InlineData(false, "45", false)]
    [InlineData(true, "46", true)]
    public async Task Install_plan_uses_fill_java_metadata_and_stable_channels(bool experimental, string expectedBuild, bool expectedExperimental)
    {
        using var handler = new FillHandler();
        var catalog = new DistributionCatalogService(new ValidatedDownloadClient(new ClientFactory(handler)), NullLogger<DistributionCatalogService>.Instance);

        var plan = await catalog.ResolveAsync(ServerKind.Velocity, "4.3.1", null, null, null, experimental, default);

        Assert.Equal(25, plan.RequiredJavaMajor);
        Assert.Equal(expectedBuild, plan.Build);
        Assert.Equal(expectedExperimental, plan.Experimental);
        Assert.Equal("sha256", plan.Artifact.HashAlgorithm);
        Assert.Equal("fill-data.papermc.io", plan.Artifact.Url.Host);
    }

    [Fact]
    public async Task Legacy_velocity_versions_are_rejected()
    {
        using var handler = new FillHandler();
        var catalog = new DistributionCatalogService(new ValidatedDownloadClient(new ClientFactory(handler)), NullLogger<DistributionCatalogService>.Instance);

        var exception = await Assert.ThrowsAsync<PanelException>(() => catalog.ResolveAsync(ServerKind.Velocity, "1.1.9", null, null, null, true, default));

        Assert.Equal("VALIDATION_FAILED", exception.Code);
    }

    [Theory]
    [InlineData("STABLE", true)]
    [InlineData("RECOMMENDED", true)]
    [InlineData("BETA", false)]
    [InlineData("ALPHA", false)]
    public void Recommended_and_stable_channels_are_not_experimental(string channel, bool stable) =>
        Assert.Equal(stable, DistributionCatalogService.IsStableVelocityChannel(channel));

    private sealed class ClientFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }

    private sealed class FillHandler : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            static object Build(int id, string channel) => new
            {
                id, channel,
                downloads = new Dictionary<string, object>
                {
                    ["server:default"] = new
                    {
                        name = $"velocity-4.3.1-{id}.jar", size = 10,
                        checksums = new { sha256 = new string('b', 64) },
                        url = $"https://fill-data.papermc.io/v1/objects/{new string('b', 64)}/velocity-4.3.1-{id}.jar"
                    }
                }
            };
            var json = request.RequestUri!.AbsolutePath switch
            {
                "/v3/projects/velocity/versions/4.3.1" => JsonSerializer.Serialize(new
                {
                    version = new { id = "4.3.1", support = new { status = "SUPPORTED" }, java = new { version = new { minimum = 25 } } },
                    builds = new[] { 45, 46 }
                }),
                // Fill lists newest builds first; a beta newer than the stable build must not win by default.
                "/v3/projects/velocity/versions/4.3.1/builds" => JsonSerializer.Serialize(new[] { Build(46, "BETA"), Build(45, "STABLE") }),
                _ => throw new InvalidOperationException($"Unexpected metadata request: {request.RequestUri}")
            };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json) });
        }
    }
}
