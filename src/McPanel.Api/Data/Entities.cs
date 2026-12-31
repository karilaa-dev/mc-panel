using System.ComponentModel.DataAnnotations;

namespace McPanel.Api.Data;

public enum ServerKind { Vanilla, Paper, Fabric, Forge, NeoForge, CustomJar, Gate, Velocity, Calcite }
public enum LaunchMode { Jar, ArgumentFile, Native }
public enum ServerState { Installing, Stopped, Starting, Running, Stopping, BackingUp, Updating, Crashed, Error }
public enum JobState { Queued, Running, Completed, Failed, Interrupted, Canceled }
public enum GateMode { Lite, Classic }
public enum GateForwardingMode { Velocity, BungeeGuard, Legacy, None }

public sealed class AdminEntity
{
    public int Id { get; set; } = 1;
    [MaxLength(64)] public required string Username { get; set; }
    [MaxLength(1024)] public required string PasswordHash { get; set; }
    [MaxLength(64)] public string SessionStamp { get; set; } = Guid.NewGuid().ToString("N");
    public long LastConsoleSequence { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class ServerEntity
{
    public Guid Id { get; set; }
    [MaxLength(48)] public required string Name { get; set; }
    public ServerKind Kind { get; set; }
    [MaxLength(64)] public required string Version { get; set; }
    [MaxLength(64)] public string? DistributionBuild { get; set; }
    [MaxLength(64)] public string? LoaderVersion { get; set; }
    [MaxLength(64)] public string? InstallerVersion { get; set; }
    public LaunchMode LaunchMode { get; set; } = LaunchMode.Jar;
    [MaxLength(512)] public string LaunchTarget { get; set; } = "server.jar";
    public int RequiredJavaMajor { get; set; }
    public bool IsExperimental { get; set; }
    public ServerState State { get; set; } = ServerState.Installing;
    public bool RecoveryRequired { get; set; }
    public string? RecoveryReason { get; set; }

    public void RequireRecovery(string reason)
    {
        State = ServerState.Error;
        RecoveryRequired = true;
        RecoveryReason = reason;
    }

    public void ClearRecovery()
    {
        RecoveryRequired = false;
        RecoveryReason = null;
    }

    public int Port { get; set; } = 25565;
    [MaxLength(255)] public string? PublicHost { get; set; }
    public int? PublicPort { get; set; }
    [MaxLength(64)] public string AddressRevision { get; set; } = Guid.NewGuid().ToString("N");
    public int MemoryMb { get; set; } = 4096;
    public int InitialMemoryMb { get; set; } = 4096;
    // Legacy compatibility field: Minecraft uses MemoryMb for its JVM heap, not an OS cap.
    public int MemoryLimitMb { get; set; } = 4096;
    [MaxLength(64)] public required string JavaRuntimeId { get; set; }
    [MaxLength(2048)] public string JvmArguments { get; set; } = "";
    public bool UseAikarFlags { get; set; }
    public bool StartOnBoot { get; set; }
    public bool CrashRecovery { get; set; } = true;
    [MaxLength(64)] public string? IconRevision { get; set; }
    [MaxLength(256)] public string? ModpackName { get; set; }
    [MaxLength(128)] public string? ModpackVersion { get; set; }
    [MaxLength(64)] public string? ModrinthProjectId { get; set; }
    [MaxLength(64)] public string? ModrinthVersionId { get; set; }
    [MaxLength(32)] public string? ModpackSource { get; set; }
    // Normalized JSON list of paths server backups leave out (exports stay complete). See BackupExclusions.
    public string? BackupExclusionsJson { get; set; }
    public int? BackupTargetMinutes { get; set; }
    public int? BackupGraceMinutes { get; set; }
    public DateTimeOffset EulaAcceptedAt { get; set; }
    public bool RestartRequired { get; set; }
    public int CrashAttempts { get; set; }
    public int? ProcessId { get; set; }
    public DateTimeOffset? StartedAt { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class PanelSettingsEntity
{
    public int Id { get; set; } = 1;
    public bool KeepServersRunningOnPanelStop { get; set; } = true;
    [MaxLength(255)] public string? GlobalServerHost { get; set; }
    [MaxLength(64)] public string Revision { get; set; } = Guid.NewGuid().ToString("N");
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class GateSettingsEntity
{
    public Guid ServerId { get; set; }
    public GateMode Mode { get; set; } = GateMode.Lite;
    public Guid? DefaultBackendServerId { get; set; }
    public Guid? DefaultExternalBackendId { get; set; }
    public GateForwardingMode ClassicForwardingMode { get; set; } = GateForwardingMode.Velocity;
    public string? ClassicConfigJson { get; set; }
    public string? BackendHostnamesJson { get; set; }
    public int ApiPort { get; set; }
    [MaxLength(64)] public string Revision { get; set; } = Guid.NewGuid().ToString("N");
    public bool ConfigurationDirty { get; set; } = true;
    [MaxLength(4096)] public string? LastApplyError { get; set; }
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;

    public void QueueApply()
    {
        ConfigurationDirty = true;
        LastApplyError = null;
    }

    public void Applied()
    {
        ConfigurationDirty = false;
        LastApplyError = null;
    }

    public void ApplyFailed(string error)
    {
        ConfigurationDirty = true;
        LastApplyError = error[..Math.Min(4096, error.Length)];
    }
}

public sealed class GateBackendEntity
{
    public Guid GateServerId { get; set; }
    public Guid BackendServerId { get; set; }
}

public sealed class GateExternalBackendEntity
{
    public Guid Id { get; set; }
    public Guid GateServerId { get; set; }
    [MaxLength(64)] public required string Name { get; set; }
    [MaxLength(255)] public required string Host { get; set; }
    public int Port { get; set; } = 25565;
}

public sealed class JavaRuntimeEntity
{
    [Key, MaxLength(64)] public required string Id { get; set; }
    [MaxLength(4096)] public required string Path { get; set; }
    [MaxLength(128)] public required string Version { get; set; }
    public int Major { get; set; }
    [MaxLength(256)] public required string Vendor { get; set; }
    [MaxLength(64)] public required string Architecture { get; set; }
    public bool IsCustom { get; set; }
    public DateTimeOffset LastSeenAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class ExtensionBatchEntity
{
    public Guid Id { get; set; }
    public Guid ServerId { get; set; }
    public required string Folder { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public required string RequestHash { get; set; }
    public required string EntriesJson { get; set; }
}

public sealed class JobEntity
{
    public Guid Id { get; set; }
    [MaxLength(64)] public required string Type { get; set; }
    public Guid? ServerId { get; set; }
    [MaxLength(64)] public string? ClientRequestId { get; set; }
    public JobState State { get; set; } = JobState.Queued;
    public string? InputJson { get; set; }
    public Guid? RetryOf { get; set; }
    public Guid? ResultBackupId { get; set; }
    public string? ErrorCode { get; set; }
    public string? ReplacementsJson { get; set; }
    public bool CancellationRequested { get; set; }
    public int Progress { get; set; }
    [MaxLength(1024)] public string? Message { get; set; }
    [MaxLength(4096)] public string? Error { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
}

public sealed class BackupEntity
{
    public Guid Id { get; set; }
    public Guid ServerId { get; set; }
    [MaxLength(255)] public required string FileName { get; set; }
    public long Size { get; set; }
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    [MaxLength(64)] public string Reason { get; set; } = "Manual";
    [MaxLength(32)] public string State { get; set; } = "Completed";
    [MaxLength(8192)] public string? SoftwareMetadataJson { get; set; }
    // Normalized paths this capture left out; restoring it keeps the live content there. Null means complete.
    public string? ExcludedPathsJson { get; set; }
    public string? Sha256 { get; set; }
    public DateTimeOffset? VerifiedAt { get; set; }
    public bool Pinned { get; set; }
}

public sealed class IncidentEntity
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid? ServerId { get; set; }
    public required string Code { get; set; }
    public required string Message { get; set; }
    public DateTimeOffset OpenedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset? ResolvedAt { get; set; }
    public DateTimeOffset? NotifiedAt { get; set; }
    public DateTimeOffset? RecoveryNotifiedAt { get; set; }
    public int NoticeFailures { get; set; }
    public DateTimeOffset? NextNoticeAt { get; set; }
    public string? NoticeError { get; set; }
}

public sealed class AuditEventEntity
{
    public long Id { get; set; }
    public DateTimeOffset Timestamp { get; set; } = DateTimeOffset.UtcNow;
    public required string Actor { get; set; }
    public required string Action { get; set; }
    public required string Target { get; set; }
    public required string Outcome { get; set; }
    public string? CorrelationId { get; set; }
    public string? RemoteAddress { get; set; }
}

public sealed class ScheduleRunEntity
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ScheduleId { get; set; }
    public Guid ServerId { get; set; }
    public DateTimeOffset StartedAt { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset? FinishedAt { get; set; }
    public required string Result { get; set; }
}

public sealed class RecoveryPointEntity
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public DateTimeOffset CreatedAt { get; set; } = DateTimeOffset.UtcNow;
    public required string FileName { get; set; }
    public required string Sha256 { get; set; }
    public long Size { get; set; }
    public DateTimeOffset? ReplicatedAt { get; set; }
    public DateTimeOffset? VerifiedAt { get; set; }
    public string? Error { get; set; }
}

public sealed class ScheduleEntity
{
    public Guid Id { get; set; }
    public Guid ServerId { get; set; }
    [MaxLength(96)] public required string Name { get; set; }
    [MaxLength(32)] public required string Frequency { get; set; }
    [MaxLength(128)] public string TimeZone { get; set; } = "UTC";
    public bool Enabled { get; set; } = true;
    public string TriggerJson { get; set; } = "{}";
    public string ActionsJson { get; set; } = "[]";
    public DateTimeOffset? NextRunAt { get; set; }
    public DateTimeOffset? LastRunAt { get; set; }
    [MaxLength(1024)] public string? LastResult { get; set; }
    public bool IsRunning { get; set; }
}

public sealed class PlayerEntity
{
    public long Id { get; set; }
    public Guid ServerId { get; set; }
    [MaxLength(64)] public required string Name { get; set; }
    [MaxLength(64)] public string? Uuid { get; set; }
    public bool Online { get; set; }
    public bool Whitelisted { get; set; }
    public bool Operator { get; set; }
    public bool Banned { get; set; }
    public DateTimeOffset LastSeenAt { get; set; } = DateTimeOffset.UtcNow;
}

/// <summary>
/// The durable index of one top-level JAR in a server's mods/ or plugins/ folder. The file's
/// size, modification time and SHA-512 decide whether a cached Modrinth identity still applies.
/// </summary>
public sealed class ExtensionFileEntity
{
    public Guid ServerId { get; set; }
    [MaxLength(16)] public required string Folder { get; set; }
    [MaxLength(255)] public required string FileName { get; set; }
    public long Size { get; set; }
    public DateTimeOffset ModifiedAt { get; set; }
    [MaxLength(128)] public required string Sha512 { get; set; }
    public DateTimeOffset IndexedAt { get; set; } = DateTimeOffset.UtcNow;
    /// <summary>Null until Modrinth has been asked about this content. A null project afterward means unlisted.</summary>
    public DateTimeOffset? IdentifiedAt { get; set; }
    [MaxLength(64)] public string? ProjectId { get; set; }
    [MaxLength(64)] public string? VersionId { get; set; }
    [MaxLength(128)] public string? VersionNumber { get; set; }
    [MaxLength(16)] public string? VersionType { get; set; }
    public DateTimeOffset? VersionPublishedAt { get; set; }
    public DateTimeOffset? CheckedAt { get; set; }
    /// <summary>The loader and Minecraft version the last check filtered by. A result for other software is ignored.</summary>
    [MaxLength(160)] public string? CheckedFor { get; set; }
    [MaxLength(64)] public string? LatestVersionId { get; set; }
    [MaxLength(128)] public string? LatestVersionNumber { get; set; }
    [MaxLength(256)] public string? LatestVersionName { get; set; }
    public DateTimeOffset? LatestPublishedAt { get; set; }
    /// <summary>The newest available version the administrator has already been shown.</summary>
    [MaxLength(64)] public string? SeenVersionId { get; set; }
    /// <summary>The Modrinth project's icon. Null with a ProjectCheckedAt means the project has none.</summary>
    [MaxLength(512)] public string? ProjectIconUrl { get; set; }
    /// <summary>When the project's details were last read from Modrinth; null until then.</summary>
    public DateTimeOffset? ProjectCheckedAt { get; set; }
}

public sealed class ConsoleLineEntity
{
    public long Sequence { get; set; }
    public Guid ServerId { get; set; }
    public DateTimeOffset Timestamp { get; set; } = DateTimeOffset.UtcNow;
    [MaxLength(16)] public required string Stream { get; set; }
    [MaxLength(16)] public required string Level { get; set; }
    [MaxLength(16_384)] public required string Text { get; set; }
}
