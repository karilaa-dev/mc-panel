import { useServerInterval } from "@/hooks/use-panel-updates"
import { formatCount } from "@/lib/format"
import { serverLifecycle } from "@/lib/server-lifecycle"
import { useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { Link, useParams } from "react-router-dom"
import { Badge, Banner, Button, LinkButton, cn } from "@cloudflare/kumo"
import {
  AlertCircleFilledIcon,
  AlertTriangleFilledIcon,
  ChevronRightIcon,
  ServersIcon,
  PlayerPlayIcon,
  PlayerStopIcon,
  RefreshIcon,
  ShareIcon,
  TrashIcon,
} from "@/components/icons"
import { ApiError, api } from "@/lib/api"
import { isProxyKind, serverKindLabel } from "@/lib/server-kind"
import { ServerRecovery } from "@/components/server-recovery"
import { LifecycleStatus } from "@/components/lifecycle-status"
import { pendingLifecycleLabels, useServerLifecycle } from "@/hooks/use-server-lifecycle"
import { HintButton } from "@/components/controls"
import { QueryFeedback, SectionSkeleton, Skeleton } from "@/components/feedback"
import { ImmediateStopButton, RestartButton } from "@/components/immediate-stop-button"
import { ConfirmDialog } from "@/components/modal"
import { ConsolePreview, OnlinePlayers, ServerMetrics, WorldBanner } from "@/components/overview-panels"
import { contentFrame, Page } from "@/components/page"
import { PublicHostEditor } from "@/components/public-host-editor"
import { DetailList, Section } from "@/components/section"

function OverviewSkeleton() {
  return (
    <Page title="Server overview">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-[7.5rem]" />
        ))}
      </div>
      <SectionSkeleton rows={2} />
      <SectionSkeleton rows={2} />
    </Page>
  )
}

