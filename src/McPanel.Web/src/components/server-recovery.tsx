import { RecoveryReview } from "@/components/recovery-review"
import { Button } from "@cloudflare/kumo"
import { Link } from "react-router-dom"
import { AlertTriangleFilledIcon } from "@/components/icons"
import type { ServerSummaryDto } from "@/lib/contracts"
import type { useServerLifecycle } from "@/hooks/use-server-lifecycle"

export function ServerRecovery({
  server,
  lifecycle,
  stale,
  onBackups = false,
}: {
  server: ServerSummaryDto
  lifecycle: ReturnType<typeof useServerLifecycle>
  stale: boolean
  onBackups?: boolean
}) {
  const locked = server.recoveryRequired
  const crashed = server.state === "Crashed"
  if (!locked && !crashed) return null
  const base = `/servers/${server.id}`
  return (
    <section
      aria-label="Server recovery"
      className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-kumo-line bg-kumo-base p-4"
    >
      <div className="flex min-w-0 flex-auto basis-72 items-start gap-3 text-sm">
        <AlertTriangleFilledIcon size={20} className="shrink-0 text-kumo-warning" />
        <div className="grid gap-1">
          <h2 className="font-semibold text-kumo-strong">{locked ? "Recovery required" : "Server crashed"}</h2>
          {locked && (
            <p className="wrap-anywhere">
              {server.recoveryReason || "An interrupted operation must be repaired before changing this server."}
            </p>
          )}
          {crashed && !locked && (
            <p className="text-kumo-subtle">
              {server.kind === "Gate"
                ? "Cancel automatic restarts before making repairs."
                : "Cancel automatic restarts and wait for Stopped before starting a restore."}
            </p>
          )}
        </div>
      </div>
      {locked ? (
        <RecoveryReview server={server} stale={stale || lifecycle.busy} />
      ) : (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          {crashed && (
            <Button
              disabled={stale || lifecycle.busy}
              loading={lifecycle.pendingAction === "stop" && !lifecycle.unknown}
              onClick={() => lifecycle.run("stop")}
            >
              Keep stopped
            </Button>
          )}
          <Link className="text-kumo-link underline" to={base + "/console"}>
            Inspect logs
          </Link>
          <Link className="text-kumo-link underline" to={`/activity?server=${server.id}`}>
            View Activity
          </Link>
          {!onBackups && server.kind !== "Gate" && (
            <Link className="text-kumo-link underline" to={base + "/backups"}>
              Backups
            </Link>
          )}
        </div>
      )}
    </section>
  )
}
