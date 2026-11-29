using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Infrastructure;
using Microsoft.Data.Sqlite;

namespace McPanel.Api.Services;

public enum RuntimeProcessState { Starting, Running, Stopping, Stopped, Crashed }
public enum RuntimeWorkloadKind { Minecraft, Gate }

public sealed record RuntimeLaunchRequest(
    Guid ServerId, string JavaExecutable, string WorkingDirectory, IReadOnlyList<string> Arguments,
    int MemoryLimitMb, int GracefulStopSeconds,
    RuntimeWorkloadKind WorkloadKind = RuntimeWorkloadKind.Minecraft,
    int? ApiPort = null,
    string? VelocitySecretFile = null,
    string? BungeeGuardSecretFile = null,
    bool CrashRecovery = false, int? GamePort = null);

public sealed record RuntimeServerSnapshot(
    Guid ServerId, RuntimeProcessState State, int? ProcessId, DateTimeOffset? StartedAt,
    DateTimeOffset UpdatedAt, int? ExitCode, bool MemoryLimitExceeded,
    double CpuPercent, double MemoryUsedMb, double MemoryPeakMb, double SwapUsedMb,
    double AnonymousMemoryMb, double FileMemoryMb, double KernelMemoryMb, double SocketMemoryMb,
    bool MemoryEnforced, long UptimeSeconds, long DroppedLogLines = 0, string? StorageError = null, int RecoveryAttempts = 0);
public sealed record RuntimeSubscription(long Revision, IReadOnlyList<RuntimeServerSnapshot> Servers);

internal sealed record RuntimeWireRequest(int Version, Guid RequestId, string Operation, JsonElement Payload);
internal sealed record RuntimeWireResponse(int Version, Guid RequestId, bool Success, string? Error, JsonElement Payload);

internal static class RuntimeWire
{
    public const int Version = 1;
    private const int MaximumFrame = 1024 * 1024;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static JsonElement Element<T>(T value) => JsonSerializer.SerializeToElement(value, Json);
    public static T? Value<T>(JsonElement value) => value.Deserialize<T>(Json);

    public static async Task WriteAsync<T>(Stream stream, T value, CancellationToken cancellationToken)
    {
        var payload = JsonSerializer.SerializeToUtf8Bytes(value, Json);
        if (payload.Length > MaximumFrame) throw new InvalidDataException("Runtime protocol frame is too large.");
        var header = new byte[4];
        BinaryPrimitives.WriteInt32BigEndian(header, payload.Length);
        await stream.WriteAsync(header, cancellationToken);
        await stream.WriteAsync(payload, cancellationToken);
        await stream.FlushAsync(cancellationToken);
    }

    public static async Task<T> ReadAsync<T>(Stream stream, CancellationToken cancellationToken)
    {
        var header = new byte[4];
        await ReadExactlyAsync(stream, header, cancellationToken);
        var length = BinaryPrimitives.ReadInt32BigEndian(header);
        if (length <= 0 || length > MaximumFrame) throw new InvalidDataException("Invalid runtime protocol frame length.");
        var payload = new byte[length];
        await ReadExactlyAsync(stream, payload, cancellationToken);
        return JsonSerializer.Deserialize<T>(payload, Json) ?? throw new InvalidDataException("Invalid runtime protocol payload.");
    }

    private static async Task ReadExactlyAsync(Stream stream, Memory<byte> buffer, CancellationToken cancellationToken)
    {
        var read = 0;
        while (read < buffer.Length)
        {
            var count = await stream.ReadAsync(buffer[read..], cancellationToken);
            if (count == 0) throw new EndOfStreamException("Runtime protocol connection closed.");
            read += count;
        }
    }
}

public sealed class PersistentRuntimeClient(PanelPaths paths, IHostEnvironment environment, ILogger<PersistentRuntimeClient> logger)
{
    private readonly ConcurrentDictionary<Guid, RuntimeServerSnapshot> _snapshots = new();
    private long _revision;
    public bool Enabled { get; } = environment.IsProduction() && OperatingSystem.IsLinux();

    public bool IsRunning(Guid id) => Enabled && _snapshots.TryGetValue(id, out var snapshot) && IsActive(snapshot.State);
    public RuntimeServerSnapshot? Get(Guid id) => _snapshots.GetValueOrDefault(id);
    public Task<RuntimeCapabilities?> CapabilitiesAsync(CancellationToken token) => SendAsync<RuntimeCapabilities>("capabilities", null, token);
    public async Task<RuntimeSaveLease> AcquireSaveLeaseAsync(Guid id, CancellationToken token) =>
        await SendAsync<RuntimeSaveLease>("saveLeaseAcquire", id, token) ?? throw RuntimeUnavailable("Missing save lease.");
    public async Task<RuntimeSaveLease> RenewSaveLeaseAsync(RuntimeSaveLease lease, CancellationToken token) =>
        await SendAsync<RuntimeSaveLease>("saveLeaseRenew", lease, token) ?? throw RuntimeUnavailable("Missing save lease.");
    public Task ReleaseSaveLeaseAsync(RuntimeSaveLease lease, CancellationToken token) => SendAsync<object>("saveLeaseRelease", lease, token);
    public Task SetRecoveryPolicyAsync(Guid id, bool enabled, CancellationToken token) => SendAsync<object>("recoveryPolicy", new RuntimeRecoveryPolicy(id, enabled), token);

    public async Task<IReadOnlyList<RuntimeServerSnapshot>> RefreshAsync(CancellationToken cancellationToken)
    {
        if (!Enabled) return [];
        var snapshots = await SendAsync<IReadOnlyList<RuntimeServerSnapshot>>("snapshot", null, cancellationToken) ?? [];
        _snapshots.Clear();
        foreach (var snapshot in snapshots) _snapshots[snapshot.ServerId] = snapshot;
        return snapshots;
    }

    public async Task<IReadOnlyList<RuntimeServerSnapshot>> SubscribeAsync(CancellationToken cancellationToken)
    {
        var subscription = await SendAsync<RuntimeSubscription>("subscribe", _revision, cancellationToken)
            ?? throw RuntimeUnavailable("The runtime returned no subscription result.");
        _revision = subscription.Revision;
        _snapshots.Clear();
        foreach (var snapshot in subscription.Servers) _snapshots[snapshot.ServerId] = snapshot;
        return subscription.Servers;
    }

