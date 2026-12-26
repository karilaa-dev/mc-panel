using System.Globalization;
using McPanel.Api.Contracts;
using McPanel.Api.Infrastructure;

namespace McPanel.Api.Services;

public static class ScheduleCalculator
{
    internal static TimeZoneInfo Zone(string timeZoneId)
    {
        if (string.IsNullOrWhiteSpace(timeZoneId) || timeZoneId.Length > 128 || timeZoneId.Any(char.IsControl))
            throw PanelProblems.Validation("Choose a valid schedule time zone.");
        try { return TimeZoneInfo.FindSystemTimeZoneById(timeZoneId); }
        catch (Exception error) when (error is TimeZoneNotFoundException or InvalidTimeZoneException or ArgumentException)
        { throw PanelProblems.Validation("The schedule time zone is unknown on this host."); }
    }

    private static readonly string[] LocalFormats = ["yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF"];
    private static readonly string[] OffsetFormats = LocalFormats.Select(text => text + "zzz").ToArray();

    private static DateTimeOffset[] Resolve(string? text, TimeZoneInfo zone)
    {
        if (string.IsNullOrWhiteSpace(text)) throw PanelProblems.Validation("Choose a date and time for this run.");
        if (DateTime.TryParseExact(text, LocalFormats, CultureInfo.InvariantCulture, DateTimeStyles.None, out var wall))
        {
            if (zone.IsInvalidTime(wall)) throw PanelProblems.Validation("This local time does not exist because the clocks move forward. Choose a different time.");
            return Instants(wall, zone);
        }
        // Older clients can still supply an explicitly offset instant.
        var instant = text.EndsWith('Z') ? text[..^1] + "+00:00" : text;
        if (DateTimeOffset.TryParseExact(instant, OffsetFormats, CultureInfo.InvariantCulture, DateTimeStyles.None, out var value))
            return [TimeZoneInfo.ConvertTime(value, zone)];
        throw PanelProblems.Validation("Enter a valid one-time date and time.");
    }

    private static DateTimeOffset[] Instants(DateTime local, TimeZoneInfo zone)
    {
        var offsets = zone.IsAmbiguousTime(local) ? zone.GetAmbiguousTimeOffsets(local) : [zone.GetUtcOffset(local)];
        try { return offsets.Select(offset => new DateTimeOffset(local, offset)).Order().ToArray(); }
        catch (ArgumentOutOfRangeException) { throw PanelProblems.Validation("This date is outside the supported range."); }
    }

    public static (ScheduleTrigger Trigger, SchedulePreviewDto Preview) ResolveTiming(ScheduleTimingRequest request, DateTimeOffset now)
    {
        if (string.IsNullOrWhiteSpace(request.Frequency)) throw PanelProblems.Validation("Choose a schedule frequency.");
        var zone = Zone(request.TimeZone);
        var kind = request.Frequency.Trim().ToLowerInvariant();
        DateTimeOffset? at = null;
        int[] choices = [];
        if (kind == "once")
        {
            var times = Resolve(request.RunAt, zone);
            if (times.Length > 1)
            {
                choices = times.Select(x => (int)x.Offset.TotalMinutes).ToArray();
                if (request.UtcOffsetMinutes is not { } offset || !choices.Contains(offset))
                    return (new(null, null, null, null, null), new([], choices));
                at = times.Single(x => (int)x.Offset.TotalMinutes == offset);
            }
            else at = times[0];
        }
        var trigger = new ScheduleTrigger(at, request.IntervalMinutes, request.TimeOfDay, request.DaysOfWeek, request.Cron);
        List<DateTimeOffset> preview = [];
        for (var i = 0; i < (kind == "once" ? 1 : 3); i++)
        {
            var next = Next(kind, trigger, request.TimeZone, now);
            if (next is null) throw PanelProblems.Validation(kind == "once"
                ? "A one-time schedule must be in the future."
                : "No future run is possible. Check the date, weekday and time.");
            now = next.Value;
            preview.Add(TimeZoneInfo.ConvertTime(now, zone));
        }
        return (trigger, new(preview.ToArray(), choices));
    }

