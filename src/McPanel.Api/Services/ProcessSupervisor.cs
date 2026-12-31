using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Hubs;
using McPanel.Api.Infrastructure;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace McPanel.Api.Services;

public sealed record ServerRuntimeMetrics(
    double CpuPercent, double MemoryUsedMb, double MemoryPeakMb, double SwapUsedMb,
    double AnonymousMemoryMb, double FileMemoryMb, double KernelMemoryMb, double SocketMemoryMb,
    bool MemoryEnforced, long UptimeSeconds, bool Available = true, DateTimeOffset? SampleTime = null, int? ProcessMemoryLimitMb = null);

public interface IServerProcessStatus
{
    bool IsRunning(Guid id);
}

public sealed class ProcessSupervisor(
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    ConsoleService console,
    AsyncKeyedLock keyedLock,
    JavaDiscoveryService javaDiscovery,
    CgroupMemoryService cgroups,
    PersistentRuntimeClient persistentRuntime,
    GateProxyService gate,
    OperationQueue operations,
    IOptions<PanelOptions> options,
    IHubContext<PanelHub> hub,
    SessionAudience audience,
    IHostApplicationLifetime lifetime,
    ILogger<ProcessSupervisor> logger) : BackgroundService, IServerProcessStatus
{
    private readonly AsyncKeyedLock _immediateStopLocks = new();
    private readonly AsyncKeyedLock _lifecycleAdmissionLocks = new();
    private readonly ConcurrentDictionary<Guid, long> _stopGenerations = new();

    public static IReadOnlyList<string> AikarFlags { get; } = new[]
    {
        "-XX:+UseG1GC",
        "-XX:+ParallelRefProcEnabled",
        "-XX:MaxGCPauseMillis=200",
        "-XX:+UnlockExperimentalVMOptions",
        "-XX:+DisableExplicitGC",
        "-XX:+AlwaysPreTouch",
        "-XX:G1NewSizePercent=30",
        "-XX:G1MaxNewSizePercent=40",
        "-XX:G1HeapRegionSize=8M",
        "-XX:G1ReservePercent=20",
        "-XX:G1HeapWastePercent=5",
        "-XX:G1MixedGCCountTarget=4",
        "-XX:InitiatingHeapOccupancyPercent=15",
        "-XX:G1MixedGCLiveThresholdPercent=90",
        "-XX:G1RSetUpdatingPauseTimePercent=5",
        "-XX:SurvivorRatio=32",
        "-XX:+PerfDisableSharedMem",
        "-XX:MaxTenuringThreshold=1",
        "-Dusing.aikars.flags=https://mcflags.emc.gs",
        "-Daikars.new.flags=true"
    };
    private readonly ConcurrentDictionary<Guid, ManagedProcess> _processes = new();
    private readonly SemaphoreSlim _memoryAdmission = new(1, 1);
    private readonly ConcurrentDictionary<Guid, RuntimeProcessState> _runtimeStates = new();
    private bool _persistentInitialized;
    private bool _runtimeOwnsRecovery;

    public bool UsesPersistentRuntime => persistentRuntime.Enabled;
    public Task<RuntimeSaveLease> AcquireSaveLeaseAsync(Guid id, CancellationToken token) => persistentRuntime.AcquireSaveLeaseAsync(id, token);
    public Task<RuntimeSaveLease> RenewSaveLeaseAsync(RuntimeSaveLease lease, CancellationToken token) => persistentRuntime.RenewSaveLeaseAsync(lease, token);
    public Task ReleaseSaveLeaseAsync(RuntimeSaveLease lease, CancellationToken token) => persistentRuntime.ReleaseSaveLeaseAsync(lease, token);

    public override async Task StartAsync(CancellationToken cancellationToken)
    {
        if (persistentRuntime.Enabled)
        {
            IReadOnlyList<RuntimeServerSnapshot>? snapshots = null;
            Exception? lastFailure = null;
            for (var attempt = 0; attempt < 40 && snapshots is null; attempt++)
            {
                try { snapshots = await persistentRuntime.RefreshAsync(cancellationToken); }
                catch (PanelException exception) when (exception.Code == "RUNTIME_UNAVAILABLE")
                {
                    lastFailure = exception;
                    await Task.Delay(250, cancellationToken);
                }
            }
            if (snapshots is null) throw lastFailure ?? new InvalidOperationException("The persistent runtime did not become ready.");
            try { _runtimeOwnsRecovery = (await persistentRuntime.CapabilitiesAsync(cancellationToken))?.Features.Contains("runtime-recovery") == true; }
            catch (PanelException exception) when (exception.Code == "RUNTIME_OPERATION_FAILED") { _runtimeOwnsRecovery = false; }
            await ReconcilePersistentAsync(snapshots, true, cancellationToken);
            await RelayRuntimeConsoleAsync(cancellationToken);
            _persistentInitialized = true;
        }
        await base.StartAsync(cancellationToken);
    }

    public async Task<JobDto> QueueActionAsync(Guid id, string action, bool confirmKill, CancellationToken cancellationToken, string? clientRequestId = null)
    {
        var normalized = action.ToLowerInvariant();
        if (normalized == "kill" && !confirmKill) throw PanelProblems.Validation("Emergency kill requires confirm=true.");
        if (normalized is not ("start" or "stop" or "restart" or "kill")) throw PanelProblems.Validation("Unknown server action.");
        var stopGeneration = _stopGenerations.GetValueOrDefault(id);
        if (normalized == "kill")
        {
            using var emergencyLock = await _immediateStopLocks.AcquireAsync(id, cancellationToken);
            using var admission = await _lifecycleAdmissionLocks.AcquireAsync(id, cancellationToken);
            await using var lookup = await stateFactory.CreateDbContextAsync(cancellationToken);
            if (!await lookup.Servers.AnyAsync(x => x.Id == id, cancellationToken)) throw PanelProblems.NotFound("Server");
            _stopGenerations.AddOrUpdate(id, 1, (_, generation) => generation + 1);
            return await operations.RunImmediatelyAsync("Kill", id, async token =>
            {
                await operations.CancelPendingLifecycleAsync(id, token);
                // Never hold admission while waiting for a process operation's server lock.
                admission.Dispose();
                await KillAsync(id, token);
            }, cancellationToken);
        }
        JobEntity job;
        using (await keyedLock.AcquireAsync(id, cancellationToken))
        using (await _lifecycleAdmissionLocks.AcquireAsync(id, cancellationToken))
        {
            if (_stopGenerations.GetValueOrDefault(id) != stopGeneration)
                throw PanelProblems.Conflict("SERVER_BUSY", "An immediate stop superseded this lifecycle request.");
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, cancellationToken)
                ?? throw PanelProblems.NotFound("Server");
            var type = char.ToUpperInvariant(normalized[0]) + normalized[1..];
            var input = System.Text.Json.JsonSerializer.Serialize(new { action = normalized });
            if (clientRequestId is not null &&
                await OperationQueue.ExistingRequestAsync(db, clientRequestId, type, id, input, cancellationToken) is { } existing)
                return existing;
            if (await db.Jobs.AsNoTracking().Where(JobLifecycle.Active).AnyAsync(x => x.ServerId == id, cancellationToken))
                throw PanelProblems.Conflict("SERVER_BUSY", "Another operation is already running for this server.");
            if (server.Kind == ServerKind.Gate && normalized is "start" or "restart")
                await gate.ValidateStartConfigurationAsync(id, cancellationToken);
            if (normalized == "start") EnsurePortAvailable(server.Port);
            job = OperationQueue.CreatePending(type, id, clientRequestId);
            job.InputJson = input;
            db.Jobs.Add(job);
            try { await db.SaveChangesAsync(cancellationToken); }
            catch (DbUpdateException) when (clientRequestId is not null)
            {
                // Another server may have claimed the key under a different instance lock.
                if (await OperationQueue.ExistingRequestAsync(db, clientRequestId, type, id, input, cancellationToken) is { } claimed)
                    return claimed;
                throw;
            }
        }
        // Queue backpressure must not prevent an emergency stop from canceling this committed job.
        return await operations.HandoffCommittedAsync(job, async (_, _, token) =>
        {
            switch (normalized)
            {
                case "start": await StartAsync(id, false, token); break;
                case "stop": await StopAsync(id, token); break;
                case "restart": await RestartAsync(id, token); break;
                default: throw PanelProblems.Validation("Unknown server action.");
            }
        }, cancellationToken);
    }

    public async Task StartAsync(Guid id, bool recovery, CancellationToken cancellationToken)
    {
        if (persistentRuntime.Enabled) { await StartPersistentAsync(id, recovery, cancellationToken); return; }
        StartAttempt attempt;
        using (await keyedLock.AcquireAsync(id, cancellationToken))
            attempt = await BeginStartLockedAsync(id, recovery, cancellationToken);
        await CompleteStartAsync(id, attempt, cancellationToken);
    }

    private async Task StartPersistentAsync(Guid id, bool recovery, CancellationToken cancellationToken, int? expectedRecoveryAttempt = null)
    {
        using var serverLock = await keyedLock.AcquireAsync(id, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        // A stop can complete while scheduled recovery waits for the server lock.
        if (expectedRecoveryAttempt is { } attempt &&
            (server.State != ServerState.Crashed || !server.CrashRecovery || server.RecoveryRequired || server.CrashAttempts != attempt))
            return;
        ServerLifecycle.RequireStartable(server, persistentRuntime.IsRunning(id));
        if (server.Kind == ServerKind.Gate)
        {
            await StartPersistentGateLockedAsync(server, db, recovery, cancellationToken);
            return;
        }
        if (server.Kind == ServerKind.Calcite &&
            (await persistentRuntime.CapabilitiesAsync(cancellationToken))?.Features.Contains("calcite") != true)
            throw PanelProblems.Conflict("RUNTIME_UPGRADE_REQUIRED",
                "The active runtime predates Calcite support. Restart the updated runtime when all servers are stopped.");
        var (executable, _, instance) = await ValidateLaunchAsync(db, server, cancellationToken);
        await _memoryAdmission.WaitAsync(cancellationToken);
        try
        {
            EnsurePortAvailable(server.Port);
            var startInfo = BuildStartInfo(server, executable, instance);
            var launch = new RuntimeLaunchRequest(id, executable, instance, startInfo.ArgumentList.ToList(), server.MemoryMb, options.Value.GracefulStopSeconds,
                server.Kind == ServerKind.Calcite ? RuntimeWorkloadKind.Calcite : RuntimeWorkloadKind.Minecraft,
                CrashRecovery: server.CrashRecovery, GamePort: server.Port);
            await DispatchPersistentStartAsync(db, server, launch, recovery, cancellationToken);
        }
        finally { _memoryAdmission.Release(); }
    }

    private async Task StartPersistentGateLockedAsync(
        ServerEntity server, StateDbContext db, bool recovery, CancellationToken cancellationToken)
    {
        await _memoryAdmission.WaitAsync(cancellationToken);
        try
        {
            var launch = (await gate.PrepareLaunchAsync(server.Id, cancellationToken)) with { CrashRecovery = server.CrashRecovery };
            var total = HostMetricsService.ReadMemory().Total;
            var allocationMb = await db.Servers.Where(x => x.Id != server.Id &&
                (x.ProcessId != null || x.State == ServerState.Running || x.State == ServerState.Starting || x.State == ServerState.Stopping || x.State == ServerState.BackingUp))
                .SumAsync(x => (long)x.MemoryLimitMb, cancellationToken);
            if ((allocationMb + launch.MemoryLimitMb) * 1024 * 1024 > total * options.Value.MemoryAllocationFraction)
                throw new PanelException(409, "MEMORY_LIMIT_EXCEEDED", "Starting Gate would exceed the host memory allocation limit.");
            EnsurePortAvailable(server.Port);
            server.MemoryMb = server.InitialMemoryMb = server.MemoryLimitMb = launch.MemoryLimitMb;
            await DispatchPersistentStartAsync(db, server, launch, recovery, cancellationToken);
        }
        finally { _memoryAdmission.Release(); }
    }

    private async Task DispatchPersistentStartAsync(
        StateDbContext db, ServerEntity server, RuntimeLaunchRequest launch, bool recovery, CancellationToken cancellationToken)
    {
        ServerLifecycle.BeginStart(server, recovery);
        await db.SaveChangesAsync(cancellationToken);
        await PublishStateAsync(server, cancellationToken);
        RuntimeServerSnapshot snapshot;
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            // A dispatched launch continues in the runtime even if its caller cancels.
            // Keep the server lock until its reply so an immediate stop can drain it.
            snapshot = await persistentRuntime.StartAsync(launch, lifetime.ApplicationStopping);
        }
        catch
        {
            ServerLifecycle.StartFailed(server);
            await db.SaveChangesAsync(CancellationToken.None);
            await PublishStateAsync(server, CancellationToken.None);
            throw;
        }
        ServerLifecycle.AcceptRuntimeStart(server, snapshot);
        await db.SaveChangesAsync(cancellationToken);
        await PublishStateAsync(server, cancellationToken);
        _runtimeStates[server.Id] = snapshot.State;
    }

    private async Task<(string Executable, int Major, string Instance)> ValidateLaunchAsync(
        StateDbContext db, ServerEntity server, CancellationToken cancellationToken)
    {
        if (server.MemoryMb < PanelOptions.MinimumServerMemoryMb)
            throw new PanelException(409, "MEMORY_LIMIT_TOO_LOW", "The configured server memory is below the supported minimum.",
                $"Select at least {PanelOptions.MinimumServerMemoryMb} MiB for the server.");
        var instance = paths.Instance(server.Id);
        if (server.Kind == ServerKind.Calcite)
        {
            if (server.LaunchMode != LaunchMode.Native || server.LaunchTarget != CalciteDistribution.LaunchTarget)
                throw PanelProblems.Conflict("UPDATE_TARGET_INVALID", "Review the Calcite launcher in Runtime.");
            return (CalciteDistribution.Executable(instance), 0, instance);
        }
        var runtime = await db.JavaRuntimes.AsNoTracking().SingleOrDefaultAsync(x => x.Id == server.JavaRuntimeId, cancellationToken)
            ?? throw new PanelException(400, "JAVA_RUNTIME_NOT_FOUND", "The selected Java runtime was not found.");
        var probed = await javaDiscovery.ProbeAsync(runtime.Path, runtime.IsCustom, cancellationToken);
        var required = MinecraftJavaVersion.Required(server.Kind, server.Version, server.RequiredJavaMajor);
        MinecraftJavaVersion.RequireCompatible(server.Kind, server.Version, required, probed.Major);
        var launchTarget = ResolveLaunchTarget(instance, server.LaunchTarget);
        if (!File.Exists(launchTarget)) throw new PanelException(409, "OPERATION_FAILED", "The server launch target is missing.");
        return (runtime.Path, probed.Major, instance);
    }

    private async Task StopPersistentAsync(Guid id, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(id, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        if (!persistentRuntime.IsRunning(id))
        {
            if (server.State == ServerState.Stopped) return;
            if (server.State == ServerState.Crashed)
            {
                // The runtime can own a pending restart even when its process is gone.
                // Cancel that restart before presenting a stable recovery target.
                await persistentRuntime.RefreshAsync(cancellationToken);
                if (persistentRuntime.Get(id) is not null)
                {
                    var stopped = await persistentRuntime.StopAsync(id, cancellationToken);
                    if (stopped.State != RuntimeProcessState.Stopped)
                        throw PanelProblems.Conflict("SERVER_BUSY", "The runtime has not confirmed a stop. Refresh before restoring.");
                    _runtimeStates[id] = stopped.State;
                }
                server.State = ServerState.Stopped; server.CrashAttempts = 0; server.StartedAt = null; server.ProcessId = null;
                await db.SaveChangesAsync(cancellationToken); await PublishStateAsync(server, cancellationToken); return;
            }
            throw PanelProblems.Conflict("SERVER_NOT_RUNNING", "The server is not running.");
        }
        server.State = ServerState.Stopping; server.UpdatedAt = DateTimeOffset.UtcNow;
        await db.SaveChangesAsync(cancellationToken); await PublishStateAsync(server, cancellationToken);
        var snapshot = await persistentRuntime.StopAsync(id, cancellationToken);
        ApplySnapshot(server, snapshot); server.CrashAttempts = 0;
        await db.SaveChangesAsync(cancellationToken); await PublishStateAsync(server, cancellationToken);
        _runtimeStates[id] = snapshot.State;
    }

    private async Task KillPersistentAsync(Guid id, CancellationToken cancellationToken)
    {
        await using (var lookup = await stateFactory.CreateDbContextAsync(cancellationToken))
            if (!await lookup.Servers.AnyAsync(x => x.Id == id, cancellationToken)) throw PanelProblems.NotFound("Server");
        while (true)
        {
            // A published Starting state can precede the runtime launch. Keep interrupting
            // until startup releases the server lock, then obtain a fresh kill result.
            try { await persistentRuntime.KillAsync(id, cancellationToken); }
            catch (PanelException exception) when (exception.Code == "RUNTIME_OPERATION_FAILED")
            {
                // A first launch may not have a runtime record yet. The locked check below
                // distinguishes that gap from an operation that really cannot be stopped.
            }
            using var serverLock = keyedLock.TryAcquire(id);
            if (serverLock is null)
            {
                await Task.Delay(100, cancellationToken);
                continue;
            }
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
            RuntimeServerSnapshot? snapshot;
            try { snapshot = await persistentRuntime.KillAsync(id, cancellationToken); }
            catch (PanelException exception) when (exception.Code == "RUNTIME_OPERATION_FAILED")
            {
                snapshot = (await persistentRuntime.RefreshAsync(cancellationToken)).SingleOrDefault(x => x.ServerId == id);
                if (snapshot is not null && PersistentRuntimeClient.IsActive(snapshot.State)) throw;
            }
            if (snapshot is not null) ApplySnapshot(server, snapshot);
            else
            {
                // Cancellation before dispatch can leave a server with no runtime record.
                server.State = server.RecoveryRequired ? ServerState.Error : ServerState.Stopped;
                server.ProcessId = null; server.StartedAt = null; server.UpdatedAt = DateTimeOffset.UtcNow;
            }
            server.CrashAttempts = 0;
            await db.SaveChangesAsync(cancellationToken); await PublishStateAsync(server, cancellationToken);
            _runtimeStates[id] = snapshot?.State ?? RuntimeProcessState.Stopped;
            return;
        }
    }

    private async Task ExecutePersistentAsync(CancellationToken stoppingToken)
    {
        var initial = !_persistentInitialized;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                var snapshots = initial ? await persistentRuntime.RefreshAsync(stoppingToken) : await persistentRuntime.SubscribeAsync(stoppingToken);
                await ReconcilePersistentAsync(snapshots, initial, stoppingToken);
                initial = false;
                await RelayRuntimeConsoleAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
            catch (Exception exception) { logger.LogWarning(exception, "Persistent runtime reconciliation failed; retrying"); }
            try { await Task.Delay(TimeSpan.FromMilliseconds(500), stoppingToken); }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { break; }
        }

        await using var db = await stateFactory.CreateDbContextAsync();
        var keepRunning = await db.PanelSettings.Select(x => x.KeepServersRunningOnPanelStop).SingleOrDefaultAsync();
        if (!keepRunning)
        {
            try
            {
                var stops = (await persistentRuntime.RefreshAsync(CancellationToken.None)).Where(x => PersistentRuntimeClient.IsActive(x.State)).Select(x => StopForShutdownAsync(x.ServerId)).ToArray();
                await Task.WhenAll(stops);
            }
            catch (Exception exception) { logger.LogWarning(exception, "Could not apply stop-on-panel-shutdown policy"); }
        }
    }

    internal async Task ReconcilePersistentAsync(IReadOnlyList<RuntimeServerSnapshot> snapshots, bool initial, CancellationToken cancellationToken)
    {
        var byId = snapshots.ToDictionary(x => x.ServerId);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var servers = await db.Servers.ToListAsync(cancellationToken);
        var known = servers.Select(x => x.Id).ToHashSet();
        foreach (var orphan in snapshots.Where(x => !known.Contains(x.ServerId) && PersistentRuntimeClient.IsActive(x.State)))
        {
            try { await persistentRuntime.StopAsync(orphan.ServerId, cancellationToken); }
            catch (Exception exception) { logger.LogWarning(exception, "Could not stop orphan runtime server {ServerId}", orphan.ServerId); }
        }
        foreach (var server in servers)
        {
            var oldState = server.State; var oldProcessId = server.ProcessId; var oldStartedAt = server.StartedAt;
            var previous = _runtimeStates.GetValueOrDefault(server.Id, RuntimeProcessState.Stopped);
            if (byId.TryGetValue(server.Id, out var snapshot))
            {
                ApplySnapshot(server, snapshot, preserveOperationState: !initial);
                _runtimeStates[server.Id] = snapshot.State;
                if (!initial && PersistentRuntimeClient.IsActive(previous) && snapshot.State == RuntimeProcessState.Crashed)
                {
                    server.CrashAttempts++;
                    if (!_runtimeOwnsRecovery && server.CrashRecovery && !server.RecoveryRequired && CrashRecovery.Delay(server.CrashAttempts, TimeSpan.FromSeconds(5)) is { } delay)
                        SchedulePersistentRecovery(server.Id, server.CrashAttempts, delay);
                }
                if (_runtimeOwnsRecovery)
                {
                    server.CrashAttempts = snapshot.RecoveryAttempts;
                    await persistentRuntime.SetRecoveryPolicyAsync(server.Id, server.CrashRecovery && !server.RecoveryRequired, cancellationToken);
                }
            }
            else if (server.State is ServerState.Running or ServerState.Starting or ServerState.Stopping ||
                initial && server.State is (ServerState.BackingUp or ServerState.Updating))
            {
                server.State = ServerState.Crashed; server.ProcessId = null;
            }
            if (server.State != oldState || server.ProcessId != oldProcessId || server.StartedAt != oldStartedAt)
            {
                server.UpdatedAt = DateTimeOffset.UtcNow;
                await PublishStateAsync(server, cancellationToken);
            }
        }
        if (db.ChangeTracker.HasChanges()) await db.SaveChangesAsync(cancellationToken);
        if (initial)
        {
            // A runtime process cannot survive a host/runtime restart. Its persisted snapshot
            // is normalized to Crashed during runtime initialization, so start-on-boot must
            // restore both cleanly stopped and interrupted workloads on the initial pass.
            var startIds = servers.Where(x => !x.RecoveryRequired && x.StartOnBoot && x.State is ServerState.Stopped or ServerState.Crashed)
                .Select(x => x.Id).ToList();
            foreach (var id in startIds) SchedulePersistentStartOnBoot(id);
        }
    }

    private void SchedulePersistentStartOnBoot(Guid id)
    {
        _ = Task.Run(async () =>
        {
            try { await StartPersistentAsync(id, false, lifetime.ApplicationStopping); }
            catch (OperationCanceledException) when (lifetime.ApplicationStopping.IsCancellationRequested) { }
            catch (Exception exception) { logger.LogError(exception, "Start-on-boot failed for {ServerId}", id); }
        });
    }

    private void SchedulePersistentRecovery(Guid id, int attempt, TimeSpan delay)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                await Task.Delay(delay, lifetime.ApplicationStopping);
                await using var db = await stateFactory.CreateDbContextAsync(lifetime.ApplicationStopping);
                var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, lifetime.ApplicationStopping);
                if (server is null || !server.CrashRecovery || server.RecoveryRequired || server.CrashAttempts != attempt || server.State != ServerState.Crashed) return;
                await StartPersistentAsync(id, true, lifetime.ApplicationStopping, attempt);
            }
            catch (OperationCanceledException) when (lifetime.ApplicationStopping.IsCancellationRequested) { }
            catch (Exception exception) { logger.LogError(exception, "Persistent crash recovery failed for {ServerId}", id); }
        });
    }

    private async Task RelayRuntimeConsoleAsync(CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var admin = await db.Admins.SingleOrDefaultAsync(cancellationToken);
        if (admin is null) return;
        while (true)
        {
            var lines = await console.ReadGlobalAsync(admin.LastConsoleSequence, 500, cancellationToken);
            if (lines.Count == 0) break;
            await console.PublishExistingAsync(lines, cancellationToken);
            admin.LastConsoleSequence = lines[^1].Sequence;
            await db.SaveChangesAsync(cancellationToken);
        }
    }

    private static void ApplySnapshot(ServerEntity server, RuntimeServerSnapshot snapshot, bool preserveOperationState = false)
    {
        server.State = ServerLifecycle.Observe(server, snapshot.State, preserveOperationState);
        server.ProcessId = PersistentRuntimeClient.IsActive(snapshot.State) ? snapshot.ProcessId : null;
        server.StartedAt = snapshot.State == RuntimeProcessState.Stopped ? null : snapshot.StartedAt;
    }

    private async Task<StartAttempt> BeginStartLockedAsync(Guid id, bool recovery, CancellationToken cancellationToken)
    {
        var readinessCursor = await console.LatestSequenceAsync(id, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        ServerLifecycle.RequireStartable(server, _processes.ContainsKey(id));
        var (executable, javaMajor, instance) = await ValidateLaunchAsync(db, server, cancellationToken);
        await _memoryAdmission.WaitAsync(cancellationToken);
        Process process;
        ManagedProcess managedProcess;
        CgroupWorkload? workload = null;
        try
        {
            EnsurePortAvailable(server.Port);
            workload = cgroups.Create(id, server.Kind == ServerKind.Calcite ? server.MemoryMb : null);
            var start = cgroups.Wrap(BuildStartInfo(server, executable, instance), workload);
            ServerLifecycle.BeginStart(server, recovery);
            await db.SaveChangesAsync(cancellationToken);
            await PublishStateAsync(server, cancellationToken);
            try { process = Process.Start(start) ?? throw new InvalidOperationException("Process.Start returned null."); }
            catch (Exception exception)
            {
                cgroups.Remove(workload);
                ServerLifecycle.StartFailed(server); await db.SaveChangesAsync(cancellationToken);
                throw new PanelException(500, "OPERATION_FAILED", "The server process could not start.", exception.Message);
            }
            managedProcess = new ManagedProcess(process, DateTimeOffset.UtcNow, workload, cgroups.Read(workload)?.OomKillCount ?? 0);
            if (!_processes.TryAdd(id, managedProcess))
            {
                process.Kill(true); process.Dispose(); cgroups.Remove(workload); throw PanelProblems.Conflict("SERVER_BUSY", "A managed process already exists.");
            }
            _ = PumpAsync(id, process.StandardOutput, "stdout", CancellationToken.None);
            _ = PumpAsync(id, process.StandardError, "stderr", CancellationToken.None);
            _ = MonitorAsync(id, managedProcess);
            server.State = ServerState.Starting; server.ProcessId = process.Id; server.StartedAt = managedProcess.StartedAt;
            server.RestartRequired = false; server.UpdatedAt = DateTimeOffset.UtcNow;
            try { await db.SaveChangesAsync(cancellationToken); }
            catch
            {
                managedProcess.RequestStop();
                try { process.Kill(true); } catch { }
                throw;
            }
        }
        catch
        {
            if (!_processes.ContainsKey(id)) cgroups.Remove(workload);
            throw;
        }
        finally { _memoryAdmission.Release(); }
        var startMessage = server.Kind == ServerKind.Calcite
            ? $"Started Calcite process {process.Id}." : $"Started Java process {process.Id} using Java {javaMajor}.";
        try { await console.AppendAsync(id, "system", startMessage, cancellationToken); }
        catch (Exception exception) { logger.LogWarning(exception, "Could not persist start message for {ServerId}", id); }
        await PublishStateAsync(server, cancellationToken);
        return new StartAttempt(readinessCursor, managedProcess);
    }

    private async Task CompleteStartAsync(Guid id, StartAttempt attempt, CancellationToken cancellationToken)
    {
        if (!_processes.TryGetValue(id, out var managed) || !ReferenceEquals(managed, attempt.Managed))
            throw new PanelException(500, "OPERATION_FAILED", "The server process exited during startup.");
        var readyTask = console.WaitForAsync(id, attempt.ReadinessCursor,
            line => line.Text.Contains("Done (", StringComparison.OrdinalIgnoreCase) || line.Text.Contains("For help, type", StringComparison.OrdinalIgnoreCase),
            TimeSpan.FromSeconds(options.Value.StartupTimeoutSeconds), cancellationToken);
        var first = await Task.WhenAny(readyTask, managed.Exit.Task);
        if (first == managed.Exit.Task) throw new PanelException(500, "OPERATION_FAILED", "The server process exited before Minecraft became ready.");
        var ready = await readyTask;
        cancellationToken.ThrowIfCancellationRequested();
        if (!ready)
        {
            await StopAsync(id, CancellationToken.None);
            throw new PanelException(504, "STARTUP_TIMEOUT", "Minecraft did not confirm startup before its deadline. Inspect the console before retrying.");
        }
        using var readyLock = await keyedLock.AcquireAsync(id, cancellationToken);
        await using var readyDb = await stateFactory.CreateDbContextAsync(cancellationToken);
        var current = await readyDb.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        if (!_processes.TryGetValue(id, out var currentManaged) || !ReferenceEquals(currentManaged, attempt.Managed) || current.State != ServerState.Starting)
            throw new PanelException(409, "OPERATION_FAILED", "The server stopped while Minecraft was starting.");
        current.State = ServerState.Running; current.UpdatedAt = DateTimeOffset.UtcNow;
        await readyDb.SaveChangesAsync(cancellationToken);
        await PublishStateAsync(current, cancellationToken);
    }

    public async Task StopAsync(Guid id, CancellationToken cancellationToken)
    {
        if (persistentRuntime.Enabled) { await StopPersistentAsync(id, cancellationToken); return; }
        ManagedProcess managed;
        using (await keyedLock.AcquireAsync(id, cancellationToken))
        {
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
            if (!_processes.TryGetValue(id, out managed!))
            {
                if (server.State == ServerState.Stopped) return;
                if (server.State == ServerState.Crashed)
                {
                    server.State = ServerState.Stopped; server.CrashAttempts = 0; server.StartedAt = null;
                    await db.SaveChangesAsync(cancellationToken);
                    await console.AppendAsync(id, "system", "Pending crash recovery was cancelled.", cancellationToken);
                    return;
                }
                throw PanelProblems.Conflict("SERVER_NOT_RUNNING", "The server is not running.");
            }
            managed.RequestStop(); server.State = ServerState.Stopping; server.UpdatedAt = DateTimeOffset.UtcNow;
            await db.SaveChangesAsync(cancellationToken);
            await WriteCommandInternalAsync(managed, "stop", cancellationToken);
            await console.AppendAsync(id, "system", "Graceful stop requested.", cancellationToken);
            await PublishStateAsync(server, cancellationToken);
        }
        var completed = await Task.WhenAny(managed.Exit.Task, Task.Delay(TimeSpan.FromSeconds(options.Value.GracefulStopSeconds), cancellationToken));
        if (completed != managed.Exit.Task)
        {
            await console.AppendAsync(id, "system", "Graceful stop timed out; killing the process tree.", CancellationToken.None);
            try { managed.Process.Kill(true); } catch (Exception exception) { logger.LogWarning(exception, "Could not kill server {ServerId}", id); }
        }
        await managed.Exit.Task.WaitAsync(cancellationToken);
    }

    public async Task RestartAsync(Guid id, CancellationToken cancellationToken)
    {
        if (persistentRuntime.Enabled)
        {
            if (persistentRuntime.IsRunning(id)) await StopPersistentAsync(id, cancellationToken);
            await StartPersistentAsync(id, false, cancellationToken);
            return;
        }
        if (_processes.ContainsKey(id)) await StopAsync(id, cancellationToken);
        await StartAsync(id, false, cancellationToken);
    }

    public async Task KillAsync(Guid id, CancellationToken cancellationToken)
    {
        if (persistentRuntime.Enabled) { await KillPersistentAsync(id, cancellationToken); return; }
        ManagedProcess managed;
        using (await keyedLock.AcquireAsync(id, cancellationToken))
        {
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            _ = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
            if (!_processes.TryGetValue(id, out managed!)) throw PanelProblems.Conflict("SERVER_NOT_RUNNING", "The server is not running.");
            managed.RequestStop();
            try { managed.Process.Kill(true); }
            catch (Exception exception) { throw new PanelException(500, "OPERATION_FAILED", "The process tree could not be killed.", exception.Message); }
        }
        await console.AppendAsync(id, "system", "Emergency process-tree kill requested.", cancellationToken);
        await managed.Exit.Task.WaitAsync(cancellationToken);
    }

    public async Task CommandAsync(Guid id, string command, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(command) || command.Length > 4096 || command.Any(x => x is '\r' or '\n' or '\0'))
            throw PanelProblems.Validation("Commands must be one non-empty line of at most 4096 characters.");
        if (command.Trim().Equals("stop", StringComparison.OrdinalIgnoreCase)) { await StopAsync(id, cancellationToken); return; }
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            var kind = await db.Servers.Where(x => x.Id == id).Select(x => (ServerKind?)x.Kind).SingleOrDefaultAsync(cancellationToken);
            if (kind == ServerKind.Gate)
                throw new PanelException(409, "GATE_COMMAND_UNSUPPORTED", "Gate does not accept Minecraft console commands.");
            // Velocity's shutdown, end and stop (optionally slash-prefixed, with a reason) all exit the
            // proxy. Route them through the supervised stop so the exit is not treated as a crash.
            if (kind == ServerKind.Velocity && IsVelocityShutdown(command)) { await StopAsync(id, cancellationToken); return; }
        }
        if (persistentRuntime.Enabled)
        {
            if (!persistentRuntime.IsRunning(id)) throw PanelProblems.Conflict("SERVER_NOT_RUNNING", "The server is not running.");
            await persistentRuntime.CommandAsync(id, command, cancellationToken);
            return;
        }
        if (!_processes.TryGetValue(id, out var managed)) throw PanelProblems.Conflict("SERVER_NOT_RUNNING", "The server is not running.");
        await WriteCommandInternalAsync(managed, command, cancellationToken);
    }

    public ServerRuntimeMetrics GetMetrics(Guid id)
    {
        if (persistentRuntime.Enabled)
        {
            var snapshot = persistentRuntime.Get(id);
            return snapshot is null ? new(0, 0, 0, 0, 0, 0, 0, 0, false, 0, Available: false) : new(snapshot.CpuPercent, snapshot.MemoryUsedMb, snapshot.MemoryPeakMb, snapshot.SwapUsedMb,
                snapshot.AnonymousMemoryMb, snapshot.FileMemoryMb, snapshot.KernelMemoryMb, snapshot.SocketMemoryMb, snapshot.MemoryEnforced, snapshot.UptimeSeconds,
                snapshot.MetricsAvailable && PersistentRuntimeClient.IsActive(snapshot.State) &&
                DateTimeOffset.UtcNow - snapshot.UpdatedAt < TimeSpan.FromSeconds(15), snapshot.UpdatedAt, snapshot.ProcessMemoryLimitMb);
        }
        if (!_processes.TryGetValue(id, out var managed)) return new(0, 0, 0, 0, 0, 0, 0, 0, false, 0, Available: false);
        try
        {
            if (managed.Process.HasExited) return new(0, 0, 0, 0, 0, 0, 0, 0, managed.Cgroup?.MemoryEnforced == true, 0, Available: false);
        }
        catch { }
        return managed.Metrics.Sample(managed.Process, managed.Cgroup, cgroups).Metrics;
    }

    public bool IsRunning(Guid id) => persistentRuntime.Enabled ? persistentRuntime.IsRunning(id) : _processes.ContainsKey(id);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (persistentRuntime.Enabled) { await ExecutePersistentAsync(stoppingToken); return; }
        try
        {
            await Task.Delay(TimeSpan.FromSeconds(2), stoppingToken);
            await using var db = await stateFactory.CreateDbContextAsync(stoppingToken);
            var ids = await db.Servers.Where(x => x.StartOnBoot && x.State == ServerState.Stopped).Select(x => x.Id).ToListAsync(stoppingToken);
            foreach (var id in ids)
            {
                try { await StartAsync(id, false, stoppingToken); }
                catch (Exception exception) { logger.LogError(exception, "Start-on-boot failed for {ServerId}", id); }
            }
            await Task.Delay(Timeout.InfiniteTimeSpan, stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
        var stops = _processes.Keys.Select(id => StopForShutdownAsync(id)).ToArray();
        await Task.WhenAll(stops);
    }

    private async Task StopForShutdownAsync(Guid id)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(options.Value.GracefulStopSeconds + 5));
        try { await StopAsync(id, timeout.Token); }
        catch (Exception exception) { logger.LogWarning(exception, "Shutdown stop failed for {ServerId}", id); }
    }

    private async Task MonitorAsync(Guid id, ManagedProcess managed)
    {
        try { await managed.Process.WaitForExitAsync(); }
        catch (Exception exception) { logger.LogDebug(exception, "WaitForExit failed for {ServerId}", id); }
        var exitCode = managed.Process.HasExited ? managed.Process.ExitCode : -1;
        var finalMemory = cgroups.Read(managed.Cgroup);
        var memoryLimitExceeded = finalMemory is not null && finalMemory.OomKillCount > managed.InitialOomKillCount;
        _processes.TryRemove(new KeyValuePair<Guid, ManagedProcess>(id, managed));
        var requested = managed.StopRequested;
        managed.Process.Dispose();
        cgroups.Remove(managed.Cgroup);
        int attempt = 0;
        TimeSpan? recoveryDelay = null;
        try
        {
            using var serverLock = await keyedLock.AcquireAsync(id);
            await using var db = await stateFactory.CreateDbContextAsync();
            var server = await db.Servers.FindAsync(id);
            if (server is null) return;
            server.ProcessId = null; server.UpdatedAt = DateTimeOffset.UtcNow;
            if (requested)
            {
                server.State = ServerState.Stopped; server.CrashAttempts = 0; server.StartedAt = null;
            }
            else
            {
                if (DateTimeOffset.UtcNow - managed.StartedAt >= TimeSpan.FromMinutes(5)) server.CrashAttempts = 0;
                server.State = ServerState.Crashed; server.CrashAttempts++; attempt = server.CrashAttempts;
                if (server.CrashRecovery) recoveryDelay = CrashRecovery.Delay(attempt, TimeSpan.FromSeconds(5));
            }
            await db.SaveChangesAsync();
            await db.Players.Where(x => x.ServerId == id && x.Online).ExecuteUpdateAsync(x => x.SetProperty(p => p.Online, false));
            var exitMessage = requested
                ? $"Server stopped (exit {exitCode})."
                : memoryLimitExceeded
                    ? $"Server was stopped by the kernel OOM killer (exit {exitCode})."
                    : $"Server exited unexpectedly with code {exitCode}.";
            try { await console.AppendAsync(id, "system", exitMessage); }
            catch (Exception exception) { logger.LogWarning(exception, "Could not persist exit message for {ServerId}", id); }
            await PublishStateAsync(server, CancellationToken.None);
        }
        catch (Exception exception) { logger.LogError(exception, "Could not persist exit state for {ServerId}", id); }
        finally { managed.Exit.TrySetResult(exitCode); }
        if (recoveryDelay is { } delay)
        {
            try { await console.AppendAsync(id, "system", $"Crash recovery attempt {attempt}/3 in {delay.TotalSeconds} seconds."); }
            catch (Exception exception) { logger.LogWarning(exception, "Could not persist recovery message for {ServerId}", id); }
            try
            {
                await Task.Delay(delay, lifetime.ApplicationStopping);
                await TryStartRecoveryAsync(id, attempt, lifetime.ApplicationStopping);
            }
            catch (OperationCanceledException) when (lifetime.ApplicationStopping.IsCancellationRequested) { }
            catch (Exception exception) { logger.LogError(exception, "Crash recovery failed for {ServerId}", id); }
        }
    }

    private async Task TryStartRecoveryAsync(Guid id, int expectedAttempt, CancellationToken cancellationToken)
    {
        StartAttempt attempt;
        using (await keyedLock.AcquireAsync(id, cancellationToken))
        {
            await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
            {
                var current = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, cancellationToken);
                if (current is null || current.State != ServerState.Crashed || !current.CrashRecovery || current.CrashAttempts != expectedAttempt)
                    return;
            }
            attempt = await BeginStartLockedAsync(id, true, cancellationToken);
        }
        await CompleteStartAsync(id, attempt, cancellationToken);
    }

    private async Task PumpAsync(Guid id, StreamReader reader, string stream, CancellationToken cancellationToken)
    {
        try
        {
            while (await reader.ReadLineAsync(cancellationToken) is { } line)
            {
                try { await console.AppendAsync(id, stream, line, cancellationToken); }
                catch (Exception exception) when (exception is not OperationCanceledException)
                { logger.LogError(exception, "Console persistence failed for {ServerId}; continuing to drain {Stream}", id, stream); }
            }
        }
        catch (Exception exception) when (exception is IOException or ObjectDisposedException or OperationCanceledException)
        { logger.LogDebug(exception, "Console stream ended for {ServerId}", id); }
    }

    internal static bool IsVelocityShutdown(string command)
    {
        var name = command.Trim().TrimStart('/').Split(' ', 2, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
        return name.Equals("shutdown", StringComparison.OrdinalIgnoreCase) || name.Equals("end", StringComparison.OrdinalIgnoreCase) ||
               name.Equals("stop", StringComparison.OrdinalIgnoreCase);
    }

    // The Aikar preset tunes a Minecraft server's world workload. Velocity is a proxy, so a
    // flag stored before proxies hid the option is ignored rather than applied at launch.
    internal static bool UsesAikarFlags(ServerEntity server) => server.UseAikarFlags && server.Kind is not (ServerKind.Velocity or ServerKind.Calcite);

    internal static ProcessStartInfo BuildStartInfo(ServerEntity server, string executable, string instance)
    {
        var start = new ProcessStartInfo
        {
            FileName = executable, WorkingDirectory = instance, UseShellExecute = false,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true
        };
        ClearJavaInjection(start);
        if (server.Kind == ServerKind.Calcite)
        {
            foreach (var argument in CalciteDistribution.Arguments(server.Port)) start.ArgumentList.Add(argument);
            return start;
        }
        start.ArgumentList.Add($"-Xms{server.MemoryMb}M");
        start.ArgumentList.Add($"-Xmx{server.MemoryMb}M");
        if (UsesAikarFlags(server))
            foreach (var argument in AikarFlags) start.ArgumentList.Add(argument);
        foreach (var argument in JvmArgumentParser.Parse(server.JvmArguments)) start.ArgumentList.Add(argument);
        if (server.LaunchMode == LaunchMode.ArgumentFile) start.ArgumentList.Add("@" + server.LaunchTarget.Replace(Path.DirectorySeparatorChar, '/'));
        else { start.ArgumentList.Add("-jar"); start.ArgumentList.Add(server.LaunchTarget); }
        if (server.Kind == ServerKind.Velocity)
        {
            // Velocity's official --port option overrides the bind port in velocity.toml, so the
            // panel's conflict-checked port stays authoritative. Velocity has no nogui flag.
            start.ArgumentList.Add("--port");
            start.ArgumentList.Add(server.Port.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }
        else start.ArgumentList.Add("nogui");
        return start;
    }

    internal static void ClearJavaInjection(ProcessStartInfo start)
    {
        start.Environment.Remove("JAVA_TOOL_OPTIONS"); start.Environment.Remove("_JAVA_OPTIONS"); start.Environment.Remove("JDK_JAVA_OPTIONS");
        foreach (var key in start.Environment.Keys.Where(x => x.StartsWith("MCPANEL_", StringComparison.OrdinalIgnoreCase) || x.StartsWith("ASPNETCORE_", StringComparison.OrdinalIgnoreCase)).ToArray())
            start.Environment.Remove(key);
    }

    internal static string ResolveLaunchTarget(string instance, string relative)
    {
        if (string.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative))
            throw new PanelException(409, "OPERATION_FAILED", "The server launch target is invalid.");
        var root = Path.GetFullPath(instance);
        var target = Path.GetFullPath(Path.Combine(root, relative));
        if (!target.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal))
            throw new PanelException(409, "OPERATION_FAILED", "The server launch target is outside the instance.");
        return target;
    }

    internal static async Task WriteProcessInputAsync(Process process, SemaphoreSlim inputLock, string command, CancellationToken cancellationToken)
    {
        await inputLock.WaitAsync(cancellationToken);
        try { await process.StandardInput.WriteLineAsync(command.AsMemory(), cancellationToken); await process.StandardInput.FlushAsync(cancellationToken); }
        finally { inputLock.Release(); }
    }

    private static async Task WriteCommandInternalAsync(ManagedProcess managed, string command, CancellationToken cancellationToken)
    {
        try { await WriteProcessInputAsync(managed.Process, managed.InputLock, command, cancellationToken); }
        catch (Exception exception) when (exception is IOException or InvalidOperationException) { throw PanelProblems.Conflict("SERVER_NOT_RUNNING", "The server console is no longer available.", exception.Message); }
    }

    internal static void EnsurePortAvailable(int port)
    {
        try { var listener = new TcpListener(IPAddress.Any, port); listener.Start(); listener.Stop(); }
        catch (SocketException) { throw PanelProblems.Conflict("PORT_IN_USE", $"Port {port} is already in use. Choose a different game port in Server properties, then try again."); }
    }

    private async Task PublishStateAsync(ServerEntity server, CancellationToken cancellationToken)
    {
        try { await audience.PublishAsync(group => hub.Clients.Group(group).SendAsync("ServerStateChanged", new { serverId = server.Id, state = server.State.ToString() }, cancellationToken), cancellationToken); }
        catch (Exception exception) when (exception is not OperationCanceledException) { logger.LogDebug(exception, "Could not broadcast state for {ServerId}", server.Id); }
    }

    private sealed record StartAttempt(long ReadinessCursor, ManagedProcess Managed);

    private sealed class ManagedProcess(Process process, DateTimeOffset startedAt, CgroupWorkload? cgroup, long initialOomKillCount)
    {
        private int _stopRequested;
        public Process Process { get; } = process;
        public DateTimeOffset StartedAt { get; } = startedAt;
        public CgroupWorkload? Cgroup { get; } = cgroup;
        public long InitialOomKillCount { get; } = initialOomKillCount;
        public TaskCompletionSource<int> Exit { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public SemaphoreSlim InputLock { get; } = new(1, 1);
        public ProcessMetricSampler Metrics { get; } = new(startedAt, process.TotalProcessorTime);
        public bool StopRequested => Volatile.Read(ref _stopRequested) != 0;
        public void RequestStop() => Interlocked.Exchange(ref _stopRequested, 1);
    }
}

