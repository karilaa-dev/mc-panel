import type { ScheduleActionDto, ScheduleTiming } from "./contracts"

// Keep trigger-only preview requests out of the command and nickname fields.
export function timingOnly(form: ScheduleTiming): ScheduleTiming {
  const { frequency, timeZone } = form
  switch (frequency) {
    case "Once":
      return { frequency, timeZone, runAt: form.runAt, utcOffsetMinutes: form.utcOffsetMinutes }
    case "Interval":
      return { frequency, timeZone, intervalMinutes: form.intervalMinutes }
    case "Cron":
      return { frequency, timeZone, cron: form.cron }
    case "Weekly":
      return { frequency, timeZone, timeOfDay: form.timeOfDay, daysOfWeek: form.daysOfWeek }
    case "Daily":
      return { frequency, timeZone, timeOfDay: form.timeOfDay }
  }
}

export function formatScheduled(instant: string | undefined, zone: string) {
  if (!instant) return "No future run"
  const date = new Date(instant)
  if (!Number.isFinite(date.getTime())) return "Time unavailable"
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: zone,
      month: "short",
      year: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

export function offsetLabel(minutes: number) {
  const size = Math.abs(minutes)
  return `UTC${minutes < 0 ? "−" : "+"}${String(Math.floor(size / 60)).padStart(2, "0")}:${String(size % 60).padStart(2, "0")}`
}

export type DraftAction = Omit<ScheduleActionDto, "action"> & { action: ScheduleActionDto["action"] | "" }
export function describeSteps(actions: DraftAction[], customJar: boolean) {
  let state: "running" | "stopped" | undefined
  return actions.map((step) => {
    const action = step.action
    const delay = step.delaySeconds ?? 0
    if (!action) return "Choose an action."
    if (!Number.isInteger(delay) || delay < 0 || delay > 3600) return "Use a delay of 0–3600 whole seconds."
    if (action === "Update" && customJar) return "Replace custom JARs in Software. Choose another action."
    if (action === "Command" && (!step.command?.trim() || /[\n\r\0]/.test(step.command)))
      return "Enter one line of command text."
    if (["Update", "Start"].includes(action) && state === "running")
      return "This step needs a stopped server. Add Stop before it."
    if (["Command", "Stop", "Restart"].includes(action) && state === "stopped")
      return "This step needs a running server. Add Start before it."
    if (["Command", "Start", "Restart"].includes(action)) state = "running"
    if (action === "Stop" || action === "Update") state = "stopped"
    return undefined
  })
}
