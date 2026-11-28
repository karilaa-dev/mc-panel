using System.Text.Json;
using System.Text.Json.Nodes;
using McPanel.Api.Configuration;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    private const int BackupPort = 32_123;
    private const int SwitchedPort = 32_200;

    [Fact]
    public async Task Velocity_restore_returns_the_listener_port_to_the_backed_up_value()
    {
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        var backup = await BackUpVelocityThenSwitchPortAsync(backups);

        await backups.RestoreAsync(_serverId, backup.Id, Guid.NewGuid(), default);

        Assert.Equal(BackupPort, (await ReadServerAsync()).Port);
        Assert.Equal(BackupPort, VelocityToml.BindPort(await File.ReadAllTextAsync(VelocityConfigPath())));
        // The mandatory safety backup records the port it was taken at, so undoing the restore works too.
        var safety = await ReadBackupAsync(x => x.Reason == "Pre-restore safety");
        Assert.Equal(SwitchedPort, ReadSnapshot(safety).VelocityPort);
    }

    [Fact]
    public async Task Velocity_restore_rejects_a_port_now_used_by_another_server_without_changing_anything()
    {
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        var backup = await BackUpVelocityThenSwitchPortAsync(backups);
        await using (var db = await CreateStateAsync())
        {
            db.Servers.Add(new ServerEntity
            {
                Id = Guid.NewGuid(), Name = "Port Holder", Kind = ServerKind.Paper, Version = "1.20.4",
                State = ServerState.Stopped, Port = BackupPort, MemoryMb = PanelOptions.MinimumServerMemoryMb,
                InitialMemoryMb = PanelOptions.MinimumServerMemoryMb, MemoryLimitMb = PanelOptions.MinimumServerMemoryMb,
                JavaRuntimeId = JavaId
            });
            await db.SaveChangesAsync();
        }

        var exception = await Assert.ThrowsAsync<PanelException>(
            () => backups.RestoreAsync(_serverId, backup.Id, Guid.NewGuid(), default));

        Assert.Equal("PORT_IN_USE", exception.Code);
        Assert.Equal(SwitchedPort, (await ReadServerAsync()).Port);
        Assert.Equal(SwitchedPort, VelocityToml.BindPort(await File.ReadAllTextAsync(VelocityConfigPath())));
        await using var state = await CreateStateAsync();
        var stored = await state.Backups.AsNoTracking().SingleAsync(x => x.ServerId == _serverId);
        Assert.Equal(backup.Id, stored.Id);
        Assert.False(stored.Pinned);
        Assert.Empty(Directory.EnumerateFileSystemEntries(_paths!.Staging, "backup-restore-*"));
    }

    [Fact]
    public async Task Velocity_restore_of_a_snapshot_without_a_port_keeps_the_current_port()
    {
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        var backup = await BackUpVelocityThenSwitchPortAsync(backups);
        await using (var db = await CreateStateAsync())
        {
            var entity = await db.Backups.SingleAsync(x => x.Id == backup.Id);
            var legacy = JsonNode.Parse(entity.SoftwareMetadataJson!)!.AsObject();
            Assert.True(legacy.Remove("velocityPort"));
            entity.SoftwareMetadataJson = legacy.ToJsonString();
            await db.SaveChangesAsync();
        }

        await backups.RestoreAsync(_serverId, backup.Id, Guid.NewGuid(), default);

        Assert.Equal(SwitchedPort, (await ReadServerAsync()).Port);
    }

    [Theory]
    [InlineData(false, SwitchedPort)]
    [InlineData(true, BackupPort)]
    public async Task Velocity_restore_recovery_applies_the_journaled_port(bool commitRecorded, int expectedPort)
    {
        await ConvertToVelocityAsync(SwitchedPort);
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        var original = SoftwareActivationService.SoftwareMetadataSnapshot.Capture(await ReadServerAsync());
        var target = original with { VelocityPort = BackupPort };
        var transaction = new BackupService.RestoreTransaction(
            _paths!, Guid.NewGuid(), _serverId, original, target, false, false);
        Directory.CreateDirectory(transaction.Stage);
        await File.WriteAllBytesAsync(Path.Combine(transaction.Stage, "server.jar"), []);
        transaction.Activate();
        await using (var db = await CreateStateAsync())
        {
            target.Restore(await db.Servers.SingleAsync(x => x.Id == _serverId));
            await db.SaveChangesAsync();
            if (commitRecorded) transaction.MarkCommitted();
            // Recovery reads the journal back from disk, so this also covers its serialization.
            await backups.RecoverInterruptedRestoresAsync(db, CancellationToken.None);
        }

        Assert.Equal(expectedPort, (await ReadServerAsync()).Port);
        Assert.Empty(Directory.EnumerateFiles(_paths!.Staging, "backup-restore-*.json"));
    }

    [Fact]
    public async Task Non_velocity_snapshots_carry_no_port_and_restore_leaves_the_port_alone()
    {
        var backups = _factory!.Services.GetRequiredService<BackupService>();
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Paper port test", default);
        var backup = await ReadBackupAsync(_ => true);
        Assert.DoesNotContain("velocityPort", backup.SoftwareMetadataJson, StringComparison.OrdinalIgnoreCase);
        await using (var db = await CreateStateAsync())
        {
            (await db.Servers.SingleAsync(x => x.Id == _serverId)).Port = SwitchedPort;
            await db.SaveChangesAsync();
        }

        await backups.RestoreAsync(_serverId, backup.Id, Guid.NewGuid(), default);

        Assert.Equal(SwitchedPort, (await ReadServerAsync()).Port);
    }

    private async Task<BackupEntity> BackUpVelocityThenSwitchPortAsync(BackupService backups)
    {
        await ConvertToVelocityAsync(BackupPort);
        await backups.CreateAsync(_serverId, Guid.NewGuid(), "Velocity port test", default);
        var backup = await ReadBackupAsync(_ => true);
        Assert.Equal(BackupPort, ReadSnapshot(backup).VelocityPort);
        await ConvertToVelocityAsync(SwitchedPort);
        return backup;
    }

    private async Task ConvertToVelocityAsync(int port)
    {
        await using (var db = await CreateStateAsync())
        {
            var server = await db.Servers.SingleAsync(x => x.Id == _serverId);
            server.Kind = ServerKind.Velocity;
            server.Version = "3.4.0-SNAPSHOT";
            server.Port = port;
            await db.SaveChangesAsync();
        }
        await File.WriteAllTextAsync(VelocityConfigPath(), $"bind = \"0.0.0.0:{port}\"\n");
    }

    private string VelocityConfigPath() => Path.Combine(_paths!.Instance(_serverId), VelocityToml.FileName);

    private async Task<StateDbContext> CreateStateAsync() =>
        await _factory!.Services.GetRequiredService<IDbContextFactory<StateDbContext>>().CreateDbContextAsync();

    private async Task<BackupEntity> ReadBackupAsync(System.Linq.Expressions.Expression<Func<BackupEntity, bool>> predicate)
    {
        await using var db = await CreateStateAsync();
        return await db.Backups.AsNoTracking().Where(x => x.ServerId == _serverId).SingleAsync(predicate);
    }

    private static SoftwareActivationService.SoftwareMetadataSnapshot ReadSnapshot(BackupEntity backup) =>
        JsonSerializer.Deserialize<SoftwareActivationService.SoftwareMetadataSnapshot>(
            backup.SoftwareMetadataJson!, new JsonSerializerOptions(JsonSerializerDefaults.Web)
            { Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() } })!;
}
