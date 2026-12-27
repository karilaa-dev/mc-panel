import { useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Badge, Banner, Button, Input, Select, Table } from "@cloudflare/kumo"
import { api } from "@/lib/api"
import { isTerminalJob } from "@/lib/job-lifecycle"
import type { ModpackChangesDto, ModpackRepairPreviewDto } from "@/lib/contracts"
import { formatBytes, formatCount, formatDate } from "@/lib/format"
import { openInFiles } from "@/lib/extension-inventory"
import { ConfirmDialog } from "@/components/modal"
import { PackageIcon, RefreshIcon } from "@/components/icons"
import { EmptyState, ErrorBanner, QueryFeedback, SectionSkeleton } from "@/components/feedback"
import { Section } from "@/components/section"

const bytes = (value?: number | null) => (value == null ? "Missing" : formatBytes(value))
const link = "text-kumo-link underline underline-offset-2"

function exportChanges(data: ModpackChangesDto, id: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }))
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = `modpack-changes-${id}-${data.scannedAt.slice(0, 10)}.json`
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function RepairReview({
  serverId,
  path,
  disabled,
  close,
  submitted,
}: {
  serverId: string
  path: string
  disabled: boolean
  close: () => void
  submitted: (id: string) => void
}) {
  const preview = useQuery({
    queryKey: ["modpack-repair", serverId, path],
    queryFn: ({ signal }) => api.modpackRepairPreview(serverId, path, signal),
    enabled: !!path,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const plan = preview.data
  const repair = useMutation({
    mutationFn: (review: ModpackRepairPreviewDto) => api.repairModpackFile(serverId, review.path, review.revision),
    onSuccess: (job) => {
      submitted(job.id)
      close()
    },
  })
  return (
    <ConfirmDialog
      open={!!path}
      onOpenChange={(open) => {
        if (!open && !repair.isPending) {
          repair.reset()
          close()
        }
      }}
      title="Repair this pack file?"
      description="The panel will create a pinned, full backup before restoring the original file. Other local changes stay in place."
      confirmLabel="Back up and repair"
      pending={repair.isPending}
      disabled={!plan?.ready || disabled || preview.isFetching || preview.isError}
      closeOnConfirm={false}
      onConfirm={() => {
        if (plan && plan.path === path) repair.mutate(plan)
      }}
    >
      <div className="grid min-w-0 gap-3 text-sm">
        <code className="[overflow-wrap:anywhere]">{path}</code>
        {preview.isLoading && <p role="status">Checking the installed pack and free space…</p>}
        <QueryFeedback query={preview} title="Cannot repair this file" />
        {plan && (
          <>
            <p>
              {plan.pack} {plan.version} · {plan.source}
            </p>
            <p>
              Current · {bytes(plan.currentBytes)} → Original · {bytes(plan.originalBytes)}
            </p>
            {plan.currentBytes != null && <p>This replaces your edits to this file, even when both sizes match.</p>}
            <p>
              Full backup of {bytes(plan.backupSourceBytes)}, including your excluded paths. Allow{" "}
              {bytes(plan.peakBytes)} of temporary space. {bytes(plan.availableBytes)} available after reserves.
            </p>
            {!plan.ready && <Banner variant="alert">Free space before continuing.</Banner>}
          </>
        )}
        {disabled && <p role="alert">Wait for other operations to finish and stop the server first.</p>}
        {repair.isError && <ErrorBanner title="Repair could not start" description={repair.error.message} />}
      </div>
    </ConfirmDialog>
  )
}

export function ModpackChanges({
  serverId,
  canRepair,
  activeJobId,
}: {
  serverId: string
  canRepair: boolean
  activeJobId?: string | null
}) {
  const client = useQueryClient()
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState("All")
  const [page, setPage] = useState(1)
  const [path, setPath] = useState("")
  const [submitted, setSubmitted] = useState("")
  const watch = activeJobId || submitted
  const job = useQuery({
    queryKey: ["job", watch],
    queryFn: ({ signal }) => api.job(watch, signal),
    enabled: !!watch,
    refetchInterval: (q) => (isTerminalJob(q.state.data?.state) ? false : 1800),
  })
  const finished = isTerminalJob(job.data?.state)
  const refreshed = useRef("")
  useEffect(() => {
    if (finished && watch && refreshed.current !== watch) {
      refreshed.current = watch
      for (const key of ["modpack-changes", "backups", "mods", "files", "server", "servers"])
        void client.invalidateQueries({ queryKey: key === "servers" ? [key] : [key, serverId] })
    }
  }, [finished, watch, client, serverId])
  const changes = useQuery({
    queryKey: ["modpack-changes", serverId],
    queryFn: ({ signal }) => api.modpackChanges(serverId, signal),
  })
  const data = changes.data
  if (!data)
    return changes.isError ? (
      <ErrorBanner
        title="Could not scan changes"
        description={changes.error.message}
        onRetry={() => void changes.refetch()}
      />
    ) : (
      <SectionSkeleton rows={3} />
    )
  const match = search.trim().toLowerCase()
  const filtered = data.changes.filter(
    (item) => (status === "All" || item.status === status) && item.path.toLowerCase().includes(match)
  )
  const pages = Math.max(1, Math.ceil(filtered.length / 50)),
    current = Math.min(pages, page)
  const busy = !!watch && !finished
  const disabled = !canRepair || busy || changes.isError
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {!!watch && (
        <Section
          title="File repair"
          actions={
            <Link className={link} to={`/activity?job=${watch}`}>
              View repair job
            </Link>
          }
        >
          <QueryFeedback query={job} title="Could not refresh repair" />
          <p role="status" className="text-sm [overflow-wrap:anywhere]">
            {job.data?.state ?? "Queued"} ·{" "}
            {job.data?.error || job.data?.message || (finished ? "Review the latest scan." : "Waiting for an update…")}
          </p>
          {job.data?.resultBackupId && (
            <Link className={link} to={`/servers/${serverId}/backups?backup=${job.data.resultBackupId}`}>
              Open pinned safety backup
            </Link>
          )}
        </Section>
      )}
      <QueryFeedback query={changes} title="Could not refresh changes" />
      <Section
        title={data.modpack ? `${data.modpack.name} ${data.modpack.version}` : "Modpack changes"}
        description={data.message ?? `Compared with the original installation · scanned ${formatDate(data.scannedAt)}`}
        actions={
          <>
            {data.modpack && (
              <Button size="sm" onClick={() => exportChanges(data, serverId)}>
                Download full list
              </Button>
            )}
            <Button size="sm" icon={RefreshIcon} loading={changes.isFetching} onClick={() => void changes.refetch()}>
              Rescan
            </Button>
          </>
        }
      >
        <div className="flex flex-wrap gap-2">
          <Badge variant="warning">{data.modified} modified</Badge>
          <Badge variant="error">{data.removed} removed</Badge>
          <Badge variant="info">
            {data.added} added {data.added === 1 ? "mod" : "mods"}
          </Badge>
        </div>
      </Section>
      {data.changes.length ? (
        <Section
          title="Changed files"
          description="Tracked files and added top-level mod JARs. You can repair one modified or missing pack file at a time."
          flush
        >
          <div className="grid min-w-0 gap-3 px-4 pt-4 @sm/section:grid-cols-[2fr_1fr]">
            <Input
              label="Search paths"
              type="search"
              value={search}
              onChange={(event) => {
                setPage(1)
                setSearch(event.target.value)
              }}
            />
            <Select
              label="Change"
              value={status}
              items={["All", "Added", "Modified", "Removed"].map((value) => ({ value, label: value }))}
              onValueChange={(value) => {
                if (value) {
                  setPage(1)
                  setStatus(value)
                }
              }}
            />
          </div>
          {disabled && !busy && (data.modified > 0 || data.removed > 0) && (
            <p className="px-4 text-sm text-kumo-subtle">
              Repair needs a stopped server, a current scan and no active jobs or recovery.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 px-4 text-sm text-kumo-subtle">
            <span className="mr-auto" role="status">
              {filtered.length} of {formatCount(data.changes.length, "file")}
            </span>
            {pages > 1 && (
              <>
                <Button size="sm" disabled={current === 1} onClick={() => setPage(current - 1)}>
                  Previous
                </Button>
                {current} / {pages}
                <Button size="sm" disabled={current === pages} onClick={() => setPage(current + 1)}>
                  Next
                </Button>
              </>
            )}
            {(search || status !== "All") && (
              <Button
                size="sm"
                onClick={() => {
                  setSearch("")
                  setStatus("All")
                  setPage(1)
                }}
              >
                Clear filters
              </Button>
            )}
          </div>
          {filtered.length ? (
            <Table className="record-table">
              <Table.Header>
                <Table.Row>
                  <th scope="col">Path</th>
                  <th scope="col">Status</th>
                  <th scope="col">Original</th>
                  <th scope="col">Current</th>
                  <th scope="col">Inspect or repair</th>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {filtered.slice((current - 1) * 50, current * 50).map((change) => {
                  const target =
                    change.status === "Removed" ? change.path.slice(0, change.path.lastIndexOf("/") + 1) : change.path
                  const managed = change.path.toLowerCase() === "server.properties"
                  return (
                    <Table.Row key={change.path}>
                      <Table.Cell
                        data-field="title"
                        data-label="Path"
                        className="font-mono text-xs [overflow-wrap:anywhere] whitespace-normal"
                      >
                        {change.path}
                      </Table.Cell>
                      <Table.Cell data-field="status">
                        <Badge
                          variant={
                            change.status === "Modified" ? "warning" : change.status === "Added" ? "info" : "error"
                          }
                        >
                          {change.status}
                        </Badge>
                      </Table.Cell>
                      <Table.Cell data-label="Original" className="tabular-nums">
                        {change.status === "Added" ? "Local only" : bytes(change.expectedSize)}
                      </Table.Cell>
                      <Table.Cell data-label="Current" className="tabular-nums">
                        {bytes(change.currentSize)}
                      </Table.Cell>
                      <Table.Cell data-field="actions">
                        <div className="flex flex-wrap items-center gap-3">
                          <Link
                            to={managed ? `/servers/${serverId}/properties` : openInFiles(serverId, target)}
                            className={link}
                          >
                            {managed
                              ? "Open Properties"
                              : change.status === "Removed"
                                ? "Open folder"
                                : "Open in Files"}
                          </Link>
                          {!managed && change.status !== "Added" && (
                            <Button
                              size="sm"
                              aria-label={`Review repair for ${change.path}`}
                              disabled={disabled}
                              onClick={() => setPath(change.path)}
                            >
                              Review repair
                            </Button>
                          )}
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  )
                })}
              </Table.Body>
            </Table>
          ) : (
            <p className="px-4 pb-4 text-sm">No changes match these filters.</p>
          )}
        </Section>
      ) : (
        !data.message && (
          <EmptyState
            icon={<PackageIcon />}
            title="No modpack changes"
            description="Every tracked file still matches the initial installation."
          />
        )
      )}
      <RepairReview
        serverId={serverId}
        path={path}
        close={() => setPath("")}
        disabled={disabled}
        submitted={setSubmitted}
      />
    </div>
  )
}
