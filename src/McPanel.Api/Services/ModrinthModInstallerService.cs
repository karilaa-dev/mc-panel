using System.Text.Json;
using McPanel.Api.Configuration;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace McPanel.Api.Services;

public sealed partial class ModrinthModInstallerService(
    PanelPaths paths,
    ModrinthService modrinth,
    ValidatedDownloadClient downloads,
    OperationQueue operations,
    AsyncKeyedLock keyedLock,
    IDbContextFactory<StateDbContext> stateFactory,
    IServerProcessStatus processStatus,
    ConsoleService console,
    ModMetadataService metadata,
    InstancePermissionService? permissions = null,
    ExtensionIndexService? extensionIndex = null,
    ILogger<ModrinthModInstallerService>? logger = null)
{
    private readonly ILogger log = (ILogger?)logger ?? NullLogger.Instance;
    // Share the Modrinth service's index so installs and lookups see the same rows.
    private readonly ExtensionIndexService index = extensionIndex ?? modrinth.Index;

    private const long MaximumCombinedArtifactBytes = 1_073_741_824;
    private static readonly SafePathResolver Resolver = new();

    public Task<JobDto> QueueAsync(Guid serverId, InstallModrinthModRequest request, CancellationToken cancellationToken) =>
        QueueInstallAsync(serverId, false, "InstallMod", request?.ProjectId, request?.VersionId,
            request?.SelectedDependencyProjectIds, request?.Reinstall ?? false, request?.Replace, request?.ProjectCopies, request, cancellationToken, request?.PlanRevision, request?.AllowMissingRequirements == true);

    public Task<JobDto> QueuePluginAsync(Guid serverId, InstallModrinthPluginRequest request, CancellationToken cancellationToken) =>
        QueueInstallAsync(serverId, true, "InstallPlugin", request?.ProjectId, request?.VersionId,
            request?.SelectedDependencyProjectIds, request?.Reinstall ?? false, request?.Replace, request?.ProjectCopies, request, cancellationToken, request?.PlanRevision, request?.AllowMissingRequirements == true);

    private Task<JobDto> QueueInstallAsync(
        Guid serverId, bool plugin, string jobType, string? projectId, string? versionId,
        IReadOnlyCollection<string>? selectedDeps, bool reinstall,
        IReadOnlyList<ConfirmedExtensionReplacementDto>? replace,
        IReadOnlyList<ConfirmedExtensionReplacementDto>? projectCopies, object? rawRequest, CancellationToken cancellationToken, string? planRevision, bool allowMissingRequirements)
    {
        if (rawRequest is null || string.IsNullOrWhiteSpace(projectId) || string.IsNullOrWhiteSpace(versionId))
            throw PanelProblems.Validation("A Modrinth project and version are required.");
        return operations.EnqueueAsync(jobType, serverId,
            (_, jobId, token) => RunAsync(serverId, InstallAsync(
                serverId, projectId, versionId, selectedDeps, plugin, null, jobId, token, reinstall,
                ExtensionConflicts.Confirmations(replace), projectCopies: ProjectCopies(projectCopies),
                planRevision: planRevision, allowMissingRequirements: allowMissingRequirements), token),
            cancellationToken, inputJson: System.Text.Json.JsonSerializer.Serialize(rawRequest));
    }

    /// <summary>The project's own copies the administrator was shown, or null when the request did not name them.</summary>
    private static IReadOnlyDictionary<string, (string Installed, string Incoming)>? ProjectCopies(
        IReadOnlyList<ConfirmedExtensionReplacementDto>? copies) =>
        copies is null ? null : ExtensionConflicts.Confirmations(copies);

    private static PanelException ProjectCopiesChanged(string artifact) =>
        PanelProblems.Conflict("INSTALL_CHANGED",
            $"The installed copy of this {artifact} changed since the versions were loaded. Review the version and try again.");

    /// <summary>
    /// What installing a catalog selection would replace beyond the project's own copies, which the
    /// install action already names: installed files with the same name or plugin ID and installed
    /// dependencies at another version. The files are resolved exactly as the job resolves them,
    /// without the server lock and without changing anything; Modrinth's published hashes stand in
    /// for the bytes, and only a plugin JAR is downloaded, to read its plugin ID. The job checks
    /// again under the lock and replaces only what the administrator confirmed.
    /// </summary>
    public async Task<ExtensionReplacementPreviewDto> PreviewInstallAsync(
        Guid serverId, bool plugin, string projectId, string versionId,
        IReadOnlyCollection<string>? selectedDependencyProjectIds, bool reinstall, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(projectId) || string.IsNullOrWhiteSpace(versionId))
            throw PanelProblems.Validation("A Modrinth project and version are required.");
        var preview = new Preview();
        await InstallAsync(serverId, projectId, versionId, selectedDependencyProjectIds, plugin, null, Guid.NewGuid(),
            cancellationToken, reinstall, null, preview);
        return new(ExtensionConflicts.Distinct(preview.Conflicts), preview.Plan);
    }

    /// <summary>What applying one offered update would replace besides the file it was found for.</summary>
    public async Task<ExtensionReplacementPreviewDto> PreviewUpdateAsync(
        Guid serverId, bool plugin, ApplyExtensionUpdateRequest request, CancellationToken cancellationToken)
    {
        var update = await PrepareUpdateAsync(serverId, plugin, request, cancellationToken);
        var preview = new Preview();
        await InstallAsync(serverId, update.ProjectId, update.VersionId, null, plugin, update.Source, Guid.NewGuid(),
            cancellationToken, false, null, preview);
        return new(ExtensionConflicts.Distinct(preview.Conflicts), preview.Plan);
    }

    /// <summary>
    /// Applies the update the index found for one installed file. The request names the version the
    /// administrator saw, so a newer check result is never applied unseen. The job carries the file's
    /// name, content hash and version, and replaces only those exact bytes. Required dependencies
    /// that are not installed yet come along; installed ones are left as they are, and one pinned to
    /// another version rejects the update.
    /// </summary>
    public async Task<JobDto> QueueUpdateAsync(
        Guid serverId, bool plugin, ApplyExtensionUpdateRequest request, CancellationToken cancellationToken)
    {
        var update = await PrepareUpdateAsync(serverId, plugin, request, cancellationToken);
        return await operations.EnqueueAsync(update.Type, serverId, update.Action, cancellationToken, inputJson: update.InputJson);
    }

    private async Task<PreparedUpdate> PrepareUpdateAsync(
        Guid serverId, bool plugin, ApplyExtensionUpdateRequest request, CancellationToken cancellationToken)
    {
        if (request is null || string.IsNullOrWhiteSpace(request.FileName) || string.IsNullOrWhiteSpace(request.VersionId))
            throw PanelProblems.Validation("An installed file and the update version are required.");
        var compatibilityKey = await UpdateCompatibilityKeyAsync(serverId, plugin, cancellationToken);
        var row = await index.FindAsync(serverId, plugin ? "plugins" : "mods", request.FileName, cancellationToken);
        return PrepareUpdate(serverId, plugin, request, compatibilityKey, row);
    }

    private PreparedUpdate PrepareUpdate(Guid serverId, bool plugin, ApplyExtensionUpdateRequest request,
        string? compatibilityKey, ExtensionFileEntity? row)
    {
        if (row?.ProjectId is null || row.VersionId is null) throw PanelProblems.NotFound($"Modrinth {(plugin ? "plugin" : "mod")}");
        // A result checked for the server's former loader or Minecraft version no longer applies, and
        // a file of the same name that now holds another version is not the one the update was shown for.
        if (row.LatestVersionId != request.VersionId || row.CheckedFor != compatibilityKey ||
            (request.InstalledVersionId is not null && row.VersionId != request.InstalledVersionId))
            throw UpdateChanged();
        var projectId = row.ProjectId;
        var versionId = row.LatestVersionId;
        var expected = new UpdateSource(row.FileName, row.Sha512, row.VersionId, row.VersionNumber ?? row.VersionId);
        var confirmations = ExtensionConflicts.Confirmations(request.Replace);
        return new(plugin ? "InstallPlugin" : "InstallMod",
            System.Text.Json.JsonSerializer.Serialize(new { ProjectId = projectId, VersionId = versionId, Update = request.FileName, request.Replace }),
            (_, jobId, token) => RunAsync(serverId, InstallAsync(
                serverId, projectId, versionId, null, plugin, expected, jobId, token, false, confirmations), token),
            projectId, versionId, expected);
    }

    /// <summary>A checked update, ready to be recorded as a job.</summary>
    private sealed record PreparedUpdate(
        string Type, string InputJson, Func<IServiceProvider, Guid, CancellationToken, Task> Action,
        string ProjectId, string VersionId, UpdateSource Source);

    private async Task<string?> UpdateCompatibilityKeyAsync(Guid serverId, bool plugin, CancellationToken cancellationToken)
    {
        await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
        var server = await db.Servers.AsNoTracking().SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
                     ?? throw PanelProblems.NotFound("Server");
        if (ExtensionIndexService.Folder(server.Kind) != (plugin ? "plugins" : "mods"))
            throw PanelProblems.Validation($"This server does not use {(plugin ? "plugins" : "mods")}.");
        return ExtensionIndexService.CompatibilityKey(server);
    }

    /// <summary>
    /// Admits a confirmed snapshot of updates in order, each checked as <see cref="QueueUpdateAsync"/>
    /// checks one, and reports a job or an error per requested file. A malformed snapshot is rejected
    /// whole before anything is queued. Once accepted, admission runs to the end of the snapshot even
    /// when the request is aborted, and stops early only for host shutdown, which reports the rest as
    /// not queued. A file named twice is queued once; the repeat is reported as a duplicate.
    /// The admitted jobs run one after another, each handed to a worker only when the one before it
    /// ends, so each resolves its dependencies against what the earlier ones installed rather than
    /// racing them for a shared library. Canceling a waiting job skips it.
    /// </summary>
    public async Task<ExtensionUpdateAdmissionsDto> QueueUpdatesAsync(
        Guid serverId, bool plugin, ApplyExtensionUpdatesRequest request, CancellationToken requestAborted)
    {
        if (request?.Updates is not { Count: > 0 } updates)
            throw PanelProblems.Validation("Choose at least one update.");
        if (updates.Any(x => x is null || string.IsNullOrWhiteSpace(x.FileName) || string.IsNullOrWhiteSpace(x.VersionId) ||
                             string.IsNullOrWhiteSpace(x.InstalledVersionId)))
            throw PanelProblems.Validation("Each update needs its installed file, installed version and update version.");
        // Finish admitting the accepted snapshot even if the client leaves. The request handler
        // still observes admission errors; only writing its response depends on the connection.
        var compatibilityKey = await UpdateCompatibilityKeyAsync(serverId, plugin, CancellationToken.None);
        var result = await AdmitUpdatesAsync(serverId, plugin, updates, compatibilityKey, operations.Stopping, request.BatchId ?? Guid.NewGuid(), request.PreviousBatchId);
        requestAborted.ThrowIfCancellationRequested();
        return result;
    }

    private sealed record BatchJob(JobEntity Job, Func<IServiceProvider, Guid, CancellationToken, Task> Action);

    public async Task<ExtensionBatchDto?> BatchAsync(Guid serverId, bool plugin, Guid? batchId, CancellationToken token)
    {
        await using var db = await stateFactory.CreateDbContextAsync(token);
        var folder = plugin ? "plugins" : "mods";
        var query = db.ExtensionBatches.AsNoTracking().Where(b => b.ServerId == serverId && b.Folder == folder);
        if (batchId.HasValue) query = query.Where(b => b.Id == batchId);
        var record = await query.OrderByDescending(b => b.CreatedAt).ThenBy(b => b.Id).FirstOrDefaultAsync(token);
        return record is null ? null : await ReadBatchAsync(db, record, token);
    }

    private static async Task<ExtensionBatchDto> ReadBatchAsync(StateDbContext db, ExtensionBatchEntity record, CancellationToken token)
    {
        var entries = JsonSerializer.Deserialize<ExtensionBatchItemDto[]>(record.EntriesJson) ?? [];
        var ids = entries.Where(x => x.JobId.HasValue).Select(x => x.JobId!.Value).ToList();
        var jobs = await db.Jobs.AsNoTracking().Where(j => j.ServerId == record.ServerId && ids.Contains(j.Id)).ToListAsync(token);
        return new(record.Id, record.CreatedAt, entries, jobs.Select(OperationQueue.Map).ToList());
    }

    private async Task<ExtensionUpdateAdmissionsDto> AdmitUpdatesAsync(
        Guid serverId, bool plugin, IReadOnlyList<ApplyExtensionUpdateRequest> updates, string? compatibilityKey,
        CancellationToken stopping, Guid batchId, Guid? previousBatchId)
    {
        if (batchId == Guid.Empty) throw PanelProblems.Validation("Choose a valid batch identifier.");
        var results = new List<ExtensionUpdateAdmissionDto>(updates.Count);
        var batch = new List<BatchJob>(updates.Count);
        var requested = new HashSet<string>(StringComparer.Ordinal);
        var folder = plugin ? "plugins" : "mods";
        var fingerprint = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            JsonSerializer.SerializeToUtf8Bytes(new { updates, previousBatchId })));
        // The request may disconnect during admission. Commit the receipt and all its job IDs together.
        await using var db = await stateFactory.CreateDbContextAsync(CancellationToken.None);
        await using var transaction = await db.Database.BeginTransactionAsync(CancellationToken.None);
        var existing = await db.ExtensionBatches.AsNoTracking().SingleOrDefaultAsync(b => b.Id == batchId);
        if (existing is not null)
        {
            if (existing.ServerId != serverId || existing.Folder != folder || existing.RequestHash != fingerprint)
                throw PanelProblems.Conflict("BATCH_CHANGED", "That batch ID is already associated with another update plan.");
            var receipt = await ReadBatchAsync(db, existing, CancellationToken.None);
            var jobs = receipt.Jobs.ToDictionary(j => j.Id);
            // New admissions always precede earlier, unchanged entries when this is a retry.
            return new(receipt.Entries.Take(updates.Count).Select(row => new ExtensionUpdateAdmissionDto(
                row.FileName, row.VersionId, row.JobId.HasValue ? jobs.GetValueOrDefault(row.JobId.Value) : null, row.Error)).ToList(), batchId);
        }
        ExtensionBatchDto? previous = null;
        if (previousBatchId.HasValue)
        {
            var source = await db.ExtensionBatches.AsNoTracking().SingleOrDefaultAsync(b =>
                b.Id == previousBatchId && b.ServerId == serverId && b.Folder == folder)
                ?? throw PanelProblems.NotFound("Previous update batch");
            if (await db.ExtensionBatches.AnyAsync(b => b.ServerId == serverId && b.Folder == folder &&
                    b.Id != source.Id && b.CreatedAt >= source.CreatedAt))
                throw PanelProblems.Conflict("BATCH_CHANGED", "Another batch was already submitted. Reload the latest results before retrying.");
            previous = await ReadBatchAsync(db, source, CancellationToken.None);
            var failed = previous.Jobs.Where(j => j.State is JobState.Failed or JobState.Canceled).Select(j => j.Id).ToHashSet();
            foreach (var update in updates)
            {
                var old = previous.Entries.FirstOrDefault(x => x.FileName == update.FileName);
                if (old is null || old.VersionId != update.VersionId || old.InstalledVersionId != update.InstalledVersionId ||
                    (old.JobId is Guid id ? !failed.Contains(id) : old.Error is null))
                    throw PanelProblems.Conflict("BATCH_CHANGED", "Only confirmed unsuccessful updates can be retried. Review the current batch.");
            }
        }
        var installed = await db.ExtensionFiles.AsNoTracking()
            .Where(file => file.ServerId == serverId && file.Folder == folder)
            .ToDictionaryAsync(file => file.FileName, StringComparer.Ordinal);
        foreach (var update in updates)
        {
            ExtensionUpdateAdmissionDto Error(string code, string message) =>
                new(update.FileName, update.VersionId, null, new(code, message));
            if (!requested.Add(update.FileName))
            {
                results.Add(Error("DUPLICATE_UPDATE", "This file is already part of this update."));
                continue;
            }
            if (stopping.IsCancellationRequested)
            {
                results.Add(Error("PANEL_STOPPING", "The panel stopped before this update was queued."));
                continue;
            }
            try
            {
                var prepared = PrepareUpdate(serverId, plugin, update, compatibilityKey, installed.GetValueOrDefault(update.FileName));
                var job = OperationQueue.CreatePending(prepared.Type, serverId);
                job.InputJson = prepared.InputJson;
                var dto = OperationQueue.Map(job);
                db.Jobs.Add(job);
                batch.Add(new(job, prepared.Action));
                results.Add(new(update.FileName, update.VersionId, dto, null));
            }
            catch (PanelException exception)
            {
                results.Add(Error(exception.Code, exception.Detail ?? exception.Title));
            }
            catch (OperationCanceledException) when (stopping.IsCancellationRequested)
            {
                results.Add(Error("PANEL_STOPPING", "The panel stopped while this update was being queued. Check Activity."));
            }
            catch (Exception exception)
            {
                log.LogError(exception, "Could not queue the update of {FileName} on server {ServerId}", update.FileName, serverId);
                results.Add(Error("UPDATE_NOT_QUEUED", "The update could not be queued. Check Activity, then try again."));
            }
        }
        var entries = results.Select((row, i) => new ExtensionBatchItemDto(row.FileName, row.VersionId,
            updates[i].InstalledVersionId!, row.Job?.Id, row.Error)).ToList();
        if (previous != null) entries.AddRange(previous.Entries.Where(e => !requested.Contains(e.FileName)));
        db.ExtensionBatches.Add(new()
        {
            Id = batchId,
            ServerId = serverId,
            Folder = folder,
            RequestHash = fingerprint,
            EntriesJson = JsonSerializer.Serialize(entries)
        });
        await db.SaveChangesAsync(CancellationToken.None);
        await transaction.CommitAsync(CancellationToken.None);
        if (batch.Count > 0) _ = Task.Run(() => RunBatchAsync(serverId, batch, stopping), CancellationToken.None);
        return new(results, batchId);
    }

    /// <summary>
    /// Hands the batch's jobs to the queue one at a time, each after the previous one ended. A job
    /// canceled while it waited is skipped. On shutdown the rest stay queued and startup marks them
    /// interrupted, as it does any unfinished job.
    /// </summary>
    private async Task RunBatchAsync(Guid serverId, IReadOnlyList<BatchJob> batch, CancellationToken stopping)
    {
        foreach (var item in batch)
        {
            try
            {
                stopping.ThrowIfCancellationRequested();
                var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var handed = await operations.HandoffCommittedAsync(item.Job, item.Action, stopping, finished: finished);
                if (!OperationQueue.IsTerminal(handed.State))
                    await finished.Task.WaitAsync(stopping);
            }
            catch (OperationCanceledException) when (stopping.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception)
            {
                // The job's own record still shows its state; the rest of the batch goes on.
                log.LogError(exception, "Could not run batched update job {JobId} on server {ServerId}", item.Job.Id, serverId);
            }
        }
    }

    internal static readonly TimeSpan DescribeTimeout = TimeSpan.FromSeconds(15);

    /// <summary>
    /// Runs an install, then, with the server lock released and the change already committed, looks
    /// up the icons of newly indexed projects (dependencies included) so the inventory shows them
    /// when the job completes. The lookup is bounded and best effort; it never fails the job.
    /// </summary>
    private async Task RunAsync(Guid serverId, Task install, CancellationToken cancellationToken)
    {
        await install;
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(DescribeTimeout);
        try { await index.DescribeInstalledAsync(serverId, timeout.Token); }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested) { }
    }

    private static PanelException UpdateChanged() =>
        PanelProblems.Conflict("UPDATE_CHANGED", "The available update changed. Refresh the list and try again.");

    /// <summary>The installed file an update was found for, as the index knew it when the update was queued.</summary>
    private sealed record UpdateSource(string FileName, string Sha512, string VersionId, string VersionNumber);

    /// <summary>
    /// A file to write. A held one waits on an unconfirmed dependency replacement: it is never
    /// activated, but its destination and plugin IDs are still inspected so one prompt lists every
    /// replacement the install needs.
    /// </summary>
    private sealed record Installable(ModrinthVersion Version, ModrinthFile File, bool Held = false);

    private sealed record InstallPlan(
        Dictionary<string, Installable> Installables,
        HashSet<string> ReplacedFileNames,
        IReadOnlyList<InstalledModrinthArtifact> ReplacedMain,
        int AlreadyInstalledDependencies,
        IReadOnlyList<ExtensionReplacementDto> Conflicts,
        HashSet<string> HeldReplacedFileNames);

    /// <summary>
    /// Decides what to write. Another version of the requested project is replaced in place rather
    /// than installed beside it, so a project is never present twice. A reinstall also replaces the
    /// copies of the same version with freshly verified bytes; without it, the same version already
    /// installed is left alone. An update replaces only the file it was found for. A dependency is a
    /// library other installed files may share, so one installed at another version is a conflict,
    /// replaced only when the administrator confirmed each of its installed files. Until then it is
    /// held: planned for inspection, with the files it would replace, but never activated.
    /// </summary>
    private static InstallPlan Plan(
        ModrinthVersion version, ModrinthFile file,
        IReadOnlyList<(ModrinthVersion Version, ModrinthFile File)> dependencies,
        IReadOnlyList<InstalledModrinthArtifact> installed,
        UpdateSource? update, bool reinstall = false,
        IReadOnlyDictionary<string, (string Installed, string Incoming)>? confirmations = null)
    {
        var conflicts = new List<ExtensionReplacementDto>();
        var installables = new Dictionary<string, Installable>(StringComparer.OrdinalIgnoreCase);
        var replaced = new HashSet<string>(StringComparer.Ordinal);
        var heldReplaced = new HashSet<string>(StringComparer.Ordinal);
        var installedMain = installed.Where(x => x.ProjectId.Equals(version.ProjectId, StringComparison.Ordinal)).ToList();
        List<InstalledModrinthArtifact> replacedMain;
        var candidates = new List<Installable>();
        if (update is not null)
        {
            // Another copy of the project appeared, or the file was replaced by another version: the
            // update no longer describes the folder.
            if (installedMain.Any(x => !x.FileName.Equals(update.FileName, StringComparison.Ordinal) ||
                                       !x.VersionId.Equals(update.VersionId, StringComparison.Ordinal)))
                throw UpdateChanged();
            replacedMain = [installedMain.FirstOrDefault() is { } current
                ? current with { Sha512 = update.Sha512 }
                : new(version.ProjectId, update.VersionId, update.VersionNumber, update.FileName, Sha512: update.Sha512)];
            candidates.Add(new(version, file));
        }
        else
        {
            replacedMain = reinstall
                ? installedMain
                : installedMain.Where(x => !x.VersionId.Equals(version.Id, StringComparison.Ordinal)).ToList();
            if (installedMain.Count == replacedMain.Count) candidates.Add(new(version, file));
        }
        replaced.UnionWith(replacedMain.Select(x => x.FileName));
        var alreadyInstalled = 0;
        foreach (var dependency in dependencies)
        {
            var matches = installed.Where(x => x.ProjectId.Equals(dependency.Version.ProjectId, StringComparison.Ordinal)).ToList();
            if (matches.Any(x => x.VersionId.Equals(dependency.Version.Id, StringComparison.Ordinal)))
            {
                alreadyInstalled++;
                continue;
            }
            if (matches.Count > 0)
            {
                if (confirmations is not null &&
                    matches.All(x => ExtensionConflicts.IsConfirmed(confirmations, x.FileName, x.Sha512, dependency.File.Sha512)))
                    replaced.UnionWith(matches.Select(x => x.FileName));
                else
                {
                    conflicts.AddRange(matches.Select(x => new ExtensionReplacementDto(
                        new(x.FileName, dependency.Version.Name, x.VersionNumber), x.Sha512 ?? "",
                        new(dependency.File.FileName, dependency.Version.Name, dependency.Version.Number),
                        "dependency-version", dependency.File.Sha512)));
                    heldReplaced.UnionWith(matches.Select(x => x.FileName));
                    candidates.Add(new(dependency.Version, dependency.File, Held: true));
                    continue;
                }
            }
            candidates.Add(new(dependency.Version, dependency.File));
        }
        foreach (var item in candidates)
        {
            if (installables.TryGetValue(item.File.FileName, out var existing))
            {
                if (!existing.File.Sha512.Equals(item.File.Sha512, StringComparison.OrdinalIgnoreCase))
                    throw PanelProblems.Validation($"Selected Modrinth files conflict at {item.File.FileName}.");
                if (existing.Held && !item.Held) installables[item.File.FileName] = item;
                continue;
            }
            installables[item.File.FileName] = item;
        }
        return new(installables, replaced, replacedMain, alreadyInstalled, conflicts, heldReplaced);
    }

    private static PanelException ReplaceRequired(string artifact, IReadOnlyList<ExtensionReplacementDto> conflicts) =>
        ExtensionConflicts.ReplaceRequired(
            conflicts.All(x => x.Reason == "dependency-version") ? "PROJECT_ALREADY_INSTALLED"
                : artifact == "plugin" ? "PLUGIN_ALREADY_INSTALLED" : "EXTENSION_REPLACE_REQUIRED",
            $"A different version of this {artifact} or its dependencies is already installed.",
            ExtensionConflicts.Distinct(conflicts));

    private async Task InstallAsync(
        Guid serverId, string projectId, string versionId,
        IReadOnlyCollection<string>? selectedDependencyProjectIds,
        bool plugin, UpdateSource? update, Guid jobId,
        CancellationToken cancellationToken, bool reinstall = false,
        IReadOnlyDictionary<string, (string Installed, string Incoming)>? confirmations = null,
        Preview? preview = null,
        IReadOnlyDictionary<string, (string Installed, string Incoming)>? projectCopies = null,
        string? planRevision = null, bool allowMissingRequirements = false)
    {
        var artifact = plugin ? "plugin" : "mod";
        var folder = plugin ? "plugins" : "mods";
        confirmations ??= new Dictionary<string, (string Installed, string Incoming)>(StringComparer.Ordinal);
        // A preview walks the same plan without the server lock and reports conflicts instead of
        // failing on them; it never changes the folder or the job list.
        var previewing = preview is not null;
        Task Progress(int value, string message) =>
            previewing ? Task.CompletedTask : operations.ProgressAsync(jobId, value, message, cancellationToken);
        var stage = Path.Combine(paths.Staging, $"{artifact}-{(previewing ? "preview-" : "")}{serverId:N}-{jobId:N}");
        Directory.CreateDirectory(stage);
        try
        {
            await Progress(10, "Resolving compatible Modrinth version");
            var resolved = plugin
                ? await modrinth.ResolvePluginAsync(serverId, projectId, versionId, cancellationToken)
                : await modrinth.ResolveModAsync(serverId, projectId, versionId, cancellationToken);
            var (initialServer, version, file) = resolved;
            // Icons are looked up after the install, outside the server lock.
            var installed = await modrinth.InstalledArtifactsAsync(serverId, plugin, cancellationToken, describeProjects: false);
            var retained = new List<(string ProjectId, string VersionId)>();
            var requirements = new List<ModrinthDependencyDto>();
            IReadOnlyList<(ModrinthVersion Version, ModrinthFile File)> selectedDependencies;
            if (update is not null)
            {
                // Every required dependency, walked through missing ones: installed projects satisfy
                // unpinned requirements and reject pins to another version.
                selectedDependencies = await modrinth.ResolveDependenciesAsync(
                    serverId, version, await modrinth.RequiredDependencyProjectIdsAsync(version, cancellationToken),
                    plugin, cancellationToken, keepInstalled: installed, retained: retained, replacePinned: true, requirements: requirements);
            }
            else
                selectedDependencies = await modrinth.ResolveDependenciesAsync(
                    serverId, version, selectedDependencyProjectIds, plugin, cancellationToken, requirements: requirements);
            var plan = Plan(version, file, selectedDependencies, installed, update, reinstall, confirmations);
            // Fail before downloading anything when an unconfirmed dependency replacement is already known.
            if (!previewing && plan.Conflicts.Count > 0) throw ReplaceRequired(artifact, plan.Conflicts);
            void VerifyReview(ExtensionPlanDto review)
            {
                if (planRevision is not null && planRevision != review.Revision)
                    throw PanelProblems.Conflict("INSTALL_PLAN_CHANGED", "The resolved versions or installed files changed. Review the new install plan.");
                if (review.NeedsOverride && (planRevision is null || !allowMissingRequirements))
                    throw PanelProblems.Conflict("MISSING_REQUIREMENTS", "The plan leaves a requirement unsatisfied. Review the skipped files in Browse before installing.");
            }
            if (!previewing) VerifyReview(DescribePlan(initialServer, false, version, file, selectedDependencies, requirements, installed, plan));
            var installables = plan.Installables;
            long combinedSize = 0;
            try
            {
                foreach (var item in installables.Values)
                    combinedSize = checked(combinedSize + item.File.Size);
            }
            catch (OverflowException)
            {
                throw new PanelException(
                    502, "INSTALL_DOWNLOAD_REJECTED",
                    "The selected Modrinth artifacts are unexpectedly large.");
            }
            if (combinedSize is < 0 or > MaximumCombinedArtifactBytes)
                throw new PanelException(
                    502, "INSTALL_DOWNLOAD_REJECTED",
                    "The selected Modrinth artifacts are unexpectedly large.");

            await Progress(20,
                installables.Count <= 1
                    ? $"Downloading and verifying {file.FileName}"
                    : $"Downloading and verifying {installables.Count} selected files");
            // A preview compares Modrinth's published hashes and downloads a plugin JAR only when its
            // descriptor must be read for the plugin ID check below, so a mod preview downloads nothing.
            async Task DownloadAsync(Installable item, CancellationToken token) =>
                await downloads.DownloadAsync(new(
                        item.File.Url, "sha512", item.File.Sha512, item.File.Size,
                        item.File.FileName, DownloadPolicy.Modrinth),
                    Path.Combine(stage, item.File.FileName), token);
            if (!previewing)
                await Parallel.ForEachAsync(
                    installables.Values,
                    new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = cancellationToken },
                    async (item, token) => await DownloadAsync(item, token));

            using var serverLock = previewing ? null : await keyedLock.AcquireAsync(serverId, cancellationToken);
            await using var db = await stateFactory.CreateDbContextAsync(cancellationToken);
            var server = await db.Servers.SingleOrDefaultAsync(x => x.Id == serverId, cancellationToken)
                         ?? throw PanelProblems.NotFound("Server");
            var running = processStatus.IsRunning(serverId);
            var stable = ServerLifecycle.IsStable(server.State, running);
            if (!stable && !previewing)
                throw PanelProblems.Conflict("SERVER_BUSY", $"{(plugin ? "Plugins" : "Mods")} cannot be changed while the server is changing state.");
            if (plugin ? ModrinthService.PluginLoader(server.Kind) is null : ModrinthService.Loader(server.Kind) is null)
                throw PanelProblems.Validation($"This server does not support Modrinth {artifact}s.");
            // The folder may have changed while files downloaded; plan again against what is there now.
            var currentInstalled = await modrinth.InstalledArtifactsAsync(serverId, plugin, cancellationToken, describeProjects: false);
            if (retained.Except(currentInstalled.Select(x => (x.ProjectId, x.VersionId))).Any())
                throw PanelProblems.Conflict("UPDATE_CHANGED", "An installed dependency changed during the download. Check for updates and try again.");
            plan = Plan(version, file, selectedDependencies, currentInstalled, update, reinstall, confirmations);
            var conflicts = new List<ExtensionReplacementDto>(plan.Conflicts);
            if (plan.Installables.Keys.Any(name => !installables.ContainsKey(name)))
                throw PanelProblems.Conflict("SERVER_BUSY", $"The installed {artifact}s changed during the download. Try again.");
            installables = plan.Installables;
            var alreadyInstalledDependencyCount = plan.AlreadyInstalledDependencies;
            // The server's software may have changed since the versions were resolved.
            if (installables.Values.Any(item => !ModrinthService.Compatible(server, item.Version, plugin)))
                throw PanelProblems.Validation("The selected Modrinth version is not compatible with this server.");

            // An earlier replacement that could not be undone owns these files until recovery finishes.
            if (!previewing && ExtensionReplacement.HasPending(paths.Staging, serverId))
                throw PanelProblems.Conflict("RECOVERY_REQUIRED", "An interrupted mod or plugin replacement must be recovered first.");
            // Same destination rules as the local plugin installer: confined, link-free, never the Velocity secret.
            var root = paths.Instance(serverId);
            var velocity = server.Kind == ServerKind.Velocity ? VelocityProxyService.SecretScope(root) : null;
            // A preview never creates the folder; the job does, under the lock.
            var directory = previewing ? Resolver.Resolve(root, folder) : ExtensionDirectory.Prepare(Resolver, root, folder, velocity);
            if (update is not null)
            {
                // Hash the bytes on disk: the index's size and modification time may not show a recent change.
                var source = ExtensionDirectory.Target(Resolver, root, folder, update.FileName, velocity);
                if (!File.Exists(source) ||
                    !string.Equals(await ExtensionDirectory.Sha512Async(source, cancellationToken), update.Sha512,
                        StringComparison.OrdinalIgnoreCase))
                    throw UpdateChanged();
            }
            if (update is null && projectCopies is not null && !previewing)
            {
                // The install action named the project's copies it replaces. Replace only those, with
                // the content shown and by the file shown; anything else changed since and is rejected.
                foreach (var copy in plan.ReplacedMain)
                {
                    var path = ExtensionDirectory.Target(Resolver, root, folder, copy.FileName, velocity);
                    if (!File.Exists(path)) continue;
                    if (!ExtensionConflicts.IsConfirmed(projectCopies, copy.FileName,
                            await ExtensionDirectory.Sha512Async(path, cancellationToken), file.Sha512))
                        throw ProjectCopiesChanged(artifact);
                }
            }
            var replaced = plan.ReplacedFileNames
                .Select(name => ExtensionDirectory.Target(Resolver, root, folder, name, velocity))
                .Where(File.Exists)
                .ToList();
            var replacedPaths = replaced.ToHashSet(StringComparer.Ordinal);
            // Installed files a held dependency would replace once confirmed. Their dependency-version
            // conflict already lists them, so they are not reported again as collisions.
            var heldPaths = plan.HeldReplacedFileNames
                .Select(name => ExtensionDirectory.Target(Resolver, root, folder, name, velocity))
                .ToHashSet(StringComparer.Ordinal);
            // Installed files the administrator confirmed for replacement, with the content they confirmed.
            var confirmedHashes = new Dictionary<string, string>(StringComparer.Ordinal);
            var activations = new List<(string Source, string Destination, Installable Item)>();
            // Incoming files whose plugin IDs are checked: every activation, and each file held back by a
            // same-name or dependency-version conflict, so a prompt lists the collisions it would also cause at once.
            var declared = new List<(string Source, string Destination, Installable Item)>();
            foreach (var item in installables.Values)
            {
                var targetName = plugin ? ExtensionDirectory.NormalizeJarName(item.File.FileName) : item.File.FileName;
                var destination = ExtensionDirectory.Target(Resolver, root, folder, targetName, velocity);
                if (File.Exists(destination) && !replacedPaths.Contains(destination) && !heldPaths.Contains(destination))
                {
                    var current = await ExtensionDirectory.Sha512Async(destination, cancellationToken);
                    if (string.Equals(current, item.File.Sha512, StringComparison.OrdinalIgnoreCase)) continue;
                    if (ExtensionConflicts.IsConfirmed(confirmations, targetName, current, item.File.Sha512))
                    {
                        replaced.Add(destination);
                        replacedPaths.Add(destination);
                        confirmedHashes[targetName] = current;
                    }
                    else
                    {
                        conflicts.Add(new(await DescribeAsync(server.Kind, plugin, destination, currentInstalled, cancellationToken),
                            current, Incoming(item), "same-file-name", item.File.Sha512));
                        declared.Add((Path.Combine(stage, item.File.FileName), destination, item));
                        continue;
                    }
                }
                // A held dependency's plan.Conflicts entry blocks the install; it is only inspected.
                if (!item.Held) activations.Add((Path.Combine(stage, item.File.FileName), destination, item));
                declared.Add((Path.Combine(stage, item.File.FileName), destination, item));
            }
            // A local build need not have a Modrinth fingerprint. The loader still identifies it by its declared id.
            if (plugin && declared.Count > 0)
            {
                // Plugin IDs declared by installed files that stay, each with the files declaring it.
                var installedIds = new Dictionary<string, List<ModFileDto>>(StringComparer.OrdinalIgnoreCase);
                var replacedNames = replaced.Concat(heldPaths).Select(Path.GetFileName).ToHashSet(StringComparer.Ordinal);
                foreach (var installedFile in await metadata.ListPluginsAsync(serverId, cancellationToken))
                {
                    if (replacedNames.Contains(installedFile.FileName)) continue;
                    foreach (var declaration in installedFile.Mods)
                        if (!string.IsNullOrWhiteSpace(declaration.Id))
                        {
                            if (!installedIds.TryGetValue(declaration.Id, out var files)) installedIds[declaration.Id] = files = [];
                            if (!files.Contains(installedFile)) files.Add(installedFile);
                        }
                }
                var incomingIds = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (var (source, destination, item) in declared)
                {
                    if (previewing && !File.Exists(source)) await DownloadAsync(item, cancellationToken);
                    var incoming = await metadata.ReadPluginFileAsync(source, cancellationToken, server.Kind == ServerKind.Velocity);
                    foreach (var declaration in incoming.Mods)
                    {
                        if (string.IsNullOrWhiteSpace(declaration.Id)) continue;
                        // Two selected files that declare one plugin cannot both be installed.
                        if (!incomingIds.TryAdd(declaration.Id, Path.GetFileName(destination)))
                            throw PanelProblems.Conflict("PLUGIN_ALREADY_INSTALLED",
                                $"Plugin '{declaration.Id}' is already provided by {incomingIds[declaration.Id]}.");
                        if (!installedIds.TryGetValue(declaration.Id, out var providers)) continue;
                        foreach (var provider in providers)
                        {
                            var path = ExtensionDirectory.Target(Resolver, root, folder, provider.FileName, velocity);
                            if (replacedPaths.Contains(path) || heldPaths.Contains(path)) continue;
                            var current = await ExtensionDirectory.Sha512Async(path, cancellationToken);
                            if (ExtensionConflicts.IsConfirmed(confirmations, provider.FileName, current, item.File.Sha512))
                            {
                                replaced.Add(path);
                                replacedPaths.Add(path);
                                confirmedHashes[provider.FileName] = current;
                            }
                            else
                                conflicts.Add(new(Side(provider, currentInstalled), current,
                                    new(Path.GetFileName(destination), declaration.Name ?? item.Version.Name,
                                        declaration.Version ?? item.Version.Number), "same-plugin-id", item.File.Sha512));
                        }
                    }
                }
            }
            var review = DescribePlan(server, running, version, file, selectedDependencies, requirements, currentInstalled, plan);
            if (preview is not null)
            {
                preview.Conflicts.AddRange(conflicts);
                preview.Plan = review;
                return;
            }
            VerifyReview(review);
            if (conflicts.Count > 0) throw ReplaceRequired(artifact, conflicts);
            if (activations.Count == 0 && replaced.Count == 0)
            {
                await Progress(95, $"The verified {artifact} and selected dependencies are already installed");
                return;
            }

            await Progress(80,
                replaced.Count > 0
                    ? $"Replacing the installed {artifact} with the verified version"
                    : selectedDependencies.Count == 0
                        ? $"Activating verified {artifact}"
                        : $"Activating verified {artifact} and selected dependencies");
            // Each replaced file must still hold the bytes it was indexed with. The journal verifies its
            // saved copy against this, so a change that kept the size and time is caught too.
            var expectedReplaced = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var path in replaced)
            {
                var name = Path.GetFileName(path);
                var hash = confirmedHashes.TryGetValue(name, out var confirmedHash)
                    ? confirmedHash
                    : update is not null && name.Equals(update.FileName, StringComparison.Ordinal)
                    ? update.Sha512
                    : currentInstalled.FirstOrDefault(x => x.FileName.Equals(name, StringComparison.Ordinal))?.Sha512;
                if (hash is null) throw UpdateChanged();
                expectedReplaced[name] = hash;
            }
            try
            {
                await ActivateAsync(serverId, jobId, db, server, root, folder, velocity, directory,
                    activations.Select(x => (x.Source, x.Destination, x.Item.File.Sha512)).ToList(), replaced,
                    expectedReplaced, cancellationToken);
            }
            catch (ExtensionContentChangedException changed)
            {
                // Nothing moved. Teach the index the real content so the next attempt plans from it.
                await index.RecordChangedAsync(serverId, folder, changed.FileName, changed.ActualSha512, CancellationToken.None);
                throw PanelProblems.Conflict("UPDATE_CHANGED",
                    $"{changed.FileName} changed on disk since the list was loaded. Refresh the list and try again.");
            }
            await index.RecordInstallAsync(
                serverId, folder, replaced.Select(Path.GetFileName).OfType<string>().ToList(),
                activations.Select(x => (x.Destination, x.Item.Version, x.Item.File)).ToList(),
                CancellationToken.None);

            var dependencyCount = activations.Count(x => !x.Item.Version.ProjectId.Equals(version.ProjectId, StringComparison.Ordinal));
            var dependencyMessage = selectedDependencies.Count == 0
                ? ""
                : $" with {dependencyCount} selected required {(dependencyCount == 1 ? "dependency" : "dependencies")}" +
                  (alreadyInstalledDependencyCount == 0
                      ? ""
                      : $" ({alreadyInstalledDependencyCount} already installed)");
            var previous = string.Join(", ", plan.ReplacedMain.Select(x => x.VersionNumber).Distinct(StringComparer.Ordinal));
            // Classified against every copy of the project the plan saw, exactly as the browser labels it.
            var change = Change(version, update is not null
                ? plan.ReplacedMain
                : currentInstalled.Where(x => x.ProjectId.Equals(version.ProjectId, StringComparison.Ordinal)).ToList());
            await console.LogInstallAsync(serverId, change switch
            {
                ReplacementKind.Reinstall => $"Reinstalled {version.Name} ({version.Number}) from Modrinth{dependencyMessage}.",
                ReplacementKind.Downgrade => $"Downgraded {version.Name} from {previous} to {version.Number} from Modrinth{dependencyMessage}.",
                ReplacementKind.Update => $"Updated {version.Name} from {previous} to {version.Number} from Modrinth{dependencyMessage}.",
                ReplacementKind.Replace => $"Replaced {version.Name} {previous} with {version.Number} from Modrinth{dependencyMessage}.",
                _ => $"Installed {version.Name} ({version.Number}) from Modrinth as a {artifact}{dependencyMessage}."
            });
            var title = char.ToUpperInvariant(artifact[0]) + artifact[1..];
            var completedLabel = change switch
            {
                ReplacementKind.Reinstall => $"{title} reinstalled",
                ReplacementKind.Downgrade => $"{title} downgraded to {version.Number}",
                ReplacementKind.Update => $"{title} updated to {version.Number}",
                ReplacementKind.Replace => $"{title} replaced with {version.Number}",
                _ => dependencyCount == 0
                    ? $"{title} installed"
                    : $"{title} and selected dependencies installed"
            };
            if (confirmedHashes.Count > 0)
                await console.LogInstallAsync(serverId,
                    $"Replaced {string.Join(", ", confirmedHashes.Keys.Order(StringComparer.Ordinal).Select(x => $"{folder}/{x}"))} as confirmed while installing {version.Name} ({version.Number}).");
            await Progress(95,
                server.RestartRequired
                    ? $"{completedLabel}; restart required"
                    : completedLabel);
        }
        finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
    }

    private static ExtensionReplacementFileDto Incoming(Installable item) =>
        new(item.File.FileName, item.Version.Name, item.Version.Number);

    private static ExtensionReplacementFileDto Side(ModFileDto file, IReadOnlyList<InstalledModrinthArtifact> installed)
    {
        var declaration = file.Mods.FirstOrDefault();
        var identity = installed.FirstOrDefault(x => x.FileName.Equals(file.FileName, StringComparison.Ordinal));
        return new(file.FileName, declaration?.Name ?? declaration?.Id, declaration?.Version ?? identity?.VersionNumber);
    }

    private async Task<ExtensionReplacementFileDto> DescribeAsync(
        ServerKind kind, bool plugin, string path, IReadOnlyList<InstalledModrinthArtifact> installed, CancellationToken cancellationToken)
    {
        var file = plugin
            ? await metadata.ReadPluginFileAsync(path, cancellationToken, kind == ServerKind.Velocity)
            : await metadata.ReadFileAsync(kind, path, cancellationToken);
        return Side(file with { FileName = Path.GetFileName(path) }, installed);
    }

    internal enum ReplacementKind { Install, Reinstall, Update, Downgrade, Replace }

    /// <summary>
    /// How the new version relates to the installed copies of its project. The browser uses the same
    /// rule (installAction in install-action.ts) so the button names what the job does: no copy is
    /// an install, only the same version a reinstall; otherwise the copies of other versions decide by
    /// release date. Newer than all of them is an update, older than all of them a downgrade. A tie, a
    /// mix of older and newer copies, or a missing date has no direction and is a plain replacement.
    /// So is another build of the same release number, such as the Paper build replacing the Spigot
    /// build of one release: neither is newer, whatever order they were published in.
    /// </summary>
    internal static ReplacementKind Change(ModrinthVersion version, IReadOnlyList<InstalledModrinthArtifact> installed)
    {
        if (installed.Count == 0) return ReplacementKind.Install;
        var others = installed.Where(x => !x.VersionId.Equals(version.Id, StringComparison.Ordinal)).ToList();
        if (others.Count == 0) return ReplacementKind.Reinstall;
        if (others.Any(x => x.VersionNumber.Equals(version.Number, StringComparison.Ordinal))) return ReplacementKind.Replace;
        if (others.Any(x => x.PublishedAt is null)) return ReplacementKind.Replace;
        var chosen = version.PublishedAt.ToUnixTimeMilliseconds();
        var dates = others.Select(x => x.PublishedAt!.Value.ToUnixTimeMilliseconds()).ToList();
        if (chosen > dates.Max()) return ReplacementKind.Update;
        if (chosen < dates.Min()) return ReplacementKind.Downgrade;
        return ReplacementKind.Replace;
    }

    private async Task ActivateAsync(
        Guid serverId, Guid jobId, StateDbContext db, ServerEntity server, string root, string folder,
        VelocitySecretScope? velocity, string directory,
        IReadOnlyList<(string Source, string Destination, string Sha512)> activations, IReadOnlyList<string> replaced,
        IReadOnlyDictionary<string, string> expectedReplaced, CancellationToken cancellationToken)
    {
        var journal = await ExtensionReplacement.BeginAsync(
            ExtensionReplacement.PathFor(paths.Staging, serverId, jobId), serverId, root, folder, velocity,
            activations.Select(x => (x.Destination, x.Sha512)).ToList(), replaced, cancellationToken, expectedReplaced);
        await ExecuteSwapAsync(stateFactory, permissions, db, server, directory, journal,
            activations.Select(x => (x.Source, x.Destination)).ToList(), replaced);
    }

    internal static async Task ExecuteSwapAsync(
        IDbContextFactory<StateDbContext> stateFactory, InstancePermissionService? permissions,
        StateDbContext db, ServerEntity server, string directory, ExtensionReplacement journal,
        IReadOnlyList<(string Source, string Destination)> activations, IReadOnlyList<string> replaced)
    {
        try
        {
            await SwapAsync(journal, activations, replaced,
                async moved =>
                {
                    server.RestartRequired |= server.State == ServerState.Running;
                    server.UpdatedAt = DateTimeOffset.UtcNow;
                    if (permissions is not null) await permissions.NormalizeMutationsAsync(server.Id, [directory, .. moved], CancellationToken.None);
                    await db.SaveChangesAsync(CancellationToken.None);
                },
                async restored =>
                {
                    if (permissions is not null) await permissions.NormalizeMutationsAsync(server.Id, restored, CancellationToken.None);
                });
        }
        catch (PanelException exception) when (exception.Code == "RECOVERY_REQUIRED")
        {
            await BlockForRecoveryAsync(stateFactory, server.Id, exception);
            throw;
        }
    }

    /// <summary>Blocks the server so nothing else changes the folder before an administrator repairs it.</summary>
    internal static async Task BlockForRecoveryAsync(
        IDbContextFactory<StateDbContext> stateFactory, Guid serverId, PanelException exception)
    {
        try
        {
            await using var blocking = await stateFactory.CreateDbContextAsync(CancellationToken.None);
            var reason = exception.Detail ?? exception.Title;
            await blocking.Servers.Where(x => x.Id == serverId).ExecuteUpdateAsync(x => x
                .SetProperty(p => p.RecoveryRequired, true)
                .SetProperty(p => p.RecoveryReason, reason)
                .SetProperty(p => p.State, ServerState.Error)
                .SetProperty(p => p.UpdatedAt, DateTimeOffset.UtcNow), CancellationToken.None);
        }
        catch { /* The preserved journal is recovered and reported at the next startup. */ }
    }

    /// <summary>
    /// Moves verified files in and replaced files out, then commits and records the commit in the
    /// journal. Any failure before the commit marker undoes the change from the journal: new files are
    /// removed and replaced files come back with their original contents. When that cannot finish,
    /// the journal and its saved copies stay and the failure says so.
    /// </summary>
    internal static async Task SwapAsync(
        ExtensionReplacement journal,
        IReadOnlyList<(string Source, string Destination)> activations,
        IReadOnlyList<string> replaced,
        Func<IReadOnlyList<string>, Task> commitAsync,
        Func<IReadOnlyList<string>, Task>? restoredAsync = null)
    {
        var replacedPaths = replaced.ToHashSet(StringComparer.Ordinal);
        var moved = new List<string>();
        try
        {
            foreach (var (source, destination) in activations)
            {
                moved.Add(destination);
                File.Move(source, destination, replacedPaths.Contains(destination));
            }
            foreach (var path in replaced.Where(x => !activations.Any(a => a.Destination.Equals(x, StringComparison.Ordinal))))
                File.Delete(path);
            await commitAsync(moved);
            // Without this marker, recovery undoes the replacement.
            journal.MarkCommitted();
        }
        catch (Exception failure)
        {
            IReadOnlyList<string> restored;
            try
            {
                restored = await journal.RollbackAsync(CancellationToken.None);
                if (restoredAsync is not null && restored.Count > 0) await restoredAsync(restored);
            }
            catch (Exception rollbackFailure)
            {
                throw new PanelException(500, "RECOVERY_REQUIRED",
                    "The replacement failed and the original files could not be fully restored.",
                    // The reason leads with the workflow's prefix so a successful recovery clears it.
                    $"{ExtensionReplacement.RecoveryReason(rollbackFailure)} The replacement failed first: {failure.Message}");
            }
            DiscardWhenPossible();
            throw;
        }
        // Committed: a journal left behind by a failed cleanup is finalized at startup.
        DiscardWhenPossible();

        void DiscardWhenPossible()
        {
            try { journal.Discard(); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
            {
                // Startup can finish cleanup without masking the result of the replacement.
            }
        }
    }
}
