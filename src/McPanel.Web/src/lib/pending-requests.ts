import type { QueryClient } from "@tanstack/react-query"
import type { AuthStatusDto } from "@/lib/contracts"

// Remember a receipt key before sending a request. A reload can then look up
// the original job even if the request completed while the tab was offline.
// Never serialize the payload, commands, files, session cookie or error text.
const storageKey = "mc-panel:operation-requests"
const lifetime = 30 * 60_000
type PendingRequest = { scope: string; action: string; requestId: string; expires: number }
const requestIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

function read(owner: string) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null")
    if (saved?.owner === owner && Array.isArray(saved.items)) {
      return saved.items.filter(
        (item: PendingRequest) =>
          item &&
          typeof item.scope === "string" &&
          typeof item.action === "string" &&
          typeof item.requestId === "string" &&
          requestIdPattern.test(item.requestId) &&
          Number.isFinite(item.expires) &&
          item.expires > Date.now()
      ) as PendingRequest[]
    }
  } catch {
    /* Denied storage and corrupt records are equivalent to an empty history. */
  }
  return []
}

function ownerOf(client: QueryClient) {
  const status = client.getQueryData<AuthStatusDto>(["auth-status"])
  return status?.authenticated ? status.admin?.username : undefined
}

export function pendingRequest(client: QueryClient, scope: string) {
  const owner = ownerOf(client)
  if (owner) return read(owner).find((item) => item.scope === scope)
}

export function rememberRequest(client: QueryClient, scope: string, action: string, requestId: string) {
  const owner = ownerOf(client)
  if (!owner || !requestIdPattern.test(requestId)) return
  const items = read(owner)
    .filter((item) => item.scope !== scope)
    .slice(-31)
  items.push({ scope, action, requestId, expires: Date.now() + lifetime })
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ owner, items }))
  } catch {
    /* The in-memory query remains authoritative. */
  }
}

export function forgetRequest(client: QueryClient, scope: string, requestId?: string) {
  const owner = ownerOf(client)
  if (!owner || !requestId) return
  const items = read(owner).filter((item) => item.scope !== scope || item.requestId !== requestId)
  try {
    if (items.length) sessionStorage.setItem(storageKey, JSON.stringify({ owner, items }))
    else clearPendingRequests()
  } catch {
    /* Storage is optional. */
  }
}

export function clearPendingRequests() {
  try {
    sessionStorage.removeItem(storageKey)
  } catch {
    /* Storage is optional. */
  }
}
