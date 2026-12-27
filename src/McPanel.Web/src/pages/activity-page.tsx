import { useLiveUpdates } from "@/hooks/use-panel-updates"
import { useState } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Badge, Button, Input, LinkButton, Select, Table, Tabs } from "@cloudflare/kumo"
import { ArchiveReview, type ArchiveIntent } from "@/components/archive-review"
import { ProgressBar } from "@/components/controls"
import { EmptyState, QueryFeedback, SectionSkeleton } from "@/components/feedback"
import { AdjustmentsHorizontalIcon, CircleCheckFilledIcon, DownloadIcon, HistoryIcon } from "@/components/icons"
import { ConfirmDialog, Modal, ModalClose } from "@/components/modal"
import { Page } from "@/components/page"
import { Section } from "@/components/section"
import {
  needsImmediateAction,
  activityFilters,
  activityLabels,
  auditOutcome,
  incidentDestination,
  incidentTitle,
  jobDestination,
  operationTitle,
  ranges,
  states,
} from "@/lib/activity"
import { api } from "@/lib/api"
import type { AuditEventDto, IncidentDto, JobDto, ServerSummaryDto } from "@/lib/contracts"
import { formatDate } from "@/lib/format"
import { isTerminalJob } from "@/lib/job-lifecycle"
import { toast } from "@/lib/toast"

type Action = { operation: "cancel" | "retry" | "recover"; id: string; subject: string }
type Lookup = (id?: string | null) => ServerSummaryDto | undefined
const label = (server: ServerSummaryDto | undefined, id?: string | null) =>
  server?.name ?? (id ? `Server ${id.slice(0, 8)}` : "Panel")
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const patch = (params: URLSearchParams, values: Record<string, string>) => {
  const next = new URLSearchParams(params)
  for (const [key, value] of Object.entries(values)) {
    if (value) next.set(key, value)
    else next.delete(key)
  }
  return next
}

function JobStateBadge({ job }: { job: JobDto }) {
  const variant =
    job.state === "Failed" || job.state === "Interrupted"
      ? "error"
      : job.state === "Completed"
        ? "success"
        : job.state === "Running"
          ? "info"
          : "neutral"
  return (
    <Badge variant={variant} appearance="dot">
      {job.state}
    </Badge>
  )
}

function JobDetails({ job }: { job: JobDto }) {
  return (
    <div className="grid gap-1 text-sm wrap-anywhere">
      {job.message && job.message !== job.state && <p>{job.message}</p>}
      {job.error && <p className="text-kumo-danger">{job.error}</p>}
      {job.retryUnavailableReason && <p className="text-kumo-subtle">{job.retryUnavailableReason}</p>}
      {job.state === "Running" && <ProgressBar label="Progress" value={job.progress} className="mt-1 max-w-64" />}
      {!job.message && !job.error && job.state !== "Running" && (
        <span className="text-kumo-subtle">No additional details</span>
      )}
    </div>
  )
}

