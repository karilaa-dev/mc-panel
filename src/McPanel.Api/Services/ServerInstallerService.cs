using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace McPanel.Api.Services;

public sealed partial class ServerInstallerService(
    PanelPaths paths,
    IDbContextFactory<StateDbContext> stateFactory,
    DistributionCatalogService catalog,
    ValidatedDownloadClient downloads,
    ModpackService modpacks,
    OperationQueue operations,
    ConsoleService console,
    AsyncKeyedLock keyedLock,
    GateProxyService gate,
    ILogger<ServerInstallerService> logger,
    SoftwareActivationService activations,
    CustomJarService? customJars = null,
    InstancePermissionService? permissions = null)
{
    public async Task<(ServerEntity Server, JobDto Job)> CreateAsync(CreateServerRequest request, CancellationToken cancellationToken)
    {
        Validate(request);
        var clientRequestId = NormalizeClientRequestId(request.ClientRequestId);
        using var creationLock = clientRequestId is null
            ? null : await keyedLock.AcquireAsync(Guid.ParseExact(clientRequestId, "N"), cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (await ExistingCreateAsync(db, clientRequestId, request, cancellationToken) is { } existing) return existing;
        if (request.Kind == ServerKind.CustomJar)
            await (customJars ?? throw new InvalidOperationException("Custom JAR service is unavailable."))
                .InspectAsync(request.CustomJarImportToken!, cancellationToken);
        var runtime = await RequireJavaRuntimeAsync(db, request.JavaRuntimeId, cancellationToken);
        await EnsurePortAndNameAvailableAsync(db, request.Port, request.Name, "The selected port is already assigned to another server.", cancellationToken);
        var totalLimitMb = request.MemoryMb;

        CustomJarService.ClaimedCustomJar? customJarClaim = null;
        if (request.Kind == ServerKind.CustomJar)
            customJarClaim = await customJars!.ClaimAsync(request.CustomJarImportToken!, cancellationToken);
        var entity = new ServerEntity
        {
            Id = Guid.NewGuid(), Name = request.Name.Trim(), Kind = request.Kind, Version = request.Version,
            DistributionBuild = request.Build, LoaderVersion = request.LoaderVersion,
            InstallerVersion = request.InstallerVersion, JavaRuntimeId = runtime.Id,
            MemoryLimitMb = totalLimitMb,
            MemoryMb = request.MemoryMb,
            InitialMemoryMb = request.MemoryMb,
            Port = request.Port, StartOnBoot = request.StartOnBoot,
            State = ServerState.Installing, EulaAcceptedAt = DateTimeOffset.UtcNow
        };
        var pending = OperationQueue.CreatePending("Install", entity.Id, clientRequestId);
        pending.InputJson = System.Text.Json.JsonSerializer.Serialize(request);
        var creationCommitted = false;
        try
        {
            db.Servers.Add(entity);
            db.Jobs.Add(pending);
            await using (var transaction = await db.Database.BeginTransactionAsync(cancellationToken))
            {
                await db.SaveChangesAsync(cancellationToken);
                await transaction.CommitAsync(cancellationToken);
                creationCommitted = true;
            }
            var claim = customJarClaim;
            var job = await operations.HandoffCommittedAsync(pending,
                request.Kind == ServerKind.CustomJar
                    ? (_, jobId, token) => InstallCustomJarAsync(entity.Id, jobId, claim!, token)
                    : (_, jobId, token) => InstallAsync(entity.Id, jobId, request.IncludeExperimental, token), cancellationToken, claim);
            return (entity, job);
        }
        catch (Exception exception)
        {
            if (customJarClaim is not null && !creationCommitted)
            {
                try { customJarClaim.Restore(); }
                catch (Exception restoreException)
                {
                    throw new AggregateException(
                        "Server creation failed and the custom JAR upload could not be restored.", exception, restoreException);
                }
            }
            else customJarClaim?.Dispose();
            throw;
        }
    }

    public async Task<(ServerEntity Server, JobDto Job)> CreateModpackAsync(
        CreateModpackServerRequest request, CancellationToken cancellationToken)
    {
        if (request is null) throw PanelProblems.Validation("A modpack server request is required.");
        var clientRequestId = NormalizeClientRequestId(request.ClientRequestId);
        using var creationLock = clientRequestId is null
            ? null : await keyedLock.AcquireAsync(Guid.ParseExact(clientRequestId, "N"), cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (await ExistingCreateAsync(db, clientRequestId, request, cancellationToken) is { } existing) return existing;
        var inspection = await modpacks.InspectAsync(request.ImportToken, cancellationToken);
        ValidateCommon(request.Name, inspection.MinecraftVersion, request.JavaRuntimeId,
            request.MemoryMb, request.Port, request.EulaAccepted);
        var runtime = await RequireJavaRuntimeAsync(db, request.JavaRuntimeId, cancellationToken);
        await EnsurePortAndNameAvailableAsync(db, request.Port, request.Name, "The selected port is already assigned to another server.", cancellationToken);
        var totalLimitMb = request.MemoryMb;

        var claim = await modpacks.ClaimAsync(request.ImportToken, cancellationToken);
        var entity = new ServerEntity
        {
            Id = Guid.NewGuid(), Name = request.Name.Trim(), Kind = inspection.Kind,
            Version = inspection.MinecraftVersion, LoaderVersion = inspection.LoaderVersion,
            JavaRuntimeId = runtime.Id, MemoryLimitMb = totalLimitMb, MemoryMb = request.MemoryMb,
            InitialMemoryMb = request.MemoryMb, Port = request.Port, StartOnBoot = request.StartOnBoot,
            State = ServerState.Installing, EulaAcceptedAt = DateTimeOffset.UtcNow,
            ModpackName = inspection.Name, ModpackVersion = inspection.Version,
            ModrinthProjectId = inspection.ProjectId, ModrinthVersionId = inspection.ModrinthVersionId,
            ModpackSource = inspection.Source
        };
        var pending = OperationQueue.CreatePending("InstallModpack", entity.Id, clientRequestId);
        pending.InputJson = System.Text.Json.JsonSerializer.Serialize(request);
        db.Servers.Add(entity);
        db.Jobs.Add(pending);
        try
        {
            await using (var transaction = await db.Database.BeginTransactionAsync(cancellationToken))
            {
                await db.SaveChangesAsync(cancellationToken);
                await transaction.CommitAsync(cancellationToken);
            }
            var job = await operations.HandoffCommittedAsync(pending,
                (_, jobId, token) => InstallModpackAsync(entity.Id, jobId, claim, request.SelectedOptionalFiles, token), cancellationToken, claim);
            return (entity, job);
        }
        catch
        {
            claim.Dispose();
            throw;
        }
    }

    public async Task<JobDto> QueueUpdateAsync(Guid id, CancellationToken cancellationToken, string? clientRequestId = null, string? revision = null)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var kind = await db.Servers.Where(x => x.Id == id).Select(x => (ServerKind?)x.Kind).SingleOrDefaultAsync(cancellationToken)
            ?? throw PanelProblems.NotFound("Server");
        if (revision is not null && kind is ServerKind.Gate or ServerKind.CustomJar)
            throw PanelProblems.Conflict("SOFTWARE_CHANGED", "The installed software changed. Review the update again.");
        return kind == ServerKind.Gate
            ? await gate.QueueUpdateAsync(id, false, cancellationToken, clientRequestId: clientRequestId)
            : kind == ServerKind.CustomJar
                ? throw PanelProblems.Conflict("CUSTOM_JAR_UPDATE_UNSUPPORTED", "Change the Custom JAR server core from Runtime.")
                : await operations.EnqueueAsync("Update", id, (_, jobId, token) => UpdateAsync(id, jobId, revision, token),
                    cancellationToken, clientRequestId, inputJson: revision is null ? "{}" : JsonSerializer.Serialize(new { revision }));
    }

    public async Task<(ServerEntity Server, JobDto Job)> CreateGateAsync(
        CreateGateServerRequest request, CancellationToken cancellationToken)
    {
        if (request is null || string.IsNullOrWhiteSpace(request.Name) || !NameRegex().IsMatch(request.Name.Trim()))
            throw PanelProblems.Validation("Gate server names must contain 2 to 48 letters, numbers, spaces, '-' or '_'.");
        if (request.Port is < 1024 or > 65535) throw PanelProblems.Validation("Gate listener ports must be between 1024 and 65535.");
        var clientRequestId = NormalizeClientRequestId(request.ClientRequestId);
        using var creationLock = clientRequestId is null
            ? null : await keyedLock.AcquireAsync(Guid.ParseExact(clientRequestId, "N"), cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        if (await ExistingCreateAsync(db, clientRequestId, request, cancellationToken) is { } existing) return existing;
        if (await db.Servers.AnyAsync(x => x.Port == request.Port, cancellationToken))
            throw PanelProblems.Conflict("PORT_IN_USE", "The selected real listener port is already assigned to another server.");
        try { ProcessSupervisor.EnsurePortAvailable(request.Port); }
        catch (PanelException exception) when (exception.Code == "PORT_IN_USE")
        { throw new PanelException(409, "GATE_PORT_IN_USE", $"Real listener port {request.Port} is already in use on this host."); }
        var name = request.Name.Trim();
        if (await db.Servers.AnyAsync(x => x.Name.ToLower() == name.ToLower(), cancellationToken))
            throw PanelProblems.Conflict("VALIDATION_FAILED", "A server with that name already exists.");
        var release = await gate.ResolveReleaseAsync(request.Version, cancellationToken);
        var entity = new ServerEntity
        {
            Id = Guid.NewGuid(), Name = name, Kind = ServerKind.Gate, Version = release.Version,
            JavaRuntimeId = string.Empty, Port = request.Port, MemoryMb = 256, InitialMemoryMb = 256,
            MemoryLimitMb = 256, StartOnBoot = request.StartOnBoot, CrashRecovery = true,
            State = ServerState.Installing, EulaAcceptedAt = DateTimeOffset.UtcNow, LaunchTarget = "gate"
        };
        var pending = OperationQueue.CreatePending("GateInstall", entity.Id, clientRequestId);
        pending.InputJson = JsonSerializer.Serialize(request);
        db.Servers.Add(entity);
        db.GateSettings.Add(new GateSettingsEntity { ServerId = entity.Id });
        db.Jobs.Add(pending);
        await using (var transaction = await db.Database.BeginTransactionAsync(cancellationToken))
        {
            await db.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        }
        var job = await operations.HandoffCommittedAsync(pending,
            (_, jobId, token) => InstallGateAsync(entity.Id, jobId, token), cancellationToken);
        return (entity, job);
    }

    private async Task InstallGateAsync(Guid id, Guid jobId, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(id, cancellationToken);
        try
        {
            Directory.CreateDirectory(paths.Instance(id));
            await using var selectionDb = await stateFactory.CreateDbContextAsync(cancellationToken);
            var selected = await selectionDb.Servers.AsNoTracking().SingleAsync(x => x.Id == id, cancellationToken);
            await operations.ProgressAsync(jobId, 15, $"Downloading Gate {selected.Version}", cancellationToken);
            var manifest = await gate.InstallAsync(id, selected.Version, cancellationToken);
            await operations.ProgressAsync(jobId, 85, "Activating the verified Gate binary", cancellationToken);
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
            server.Version = manifest.Version;
            server.LaunchTarget = Path.GetRelativePath(paths.Instance(id), manifest.Executable);
            server.State = ServerState.Stopped;
            server.UpdatedAt = DateTimeOffset.UtcNow;
            await db.SaveChangesAsync(cancellationToken);
            await console.AppendAsync(id, "system", $"Installed Minekube Gate {manifest.Version} from a verified official binary.", cancellationToken);
            await operations.ProgressAsync(jobId, 95, "Gate installation complete", cancellationToken);
        }
        catch
        {
            await MarkInstallFailedAsync(id, null, "Gate");
            throw;
        }
    }

    internal static string? NormalizeClientRequestId(string? value, string label = "create request")
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        if (!Guid.TryParse(value, out var id)) throw PanelProblems.Validation($"The {label} identifier must be a UUID.");
        return id.ToString("N");
    }

    private static async Task<JavaRuntimeEntity> RequireJavaRuntimeAsync(StateDbContext db, string runtimeId, CancellationToken cancellationToken) =>
        await db.JavaRuntimes.AsNoTracking().SingleOrDefaultAsync(x => x.Id == runtimeId, cancellationToken)
            ?? throw new PanelException(400, "JAVA_RUNTIME_NOT_FOUND", "The selected Java runtime was not found.");

    private static async Task EnsurePortAndNameAvailableAsync(StateDbContext db, int port, string name, string portMessage, CancellationToken cancellationToken)
    {
        if (await db.Servers.AnyAsync(x => x.Port == port, cancellationToken))
            throw PanelProblems.Conflict("PORT_IN_USE", portMessage);
        if (await db.Servers.AnyAsync(x => x.Name.ToLower() == name.Trim().ToLower(), cancellationToken))
            throw PanelProblems.Conflict("VALIDATION_FAILED", "A server with that name already exists.");
    }

    private static void EnsureJavaCompatible(ServerEntity server, int actualMajor, int requiredMajor)
    {
        MinecraftJavaVersion.RequireCompatible(server.Kind, server.Version, requiredMajor, actualMajor);
    }

    internal sealed record StagedOfficialDistribution(
        LaunchMode LaunchMode, string LaunchTarget, string? Build, string? LoaderVersion,
        string? InstallerVersion, int RequiredJavaMajor, bool IsExperimental);

    internal async Task<StagedOfficialDistribution> StageOfficialDistributionAsync(
        ServerEntity server, JavaRuntimeEntity runtime, InstallPlan plan, string stage,
        Func<int, string, Task> progress, int downloadProgress, int loaderProgress, CancellationToken cancellationToken)
    {
        await progress(downloadProgress, "Downloading and verifying server files");
        var artifactPath = Path.Combine(stage, plan.Artifact.FileName);
        await downloads.DownloadAsync(plan.Artifact, artifactPath, cancellationToken);
        if (IsModLoader(server.Kind))
        {
            await progress(loaderProgress, $"Running the verified {server.Kind} installer");
            var launch = await RunLoaderInstallerAsync(server, runtime.Path, plan, artifactPath, stage, cancellationToken);
            File.Delete(artifactPath);
            Directory.CreateDirectory(Path.Combine(stage, "mods"));
            return new(launch.Mode, launch.Target, null, plan.LoaderVersion, plan.InstallerVersion, plan.RequiredJavaMajor, plan.Experimental);
        }
        File.Move(artifactPath, Path.Combine(stage, "server.jar"));
        return new(LaunchMode.Jar, "server.jar", plan.Build, null, null, plan.RequiredJavaMajor, plan.Experimental);
    }

    private static void ApplyStagedDistribution(ServerEntity server, StagedOfficialDistribution staged)
    {
        server.LaunchMode = staged.LaunchMode;
        server.LaunchTarget = staged.LaunchTarget;
        if (IsModLoader(server.Kind))
        {
            server.LoaderVersion = staged.LoaderVersion;
            server.InstallerVersion = staged.InstallerVersion;
        }
        else
        {
            server.DistributionBuild = staged.Build;
        }
        server.RequiredJavaMajor = staged.RequiredJavaMajor;
        server.IsExperimental = staged.IsExperimental;
    }

    private static async Task WriteEulaAndPropertiesAsync(string stage, ServerEntity server, bool mergeExisting, CancellationToken cancellationToken)
    {
        var propertiesPath = Path.Combine(stage, "server.properties");
        var properties = mergeExisting && File.Exists(propertiesPath)
            ? PropertiesDocument.Parse(await File.ReadAllTextAsync(propertiesPath, cancellationToken))
            : PropertiesDocument.Empty();
        properties.Set("server-port", server.Port.ToString());
        if (!mergeExisting || properties.Get("motd") is null) properties.Set("motd", server.Name);
        if (!mergeExisting || properties.Get("max-players") is null) properties.Set("max-players", "20");
        if (!mergeExisting || properties.Get("online-mode") is null) properties.Set("online-mode", "true");
        await File.WriteAllTextAsync(propertiesPath, properties.ToString(), new UTF8Encoding(false), cancellationToken);
        await File.WriteAllTextAsync(Path.Combine(stage, "eula.txt"),
            $"# Accepted through MC Panel at {server.EulaAcceptedAt:O}{Environment.NewLine}eula=true{Environment.NewLine}",
            new UTF8Encoding(false), cancellationToken);
    }

    private async Task MarkInstallFailedAsync(Guid id, string? consoleMessage, string kindLabel)
    {
        try
        {
            await using var failureDb = await stateFactory.CreateDbContextAsync(CancellationToken.None);
            var server = await failureDb.Servers.FindAsync([id], CancellationToken.None);
            if (server is not null) { server.State = ServerState.Error; server.UpdatedAt = DateTimeOffset.UtcNow; await failureDb.SaveChangesAsync(); }
            if (consoleMessage is not null) await console.AppendAsync(id, "system", consoleMessage);
        }
        catch (Exception exception) { logger.LogWarning(exception, "Could not record {Kind} installation failure", kindLabel); }
    }

    private static string PrepareStageDirectory(string path)
    {
        if (Directory.Exists(path)) Directory.Delete(path, true);
        Directory.CreateDirectory(path);
        return path;
    }

    private void MoveStageToInstance(Guid id, string stage)
    {
        var destination = paths.Instance(id);
        if (Directory.Exists(destination)) throw PanelProblems.Conflict("SERVER_BUSY", "The managed server directory already exists.");
        Directory.Move(stage, destination);
    }

    // Match the original intent before claiming any single-use inputs. Never compare against
    // the mutable server record or resolve "latest" a second time for a retry.
    internal static bool SameCreation(JobEntity job, object request)
    {
        if (job.InputJson is null) return false;
        try
        {
            return request switch
            {
                CreateServerRequest server when job.Type == "Install" &&
                    JsonSerializer.Deserialize<CreateServerRequest>(job.InputJson) is { } old =>
                    (server with { Name = server.Name.Trim(), ClientRequestId = null }) ==
                    (old with { Name = old.Name.Trim(), ClientRequestId = null }),
                CreateGateServerRequest gate when job.Type == "GateInstall" &&
                    JsonSerializer.Deserialize<CreateGateServerRequest>(job.InputJson) is { } old =>
                    (gate with { Name = gate.Name.Trim(), ClientRequestId = null }) ==
                    (old with { Name = old.Name.Trim(), ClientRequestId = null }),
                CreateModpackServerRequest pack when job.Type == "InstallModpack" &&
                    JsonSerializer.Deserialize<CreateModpackServerRequest>(job.InputJson) is { } old =>
                    (pack with { Name = pack.Name?.Trim() ?? "", ClientRequestId = null, SelectedOptionalFiles = null }) ==
                    (old with { Name = old.Name.Trim(), ClientRequestId = null, SelectedOptionalFiles = null }) &&
                    (pack.SelectedOptionalFiles is null) == (old.SelectedOptionalFiles is null) &&
                    (pack.SelectedOptionalFiles ?? []).Order(StringComparer.Ordinal).SequenceEqual((old.SelectedOptionalFiles ?? []).Order(StringComparer.Ordinal)),
                _ => false
            };
        }
        catch (JsonException) { return false; }
    }

    private async Task<(ServerEntity Server, JobDto Job)?> ExistingCreateAsync(
        StateDbContext db, string? clientRequestId, object request, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(clientRequestId)) return null;
        var job = await db.Jobs.AsNoTracking().SingleOrDefaultAsync(x => x.ClientRequestId == clientRequestId, cancellationToken);
        if (job is null) return null;
        if (job.ServerId is not { } serverId || !SameCreation(job, request))
            throw PanelProblems.Conflict("REQUEST_ID_CONFLICT", "This request ID belongs to another operation. Review the original job in Activity.");
        var server = await db.Servers.SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken);
        var dto = await operations.GetAsync(job.Id, cancellationToken);
        return server is not null && dto is not null ? (server, dto)
            : throw PanelProblems.Conflict("REQUEST_ID_CONFLICT", "This request has already been used. The original registration is unavailable.");
    }

    internal async Task InstallAsync(Guid id, Guid jobId, bool includeExperimental, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(id, cancellationToken);
        var stage = Path.Combine(paths.Staging, $"install-{id:N}-{jobId:N}");
        try
        {
            PrepareStageDirectory(stage);
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
            var runtime = await RequireJavaRuntimeAsync(db, server.JavaRuntimeId, cancellationToken);
            await operations.ProgressAsync(jobId, 10, "Resolving official distribution metadata", cancellationToken);
            var plan = await catalog.ResolveAsync(server.Kind, server.Version, server.DistributionBuild, server.LoaderVersion, server.InstallerVersion, includeExperimental, cancellationToken);
            EnsureJavaCompatible(server, runtime.Major, plan.RequiredJavaMajor);
            var staged = await StageOfficialDistributionAsync(server, runtime, plan, stage,
                (p, m) => operations.ProgressAsync(jobId, p, m, cancellationToken), 25, 55, cancellationToken);
            ApplyStagedDistribution(server, staged);
            await operations.ProgressAsync(jobId, 80, "Writing initial configuration", cancellationToken);
            if (server.Kind == ServerKind.Velocity)
            {
                // Start from the template inside the verified JAR so the file matches this Velocity version.
                var template = await VelocityToml.ReadBundledDefaultAsync(Path.Combine(stage, "server.jar"), cancellationToken);
                await File.WriteAllTextAsync(Path.Combine(stage, VelocityToml.FileName), VelocityToml.PrepareInitial(template, server.Port), new UTF8Encoding(false), cancellationToken);
                await VelocityProxyService.WriteSecretAsync(stage, Path.Combine(stage, VelocityToml.DefaultSecretFile), cancellationToken);
                Directory.CreateDirectory(Path.Combine(stage, "plugins"));
            }
            else await WriteEulaAndPropertiesAsync(stage, server, mergeExisting: false, cancellationToken);
            MoveStageToInstance(id, stage);
            if (permissions is not null) await permissions.NormalizeInstanceAsync(id, cancellationToken);
            server.State = ServerState.Stopped; server.UpdatedAt = DateTimeOffset.UtcNow;
            await db.SaveChangesAsync(cancellationToken);
            await console.AppendAsync(id, "system", $"Installed {server.Kind} {server.Version}{(server.DistributionBuild is null ? "" : $" build {server.DistributionBuild}")} from verified official metadata.", cancellationToken);
            await operations.ProgressAsync(jobId, 95, "Installation complete", cancellationToken);
        }
        catch
        {
            await MarkInstallFailedAsync(id, "Installation failed. No partial server directory was activated.", "standard");
            throw;
        }
        finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
    }

    private async Task InstallCustomJarAsync(
        Guid id, Guid jobId, CustomJarService.ClaimedCustomJar claim, CancellationToken cancellationToken)
    {
        using (claim)
        using (await keyedLock.AcquireAsync(id, cancellationToken))
        {
            var stage = Path.Combine(paths.Staging, $"install-{id:N}-{jobId:N}");
            try
            {
                PrepareStageDirectory(stage);
                await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
                var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
                var runtime = await RequireJavaRuntimeAsync(db, server.JavaRuntimeId, cancellationToken);
                var requiredJava = MinecraftJavaVersion.Required(server.Version);
                EnsureJavaCompatible(server, runtime.Major, requiredJava);
                await operations.ProgressAsync(jobId, 30, "Validating the uploaded executable JAR", cancellationToken);
                CustomJarService.ValidateExecutableJar(claim.JarPath);
                File.Copy(claim.JarPath, Path.Combine(stage, "custom-server.jar"), false);
                await operations.ProgressAsync(jobId, 70, "Writing initial configuration", cancellationToken);
                await WriteEulaAndPropertiesAsync(stage, server, mergeExisting: false, cancellationToken);
                MoveStageToInstance(id, stage);
                server.LaunchMode = LaunchMode.Jar;
                server.LaunchTarget = "custom-server.jar";
                server.RequiredJavaMajor = requiredJava;
                server.IsExperimental = false;
                server.State = ServerState.Stopped;
                server.UpdatedAt = DateTimeOffset.UtcNow;
                await db.SaveChangesAsync(cancellationToken);
                if (permissions is not null) await permissions.NormalizeInstanceAsync(id, cancellationToken);
                await console.AppendAsync(id, "system", $"Installed custom JAR {claim.FileName} for Minecraft {server.Version}.", cancellationToken);
                await operations.ProgressAsync(jobId, 95, "Custom JAR installation complete", cancellationToken);
            }
            catch
            {
                await MarkInstallFailedAsync(id, null, "custom JAR");
                throw;
            }
            finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
        }
    }

    private async Task InstallModpackAsync(
        Guid id, Guid jobId, ModpackService.ClaimedModpack claim,
        IReadOnlyCollection<string>? selectedOptionalFiles, CancellationToken cancellationToken)
    {
        using (claim)
        using (await keyedLock.AcquireAsync(id, cancellationToken))
        {
            var stage = Path.Combine(paths.Staging, $"install-{id:N}-{jobId:N}");
            try
            {
                PrepareStageDirectory(stage);
                await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
                var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
                var runtime = await RequireJavaRuntimeAsync(db, server.JavaRuntimeId, cancellationToken);
                await operations.ProgressAsync(jobId, 5, "Resolving modpack server distribution", cancellationToken);
                var plan = await catalog.ResolveAsync(server.Kind, server.Version, server.DistributionBuild,
                    server.LoaderVersion, server.InstallerVersion, true, cancellationToken);
                EnsureJavaCompatible(server, runtime.Major, plan.RequiredJavaMajor);
                var staged = await StageOfficialDistributionAsync(server, runtime, plan, stage,
                    (p, m) => operations.ProgressAsync(jobId, p, m, cancellationToken), 15, 25, cancellationToken);
                ApplyStagedDistribution(server, staged);
                var installed = await modpacks.InstallFilesAsync(claim, stage, selectedOptionalFiles,
                    (progress, message) => operations.ProgressAsync(jobId, progress, message, cancellationToken),
                    cancellationToken);
                await operations.ProgressAsync(jobId, 75, "Applying server configuration", cancellationToken);
                await WriteEulaAndPropertiesAsync(stage, server, mergeExisting: true, cancellationToken);
                await modpacks.CommitBaselineAsync(server, claim, installed, stage, cancellationToken);
                MoveStageToInstance(id, stage);
                if (permissions is not null) await permissions.NormalizeInstanceAsync(id, cancellationToken);
                server.State = ServerState.Stopped;
                server.UpdatedAt = DateTimeOffset.UtcNow;
                await db.SaveChangesAsync(cancellationToken);
                await console.AppendAsync(id, "system",
                    $"Installed modpack {server.ModpackName} {server.ModpackVersion} for {server.Kind} {server.Version}.",
                    cancellationToken);
                await operations.ProgressAsync(jobId, 95, "Modpack installation complete", cancellationToken);
            }
            catch
            {
                modpacks.Delete(id);
                await MarkInstallFailedAsync(id, "Modpack installation failed. No partial server directory was activated.", "modpack");
                throw;
            }
            finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
        }
    }

    private async Task UpdateAsync(Guid id, Guid jobId, string? revision, CancellationToken cancellationToken)
    {
        using var serverLock = await keyedLock.AcquireAsync(id, cancellationToken);
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.FindAsync([id], cancellationToken) ?? throw PanelProblems.NotFound("Server");
        if (server.State != ServerState.Stopped) throw PanelProblems.Conflict("SERVER_NOT_STOPPED", "Stop the server before updating it.");
        if (server.RecoveryRequired) throw PanelProblems.Conflict("RECOVERY_REQUIRED", "Complete recovery before updating.");
        var runtime = await RequireJavaRuntimeAsync(db, server.JavaRuntimeId, cancellationToken);
        var original = SoftwareActivationService.SoftwareMetadataSnapshot.Capture(server);
        var stage = Path.Combine(paths.Staging, $"update-{id:N}-{jobId:N}");
        var rollback = Path.Combine(paths.Staging, $"software-rollback-{id:N}-{jobId:N}");
        SoftwareActivationService.ActivationTransaction? activation = null;
        server.State = ServerState.Updating;
        await db.SaveChangesAsync(cancellationToken);
        try
        {
            Directory.CreateDirectory(stage);
            await operations.ProgressAsync(jobId, 15, "Resolving latest pinned-version build", cancellationToken);
            var plan = await catalog.ResolveAsync(server.Kind, server.Version, null, null, null, server.IsExperimental, cancellationToken);
            ServerSoftwareService.CheckReview(server, revision, plan);
            EnsureJavaCompatible(server, runtime.Major, plan.RequiredJavaMajor);
            var staged = await StageOfficialDistributionAsync(server, runtime, plan, stage,
                (progress, message) => operations.ProgressAsync(jobId, progress, message, cancellationToken), 30, 50, cancellationToken);
            if (!IsModLoader(server.Kind))
                staged = StageLaunchTarget(stage, server.LaunchTarget, staged);
            await operations.ProgressAsync(jobId, 70, $"Activating {staged.LaunchTarget}", cancellationToken);
            activation = activations.Begin(id, stage, rollback, original);
            activation.Activate();
            var target = ProcessSupervisor.ResolveLaunchTarget(paths.Instance(id), staged.LaunchTarget);
            if (!File.Exists(target) || !activation.ActivatedPaths.Contains(target, StringComparer.Ordinal))
                throw PanelProblems.Conflict("UPDATE_TARGET_MISSING", "The update did not contain its declared launch target.");
            if (permissions is not null) await permissions.NormalizeMutationsAsync(id, activation.ActivatedPaths, cancellationToken);
            ApplyStagedDistribution(server, staged);
            server.State = ServerState.Stopped;
            server.RestartRequired = false;
            server.UpdatedAt = DateTimeOffset.UtcNow;
            await db.SaveChangesAsync(cancellationToken);
            activation.MarkCommitted();
            try { activation.Commit(); }
            catch (Exception exception) { logger.LogWarning(exception, "Committed update for {ServerId} requires rollback cleanup", id); }
            try
            {
                await console.AppendAsync(id, "system", $"Updated {server.Kind} {server.Version} at {server.LaunchTarget} to build {server.DistributionBuild ?? server.LoaderVersion}.", cancellationToken);
            }
            catch (Exception exception) { logger.LogWarning(exception, "Could not append update log for {ServerId}", id); }
        }
        catch
        {
            if (activation?.IsCommitRecorded != true)
            {
                original.Restore(server);
                try { activation?.PrepareRollback(); activation?.Rollback(); }
                catch (Exception failure)
                {
                    server.RequireRecovery("Update rollback failed. Preserve the software recovery files.");
                    logger.LogError(failure, "Update rollback failed for {ServerId}", id);
                }
                await db.SaveChangesAsync(CancellationToken.None);
            }
            throw;
        }
        finally
        {
            try { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
            catch (Exception exception) { logger.LogWarning(exception, "Could not clean up update staging for {ServerId}", id); }
        }
    }

    internal static StagedOfficialDistribution StageLaunchTarget(string stage, string target, StagedOfficialDistribution staged)
    {
        if (!target.EndsWith(".jar", StringComparison.OrdinalIgnoreCase))
            throw PanelProblems.Conflict("UPDATE_TARGET_INVALID", "Review the launch target in Runtime before updating.");
        var destination = ProcessSupervisor.ResolveLaunchTarget(stage, target);
        var source = ProcessSupervisor.ResolveLaunchTarget(stage, staged.LaunchTarget);
        if (!string.Equals(source, destination, StringComparison.Ordinal))
        {
            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
            File.Move(source, destination);
        }
        return staged with { LaunchTarget = Path.GetRelativePath(stage, destination).Replace(Path.DirectorySeparatorChar, '/') };
    }

    internal async Task<(LaunchMode Mode, string Target)> RunLoaderInstallerAsync(
        ServerEntity server,
        string javaPath,
        InstallPlan plan,
        string installerPath,
        string stage,
        CancellationToken cancellationToken)
    {
        var start = new ProcessStartInfo
        {
            FileName = javaPath, WorkingDirectory = stage, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true
        };
        var arguments = server.Kind == ServerKind.Fabric
            ? new[] { "-jar", installerPath, "server", "-mcversion", server.Version, "-loader", plan.LoaderVersion!, "-downloadMinecraft" }
            : new[] { "-jar", installerPath, "--installServer" };
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        ProcessSupervisor.ClearJavaInjection(start);
        using var process = Process.Start(start) ?? throw new PanelException(500, "OPERATION_FAILED", $"The {server.Kind} installer could not start.");
        var stdout = PumpAsync(process.StandardOutput, server.Id, "system", cancellationToken);
        var stderr = PumpAsync(process.StandardError, server.Id, "stderr", cancellationToken);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromMinutes(10));
        try { await process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException)
        {
            try { process.Kill(true); } catch { }
            try { await Task.WhenAll(stdout, stderr); } catch { }
            if (cancellationToken.IsCancellationRequested) throw;
            throw new PanelException(504, "OPERATION_FAILED", $"The {server.Kind} installer timed out.");
        }
        await Task.WhenAll(stdout, stderr);
        if (process.ExitCode != 0)
            throw new PanelException(502, "OPERATION_FAILED", $"The {server.Kind} installer failed.");
        return FindLaunchTarget(server.Kind, server.Version, plan.LoaderVersion!, stage);
    }

    internal static (LaunchMode Mode, string Target) FindLaunchTarget(ServerKind kind, string minecraftVersion, string loaderVersion, string root)
    {
        if (kind == ServerKind.Fabric)
        {
            const string fabricTarget = "fabric-server-launch.jar";
            if (File.Exists(Path.Combine(root, fabricTarget))) return (LaunchMode.Jar, fabricTarget);
        }
        else
        {
            var coordinate = kind == ServerKind.Forge ? $"{minecraftVersion}-{loaderVersion}" : loaderVersion;
            var argumentTarget = kind == ServerKind.Forge
                ? Path.Combine("libraries", "net", "minecraftforge", "forge", coordinate, "unix_args.txt")
                : Path.Combine("libraries", "net", "neoforged", "neoforge", coordinate, "unix_args.txt");
            if (File.Exists(Path.Combine(root, argumentTarget))) return (LaunchMode.ArgumentFile, argumentTarget);
            if (kind == ServerKind.Forge)
            {
                foreach (var candidate in new[]
                {
                    $"forge-{coordinate}.jar",
                    $"forge-{coordinate}-universal.jar",
                    $"minecraftforge-universal-{coordinate}.jar"
                })
                    if (File.Exists(Path.Combine(root, candidate))) return (LaunchMode.Jar, candidate);
            }
        }
        throw new PanelException(502, "OPERATION_FAILED", $"The {kind} installer did not produce a supported server launcher.");
    }

    private async Task PumpAsync(StreamReader reader, Guid id, string stream, CancellationToken cancellationToken)
    {
        while (await reader.ReadLineAsync(cancellationToken) is { } line)
        {
            try { await console.AppendAsync(id, stream, line, cancellationToken); }
            catch (Exception exception) when (exception is not OperationCanceledException)
            { logger.LogError(exception, "Loader installer console persistence failed for {ServerId}; continuing to drain {Stream}", id, stream); }
        }
    }

    private static void CopyDirectory(string source, string destination)
    {
        if (!Directory.Exists(source)) return;
        Directory.CreateDirectory(destination);
        foreach (var file in Directory.EnumerateFiles(source)) File.Copy(file, Path.Combine(destination, Path.GetFileName(file)), true);
        foreach (var directory in Directory.EnumerateDirectories(source)) CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
    }

    private static string SoftwareName(ServerEntity server) =>
        server.Kind == ServerKind.Velocity ? $"Velocity {server.Version}" : $"Minecraft {server.Version}";

    internal static bool IsModLoader(ServerKind kind) => kind is ServerKind.Fabric or ServerKind.Forge or ServerKind.NeoForge;

    private static void Validate(CreateServerRequest request)
    {
        if (request is null) throw PanelProblems.Validation("A server request is required.");
        if (request.Kind == ServerKind.Gate)
            throw PanelProblems.Validation("Create Gate through the Gate Proxy server type workflow.");
        if (request.Kind == ServerKind.CustomJar && string.IsNullOrWhiteSpace(request.CustomJarImportToken))
            throw PanelProblems.Validation("Upload an executable custom JAR before creating the server.");
        if (request.Kind != ServerKind.CustomJar && !string.IsNullOrWhiteSpace(request.CustomJarImportToken))
            throw PanelProblems.Validation("A custom JAR import token is only valid for Custom JAR servers.");
        // Velocity is not Mojang software and never runs a world, so it has no EULA to accept.
        ValidateCommon(request.Name, request.Version, request.JavaRuntimeId, request.MemoryMb,
            request.Port, request.EulaAccepted || request.Kind == ServerKind.Velocity);
        if (request.Kind == ServerKind.Velocity && (request.LoaderVersion is not null || request.InstallerVersion is not null))
            throw PanelProblems.Validation("Velocity does not use loader or installer versions.");
        if (request.Version.Length > 64 || request.Build?.Length > 64 || request.LoaderVersion?.Length > 64 || request.InstallerVersion?.Length > 64)
            throw PanelProblems.Validation("Distribution metadata values are too long.");
    }

    private static void ValidateCommon(
        string name, string version, string javaRuntimeId, int memoryMb, int port, bool eulaAccepted)
    {
        if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(version) || string.IsNullOrWhiteSpace(javaRuntimeId))
            throw PanelProblems.Validation("Name, version, and Java runtime are required.");
        if (!eulaAccepted) throw PanelProblems.Validation("You must explicitly accept the Minecraft EULA.");
        if (!NameRegex().IsMatch(name.Trim())) throw PanelProblems.Validation("Server names may contain letters, numbers, spaces, '-' and '_'.");
        if (memoryMb is < PanelOptions.MinimumServerMemoryMb or > 1_048_576 || memoryMb % PanelOptions.ServerMemoryStepMb != 0)
            throw PanelProblems.Validation($"RAM must be at least {PanelOptions.MinimumServerMemoryMb} MiB and use {PanelOptions.ServerMemoryStepMb} MiB increments.");
        if (port is < 1024 or > 65535) throw PanelProblems.Validation("Port must be between 1024 and 65535.");
    }

    [GeneratedRegex("^[A-Za-z0-9 _-]{2,48}$")]
    private static partial Regex NameRegex();
}
