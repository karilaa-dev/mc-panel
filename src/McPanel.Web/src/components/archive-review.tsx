import { forgetRequest, pendingRequest, rememberRequest } from "@/lib/pending-requests"
import { createClientRequestId } from "@/lib/client-request-id"
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Button, LinkButton } from "@cloudflare/kumo"
import { api } from "@/lib/api"
import type { ArchivePlanRequest, BackupDto, JobDto } from "@/lib/contracts"
import { criticalExclusions } from "@/lib/backup-exclusions"
import { formatBytes, formatDate } from "@/lib/format"
import { toast } from "@/lib/toast"
import { DetailList } from "./section"
import { Modal, ModalClose } from "./modal"
import { QueryFeedback, Skeleton } from "./feedback"

export type ArchiveIntent = ArchivePlanRequest & { retryJobId?: string }
const reviewTitles = {
  Restore: "Restore this backup?",
  Backup: "Review backup",
  ServerExport: "Review server export",
  InstancesExport: "Review instance export",
}
const submitLabels = {
  Restore: "Restore backup",
  Backup: "Start backup",
  ServerExport: "Start export",
  InstancesExport: "Start export",
}

function KeptPaths({ backup }: { backup: BackupDto }) {
  const paths = backup.excludedPaths ?? []
  if (!paths.length) return <p className="text-sm">This snapshot replaces all instance files.</p>
  return (
    <div className="flex flex-col gap-2 rounded-lg p-3 ring ring-kumo-hairline">
      <p className="text-sm font-medium text-kumo-default">Kept as they are now</p>
      <p className="text-sm text-pretty text-kumo-subtle">
        This backup left these paths out. Restoring keeps the current files there, including changes and new files, and
        replaces everything else.
      </p>
      <ul
        aria-label="Paths kept during restore"
        className="flex max-h-40 flex-col gap-1 overflow-y-auto font-mono text-sm [overflow-wrap:anywhere] text-kumo-default"
      >
        {paths.map((path) => (
          <li key={path}>{path}</li>
        ))}
      </ul>
    </div>
  )
}

