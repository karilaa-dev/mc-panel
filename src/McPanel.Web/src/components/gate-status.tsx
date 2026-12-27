import { useEffect, useRef } from "react"
import { Link } from "react-router-dom"
import { Badge, Button } from "@cloudflare/kumo"
import { type UseQueryResult, useQueryClient } from "@tanstack/react-query"
import type { GateStatusDto, JobDto } from "@/lib/contracts"
import { isTerminalJob } from "@/lib/job-lifecycle"
import { QueryFeedback } from "@/components/feedback"
import { Section } from "@/components/section"

export function GateStatus({
  gate,
  watch,
  target,
  job,
  refresh,
}: {
  gate: GateStatusDto
  watch?: string | null
  target?: string
  job: UseQueryResult<JobDto>
  refresh: () => void
}) {
  const client = useQueryClient()
  const refreshed = useRef("")
  const { runtime, installation, configuration } = gate
  const done = isTerminalJob(job.data?.state)
  const id = gate.serverId
  useEffect(() => {
    if (!done || !watch || refreshed.current === watch) return
    refreshed.current = watch
    for (const queryKey of [["gate", id], ["server", id], ["gate-backend-checks", id], ["servers"]])
      void client.invalidateQueries({ queryKey })
  }, [done, watch, client, id])
  const listening = runtime.listenerReady,
    control = runtime.controlReady
  const running = runtime.state === "Running"
  const ready = running && listening && control && !configuration.configurationDirty && !configuration.lastApplyError
  const targetMismatch = target && (installation.version !== target || (running && runtime.effectiveVersion !== target))
  return (
    <Section
      title="Service status"
      description="Listener and control checks run on this host. Confirm external access by joining through a player hostname."
      actions={
        <Button size="sm" onClick={refresh}>
          Refresh status
        </Button>
      }
    >
      {watch && (
        <>
          <QueryFeedback query={job} title="Could not refresh the version change" />
          <p className="text-sm [overflow-wrap:anywhere]" role="status">
            {target ? `Gate ${target} · ` : "Version change · "}
            {job.data?.state ?? "Checking"} {job.data?.error || job.data?.message}{" "}
            <Link to={`/activity?job=${watch}`} className="text-kumo-link underline">
              View version job
            </Link>
          </p>
        </>
      )}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={ready ? "success" : running && (!listening || !control) ? "warning" : "neutral"}>
          {ready ? "Listening" : running ? "Verify readiness" : runtime.state}
        </Badge>
        <span>Installed · {installation.version ?? "Unavailable"}</span>
        <span>Running · {running ? (runtime.effectiveVersion ?? "Unknown") : "—"}</span>
        <span>
          TCP {configuration.listenerPort} ·{" "}
          {running ? (listening == null ? "Unknown" : listening ? "Open" : "Closed") : "Inactive"}
        </span>
        <span>
          Control API · {running ? (control == null ? "Unknown" : control ? "Ready" : "Unavailable") : "Inactive"}
        </span>
      </div>
      {runtime.lastError && <p className="text-sm text-kumo-danger">{runtime.lastError}</p>}
      {job.data?.state === "Completed" && targetMismatch && (
        <p className="text-sm text-kumo-warning">
          The job ended. Waiting to verify the selected release on this instance.
        </p>
      )}
      <p className="text-sm text-kumo-subtle">
        {running
          ? "Recheck backend compatibility before reopening joins."
          : "Start Gate from its overview to verify live readiness."}{" "}
        <Link className="text-kumo-link underline" to={`/servers/${id}`}>
          Open overview
        </Link>
        {" · "}
        <Link className="text-kumo-link underline" to={`/servers/${id}/backends`}>
          Check backends
        </Link>
      </p>
    </Section>
  )
}
