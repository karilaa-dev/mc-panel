using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    private async Task<string> ConvertToVelocityAsync()
    {
        var factory = _factory!.Services.GetRequiredService<IDbContextFactory<StateDbContext>>();
        await using (var db = await factory.CreateDbContextAsync())
        {
            var server = await db.Servers.SingleAsync(x => x.Id == _serverId);
            server.Kind = ServerKind.Velocity;
            server.Version = "4.3.1";
            await db.SaveChangesAsync();
        }
        var instance = _paths!.Instance(_serverId);
        File.Delete(Path.Combine(instance, "server.properties"));
        var config = Path.Combine(instance, VelocityToml.FileName);
        await File.WriteAllTextAsync(config, VelocityToml.PrepareInitial(VelocityProxyTests.Template, 32_123));
        await VelocityProxyService.WriteSecretAsync(instance, Path.Combine(instance, VelocityToml.DefaultSecretFile), default);
        return config;
    }

    [Fact]
    public async Task Velocity_routing_saves_into_velocity_toml_and_guards_revisions_and_ports()
    {
        var config = await ConvertToVelocityAsync();
        var backendId = Guid.NewGuid();
        var factory = _factory!.Services.GetRequiredService<IDbContextFactory<StateDbContext>>();
        await using (var db = await factory.CreateDbContextAsync())
        {
            db.Servers.Add(new ServerEntity
            {
                Id = backendId, Name = "Survival", Kind = ServerKind.Paper, Version = "1.21.4", State = ServerState.Stopped,
                Port = 32_200, JavaRuntimeId = JavaId, EulaAcceptedAt = DateTimeOffset.UtcNow
            });
            await db.SaveChangesAsync();
        }

        var initial = await _client!.GetFromJsonAsync<VelocityConfigurationDto>($"/api/v1/servers/{_serverId}/velocity");
        Assert.Equal("NONE", initial!.ForwardingMode);
        Assert.Empty(initial.Servers);
        Assert.True(initial.HasForwardingSecret);

        var request = new UpdateVelocityConfigurationRequest(initial.Revision, 32_124,
            [new("survival", "127.0.0.1:32200"), new("events", "events.internal")], ["survival"],
            [new("Events.Example.com", ["events"])], "modern", false);
        using (var saved = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/velocity", JsonSerializer.Serialize(request, JsonSerializerOptions.Web)))
        {
            saved.EnsureSuccessStatusCode();
            var dto = (await saved.Content.ReadFromJsonAsync<VelocityConfigurationDto>())!;
            Assert.Equal(backendId, dto.Servers[0].ServerId);
            Assert.Equal("events.internal:25565", dto.Servers[1].Address);
            Assert.Equal("events.example.com", Assert.Single(dto.ForcedHosts).Hostname);
            Assert.Equal("MODERN", dto.ForwardingMode);
            Assert.Equal(32_124, dto.Port);
        }
        var text = await File.ReadAllTextAsync(config);
        Assert.Equal("MODERN", VelocityToml.RootString(text, "player-info-forwarding-mode"));
        Assert.False(VelocityToml.RootBoolean(text, "online-mode"));
        Assert.Equal(32_124, VelocityToml.BindPort(text));
        Assert.Contains("motd = \"<#09add3>A Velocity Server\"", text);

        // The stale revision no longer matches the file.
        using (var stale = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/velocity", JsonSerializer.Serialize(request, JsonSerializerOptions.Web)))
            await AssertProblemAsync(stale, HttpStatusCode.Conflict, "CONFIGURATION_CHANGED");

        var current = await _client!.GetFromJsonAsync<VelocityConfigurationDto>($"/api/v1/servers/{_serverId}/velocity");
        using (var taken = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/velocity",
                   JsonSerializer.Serialize(request with { ExpectedRevision = current!.Revision, Port = 32_200 }, JsonSerializerOptions.Web)))
            await AssertProblemAsync(taken, HttpStatusCode.Conflict, "PORT_IN_USE");
        using (var unknown = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/velocity",
                   JsonSerializer.Serialize(request with { ExpectedRevision = current.Revision, Try = ["missing"] }, JsonSerializerOptions.Web)))
            await AssertProblemAsync(unknown, HttpStatusCode.BadRequest, "VALIDATION_FAILED");
        using (var reserved = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/velocity",
                   JsonSerializer.Serialize(request with { ExpectedRevision = current.Revision, Servers = [new("TRY", "localhost")], Try = [], ForcedHosts = [] }, JsonSerializerOptions.Web)))
            await AssertProblemAsync(reserved, HttpStatusCode.BadRequest, "VALIDATION_FAILED");
        Assert.Equal(text, await File.ReadAllTextAsync(config));
    }

    [Fact]
    public async Task Velocity_no_op_save_returns_the_revision_of_the_BOM_encoded_file()
    {
        var path = await ConvertToVelocityAsync();
        var endpoint = $"/api/v1/servers/{_serverId}/velocity";
        var client = _client!;
        var initial = (await client.GetFromJsonAsync<VelocityConfigurationDto>(endpoint))!;
        var request = new UpdateVelocityConfigurationRequest(initial.Revision, initial.Port, [], [], [], "NONE", true);
        using var first = await SendJsonAsync(HttpMethod.Put, endpoint, JsonSerializer.Serialize(request, JsonSerializerOptions.Web));
        first.EnsureSuccessStatusCode();

        await File.WriteAllTextAsync(path, await File.ReadAllTextAsync(path), new System.Text.UTF8Encoding(true));
        var withBom = (await client.GetFromJsonAsync<VelocityConfigurationDto>(endpoint))!;
        using var saved = await SendJsonAsync(HttpMethod.Put, endpoint,
            JsonSerializer.Serialize(request with { ExpectedRevision = withBom.Revision }, JsonSerializerOptions.Web));
        saved.EnsureSuccessStatusCode();
        Assert.Equal(withBom.Revision, (await saved.Content.ReadFromJsonAsync<VelocityConfigurationDto>())!.Revision);
    }

    [Fact]
    public async Task Velocity_secret_is_hidden_from_files_and_revealed_only_through_its_endpoint()
    {
        await ConvertToVelocityAsync();
        var secretFile = Path.Combine(_paths!.Instance(_serverId), VelocityToml.DefaultSecretFile);
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(secretFile));

        var listing = await _client!.GetStringAsync($"/api/v1/servers/{_serverId}/files?path=");
        Assert.DoesNotContain(VelocityToml.DefaultSecretFile, listing);
        Assert.Contains(VelocityToml.FileName, listing);
        using (var read = await _client.GetAsync($"/api/v1/servers/{_serverId}/files/content?path={VelocityToml.DefaultSecretFile}"))
            Assert.Equal(HttpStatusCode.NotFound, read.StatusCode);

        using var revealed = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/velocity/secret/reveal", "{}");
        revealed.EnsureSuccessStatusCode();
        Assert.Equal("no-store", revealed.Headers.CacheControl?.ToString());
        Assert.Equal((await File.ReadAllTextAsync(secretFile)).Trim(), (await revealed.Content.ReadFromJsonAsync<VelocitySecretDto>())!.Secret);

        using var properties = await _client.GetAsync($"/api/v1/servers/{_serverId}/properties");
        await AssertProblemAsync(properties, HttpStatusCode.NotFound, "VELOCITY_PAGE_UNAVAILABLE");
    }

    [Fact]
    public async Task Velocity_runs_backs_up_without_save_pauses_and_stops_from_its_shutdown_command()
    {
        if (!OperatingSystem.IsLinux()) return;
        await ConvertToVelocityAsync();
        try
        {
            var started = await QueueActionAndWaitAsync("start");
            Assert.Equal("Completed", started.GetProperty("state").GetString());
            await WaitForServerAsync(server => server.State == ServerState.Running);

            var console = _factory!.Services.GetRequiredService<ConsoleService>();
            await console.AppendAsync(_serverId, "stdout", "[12:00:00 INFO]: [connected player] Alex (/127.0.0.1:52345) has connected");
            using (var online = JsonDocument.Parse(await _client!.GetStringAsync($"/api/v1/servers/{_serverId}")))
            {
                Assert.Equal(1, online.RootElement.GetProperty("playerCount").GetInt32());
                Assert.Equal(500, online.RootElement.GetProperty("maxPlayers").GetInt32());
            }
            await console.AppendAsync(_serverId, "stdout", "[12:01:00 INFO]: [connected player] Alex (/127.0.0.1:52345) has disconnected: Disconnected");
            using (var offline = JsonDocument.Parse(await _client.GetStringAsync($"/api/v1/servers/{_serverId}")))
                Assert.Equal(0, offline.RootElement.GetProperty("playerCount").GetInt32());

            using (var backup = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/backups", "{}"))
            {
                Assert.Equal(HttpStatusCode.Accepted, backup.StatusCode);
                using var job = JsonDocument.Parse(await backup.Content.ReadAsStringAsync());
                var completed = await WaitForJobAsync(job.RootElement.GetProperty("id").GetGuid());
                Assert.Equal("Completed", completed.GetProperty("state").GetString());
            }
            await WaitForServerAsync(server => server.State == ServerState.Running);

            using (var command = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/console", "{\"command\":\"/shutdown\"}"))
                Assert.True(command.IsSuccessStatusCode, await command.Content.ReadAsStringAsync());
            await WaitForServerAsync(server => server.State == ServerState.Stopped && server.ProcessId == null);
        }
        finally { await StopManagedServerAsync(); }
    }

    [Fact]
    public async Task Invalid_velocity_toml_stays_repairable_from_files_without_exposing_the_secret()
    {
        var config = await ConvertToVelocityAsync();
        var instance = _paths!.Instance(_serverId);
        var valid = await File.ReadAllTextAsync(config);
        // The escaped name would be misread by a line scan, so nothing short of a full parse can be trusted.
        var named = valid.Replace("forwarding-secret-file = \"forwarding.secret\"", "forwarding-secret-file = \"secr\\u0065ts/proxy.secret\"", StringComparison.Ordinal);
        var broken = named + "\n[broken";
        Directory.CreateDirectory(Path.Combine(instance, "secrets"));
        Directory.CreateDirectory(Path.Combine(instance, "plugins"));
        var customSecret = Path.Combine(instance, "secrets", "proxy.secret");
        var plugin = Path.Combine(instance, "plugins", "plugin.jar");
        await File.WriteAllTextAsync(customSecret, "custom-secret");
        await File.WriteAllTextAsync(plugin, "jar");
        await File.WriteAllTextAsync(config, broken);
        var permissions = _factory!.Services.GetRequiredService<InstancePermissionService>();
        var groupReadable = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead | UnixFileMode.GroupWrite;
        var ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(customSecret, ownerOnly);
            // A backup restore normalizes the whole instance; it must not widen the unknown custom secret.
            await permissions.NormalizeInstanceAsync(_serverId);
            Assert.Equal(ownerOnly, File.GetUnixFileMode(customSecret));
            Assert.Equal(ownerOnly, File.GetUnixFileMode(plugin));
        }

        using (var page = await _client!.GetAsync($"/api/v1/servers/{_serverId}/velocity"))
            await AssertProblemAsync(page, HttpStatusCode.Conflict, "VELOCITY_CONFIG_UNSUPPORTED");
        // Live summaries fall back to Velocity's default instead of failing.
        using (var summary = JsonDocument.Parse(await _client.GetStringAsync($"/api/v1/servers/{_serverId}")))
            Assert.Equal(500, summary.RootElement.GetProperty("maxPlayers").GetInt32());

        // Only velocity.toml stays reachable from Files until it parses again.
        using (var listing = JsonDocument.Parse(await _client.GetStringAsync($"/api/v1/servers/{_serverId}/files?path=")))
            Assert.Equal([VelocityToml.FileName], listing.RootElement.EnumerateArray().Select(x => x.GetProperty("name").GetString()));
        using (var nested = await _client.GetAsync($"/api/v1/servers/{_serverId}/files?path=secrets"))
            await AssertProblemAsync(nested, HttpStatusCode.Conflict, "VELOCITY_CONFIG_REPAIR_REQUIRED");
        foreach (var path in new[] { VelocityToml.DefaultSecretFile, "secrets/proxy.secret", "plugins/plugin.jar" })
            using (var read = await _client.GetAsync($"/api/v1/servers/{_serverId}/files/content?path={path}"))
                await AssertProblemAsync(read, HttpStatusCode.Conflict, "VELOCITY_CONFIG_REPAIR_REQUIRED");
        using (var move = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/files/move", "{\"source\":\"secrets\",\"destination\":\"exposed\"}"))
            await AssertProblemAsync(move, HttpStatusCode.Conflict, "VELOCITY_CONFIG_REPAIR_REQUIRED");
        using (var delete = await SendJsonAsync(HttpMethod.Delete, $"/api/v1/servers/{_serverId}/files?path=secrets", "{}"))
            await AssertProblemAsync(delete, HttpStatusCode.Conflict, "VELOCITY_CONFIG_REPAIR_REQUIRED");
        Assert.Equal("custom-secret", await File.ReadAllTextAsync(customSecret));

        var snapshot = await _client.GetFromJsonAsync<FileContentDto>($"/api/v1/servers/{_serverId}/files/content?path={VelocityToml.FileName}");
        Assert.Equal(broken, snapshot!.Content);
        using (var repaired = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/files/content?path={VelocityToml.FileName}",
                   JsonSerializer.Serialize(new SaveFileRequest(named, snapshot.Revision), JsonSerializerOptions.Web)))
            Assert.Equal(HttpStatusCode.NoContent, repaired.StatusCode);
        if (!OperatingSystem.IsWindows())
        {
            // Repairing re-normalizes against the parsed name: secrets stay 0600 and other files get group access back.
            Assert.Equal(ownerOnly, File.GetUnixFileMode(Path.Combine(instance, VelocityToml.DefaultSecretFile)));
            Assert.Equal(ownerOnly, File.GetUnixFileMode(customSecret));
            Assert.Equal(groupReadable, File.GetUnixFileMode(plugin));
        }
        var repairedListing = await _client.GetStringAsync($"/api/v1/servers/{_serverId}/files?path=");
        Assert.Contains("plugins", repairedListing);
        Assert.DoesNotContain(VelocityToml.DefaultSecretFile, repairedListing);
        Assert.DoesNotContain("proxy.secret", await _client.GetStringAsync($"/api/v1/servers/{_serverId}/files?path=secrets"));
        using (var read = await _client.GetAsync($"/api/v1/servers/{_serverId}/files/content?path=secrets/proxy.secret"))
            Assert.Equal(HttpStatusCode.NotFound, read.StatusCode);

        var page2 = await _client.GetFromJsonAsync<VelocityConfigurationDto>($"/api/v1/servers/{_serverId}/velocity");
        Assert.True(page2!.HasForwardingSecret);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Removing_the_Velocity_config_from_Files_applies_repair_permissions(bool move)
    {
        if (OperatingSystem.IsWindows()) return;
        var config = await ConvertToVelocityAsync();
        var marker = Path.Combine(Path.GetDirectoryName(config)!, "regular.txt");
        await File.WriteAllTextAsync(marker, "fixture");
        File.SetUnixFileMode(marker, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead);
        var endpoint = $"/api/v1/servers/{_serverId}/files";
        using var deletion = new HttpRequestMessage(HttpMethod.Delete, endpoint + "?path=velocity.toml");
        if (!move)
        {
            using var unconfirmed = await SendJsonAsync(HttpMethod.Delete, endpoint + "?path=velocity.toml", "{}");
            await AssertProblemAsync(unconfirmed, HttpStatusCode.Conflict, "FILE_REVISION_CONFLICT");
            var preview = await _client!.GetFromJsonAsync<DeletePreviewDto>(endpoint + "/delete-preview?path=velocity.toml");
            deletion.Headers.Add("X-File-Revision", preview!.Revision);
            deletion.Headers.Add("X-XSRF-TOKEN", await GetAntiforgeryAsync());
        }
        using var response = move
            ? await SendJsonAsync(HttpMethod.Post, endpoint + "/move", """{"source":"velocity.toml","destination":"old.toml"}""")
            : await _client!.SendAsync(deletion);
        response.EnsureSuccessStatusCode();
        Assert.False(File.Exists(config));
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(marker));
    }

    [Fact]
    public async Task Absolute_in_instance_forwarding_secret_is_hidden_and_owner_only_after_a_Files_save()
    {
        await ConvertToVelocityAsync();
        var root = _paths!.Instance(_serverId);
        var folder = Directory.CreateDirectory(Path.Combine(root, "secrets"));
        var protectedFile = Path.Combine(folder.FullName, "proxy.key");
        await File.WriteAllTextAsync(protectedFile, "test fixture");
        await File.WriteAllTextAsync(Path.Combine(folder.FullName, "visible.txt"), "ordinary file");

        var endpoint = $"/api/v1/servers/{_serverId}/files";
        var client = _client!;
        var snapshot = (await client.GetFromJsonAsync<FileContentDto>(endpoint + "/content?path=velocity.toml"))!;
        var edited = snapshot.Content.Replace("\"forwarding.secret\"", VelocityToml.Quote(protectedFile), StringComparison.Ordinal);
        using var saved = await SendJsonAsync(HttpMethod.Put, endpoint + "/content?path=velocity.toml",
            JsonSerializer.Serialize(new SaveFileRequest(edited, snapshot.Revision), JsonSerializerOptions.Web));
        saved.EnsureSuccessStatusCode();

        var files = await client.GetFromJsonAsync<FileEntryDto[]>(endpoint + "?path=secrets");
        Assert.Equal("visible.txt", Assert.Single(files!).Name);
        using var read = await client.GetAsync(endpoint + "/content?path=secrets/proxy.key");
        Assert.Equal(HttpStatusCode.NotFound, read.StatusCode);
        using var remove = await SendJsonAsync(HttpMethod.Delete, endpoint + "?path=secrets", "{}");
        Assert.Equal(HttpStatusCode.NotFound, remove.StatusCode);
        Assert.True(File.Exists(protectedFile));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(protectedFile));
        using var reveal = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/velocity/secret/reveal", "{}");
        await AssertProblemAsync(reveal, HttpStatusCode.Conflict, "VELOCITY_CONFIG_UNSUPPORTED");
    }

    [Fact]
    public async Task Velocity_secret_stays_owner_only_through_instance_permission_normalization()
    {
        if (OperatingSystem.IsWindows()) return;
        await ConvertToVelocityAsync();
        var secret = Path.Combine(_paths!.Instance(_serverId), VelocityToml.DefaultSecretFile);
        File.SetUnixFileMode(secret, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead | UnixFileMode.OtherRead);

        await _factory!.Services.GetRequiredService<InstancePermissionService>().NormalizeInstanceAsync(_serverId);

        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(secret));
        Assert.True(File.GetUnixFileMode(Path.Combine(_paths.Instance(_serverId), VelocityToml.FileName)).HasFlag(UnixFileMode.GroupRead));
    }

    [Fact]
    public async Task Velocity_secret_endpoints_refuse_paths_outside_the_instance_or_through_links()
    {
        if (OperatingSystem.IsWindows()) return;
        var config = await ConvertToVelocityAsync();
        var instance = _paths!.Instance(_serverId);
        var outside = Path.Combine(Path.GetTempPath(), "mcpanel-velocity-outside-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(outside);
        try
        {
            await File.WriteAllTextAsync(Path.Combine(outside, "proxy.secret"), "outside-secret");
            Directory.CreateSymbolicLink(Path.Combine(instance, "linked"), outside);
            var text = await File.ReadAllTextAsync(config);
            await File.WriteAllTextAsync(config, text.Replace("\"forwarding.secret\"", "\"linked/proxy.secret\"", StringComparison.Ordinal));

            using (var reveal = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/velocity/secret/reveal", "{}"))
                await AssertProblemAsync(reveal, HttpStatusCode.Conflict, "VELOCITY_CONFIG_UNSUPPORTED");
            using (var generate = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/velocity/secret/generate", "{}"))
                await AssertProblemAsync(generate, HttpStatusCode.Conflict, "VELOCITY_CONFIG_UNSUPPORTED");
            Assert.Equal("outside-secret", await File.ReadAllTextAsync(Path.Combine(outside, "proxy.secret")));

            await File.WriteAllTextAsync(config, text.Replace("\"forwarding.secret\"", "\"/etc/hostname\"", StringComparison.Ordinal));
            var page = await _client!.GetFromJsonAsync<VelocityConfigurationDto>($"/api/v1/servers/{_serverId}/velocity");
            Assert.False(page!.HasForwardingSecret);
            Assert.Contains(page.Warnings, x => x.Contains("forwarding-secret-file", StringComparison.Ordinal));
            using (var reveal = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/velocity/secret/reveal", "{}"))
                await AssertProblemAsync(reveal, HttpStatusCode.Conflict, "VELOCITY_CONFIG_UNSUPPORTED");
        }
        finally { Directory.Delete(outside, true); }
    }

    private VelocityProxyService VelocityServiceWith(SaveChangesInterceptor interceptor) =>
        ActivatorUtilities.CreateInstance<VelocityProxyService>(_factory!.Services, (IDbContextFactory<StateDbContext>)new InterceptedStateFactory(
            new DbContextOptionsBuilder<StateDbContext>().UseSqlite($"Data Source={_paths!.StateDatabase};Pooling=False").AddInterceptors(interceptor).Options));

    private async Task<int> StoredPortAsync()
    {
        await using var db = await _factory!.Services.GetRequiredService<IDbContextFactory<StateDbContext>>().CreateDbContextAsync();
        return await db.Servers.AsNoTracking().Where(x => x.Id == _serverId).Select(x => x.Port).SingleAsync();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Velocity_save_restores_the_previous_file_and_secret_when_the_database_commit_fails(bool existingEmptySecret)
    {
        var config = await ConvertToVelocityAsync();
        var instance = _paths!.Instance(_serverId);
        var secret = Path.Combine(instance, VelocityToml.DefaultSecretFile);
        File.Delete(secret);
        if (existingEmptySecret)
        {
            await File.WriteAllBytesAsync(secret, []);
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(secret, UnixFileMode.UserRead);
        }
        var customMode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead;
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(config, customMode);
        var before = await File.ReadAllBytesAsync(config);
        var port = await StoredPortAsync();
        var service = VelocityServiceWith(new FailingSave());
        var loaded = await service.GetAsync(_serverId, default);

        var request = new UpdateVelocityConfigurationRequest(loaded.Revision, 32_177, [new("lobby", "127.0.0.1:32200")], ["lobby"], [], "MODERN", true);
        await Assert.ThrowsAsync<InvalidOperationException>(() => service.UpdateAsync(_serverId, request, default));

        Assert.Equal(before, await File.ReadAllBytesAsync(config));
        if (!OperatingSystem.IsWindows()) Assert.Equal(customMode, File.GetUnixFileMode(config));
        if (existingEmptySecret)
        {
            Assert.Empty(await File.ReadAllBytesAsync(secret));
            if (!OperatingSystem.IsWindows()) Assert.Equal(UnixFileMode.UserRead, File.GetUnixFileMode(secret));
        }
        else Assert.False(File.Exists(secret));
        Assert.Equal(port, await StoredPortAsync());
        Assert.DoesNotContain(Directory.EnumerateFiles(instance), x => Path.GetFileName(x).StartsWith(".velocity.toml.", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Velocity_secret_rotation_matches_the_restart_flag_on_failure_and_cancellation()
    {
        if (!OperatingSystem.IsLinux()) return;
        await ConvertToVelocityAsync();
        try
        {
            var started = await QueueActionAndWaitAsync("start");
            Assert.Equal("Completed", started.GetProperty("state").GetString());
            await WaitForServerAsync(x => x.State == ServerState.Running && !x.RestartRequired);
            var failing = VelocityServiceWith(new FailingSave());
            var original = await failing.RevealSecretAsync(_serverId, default);
            await Assert.ThrowsAsync<InvalidOperationException>(() => failing.GenerateSecretAsync(_serverId, default, confirmReplace:true));
            Assert.True(original == await failing.RevealSecretAsync(_serverId, default));
            Assert.False((await failing.GetAsync(_serverId, default)).RestartRequired);

            using var cancellation = new CancellationTokenSource();
            var cancelling = VelocityServiceWith(new CancellingSave(cancellation));
            var rotated = await cancelling.GenerateSecretAsync(_serverId, cancellation.Token,confirmReplace:true);
            Assert.True(cancellation.IsCancellationRequested);
            Assert.True(rotated != original && rotated == await cancelling.RevealSecretAsync(_serverId, default));
            Assert.True((await cancelling.GetAsync(_serverId, default)).RestartRequired);
        }
        finally { await StopManagedServerAsync(); }
    }

    [Fact]
    public async Task Velocity_save_completes_the_file_and_database_pair_once_the_file_is_activated()
    {
        var config = await ConvertToVelocityAsync();
        using var cancellation = new CancellationTokenSource();
        var service = VelocityServiceWith(new CancellingSave(cancellation));
        var loaded = await service.GetAsync(_serverId, default);

        var request = new UpdateVelocityConfigurationRequest(loaded.Revision, 32_178, [], [], [], "NONE", true);
        var saved = await service.UpdateAsync(_serverId, request, cancellation.Token);

        Assert.True(cancellation.IsCancellationRequested);
        Assert.Equal(32_178, saved.Port);
        Assert.Equal(32_178, VelocityToml.BindPort(await File.ReadAllTextAsync(config)));
        Assert.Equal(32_178, await StoredPortAsync());
    }

    private sealed class InterceptedStateFactory(DbContextOptions<StateDbContext> options) : IDbContextFactory<StateDbContext>
    {
        public StateDbContext CreateDbContext() => new(options);
    }

    private sealed class FailingSave : SaveChangesInterceptor
    {
        public override ValueTask<InterceptionResult<int>> SavingChangesAsync(DbContextEventData eventData,
            InterceptionResult<int> result, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException("Simulated database failure.");
    }

    // Cancels the request at the database commit, after velocity.toml was already replaced.
    private sealed class CancellingSave(CancellationTokenSource cancellation) : SaveChangesInterceptor
    {
        public override ValueTask<InterceptionResult<int>> SavingChangesAsync(DbContextEventData eventData,
            InterceptionResult<int> result, CancellationToken cancellationToken = default)
        {
            cancellation.Cancel();
            return ValueTask.FromResult(result);
        }
    }
}

public sealed partial class ApiValidationRegressionTests
{
    [Fact]
    public async Task Velocity_plugin_upload_and_files_install_routes_copy_jars_into_plugins()
    {
        await ConvertToVelocityAsync();
        var instance = _paths!.Instance(_serverId);
        static byte[] PluginJar(string id)
        {
            using var output = new MemoryStream();
            using (var archive = new System.IO.Compression.ZipArchive(output, System.IO.Compression.ZipArchiveMode.Create, true))
            using (var writer = new StreamWriter(archive.CreateEntry("velocity-plugin.json").Open()))
                writer.Write($$"""{"id":"{{id}}","name":"{{id}}","version":"1.0"}""");
            return output.ToArray();
        }

        var csrf = await GetAntiforgeryAsync();
        using (var multipart = new MultipartFormDataContent())
        {
            multipart.Add(new ByteArrayContent(PluginJar("uploaded")), "file", "uploaded.jar");
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/upload") { Content = multipart };
            request.Headers.Add("X-XSRF-TOKEN", csrf);
            using var response = await _client!.SendAsync(request);
            response.EnsureSuccessStatusCode();
            using var result = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            Assert.Equal("uploaded.jar", result.RootElement.GetProperty("fileName").GetString());
            Assert.Equal("Parsed", result.RootElement.GetProperty("plugin").GetProperty("status").GetString());
        }

        await File.WriteAllBytesAsync(Path.Combine(instance, "staged.jar"), PluginJar("staged"));
        using (var installed = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/files", """{"path":"staged.jar"}"""))
            installed.EnsureSuccessStatusCode();
        Assert.True(File.Exists(Path.Combine(instance, "staged.jar")));
        using (var secret = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/files", """{"path":"forwarding.secret"}"""))
            await AssertProblemAsync(secret, HttpStatusCode.NotFound, "NOT_FOUND");

        using var plugins = JsonDocument.Parse(await _client!.GetStringAsync($"/api/v1/servers/{_serverId}/plugins"));
        Assert.Equal(["staged.jar", "uploaded.jar"], plugins.RootElement.EnumerateArray().Select(x => x.GetProperty("fileName").GetString()));

        // Another copy of an installed plugin is offered as a replacement the browser can confirm.
        await File.WriteAllBytesAsync(Path.Combine(instance, "staged-2.jar"), PluginJarVersion("staged", "2.0"));
        string sha512, incomingSha512;
        using (var conflict = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/files", """{"path":"staged-2.jar"}"""))
        {
            Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
            using var problem = JsonDocument.Parse(await conflict.Content.ReadAsStringAsync());
            Assert.Equal("PLUGIN_ALREADY_INSTALLED", problem.RootElement.GetProperty("code").GetString());
            var replacement = Assert.Single(problem.RootElement.GetProperty("replacements").EnumerateArray().ToList());
            Assert.Equal("staged.jar", replacement.GetProperty("installed").GetProperty("fileName").GetString());
            Assert.Equal("1.0", replacement.GetProperty("installed").GetProperty("version").GetString());
            Assert.Equal("staged-2.jar", replacement.GetProperty("incoming").GetProperty("fileName").GetString());
            Assert.Equal("same-plugin-id", replacement.GetProperty("reason").GetString());
            sha512 = replacement.GetProperty("installedSha512").GetString()!;
            incomingSha512 = replacement.GetProperty("incomingSha512").GetString()!;
        }
        // The JAR in Files changed after the prompt: the confirmation named other incoming bytes, so
        // nothing is replaced and the new content is offered instead.
        await File.WriteAllBytesAsync(Path.Combine(instance, "staged-2.jar"), PluginJarVersion("staged", "2.1"));
        using (var changed = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/files",
                   $$"""{"path":"staged-2.jar","replace":[{"fileName":"staged.jar","sha512":"{{sha512}}","incomingSha512":"{{incomingSha512}}"}]}"""))
        {
            Assert.Equal(HttpStatusCode.Conflict, changed.StatusCode);
            using var problem = JsonDocument.Parse(await changed.Content.ReadAsStringAsync());
            var offered = Assert.Single(problem.RootElement.GetProperty("replacements").EnumerateArray().ToList());
            Assert.Equal("2.1", offered.GetProperty("incoming").GetProperty("version").GetString());
            Assert.NotEqual(incomingSha512, offered.GetProperty("incomingSha512").GetString());
            incomingSha512 = offered.GetProperty("incomingSha512").GetString()!;
        }
        Assert.True(File.Exists(Path.Combine(instance, "plugins", "staged.jar")));
        using (var replaced = await SendJsonAsync(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/files",
                   $$"""{"path":"staged-2.jar","replace":[{"fileName":"staged.jar","sha512":"{{sha512}}","incomingSha512":"{{incomingSha512}}"}]}"""))
        {
            replaced.EnsureSuccessStatusCode();
            using var result = JsonDocument.Parse(await replaced.Content.ReadAsStringAsync());
            Assert.Equal(["staged.jar"], result.RootElement.GetProperty("replacedFiles").EnumerateArray().Select(x => x.GetString()));
        }
        Assert.False(File.Exists(Path.Combine(instance, "plugins", "staged.jar")));
        Assert.True(File.Exists(Path.Combine(instance, "plugins", "staged-2.jar")));

        // An upload carries its confirmation as a JSON form field.
        string uploadedSha, uploadedIncoming;
        using (var multipart = new MultipartFormDataContent())
        {
            multipart.Add(new ByteArrayContent(PluginJarVersion("uploaded", "2.0")), "file", "uploaded-2.jar");
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/upload") { Content = multipart };
            request.Headers.Add("X-XSRF-TOKEN", csrf);
            using var response = await _client!.SendAsync(request);
            Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
            using var problem = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            uploadedSha = problem.RootElement.GetProperty("replacements")[0].GetProperty("installedSha512").GetString()!;
            uploadedIncoming = problem.RootElement.GetProperty("replacements")[0].GetProperty("incomingSha512").GetString()!;
        }
        using (var multipart = new MultipartFormDataContent())
        {
            multipart.Add(new ByteArrayContent(PluginJarVersion("uploaded", "2.0")), "file", "uploaded-2.jar");
            multipart.Add(new StringContent($$"""[{"fileName":"uploaded.jar","sha512":"{{uploadedSha}}","incomingSha512":"{{uploadedIncoming}}"}]"""), "replace");
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/v1/servers/{_serverId}/plugins/upload") { Content = multipart };
            request.Headers.Add("X-XSRF-TOKEN", csrf);
            using var response = await _client!.SendAsync(request);
            response.EnsureSuccessStatusCode();
        }
        Assert.False(File.Exists(Path.Combine(instance, "plugins", "uploaded.jar")));

        static byte[] PluginJarVersion(string id, string version)
        {
            using var output = new MemoryStream();
            using (var archive = new System.IO.Compression.ZipArchive(output, System.IO.Compression.ZipArchiveMode.Create, true))
            using (var writer = new StreamWriter(archive.CreateEntry("velocity-plugin.json").Open()))
                writer.Write($$"""{"id":"{{id}}","name":"{{id}}","version":"{{version}}"}""");
            return output.ToArray();
        }
    }
}