    public static DateTimeOffset? Next(string frequency, ScheduleTrigger trigger, string timeZoneId, DateTimeOffset after)
    {
        var kind = frequency.Trim().ToLowerInvariant();
        var zone = Zone(timeZoneId);
        if (kind == "once") return trigger.RunAt > after ? trigger.RunAt : null;
        if (kind == "interval")
        {
            var minutes = trigger.IntervalMinutes.GetValueOrDefault();
            if (minutes is < 1 or > 525_600) throw PanelProblems.Validation("Interval must be between 1 and 525600 minutes.");
            return after.AddMinutes(minutes);
        }
        if (kind is not ("cron" or "daily" or "weekly")) throw PanelProblems.Validation("Choose Once, Interval, Daily, Weekly or Cron.");
        if (kind == "weekly" && (trigger.DaysOfWeek is not { Count: > 0 and <= 7 } days || days.Any(d => d is < 0 or > 6)))
            throw PanelProblems.Validation("A weekly schedule must select at least one valid day.");
        var cron = kind == "cron" ? ParseCron(trigger.Cron) : null;
        TimeOnly time = default;
        if (cron is null && !TimeOnly.TryParseExact(trigger.TimeOfDay, ["HH:mm", "H:mm"], CultureInfo.InvariantCulture, DateTimeStyles.None, out time))
            throw PanelProblems.Validation("Time of day must use HH:mm.");
        int[] hours = cron?.Hours ?? [time.Hour], minutesOfHour = cron?.Minutes ?? [time.Minute];
        var date = TimeZoneInfo.ConvertTime(after, zone).Date;
        // A Gregorian cycle covers leap days and every combination of date and weekday.
        // Enumerate matching calendar days, and compare actual instants through clock changes.
        var limit = Math.Min(146097, (DateTime.MaxValue.Date - date).Days);
        for (var day = 0; day <= limit; day++)
        {
            var localDay = date.AddDays(day);
            if (kind == "weekly" && !trigger.DaysOfWeek!.Contains((int)localDay.DayOfWeek)) continue;
            if (cron is not null && (!cron.Days.Contains(localDay.Day) || !cron.Months.Contains(localDay.Month)
                || !cron.Weekdays.Contains((int)localDay.DayOfWeek))) continue;
            DateTimeOffset? first = null;
            foreach (var hour in hours)
                foreach (var minute in minutesOfHour)
                {
                    var local = localDay.AddHours(hour).AddMinutes(minute);
                    if (zone.IsInvalidTime(local)) continue;
                    foreach (var instant in Instants(local, zone))
                        if (instant > after && (first is null || instant < first)) first = instant;
                    // Only a repeated time can be followed by a later wall time that is earlier in UTC.
                    if (first.HasValue && !zone.IsAmbiguousTime(local)) return first.Value.ToUniversalTime();
                }
            if (first.HasValue) return first.Value.ToUniversalTime();
        }
        return null;
    }

    private sealed record Cron(int[] Minutes, int[] Hours, int[] Days, int[] Months, int[] Weekdays);

    private static Cron ParseCron(string? expression)
    {
        if (expression is null || expression.Length > 256 || expression.Any(char.IsControl))
            throw PanelProblems.Validation("Cron must contain five fields of up to 256 characters in total.");
        var fields = expression.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length != 5) throw PanelProblems.Validation("Cron needs minute, hour, day, month and weekday fields.");
        return new(Field(fields[0], "minute", 0, 59), Field(fields[1], "hour", 0, 23), Field(fields[2], "day", 1, 31),
            Field(fields[3], "month", 1, 12), Field(fields[4], "weekday", 0, 7, true));
    }

    private static int[] Field(string field, string name, int minimum, int maximum, bool sunday = false)
    {
        static bool Number(string text, out int value) => int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value);
        SortedSet<int> result = [];
        foreach (var part in field.Split(','))
        {
            var stepParts = part.Split('/');
            var step = 1;
            if (stepParts.Length > 2 || stepParts.Length == 2 && (!Number(stepParts[1], out step) || step < 1 || step > (sunday ? 7 : maximum - minimum + 1)))
                throw PanelProblems.Validation($"Cron {name} step must be one positive integer in range.");
            var range = stepParts[0].Split('-');
            int start = minimum, end = maximum;
            if (stepParts[0] == "*")
            {
                if (sunday) end = 6;
            }
            else
            {
                if (range.Length > 2 || !Number(range[0], out start) || range.Length == 2 && !Number(range[1], out end))
                    throw PanelProblems.Validation($"Cron {name} value or range is invalid.");
                if (range.Length == 1 && stepParts.Length == 1) end = start;
                if (start < minimum || end > maximum || end < start) throw PanelProblems.Validation($"Cron {name} is outside its allowed range.");
            }
            for (var value = start; value <= end; value += step) result.Add(sunday && value == 7 ? 0 : value);
        }
        return result.ToArray();
    }
}