export function ServerOverviewPage() {
  const { serverId = "" } = useParams()
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [reviewUpdate, setReviewUpdate] = useState(false)
  const updatePlan = useQuery({
    queryKey: ["update-plan", serverId],
    queryFn: ({ signal }) => api.updatePlan(serverId, signal),
    enabled: reviewUpdate,
    staleTime: 0,
    retry: false,
  })
  const [deleteError, setDeleteError] = useState<string>()
  const serverQuery = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const { data: server, isPending } = serverQuery
  const lifecycle = useServerLifecycle(server)
  const archives = useQuery({
    queryKey: ["backups", serverId],
    queryFn: ({ signal }) => api.backups(serverId, signal),
    enabled: deleteOpen && server?.kind !== "Gate",
    staleTime: 0,
  })
  const remove = useMutation({
    mutationFn: () => api.deleteServer(serverId),
    onMutate: () => setDeleteError(undefined),
    onSuccess: () => window.location.assign("/"),
    onError: async (error) => {
      try {
        await api.server(serverId)
      } catch (checkError) {
        if (checkError instanceof ApiError && checkError.status === 404) {
          window.location.assign("/")
          return
        }
      }
      setDeleteError(error.message)
    },
  })
  if (isPending) return <OverviewSkeleton />
  if (!server)
    return (
      <Page title="Server overview">
        <QueryFeedback query={serverQuery} title="Could not load server" />
        <Link to="/" className="w-fit text-sm underline">
          Back to dashboard
        </Link>
      </Page>
    )
  const pending = lifecycle.pendingAction
  const stopped = server.state === "Stopped"
  const running = server.state === "Running"
  const canDelete =
    !lifecycle.busy &&
    !server.recoveryRequired &&
    !serverQuery.isError &&
    (server.state === "Stopped" || server.state === "Error" || server.state === "Crashed")
  const lifecycleAction = serverLifecycle[server.state]?.action
  const transitional = serverLifecycle[server.state]?.phase === "transition"
  const primaryLabel = lifecycle.unknown
    ? "Check request"
    : pending
      ? pendingLifecycleLabels[pending]
      : (serverLifecycle[server.state]?.label ?? server.state)

  const runtime = (
    <Section
      title="Runtime details"
      actions={
        !server.recoveryRequired &&
        isProxyKind(server.kind) && (
          <LinkButton
            size="sm"
            variant="ghost"
            icon={ShareIcon}
            href={`/servers/${server.id}/${server.kind === "Gate" ? "backends" : "velocity"}`}
          >
            Backends
          </LinkButton>
        )
      }
    >
      <DetailList
        className="grid-cols-2"
        items={[
          { label: isProxyKind(server.kind) ? "Listener port" : "Game port", value: String(server.port) },
          ...(server.kind === "Velocity"
            ? [
                {
                  label: "Displayed capacity",
                  value: server.maxPlayersKnown === false ? "Unavailable" : `${server.maxPlayers} (display only)`,
                },
              ]
            : []),
          { label: "Start on boot", value: server.startOnBoot ? "Enabled" : "Disabled" },
        ]}
      />
    </Section>
  )

  return (
    <div className={cn(contentFrame, "@container flex flex-col gap-4 pt-4 pb-8 md:gap-5")}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="hidden min-w-0 items-center gap-2.5 text-sm text-kumo-subtle @2xl:flex">
          <Link to="/" className="flex items-center gap-2 hover:text-kumo-default">
            <ServersIcon size={18} />
            Servers
          </Link>
          <ChevronRightIcon size={15} />
          <span className="font-medium text-kumo-default">Overview</span>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {running ? (
            <RestartButton
              server={server}
              busy={lifecycle.busy || serverQuery.isError || !!server.recoveryRequired}
              restart={() => lifecycle.run("restart")}
            />
          ) : (
            <HintButton size="sm" icon={RefreshIcon} disabled hint="Restart is available while the server is running.">
              Restart
            </HintButton>
          )}
          <HintButton
            aria-label={primaryLabel}
            size="sm"
            variant={running ? "secondary-destructive" : "primary"}
            icon={
              pending || transitional
                ? undefined
                : running
                  ? PlayerStopIcon
                  : lifecycleAction === "start"
                    ? PlayerPlayIcon
                    : undefined
            }
            loading={(Boolean(pending) && !lifecycle.unknown) || transitional}
            disabled={
              lifecycle.busy ||
              !lifecycleAction ||
              (!!server.recoveryRequired && lifecycleAction !== "stop") ||
              serverQuery.isError
            }
            hint={
              lifecycleAction || pending
                ? undefined
                : `No lifecycle action is available while the server is ${server.state.toLowerCase()}.`
            }
            onClick={() => lifecycleAction && lifecycle.run(lifecycleAction)}
          >
            {primaryLabel}
          </HintButton>
          {server.recoveryRequired ? null : server.kind === "Gate" ? (
            <LinkButton href={`/servers/${server.id}/gate`} variant="ghost">
              Gate settings
            </LinkButton>
          ) : server.kind === "CustomJar" ? (
            <LinkButton href={`/servers/${server.id}/runtime`} variant="ghost">
              Change server core
            </LinkButton>
          ) : (
            <HintButton
              size="sm"
              disabled={lifecycle.busy || !stopped || server.recoveryRequired || serverQuery.isError}
              hint={stopped ? undefined : "Updates require a stopped server."}
              onClick={() => setReviewUpdate(true)}
            >
              Update
            </HintButton>
          )}
          <ImmediateStopButton server={server} size="sm" compact />
        </div>
      </div>
      <QueryFeedback query={serverQuery} />
      <ConfirmDialog
        open={reviewUpdate}
        onOpenChange={setReviewUpdate}
        title={`Update ${server.name}?`}
        description={`The job stops if the reviewed release or installed launcher changes. ${serverKindLabel(server.kind)} stays on ${server.version}.`}
        disabled={
          updatePlan.isFetching ||
          !updatePlan.data?.revision ||
          updatePlan.isError ||
          serverQuery.isError ||
          lifecycle.busy ||
          !stopped ||
          !!server.recoveryRequired
        }
        confirmLabel="Update server"
        onConfirm={() => lifecycle.run("update", updatePlan.data?.revision)}
      >
        <QueryFeedback query={updatePlan} title="Could not preview this update" />
        {updatePlan.isLoading && <Skeleton className="h-16" />}
        {updatePlan.data && (
          <DetailList
            items={[
              { label: "Available build or release", value: updatePlan.data.release },
              { label: "Affected files", value: updatePlan.data.files },
              { label: "Source", value: updatePlan.data.host },
            ]}
          />
        )}
        <p className="text-sm text-kumo-subtle">
          Activation rolls back automatically on failure. Quick updates do not create a backup. To keep a separate
          restore point,{" "}
          <Link className="text-kumo-link underline" to={`/servers/${serverId}/backups`}>
            create a backup first
          </Link>
          .
        </p>
      </ConfirmDialog>
      <LifecycleStatus lifecycle={lifecycle} serverId={serverId} />
      <ServerRecovery server={server} lifecycle={lifecycle} stale={serverQuery.isError} />
      {server.restartRequired && (
        <Banner
          variant="alert"
          icon={<AlertTriangleFilledIcon />}
          title="Restart required"
          description="Saved settings take effect after the next graceful restart."
        />
      )}
      <WorldBanner server={server} />
      <ServerMetrics server={server} />
      <div className="grid gap-4 @3xl:grid-cols-[minmax(0,1.76fr)_minmax(16rem,1fr)] @3xl:gap-5">
        <ConsolePreview server={server} stale={serverQuery.isError} />
        {isProxyKind(server.kind) ? runtime : <OnlinePlayers server={server} />}
      </div>
      <div id="connection" className={cn("grid scroll-mt-20 gap-5", !isProxyKind(server.kind) && "@3xl:grid-cols-2")}>
        <Section
          title="Connection"
          description={
            server.connectionNote ||
            (server.resolvedConnectionAddress ? undefined : "Set a global or custom address for players to join.")
          }
          actions={<Badge variant="outline">{server.connectionAddressSource ?? "Unavailable"}</Badge>}
        >
          {server.recoveryRequired ? (
            <p className="text-sm text-kumo-subtle">Address changes are paused until recovery is complete.</p>
          ) : (
            <details className="min-w-0">
              <summary className="w-fit cursor-pointer rounded-xs text-sm font-medium text-kumo-default hover:underline focus-visible:outline-2 focus-visible:outline-kumo-brand">
                Edit advertised address
              </summary>
              <div className="mt-3">
                <PublicHostEditor
                  serverId={server.id}
                  value={server.advertisedAddressOverride}
                  addressRevision={server.addressRevision ?? ""}
                  inheritedPreview={
                    server.inheritedAddress ??
                    (server.connectionAddressSource === "Global" ? server.resolvedConnectionAddress : undefined)
                  }
                  compact
                />
              </div>
            </details>
          )}
        </Section>
        {!isProxyKind(server.kind) && runtime}
      </div>
      {canDelete && (
        <Section
          title="Danger zone"
          description="Deletion permanently removes this managed workload, its files, backups, and instance-local secrets."
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-kumo-subtle">The server must be stopped. This cannot be undone.</p>
            <ConfirmDialog
              open={deleteOpen}
              onOpenChange={(open) => {
                setDeleteOpen(open)
                if (!open) setDeleteError(undefined)
              }}
              trigger={
                <Button variant="destructive" icon={TrashIcon}>
                  Delete server
                </Button>
              }
              title={`Delete ${server.name}?`}
              description={
                server.kind === "Velocity" || server.kind === "Gate"
                  ? "Its panel-managed proxy files, forwarding secrets, and backups are permanently removed."
                  : "Its panel-managed files and backups are permanently removed."
              }
              confirmLabel={remove.isPending ? "Deleting…" : "Delete server"}
              tone="danger"
              pending={remove.isPending}
              disabled={server.kind !== "Gate" && (archives.isFetching || !archives.data || archives.isError)}
              closeOnConfirm={false}
              onConfirm={() => remove.mutate()}
            >
              {server.kind !== "Gate" && (
                <div className="flex flex-col items-start gap-2">
                  <QueryFeedback query={archives} />
                  {archives.isLoading && <Skeleton className="h-9" />}
                  {archives.data && (
                    <p>
                      {formatCount(archives.data.length, "backup")} will be removed, including{" "}
                      {formatCount(archives.data.filter((b) => b.pinned).length, "pinned copy", "pinned copies")}.
                    </p>
                  )}
                  <Link className="text-kumo-link underline" to={`/servers/${serverId}/backups`}>
                    Export or download a copy first
                  </Link>
                </div>
              )}
              {deleteError && (
                <Banner
                  variant="error"
                  size="sm"
                  icon={<AlertCircleFilledIcon />}
                  title="Deletion was blocked"
                  description={deleteError}
                />
              )}
            </ConfirmDialog>
          </div>
        </Section>
      )}
    </div>
  )
}
