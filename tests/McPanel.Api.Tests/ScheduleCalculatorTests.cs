using McPanel.Api.Services;

namespace McPanel.Api.Tests;

public sealed class ScheduleCalculatorTests
{
    private static readonly DateTimeOffset Reference = new(2026, 12, 25, 0, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Once_interprets_a_browser_wall_time_in_the_schedule_zone()
    {
        var result = ScheduleCalculator.ResolveTiming(new("Once", "America/Los_Angeles", "2027-01-05T04:00", null, null, null, null), Reference);
        Assert.Equal(new DateTimeOffset(2027, 1, 5, 12, 0, 0, TimeSpan.Zero), result.Trigger.RunAt);
        Assert.Equal(TimeSpan.FromHours(-8), Assert.Single(result.Preview.Occurrences).Offset);
        Assert.Equal(4, result.Preview.Occurrences[0].Hour);
    }

    [Fact]
    public void Missing_hours_are_rejected_and_repeated_hours_require_a_choice()
    {
        var request = new McPanel.Api.Contracts.ScheduleTimingRequest("Once", "America/Los_Angeles", "2027-03-14T02:30", null, null, null, null);
        Assert.Throws<McPanel.Api.Infrastructure.PanelException>(() => ScheduleCalculator.ResolveTiming(request, Reference));
        request = request with { RunAt = "2027-11-07T01:30" };
        var choice = ScheduleCalculator.ResolveTiming(request, Reference).Preview;
        Assert.Equal([-420, -480], choice.OffsetChoices);
        Assert.Empty(choice.Occurrences);
        var first = ScheduleCalculator.ResolveTiming(request with { UtcOffsetMinutes = -420 }, Reference).Trigger.RunAt;
        var last = ScheduleCalculator.ResolveTiming(request with { UtcOffsetMinutes = -480 }, Reference).Trigger.RunAt;
        Assert.Equal(TimeSpan.FromHours(1), last - first);
    }

    [Theory]
    [InlineData("*/abc * * * *")]
    [InlineData("*/ * * * *")]
    [InlineData("*/1/2 * * * *")]
    [InlineData("*/0 * * * *")]
    [InlineData("*/-1 * * * *")]
    [InlineData("*/+2 * * * *")]
    public void Rejects_malformed_steps(string cron) =>
        Assert.Throws<McPanel.Api.Infrastructure.PanelException>(() => ScheduleCalculator.Next("Cron", new(null, null, null, null, cron), "UTC", Reference));

    [Fact]
    public void Calendar_search_handles_rare_and_impossible_dates()
    {
        var preview = ScheduleCalculator.ResolveTiming(new("Cron", "UTC", null, null, null, null, "0 0 29 2 *"), Reference).Preview;
        Assert.Equal([2028, 2032, 2036], preview.Occurrences.Select(x => x.Year));
        Assert.Null(ScheduleCalculator.Next("Cron", new(null, null, null, null, "0 0 31 2 *"), "UTC", Reference));
        Assert.Throws<McPanel.Api.Infrastructure.PanelException>(() => ScheduleCalculator.ResolveTiming(new("Cron", "UTC", null, null, null, null, "0 0 31 2 *"), Reference));
    }

    [Fact]
    public void Interval_skips_three_missed_occurrences_and_keeps_the_clock_anchor()
    {
        var scheduled = new McPanel.Api.Data.ScheduleEntity { Name = "interval", Frequency = "Interval" };
        var advanced = SchedulerService.Advance(scheduled, new(null, 5, null, null, null), Reference, Reference.AddMinutes(16));
        Assert.Equal(Reference.AddMinutes(20), advanced);
    }

    [Fact]
    public void Daily_uses_requested_timezone()
    {
        var after = new DateTimeOffset(2026, 1, 5, 12, 0, 0, TimeSpan.Zero);
        var next = ScheduleCalculator.Next("Daily", new ScheduleTrigger(null, null, "08:30", null, null), "America/New_York", after);
        Assert.Equal(new DateTimeOffset(2026, 1, 5, 13, 30, 0, TimeSpan.Zero), next);
    }

    [Fact]
    public void Weekly_honors_day_selection()
    {
        var after = new DateTimeOffset(2026, 1, 5, 12, 0, 0, TimeSpan.Zero); // Monday
        var next = ScheduleCalculator.Next("Weekly", new ScheduleTrigger(null, null, "09:00", [(int)DayOfWeek.Wednesday], null), "UTC", after);
        Assert.Equal(new DateTimeOffset(2026, 1, 7, 9, 0, 0, TimeSpan.Zero), next);
    }

    [Fact]
    public void Cron_supports_lists_ranges_and_steps()
    {
        var after = new DateTimeOffset(2026, 1, 5, 12, 1, 0, TimeSpan.Zero);
        var next = ScheduleCalculator.Next("Cron", new ScheduleTrigger(null, null, null, null, "*/15 12 * * 1-5"), "UTC", after);
        Assert.Equal(new DateTimeOffset(2026, 1, 5, 12, 15, 0, TimeSpan.Zero), next);
    }

    [Fact]
    public void Once_does_not_replay_past_time()
    {
        var now = DateTimeOffset.UtcNow;
        Assert.Null(ScheduleCalculator.Next("Once", new ScheduleTrigger(now.AddMinutes(-1), null, null, null, null), "UTC", now));
    }
}
