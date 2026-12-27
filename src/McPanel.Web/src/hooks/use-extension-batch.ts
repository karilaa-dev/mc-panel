import { useEffect, useMemo } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { api } from "@/lib/api"
import { batchKey, batchSummary, pendingBatch, rememberBatch } from "@/lib/extension-batch"
import type { ModFileDto } from "@/lib/contracts"
import { createClientRequestId } from "@/lib/client-request-id"

export function useExtensionBatch(
  serverId: string,
  kind: "mod" | "plugin",
  enabled: boolean,
  inventory?: ModFileDto[]
) {
  const client = useQueryClient()
  const current = batchKey(serverId, kind)
  const marker = ["pending-extension-batch", serverId, kind]
  const pending = useQuery({
    queryKey: marker,
    queryFn: () => null as string | null,
    initialData: () => pendingBatch(serverId, kind) ?? null,
    enabled: false,
  })
  const expected = pending.data
  const latest = useQuery({
    queryKey: [...current, expected],
    enabled,
    queryFn: ({ signal }) => api.extensionBatch(serverId, kind, expected ?? undefined, signal),
    refetchInterval: (query) => {
      const receipt = query.state.data?.batch
      if (receipt?.jobs.some((job) => job.state === "Queued" || job.state === "Running")) return 2500
      if (expected && !receipt) return query.state.dataUpdateCount < 6 ? 3000 : 30000
      return 30000
    },
  })
  const receipt = latest.data?.batch
  const active = receipt?.jobs.some((job) => job.state === "Queued" || job.state === "Running") === true
  const result = useMemo(() => batchSummary(receipt, inventory ?? []), [receipt, inventory])
  useEffect(() => {
    if (!expected || expected !== receipt?.batchId) return
    const key = ["pending-extension-batch", serverId, kind]
    if (client.getQueryData(key) !== expected) return
    rememberBatch(serverId, kind)
    client.setQueryData([...batchKey(serverId, kind), null], { batch: receipt })
    client.setQueryData(key, null)
  }, [client, expected, kind, receipt, serverId])
  const receiptId = receipt?.batchId
  useEffect(() => {
    if (!receiptId || active) return
    void client.invalidateQueries({ queryKey: [kind === "plugin" ? "plugins" : "mods", serverId] })
    void client.invalidateQueries({ queryKey: ["server", serverId] })
  }, [receiptId, active, client, kind, serverId])
  function begin() {
    const id = createClientRequestId()
    rememberBatch(serverId, kind, id)
    client.setQueryData(marker, id)
    return id
  }
  function clear(id?: string) {
    if (id && client.getQueryData(marker) !== id) return
    rememberBatch(serverId, kind)
    client.setQueryData(marker, null)
    void client.invalidateQueries({ queryKey: current })
  }
  return { latest, result, expected, unconfirmed: !!expected && expected !== receipt?.batchId, active, begin, clear }
}
