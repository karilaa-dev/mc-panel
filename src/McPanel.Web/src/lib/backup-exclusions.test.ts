import { describe, expect, it } from "vitest"
import {
  exclusionState,
  normalizeExcludedPaths,
  removeExcludedPath,
  sameExcludedPaths,
  toggleExcludedPath,
} from "@/lib/backup-exclusions"

describe("backup-exclusions helpers", () => {
  it("normalizes, deduplicates, collapses nested paths, and sorts ordinally", () => {
    expect(normalizeExcludedPaths(["world/region", "bluemap/", "bluemap/web", "Logs", "bluemap"])).toEqual([
      "Logs",
      "bluemap",
      "world/region",
    ])
  })

  it("classifies direct, inherited, partial, and non-excluded paths accurately", () => {
    const excluded = ["bluemap", "logs/latest.log", "logs/debug/trace.log"]

    expect(exclusionState(excluded, "bluemap", true)).toEqual({ kind: "direct" })
    expect(exclusionState(excluded, "bluemap/web", true)).toEqual({ kind: "inherited", ancestor: "bluemap" })
    expect(exclusionState(excluded, "bluemap/web/index.html", false)).toEqual({ kind: "inherited", ancestor: "bluemap" })
    expect(exclusionState(excluded, "bluemap2", true)).toEqual({ kind: "none" })
    expect(exclusionState(excluded, "logs", true)).toEqual({
      kind: "partial",
      nested: ["logs/debug/trace.log", "logs/latest.log"],
    })
    expect(exclusionState(excluded, "logs/latest.log", false)).toEqual({ kind: "direct" })
    expect(exclusionState(excluded, "server.jar", false)).toEqual({ kind: "none" })
  })

  it("collapses nested entries when toggling a parent folder on and removes direct entries when toggling off", () => {
    const withChild = ["logs/latest.log", "logs/old.log", "world/cache"]
    const withFolder = toggleExcludedPath(withChild, "logs")
    expect(withFolder).toEqual(["logs", "world/cache"])

    expect(toggleExcludedPath(withFolder, "logs")).toEqual(["world/cache"])
    // Inherited paths are never mutated directly.
    expect(toggleExcludedPath(["bluemap"], "bluemap/web")).toEqual(["bluemap"])
    expect(removeExcludedPath(["bluemap", "world/cache"], "bluemap")).toEqual(["world/cache"])
  })

  it("compares normalized sets", () => {
    expect(sameExcludedPaths(["b", "a/c", "a"], ["a", "b"])).toBe(true)
    expect(sameExcludedPaths(["a"], ["a", "b"])).toBe(false)
  })
})
