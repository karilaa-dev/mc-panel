using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Services;

namespace McPanel.Api.Tests;

public class CreationIdentityTests
{
    [Fact]
    public void Request_identity_checks_operation_and_inputs_before_reusing_a_job()
    {
        var request = new CreateServerRequest("Lobby", ServerKind.Paper, "1.21", "java21", 2048, 25565, true);
        var job = new JobEntity { Type = "Install", InputJson = JsonSerializer.Serialize(request) };
        Assert.True(ServerInstallerService.SameCreation(job, request with { Name = " Lobby " }));
        Assert.False(ServerInstallerService.SameCreation(job, request with { Port = 25567 }));
        Assert.False(ServerInstallerService.SameCreation(job, request with { Kind = ServerKind.Vanilla }));
        Assert.False(ServerInstallerService.SameCreation(job, new CreateGateServerRequest("Lobby", 25565)));
        var pack = new CreateModpackServerRequest("Pack", "upload-id", "java21", 2048, 25568, true, SelectedOptionalFiles: ["b", "a"]);
        job.Type = "InstallModpack";
        job.InputJson = JsonSerializer.Serialize(pack);
        Assert.True(ServerInstallerService.SameCreation(job, pack with { SelectedOptionalFiles = ["a", "b"] }));
        Assert.False(ServerInstallerService.SameCreation(job, pack with { SelectedOptionalFiles = ["a"] }));
        Assert.False(ServerInstallerService.SameCreation(job, pack with { ImportToken = "different" }));
    }
}
