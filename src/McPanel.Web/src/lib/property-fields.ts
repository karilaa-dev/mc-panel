import type { ServerPropertyDto } from "@/lib/contracts"

type Fields = Record<string, string>
export function propertyValues(entries: ServerPropertyDto[]): Fields {
  return Object.fromEntries(entries.map(({ key, value }) => [key, value]))
}

const limits: Record<string, [number, number]> = {
  "server-port": [1024, 65535],
  "max-players": [1, 10000],
  "view-distance": [2, 64],
  "simulation-distance": [2, 64],
  "spawn-protection": [0, 10000],
  "op-permission-level": [1, 4],
  "function-permission-level": [1, 4],
  "query.port": [1, 65535],
  "rcon.port": [1, 65535],
}
export const choices: Record<string, string[]> = {
  gamemode: ["survival", "creative", "adventure", "spectator"],
  difficulty: ["peaceful", "easy", "normal", "hard"],
}
export function propertyRange(entry: ServerPropertyDto) {
  return entry.catalogued ? limits[entry.key] : undefined
}
export function propertyProblem(entry: ServerPropertyDto, text: string) {
  if (entry.type !== "integer" || !entry.catalogued) return
  if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) return "Enter a whole number."
  const range = propertyRange(entry)
  if (range && (+text < range[0] || +text > range[1])) return `Enter a value from ${range[0]} to ${range[1]}.`
}
