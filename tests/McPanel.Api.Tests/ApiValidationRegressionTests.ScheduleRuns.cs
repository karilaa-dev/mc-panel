using McPanel.Api.Contracts;
using McPanel.Api.Data;
using McPanel.Api.Infrastructure;
using McPanel.Api.Services;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace McPanel.Api.Tests;

public sealed partial class ApiValidationRegressionTests
{
    [Fact]
    public async Task Schedule_early_run_consumes_one_occurrence_and_records_failed_and_skipped_steps()
    {
        var scheduler = _factory!.Services.GetRequiredService<SchedulerService>();
        var request = new SaveScheduleRequest("Sequence", "Daily", "UTC", true, null, null, "04:00", null, null,
            [new("Backup"), new("Command", "say private-marker"), new("Restart")]);
        var created = await scheduler.CreateAsync(_serverId, request, default);
        var expected = new RunScheduleRequest(created.NextRunAt, created.Revision);
        await scheduler.RunNowAsync(_serverId, created.Id, default, expected);
        await Assert.ThrowsAsync<PanelException>(() => scheduler.RunNowAsync(_serverId, created.Id, default, expected));
        var pending = Assert.Single(await scheduler.ListAsync(_serverId, default));
        Assert.True(pending.Pending);
        await scheduler.RunAsync(created.Id, pending.Revision!, default);
        var history = Assert.Single(await scheduler.HistoryAsync(_serverId, created.Id, default));
        Assert.Equal("Run early", history.Trigger);
        Assert.Equal(["Completed", "Failed", "Skipped"], history.Steps.Select(step => step.State));
        Assert.DoesNotContain("private-marker", history.Result);
        var finished = Assert.Single(await scheduler.ListAsync(_serverId, default));
        Assert.True(finished.NextRunAt > created.NextRunAt);
        Assert.False(finished.IsRunning);
        await Assert.ThrowsAsync<PanelException>(() => scheduler.RunNowAsync(_serverId, created.Id, default, expected));
    }

    [Fact]
    public async Task Schedule_edited_after_poll_cannot_be_claimed_with_the_previous_revision()
    {
        var scheduler = _factory!.Services.GetRequiredService<SchedulerService>();
        var request = new SaveScheduleRequest("Due", "Interval", "UTC", true, null, 10, null, null, null, [new("Backup")]);
        var created = await scheduler.CreateAsync(_serverId, request, default);
        await WithStateDbAsync(async db =>
        {
            await db.Schedules.Where(x => x.Id == created.Id).ExecuteUpdateAsync(u => u.SetProperty(s => s.NextRunAt, DateTimeOffset.UtcNow.AddMinutes(-1)));
        });
        var due = Assert.Single(await scheduler.ListAsync(_serverId, default));
        await scheduler.UpdateAsync(_serverId, created.Id, request with { Name = "Edited" }, default);
        var stale = await Assert.ThrowsAsync<PanelException>(() =>
            scheduler.DeleteAsync(_serverId, created.Id, default, due.Revision));
        Assert.Equal("SCHEDULE_CHANGED", stale.Code);
        Assert.Equal("Edited", Assert.Single(await scheduler.ListAsync(_serverId, default)).Name);
        await scheduler.RunAsync(created.Id, due.Revision!, default);
        Assert.Empty(await scheduler.HistoryAsync(_serverId, created.Id, default));
    }

    [Fact]
    public async Task Schedule_rejects_expired_enable_and_an_impossible_action_sequence()
    {
        var scheduler = _factory!.Services.GetRequiredService<SchedulerService>();
        var request = new SaveScheduleRequest("Future", "Once", "America/Los_Angeles", false, DateTimeOffset.UtcNow.AddDays(1).ToString("O"),
            null, null, null, null, [new("Start"), new("Update")]);
        await Assert.ThrowsAsync<PanelException>(() => scheduler.CreateAsync(_serverId, request, default));
        var created = await scheduler.CreateAsync(_serverId, request with { Actions = [new("Backup")] }, default);
        await WithStateDbAsync(async db =>
        {
            var past = System.Text.Json.JsonSerializer.Serialize(new { runAt = DateTimeOffset.UtcNow.AddDays(-1) });
            await db.Schedules.Where(x => x.Id == created.Id).ExecuteUpdateAsync(u => u.SetProperty(s => s.TriggerJson, past));
        });
        await Assert.ThrowsAsync<PanelException>(() => scheduler.ToggleAsync(_serverId, created.Id, true, default));
        Assert.True(Assert.Single(await scheduler.ListAsync(_serverId, default)).Expired);
    }
}