    public async Task<RuntimeServerSnapshot> StartAsync(RuntimeLaunchRequest launch, CancellationToken cancellationToken)
    {
        var snapshot = await SendAsync<RuntimeServerSnapshot>("start", launch, cancellationToken)
            ?? throw RuntimeUnavailable("The runtime returned no start result.");
        _snapshots[launch.ServerId] = snapshot;
        return snapshot;
    }

    public async Task<RuntimeServerSnapshot> StopAsync(Guid id, CancellationToken cancellationToken)
    {
        var snapshot = await SendAsync<RuntimeServerSnapshot>("stop", id, cancellationToken)
            ?? throw RuntimeUnavailable("The runtime returned no stop result.");
        _snapshots[id] = snapshot;
        return snapshot;
    }

    public async Task<RuntimeServerSnapshot> RestartAsync(RuntimeLaunchRequest launch, CancellationToken cancellationToken)
    {
        var snapshot = await SendAsync<RuntimeServerSnapshot>("restart", launch, cancellationToken)
            ?? throw RuntimeUnavailable("The runtime returned no restart result.");
        _snapshots[launch.ServerId] = snapshot;
        return snapshot;
    }

    public async Task<RuntimeServerSnapshot> KillAsync(Guid id, CancellationToken cancellationToken)
    {
        var snapshot = await SendAsync<RuntimeServerSnapshot>("kill", id, cancellationToken)
            ?? throw RuntimeUnavailable("The runtime returned no kill result.");
        _snapshots[id] = snapshot;
        return snapshot;
    }

    public Task CommandAsync(Guid id, string command, CancellationToken cancellationToken) =>
        SendAsync<object>("command", new RuntimeCommand(id, command), cancellationToken);

    private async Task<T?> SendAsync<T>(string operation, object? payload, CancellationToken cancellationToken)
    {
        if (!Enabled) throw new InvalidOperationException("The persistent runtime is disabled in this environment.");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(operation is "start" or "restart" ? 650 : operation is "stop" ? 620 : operation is "saveLeaseAcquire" ? 40 : 15));
        try
        {
            return await PersistentRuntimeProtocol.SendAsync<T>(paths.RuntimeSocket, operation, payload, deadline.Token);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        { throw RuntimeUnavailable("The runtime request timed out. Refresh process state before retrying."); }
        catch (PanelException) { throw; }
        catch (Exception exception) when (exception is SocketException or IOException or InvalidDataException)
        {
            logger.LogWarning(exception, "Persistent runtime request {Operation} failed", operation);
            throw RuntimeUnavailable(exception.Message);
        }
    }

    private static PanelException RuntimeUnavailable(string detail) =>
        new(503, "RUNTIME_UNAVAILABLE", "The Minecraft runtime service is unavailable.", detail);
    public static bool IsActive(RuntimeProcessState state) => state is RuntimeProcessState.Starting or RuntimeProcessState.Running or RuntimeProcessState.Stopping;
    private sealed record RuntimeCommand(Guid ServerId, string Command);
}

internal static class PersistentRuntimeProtocol
{
    public static async Task<T?> SendAsync<T>(string socketPath, string operation, object? payload, CancellationToken cancellationToken)
    {
        using var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        await socket.ConnectAsync(new UnixDomainSocketEndPoint(socketPath), cancellationToken);
        await using var stream = new NetworkStream(socket, ownsSocket: false);
        var requestId = Guid.NewGuid();
        await RuntimeWire.WriteAsync(stream,
            new RuntimeWireRequest(RuntimeWire.Version, requestId, operation, RuntimeWire.Element(payload)), cancellationToken);
        var response = await RuntimeWire.ReadAsync<RuntimeWireResponse>(stream, cancellationToken);
        if (response.Version != RuntimeWire.Version || response.RequestId != requestId)
            throw new InvalidDataException("The runtime returned a mismatched protocol response.");
        if (!response.Success)
            throw new PanelException(409, "RUNTIME_OPERATION_FAILED", response.Error ?? "The runtime operation failed.");
        return response.Payload.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined
            ? default
            : RuntimeWire.Value<T>(response.Payload);
    }
}

public static class PersistentRuntimeUpgradeCommand
{
    public const string Argument = "--mcpanel-runtime-upgrade-when-idle";
    public static bool IsInvocation(string[] arguments) => arguments.Length == 1 && arguments[0] == Argument;

    public static async Task<int> RunAsync()
    {
        var paths = new PanelPaths(new PanelOptions());
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            var restarting = await PersistentRuntimeProtocol.SendAsync<bool>(
                paths.RuntimeSocket, "upgradeWhenIdle", null, timeout.Token);
            Console.Out.WriteLine(restarting ? "restarting" : "busy");
            return 0;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"Could not request a runtime upgrade: {exception.Message}");
            return 1;
        }
    }
}

public static class PersistentRuntimeHost
{
    public const string Argument = "--mcpanel-runtime-host";
    public static bool IsInvocation(string[] arguments) => arguments.Length == 1 && arguments[0] == Argument;

    public static async Task<int> RunAsync(string[] arguments)
    {
        var builder = Host.CreateApplicationBuilder(new HostApplicationBuilderSettings { Args = arguments, ContentRootPath = AppContext.BaseDirectory });
        var panelOptions = new PanelOptions();
        builder.Configuration.GetSection("Panel").Bind(panelOptions);
        builder.Services.AddSingleton(Microsoft.Extensions.Options.Options.Create(panelOptions));
        var paths = new PanelPaths(panelOptions); paths.EnsureCreated();
        builder.Services.AddSingleton(paths);
        builder.Services.AddSingleton<CgroupMemoryService>();
        builder.Services.AddSingleton<RuntimeEngine>();
        builder.Services.AddHostedService<RuntimeSocketService>();
        await builder.Build().RunAsync();
        return 0;
    }
}

