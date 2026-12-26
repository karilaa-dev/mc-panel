using System.Net;
using System.Text.Json;
using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    [Fact]
    public async Task Velocity_runtime_reports_no_aikar_flags_and_clears_a_stored_flag()
    {
        await ConvertToVelocityAsync(BackupPort);
        await using (var db = await CreateStateAsync())
        {
            var stored = await db.Servers.SingleAsync(x => x.Id == _serverId);
            stored.UseAikarFlags = true;
            await db.SaveChangesAsync();
        }

        using (var read = await _client!.GetAsync($"/api/v1/servers/{_serverId}/runtime"))
        {
            Assert.Equal(HttpStatusCode.OK, read.StatusCode);
            using var body = JsonDocument.Parse(await read.Content.ReadAsStringAsync());
            Assert.False(body.RootElement.GetProperty("useAikarFlags").GetBoolean());
        }

        var runtime = JsonSerializer.Serialize(new
        {
            initialMemoryMb = 512, maximumMemoryMb = 1024, totalMemoryMb = 1024, javaRuntimeId = JavaId,
            jvmArguments = "-Dproxy=true", useAikarFlags = true, startOnBoot = false, crashRecovery = true
        });
        using (var saved = await SendJsonAsync(HttpMethod.Put, $"/api/v1/servers/{_serverId}/runtime", runtime))
        {
            Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
            using var body = JsonDocument.Parse(await saved.Content.ReadAsStringAsync());
            Assert.False(body.RootElement.GetProperty("useAikarFlags").GetBoolean());
        }
        var server = await ReadServerAsync();
        Assert.False(server.UseAikarFlags);
        Assert.Equal(1024, server.MemoryMb);
        Assert.Equal("-Dproxy=true", server.JvmArguments);
    }

    [Fact]
    public void Velocity_launch_ignores_a_stored_aikar_flag_and_keeps_heap_and_custom_arguments()
    {
        var server = new ServerEntity
        {
            Id = Guid.NewGuid(), Name = "Proxy", Kind = ServerKind.Velocity, Version = "3.4.0",
            JavaRuntimeId = "java", InitialMemoryMb = 512, MemoryMb = 512, Port = 25577,
            UseAikarFlags = true, JvmArguments = "-Dproxy=true", LaunchTarget = "server.jar"
        };
        var arguments = ProcessSupervisor.BuildStartInfo(server, "/usr/bin/java", "/tmp").ArgumentList.ToList();

        Assert.False(ProcessSupervisor.UsesAikarFlags(server));
        Assert.DoesNotContain(arguments, ProcessSupervisor.AikarFlags.Contains);
        Assert.Equal(["-Xms512M", "-Xmx512M", "-Dproxy=true", "-jar", "server.jar", "--port", "25577"], arguments);
        server.Kind = ServerKind.Paper;
        Assert.True(ProcessSupervisor.UsesAikarFlags(server));
    }

    [Fact]
    public void Velocity_backup_progress_names_proxy_files_instead_of_world_saves()
    {
        var proxy = BackupService.ProgressText(ServerKind.Velocity);
        Assert.Equal("Copying proxy files", proxy.Staging);
        Assert.Equal("Compressing proxy snapshot", proxy.Compressing);
        Assert.DoesNotContain("save", proxy.Staging + proxy.Compressing, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("Compressing snapshot after saves resumed", BackupService.ProgressText(ServerKind.Paper).Compressing);
    }

    [Fact]
    public async Task Velocity_is_exempt_from_hourly_backup_alerts_but_still_reports_failed_backups()
    {
        var monitor = _factory!.Services.GetRequiredService<OperationsMonitor>();
        var paperId = Guid.NewGuid();
        await ConvertToVelocityAsync(BackupPort);
        await using (var db = await CreateStateAsync())
        {
            db.Servers.Add(new ServerEntity
            {
                Id = paperId, Name = "Hourly Paper", CreatedAt = DateTimeOffset.UtcNow.AddHours(-2), Kind = ServerKind.Paper, Version = "1.20.4", State = ServerState.Stopped,
                Port = SwitchedPort, MemoryMb = 512, InitialMemoryMb = 512, MemoryLimitMb = 512, JavaRuntimeId = JavaId
            });
            db.Jobs.Add(new JobEntity { Id = Guid.NewGuid(), Type = "Backup", ServerId = _serverId, State = JobState.Failed, Error = "Disk full" });
            await db.SaveChangesAsync();
        }
        await monitor.SetIncidentAsync("BACKUP_OVERDUE", _serverId, "Stale proxy alert", true, default);

        await monitor.InspectAsync(default);

        await using var state = await CreateStateAsync();
        Assert.False(await state.Incidents.AnyAsync(x => x.Code == "BACKUP_OVERDUE" && x.ServerId == _serverId && x.ResolvedAt == null));
        Assert.True(await state.Incidents.AnyAsync(x => x.Code == "BACKUP_OVERDUE" && x.ServerId == paperId && x.ResolvedAt == null));
        Assert.True(await state.Incidents.AnyAsync(x => x.Code == "BACKUP_FAILED" && x.ServerId == _serverId && x.ResolvedAt == null));
    }

    [Fact]
    public async Task Velocity_schedule_with_an_old_inventory_step_reports_why_it_cannot_run()
    {
        var scheduler = _factory!.Services.GetRequiredService<SchedulerService>();
        var request = new SaveScheduleRequest(
            "Old inventory", "Daily", "UTC", true, null, null, "04:00", null, null,
            [new ScheduleActionDto("InventoryBackup", null)]);
        var schedule = await scheduler.CreateAsync(_serverId, request, default);
        await ConvertToVelocityAsync(BackupPort);
        await scheduler.UpdateAsync(_serverId, schedule.Id, request with { Name = "Legacy step" }, default);
        var error = await Assert.ThrowsAsync<McPanel.Api.Infrastructure.PanelException>(() => scheduler.CreateAsync(_serverId, request, default));
        Assert.Equal("ACTION_UNAVAILABLE", error.Code);
        await Assert.ThrowsAsync<McPanel.Api.Infrastructure.PanelException>(() => scheduler.UpdateAsync(_serverId, schedule.Id,
            request with { Actions = [new("InventoryBackup"), new("InventoryBackup")] }, default));
        await scheduler.RunNowAsync(_serverId,schedule.Id,default);
        var pending=Assert.Single(await scheduler.ListAsync(_serverId,default));
        await scheduler.RunAsync(schedule.Id,pending.Revision!,default);

        await using var state = await CreateStateAsync();
        var stored = await state.Schedules.AsNoTracking().SingleAsync(x => x.Id == schedule.Id);
        Assert.StartsWith("Failed: Velocity proxies keep no player inventories.", stored.LastResult);
        Assert.Contains("\"InventoryBackup\"", stored.ActionsJson);
    }
}
