import { useState } from "react"
import { Button, LinkButton } from "@cloudflare/kumo"
import { Link } from "react-router-dom"
import { formatDate } from "@/lib/format"
import type { batchSummary } from "@/lib/extension-batch"
import type { UpdateTarget } from "@/lib/extension-update-jobs"
import { Modal, ModalClose } from "./modal"
import { ProgressBar } from "./controls"

type Summary = NonNullable<ReturnType<typeof batchSummary>>

export function ExtensionBatch({
  summary,
  available,
  refresh,
  retry,
  locked,
  checking,
}: {
  summary: Summary
  available: UpdateTarget[]
  refresh: () => void
  retry: (targets: UpdateTarget[]) => void
  locked: boolean
  checking: boolean
}) {
  const [open, setOpen] = useState(false)
  const { batch, rows, pending, updated, failed, unknown, retryable } = summary
  const eligible = retryable(available)
  const title = `${updated} of ${rows.length} updated`
  const counts = `${pending} in progress · ${failed.length} failed · ${unknown.length} unconfirmed`
  return (
    <div className="grid min-w-0 gap-2 rounded-lg border border-kumo-line bg-kumo-base p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="grid gap-0.5" role="status">
          <p className="font-medium">{title}</p>
          <p className="text-kumo-subtle">{counts}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {eligible.length > 0 && (
            <Button size="sm" disabled={locked || checking || pending > 0} onClick={() => retry(eligible)}>
              Retry {eligible.length} failed
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
            View batch report
          </Button>
        </div>
      </div>
      {pending > 0 && (
        <ProgressBar label="Updates finished" value={Math.round((100 * (rows.length - pending)) / rows.length)} />
      )}
      {unknown.length > 0 && (
        <p className="flex flex-wrap items-center gap-2">
          Check the current files and jobs before retrying an unconfirmed update.
          <Button size="sm" loading={checking} onClick={refresh}>
            Recheck outcomes
          </Button>
        </p>
      )}
      <Modal
        open={open}
        onOpenChange={setOpen}
        title="Update batch report"
        description={`${formatDate(batch.createdAt)} · ${counts}`}
        footer={<ModalClose>Done</ModalClose>}
      >
        <ul className="grid divide-y divide-kumo-line text-sm">
          {rows.map(({ entry, status, detail, progress }, index) => (
            <li key={index} className="grid min-w-0 gap-1 py-3 wrap-anywhere">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{entry.fileName}</span>
                <span className={status === "Failed" ? "text-kumo-danger" : "text-kumo-subtle"}>
                  {status}
                  {status === "Updating" && ` · ${progress ?? 0}%`}
                </span>
              </div>
              <p className="text-kumo-subtle">
                {entry.installedVersionId} → {entry.versionId}
              </p>
              {detail && <p>{detail}</p>}
              {entry.jobId && (
                <Link className="w-fit text-kumo-link underline" to={`/activity?job=${entry.jobId}`}>
                  View job {entry.jobId.slice(0, 8)}
                </Link>
              )}
            </li>
          ))}
        </ul>
        <p className="text-sm text-kumo-subtle">
          Only failed files still offering the same update can be retried. An installed result means a rescan found the
          target version.
        </p>
      </Modal>
    </div>
  )
}

export function MissingBatch({
  serverId,
  refresh,
  clear,
  blocked,
}: {
  serverId: string
  refresh: () => void
  clear: () => void
  blocked: boolean
}) {
  return (
    <div className="grid gap-2 rounded-lg border border-kumo-line p-4 text-sm">
      <p role="status">Waiting for the panel to confirm this batch. Check Activity before starting another update.</p>
      <div className="flex flex-wrap gap-2">
        <LinkButton href={`/activity?view=jobs&server=${serverId}`} size="sm">
          Check Activity
        </LinkButton>
        <Button size="sm" onClick={refresh}>
          Check batch again
        </Button>
        <Button size="sm" variant="ghost" disabled={blocked} onClick={clear}>
          I’ve checked the jobs
        </Button>
      </div>
    </div>
  )
}
