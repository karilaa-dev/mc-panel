import { describe, expect, it } from "vitest"
import type { ModrinthVersionDto } from "@/lib/contracts"
import { installAction } from "@/lib/install-action"

const copy = (versionId: string, publishedAt?: string | null) => ({ versionId, versionNumber: versionId, fileName: `${versionId}.jar`, publishedAt })
const version = (id: string, publishedAt: string, installedVersions: ReturnType<typeof copy>[]): ModrinthVersionDto => ({
  id, projectId: "p", name: id, versionNumber: id, versionType: "release", publishedAt,
  gameVersions: [], loaders: [], fileName: `${id}.jar`, fileSize: 1, dependencies: [], installedVersions,
})

// The same cases as the API's The_change_is_classified_against_every_installed_copy.
describe("installAction", () => {
  it.each([
    ["no copy", version("v2", "2026-02-01", []), "install"],
    ["only the same version", version("v2", "2026-02-01", [copy("v2", "2026-02-01")]), "reinstall"],
    ["newer than the copy", version("v2", "2026-02-01", [copy("v1", "2026-01-01")]), "update"],
    ["older than the copy", version("v1", "2026-01-01", [copy("v2", "2026-02-01")]), "downgrade"],
    ["the same version beside an older copy", version("v2", "2026-02-01", [copy("v1", "2026-01-01"), copy("v2", "2026-02-01")]), "update"],
    ["a tie", version("v2", "2026-02-01", [copy("v1", "2026-02-01")]), "replace"],
    ["the same millisecond", version("v2", "2026-02-01T12:00:00.123456Z", [copy("v1", "2026-02-01T12:00:00.123Z")]), "replace"],
    ["copies on both sides", version("v2", "2026-02-01", [copy("v1", "2026-01-01"), copy("v3", "2026-03-01")]), "replace"],
    ["a copy without a date", version("v2", "2026-02-01", [copy("v1", null)]), "replace"],
    ["one dated and one undated copy", version("v2", "2026-02-01", [copy("v1", "2026-01-01"), copy("v0")]), "replace"],
    ["an unreadable selected date", version("v2", "not a date", [copy("v1", "2026-01-01")]), "replace"],
  ])("%s", (_, selected, expected) => {
    expect(installAction(selected)).toBe(expected)
  })

  it("installs when nothing is selected", () => {
    expect(installAction(undefined)).toBe("install")
  })
})
