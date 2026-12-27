import { useState } from "react"
import { Button } from "@cloudflare/kumo"
import { Link } from "react-router-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ConfirmDialog } from "@/components/modal"
import { Page } from "@/components/page"
import { api } from "@/lib/api"
import type { ServerSummaryDto } from "@/lib/contracts"
import { formatBytes, formatDate } from "@/lib/format"
import { toast } from "@/lib/toast"

type Props = { server: ServerSummaryDto; stale: boolean }

export function RecoveryReview({ server, stale }: Props) {
  const client = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const backups = useQuery({
    queryKey: ["backups", server.id],
    queryFn: ({ signal }) => api.backups(server.id, signal),
    enabled: server.kind !== "Gate",
    retry: false,
  })
  const refresh = async () => {
    await Promise.all(
      ["servers", "server", "incidents", "activity", "backups"].map((key) =>
        client.invalidateQueries({ queryKey: key === "server" || key === "backups" ? [key, server.id] : [key] })
      )
    )
  }
  const recover = useMutation({
    mutationFn: () => api.recoverServer(server.id),
    onSuccess: () => {
      setConfirm(false)
      toast.success("Recovery completed")
    },
    onSettled: refresh,
  })
  const stopped = ["Stopped", "Error", "Crashed"].includes(server.state)
  const ready = !stale && stopped && !server.activeJobId
  const copies = [...(backups.data ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  const base = `/servers/${server.id}`
  return (
    <section
      aria-label="Recovery checklist"
      className="grid w-full min-w-0 gap-4 border-t border-kumo-line pt-4 text-sm"
    >
      <h3 className="font-semibold text-kumo-strong">Recovery checklist</h3>
      <ol className="grid list-decimal gap-3 pl-5">
        <li>
          <p className="font-medium">Check the workload</p>
          <p className="text-kumo-subtle">
            {server.kind} {server.version} · {server.state} · Port {server.port}
          </p>
          {stale ? (
            <p role="alert">Refresh the server state before continuing.</p>
          ) : !stopped ? (
            <p>Stop the workload from the server overview before attempting recovery.</p>
          ) : (
            <p>The panel will verify that the process has stopped before changing files.</p>
          )}
          {server.activeJobId && (
            <Link to={`/activity?job=${server.activeJobId}`} className="text-kumo-link underline">
              Wait for the active job
            </Link>
          )}
        </li>
        <li>
          <p className="font-medium">Review the interrupted operation</p>
          <p>Keep the original files and recovery data. Check for changes made after the interruption.</p>
          <div className="mt-1 flex flex-wrap gap-4">
            <Link to={base + "/console"} className="text-kumo-link underline">
              Inspect logs
            </Link>
            <Link to={`/activity?server=${server.id}`} className="text-kumo-link underline">
              Review recovery
            </Link>
          </div>
          {server.kind !== "Gate" && (
            <details className="mt-3 rounded-lg border border-kumo-line p-3">
              <summary className="cursor-pointer font-medium">Backup history · Read only</summary>
              {backups.isPending ? (
                <p role="status">Loading history…</p>
              ) : backups.isError ? (
                <p role="alert">Backup history unavailable. Refresh the server status to check again.</p>
              ) : copies.length === 0 ? (
                <p>No backups recorded.</p>
              ) : (
                <ul aria-label="Recorded backups" className="mt-2 max-h-60 divide-y divide-kumo-line overflow-auto">
                  {copies.map((copy) => (
                    <li key={copy.id} className="py-2 wrap-anywhere">
                      <p>
                        {copy.fileName} · {formatBytes(copy.size)}
                      </p>
                      <p className="text-kumo-subtle">
                        {formatDate(copy.createdAt)} · {copy.state} ·{" "}
                        {copy.available === false
                          ? "Unavailable"
                          : copy.verifiedAt
                            ? "Verified " + formatDate(copy.verifiedAt)
                            : "Verification not recorded"}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </details>
          )}
        </li>
        <li>
          <p className="font-medium">Repair interrupted changes</p>
          <p>
            Retry recovery once the files are safe. If the lock remains, preserve the recovery data and review the
            latest error.
          </p>
        </li>
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={!ready || recover.isPending}
          onClick={() => {
            recover.reset()
            setConfirm(true)
          }}
        >
          Retry recovery
        </Button>
        <Button disabled={recover.isPending} onClick={() => void refresh()}>
          Refresh status
        </Button>
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Retry recovery?"
        description={`Recheck interrupted changes on ${server.name} and restore staged files where possible. Keep the workload stopped.`}
        confirmLabel="Retry recovery"
        disabled={!ready}
        pending={recover.isPending}
        closeOnConfirm={false}
        onConfirm={() => {
          if (ready) recover.mutate()
        }}
      >
        {recover.error && (
          <p role="alert" className="text-kumo-danger">
            {recover.error.message}
          </p>
        )}
      </ConfirmDialog>
    </section>
  )
}

export default function RecoveryPage({ server, stale }: Props) {
  return (
    <Page
      title="Recovery required"
      description={server.recoveryReason || "Server changes are paused while recovery is required."}
      size="narrow"
      actions={
        <Link to={`/servers/${server.id}`} className="text-kumo-link underline">
          Server overview
        </Link>
      }
    >
      <RecoveryReview server={server} stale={stale} />
    </Page>
  )
}