internal sealed class ProcessMetricSampler(DateTimeOffset startedAt, TimeSpan initialCpuTime)
{
    private readonly object _lock = new();
    private readonly DateTimeOffset _startedAt = startedAt;
    private DateTimeOffset _lastAt = startedAt;
    private TimeSpan _lastCpu = initialCpuTime;
    private double _lastCpuPercent;

    public (DateTimeOffset Now, ServerRuntimeMetrics Metrics) Sample(Process process, CgroupWorkload? cgroup, CgroupMemoryService cgroups)
    {
        try
        {
            lock (_lock)
            {
                process.Refresh();
                var now = DateTimeOffset.UtcNow;
                var cpu = process.TotalProcessorTime;
                var elapsedMs = (now - _lastAt).TotalMilliseconds;
                var cpuPercent = elapsedMs <= 0 ? _lastCpuPercent : Math.Clamp((cpu - _lastCpu).TotalMilliseconds / elapsedMs / Environment.ProcessorCount * 100, 0, 100);
                _lastAt = now; _lastCpu = cpu; _lastCpuPercent = cpuPercent;
                var memory = cgroups.Read(cgroup);
                return (now, new(cpuPercent,
                    (memory?.WorkingSetBytes ?? process.WorkingSet64) / 1024d / 1024d,
                    (memory?.PeakBytes ?? process.PeakWorkingSet64) / 1024d / 1024d,
                    (memory?.SwapBytes ?? 0) / 1024d / 1024d,
                    (memory?.AnonymousBytes ?? 0) / 1024d / 1024d,
                    (memory?.FileBytes ?? 0) / 1024d / 1024d,
                    (memory?.KernelBytes ?? 0) / 1024d / 1024d,
                    (memory?.SocketBytes ?? 0) / 1024d / 1024d,
                    cgroup?.MemoryEnforced == true,
                    Math.Max(0, (long)(now - _startedAt).TotalSeconds), SampleTime: now, ProcessMemoryLimitMb: memory?.LimitMb));
            }
        }
        catch
        {
            var now = DateTimeOffset.UtcNow;
            return (now, new(0, 0, 0, 0, 0, 0, 0, 0, cgroup?.MemoryEnforced == true, Math.Max(0, (long)(now - _startedAt).TotalSeconds), Available: false, SampleTime: now));
        }
    }
}