function IncidentList({
  items,
  lookup,
  onRecover,
  blocked,
}: {
  items: IncidentDto[]
  lookup: Lookup
  onRecover: (action: Action) => void
  blocked: boolean
}) {
  return (
    <ul className="divide-y divide-kumo-hairline">
      {items.map((incident) => {
        const server = lookup(incident.serverId)
        const fix = incidentDestination(incident)
        const name = label(server, incident.serverId)
        const closed = !!incident.resolvedAt
        const stopped = server && ["Stopped", "Crashed", "Error"].includes(server.state)
        return (
          <li key={incident.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-4 text-sm">
            <div className="grid min-w-0 flex-1 basis-72 gap-1.5 wrap-anywhere">
              <div className="flex flex-wrap items-center gap-2">
                <Badge appearance="dot" variant={closed ? "neutral" : "error"}>
                  {closed ? "Resolved" : "Open"}
                </Badge>
                <h3 className="text-base font-medium">{incidentTitle(incident.code)}</h3>
                {!closed && needsImmediateAction(incident.code) && (
                  <strong className="text-kumo-danger">Act now</strong>
                )}
              </div>
              <p>{incident.message}</p>
              <p className="text-kumo-subtle">
                {name} · Opened {formatDate(incident.openedAt)}
                {incident.resolvedAt && ` · Resolved ${formatDate(incident.resolvedAt)}`}
              </p>
              {incident.noticeError && (
                <p className="text-kumo-danger">
                  {incident.noticeError}{" "}
                  {incident.nextNoticeAt && `Next alert attempt ${formatDate(incident.nextNoticeAt)}.`}
                </p>
              )}
              <details className="text-kumo-subtle">
                <summary className="w-fit cursor-pointer">Incident details</summary>
                <code>
                  {incident.code} · {incident.id}
                </code>
              </details>
            </div>
            <div className="flex flex-wrap gap-2">
              {fix && (!incident.serverId || server) && (
                <LinkButton size="sm" href={fix.to}>
                  {fix.label}
                </LinkButton>
              )}
              {!closed && incident.code === "RECOVERY_REQUIRED" && server && (
                <div className="grid gap-1">
                  <Button
                    size="sm"
                    disabled={blocked || !stopped || !!server.activeJobId}
                    onClick={() => onRecover({ id: server.id, subject: server.name, operation: "recover" })}
                  >
                    Retry recovery
                  </Button>
                  {!stopped && <span className="text-kumo-subtle">Stop the instance first.</span>}
                </div>
              )}
            </div>
          </li>
        )
      })}
    </ul>
  )
}

function AuditTable({ items, servers }: { items: AuditEventDto[]; servers: ServerSummaryDto[] }) {
  return (
    <Table className="record-table">
      <Table.Header>
        <Table.Row>
          <th scope="col">Time</th>
          <th scope="col">Actor</th>
          <th scope="col">Action and target</th>
          <th scope="col">Outcome</th>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {items.map((event) => {
          const outcome = auditOutcome(event.outcome)
          // Also suppress command arguments from an older panel during a rolling upgrade.
          const target = event.action === "console-command" ? event.target.split(":", 1)[0] : event.target
          const server = servers.find((s) => target.toLowerCase().includes(s.id.toLowerCase()))
          return (
            <Table.Row key={event.id}>
              <Table.Cell data-label="Time" className="whitespace-normal text-kumo-subtle">
                {formatDate(event.timestamp)}
              </Table.Cell>
              <Table.Cell data-label="Actor" className="wrap-anywhere whitespace-normal">
                {event.actor}
              </Table.Cell>
              <Table.Cell data-field="title" className="max-w-lg wrap-anywhere whitespace-normal">
                <div className="grid gap-1">
                  <span className="font-medium">
                    {event.action}
                    {server && (
                      <>
                        {" "}
                        ·{" "}
                        <Link to={`/servers/${server.id}`} className="text-kumo-link underline">
                          {server.name}
                        </Link>
                      </>
                    )}
                  </span>
                  <details className="text-sm text-kumo-subtle">
                    <summary className="w-fit cursor-pointer">Technical details</summary>
                    <div className="mt-1 grid gap-1">
                      <code>{target}</code>
                      <span>Outcome · {event.outcome}</span>
                      {event.correlationId && (
                        <span>
                          Request ID · <code>{event.correlationId}</code>
                        </span>
                      )}
                    </div>
                  </details>
                </div>
              </Table.Cell>
              <Table.Cell data-field="status">
                <Badge variant={outcome.variant}>{outcome.label}</Badge>
              </Table.Cell>
            </Table.Row>
          )
        })}
      </Table.Body>
    </Table>
  )
}
export function ActivityPage() {
  const [params, setParams] = useSearchParams()
  const { view, q, state, hours, server, kind, query, job, filtered } = activityFilters(params)
  const [showFilters, setShowFilters] = useState(false)
  const [restore, setRestore] = useState<ArchiveIntent>()
  const [confirm, setConfirm] = useState<Action>()
  const client = useQueryClient()
  const servers = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  const live = useLiveUpdates()
  const history = useQuery({
    queryKey: ["activity", view, query],
    queryFn: ({ signal }) => api.activity(view, query, signal),
    refetchInterval: (q) =>
      view === "jobs" && q.state.data?.items.some((item) => "state" in item && !isTerminalJob(item.state))
        ? 3000
        : live && view === "jobs" ? false : 20000,
  })
  const details = useQuery({
    queryKey: ["job", job],
    enabled: !!job,
    queryFn: ({ signal }) => api.job(job!, signal),
    refetchInterval: (query) => (isTerminalJob(query.state.data?.state) ? false : 2000),
  })
  const lookup: Lookup = (id) => servers.data?.find((s) => s.id === id)
  const set = (values: Record<string, string>, replace = false) =>
    setParams(patch(params, { page: "", ...values }), { replace })
  const setJob = (id: string) => setParams(patch(params, { view: "jobs", job: id }), { replace: !!job })
  const data = history.data
  const current = data?.page ?? 1
  const pages = data ? Math.ceil(data.total / data.pageSize) : 1
  const action = useMutation({
    mutationFn: async ({ operation, id }: Action) => {
      if (operation === "recover") {
        await api.recoverServer(id)
        return
      }
      if (operation === "cancel") {
        await api.cancelJob(id)
        return
      }
      return await api.retryJob(id)
    },
    onSuccess: (created, { operation }) => {
      for (const key of ["activity", "incidents", "jobs", "job", "servers", "server"])
        void client.invalidateQueries({ queryKey: [key] })
      setConfirm(undefined)
      toast.success(
        operation === "recover"
          ? "Recovery completed"
          : operation === "cancel"
            ? "Cancellation requested"
            : "Retry queued"
      )
      if (created) setJob(created.id)
    },
  })
  const review = (intent: Action) => {
    action.reset()
    setConfirm(intent)
  }
  const loading = action.isPending || history.isError
  const actionsFor = (item: JobDto) => {
    const destination = jobDestination(item)
    const server = lookup(item.serverId)
    const subject = operationTitle(item.type) + " · " + label(server, item.serverId)
    const disabled = loading || details.isError
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        {destination && (!item.serverId || server) && (
          <LinkButton size="sm" variant="ghost" href={destination.to}>
            {destination.label}
          </LinkButton>
        )}
        {(item.type === "ServerExport" || item.type === "InstancesExport") && item.state === "Completed" && (
          <LinkButton size="sm" icon={DownloadIcon} href={api.exportDownloadUrl(item.id)} download>
            Download export
          </LinkButton>
        )}
        {item.canCancel && (
          <Button
            size="sm"
            variant="secondary-destructive"
            disabled={disabled}
            onClick={() => review({ id: item.id, operation: "cancel", subject })}
          >
            Cancel
          </Button>
        )}
        {item.canRetry &&
          (item.type === "Restore" ? (
            item.serverId && item.restoreBackupId ? (
              <Button
                size="sm"
                disabled={disabled}
                onClick={() =>
                  setRestore({
                    operation: "Restore",
                    serverIds: [item.serverId!],
                    backupId: item.restoreBackupId!,
                    retryJobId: item.id,
                  })
                }
              >
                Review restore
              </Button>
            ) : (
              <span className="text-sm text-kumo-subtle">Source unavailable</span>
            )
          ) : (
            <Button size="sm" disabled={disabled} onClick={() => review({ id: item.id, operation: "retry", subject })}>
              Retry
            </Button>
          ))}
      </div>
    )
  }
  const jobs = (items: JobDto[]) => (
    <Table className="record-table">
      <Table.Header>
        <Table.Row>
          <th scope="col">Operation</th>
          <th scope="col">State</th>
          <th scope="col">Details</th>
          <th scope="col">
            <span className="sr-only">Actions</span>
          </th>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {items.map((item) => (
          <Table.Row key={item.id}>
            <Table.Cell data-field="title" className="whitespace-normal">
              <div className="grid gap-1 wrap-anywhere">
                <Link
                  to={`/activity?${patch(params, { view: "jobs", job: item.id })}`}
                  className="w-fit font-medium text-kumo-link underline"
                  aria-label={`View ${operationTitle(item.type)} job ${item.id.slice(0, 8)}`}
                >
                  {operationTitle(item.type)}
                </Link>
                <span className="text-sm text-kumo-subtle">
                  {label(lookup(item.serverId), item.serverId)}
                  {item.createdAt && ` · ${formatDate(item.createdAt)}`}
                </span>
              </div>
            </Table.Cell>
            <Table.Cell data-field="status">
              <JobStateBadge job={item} />
            </Table.Cell>
            <Table.Cell data-field="wide" data-label="Details" className="max-w-md whitespace-normal">
              <JobDetails job={item} />
            </Table.Cell>
            <Table.Cell data-field="actions" className="whitespace-normal">
              {actionsFor(item)}
            </Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  )

  const kindLabel = view === "jobs" ? operationTitle : view === "incidents" ? incidentTitle : (raw: string) => raw
  const filterCount = [server, kind, hours !== "0", state !== states[view][0]].filter(Boolean).length
  const clear = () => setParams({ view })
  const detail = details.data
  const noOpen = view === "incidents" && !filtered && data?.openCount === 0
  const changeView = (value: string) => set({ view: value, job: "", state: "", kind: "", q: "" })
  const openTitle = data ? `${data.openCount} open ${data.openCount === 1 ? "incident" : "incidents"} overall` : ""
  const rows = data?.items ?? []

  return (
    <Page
      title="Activity"
      description="Investigate issues, track operations and review administrator actions."
      actions={
        data && !history.isError ? (
          <Link
            className={data.openCount ? "text-sm text-kumo-danger underline" : "text-sm text-kumo-subtle underline"}
            to="/activity"
          >
            {openTitle}
          </Link>
        ) : undefined
      }
    >
      <QueryFeedback query={servers} title="Server names unavailable" />
      <Tabs
        value={view}
        onValueChange={changeView}
        variant="underline"
        tabs={Object.entries(activityLabels).map(([value, label]) => ({ value, label }))}
      />
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-3 @3xl:grid-cols-3 @6xl:grid-cols-[1.5fr_1fr_1fr_1fr_1fr_auto]">
        <div className="min-w-0">
          <Input
            type="search"
            label="Search activity"
            maxLength={160}
            value={q}
            placeholder={
              view === "jobs"
                ? "Job ID or message"
                : view === "audit"
                  ? "Actor, target or request ID"
                  : "Message or code"
            }
            onChange={(e) => set({ q: e.target.value }, true)}
          />
        </div>
        <Button
          className="@3xl:hidden"
          icon={AdjustmentsHorizontalIcon}
          aria-controls="activity-filters"
          aria-expanded={showFilters}
          onClick={() => setShowFilters(!showFilters)}
        >
          Filters{filterCount > 0 ? ` (${filterCount})` : ""}
        </Button>
        <div
          id="activity-filters"
          className={`col-span-full grid-cols-2 items-end gap-3 @3xl:contents ${showFilters ? "grid" : "hidden"}`}
        >
          <Select
            className="w-full min-w-0"
            label="Server"
            value={server || "all"}
            onValueChange={(value) => set({ server: value === "all" ? "" : (value ?? ""), kind: "" })}
            items={[
              { value: "all", label: "All servers" },
              ...(servers.data ?? []).map((s) => ({ value: s.id, label: s.name })),
              ...(server && !lookup(server) ? [{ value: server, label: label(undefined, server) }] : []),
            ]}
          />
          <Select
            className="w-full min-w-0"
            label="Time range"
            value={hours}
            onValueChange={(value) => set({ hours: value ?? "0", kind: "" })}
            items={Object.entries(ranges).map(([value, label]) => ({ value, label }))}
          />
          <Select
            className="w-full min-w-0"
            label="Type"
            value={kind || "all"}
            onValueChange={(value) => set({ kind: value === "all" ? "" : (value ?? "") })}
            items={[
              { value: "all", label: "All types" },
              ...Array.from(new Set([...(data?.kinds ?? []), ...(kind ? [kind] : [])])).map((value) => ({
                value,
                label: kindLabel(value),
              })),
            ]}
          />
          <Select
            className="w-full min-w-0"
            label={view === "audit" ? "Outcome" : "State"}
            value={state}
            onValueChange={(value) => set({ state: value ?? "" })}
            items={states[view].map((value) => ({ value, label: capitalize(value) }))}
          />
          <Button variant="ghost" disabled={!filtered && current === 1} onClick={clear}>
            Clear filters
          </Button>
        </div>
      </div>
      <QueryFeedback query={history} title={`${activityLabels[view]} unavailable`} />
      {history.isLoading ? (
        <SectionSkeleton rows={4} />
      ) : (
        data && (
          <Section
            title={activityLabels[view]}
            flush
            description={
              view === "audit"
                ? `Changes are kept for ${data.retentionDays} days. Console arguments are hidden. Open technical details for request IDs.`
                : view === "incidents"
                  ? "Time filters use the opening date. Resolved incidents are kept for 30 days."
                  : "Open an operation for its job ID, progress and retry history."
            }
            actions={
              <span role="status" className="text-sm text-kumo-subtle">
                {data.total} {data.total === 1 ? "result" : "results"}
              </span>
            }
            footer={
              pages > 1 && (
                <>
                  <span className="text-sm">
                    Page {current} of {pages}
                  </span>
                  <div className="flex gap-2">
                    <Button size="sm" disabled={current === 1} onClick={() => set({ page: String(current - 1) })}>
                      Previous
                    </Button>
                    <Button size="sm" disabled={current >= pages} onClick={() => set({ page: String(current + 1) })}>
                      Next
                    </Button>
                  </div>
                </>
              )
            }
          >
            {rows.length ? (
              view === "incidents" ? (
                <IncidentList
                  items={rows as IncidentDto[]}
                  lookup={lookup}
                  onRecover={review}
                  blocked={loading || servers.isError}
                />
              ) : view === "jobs" ? (
                jobs(rows as JobDto[])
              ) : (
                <AuditTable items={rows as AuditEventDto[]} servers={servers.data ?? []} />
              )
            ) : (
              !history.isError && (
                <EmptyState
                  inset
                  size="sm"
                  icon={noOpen ? <CircleCheckFilledIcon /> : <HistoryIcon />}
                  title={
                    noOpen
                      ? "Nothing needs attention"
                      : filtered
                        ? "No matching activity"
                        : view === "audit"
                          ? "No administrative history"
                          : "No operations yet"
                  }
                  description={
                    noOpen
                      ? "Review resolved issues by changing the state filter."
                      : filtered
                        ? "Try a different time range or remove a filter."
                        : "Activity will appear here when recorded."
                  }
                  action={
                    filtered ? (
                      <Button onClick={clear}>Show all {activityLabels[view].toLowerCase()}</Button>
                    ) : undefined
                  }
                />
              )
            )}
          </Section>
        )
      )}
      <Modal
        open={!!job}
        onOpenChange={(open) => {
          if (!open) setJob("")
        }}
        title={detail ? operationTitle(detail.type) + " job" : "Job details"}
        description={detail ? label(lookup(detail.serverId), detail.serverId) : undefined}
        footer={<ModalClose>Close</ModalClose>}
      >
        <QueryFeedback query={details} title="Job unavailable" />
        {details.isLoading ? (
          <SectionSkeleton header={false} rows={3} />
        ) : (
          detail && (
            <div className="grid gap-3 text-sm wrap-anywhere">
              <div className="flex flex-wrap items-center gap-2">
                <JobStateBadge job={detail} />
                <code>{detail.id}</code>
              </div>
              <p className="text-kumo-subtle">
                Created {formatDate(detail.createdAt)} · Updated {formatDate(detail.updatedAt)}
              </p>
              <JobDetails job={detail} />
              {detail.retryOf && (
                <Link className="text-kumo-link underline" to={`/activity?job=${detail.retryOf}`}>
                  View original job
                </Link>
              )}
              {actionsFor(detail)}
            </div>
          )
        )}
      </Modal>
      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open) setConfirm(undefined)
        }}
        closeOnConfirm={false}
        pending={action.isPending}
        title={
          confirm?.operation === "recover"
            ? "Retry recovery?"
            : confirm?.operation === "retry"
              ? "Retry this job?"
              : "Request cancellation?"
        }
        description={
          confirm &&
          `${confirm.subject}. ${confirm.operation === "recover" ? "Recheck interrupted changes and restore staged files where possible. Keep the server stopped." : confirm.operation === "retry" ? "A new job will use the previous inputs if they are still valid." : "Work already completed may be retained. Follow the job until cancellation finishes."}`
        }
        confirmLabel={
          confirm?.operation === "recover"
            ? "Retry recovery"
            : confirm?.operation === "retry"
              ? "Queue retry"
              : "Request cancellation"
        }
        onConfirm={() => confirm && action.mutate(confirm)}
      >
        {action.error && (
          <p role="alert" className="text-sm text-kumo-danger">
            {action.error.message}
          </p>
        )}
      </ConfirmDialog>
      <ArchiveReview target={restore} onChange={setRestore} onQueued={(queued) => setJob(queued.id)} />
    </Page>
  )
}
