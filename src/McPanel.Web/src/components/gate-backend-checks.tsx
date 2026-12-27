import { useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { useQuery, type UseQueryResult } from "@tanstack/react-query"
import { Badge, Button, Table, cn } from "@cloudflare/kumo"
import { CircleCheckFilledIcon, RefreshIcon } from "@/components/icons"
import { api } from "@/lib/api"
import {
  defaultGateClassicConfiguration,
  type GateBackendCheckDto,
  type GateConfigurationWriteDto,
  type UpdateVelocityConfigurationRequest,
} from "@/lib/contracts"
import { openInFiles } from "@/lib/extension-inventory"
import { ErrorBanner, InlineLoading } from "@/components/feedback"
import { Section } from "@/components/section"

// While a field is being typed, do not send partial routes or reuse stale results.
function useSettledDraft(value: unknown) {
  const signature = JSON.stringify(value)
  const [checked, remember] = useState(signature)
  useEffect(() => {
    if (checked === signature) return
    const timer = window.setTimeout(() => remember(signature), 300)
    return () => window.clearTimeout(timer)
  }, [checked, signature])
  return checked === signature
}

export function GateBackendChecks({
  serverId,
  form,
  dirty = false,
  blocked = false,
}: {
  serverId: string
  form: GateConfigurationWriteDto
  dirty?: boolean
  blocked?: boolean
}) {
  const request = {
    expectedRevision: form.expectedRevision,
    mode: form.mode,
    classicForwardingMode: form.classicForwardingMode,
    backendServerIds: form.backendServerIds,
    externalBackends: form.externalBackends,
    classic: {
      ...defaultGateClassicConfiguration,
      onlineMode: form.classic.onlineMode,
      proxyProtocolBackend: form.classic.proxyProtocolBackend,
    },
  }
  const hasBackends = request.backendServerIds.length + request.externalBackends.length > 0
  const ready = useSettledDraft(request)
  const checks = useQuery({
    queryKey: ["gate-backend-checks", serverId, request],
    queryFn: ({ signal }) => api.checkGateBackends(serverId, request, signal),
    enabled: hasBackends && ready && !blocked,
    refetchInterval: 30_000,
    gcTime: 30000,
    retry: false,
  })
  const mode = form.mode === "Lite" ? "Lite" : `Classic · ${form.classicForwardingMode} forwarding`
  return <BackendChecks {...{ serverId, checks, mode, hasBackends, ready, dirty, blocked }} />
}

export function VelocityBackendChecks({
  serverId,
  draft,
  dirty,
  blocked,
}: {
  serverId: string
  draft: UpdateVelocityConfigurationRequest
  dirty: boolean
  blocked: boolean
}) {
  const ready = useSettledDraft(draft)
  const hasBackends = !!draft.servers.length
  const checks = useQuery({
    queryKey: ["velocity-backend-checks", serverId, draft],
    queryFn: ({ signal }) => api.checkVelocityBackends(serverId, draft, signal),
    enabled: hasBackends && ready && !blocked,
    retry: false,
    refetchInterval: 30000,
    gcTime: 30000,
  })
  const mode = `Velocity · ${draft.forwardingMode} · authentication ${draft.onlineMode ? "on" : "off"}`
  return <BackendChecks {...{ serverId, checks, mode, hasBackends, ready, dirty, blocked }} />
}

const link = "text-kumo-link underline underline-offset-2"
function BackendChecks({
  serverId,
  checks,
  mode,
  hasBackends,
  ready,
  dirty,
  blocked,
}: {
  serverId: string
  checks: UseQueryResult<GateBackendCheckDto[]>
  mode: string
  hasBackends: boolean
  ready: boolean
  dirty: boolean
  blocked: boolean
}) {
  const visibleChecks = (checks.data ?? [])
    .map((check) => ({
      ...check,
      settings: check.settings?.filter((setting) => setting.status !== "Passed" && setting.status !== "Info") ?? [],
    }))
    .filter((check) => check.settings.length || check.problems.length || check.warnings.length)
  const matchingCount = (checks.data?.length ?? 0) - visibleChecks.length

  return (
    <Section
      title={
        <>
          Backend compatibility <Badge variant="outline">{mode}</Badge>
        </>
      }
      description={
        dirty
          ? "Checking the proposed forwarding settings against saved backend files. The draft has not been applied."
          : "Checking saved proxy settings against saved backend files. Restart affected servers to apply edits."
      }
      actions={
        hasBackends &&
        !blocked &&
        ready && (
          <Button size="sm" icon={RefreshIcon} loading={checks.isFetching} onClick={() => void checks.refetch()}>
            Check again
          </Button>
        )
      }
      flush={visibleChecks.length > 0}
    >
      {hasBackends && (
        <div className={cn("grid min-w-0 gap-2 text-sm", visibleChecks.length > 0 && "px-4 pt-4")}>
          <h3 className="font-medium">When changing forwarding</h3>
          <ol className="ml-5 list-decimal space-y-1 text-kumo-subtle">
            <li>
              Announce downtime and stop joins. Check direct access and update each backend, including any shared
              secret.
            </li>
            <li>Save the proxy settings, restart affected backends and run the checks again.</li>
            <li>
              Apply or restart the{" "}
              <Link to={`/servers/${serverId}`} className={link}>
                proxy
              </Link>
              . Test each hostname and player identity before reopening.
            </li>
          </ol>
          {ready && !blocked && !checks.isError && !!checks.data?.length && (
            <details>
              <summary className="cursor-pointer font-medium">All affected backends ({checks.data.length})</summary>
              <ul className="mt-2 grid gap-2">
                {checks.data.map((check) => (
                  <li
                    key={`${check.serverId}:${check.serverName}`}
                    className="[overflow-wrap:anywhere] text-kumo-subtle"
                  >
                    {check.backendKind === "Managed" ? (
                      <Link to={`/servers/${check.serverId}`} className={link}>
                        Open {check.serverName}
                      </Link>
                    ) : (
                      <span>{check.serverName} · External</span>
                    )}
                    {" · "}
                    {check.backendKind === "External"
                      ? "Check manually on its host"
                      : check.problems.length || check.warnings.length
                        ? "Review required"
                        : "No mismatches"}
                    {check.runtimeNote && <span className="block">{check.runtimeNote}</span>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      <div aria-live="polite">
        {!hasBackends ? (
          <p className="text-sm text-kumo-subtle">Select a backend to check its configuration.</p>
        ) : blocked ? (
          <p className="text-sm text-kumo-subtle">Resolve the draft errors to check these backends.</p>
        ) : !ready || checks.isPending ? (
          <InlineLoading>Checking backend settings…</InlineLoading>
        ) : checks.isError ? (
          <ErrorBanner
            title="Backend checks unavailable"
            description={checks.error.message}
            onRetry={() => void checks.refetch()}
          />
        ) : visibleChecks.length > 0 ? (
          <>
            <Table className="record-table" aria-label="Backend mismatches">
              <Table.Header>
                <Table.Row>
                  <th scope="col">Backend</th>
                  <th scope="col">Setting and fix</th>
                  <th scope="col">Current</th>
                  <th scope="col">Expected</th>
                </Table.Row>
              </Table.Header>
              {visibleChecks.map((check) => {
                const backendCell = (
                  <Table.Cell
                    data-field="title"
                    rowSpan={Math.max(check.settings.length, 1)}
                    className="max-w-40 align-top whitespace-normal"
                  >
                    {check.backendKind === "Managed" ? (
                      <Link className={link} to={`/servers/${check.serverId}`}>
                        {check.serverName}
                      </Link>
                    ) : (
                      <>
                        <span className="font-medium">{check.serverName}</span>
                        <p className="text-xs text-kumo-subtle">External · verify manually</p>
                      </>
                    )}
                    <div className="mt-1">
                      <Badge variant={check.problems.length ? "error" : "warning"}>
                        {check.problems.length ? "Needs changes" : "Review required"}
                      </Badge>
                    </div>
                  </Table.Cell>
                )
                return (
                  <Table.Body key={`${check.backendKind}-${check.serverId}-${check.serverName}`}>
                    {check.settings.length ? (
                      check.settings.map((setting, index) => (
                        <Table.Row key={`${setting.file}-${setting.setting}`}>
                          {index === 0 && backendCell}
                          <Table.Cell
                            data-field="wide"
                            className={cn(
                              "max-w-96 min-w-48 align-top whitespace-normal",
                              index > 0 && "@min-3xl/section:pl-3!"
                            )}
                          >
                            <code className="text-sm break-words">{setting.setting}</code>
                            {check.backendKind === "Managed" && /\.(?:properties|ya?ml)$/.test(setting.file) ? (
                              <Link
                                className={cn("mt-1 block text-xs break-words", link)}
                                to={
                                  setting.file === "server.properties"
                                    ? `/servers/${check.serverId}/properties`
                                    : openInFiles(check.serverId, setting.file)
                                }
                              >
                                {setting.file}
                              </Link>
                            ) : (
                              <span className="mt-0.5 block text-xs break-words text-kumo-subtle">{setting.file}</span>
                            )}
                            <p className="mt-0.5 text-sm text-kumo-subtle">{setting.message}</p>
                          </Table.Cell>
                          <Table.Cell
                            data-label="Current"
                            className="max-w-40 align-top font-mono text-xs break-words whitespace-normal"
                          >
                            {setting.currentValue}
                          </Table.Cell>
                          <Table.Cell
                            data-label="Expected"
                            className="max-w-40 align-top font-mono text-xs break-words whitespace-normal"
                          >
                            {setting.expectedValue}
                          </Table.Cell>
                        </Table.Row>
                      ))
                    ) : (
                      <Table.Row>
                        {backendCell}
                        <Table.Cell data-field="wide" colSpan={3} className="whitespace-normal">
                          {[...check.problems, ...check.warnings].map((message) => (
                            <p key={message} className="text-sm">
                              {message}
                            </p>
                          ))}
                        </Table.Cell>
                      </Table.Row>
                    )}
                  </Table.Body>
                )
              })}
            </Table>
            {matchingCount > 0 && (
              <p className="border-t border-kumo-hairline px-4 py-3 text-sm text-kumo-subtle">
                {matchingCount} other {matchingCount === 1 ? "backend has" : "backends have"} no mismatches.
              </p>
            )}
          </>
        ) : (
          <p className="flex items-center gap-2 text-sm text-kumo-default">
            <CircleCheckFilledIcon size={18} className="text-kumo-success" />
            No mismatches found in saved backend settings.
          </p>
        )}
      </div>
    </Section>
  )
}
