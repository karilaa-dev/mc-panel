import { useEffect } from "react"
import {
  skipToken,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query"
import { api } from "@/lib/api"
import type { JobDto, ServerSummaryDto } from "@/lib/contracts"
import { forgetRequest, pendingRequest, rememberRequest } from "@/lib/pending-requests"
import { createClientRequestId } from "@/lib/client-request-id"
import { isTerminalJob } from "@/lib/job-lifecycle"
import { toast } from "@/lib/toast"

export type LifecycleAction = "start" | "stop" | "restart" | "update"

export const pendingLifecycleLabels: Record<NonNullable<ServerSummaryDto["activeAction"]>, string> = {
  backup: "Backing up…",
  restore: "Restoring…",
  serverexport: "Exporting…",
  modpackrepair: "Repairing pack…",
  gateupdate: "Changing Gate version…",
  start: "Starting…",
  stop: "Stopping…",
  restart: "Restarting…",
  update: "Updating…",
}

type Submission = { serverId: string; action: LifecycleAction; requestId: string; revision?: string }
type Receipt = {
  requestId?: string
  serverId: string
  action: NonNullable<ServerSummaryDto["activeAction"]>
  jobId: string
}
type LifecycleRequest = Receipt | (Submission & { unknown?: boolean })

const intentKey = (serverId?: string) => ["server-lifecycle-intent", serverId] as const
const resultKey = (serverId?: string) => ["server-lifecycle-result", serverId] as const

const requestScope = (id: string) => "lifecycle/" + id
function restoredRequest(client: QueryClient, id?: string): LifecycleRequest | null {
  if (!id) return null
  const receipt = pendingRequest(client, requestScope(id))
  if (!receipt) return null
  const { action, requestId } = receipt
  if (action === "start" || action === "stop" || action === "restart" || action === "update")
    return { serverId: id, action, requestId, unknown: true }
  return null
}

function replace(client: QueryClient, previous: LifecycleRequest, next: LifecycleRequest | null) {
  // A late response from an old page must not replace a newer operation or
  // restore session state that was removed by a logout.
  if (client.getQueryData(intentKey(previous.serverId)) !== previous) return false
  if (!next) forgetRequest(client, requestScope(previous.serverId), previous.requestId)
  client.setQueryData(intentKey(previous.serverId), next)
  return true
}

function refresh(client: QueryClient, id: string) {
  void client.invalidateQueries({ queryKey: ["server", id] })
  void client.invalidateQueries({ queryKey: ["servers"] })
}

/** Track the accepted job through transitions, including when the user switches tools. */
export function useServerLifecycle(server?: Pick<ServerSummaryDto, "id" | "state" | "activeJobId" | "activeAction">) {
  const client = useQueryClient()
  const id = server?.id
  const activeId = server?.activeJobId
  const activeAction = server?.activeAction
  const mutationKey = ["server-lifecycle", id]
  const sending = useIsMutating({ mutationKey, exact: true }) > 0
  const { data: pending } = useQuery<LifecycleRequest | null>({
    queryKey: intentKey(id),
    queryFn: skipToken,
    structuralSharing: false,
    initialData: () => restoredRequest(client, id),
  })
  const { data: result } = useQuery<JobDto | null>({ queryKey: resultKey(id), queryFn: skipToken })
  const unknown = pending && "unknown" in pending && pending.unknown ? pending : undefined
  const requestId = unknown?.requestId
  const lookup = useQuery({
    queryKey: ["lifecycle-receipt", id, requestId],
    queryFn: requestId ? ({ signal }) => api.jobByRequest(requestId, signal) : skipToken,
    retry: false,
    refetchInterval: (q) => (q.state.data || q.state.errorUpdateCount >= 3 ? false : 3000),
  })
  useEffect(() => {
    const job = lookup.data
    if (
      !unknown ||
      !job ||
      job.serverId !== unknown.serverId ||
      (job.type.toLowerCase() !== unknown.action && !(job.type === "GateUpdate" && unknown.action === "update"))
    )
      return
    if (
      replace(client, unknown, {
        requestId: unknown.requestId,
        serverId: unknown.serverId,
        action: unknown.action,
        jobId: job.id,
      })
    ) {
      client.setQueryData(["job", job.id], job)
      refresh(client, unknown.serverId)
    }
  }, [client, unknown, lookup.data])

  const jobId = pending && "jobId" in pending ? pending.jobId : !pending ? (activeId ?? undefined) : undefined
  const status = useQuery({
    queryKey: ["job", jobId],
    queryFn: jobId ? ({ signal }) => api.job(jobId, signal) : skipToken,
    staleTime: 0,
    retry: 1,
    refetchInterval: (q) => (jobId && !isTerminalJob(q.state.data?.state) ? 2000 : false),
  })
  const job = status.data
  useEffect(() => {
    // Retain work discovered on reload after the state response stops advertising
    // the active id. The job is the source of truth for completion and failure.
    if (
      pending ||
      !id ||
      !activeId ||
      !activeAction ||
      result?.id === activeId ||
      isTerminalJob(job?.state) ||
      client.getQueryData(intentKey(id))
    )
      return
    client.setQueryData(intentKey(id), { serverId: id, action: activeAction, jobId: activeId })
  }, [pending, id, activeId, activeAction, result?.id, job?.state, client])
  useEffect(() => {
    if (!pending || !("jobId" in pending) || !job || job.id !== pending.jobId || !isTerminalJob(job.state)) return
    if (!replace(client, pending, null)) return
    client.setQueryData(resultKey(pending.serverId), job)
    refresh(client, pending.serverId)
  }, [job, pending, client])

  const mutation = useMutation({
    mutationKey,
    mutationFn: ({ serverId, action, requestId, revision }: Submission) =>
      revision ? api.lifecycle(serverId, action, requestId, revision) : api.lifecycle(serverId, action, requestId),
    onSuccess: (accepted, request) => {
      if (!replace(client, request, { ...request, jobId: accepted.id })) return
      client.setQueryData<JobDto>(["job", accepted.id], (old) => (isTerminalJob(old?.state) ? old : accepted))
      refresh(client, request.serverId)
    },
    onError: (error, request) => {
      if ("code" in error && error.code === "OUTCOME_UNKNOWN") {
        if (!replace(client, request, { ...request, unknown: true })) return
      } else {
        if (!replace(client, request, null)) return
        toast.error(error.message)
      }
      refresh(client, request.serverId)
    },
  })
  function send(request: Submission) {
    if (client.isMutating({ mutationKey, exact: true })) return
    rememberRequest(client, requestScope(request.serverId), request.action, request.requestId)
    client.setQueryData(resultKey(request.serverId), null)
    client.setQueryData(intentKey(request.serverId), request)
    mutation.mutate(request)
  }
  const current =
    pending?.action ??
    (activeId && activeId !== result?.id && !isTerminalJob(job?.state) ? (activeAction ?? undefined) : undefined)
  return {
    run: (action: LifecycleAction, revision?: string) => {
      if (!id || current || client.getQueryData(intentKey(id))) return
      send({ serverId: id, action, requestId: createClientRequestId(), revision })
    },
    pendingAction: current,
    jobId: current ? jobId : undefined,
    job,
    busy: !!current || sending,
    unknown: !!unknown,
    checking: lookup.isFetching,
    check: () => void lookup.refetch(),
    retry:
      unknown &&
      (unknown.action !== "update" || !!unknown.revision) &&
      !lookup.isFetching &&
      lookup.error &&
      "status" in lookup.error &&
      lookup.error.status === 404 &&
      !activeId
        ? () =>
            send({
              serverId: unknown.serverId,
              action: unknown.action,
              requestId: unknown.requestId,
              revision: unknown.revision,
            })
        : undefined,
    jobUnavailable: !!jobId && status.isError,
    release:
      pending && !activeId && ((unknown && lookup.isError) || status.isError)
        ? () => {
            replace(client, pending, null)
          }
        : undefined,
    result: current ? null : result,
    dismiss: () => client.setQueryData(resultKey(id), null),
  }
}
