import { useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { AuthStatusDto, RuntimeConfigurationDto, ServerPropertyDto } from "@/lib/contracts"

type RuntimeFields = Pick<
  RuntimeConfigurationDto,
  | "revision"
  | "javaRuntimeId"
  | "maximumMemoryMb"
  | "initialMemoryMb"
  | "totalMemoryMb"
  | "startOnBoot"
  | "crashRecovery"
  | "useAikarFlags"
>
type PropertyDraft = { revision: string; base: Record<string, string>; value: Record<string, string> }
interface SafeFields {
  name?: string
  port?: number
  memoryMb?: number
  gateName?: string
  gatePort?: number
  javaRuntimeId?: string
  runtime?: { base: RuntimeFields; value: RuntimeFields }
  properties?: PropertyDraft
}
// Only collect known scalar controls. Never capture arbitrary form data, file text,
// commands, a forwarding secret or user-provided JVM arguments.
const propertyNames = new Set([
  "max-players",
  "view-distance",
  "simulation-distance",
  "spawn-protection",
  "white-list",
  "difficulty",
  "gamemode",
  "server-port",
  "pvp",
  "hardcore",
  "allow-flight",
  "spawn-animals",
  "spawn-monsters",
  "allow-nether",
  "force-gamemode",
  "enable-command-block",
])
function runtimeFields({
  revision,
  javaRuntimeId,
  maximumMemoryMb,
  initialMemoryMb,
  totalMemoryMb,
  startOnBoot,
  crashRecovery,
  useAikarFlags,
}: RuntimeFields): RuntimeFields {
  return {
    revision,
    javaRuntimeId,
    maximumMemoryMb,
    initialMemoryMb,
    totalMemoryMb,
    startOnBoot,
    crashRecovery,
    useAikarFlags,
  }
}
export function retainProperties(
  entries: ServerPropertyDto[],
  revision: string,
  base: Record<string, string>,
  values: Record<string, string>
) {
  const safe = entries.filter(
    (e) =>
      e.catalogued &&
      !e.sensitive &&
      propertyNames.has(e.key) &&
      Object.hasOwn(base, e.key) &&
      base[e.key] !== values[e.key]
  )
  if (!safe.length) return
  const pick = (data: Record<string, string>) => Object.fromEntries(safe.map((e) => [e.key, data[e.key]]))
  return { revision, base: pick(base), value: pick(values) }
}
export function eligibleProperties(saved: PropertyDraft | undefined, entries: ServerPropertyDto[]) {
  if (!saved) return
  // A key can be removed or become a secret between sign-out and return.
  return retainProperties(entries, saved.revision, saved.base, saved.value)
}

let saved: { username: string; key: string; expires: number; fields: SafeFields } | undefined

/** In-memory, single use, only after an unexpected session end on this tab. */
export function useExpiredDraft(key: string) {
  const client = useQueryClient()
  const [restored] = useState(() => {
    const username = client.getQueryData<AuthStatusDto>(["auth-status"])?.admin?.username
    return saved && saved.expires > Date.now() && saved.username === username && saved.key === key
      ? saved.fields
      : undefined
  })
  useEffect(() => {
    saved = undefined
  }, [])
  return restored
}

export function useRetainFields(key: string, fields?: SafeFields) {
  useEffect(() => {
    const retain = (event: Event) => {
      saved = undefined
      if (!fields) return
      const { name, port, memoryMb, gateName, gatePort, javaRuntimeId, properties, runtime } = fields
      saved = {
        username: (event as CustomEvent<string>).detail,
        key,
        expires: Date.now() + 15 * 60_000,
        fields: {
          name,
          port,
          memoryMb,
          gateName,
          gatePort,
          javaRuntimeId,
          properties,
          runtime: runtime ? { base: runtimeFields(runtime.base), value: runtimeFields(runtime.value) } : undefined,
        },
      }
    }
    window.addEventListener("mcpanel-preserve-form", retain)
    return () => window.removeEventListener("mcpanel-preserve-form", retain)
  }, [key, fields])
}
