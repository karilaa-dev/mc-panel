using System.Collections.Concurrent;
using System.Diagnostics;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Hubs;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed class HostMetricsService(PanelPaths paths, IHubContext<PanelHub> hub, SessionAudience audience, IServiceProvider services, ILogger<HostMetricsService> logger) : BackgroundService
{
    private readonly ConcurrentQueue<HostSampleDto> _samples = new();
    private readonly Dictionary<Guid, Queue<ServerSampleDto>> _serverSamples = new();
    private readonly object _gate = new();
    private ulong _lastTotal;
    private ulong _lastIdle;
    private HostStatusDto? _last;

    public HostStatusDto GetStatus()
    {
        lock (_gate) return _last ?? Sample();
    }

    public ServerSampleDto[] ServerHistory(Guid id)
    {
        lock (_gate) return _serverSamples.TryGetValue(id, out var samples) ? samples.ToArray() : [];
    }

    // Retain the last three minutes after a crash for diagnosis, without retaining deleted servers.
    private void SampleServers(IReadOnlyList<ServerSummaryDto> servers)
    {
        var running = servers.Where(s => s.State == ServerState.Running).ToDictionary(s => s.Id);
        lock (_gate)
        {
            foreach (var id in _serverSamples.Keys.Except(servers.Select(s => s.Id)).ToArray()) _serverSamples.Remove(id);
            var now = DateTimeOffset.UtcNow;
            foreach (var (id, server) in running)
            {
                if (!_serverSamples.TryGetValue(id, out var samples)) _serverSamples[id] = samples = new();
                if (server.RuntimeMetricsKnown && samples.Count > 0 && samples.Last().Time < now.AddSeconds(-server.UptimeSeconds)) samples.Clear();
                samples.Enqueue(new(server.CpuPercent, server.MemoryUsedMb, server.PlayerCount, now, server.PlayerCountKnown, server.RuntimeMetricsKnown));
                if (samples.Count > 36) samples.Dequeue();
            }
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            HostStatusDto status;
            lock (_gate) { status = Sample(); _last = status; }
            try
            {
                using var scope = services.CreateScope();
                var query = scope.ServiceProvider.GetRequiredService<ServerQueryService>();
                var servers = await query.ListAsync(stoppingToken);
                SampleServers(servers);
                // Summary listeners already have a full, versioned HTTP snapshot. Send the
                // current sample once, without the previous 15 minutes or any console output.
                var frame = new
                {
                    host = status with { Samples = status.Samples.TakeLast(1).ToArray() },
                    servers = servers.Select(s => new
                    {
                        s.Id,
                        s.State,
                        s.PlayerCount,
                        s.PlayerCountKnown,
                        s.CpuPercent,
                        s.MemoryUsedMb,
                        s.MemoryPeakMb,
                        s.AnonymousMemoryMb,
                        s.SwapUsedMb,
                        s.FileMemoryMb,
                        s.KernelMemoryMb,
                        s.SocketMemoryMb,
                        s.MemoryEnforced,
                        s.ProcessMemoryLimitMb,
                        s.UptimeSeconds,
                        s.RestartRequired,
                        s.RecoveryRequired,
                        s.ActiveJobId,
                        s.ActiveAction,
                        s.RuntimeMetricsKnown,
                        s.RuntimeSampleTime,
                        s.PlayerSampleTime
                    }).ToList()
                };
                await audience.PublishAsync(group => Task.WhenAll(
                    hub.Clients.Group(PanelHub.ConsoleGroup(group)).SendAsync("MetricsUpdated", new { host = status, servers }, stoppingToken),
                    hub.Clients.Group(PanelHub.SummaryGroup(group)).SendAsync("MetricsSampled", frame, stoppingToken)), stoppingToken);
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            { logger.LogDebug(exception, "Could not publish metrics"); }
            await Task.Delay(TimeSpan.FromSeconds(5), stoppingToken);
        }
    }

    private HostStatusDto Sample()
    {
        var now = DateTimeOffset.UtcNow;
        var (totalMemory, availableMemory) = ReadMemory();
        var usedMemory = Math.Max(0, totalMemory - availableMemory);
        var cpu = ReadCpu();
        long diskTotal = 0, diskFree = 0;
        try
        {
            var drive = McPanel.Api.Infrastructure.ArchiveIO.DataDrive(paths.Data);
            diskTotal = drive.TotalSize; diskFree = drive.AvailableFreeSpace;
        }
        catch { }
        var sample = new HostSampleDto(now, cpu, totalMemory == 0 ? null : usedMemory * 100d / totalMemory);
        _samples.Enqueue(sample);
        while (_samples.Count > 180) _samples.TryDequeue(out _);
        return new(cpu ?? 0, usedMemory, totalMemory, Math.Max(0, diskTotal - diskFree), diskTotal, now, _samples.ToArray(), cpu.HasValue);
    }

    private double? ReadCpu()
    {
        if (!OperatingSystem.IsLinux()) return null;
        try
        {
            var values = File.ReadLines("/proc/stat").First().Split(' ', StringSplitOptions.RemoveEmptyEntries).Skip(1).Select(ulong.Parse).ToArray();
            var idle = values[3] + (values.Length > 4 ? values[4] : 0);
            var total = values.Aggregate(0UL, (sum, value) => sum + value);
            var totalDelta = total - _lastTotal; var idleDelta = idle - _lastIdle;
            _lastTotal = total; _lastIdle = idle;
            return totalDelta == 0 ? null : Math.Clamp((totalDelta - idleDelta) * 100d / totalDelta, 0, 100);
        }
        catch { return null; }
    }

    public static (long Total, long Available) ReadMemory()
    {
        if (OperatingSystem.IsLinux())
        {
            try
            {
                var values = File.ReadLines("/proc/meminfo").Select(line => line.Split(':', 2)).Where(x => x.Length == 2)
                    .ToDictionary(x => x[0], x => long.Parse(x[1].Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries)[0]) * 1024, StringComparer.Ordinal);
                return (values.GetValueOrDefault("MemTotal"), values.GetValueOrDefault("MemAvailable", values.GetValueOrDefault("MemFree")));
            }
            catch { }
        }
        var info = GC.GetGCMemoryInfo();
        return (info.TotalAvailableMemoryBytes, Math.Max(0, info.TotalAvailableMemoryBytes - GC.GetTotalMemory(false)));
    }
}

