import type { ScheduleFrequency, ScheduleWriteDto } from "@/lib/contracts"

type FrequencyFields = Pick<ScheduleWriteDto, "frequency" | "intervalMinutes" | "timeOfDay">

export function withFrequencyDefaults<T extends FrequencyFields>(
  schedule: T,
  frequency: ScheduleFrequency,
): T {
  const next = { ...schedule, frequency }
  if (frequency === "Interval" && next.intervalMinutes == null) next.intervalMinutes = 60
  if ((frequency === "Daily" || frequency === "Weekly") && !next.timeOfDay) next.timeOfDay = "04:00"
  return next
}
