import { it, expect } from "vitest"
import { describeSteps, timingOnly, formatScheduled } from "./schedule-view"

it("reports the first incompatible transitions without assuming a future server state", () => {
  const sequence = describeSteps(
    [
      { action: "Stop" },
      { action: "Command", command: "say done" },
      { action: "Start" },
      { action: "Update" },
      { action: "Backup", delaySeconds: 3601 },
    ],
    false
  )
  expect(sequence[0]).toBeUndefined()
  expect(sequence[1]).toMatch(/running server/)
  expect(sequence[2]).toBeUndefined()
  expect(sequence[3]).toMatch(/stopped server/)
  expect(sequence[4]).toMatch(/3600/)
  expect(describeSteps([{ action: "Update" }], true)[0]).toMatch(/custom JARs/)
})
it("discards fields for inactive frequencies and formats actual offsets", () => {
  expect(timingOnly({ frequency: "Once", timeZone: "UTC", runAt: "2030-01-02T11:10", cron: "bad" })).toEqual({
    frequency: "Once",
    timeZone: "UTC",
    runAt: "2030-01-02T11:10",
  })
  expect(formatScheduled("2030-11-03T09:30:00Z", "America/Los_Angeles")).toMatch(/01:30.*08:00/)
})
