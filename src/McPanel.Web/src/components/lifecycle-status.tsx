import { Button, cn } from "@cloudflare/kumo"
import { Link } from "react-router-dom"
import type { useServerLifecycle } from "@/hooks/use-server-lifecycle"

export function LifecycleStatus({
  lifecycle,
  serverId,
  compact = false,
}: {
  lifecycle: ReturnType<typeof useServerLifecycle>
  serverId: string
  compact?: boolean
}) {
  const { jobId, job, jobUnavailable, result, unknown } = lifecycle
  if (unknown)
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm" role="status">
        <span>Request unconfirmed. Check for the original job.</span>
        <Button size="sm" loading={lifecycle.checking} onClick={lifecycle.check}>
          Look up job
        </Button>
        {lifecycle.retry && (
          <Button size="sm" onClick={lifecycle.retry}>
            Retry same request
          </Button>
        )}
        <Link className="text-kumo-link underline" to={`/activity?view=jobs&server=${serverId}`}>
          Check Activity
        </Link>
        {lifecycle.release && (
          <Button size="sm" variant="ghost" onClick={lifecycle.release}>
            I checked Activity
          </Button>
        )}
      </div>
    )
  if (jobId)
    return (
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm" role="status">
        <Link className="break-words text-kumo-link underline" to={`/activity?job=${jobId}`}>
          {jobUnavailable
            ? "Operation status unknown · "
            : compact
              ? ""
              : `${job?.message || "Operation in progress"} · `}
          {job?.state === "Running" && !jobUnavailable ? `${job.progress}% · ` : ""}View job
        </Link>
        {jobUnavailable && lifecycle.release && (
          <Button size="sm" variant="ghost" onClick={lifecycle.release}>
            I checked Activity
          </Button>
        )}
      </div>
    )
  if (!result) return null
  const failed = result.state !== "Completed"
  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-2 text-sm",
        !compact && "rounded-lg border border-kumo-line bg-kumo-base px-3 py-2"
      )}
      role="status"
    >
      <span className={cn("min-w-0 break-words", failed && "text-kumo-danger")}>
        {result.type} {result.state.toLowerCase()}
        {!compact && failed && (result.error || result.message) ? ` · ${result.error || result.message}` : ""}
      </span>
      <Link className="text-kumo-link underline" to={`/activity?job=${result.id}`}>
        View job
      </Link>
      <Button size="sm" variant="ghost" onClick={lifecycle.dismiss}>
        Dismiss
      </Button>
    </div>
  )
}
