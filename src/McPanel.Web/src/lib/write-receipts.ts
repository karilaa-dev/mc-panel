export type WriteNotice = { id: string; label: string; confirmed: boolean }

// A receipt represents HTTP acceptance. Never reconstruct the returned DTO or replay a write.
export async function writeStatus(id: string) {
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 4000)
  try {
    const response = await fetch(`/api/v1/write-receipts/${encodeURIComponent(id)}`, {
      signal: abort.signal,
      cache: "no-store",
      credentials: "same-origin",
    })
    if (!response.ok) return
    const { status } = await response.json()
    if (Number.isInteger(status) && status >= 200 && status < 300) return status as number
  } catch {
    // An unavailable receipt never authorizes a retry.
  } finally {
    clearTimeout(timer)
  }
}

export async function checkWrite(id: string, method: string, path: string) {
  const status = await writeStatus(id)
  if (status !== 204) {
    const resource = path.split("?")[0].split("/").filter(Boolean)
    const label = resource[0] === "servers" ? (resource[2] ?? "server") : resource[0]
    window.dispatchEvent(
      new CustomEvent<WriteNotice>("mcpanel-write", {
        detail: { id, label: `${method === "DELETE" ? "Delete" : "Update"} · ${label}`, confirmed: !!status },
      })
    )
  }
  return status
}
