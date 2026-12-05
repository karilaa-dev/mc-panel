using McPanel.Api.Data;
using McPanel.Api.Services;

namespace McPanel.Api.Tests;

public sealed class RuntimeObservationTests
{
    [Theory]
    [InlineData(ServerState.BackingUp, RuntimeProcessState.Running, ServerState.BackingUp, ServerState.Running)]
    [InlineData(ServerState.Updating, RuntimeProcessState.Stopped, ServerState.Updating, ServerState.Stopped)]
    [InlineData(ServerState.BackingUp, RuntimeProcessState.Crashed, ServerState.Crashed, ServerState.Crashed)]
    [InlineData(ServerState.Updating, RuntimeProcessState.Starting, ServerState.Starting, ServerState.Starting)]
    [InlineData(ServerState.BackingUp, RuntimeProcessState.Stopping, ServerState.Stopping, ServerState.Stopping)]
    [InlineData(ServerState.Stopped, RuntimeProcessState.Running, ServerState.Running, ServerState.Running)]
    public void Regular_and_startup_passes_resolve_observations(
        ServerState recorded, RuntimeProcessState observed, ServerState regular, ServerState startup)
    {
        var server = new ServerEntity { Name = "world", Version = "1.21", JavaRuntimeId = "java", State = recorded };
        Assert.Equal(regular, ServerLifecycle.Observe(server, observed, preserveOperation: true));
        Assert.Equal(startup, ServerLifecycle.Observe(server, observed, preserveOperation: false));

        server.RecoveryRequired = true;
        Assert.Equal(ServerState.Error, ServerLifecycle.Observe(server, observed, preserveOperation: true));
        Assert.Equal(ServerState.Error, ServerLifecycle.Observe(server, observed, preserveOperation: false));
    }
}
