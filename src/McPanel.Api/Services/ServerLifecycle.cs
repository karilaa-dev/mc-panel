using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

internal static class ServerLifecycle
{
    // A recovery lock is stored as Error even when the separate runtime survived a panel restart.
    // Expose Stop until the process is gone. The lock still prevents Start and file changes.
    public static ServerState DisplayState(ServerEntity server, bool running) =>
        server.RecoveryRequired && running ? ServerState.Running : server.State;

    public static bool IsRunningOrStopped(ServerState state, bool processRunning) =>
        state == (processRunning ? ServerState.Running : ServerState.Stopped);

    public static bool IsStable(ServerState state, bool processRunning) =>
        IsRunningOrStopped(state, processRunning) || (state == ServerState.Crashed && !processRunning);

    public static void RequireStartable(ServerEntity server, bool processRunning)
    {
        if (processRunning || server.State is ServerState.Running or ServerState.Starting or ServerState.Stopping)
            throw PanelProblems.Conflict("SERVER_BUSY", "The server already has a managed process.");
        if (server.RecoveryRequired || server.State is not (ServerState.Stopped or ServerState.Crashed))
            throw PanelProblems.Conflict("SERVER_BUSY", "The server cannot be started in its current state.");
    }

    public static void BeginStart(ServerEntity server, bool recovery)
    {
        server.State = ServerState.Starting;
        server.ProcessId = null;
        server.UpdatedAt = DateTimeOffset.UtcNow;
        if (!recovery) server.CrashAttempts = 0;
    }

    public static void RollbackFailed(ServerEntity server)
    {
        server.RequireRecovery("Interrupted recovery could not restore the original files. Recovery artifacts have been preserved.");
        server.ProcessId = null;
    }

    // A failed journal must block this server without preventing recovery of other servers.
    public static async Task BlockAfterRollbackFailureAsync(
        StateDbContext state, Guid id, ILogger? logger, CancellationToken token)
    {
        try
        {
            var server = await state.Servers.SingleOrDefaultAsync(x => x.Id == id, token);
            if (server is null) return;
            RollbackFailed(server);
            server.UpdatedAt = DateTimeOffset.UtcNow;
            await state.SaveChangesAsync(token);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            logger?.LogError(error, "Could not block server {ServerId} after rollback failed", id);
        }
    }

    public static void StartFailed(ServerEntity server)
    {
        server.State = ServerState.Crashed;
        server.ProcessId = null;
        server.UpdatedAt = DateTimeOffset.UtcNow;
    }

    public static void AcceptRuntimeStart(ServerEntity server, RuntimeServerSnapshot snapshot)
    {
        server.State = snapshot.State == RuntimeProcessState.Running ? ServerState.Running : ServerState.Starting;
        server.ProcessId = snapshot.ProcessId;
        server.StartedAt = snapshot.StartedAt;
        server.RestartRequired = false;
        server.UpdatedAt = DateTimeOffset.UtcNow;
    }

    public static ServerState Observe(ServerEntity server, RuntimeProcessState observed, bool preserveOperation) =>
        server.RecoveryRequired ? ServerState.Error : observed switch
        {
            RuntimeProcessState.Starting => ServerState.Starting,
            RuntimeProcessState.Running or RuntimeProcessState.Stopped when preserveOperation && server.State is ServerState.BackingUp or ServerState.Updating => server.State,
            RuntimeProcessState.Running => ServerState.Running,
            RuntimeProcessState.Stopping => ServerState.Stopping,
            RuntimeProcessState.Crashed => ServerState.Crashed,
            _ => ServerState.Stopped
        };
}
