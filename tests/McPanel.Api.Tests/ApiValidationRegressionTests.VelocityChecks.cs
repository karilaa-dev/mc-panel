using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    [Theory]
    [InlineData("localhost:35128", true)]
    [InlineData("[::1]:35128", false)]
    public async Task Velocity_draft_checks_local_files_and_never_contacts_external_targets_or_returns_secrets(string address, bool matched)
    {
        await ConvertToVelocityAsync(BackupPort);
        var backend = Guid.NewGuid();
        await WithStateDbAsync(async db =>
        {
            db.Servers.Add(new ServerEntity
            {
                Id = backend,
                Name = "Lobby",
                Port = 35128,
                Version = "1.21.8",
                JavaRuntimeId = JavaId,
                Kind = ServerKind.Paper,
                State = ServerState.Running,
                RestartRequired = true
            });
            await db.SaveChangesAsync();
        });
        var prior = await File.ReadAllTextAsync(VelocityConfigPath());
        var directory = _paths!.Instance(backend);
        Directory.CreateDirectory(Path.Combine(directory, "config"));
        await File.WriteAllTextAsync(Path.Combine(directory, "server.properties"), "online-mode=false\nserver-ip=127.0.0.1\nserver-port=35128");
        await File.WriteAllTextAsync(Path.Combine(directory, "spigot.yml"), "settings: {bungeecord: false}");
        var value = matched ? "fixture-velocity" : "fixture-backend";
        await File.WriteAllTextAsync(Path.Combine(directory, "config", "paper-global.yml"),
            $"proxies: {{velocity: {{enabled: true, online-mode: false, secret: {value}}}}}");
        await File.WriteAllTextAsync(Path.Combine(_paths.Instance(_serverId), "forwarding.secret"), "fixture-velocity");
        var endpoint = $"/api/v1/servers/{_serverId}/velocity";
        using var overwrite = await SendJsonAsync(HttpMethod.Post, endpoint + "/secret/generate", "{}");
        await AssertProblemAsync(overwrite, HttpStatusCode.Conflict, "SECRET_EXISTS");
        var config = await _client!.GetFromJsonAsync<VelocityConfigurationDto>(endpoint);
        var request = new UpdateVelocityConfigurationRequest(config!.Revision, BackupPort,
            [new("lobby", address), new("external", "outside.invalid")], ["lobby"], [], "MODERN", false);
        using var response = await SendJsonAsync(HttpMethod.Post, endpoint + "/check-backends", JsonSerializer.Serialize(request));
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadAsStringAsync();
        Assert.DoesNotContain("fixture-", result);
        Assert.DoesNotContain("Gate", result);
        var checks = await response.Content.ReadFromJsonAsync<GateBackendCheckDto[]>();
        var managed = Assert.Single(checks!, x => x.ServerId == backend);
        Assert.Contains("Restart", managed.RuntimeNote);
        Assert.Equal(matched ? "Passed" : "Problem", Assert.Single(managed.Settings!, x => x.Setting == "proxies.velocity.secret").Status);
        Assert.Equal("Passed", Assert.Single(managed.Settings!, x => x.Setting == "proxies.velocity.online-mode").Status);
        var remote = Assert.Single(checks!, x => x.BackendKind == "External");
        Assert.All(remote.Settings!, x => Assert.Equal("Unknown", x.Status));
        Assert.Equal(prior, await File.ReadAllTextAsync(VelocityConfigPath()));
        using var stale = await SendJsonAsync(HttpMethod.Post, endpoint + "/check-backends",
            JsonSerializer.Serialize(request with { ExpectedRevision = "earlier" }));
        await AssertProblemAsync(stale, HttpStatusCode.Conflict, "CONFIGURATION_CHANGED");
    }
}