export function ArchiveReview({
  target,
  onChange,
  onQueued,
}: {
  target?: ArchiveIntent
  onChange: (next?: ArchiveIntent) => void
  onQueued?: (job: JobDto) => void
}) {
  const client = useQueryClient()
  const operation = target?.operation ?? "Backup"
  const id = target?.serverIds[0] ?? ""
  const restore = operation === "Restore"
  const backups = useQuery({
    queryKey: ["backups", id],
    queryFn: ({ signal }) => api.backups(id, signal),
    enabled: restore && !!id,
  })
  const backup = backups.data?.find((row) => row.id === target?.backupId)
  const plan = useQuery({
    queryKey: ["archive-plan", target],
    queryFn: ({ signal }) =>
      api.archivePlan({ operation, serverIds: target!.serverIds, backupId: target?.backupId }, signal),
    enabled: !!target,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  })
  const intentKey = [
    "archive-request",
    operation,
    target?.serverIds.slice().sort(),
    target?.backupId,
    target?.retryJobId,
  ] as const
  const scope = JSON.stringify(intentKey)
  const { data: unconfirmed } = useQuery<string | null>({
    queryKey: intentKey,
    queryFn: skipToken,
    gcTime: 30 * 60_000,
    initialData: () => (target ? (pendingRequest(client, scope)?.requestId ?? null) : null),
  })
  function accepted(job: JobDto, request: ArchiveIntent, requestId: string) {
    forgetRequest(client, scope, requestId)
    if (!client.getQueryState(intentKey)) return
    client.setQueryData(intentKey, null)
    client.setQueryData(["job", job.id], job)
    for (const key of ["jobs", "servers", "server", "backups", "exports", "activity"])
      void client.invalidateQueries({ queryKey: [key] })
    const task = request.operation === "Restore" ? "Restore" : request.operation === "Backup" ? "Backup" : "Export"
    toast.message(`${task} ${job.state.toLowerCase()}`, { description: "View the job in Activity." })
    onQueued?.(job)
    onChange()
  }
  const lookup = useMutation({
    mutationFn: async ({ requestId, intent }: { requestId: string; intent: ArchiveIntent }) => {
      const job = await api.jobByRequest(requestId)
      if (
        job.type !== intent.operation ||
        (intent.operation !== "InstancesExport" && job.serverId !== intent.serverIds[0]) ||
        (intent.operation === "Restore" && job.restoreBackupId !== intent.backupId)
      ) {
        throw new Error("The job does not match this review. Check Activity.")
      }
      return job
    },
    onSuccess: (job, { intent, requestId }) => accepted(job, intent, requestId),
  })
  const queue = useMutation({
    mutationFn: ({ request, requestId }: { request: ArchiveIntent; requestId: string }) => {
      rememberRequest(client, scope, request.operation, requestId)
      switch (request.operation) {
        case "Restore":
          return request.retryJobId
            ? api.retryJob(request.retryJobId, request.backupId, requestId)
            : api.restoreBackup(request.serverIds[0], request.backupId!, requestId)
        case "Backup":
          return api.createBackup(request.serverIds[0], requestId)
        case "ServerExport":
          return api.exportServer(request.serverIds[0], requestId)
        case "InstancesExport":
          return api.exportInstances({ all: false, serverIds: request.serverIds }, requestId)
      }
    },
    onSuccess: (job, { request, requestId }) => accepted(job, request, requestId),
    onError: (error, { request, requestId }) => {
      if (!client.getQueryState(intentKey)) return
      if ("code" in error && error.code === "OUTCOME_UNKNOWN") {
        client.setQueryData(intentKey, requestId)
        lookup.mutate({ requestId, intent: request })
      } else if (!unconfirmed) forgetRequest(client, scope, requestId)
      void plan.refetch()
    },
  })
  const busy = queue.isPending || lookup.isPending
  const retryAllowed =
    lookup.variables?.requestId === unconfirmed &&
    lookup.error &&
    "status" in lookup.error &&
    lookup.error.status === 404
  const data = plan.data
  const slots = data?.instances.filter((row) => row.retainedBackup).length ?? 0
  const disabled =
    busy ||
    (!!unconfirmed && !retryAllowed) ||
    !data?.ready ||
    plan.isFetching ||
    plan.isError ||
    !target ||
    (restore &&
      (!backup || backups.isError || backups.isFetching || backup.available === false || backup.state !== "Completed"))
  const include = () => {
    if (target && data)
      onChange({
        ...target,
        operation: "InstancesExport",
        serverIds: [...new Set([...target.serverIds, ...data.omitted.map((item) => item.id)])],
      })
  }
  return (
    <Modal
      open={!!target}
      title={reviewTitles[operation]}
      size="xl"
      dismissible={!busy}
      description={
        restore
          ? "Keep this instance stopped for the whole restore. The panel pins the source and makes a pinned safety backup before replacing files."
          : "Estimates use the current files and uncompressed size. The panel checks again before writing."
      }
      onOpenChange={(open) => {
        if (!open && !busy) {
          queue.reset()
          lookup.reset()
          onChange()
        }
      }}
      footer={
        <>
          <ModalClose disabled={busy} />
          {unconfirmed && (
            <Button
              loading={lookup.isPending}
              disabled={busy}
              onClick={() => target && lookup.mutate({ requestId: unconfirmed, intent: target })}
            >
              Look up job
            </Button>
          )}
          <Button
            loading={queue.isPending}
            variant={restore ? "destructive" : "primary"}
            disabled={!!disabled}
            onClick={() =>
              target && queue.mutate({ request: target, requestId: unconfirmed ?? createClientRequestId() })
            }
          >
            {unconfirmed ? "Retry same request" : submitLabels[operation]}
          </Button>
        </>
      }
    >
      {unconfirmed && (
        <div className="grid gap-2 text-sm" role="alert">
          <strong>Request unconfirmed</strong>
          <p>
            {lookup.isPending
              ? "Looking for the original job…"
              : retryAllowed
                ? "No receipt yet. Retry only with the same request after checking Activity."
                : (lookup.error?.message ?? "Look up the original job before starting another operation.")}
          </p>
          <LinkButton
            className="w-fit"
            href={`/activity?view=jobs${operation === "InstancesExport" ? "" : "&server=" + id}`}
          >
            Check Activity
          </LinkButton>
        </div>
      )}
      {restore && (
        <>
          <QueryFeedback query={backups} title="Could not check the restore source" />
          {backup ? (
            <div className="flex flex-col gap-2">
              <p className="font-medium wrap-anywhere">
                {backup.fileName} · {formatDate(backup.createdAt)} · {formatBytes(backup.size)}
              </p>
              {backup.available === false && <p role="alert">The source file is missing.</p>}
              <KeptPaths backup={backup} />
            </div>
          ) : (
            backups.isSuccess && (
              <p role="alert">The original backup is no longer available. Choose a different recovery point.</p>
            )
          )}
        </>
      )}
      <QueryFeedback query={plan} title="Could not estimate archive storage" />
      {plan.isLoading ? (
        <>
          <p role="status">Measuring instance files…</p>
          <Skeleton className="h-24" />
        </>
      ) : (
        data && (
          <>
            <div className="flex flex-col gap-3">
              {data.instances.map((row) => (
                <div key={row.id} className="flex flex-col gap-1 text-sm">
                  <p className="font-medium wrap-anywhere">
                    {row.name} · {formatBytes(row.bytes)}
                  </p>
                  {row.blocker && <p className="text-kumo-danger">{row.blocker}</p>}
                  {operation === "Backup" && (
                    <p className="wrap-anywhere text-kumo-subtle">
                      {row.excludedPaths.length
                        ? `Skipped in this backup · ${row.excludedPaths.join(", ")}`
                        : "Includes all instance paths"}
                    </p>
                  )}
                  {criticalExclusions(row.excludedPaths).length > 0 && (
                    <p className="text-kumo-danger">
                      Check the excluded world, software or settings paths before proceeding.
                    </p>
                  )}
                  {row.velocity && operation.endsWith("Export") && (
                    <p>
                      Check Velocity’s configured backend addresses, forwarding mode and secret after import. External
                      hosts are separate.
                    </p>
                  )}
                  {!!row.cleanup.length && (
                    <p className="wrap-anywhere text-kumo-danger">
                      Retention may remove {row.cleanup.length} older copies · {row.cleanup.join(", ")}
                    </p>
                  )}
                </div>
              ))}
            </div>
            <DetailList
              className="grid-cols-2"
              items={[
                { label: "Source files", value: formatBytes(data.sourceBytes) },
                { label: "Estimated peak space", value: formatBytes(data.peakBytes) },
                { label: "Free on disk", value: formatBytes(data.freeBytes) },
                { label: "Recovery reserve", value: formatBytes(data.reserveBytes) },
                { label: "Other reservations", value: formatBytes(data.inFlightBytes) },
                { label: "New retained copies", value: String(slots) },
              ]}
            />
            {slots > 0 && (
              <p className="text-sm text-kumo-subtle">
                {operation.endsWith("Export")
                  ? "A full export includes excluded files and creates a retained backup for each non-Gate instance. "
                  : ""}
                Retention runs after capture. Final cleanup depends on compressed size.
              </p>
            )}
            {data.peakBytes > data.freeBytes - data.inFlightBytes - data.reserveBytes && (
              <p role="alert" className="text-kumo-danger">
                Free {formatBytes(data.peakBytes + data.inFlightBytes + data.reserveBytes - data.freeBytes)} more or
                wait for other jobs to finish.
              </p>
            )}
            {data.omitted.length > 0 && (
              <div className="grid gap-2 rounded-lg bg-kumo-elevated p-3 text-sm">
                <h3 className="font-medium">Relationships omitted</h3>
                <ul>
                  {data.omitted.map((route, i) => (
                    <li key={i} className="wrap-anywhere">
                      {route.missingProxy ? `Proxy ${route.name} stays behind` : `${route.proxy} → ${route.name}`}
                      {route.defaultRoute ? " · Default route omitted" : ""}
                    </li>
                  ))}
                </ul>
                <p>Recheck proxy routing and forwarding setup after import.</p>
                <Button size="sm" disabled={busy || !!unconfirmed} onClick={include}>
                  Include related instances
                </Button>
              </div>
            )}
            <Button
              size="sm"
              variant="ghost"
              className="self-start"
              disabled={busy}
              loading={plan.isFetching}
              onClick={() => void plan.refetch()}
            >
              Refresh estimate
            </Button>
          </>
        )
      )}
      {queue.error && !unconfirmed && (
        <p role="alert" className="text-sm text-kumo-danger">
          {queue.error.message}
        </p>
      )}
      {target?.retryJobId && <LinkButton href={`/servers/${id}/backups`}>View recovery points</LinkButton>}
    </Modal>
  )
}
