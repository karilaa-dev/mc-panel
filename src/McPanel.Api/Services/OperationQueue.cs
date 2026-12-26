using System.Text.Json;
using System.Threading.Channels;
using System.Collections.Concurrent;
using McPanel.Api.Contracts;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Hubs;
using McPanel.Api.Infrastructure;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed class OperationQueue(
    IServiceProvider serviceProvider,
    IDbContextFactory<StateDbContext> stateFactory,
    IHubContext<PanelHub> hub,
    SessionAudience audience,
    IHostApplicationLifetime lifetime,
    ILogger<OperationQueue> logger) : BackgroundService
{
    private readonly ConcurrentDictionary<Guid, CancellationTokenSource> _activeCancellation = new();
    private readonly ConcurrentDictionary<Guid, IDisposable> _stagedInputs = new();
    private readonly Channel<QueuedOperation> _channel = Channel.CreateBounded<QueuedOperation>(new BoundedChannelOptions(256)
    {
        FullMode = BoundedChannelFullMode.Wait, SingleReader = false, SingleWriter = false
    });

    /// <summary>Signals host shutdown; work admitted on behalf of a request that may disconnect stops only on this.</summary>
    public CancellationToken Stopping => lifetime.ApplicationStopping;

    public static JobEntity CreatePending(string type, Guid? serverId, string? clientRequestId = null) => new()
    {
        Id = Guid.NewGuid(), Type = type, ServerId = serverId, Message = "Waiting to run",
        ClientRequestId = string.IsNullOrWhiteSpace(clientRequestId) ? null : clientRequestId.Trim()
    };

    public async Task<JobDto> HandoffCommittedAsync(JobEntity job,
        Func<IServiceProvider, Guid, CancellationToken, Task> action, CancellationToken cancellationToken, IDisposable? unclaimedResource = null,
        TaskCompletionSource? finished = null)
    {
        try
        {
            // The database row is authoritative. Cancellation of the HTTP request after commit
            // must not make a successfully-created server look like it never existed.
            if (unclaimedResource is not null)
                _stagedInputs[job.Id] = unclaimedResource;
            // A job may be canceled between admission and handoff, including while waiting for
            // an earlier batch entry. The worker's claim checks again for cancellation after this read.
            if (await GetAsync(job.Id, lifetime.ApplicationStopping) is { State: JobState.Canceled } canceled)
            {
                ReleaseStagedInput(job.Id);
                return canceled;
            }
            await _channel.Writer.WriteAsync(new QueuedOperation(job.Id, action, finished), lifetime.ApplicationStopping);
        }
        catch (OperationCanceledException) when (lifetime.ApplicationStopping.IsCancellationRequested)
        {
            ReleaseStagedInput(job.Id);
            // Startup reconciles the committed, unclaimed job as interrupted.
            return Map(job);
        }
        catch (Exception exception)
        {
            logger.LogError(exception, "Committed job {JobId} could not be handed to the operation queue", job.Id);
            ReleaseStagedInput(job.Id);
            job.State = JobState.Failed;
            job.Progress = 100;
            job.Message = "Queue handoff failed";
            job.Error = job.Type is "Install" or "InstallModpack" or "GateInstall"
                ? "The server was created, but its installation could not be queued. Retry from this committed server record."
                : "The operation could not be queued. Check Activity before retrying.";
            job.UpdatedAt = DateTimeOffset.UtcNow;
            try
            {
                await SetStateAsync(job.Id, job.State, job.Progress, job.Message, job.Error, CancellationToken.None);
                return await GetAsync(job.Id, CancellationToken.None) ?? Map(job);
            }
            catch (Exception persistenceException)
            {
                logger.LogError(persistenceException, "Could not persist failed queue handoff for committed job {JobId}", job.Id);
                return Map(job);
            }
        }
        var dto = Map(job);
        // A delayed batch job may already have been canceled while it was waiting for its turn.
        if (finished is not null)
        {
            await PublishCurrentAsync(job.Id, cancellationToken);
            return dto;
        }
        try { await audience.PublishAsync(group => hub.Clients.Group(group).SendAsync("JobUpdated", dto, cancellationToken), cancellationToken); }
        catch (Exception exception) { logger.LogDebug(exception, "Could not broadcast job {JobId}", job.Id); }
        return dto;
    }

    internal static async Task<JobDto?> ExistingRequestAsync(StateDbContext db, string key, string type, Guid? serverId, string? inputJson, CancellationToken token, Guid? retryOf = null)
    {
        var existing = await db.Jobs.AsNoTracking().SingleOrDefaultAsync(x => x.ClientRequestId == key, token);
        if (existing is null) return null;
        if (existing.Type != type || existing.ServerId != serverId || existing.InputJson != inputJson || existing.RetryOf != retryOf)
            throw PanelProblems.Conflict("REQUEST_ID_REUSED", "This request identifier belongs to a different operation.");
        return Map(existing);
    }

    public async Task<JobDto> EnqueueAsync(string type, Guid? serverId, Func<IServiceProvider, Guid, CancellationToken, Task> action,
        CancellationToken cancellationToken, string? clientRequestId = null, string? inputJson = null, Guid? retryOf = null)
    {
        var job = CreatePending(type, serverId, clientRequestId);
        job.InputJson = inputJson; job.RetryOf = retryOf;
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            // The SQLite writer transaction covers admission only. Waiting on the server
            // lock here would let two submissions run consecutively instead of coalescing.
            await using var admission = type == "Restore" || job.ClientRequestId is not null
                ? await db.Database.BeginTransactionAsync(cancellationToken) : null;
            if (job.ClientRequestId is { } key &&
                await ExistingRequestAsync(db, key, type, serverId, inputJson, cancellationToken, retryOf) is { } existing)
                return existing;
            if (type == "Restore")
            {
                var active = await db.Jobs.AsNoTracking().Where(JobLifecycle.Active)
                    .FirstOrDefaultAsync(x => x.ServerId == serverId && x.Type == type, cancellationToken);
                if (active is not null)
                {
                    // Unkeyed callers can share a receipt. Never acknowledge an independent
                    // keyed restore with a job that cannot be looked up using that key.
                    if (job.ClientRequestId is null && RestoreSource(job) is { } requested && RestoreSource(active) == requested)
                        return Map(active);
                    throw PanelProblems.Conflict("RESTORE_ACTIVE", "A restore is already queued or running for this server. Check Activity for the current job.");
                }
            }
            db.Jobs.Add(job);
            await db.SaveChangesAsync(cancellationToken);
            if (admission is not null) await admission.CommitAsync(cancellationToken);
        }
        return await HandoffCommittedAsync(job, action, cancellationToken);
    }

    /// <summary>
    /// Records a queued job without handing it to a worker yet; the caller hands it off later with
    /// <see cref="HandoffCommittedAsync"/>. Until then it waits as Queued and can be canceled.
    /// </summary>
    public async Task<(JobEntity Job, JobDto Dto)> CreateQueuedAsync(
        string type, Guid? serverId, string? inputJson, CancellationToken cancellationToken)
    {
        var job = CreatePending(type, serverId);
        job.InputJson = inputJson;
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        db.Jobs.Add(job);
        await db.SaveChangesAsync(cancellationToken);
        return (job, Map(job));
    }

    public async Task<JobDto> RunImmediatelyAsync(string type, Guid serverId,
        Func<CancellationToken, Task> action, CancellationToken cancellationToken)
    {
        var job = CreatePending(type, serverId);
        job.State = JobState.Running;
        job.Message = "Running";
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            db.Jobs.Add(job);
            await db.SaveChangesAsync(cancellationToken);
        }
        // Once committed, emergency work must finish even if the browser disconnects.
        try
        {
            await action(lifetime.ApplicationStopping);
            await SetStateAsync(job.Id, JobState.Completed, 100, "Completed", null, CancellationToken.None);
        }
        catch (Exception exception)
        {
            await TrySetTerminalAsync(job.Id, JobState.Failed, "Failed", exception.Message, exception as PanelException);
            throw;
        }
        return (await GetAsync(job.Id, CancellationToken.None))!;
    }

    public async Task CancelPendingLifecycleAsync(Guid serverId, CancellationToken token)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        // A claimed start may not hold the server lock yet. Canceling it before the kill takes
        // that lock guarantees it cannot launch after the kill reports the server stopped.
        var pending = db.Jobs.Where(x => x.ServerId == serverId &&
            (x.State == JobState.Queued && (x.Type == "Start" || x.Type == "Stop" || x.Type == "Restart") ||
             x.State == JobState.Running && (x.Type == "Start" || x.Type == "Restart")));
        var ids = await pending.Select(x => x.Id).ToListAsync(token);
        await pending.ExecuteUpdateAsync(setters => setters
            .SetProperty(x => x.CancellationRequested, true)
            .SetProperty(x => x.State, x => x.State == JobState.Queued ? JobState.Canceled : x.State)
            .SetProperty(x => x.Message, "Canceled by immediate stop")
            .SetProperty(x => x.UpdatedAt, DateTimeOffset.UtcNow), token);
        foreach (var id in ids)
            if (_activeCancellation.TryGetValue(id, out var execution))
            { try { await execution.CancelAsync(); } catch (ObjectDisposedException) { } }
    }

    public async Task ProgressAsync(Guid jobId, int progress, string message, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var changed = await db.Jobs.Where(x => x.Id == jobId).Where(JobLifecycle.Active)
            .ExecuteUpdateAsync(set => set.SetProperty(x => x.Progress, Math.Clamp(progress, 0, 99))
                .SetProperty(x => x.Message, message).SetProperty(x => x.UpdatedAt, DateTimeOffset.UtcNow), cancellationToken);
        if (changed != 0) await PublishCurrentAsync(jobId, cancellationToken);
    }

    public async Task<JobDto?> GetAsync(Guid id, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var job = await db.Jobs.AsNoTracking().SingleOrDefaultAsync(x => x.Id == id, cancellationToken);
        if (job is null) return null;
        if (!JobLifecycle.CanRetry(job)) return Map(job);
        var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == job.ServerId, cancellationToken);
        return WithEligibility(job, server);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var workers = Enumerable.Range(0, 4).Select(_ => WorkerAsync(stoppingToken)).ToArray();
        await Task.WhenAll(workers);
    }

    private async Task WorkerAsync(CancellationToken stoppingToken)
    {
        await foreach (var item in _channel.Reader.ReadAllAsync(stoppingToken))
        {
            using var execution = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
            _activeCancellation[item.JobId] = execution;
            try
            {
                await using (var db = await stateFactory.CreateDbContextAsync(stoppingToken))
                {
                    var claimed = await db.Jobs.Where(x => x.Id == item.JobId).Where(JobLifecycle.Claimable)
                        .ExecuteUpdateAsync(setters => setters.SetProperty(x => x.State, JobState.Running)
                            .SetProperty(x => x.Progress, 1).SetProperty(x => x.Message, "Running").SetProperty(x => x.UpdatedAt, DateTimeOffset.UtcNow), stoppingToken);
                    if (claimed == 0) continue;
                }
                execution.Token.ThrowIfCancellationRequested();
                _stagedInputs.TryRemove(item.JobId, out _); // The installer now owns the claim.
                await item.Action(serviceProvider, item.JobId, execution.Token);
                await SetStateAsync(item.JobId, JobState.Completed, 100, "Completed", null, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                await TrySetTerminalAsync(item.JobId, JobState.Interrupted, "Interrupted", "The panel stopped before completion was confirmed. Review server state before retrying.");
            }
            catch (OperationCanceledException) when (execution.IsCancellationRequested)
            {
                await TrySetTerminalAsync(item.JobId, JobState.Canceled, "Canceled", "Canceled at a safe operation boundary.");
            }
            catch (Exception exception)
            {
                logger.LogError(exception, "Operation {JobId} failed", item.JobId);
                await TrySetTerminalAsync(item.JobId, JobState.Failed, "Failed", exception.Message, exception as PanelException);
            }
            finally
            {
                _activeCancellation.TryRemove(item.JobId, out _);
                item.Finished?.TrySetResult();
                ReleaseStagedInput(item.JobId);
            }
        }
    }

    private void ReleaseStagedInput(Guid id)
    {
        if (!_stagedInputs.TryRemove(id, out var resource)) return;
        try { resource.Dispose(); }
        catch (Exception error) { logger.LogWarning(error, "Could not release staged input for {JobId}", id); }
    }

    private async Task TrySetTerminalAsync(Guid id, JobState state, string message, string error, PanelException? problem = null)
    {
        try { await SetStateAsync(id, state, 100, message, error, CancellationToken.None, problem); }
        catch (Exception exception) { logger.LogError(exception, "Could not record terminal state for {JobId}; startup reconciliation is required", id); }
    }

    public async Task<IReadOnlyList<JobDto>> ListAsync(Guid? serverId, int limit, CancellationToken token)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var query = db.Jobs.AsNoTracking();
        if (serverId.HasValue) query = query.Where(x => x.ServerId == serverId);
        var jobs = await query.OrderByDescending(x => x.CreatedAt).Take(Math.Clamp(limit, 1, 200)).ToListAsync(token);
        return await DescribeAsync(db, jobs, token);
    }

    internal async Task<IReadOnlyList<JobDto>> DescribeAsync(StateDbContext db, IReadOnlyList<JobEntity> jobs, CancellationToken token)
    {
        var ids = jobs.Where(JobLifecycle.CanRetry).Select(x => x.ServerId!.Value).Distinct().ToList();
        if (ids.Count == 0) return jobs.Select(Map).ToList();
        var servers = await db.Servers.AsNoTracking().Where(x => ids.Contains(x.Id)).ToDictionaryAsync(x => x.Id, token);
        return jobs.Select(job => JobLifecycle.CanRetry(job) ? WithEligibility(job, servers.GetValueOrDefault(job.ServerId!.Value)) : Map(job)).ToList();
    }

    private JobDto WithEligibility(JobEntity job, ServerEntity? server)
    {
        var dto = Map(job);
        string? reason = server switch
        {
            null => "The server registration no longer exists.",
            { RecoveryRequired: true } => "Complete recovery before retrying this job.",
            { Kind: ServerKind.CustomJar } when job.Type == "Install" => "Choose the custom JAR again. Its upload token was single-use.",
            _ when job.Type == "Install" && (server.State != ServerState.Error ||
                Directory.Exists(serviceProvider.GetRequiredService<PanelPaths>().Instance(server.Id))) =>
                "Preserve existing files and review the server before attempting another install.",
            _ when job.Type == "Restore" && server.State != ServerState.Stopped => "Stop this server before retrying a restore.",
            _ when job.Type == "Start" && server.State is not (ServerState.Stopped or ServerState.Crashed) => "This server is not ready to start.",
            _ => null
        };
        return reason is null ? dto : dto with { CanRetry = false, RetryUnavailableReason = reason };
    }

    public async Task<JobDto> CancelAsync(Guid id, CancellationToken token)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        await using var transaction = await db.Database.BeginTransactionAsync(token);
        var changed = await db.Jobs.Where(x => x.Id == id).Where(JobLifecycle.Cancelable)
            .ExecuteUpdateAsync(setters => setters.SetProperty(x => x.CancellationRequested, true)
                .SetProperty(x => x.Progress, x => x.State == JobState.Queued ? 100 : x.Progress)
                .SetProperty(x => x.Message, x => x.State == JobState.Queued ? "Canceled" : x.Message)
                .SetProperty(x => x.State, x => x.State == JobState.Queued ? JobState.Canceled : x.State)
                .SetProperty(x => x.UpdatedAt, DateTimeOffset.UtcNow), token);
        if (changed == 0) throw PanelProblems.Conflict("JOB_NOT_CANCELABLE", "This operation has completed or cannot be safely canceled while running.");
        await ReleaseUnfinishedInstallAsync(db, id, token);
        var canceled = await db.Jobs.AnyAsync(job => job.Id == id && job.State == JobState.Canceled, token);
        await transaction.CommitAsync(token);
        if (canceled) ReleaseStagedInput(id);
        if (_activeCancellation.TryGetValue(id, out var execution))
        { try { await execution.CancelAsync(); } catch (ObjectDisposedException) { } }
        await PublishCurrentAsync(id, token);
        return (await GetAsync(id, token))!;
    }

    // A worker can fail or be canceled before the installer ever runs.
    private static Task ReleaseUnfinishedInstallAsync(StateDbContext db, Guid jobId, CancellationToken token) =>
        db.Servers.Where(server => server.State == ServerState.Installing && db.Jobs.Any(job =>
            job.Id == jobId && job.ServerId == server.Id && job.State != JobState.Running &&
            (job.Type == "Install" || job.Type == "InstallModpack" || job.Type == "GateInstall")))
            .ExecuteUpdateAsync(set => set.SetProperty(server => server.State, ServerState.Error)
                .SetProperty(server => server.UpdatedAt, DateTimeOffset.UtcNow), token);

    private async Task SetStateAsync(Guid id, JobState state, int progress, string message, string? error,
        CancellationToken cancellationToken, PanelException? problem = null)
    {
        // Persist only the typed, public conflict details. The message can change independently.
        var code = problem?.Code;
        var replacements = problem?.Extensions?.GetValueOrDefault("replacements") is IReadOnlyList<ExtensionReplacementDto> files
            ? JsonSerializer.Serialize(files) : null;
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        await using var transaction = state == JobState.Completed ? null : await db.Database.BeginTransactionAsync(cancellationToken);
        var changed = await db.Jobs.Where(x => x.Id == id).Where(JobLifecycle.CanFinishAs(state))
            .ExecuteUpdateAsync(set => set.SetProperty(x => x.State, state).SetProperty(x => x.Progress, progress)
                .SetProperty(x => x.Message, message).SetProperty(x => x.Error, error)
                .SetProperty(x => x.ErrorCode, code).SetProperty(x => x.ReplacementsJson, replacements)
                .SetProperty(x => x.UpdatedAt, DateTimeOffset.UtcNow), cancellationToken);
        if (transaction is not null)
        {
            if (changed != 0) await ReleaseUnfinishedInstallAsync(db, id, cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }
        if (changed != 0) await PublishCurrentAsync(id, cancellationToken);
    }

    private async Task PublishCurrentAsync(Guid id, CancellationToken token)
    {
        try
        {
            var job = await GetAsync(id, token);
            if (job is not null)
                await audience.PublishAsync(group => hub.Clients.Group(group).SendAsync("JobUpdated", job, token), token);
        }
        catch (Exception exception) { logger.LogDebug(exception, "Could not broadcast job {JobId}", id); }
    }

    public static bool IsTerminal(JobState state) => JobLifecycle.IsTerminal(state);
    private static Guid? RestoreSource(JobEntity job)
    {
        if (job.Type != "Restore" || job.InputJson is null) return null;
        try
        {
            using var input = System.Text.Json.JsonDocument.Parse(job.InputJson);
            return input.RootElement.ValueKind == System.Text.Json.JsonValueKind.Object &&
                input.RootElement.TryGetProperty("backupId", out var id) && id.ValueKind == System.Text.Json.JsonValueKind.String &&
                id.TryGetGuid(out var backupId) ? backupId : null;
        }
        catch (System.Text.Json.JsonException) { return null; }
    }

    private static IReadOnlyList<ExtensionReplacementDto>? Replacements(JobEntity job)
    {
        if (job.ReplacementsJson is null) return null;
        try { return JsonSerializer.Deserialize<List<ExtensionReplacementDto>>(job.ReplacementsJson); }
        catch (JsonException) { return null; }
    }

    internal static JobDto Map(JobEntity job) => new(job.Id, job.Type, job.State, job.Progress, job.Message, job.Error, job.ServerId,
        job.CreatedAt, job.UpdatedAt, JobLifecycle.CanCancel(job), JobLifecycle.CanRetry(job), job.RetryOf, RestoreBackupId: RestoreSource(job), ResultBackupId: job.ResultBackupId,
        ErrorCode: job.ErrorCode, Replacements: Replacements(job));
    private sealed record QueuedOperation(Guid JobId, Func<IServiceProvider, Guid, CancellationToken, Task> Action,
        TaskCompletionSource? Finished);
}
