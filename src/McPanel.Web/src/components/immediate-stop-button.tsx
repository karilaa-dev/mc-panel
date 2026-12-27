import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query"
import { Button } from "@cloudflare/kumo"
import { BoltOffIcon, RefreshIcon } from "@/components/icons"
import { ConfirmDialog } from "@/components/modal"
import { api } from "@/lib/api"
import type { ServerSummaryDto } from "@/lib/contracts"
import { toast } from "@/lib/toast"

export function ImmediateStopButton({ server, size = "base", compact = false }: {
  server: Pick<ServerSummaryDto, "id" | "name" | "state" | "playerCount" | "playerCountKnown">
  size?: "base" | "sm"
  /** Icon-only, for tight toolbars; the label moves to aria-label. */
  compact?: boolean
}) {
  const queryClient = useQueryClient()
  const mutationKey = ["immediate-stop", server.id]
  const pending = useIsMutating({ mutationKey }) > 0
  const stop = useMutation({
    mutationKey,
    mutationFn: () => api.kill(server.id),
    onSuccess: job => {
      if (job.state === "Completed") toast.success("Server stopped")
      else if (job.state === "Queued" || job.state === "Running") toast.message("Emergency stop requested. Check Activity for the result.")
      else toast.error(job.error ?? job.message ?? "Could not stop server")
      void queryClient.invalidateQueries({ queryKey: ["server", server.id] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
    },
    onError: (error) => toast.error(error.message),
  })

  if (!["Starting", "Running", "Stopping"].includes(server.state)) return null

  const label = pending ? "Stopping now…" : "Stop immediately"
  const hint = "Ends the process right away. Unsaved world changes may be lost."
  const stopNow = () => stop.mutate()
  const button = compact
    ? <Button variant="secondary-destructive" size={size} shape="square" loading={pending} icon={BoltOffIcon} aria-label={label} title={hint} />
    : <Button variant="secondary-destructive" size={size} loading={pending} icon={BoltOffIcon} title={hint}>{label}</Button>
  return <ConfirmDialog key={server.id} trigger={button} title={`Stop ${server.name} immediately?`}
    description={`${connected(server)} This ends the process immediately. Unsaved world changes may be lost. Use Stop for a graceful shutdown.`}
    confirmLabel="Stop immediately" tone="danger" pending={pending} onConfirm={stopNow} />
}

function connected(server: Pick<ServerSummaryDto, "playerCount" | "playerCountKnown">) {
  return server.playerCountKnown === false ? "Connection count unknown." : `${server.playerCount} connected.`
}

export function RestartButton({server, busy, restart}: {server: ServerSummaryDto; busy: boolean; restart: () => void}) {
  const button = <Button size="sm" icon={RefreshIcon} disabled={busy}>Restart</Button>
  if (!server.playerCount && server.playerCountKnown !== false)
    return <Button size="sm" icon={RefreshIcon} disabled={busy} onClick={restart}>Restart</Button>
  return <ConfirmDialog key={server.id} trigger={button} title={`Restart ${server.name}?`}
    description={`${connected(server)} Players will be disconnected while the server restarts.`}
    confirmLabel="Restart server" onConfirm={restart} />
}
