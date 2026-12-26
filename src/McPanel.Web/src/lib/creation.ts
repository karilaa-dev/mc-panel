import type { ServerSummaryDto } from "./contracts"
import { createClientRequestId } from "./client-request-id"

export function suggestedServer(servers: ServerSummaryDto[], base: string) {
  const ports = new Set(servers.map((s) => s.port))
  const names = new Set(servers.map((s) => s.name.trim().toLowerCase()))
  let port = 25565
  while (ports.has(port) && port <= 65535) port++
  if (port > 65535) {
    port = 1024
    while (ports.has(port) && port < 25565) port++
  }
  let name = base
  for (let i = 2; names.has(name.toLowerCase()); i++) name = `${base} ${i}`
  return { name, port }
}

export function creationConflicts(servers: ServerSummaryDto[], name: string, port: number) {
  const owner = servers.find((s) => s.port === port)
  return {
    name: servers.some((s) => s.name.trim().toLowerCase() === name.trim().toLowerCase())
      ? "This name is already in use."
      : undefined,
    port: owner && `Port ${port} belongs to ${owner.name}.`,
  }
}

// The key is kept only in form memory. It may include a single-use upload identifier.
export function requestIdentity() {
  let previous: { key: string; id: string } | undefined
  function identify<T extends object>(operation: string, body: T) {
    const key = JSON.stringify([operation, body])
    if (key !== previous?.key) previous = { key, id: createClientRequestId() }
    return { ...body, clientRequestId: previous.id }
  }
  // Reviewing a different draft must not consume the key of an unresolved submission.
  return Object.assign(identify, {
    matches: (operation: string, body: object) => previous?.key === JSON.stringify([operation, body]),
  })
}
