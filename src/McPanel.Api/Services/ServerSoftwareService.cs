using System.Security.Cryptography;
using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed class ServerSoftwareService(
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    DistributionCatalogService catalog,
    ServerInstallerService installer,
    CustomJarService customJars,
    BackupService backups,
    OperationQueue operations,
    ConsoleService console,
    AsyncKeyedLock keyedLock,
    IServerProcessStatus processStatus,
    InstancePermissionService permissions,
    SoftwareActivationService activations,
    ModpackService modpacks,
    ILogger<ServerSoftwareService> logger)
{
    public async Task<ServerSoftwareDto> GetAsync(Guid serverId, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
            ?? throw PanelProblems.NotFound("Server");
        EnsureRegular(server);
        return new ServerSoftwareDto(
            server.Kind, server.Version, server.DistributionBuild, server.LoaderVersion, server.InstallerVersion,
            server.LaunchMode, server.LaunchTarget, server.JavaRuntimeId, server.RequiredJavaMajor,
            server.IsExperimental, customJars.Candidates(paths.Instance(serverId), server.LaunchTarget), Revision(server));
    }

    // Process state, telemetry and unrelated edits must not invalidate a review.
    internal static string Revision(ServerEntity server, InstallPlan? plan = null) =>
        Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new
        {
            server.Id,
            server.Kind,
            server.Version,
            server.DistributionBuild,
            server.LoaderVersion,
            server.InstallerVersion,
            server.LaunchMode,
            server.LaunchTarget,
            server.JavaRuntimeId,
            server.RequiredJavaMajor,
            server.IsExperimental,
            server.ModrinthProjectId,
            server.ModrinthVersionId,
            plan
        })));

    internal static void CheckReview(ServerEntity server, string? revision, InstallPlan? plan = null)
    {
        if (revision is not null && revision != Revision(server, plan))
            throw PanelProblems.Conflict("SOFTWARE_CHANGED", plan is null
                ? "The installed software changed. Review the new launcher and version before continuing."
                : "The installed software or available release changed. Review the update again.");
    }

    public async Task<JobDto> QueueChangeAsync(Guid serverId, ChangeServerSoftwareRequest request, CancellationToken cancellationToken)
    {
        Validate(request);
        var requestId = ServerInstallerService.NormalizeClientRequestId(request.ClientRequestId, "client request");
        using var requestLock = requestId is null
            ? null : await keyedLock.AcquireAsync(Guid.ParseExact(requestId, "N"), cancellationToken);
        await using (var db = await stateFactory.CreateDbContextAsync(cancellationToken))
        {
            // Look up the receipt before inspecting a single-use JAR. A consumed
            // token may be retried only for the exact change that claimed it.
            if (requestId is not null && await db.Jobs.AsNoTracking()
                    .SingleOrDefaultAsync(x => x.ClientRequestId == requestId, cancellationToken) is { } existing)
            {
                if (existing.ServerId != serverId || existing.Type != "ChangeSoftware" ||
                    existing.RetryOf is not null || !MatchesOriginal(existing.InputJson, request))
                    throw PanelProblems.Conflict("REQUEST_ID_CONFLICT",
                        "That request ID is already in use. Check the original operation in Activity.");
                return await operations.GetAsync(existing.Id, cancellationToken)
                    ?? throw new PanelException(500, "OPERATION_FAILED", "The existing server core change job could not be loaded.");
            }
            var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
                ?? throw PanelProblems.NotFound("Server");
            CheckReview(server, request.Revision);
            EnsureRegular(server);
            EnsureCompatibleCore(server, request.Kind);
            EnsureStopped(server);
            if (request.Kind == ServerKind.CustomJar && request.CustomJarImportToken is { Length: > 0 } token)
                await customJars.InspectAsync(token, cancellationToken);
        }
        return await operations.EnqueueAsync("ChangeSoftware", serverId,
            (_, jobId, token) => ChangeAsync(serverId, jobId, request, token), cancellationToken, requestId, inputJson: JsonSerializer.Serialize(request));
    }

    private static bool MatchesOriginal(string? json, ChangeServerSoftwareRequest request)
    {
        if (string.IsNullOrWhiteSpace(json)) return false;
        try
        {
            // The job lookup has already matched the normalized UUID, including
            // legacy records which kept dashes in the serialized input.
            var previous = JsonSerializer.Deserialize<ChangeServerSoftwareRequest>(json);
            return previous is not null && (previous with { ClientRequestId = request.ClientRequestId }) == request;
        }
        catch (JsonException) { return false; }
    }

    private async Task ChangeAsync(Guid serverId, Guid jobId, ChangeServerSoftwareRequest request, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(serverId, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.FindAsync([serverId], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        CheckReview(server, request.Revision);
        EnsureRegular(server);
        EnsureCompatibleCore(server, request.Kind);
        EnsureStopped(server);
        var original = SoftwareActivationService.SoftwareMetadataSnapshot.Capture(server);
        var runtime = await db.JavaRuntimes.AsNoTracking().SingleOrDefaultAsync(x => x.Id == request.JavaRuntimeId, cancellationToken)
            ?? throw new PanelException(400, "JAVA_RUNTIME_NOT_FOUND", "The selected Java runtime was not found.");

        BackupEntity? preChangeBackup = null;
        if (request.CreateBackup)
        {
            await operations.ProgressAsync(jobId, 5, "Creating the pre-change backup", cancellationToken);
            preChangeBackup = await backups.CreateConfiguredLockedAsync(serverId, jobId, "Before server core change", cancellationToken, requireLaunchTarget: true);
            await db.Entry(server).ReloadAsync(cancellationToken);
            EnsureStopped(server);
        }

        server.State = ServerState.Updating;
        await db.SaveChangesAsync(cancellationToken);
        var stage = Path.Combine(paths.Staging, $"software-{serverId:N}-{jobId:N}");
        var rollback = Path.Combine(paths.Staging, $"software-rollback-{serverId:N}-{jobId:N}");
        CustomJarService.ClaimedCustomJar? claim = null;
        SoftwareActivationService.ActivationTransaction? activation = null;
        try
        {
            Directory.CreateDirectory(stage);
            var launchMode = LaunchMode.Jar;
            string launchTarget;
            string? build = null;
            string? loader = null;
            string? installerVersion = null;
            bool experimental = false;
            int requiredJava;

            if (request.Kind == ServerKind.CustomJar)
            {
                requiredJava = MinecraftJavaVersion.Required(request.Version);
                EnsureJava(runtime.Major, requiredJava, request.Kind, request.Version);
                if (request.CustomJarImportToken is { Length: > 0 } token)
                {
                    await operations.ProgressAsync(jobId, 25, "Validating the uploaded custom JAR", cancellationToken);
                    claim = await customJars.ClaimAsync(token, cancellationToken);
                    File.Copy(claim.JarPath, Path.Combine(stage, "custom-server.jar"), false);
                    launchTarget = "custom-server.jar";
                }
                else
                {
                    launchTarget = customJars.ResolveExisting(paths.Instance(serverId), request.ExistingJarPath!);
                }
            }
            else
            {
                await operations.ProgressAsync(jobId, 15, "Resolving official server core metadata", cancellationToken);
                var plan = await catalog.ResolveAsync(request.Kind, request.Version, request.Build,
                    request.LoaderVersion, request.InstallerVersion, request.IncludeExperimental, cancellationToken);
                EnsureJava(runtime.Major, plan.RequiredJavaMajor, request.Kind, request.Version);
                var target = new ServerEntity { Id = server.Id, Name = server.Name, Kind = request.Kind, Version = request.Version, JavaRuntimeId = runtime.Id };
                var staged = await installer.StageOfficialDistributionAsync(target, runtime, plan, stage,
                    (p, m) => operations.ProgressAsync(jobId, p, m, cancellationToken), 30, 50, cancellationToken);
                launchMode = staged.LaunchMode;
                launchTarget = staged.LaunchTarget;
                build = staged.Build;
                loader = staged.LoaderVersion;
                installerVersion = staged.InstallerVersion;
                requiredJava = staged.RequiredJavaMajor;
                experimental = staged.IsExperimental;
            }

            await operations.ProgressAsync(jobId, 70, "Activating the new launch files", cancellationToken);
            activation = activations.Begin(serverId, stage, rollback, original);
            activation.Activate(BackupExclusions.Read(preChangeBackup?.ExcludedPathsJson));
            await permissions.NormalizeMutationsAsync(serverId, activation.ActivatedPaths, cancellationToken);
            server.Kind = request.Kind;
            server.Version = request.Version.Trim();
            server.DistributionBuild = build;
            server.LoaderVersion = loader;
            server.InstallerVersion = installerVersion;
            server.LaunchMode = launchMode;
            server.LaunchTarget = launchTarget.Replace(Path.DirectorySeparatorChar, '/');
            server.JavaRuntimeId = runtime.Id;
            server.RequiredJavaMajor = requiredJava;
            server.IsExperimental = experimental;
            server.ModpackName = null;
            server.ModpackVersion = null;
            server.ModrinthProjectId = null;
            server.ModrinthVersionId = null;
            server.ModpackSource = null;
            server.RestartRequired = false;
            server.State = ServerState.Stopped;
            server.UpdatedAt = DateTimeOffset.UtcNow;
            await db.SaveChangesAsync(cancellationToken);
            activation.MarkCommitted();
            try { activation.Commit(); }
            catch (Exception cleanupException)
            {
                logger.LogWarning(cleanupException,
                    "Server core activation committed for {ServerId}, but rollback cleanup will be retried at startup", serverId);
            }
            try { modpacks.Delete(serverId); }
            catch (Exception exception) { logger.LogWarning(exception, "Could not remove stale modpack baseline for {ServerId}", serverId); }
            try
            {
                await console.AppendAsync(serverId, "system",
                    request.Kind == ServerKind.Velocity
                        ? $"Changed Velocity to {server.Version} build {server.DistributionBuild}. velocity.toml, plugins and other files were preserved."
                        : $"Changed server core to {(request.Kind == ServerKind.CustomJar ? "Custom JAR" : request.Kind)} for Minecraft {server.Version}. Existing worlds and content were preserved.",
                    cancellationToken);
            }
            catch (Exception exception) { logger.LogWarning(exception, "Could not append server core change log for {ServerId}", serverId); }
            try { await operations.ProgressAsync(jobId, 95, "Server core change complete", cancellationToken); }
            catch (Exception exception)
            {
                logger.LogWarning(exception,
                    "Server core change committed for {ServerId}, but final progress could not be recorded", serverId);
            }
        }
        catch (Exception exception)
        {
            Exception? rollbackFailure = null;
            Exception? claimRestoreFailure = null;
            if (activation?.IsCommitRecorded != true)
            {
                try
                {
                    activation?.PrepareRollback();
                    activation?.Rollback();
                }
                catch (Exception rollbackException)
                {
                    rollbackFailure = rollbackException;
                    logger.LogError(rollbackException,
                        "Server core activation rollback failed for {ServerId}; preserving rollback files", serverId);
                }
                original.Restore(server);
                if (rollbackFailure is not null) { server.RequireRecovery("Software rollback failed. Recovery files were preserved."); }
                try { await db.SaveChangesAsync(CancellationToken.None); } catch { }
                if (claim is not null)
                {
                    try
                    {
                        claim.Restore();
                        claim = null;
                    }
                    catch (Exception restoreException)
                    {
                        claimRestoreFailure = restoreException;
                        logger.LogError(restoreException,
                            "Could not restore the custom JAR upload after a failed core change for {ServerId}", serverId);
                    }
                }
            }
            if (rollbackFailure is not null || claimRestoreFailure is not null)
                throw new AggregateException("The server core change failed and its recovery could not be completed.",
                    new[] { exception, rollbackFailure, claimRestoreFailure }.OfType<Exception>());
            throw;
        }
        finally
        {
            claim?.Dispose();
            try { if (Directory.Exists(stage)) Directory.Delete(stage, true); } catch { }
            try
            {
                if ((activation is null || activation.IsFinished) && Directory.Exists(rollback))
                    Directory.Delete(rollback, true);
            }
            catch { }
        }
    }

    private void EnsureStopped(ServerEntity server)
    {
        if (server.State != ServerState.Stopped || processStatus.IsRunning(server.Id))
            throw PanelProblems.Conflict("SERVER_NOT_STOPPED", "Stop the server before changing its server core.");
    }

    private static void EnsureRegular(ServerEntity server)
    {
        if (server.Kind == ServerKind.Gate)
            throw PanelProblems.Conflict("GATE_SOFTWARE_UNSUPPORTED", "Gate proxy configuration is managed from the Gate page.");
    }

    // A proxy and a world server keep different files, so neither can become the other in place.
    private static void EnsureCompatibleCore(ServerEntity server, ServerKind target)
    {
        if ((server.Kind == ServerKind.Velocity) != (target == ServerKind.Velocity))
            throw PanelProblems.Conflict("VELOCITY_SOFTWARE_UNSUPPORTED", server.Kind == ServerKind.Velocity
                ? "A Velocity proxy can only change to another Velocity version."
                : "Create a separate Velocity proxy instead of converting a Minecraft server.");
    }

    private static void EnsureJava(int actual, int required, ServerKind kind, string version)
    {
        MinecraftJavaVersion.RequireCompatible(kind, version, required, actual);
    }

    private static void Validate(ChangeServerSoftwareRequest request)
    {
        if (request is null) throw PanelProblems.Validation("A server core change request is required.");
        if (request.Kind == ServerKind.Gate) throw PanelProblems.Validation("Gate is not a regular server core.");
        if (string.IsNullOrWhiteSpace(request.Version) || request.Version.Length > 64 || string.IsNullOrWhiteSpace(request.JavaRuntimeId))
            throw PanelProblems.Validation("Minecraft version and Java runtime are required.");
        var upload = !string.IsNullOrWhiteSpace(request.CustomJarImportToken);
        var existing = !string.IsNullOrWhiteSpace(request.ExistingJarPath);
        if (request.Kind == ServerKind.CustomJar && upload == existing)
            throw PanelProblems.Validation("Choose exactly one custom JAR source: a new upload or an existing JAR.");
        if (request.Kind != ServerKind.CustomJar && (upload || existing))
            throw PanelProblems.Validation("Custom JAR sources are only valid for a Custom JAR server core.");
        if (request.Build?.Length > 64 || request.LoaderVersion?.Length > 64 || request.InstallerVersion?.Length > 64)
            throw PanelProblems.Validation("Server core metadata values are too long.");
    }
}