internal sealed class RuntimeSocketService(
    PanelPaths paths, RuntimeEngine engine, IHostApplicationLifetime lifetime,
    ILogger<RuntimeSocketService> logger) : BackgroundService
{
    private Socket? _listener;
    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private byte[]? _startupExecutableHash;
    private enum UpgradePhase { Serving, WaitingForIdle, Draining }
    private int _upgradePhase;
    private UpgradePhase Phase => (UpgradePhase)Volatile.Read(ref _upgradePhase);
    internal TimeSpan UpgradePollInterval { get; set; } = TimeSpan.FromSeconds(30);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await engine.InitializeAsync(stoppingToken);
        _startupExecutableHash = ExecutableHash();
        _ = WatchForIdleUpgradeAsync(stoppingToken);
        if (File.Exists(paths.RuntimeSocket)) File.Delete(paths.RuntimeSocket);
        _listener = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
        _listener.Bind(new UnixDomainSocketEndPoint(paths.RuntimeSocket));
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(paths.RuntimeSocket, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        _listener.Listen(32);
        logger.LogInformation("Persistent runtime listening on {Socket}", paths.RuntimeSocket);
        try
        {
            while (!stoppingToken.IsCancellationRequested)
            {
                var client = await _listener.AcceptAsync(stoppingToken);
                _ = HandleAsync(client, stoppingToken);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
        finally
        {
            _listener.Dispose();
            try { File.Delete(paths.RuntimeSocket); } catch { }
            await engine.DisposeAsync();
        }
    }

    private async Task WatchForIdleUpgradeAsync(CancellationToken cancellationToken)
    {
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                await Task.Delay(UpgradePollInterval, cancellationToken);
                var current = ExecutableHash();
                var binaryChanged = _startupExecutableHash is not null && current is not null &&
                    !CryptographicOperations.FixedTimeEquals(_startupExecutableHash, current);
                if (Phase == UpgradePhase.Serving && !binaryChanged) continue;
                if (!await TryBeginDrainWhenIdleAsync(cancellationToken)) continue;
                if (binaryChanged)
                    logger.LogInformation("Runtime binary changed and no servers are active; restarting onto the updated binary");
                else
                    logger.LogInformation("Runtime upgrade is pending and no servers are active; restarting now");
                lifetime.StopApplication();
                return;
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
    }

    private static byte[]? ExecutableHash()
    {
        try { return Environment.ProcessPath is { } path && File.Exists(path) ? SHA256.HashData(File.ReadAllBytes(path)) : null; }
        catch { return null; }
    }

    private async Task HandleAsync(Socket socket, CancellationToken cancellationToken)
    {
        using (socket)
        await using (var stream = new NetworkStream(socket, ownsSocket: false))
        {
            RuntimeWireRequest? request = null;
            try
            {
                request = await RuntimeWire.ReadAsync<RuntimeWireRequest>(stream, cancellationToken);
                if (request.Version != RuntimeWire.Version) throw new InvalidDataException($"Unsupported runtime protocol version {request.Version}.");
                var result = await DispatchAsync(request, cancellationToken);
                await RuntimeWire.WriteAsync(stream, new RuntimeWireResponse(RuntimeWire.Version, request.RequestId, true, null, result), cancellationToken);
                if (request.Operation == "upgradeWhenIdle" && RuntimeWire.Value<bool>(result))
                {
                    logger.LogInformation("Runtime is idle; restarting onto the updated binary");
                    lifetime.StopApplication();
                }
            }
            catch (Exception exception)
            {
                logger.LogDebug(exception, "Runtime protocol request failed");
                try
                {
                    await RuntimeWire.WriteAsync(stream, new RuntimeWireResponse(RuntimeWire.Version, request?.RequestId ?? Guid.Empty, false, exception.Message, RuntimeWire.Element<object?>(null)), CancellationToken.None);
                }
                catch { }
            }
        }
    }

    private async Task<JsonElement> DispatchAsync(RuntimeWireRequest request, CancellationToken cancellationToken) => request.Operation switch
    {
        "snapshot" => RuntimeWire.Element(engine.Snapshot()),
        "capabilities" => RuntimeWire.Element(engine.Capabilities()),
        "saveLeaseAcquire" => RuntimeWire.Element(await engine.AcquireSaveLeaseAsync(RuntimeWire.Value<Guid>(request.Payload), cancellationToken)),
        "saveLeaseRenew" => RuntimeWire.Element(await engine.RenewSaveLeaseAsync(RuntimeWire.Value<RuntimeSaveLease>(request.Payload)!, cancellationToken)),
        "saveLeaseRelease" => await ReleaseSaveLeaseAsync(request.Payload, cancellationToken),
        "recoveryPolicy" => SetRecoveryPolicy(request.Payload),
        "subscribe" => RuntimeWire.Element(await engine.SubscribeAsync(RuntimeWire.Value<long>(request.Payload), cancellationToken)),
        "start" => await StartAsync(request.Payload, false, cancellationToken),
        "restart" => await StartAsync(request.Payload, true, cancellationToken),
        "stop" => RuntimeWire.Element(await engine.StopAsync(RuntimeWire.Value<Guid>(request.Payload), false, cancellationToken)),
        "kill" => RuntimeWire.Element(await engine.StopAsync(RuntimeWire.Value<Guid>(request.Payload), true, cancellationToken)),
        "command" => await CommandAsync(request.Payload, cancellationToken),
        "upgradeWhenIdle" => RuntimeWire.Element(await UpgradeWhenIdleAsync(cancellationToken)),
        _ => throw new InvalidDataException("Unknown runtime operation.")
    };

    private async Task<JsonElement> ReleaseSaveLeaseAsync(JsonElement payload, CancellationToken token)
    {
        await engine.ReleaseSaveLeaseAsync(RuntimeWire.Value<RuntimeSaveLease>(payload) ?? throw new InvalidDataException("Missing lease."), token);
        return RuntimeWire.Element<object?>(null);
    }
    private JsonElement SetRecoveryPolicy(JsonElement payload)
    {
        engine.SetRecoveryPolicy(RuntimeWire.Value<RuntimeRecoveryPolicy>(payload) ?? throw new InvalidDataException("Missing recovery policy."));
        return RuntimeWire.Element<object?>(null);
    }

    private async Task<JsonElement> StartAsync(JsonElement payload, bool restart, CancellationToken cancellationToken)
    {
        var launch = RuntimeWire.Value<RuntimeLaunchRequest>(payload)
            ?? throw new InvalidDataException("Missing launch request.");
        await _lifecycleGate.WaitAsync(cancellationToken);
        try
        {
            if (Phase == UpgradePhase.Draining)
                throw new InvalidOperationException("The runtime is restarting and cannot start new workloads.");
            return RuntimeWire.Element(restart
                ? await engine.RestartAsync(launch, cancellationToken)
                : await engine.StartAsync(launch, cancellationToken));
        }
        finally { _lifecycleGate.Release(); }
    }

    private async Task<JsonElement> CommandAsync(JsonElement payload, CancellationToken cancellationToken)
    {
        var command = RuntimeWire.Value<RuntimeCommand>(payload) ?? throw new InvalidDataException("Missing command request.");
        await engine.CommandAsync(command.ServerId, command.Command, cancellationToken);
        return RuntimeWire.Element<object?>(null);
    }

    private async Task<bool> UpgradeWhenIdleAsync(CancellationToken cancellationToken)
    {
        Interlocked.CompareExchange(ref _upgradePhase, (int)UpgradePhase.WaitingForIdle, (int)UpgradePhase.Serving);
        return await TryBeginDrainWhenIdleAsync(cancellationToken);
    }

    private async Task<bool> TryBeginDrainWhenIdleAsync(CancellationToken cancellationToken)
    {
        await _lifecycleGate.WaitAsync(cancellationToken);
        try
        {
            if (Phase == UpgradePhase.Draining) return true;
            if (engine.Snapshot().Any(x => PersistentRuntimeClient.IsActive(x.State))) return false;
            Volatile.Write(ref _upgradePhase, (int)UpgradePhase.Draining);
            return true;
        }
        finally { _lifecycleGate.Release(); }
    }

    private sealed record RuntimeCommand(Guid ServerId, string Command);
}

internal sealed partial class RuntimeEngine(
    PanelPaths paths, CgroupMemoryService cgroups, ILogger<RuntimeEngine> logger,
    Microsoft.Extensions.Options.IOptions<PanelOptions>? configuredOptions = null) : IAsyncDisposable
{
    private readonly ConcurrentDictionary<Guid, SemaphoreSlim> _gateLogLocks = new();
    private readonly ConcurrentDictionary<Guid, RuntimeProcess> _active = new();
    private readonly ConcurrentDictionary<Guid, RuntimeServerSnapshot> _status = new();
    private long _revision;

    public async Task InitializeAsync(CancellationToken cancellationToken)
    {
        if (Interlocked.Exchange(ref _initialized, 1) != 0) return;
        Directory.CreateDirectory(paths.RuntimeState);
        await RuntimeConsoleWriter.EnsureCreatedAsync(paths.ConsoleDatabase, cancellationToken);
        foreach (var file in Directory.EnumerateFiles(paths.RuntimeState, "*.json"))
        {
            try
            {
                var snapshot = JsonSerializer.Deserialize<RuntimeServerSnapshot>(await File.ReadAllTextAsync(file, cancellationToken), new JsonSerializerOptions(JsonSerializerDefaults.Web));
                if (snapshot is null) continue;
                if (PersistentRuntimeClient.IsActive(snapshot.State))
                    snapshot = snapshot with { State = RuntimeProcessState.Crashed, ProcessId = null, UpdatedAt = DateTimeOffset.UtcNow, ExitCode = -1 };
                _status[snapshot.ServerId] = snapshot;
                await TryPersistAsync(snapshot, cancellationToken);
            }
            catch (Exception exception) { logger.LogWarning(exception, "Could not load runtime state {File}", file); }
        }
        _logWorker = Task.Run(() => WriteLogsAsync(_maintenanceStop.Token));
        _maintenanceWorker = Task.Run(() => MaintainAsync(_maintenanceStop.Token));
        _retentionWorker = Task.Run(() => RetainLogsAsync(_maintenanceStop.Token));
        Changed();
    }

    public IReadOnlyList<RuntimeServerSnapshot> Snapshot()
    {
        foreach (var (id, process) in _active)
        {
            var measured = Measure(process) with { ServerId = id };
            _status.AddOrUpdate(
                id,
                measured with { State = RuntimeProcessState.Running },
                (_, current) => PersistentRuntimeClient.IsActive(current.State)
                    ? measured with { State = current.State }
                    : current);
        }
        return _status.Values.OrderBy(x => x.ServerId).Select(x => x with { DroppedLogLines = _dropsByServer.GetValueOrDefault(x.ServerId), StorageError = _storageErrors.IsEmpty ? null : string.Join(" ", _storageErrors.Values), RecoveryAttempts = _recoveryAttempts.GetValueOrDefault(x.ServerId) }).ToList();
    }

    public async Task<RuntimeSubscription> SubscribeAsync(long afterRevision, CancellationToken cancellationToken)
    {
        var deadline = DateTimeOffset.UtcNow.AddMilliseconds(500);
        while (Volatile.Read(ref _revision) <= afterRevision && DateTimeOffset.UtcNow < deadline)
            await Task.Delay(50, cancellationToken);
        return new(Volatile.Read(ref _revision), Snapshot());
    }

    public async Task<RuntimeServerSnapshot> RestartAsync(RuntimeLaunchRequest launch, CancellationToken cancellationToken)
    {
        if (_active.ContainsKey(launch.ServerId)) await StopAsync(launch.ServerId, false, cancellationToken);
        return await StartAsync(launch, cancellationToken);
    }

    public async Task<RuntimeServerSnapshot> StartAsync(RuntimeLaunchRequest launch, CancellationToken cancellationToken, bool recovering = false)
    {
        if (!recovering) CancelRecovery(launch.ServerId, resetAttempts: true);
        using var lifecycle = await _lifecycleLocks.AcquireAsync(launch.ServerId, cancellationToken);
        ValidateLaunch(launch);
        if (_active.ContainsKey(launch.ServerId)) throw new InvalidOperationException("The server already has an active process.");
        cancellationToken.ThrowIfCancellationRequested();
        await EnsureRuntimeAdmissionAsync(launch, cancellationToken);
        _launches[launch.ServerId] = launch;

        if (_active.ContainsKey(launch.ServerId)) throw new InvalidOperationException("The server already has an active process.");
        CgroupWorkload? workload = null;
        RuntimeProcess managed;
        Process process;
        try
        {
        workload = cgroups.Create(launch.ServerId, launch.WorkloadKind == RuntimeWorkloadKind.Gate ? launch.MemoryLimitMb : null);
        var start = new ProcessStartInfo
        {
            FileName = launch.JavaExecutable,
            WorkingDirectory = launch.WorkingDirectory,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true
        };
        foreach (var argument in launch.Arguments) start.ArgumentList.Add(argument);
        start.Environment.Remove("JAVA_TOOL_OPTIONS"); start.Environment.Remove("_JAVA_OPTIONS"); start.Environment.Remove("JDK_JAVA_OPTIONS");
        foreach (var key in start.Environment.Keys.Where(x =>
                     x.StartsWith("MCPANEL_", StringComparison.OrdinalIgnoreCase) ||
                     x.StartsWith("ASPNETCORE_", StringComparison.OrdinalIgnoreCase) ||
                     x.Equals("GATE_VELOCITY_SECRET", StringComparison.OrdinalIgnoreCase) ||
                     x.Equals("GATE_BUNGEEGUARD_SECRET", StringComparison.OrdinalIgnoreCase)).ToArray())
            start.Environment.Remove(key);
        if (launch.VelocitySecretFile is not null)
            start.Environment["GATE_VELOCITY_SECRET"] = (await File.ReadAllTextAsync(launch.VelocitySecretFile, cancellationToken)).Trim();
        if (launch.BungeeGuardSecretFile is not null)
            start.Environment["GATE_BUNGEEGUARD_SECRET"] = (await File.ReadAllTextAsync(launch.BungeeGuardSecretFile, cancellationToken)).Trim();
        try { cancellationToken.ThrowIfCancellationRequested(); process = Process.Start(cgroups.Wrap(start, workload)) ?? throw new InvalidOperationException($"{launch.WorkloadKind} could not start."); }
        catch { lock (_admissionGate) _memoryReservations.Remove(launch.ServerId); cgroups.Remove(workload); throw; }
        managed = new RuntimeProcess(process, DateTimeOffset.UtcNow, launch.GracefulStopSeconds, workload,
            cgroups.Read(workload)?.OomKillCount ?? 0, launch.WorkloadKind, launch.ApiPort);
        if (!_active.TryAdd(launch.ServerId, managed))
        {
            process.Kill(true); process.Dispose(); cgroups.Remove(workload);
            throw new InvalidOperationException("The server already has an active process.");
        }
        }
        catch { lock (_admissionGate) _memoryReservations.Remove(launch.ServerId); cgroups.Remove(workload); throw; }
        var snapshot = Measure(managed) with { ServerId = launch.ServerId, State = RuntimeProcessState.Starting };
        _status[launch.ServerId] = snapshot;
        managed.Output = PumpAsync(launch.ServerId, managed, process.StandardOutput, "stdout");
        managed.ErrorOutput = PumpAsync(launch.ServerId, managed, process.StandardError, "stderr");
        _ = MonitorAsync(launch.ServerId, managed);
        lifecycle.Dispose();
        await TryPersistAsync(snapshot, CancellationToken.None);
        Changed();
        await QueueLogAsync(launch.ServerId, "system", $"Started {launch.WorkloadKind} process {process.Id}.", cancellationToken);
        if (launch.WorkloadKind == RuntimeWorkloadKind.Gate)
        {
            var deadline = DateTimeOffset.UtcNow.AddSeconds(20);
            while (DateTimeOffset.UtcNow < deadline && !process.HasExited)
            {
                if (launch.ApiPort is { } apiPort && await ApiReadyAsync(apiPort, cancellationToken) && await GateListenerReadyAsync(launch.GamePort, cancellationToken))
                {
                    managed.Ready.TrySetResult();
                    break;
                }
                await Task.Delay(250, cancellationToken);
            }
        }
        var timeout = launch.WorkloadKind == RuntimeWorkloadKind.Gate ? TimeSpan.FromSeconds(20) : TimeSpan.FromSeconds(Settings.StartupTimeoutSeconds);
        var first = await Task.WhenAny(managed.Ready.Task, managed.Exit.Task, Task.Delay(timeout, cancellationToken));
        cancellationToken.ThrowIfCancellationRequested();
        if (first == managed.Exit.Task)
            throw new InvalidOperationException($"{launch.WorkloadKind} exited before becoming ready.");

        if (first != managed.Ready.Task)
        {
            await RecordRuntimeIncidentAsync(launch.ServerId, "STARTUP_TIMEOUT", "Minecraft did not confirm startup before its deadline.");
            await StopAsync(launch.ServerId, false, CancellationToken.None);
            throw new InvalidOperationException("Minecraft did not become ready before its startup deadline. Inspect the console before retrying.");
        }
        using var readyLock = await _lifecycleLocks.AcquireAsync(launch.ServerId, cancellationToken);
        if (managed.StopRequested || !_active.TryGetValue(launch.ServerId, out var current) || !ReferenceEquals(current, managed))
            throw new InvalidOperationException("The server stopped while becoming ready.");
        snapshot = Measure(managed) with { ServerId = launch.ServerId, State = RuntimeProcessState.Running };
        _status[launch.ServerId] = snapshot; await TryPersistAsync(snapshot, cancellationToken);
        Changed();
        return snapshot;
    }

    public async Task<RuntimeServerSnapshot> StopAsync(Guid id, bool kill, CancellationToken cancellationToken)
    {
        CancelRecovery(id, resetAttempts: true);
        using var lifecycle = await _lifecycleLocks.AcquireAsync(id, cancellationToken);
        if (_launches.TryGetValue(id, out var launch)) _launches[id] = launch with { CrashRecovery = false };
        if (!_active.TryGetValue(id, out var managed))
            return _status.GetValueOrDefault(id) ?? throw new InvalidOperationException("The server is not running.");
        managed.RequestStop();
        var stopping = Measure(managed) with { ServerId = id, State = RuntimeProcessState.Stopping };
        _status[id] = stopping; await TryPersistAsync(stopping, cancellationToken);
        Changed();
        // A second stop may force-kill while graceful shutdown is waiting.
        lifecycle.Dispose();
        if (kill)
        {
            try { managed.Process.Kill(true); } catch { }
            await QueueLogAsync(id, "system", "Emergency process-tree kill requested.", cancellationToken);
        }
        else
        {
            if (managed.WorkloadKind == RuntimeWorkloadKind.Gate)
            {
                try { NativeSignal.Terminate(managed.Process.Id); }
                catch
                {
                    try { managed.Process.Kill(true); } catch { }
                }
            }
            else
            {
                try { await WriteAsync(managed, "stop", cancellationToken); }
                catch (Exception exception) when (exception is IOException or InvalidOperationException or TimeoutException)
                {
                    // The exit monitor can win the race and dispose a short-lived
                    // process after StopAsync found it in the active map. Waiting on
                    // the shared exit task below still produces the authoritative state.
                    logger.LogDebug(exception, "Minecraft input closed while stopping server {ServerId}", id);
                }
            }
            await QueueLogAsync(id, "system",
                $"Graceful {managed.WorkloadKind} stop requested.", cancellationToken);
            var completed = await Task.WhenAny(managed.Exit.Task, Task.Delay(TimeSpan.FromSeconds(managed.GracefulStopSeconds), cancellationToken));
            if (completed != managed.Exit.Task)
            {
                await QueueLogAsync(id, "system", "Graceful stop timed out; killing the process tree.", CancellationToken.None);
                try { managed.Process.Kill(true); } catch { }
            }
        }
        await managed.Exit.Task.WaitAsync(TimeSpan.FromSeconds(10), cancellationToken);
        return _status[id];
    }

    public async Task CommandAsync(Guid id, string command, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(command) || command.Length > 4096 || command.Any(x => x is '\r' or '\n' or '\0'))
            throw new InvalidDataException("Commands must be one non-empty line of at most 4096 characters.");
        if (!_active.TryGetValue(id, out var managed)) throw new InvalidOperationException("The server is not running.");
        await WriteAsync(managed, command, cancellationToken);
    }

    public async Task StopAllAsync(CancellationToken cancellationToken) =>
        await Task.WhenAll(_active.Keys.Select(async id => { try { await StopAsync(id, false, cancellationToken); } catch (Exception exception) { logger.LogWarning(exception, "Could not stop server {ServerId}", id); } }));

    private async Task PumpAsync(Guid id, RuntimeProcess managed, StreamReader reader, string stream)
    {
        var buffer = new char[4096];
        var line = new System.Text.StringBuilder();
        try
        {
            int read;
            while ((read = await reader.ReadAsync(buffer)) != 0)
                for (var index = 0; index < read; index++)
                {
                    var character = buffer[index];
                    if (character == '\n') { ObserveLine(id, managed, stream, line.ToString().TrimEnd('\r')); line.Clear(); }
                    else if (line.Length < 16_384) line.Append(character);
                }
            if (line.Length > 0) ObserveLine(id, managed, stream, line.ToString());
        }
        catch (Exception exception) when (exception is IOException or ObjectDisposedException or InvalidOperationException)
        { logger.LogDebug(exception, "Runtime console stream ended for {ServerId}", id); }
    }

    private void ObserveLine(Guid id, RuntimeProcess managed, string stream, string line)
    {
        if (line.Contains("Done (", StringComparison.OrdinalIgnoreCase) || line.Contains("For help, type", StringComparison.OrdinalIgnoreCase)) managed.Ready.TrySetResult();
        if (line.Contains("Saved the game", StringComparison.OrdinalIgnoreCase) || line.Contains("Saved the world", StringComparison.OrdinalIgnoreCase)) managed.SaveFlushed.TrySetResult();
        if (line.Contains("saving", StringComparison.OrdinalIgnoreCase) && (line.Contains("enabled", StringComparison.OrdinalIgnoreCase) || line.Contains("turned on", StringComparison.OrdinalIgnoreCase))) managed.SaveResumed.TrySetResult();
        QueueLogAsync(id, stream, line, CancellationToken.None);
    }

    private async Task AppendGateLogAsync(Guid id, string stream, string line)
    {
        var gateLock = _gateLogLocks.GetOrAdd(id, static _ => new SemaphoreSlim(1, 1));
        await gateLock.WaitAsync();
        try
        {
            var path = paths.GateLog(id);
            Directory.CreateDirectory(paths.GateLogs(id));
            if (File.Exists(path) && new FileInfo(path).Length >= 10 * 1024 * 1024)
            {
                for (var index = 4; index >= 1; index--)
                {
                    var source = $"{path}.{index}";
                    var destination = $"{path}.{index + 1}";
                    if (File.Exists(source)) File.Move(source, destination, true);
                }
                File.Move(path, $"{path}.1", true);
            }
            await File.AppendAllTextAsync(path, $"{DateTimeOffset.UtcNow:O} [{stream}] {line}{Environment.NewLine}");
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
        catch (Exception exception) { logger.LogDebug(exception, "Could not append Gate log for {ServerId}", id); }
        finally { gateLock.Release(); }
    }

    private async Task MonitorAsync(Guid id, RuntimeProcess managed)
    {
        try { await managed.Process.WaitForExitAsync(); } catch { }
        var exitCode = managed.Process.HasExited ? managed.Process.ExitCode : -1;
        CgroupMemorySnapshot? finalMemory = null;
        try { finalMemory = cgroups.Read(managed.Cgroup); } catch (Exception exception) { logger.LogWarning(exception, "Final memory measurement failed"); }
        var exceeded = finalMemory is not null && finalMemory.OomKillCount > managed.InitialOomKillCount;
        _active.TryRemove(new KeyValuePair<Guid, RuntimeProcess>(id, managed));
        lock (_admissionGate) _memoryReservations.Remove(id);
        var requested = managed.StopRequested;
        var clean = requested || exitCode == 0;
        try { managed.Process.Dispose(); cgroups.Remove(managed.Cgroup); } catch (Exception exception) { logger.LogWarning(exception, "Runtime cleanup failed"); }
        var snapshot = new RuntimeServerSnapshot(id, clean ? RuntimeProcessState.Stopped : RuntimeProcessState.Crashed, null,
            clean ? null : managed.StartedAt, DateTimeOffset.UtcNow, exitCode, exceeded, 0,
            (finalMemory?.WorkingSetBytes ?? 0) / 1024d / 1024d, (finalMemory?.PeakBytes ?? 0) / 1024d / 1024d,
            (finalMemory?.SwapBytes ?? 0) / 1024d / 1024d,
            (finalMemory?.AnonymousBytes ?? 0) / 1024d / 1024d, (finalMemory?.FileBytes ?? 0) / 1024d / 1024d,
            (finalMemory?.KernelBytes ?? 0) / 1024d / 1024d, (finalMemory?.SocketBytes ?? 0) / 1024d / 1024d,
            managed.Cgroup?.MemoryEnforced == true,
            Math.Max(0, (long)(DateTimeOffset.UtcNow - managed.StartedAt).TotalSeconds));
        _status[id] = snapshot;
        managed.Exit.TrySetResult(exitCode);
        await TryPersistAsync(snapshot, CancellationToken.None);
        Changed();
        var message = clean ? $"Server stopped (exit {exitCode})." : exceeded ? $"Server was stopped by the kernel OOM killer (exit {exitCode})." : $"Server exited unexpectedly with code {exitCode}.";
        await QueueLogAsync(id, "system", message, CancellationToken.None);
        if (!clean) ScheduleRecovery(id);
    }

    private RuntimeServerSnapshot Measure(RuntimeProcess managed)
    {
        try
        {
            lock (managed.MetricsLock)
            {
                managed.Process.Refresh();
                var now = DateTimeOffset.UtcNow;
                var cpu = managed.Process.TotalProcessorTime;
                var elapsed = (now - managed.LastMetricAt).TotalMilliseconds;
                var percent = elapsed <= 0 ? managed.LastCpuPercent : Math.Clamp((cpu - managed.LastCpuTime).TotalMilliseconds / elapsed / Environment.ProcessorCount * 100, 0, 100);
                managed.LastMetricAt = now; managed.LastCpuTime = cpu; managed.LastCpuPercent = percent;
                var memory = cgroups.Read(managed.Cgroup);
                return new(Guid.Empty, RuntimeProcessState.Running, managed.ProcessId, managed.StartedAt, now, null, false, percent,
                    (memory?.WorkingSetBytes ?? managed.Process.WorkingSet64) / 1024d / 1024d,
                    (memory?.PeakBytes ?? managed.Process.PeakWorkingSet64) / 1024d / 1024d,
                    (memory?.SwapBytes ?? 0) / 1024d / 1024d,
                    (memory?.AnonymousBytes ?? 0) / 1024d / 1024d, (memory?.FileBytes ?? 0) / 1024d / 1024d,
                    (memory?.KernelBytes ?? 0) / 1024d / 1024d, (memory?.SocketBytes ?? 0) / 1024d / 1024d,
                    managed.Cgroup?.MemoryEnforced == true,
                    Math.Max(0, (long)(now - managed.StartedAt).TotalSeconds));
            }
        }
        catch { return new(Guid.Empty, RuntimeProcessState.Running, managed.ProcessId, managed.StartedAt, DateTimeOffset.UtcNow, null, false, 0, 0, 0, 0, 0, 0, 0, 0, managed.Cgroup?.MemoryEnforced == true, Math.Max(0, (long)(DateTimeOffset.UtcNow - managed.StartedAt).TotalSeconds)); }
    }

    private async Task PersistAsync(RuntimeServerSnapshot snapshot, CancellationToken cancellationToken)
    {
        var destination = Path.Combine(paths.RuntimeState, $"{snapshot.ServerId:N}.json");
        var temporary = destination + "." + Guid.NewGuid().ToString("N") + ".tmp";
        await File.WriteAllTextAsync(temporary, JsonSerializer.Serialize(snapshot, new JsonSerializerOptions(JsonSerializerDefaults.Web)), cancellationToken);
        File.Move(temporary, destination, true);
    }

    private void Changed() => Interlocked.Increment(ref _revision);

    private void ValidateLaunch(RuntimeLaunchRequest launch)
    {
        var work = Path.GetFullPath(launch.WorkingDirectory);
        if (work != Path.GetFullPath(paths.Instance(launch.ServerId)) || !Directory.Exists(work))
            throw new InvalidDataException("The runtime working directory is outside its managed instance.");
        if (!Path.IsPathFullyQualified(launch.JavaExecutable) || !File.Exists(launch.JavaExecutable) || new FileInfo(launch.JavaExecutable).LinkTarget is not null)
            throw new InvalidDataException("The workload executable is invalid.");
        if (launch.Arguments.Count is < 2 or > 256 || launch.Arguments.Any(x => x.Length > 4096 || x.Contains('\0')))
            throw new InvalidDataException("The workload argument list is invalid.");
        if (launch.GracefulStopSeconds is < 1 or > 600) throw new InvalidDataException("The runtime stop timeout is invalid.");
        if (launch.WorkloadKind == RuntimeWorkloadKind.Gate)
        {
            var versions = Path.GetFullPath(paths.GateVersions(launch.ServerId)) + Path.DirectorySeparatorChar;
            if (!Path.GetFullPath(launch.JavaExecutable).StartsWith(versions, StringComparison.Ordinal) ||
                launch.MemoryLimitMb is < 256 or > 1536 || launch.MemoryLimitMb % 256 != 0 || launch.GracefulStopSeconds != 15 || launch.ApiPort is not (>= 1024 and <= 65535))
                throw new InvalidDataException("The Gate runtime request is invalid.");
            ValidateSecretFile(launch.VelocitySecretFile, paths.GateVelocitySecret(launch.ServerId));
            ValidateSecretFile(launch.BungeeGuardSecretFile, paths.GateBungeeGuardSecret(launch.ServerId));
        }
        else if (launch.MemoryLimitMb < PanelOptions.MinimumServerMemoryMb)
            throw new InvalidDataException("The Minecraft runtime memory limit is invalid.");
    }

    private static void ValidateSecretFile(string? supplied, string expected)
    {
        if (supplied is null) return;
        if (Path.GetFullPath(supplied) != Path.GetFullPath(expected) || !File.Exists(supplied) || new FileInfo(supplied).LinkTarget is not null)
            throw new InvalidDataException("The Gate forwarding secret path is invalid.");
    }

    private static async Task<bool> GateListenerReadyAsync(int? port, CancellationToken token)
    {
        if (port is null) return true; // Older runtime requests did not carry the game listener.
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromMilliseconds(500));
            using var client = new TcpClient();
            await client.ConnectAsync(IPAddress.Loopback, port.Value, timeout.Token);
            return true;
        }
        catch (Exception error) when (error is SocketException or OperationCanceledException) { return false; }
    }

    private static async Task<bool> ApiReadyAsync(int port, CancellationToken cancellationToken)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(1) };
            using var request = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{port}/minekube.gate.v1.GateService/ListServers")
            {
                Content = new StringContent("{}", System.Text.Encoding.UTF8, "application/json")
            };
            request.Headers.TryAddWithoutValidation("Connect-Protocol-Version", "1");
            using var response = await client.SendAsync(request, cancellationToken);
            return response.IsSuccessStatusCode;
        }
        catch (Exception exception) when (exception is HttpRequestException or TaskCanceledException) { return false; }
    }

    private static async Task WriteAsync(RuntimeProcess managed, string command, CancellationToken cancellationToken)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(5));
        try
        {
            await managed.InputLock.WaitAsync(deadline.Token);
            try { await managed.Process.StandardInput.WriteLineAsync(command.AsMemory(), deadline.Token); await managed.Process.StandardInput.FlushAsync(deadline.Token); }
            finally { managed.InputLock.Release(); }
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        { throw new TimeoutException("The workload did not accept console input within five seconds."); }
    }

    private sealed class RuntimeProcess(Process process, DateTimeOffset startedAt, int gracefulStopSeconds, CgroupWorkload? cgroup,
        long initialOomKillCount, RuntimeWorkloadKind workloadKind, int? apiPort)
    {
        private int _stopRequested;
        public Process Process { get; } = process;
        public int ProcessId { get; } = process.Id;
        public DateTimeOffset StartedAt { get; } = startedAt;
        public int GracefulStopSeconds { get; } = gracefulStopSeconds;
        public CgroupWorkload? Cgroup { get; } = cgroup;
        public long InitialOomKillCount { get; } = initialOomKillCount;
        public RuntimeWorkloadKind WorkloadKind { get; } = workloadKind;
        public int? ApiPort { get; } = apiPort;
        public bool StopRequested => Volatile.Read(ref _stopRequested) != 0;
        public void RequestStop() => Interlocked.Exchange(ref _stopRequested, 1);
        public Task Output { get; set; } = Task.CompletedTask;
        public Task ErrorOutput { get; set; } = Task.CompletedTask;
        public TaskCompletionSource SaveFlushed { get; set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource SaveResumed { get; set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Ready { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<int> Exit { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public SemaphoreSlim InputLock { get; } = new(1, 1);
        public object MetricsLock { get; } = new();
        public DateTimeOffset LastMetricAt { get; set; } = startedAt;
        public TimeSpan LastCpuTime { get; set; } = process.TotalProcessorTime;
        public double LastCpuPercent { get; set; }
    }

    private static class NativeSignal
    {
        [DllImport("libc", SetLastError = true)] private static extern int kill(int pid, int signal);
        public static void Terminate(int pid)
        {
            if (OperatingSystem.IsWindows() || kill(pid, 15) != 0)
                throw new InvalidOperationException("Could not signal the workload to stop.");
        }
    }
}

internal static class RuntimeConsoleWriter
{
    public static async Task EnsureCreatedAsync(string database, CancellationToken cancellationToken)
    {
        await using var connection = new SqliteConnection($"Data Source={database};Cache=Shared;Pooling=True");
        await connection.OpenAsync(cancellationToken);
        await using var command = connection.CreateCommand();
        command.CommandText = """
            PRAGMA journal_mode=WAL;
            PRAGMA busy_timeout=5000;
            CREATE TABLE IF NOT EXISTS "Lines" (
                "Sequence" INTEGER NOT NULL CONSTRAINT "PK_Lines" PRIMARY KEY AUTOINCREMENT,
                "ServerId" TEXT NOT NULL, "Timestamp" INTEGER NOT NULL,
                "Stream" TEXT NOT NULL, "Level" TEXT NOT NULL, "Text" TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS "IX_Lines_ServerId_Sequence" ON "Lines" ("ServerId", "Sequence");
            CREATE INDEX IF NOT EXISTS "IX_Lines_Timestamp" ON "Lines" ("Timestamp");
            """;
        await command.ExecuteNonQueryAsync(cancellationToken);
    }

    public static async Task AppendAsync(string database, Guid serverId, string stream, string text, CancellationToken cancellationToken)
    {
        text = text.Length > 16_384 ? text[..16_384] : text;
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                await using var connection = new SqliteConnection($"Data Source={database};Cache=Shared;Pooling=True;Default Timeout=5");
                await connection.OpenAsync(cancellationToken);
                await using var command = connection.CreateCommand();
                command.CommandText = "INSERT INTO \"Lines\" (\"ServerId\", \"Timestamp\", \"Stream\", \"Level\", \"Text\") VALUES ($server, $time, $stream, $level, $text);";
                // EF Core's SQLite Guid converter uses uppercase text. Keep the raw runtime writer
                // byte-for-byte compatible because SQLite's default TEXT comparison is case-sensitive.
                command.Parameters.AddWithValue("$server", serverId.ToString().ToUpperInvariant());
                command.Parameters.AddWithValue("$time", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                command.Parameters.AddWithValue("$stream", stream);
                command.Parameters.AddWithValue("$level", DetectLevel(text));
                command.Parameters.AddWithValue("$text", text);
                await command.ExecuteNonQueryAsync(cancellationToken);
                return;
            }
            catch (SqliteException exception) when (exception.SqliteErrorCode is 5 or 6 && attempt < 4)
            { await Task.Delay(50 * (attempt + 1), cancellationToken); }
        }
    }

    private static string DetectLevel(string line) =>
        line.Contains("ERROR", StringComparison.OrdinalIgnoreCase) || line.Contains("FATAL", StringComparison.OrdinalIgnoreCase) ? "error" :
        line.Contains("WARN", StringComparison.OrdinalIgnoreCase) ? "warn" : line.Contains("DEBUG", StringComparison.OrdinalIgnoreCase) ? "debug" : "info";
}