public sealed class ServerQueryService(
    IDbContextFactory<StateDbContext> stateFactory,
    ProcessSupervisor supervisor,
    PanelPaths paths,
    GateApiClient gateApi)
{
    private static IQueryable<JobEntity> ActiveOperations(StateDbContext db) =>
        db.Jobs.AsNoTracking().Where(JobLifecycle.Active).Where(j => j.ServerId.HasValue &&
            (j.Type == "Start" || j.Type == "Stop" || j.Type == "Restart" || j.Type == "Update" || j.Type == "Restore" || j.Type == "Backup" || j.Type == "ServerExport" || j.Type == "ModpackRepair" || j.Type == "GateUpdate"))
            .OrderByDescending(j => j.CreatedAt);

    public async Task<IReadOnlyList<ServerSummaryDto>> ListAsync(CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var servers = await db.Servers.AsNoTracking().OrderBy(x => x.Name).ToListAsync(cancellationToken);
        var settings = await db.PanelSettings.AsNoTracking().SingleOrDefaultAsync(x => x.Id == 1, cancellationToken) ?? new PanelSettingsEntity();
        var online = await db.Players.Where(x => x.Online).GroupBy(x => x.ServerId).Select(x => new { Id = x.Key, Count = x.Count() }).ToDictionaryAsync(x => x.Id, x => x.Count, cancellationToken);
        var routed = (await db.GateBackends.AsNoTracking().Select(x => x.BackendServerId).Distinct().ToListAsync(cancellationToken)).ToHashSet();
        var apiPorts = await db.GateSettings.AsNoTracking().ToDictionaryAsync(x => x.ServerId, x => x.ApiPort, cancellationToken);
        var gateConnections = await GateConnectionsAsync(servers, apiPorts, cancellationToken);
        var active = (await ActiveOperations(db).Select(j => new { j.ServerId, j.Id, j.Type }).ToListAsync(cancellationToken))
            .ToLookup(j => j.ServerId!.Value);
        return servers.Select(x =>
        {
            var job = active[x.Id].FirstOrDefault();
            return Map(x, x.Kind == ServerKind.Gate ? gateConnections.GetValueOrDefault(x.Id) : online.GetValueOrDefault(x.Id),
                settings, routed.Contains(x.Id)) with
            { ActiveJobId = job?.Id, ActiveAction = job?.Type.ToLowerInvariant() };
        }).ToList();
    }

    public async Task<ServerSummaryDto> GetAsync(Guid id, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var detail = await db.Servers.AsNoTracking().Where(x => x.Id == id)
            .Select(x => new { Server = x, JavaMajor = db.JavaRuntimes.Where(j => j.Id == x.JavaRuntimeId).Select(j => (int?)j.Major).FirstOrDefault() })
            .SingleOrDefaultAsync(cancellationToken) ?? throw Infrastructure.PanelProblems.NotFound("Server");
        var server = detail.Server;
        var settings = await db.PanelSettings.AsNoTracking().SingleOrDefaultAsync(x => x.Id == 1, cancellationToken) ?? new PanelSettingsEntity();
        var routed = await db.GateBackends.AsNoTracking().AnyAsync(x => x.BackendServerId == id, cancellationToken);
        var online = server.Kind == ServerKind.Gate
            ? await GateConnectionAsync(server, await db.GateSettings.AsNoTracking().Where(x => x.ServerId == id).Select(x => (int?)x.ApiPort).SingleOrDefaultAsync(cancellationToken), cancellationToken)
            : await db.Players.CountAsync(x => x.ServerId == id && x.Online, cancellationToken);
        var job = await ActiveOperations(db).Where(j => j.ServerId == id)
            .Select(j => new { j.Id, j.Type }).FirstOrDefaultAsync(cancellationToken);
        return Map(server, online, settings, routed) with
        {
            JavaMajor = detail.JavaMajor,
            ActiveJobId = job?.Id,
            ActiveAction = job?.Type.ToLowerInvariant()
        };
    }

    private async Task<Dictionary<Guid, int?>> GateConnectionsAsync(
        IReadOnlyList<ServerEntity> servers, IReadOnlyDictionary<Guid, int> apiPorts, CancellationToken cancellationToken)
    {
        var tasks = servers.Where(x => x.Kind == ServerKind.Gate).Select(async server =>
            (server.Id, Count: await GateConnectionAsync(server, apiPorts.GetValueOrDefault(server.Id), cancellationToken)));
        return (await Task.WhenAll(tasks)).ToDictionary(x => x.Id, x => x.Count);
    }

    private async Task<int?> GateConnectionAsync(ServerEntity server, int? apiPort, CancellationToken cancellationToken)
    {
        if (server.State != ServerState.Running) return 0;
        if (apiPort is not (>= 1024 and <= 65535)) return null;
        try { return (await gateApi.RecentStatusAsync(apiPort.Value, cancellationToken)).ActiveConnections; }
        catch (Exception) when (!cancellationToken.IsCancellationRequested) { return null; }
    }

    private ServerSummaryDto Map(ServerEntity server, int? playerCount, PanelSettingsEntity settings, bool hasGateHostnameRoute)
    {
        var runtime = supervisor.GetMetrics(server.Id);
        var knownMax = false;
        var maxPlayers = server.Kind == ServerKind.Velocity ? 500 : 20;
        try
        {
            if (server.Kind == ServerKind.Velocity)
            {
                // Invalid, oversized or linked configuration keeps Velocity's default instead of failing the summary.
                if (VelocityProxyService.ShowMaxPlayers(paths.Instance(server.Id)) is { } shown) { maxPlayers = shown; knownMax = true; }
            }
            else
            {
                var properties = Path.Combine(paths.Instance(server.Id), "server.properties");
                if (File.Exists(properties))
                {
                    var document = PropertiesDocument.Parse(File.ReadAllText(properties));
                    if (int.TryParse(document.Get("max-players"), out var parsed) && parsed >= 0) { maxPlayers = parsed; knownMax = true; }
                }
            }
        }
        catch { }
        var connection = GateConfigurationService.ResolveAddress(server, settings.GlobalServerHost, hasGateHostnameRoute);
        var displayState = ServerLifecycle.DisplayState(server, server.RecoveryRequired && supervisor.IsRunning(server.Id));
        return new(server.Id, server.Name, server.Kind, server.Version, displayState, server.Port, server.MemoryMb,
            server.MemoryMb, playerCount ?? 0, maxPlayers, runtime.CpuPercent, runtime.MemoryUsedMb, runtime.MemoryPeakMb,
            runtime.SwapUsedMb, runtime.AnonymousMemoryMb, runtime.FileMemoryMb, runtime.KernelMemoryMb, runtime.SocketMemoryMb,
            runtime.MemoryEnforced, runtime.UptimeSeconds, server.RestartRequired, server.StartOnBoot,
            server.IconRevision,
            server.ModpackName is null || server.ModpackVersion is null ? null : new ModpackSummaryDto(
                server.ModpackName, server.ModpackVersion, server.ModrinthProjectId, server.ModrinthVersionId,
                server.ModpackSource ?? "Upload"),
            server.PublicHost is null ? null : GateConfigurationService.FormatAddress(server.PublicHost, server.PublicPort ?? 25565),
            connection.Address, connection.Source, connection.Kind, connection.Note, server.AddressRevision,
            PlayerCountKnown: playerCount.HasValue, MaxPlayersKnown: knownMax, RecoveryRequired: server.RecoveryRequired,
            RecoveryReason: server.RecoveryReason, RequiredJavaMajor: server.RequiredJavaMajor, LaunchTarget: server.LaunchTarget,
            InheritedAddress: GateConfigurationService.NormalizeHost(settings.GlobalServerHost) is { } inherited
                ? GateConfigurationService.FormatAddress(inherited, server.Port) : null, JavaRuntimeId: server.JavaRuntimeId,
            RuntimeMetricsKnown: runtime.Available, RuntimeSampleTime: runtime.SampleTime,
            PlayerSampleTime: playerCount.HasValue ? DateTimeOffset.UtcNow : null,
            ProcessMemoryLimitMb: runtime.Available ? runtime.ProcessMemoryLimitMb : null);
    }
}
