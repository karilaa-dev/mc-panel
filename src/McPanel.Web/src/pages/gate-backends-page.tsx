import { type ReactNode, useState, type FormEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useParams } from "react-router-dom"
import { Badge, Banner, Button, Input, LayerCard, Select, Table, Tabs, cn } from "@cloudflare/kumo"
import { Radio } from "@cloudflare/kumo/primitives/radio"
import { RadioGroup } from "@cloudflare/kumo/primitives/radio-group"
import { ChevronDownIcon, InfoCircleFilledIcon, PlusIcon, SignRightIcon, TrashIcon, XIcon } from "@/components/icons"
import { api } from "@/lib/api"
import { createClientRequestId } from "@/lib/client-request-id"
import { serverKindLabel } from "@/lib/server-kind"
import { toast } from "@/lib/toast"
import {
  gateWriteDraft,
  type GateConfigurationWriteDto,
  type GateExternalBackendDto,
  type GateStatusDto,
  type ServerSummaryDto,
} from "@/lib/contracts"
import { destination, duplicates, hostname } from "@/lib/proxy-routing"
import { RemoveBackend, RoutePreview } from "@/components/route-preview"
import { ProxyDraft } from "@/components/proxy-draft"
import { useProxyDraft } from "@/hooks/use-proxy-draft"
import { EmptyState, ErrorBanner, QueryFeedback, SectionSkeleton } from "@/components/feedback"
import { GateBackendChecks } from "@/components/gate-backend-checks"
import { Page } from "@/components/page"
import { Section } from "@/components/section"

export function GateBackendsPage() {
  const { serverId = "" } = useParams()
  const gate = useQuery({
    queryKey: ["gate", serverId],
    queryFn: ({ signal }) => api.gate(serverId, signal),
    refetchInterval: 15_000,
  })
  const servers = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  if (gate.isLoading || servers.isLoading)
    return (
      <Page title="Backends" size="narrow">
        <SectionSkeleton rows={4} />
        <SectionSkeleton rows={2} />
      </Page>
    )
  if (servers.isError && !servers.data)
    return (
      <Page title="Backends" size="narrow">
        <ErrorBanner
          title="Servers unavailable"
          description={servers.error.message}
          onRetry={() => void servers.refetch()}
        />
      </Page>
    )
  if (gate.isError && !gate.data)
    return (
      <Page title="Backends" size="narrow">
        <ErrorBanner title="Gate unavailable" description={gate.error.message} onRetry={() => void gate.refetch()} />
      </Page>
    )
  if (!gate.data)
    return (
      <Page title="Backends" size="narrow">
        <EmptyState
          icon={<SignRightIcon />}
          title="Gate is unavailable"
          description="This Gate server could not be loaded."
        />
      </Page>
    )
  return (
    <GateBackendsEditor
      key={serverId}
      gate={gate.data}
      servers={(servers.data ?? []).filter((server) => server.kind !== "Gate" && server.kind !== "Velocity")}
      blocked={gate.isError || servers.isError}
    >
      <QueryFeedback query={gate} title="Could not refresh Gate" />
      <QueryFeedback query={servers} title="Could not refresh servers" />
    </GateBackendsEditor>
  )
}

const backendDraft = (gate: GateStatusDto) => gateWriteDraft(gate, { fallbackHostnamesFromRoutes: true })
function GateBackendsEditor({
  gate,
  servers,
  children,
  blocked,
}: {
  gate: GateStatusDto
  servers: ServerSummaryDto[]
  children: ReactNode
  blocked: boolean
}) {
  const queryClient = useQueryClient()
  const state = useProxyDraft(backendDraft(gate))
  const { draft: form, setDraft: setForm } = state
  const [adding, setAdding] = useState(false)
  const [managedId, setManagedId] = useState("")
  const [externalName, setExternalName] = useState("")
  const [externalAddress, setExternalAddress] = useState("")
  const [removal, reviewRemoval] = useState<{ id: string; revision: string }>()
  const [routesOpen, setRoutesOpen] = useState(false)
  const selectedManaged = new Set(form.backendServerIds)
  const assigned = new Set(form.externalBackends.map((backend) => destination(backend.address)?.key))
  const availableServers = servers.filter(
    (server) => !selectedManaged.has(server.id) && !assigned.has(`localhost:${server.port}`)
  )
  const [backendSource, setBackendSource] = useState(availableServers.length ? "managed" : "external")
  const allBackendIds = new Set([...form.backendServerIds, ...form.externalBackends.map((backend) => backend.id)])
  const defaultId = form.defaultServerId ?? form.defaultExternalBackendId ?? ""
  const configurationComplete = allBackendIds.size > 0 && allBackendIds.has(defaultId)
  const save = useMutation({
    mutationFn: (submitted: GateConfigurationWriteDto) =>
      api.saveGate(gate.serverId, {
        ...submitted,
        backendHostnames: Object.fromEntries(
          Object.entries(submitted.backendHostnames ?? {}).filter(([id]) => allBackendIds.has(id))
        ),
      }),
    onSuccess: async (value, submitted) => {
      await queryClient.cancelQueries({ queryKey: ["gate", gate.serverId], exact: true })
      state.commit(submitted, backendDraft(value))
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
      queryClient.setQueryData(["gate", gate.serverId], value)
      void queryClient.invalidateQueries({ queryKey: ["server", gate.serverId] })
      toast.success("Gate backends saved")
    },
    onError: (error) => {
      toast.error(error.message)
      void queryClient.invalidateQueries({ queryKey: ["gate", gate.serverId] })
    },
  })

  function selectManaged(id: string, checked: boolean) {
    setForm((current) => {
      const backendServerIds = checked ? [...new Set([...current.backendServerIds, id])] : current.backendServerIds.filter((item) => item !== id)
      const removingDefault = !checked && current.defaultServerId === id
      return {
        ...current,
        backendServerIds,
        backendHostnames: checked && !(id in (current.backendHostnames ?? {})) ? { ...current.backendHostnames, [id]: null } : current.backendHostnames,
        defaultServerId: removingDefault ? null : checked && !current.backendServerIds.length && !current.externalBackends.length ? id : current.defaultServerId,
      }
    })
  }

  function addExternal(event: FormEvent) {
    event.preventDefault()
    const address = externalAddress.trim()
    if (!address) return
    const backend: GateExternalBackendDto = { id: createClientRequestId(), name: externalName.trim() || "External server", address }
    setForm((current) => ({
      ...current,
      externalBackends: [...current.externalBackends, backend],
      defaultExternalBackendId: !current.backendServerIds.length && !current.externalBackends.length ? backend.id : current.defaultExternalBackendId,
    }))
    setExternalName("")
    setExternalAddress("")
  }

  function updateExternal(id: string, update: Partial<Pick<GateExternalBackendDto, "name" | "address">>) {
    setForm((current) => ({ ...current, externalBackends: current.externalBackends.map((backend) => backend.id === id ? { ...backend, ...update } : backend) }))
  }

  function removeBackend(replacement?: string) {
    if (!removal) return
    const id = removal.id
    setForm((current) => {
      const allowed = current.classic.bedrockBackendFloodgateServerIds.filter((value) => value !== id)
      const nextDefault = id === defaultId ? replacement : defaultId
      const external = current.externalBackends.some((item) => item.id === nextDefault)
      return {
        ...current,
        externalBackends: current.externalBackends.filter((item) => item.id !== id),
        backendServerIds: current.backendServerIds.filter((value) => value !== id),
        defaultServerId: !external && nextDefault ? nextDefault : null,
        defaultExternalBackendId: external && nextDefault ? nextDefault : null,
        backendHostnames: Object.fromEntries(
          Object.entries(current.backendHostnames ?? {}).filter(([key]) => key !== id)
        ),
        classic: {
          ...current.classic,
          bedrockBackendFloodgateServerIds: allowed,
          bedrockBackendFloodgateEnabled: current.classic.bedrockBackendFloodgateEnabled && allowed.length > 0,
        },
      }
    })
  }

  function updateHostname(id: string, value: string) {
    setForm((current) => ({ ...current, backendHostnames: { ...current.backendHostnames, [id]: value || null } }))
  }

  function selectDefault(value: string) {
    if (!value) return
    const external = form.externalBackends.some((backend) => backend.id === value)
    setForm((current) => ({ ...current, defaultServerId: external ? null : value, defaultExternalBackendId: external ? value : null }))
  }

  const backends = [
    ...form.backendServerIds.map((id) => {
      const server = servers.find((item) => item.id === id)
      const route = gate.routes.find((item) => item.serverId === id)
      return {
        id,
        name: server?.name ?? route?.serverName ?? id,
        address: route?.backendAddress ?? (server ? `127.0.0.1:${server.port}` : "Unavailable"),
        kind: server ? serverKindLabel(server.kind) : "Unavailable",
        external: false,
      }
    }),
    ...form.externalBackends.map((backend) => ({ ...backend, kind: "External", external: true })),
  ]

  const rules = backends.flatMap((backend) => {
    const value = form.backendHostnames?.[backend.id]?.trim()
    return value ? [{ hostname: value, servers: [backend.id] }] : []
  })
  const gateHost = gate.defaultHostname
  const duplicateHosts = duplicates(rules.map((rule) => hostname(rule.hostname)))
  const duplicateAddresses = duplicates(backends.map((item) => destination(item.address)?.key))
  const invalid =
    backends.some((item) => !destination(item.address)) ||
    rules.some((rule) => !hostname(rule.hostname)) ||
    duplicateHosts.size > 0 ||
    duplicateAddresses.size > 0 ||
    rules.some((rule) => gateHost && hostname(rule.hostname) === hostname(gateHost) && rule.servers[0] !== defaultId)
  const addressError = (address: string) => {
    const parsed = destination(address)
    if (!parsed) return "Use a host with an optional port. Bracket IPv6 addresses with ports."
    if (duplicateAddresses.has(parsed.key)) return "Another backend uses this destination."
  }
  const hostnameError = (id: string) => {
    const raw = form.backendHostnames?.[id]?.trim()
    if (!raw) return
    const host = hostname(raw)
    if (!host) return "Use a hostname or IP without a port, path or scheme."
    if (duplicateHosts.has(host) || (gateHost && host === hostname(gateHost) && id !== defaultId))
      return "Another route uses this hostname."
  }
  const plan = { backends, order: defaultId ? [defaultId] : [], rules }
  const previewRules =
    gateHost && defaultId && !rules.some((rule) => hostname(rule.hostname) === hostname(gateHost))
      ? [{ hostname: gateHost, servers: [defaultId] }, ...rules]
      : rules
  const floodgate = removal && form.classic.bedrockBackendFloodgateServerIds.includes(removal.id)
  return (
    <Page
      title="Backends"
      size="narrow"
      description="The servers players can reach through Gate. Choose a default and assign optional hostnames."
      actions={
        <Button
          variant="primary"
          loading={save.isPending}
          disabled={
            !state.dirty || save.isPending || !configurationComplete || invalid || blocked || !!state.conflicts.length
          }
          onClick={() => save.mutate(form)}
        >
          Save backends
        </Button>
      }
    >
      {children}
      <ProxyDraft draft={state} adding={adding && !!(managedId || externalName || externalAddress)} />
      <RemoveBackend
        plan={plan}
        itemId={removal?.id ?? ""}
        players={
          gate.runtime.controlReady === false
            ? null
            : gate.runtime.state === "Running"
              ? Math.max(gate.runtime.activeConnections, gate.runtime.onlinePlayers)
              : 0
        }
        close={() => reviewRemoval(undefined)}
        choose={removeBackend}
        revisionChanged={!!removal && removal.revision !== form.expectedRevision}
        note={[
          removal && removal.id === defaultId && gateHost
            ? `The proxy hostname ${gateHost} follows the new default.`
            : "",
          floodgate
            ? form.classic.bedrockBackendFloodgateServerIds.length === 1
              ? "This also disables Floodgate forwarding because it loses its last selected server."
              : "This also removes it from Floodgate forwarding."
            : "",
        ]
          .filter(Boolean)
          .join(" ")}
      />
      <Section
        title={
          <>
            Backend list <Badge variant="neutral">{backends.length}</Badge>
          </>
        }
        description={
          form.mode === "Lite"
            ? "In Lite mode the default receives the Gate hostname. Other connections need explicit hostname routes."
            : "Players join the default backend unless they use another backend’s hostname."
        }
        actions={
          <Button
            size="sm"
            icon={adding ? <XIcon size={16} /> : <PlusIcon size={16} />}
            aria-expanded={adding}
            onClick={() => {
              if (!adding) setBackendSource(availableServers.length ? "managed" : "external")
              setAdding(!adding)
            }}
          >
            {adding ? "Cancel adding" : "Add backend"}
          </Button>
        }
        contentClassName="@container/backends gap-0 p-0"
      >
        {backends.length ? (
          <fieldset className="min-w-0">
            <legend className="sr-only">Configured backends</legend>
            <div aria-hidden="true" className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_4rem_2rem] gap-3 border-b border-kumo-hairline px-4 py-2 text-xs font-medium text-kumo-subtle @2xl/backends:grid">
              <span>Backend</span><span>Address</span><span>Hostname</span><span className="text-center">Default</span><span className="sr-only">Actions</span>
            </div>
            <RadioGroup aria-label="Default backend" value={defaultId} onValueChange={(value) => selectDefault(String(value ?? ""))} className="divide-y divide-kumo-hairline">
              {backends.map((backend) => (
                <fieldset key={backend.id} aria-label={`Backend ${backend.name}`} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3 @2xl/backends:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_4rem_2rem]">
                  {backend.external
                    ? <Input aria-label={`Display name for ${backend.name}`} value={backend.name} maxLength={64} placeholder="Display name" onChange={(event) => updateExternal(backend.id, { name: event.target.value })} />
                    : <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1"><span className="min-w-0 font-medium [overflow-wrap:anywhere]">{backend.name}</span><Badge variant="outline">{backend.kind}</Badge></div>}
                  <div className="col-span-full min-w-0 @2xl/backends:col-auto">
                    {backend.external ? (
                      <Input
                        aria-invalid={!!addressError(backend.address)}
                        aria-label={`Address for ${backend.name}`}
                        value={backend.address}
                        placeholder="Backend address"
                        onChange={(event) => updateExternal(backend.id, { address: event.target.value })}
                      />
                    ) : (
                      <p className="truncate font-mono text-xs text-kumo-subtle" title={backend.address}>
                        {backend.address}
                      </p>
                    )}
                    {addressError(backend.address) && (
                      <p className="mt-1 text-xs text-kumo-danger">{addressError(backend.address)}</p>
                    )}
                  </div>
                  <div className="col-span-full min-w-0 @2xl/backends:col-auto">
                    <Input
                      aria-invalid={!!hostnameError(backend.id)}
                      aria-label={`Hostname for ${backend.name}`}
                      value={form.backendHostnames?.[backend.id] ?? ""}
                      placeholder="Optional hostname"
                      maxLength={253}
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(event) => updateHostname(backend.id, event.target.value)}
                    />
                    {hostnameError(backend.id) && (
                      <p className="mt-1 text-xs text-kumo-danger">{hostnameError(backend.id)}</p>
                    )}
                  </div>
                  <div className="col-start-2 row-start-1 flex items-center gap-2 @2xl/backends:contents">
                    <div className="flex items-center gap-2 text-sm text-kumo-subtle @2xl/backends:col-start-4 @2xl/backends:row-start-1 @2xl/backends:justify-self-center">
                      <Radio.Root value={backend.id} aria-label={`Default backend for ${backend.name}`} className={cn(
                        "flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-full bg-kumo-base ring ring-kumo-line",
                        "focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none data-[checked]:bg-kumo-contrast data-[checked]:ring-kumo-contrast",
                      )}>
                        <Radio.Indicator className="size-1.5 rounded-full bg-kumo-base" />
                      </Radio.Root>
                      <span aria-hidden="true" className="cursor-pointer @2xl/backends:hidden" onClick={() => selectDefault(backend.id)}>Default</span>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      shape="square"
                      icon={<TrashIcon size={16} />}
                      className="@2xl/backends:col-start-5 @2xl/backends:row-start-1"
                      aria-label={`Remove ${backend.name}`}
                      onClick={() => reviewRemoval({ id: backend.id, revision: form.expectedRevision })}
                    />
                  </div>
                </fieldset>
              ))}
            </RadioGroup>
            <div className="flex flex-col gap-1 border-t border-kumo-hairline px-4 py-3">
              {!configurationComplete && <p role="alert" className="text-sm text-kumo-danger">Choose a default backend in the list before saving.</p>}
              <p className="text-sm text-kumo-subtle">Point optional hostnames at Gate and connect using its public port.</p>
            </div>
          </fieldset>
        ) : <EmptyState inset icon={<SignRightIcon />} title="No backends yet" description="Add a panel server or an external address. Your first backend becomes the default." />}
        {adding && <div className="border-t border-kumo-hairline p-4">
          <LayerCard className="flex flex-col gap-4 bg-kumo-elevated p-4">
            <Tabs variant="segmented" value={backendSource} onValueChange={setBackendSource} tabs={[{ value: "managed", label: "Panel server" }, { value: "external", label: "External address" }]} />
            {backendSource === "managed"
              ? availableServers.length
                ? <form className="flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={(event) => { event.preventDefault(); if (managedId) { selectManaged(managedId, true); setManagedId("") } }}>
                  <Select
                    label="Server"
                    className="w-full sm:min-w-64"
                    placeholder="Choose a panel server"
                    items={availableServers.map((server) => ({ value: server.id, label: `${server.name} · ${serverKindLabel(server.kind)}` }))}
                    value={managedId}
                    onValueChange={(value) => setManagedId((value as string) ?? "")}
                  />
                  <Button type="submit" variant="primary" disabled={!managedId}>Add backend</Button>
                </form>
                : <p className="text-sm text-kumo-subtle">Every panel server is already a backend. Add an external address, or create another Minecraft server.</p>
              : <form className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start" onSubmit={addExternal}>
                <Input label="Display name" value={externalName} maxLength={64} placeholder="External server" onChange={(event) => setExternalName(event.target.value)} />
                <Input label="Backend address" value={externalAddress} placeholder="minecraft.internal:25565" onChange={(event) => setExternalAddress(event.target.value)} description="Host-only addresses use port 25565. Bracket IPv6 addresses that include a port." />
                <Button type="submit" variant="primary" className="sm:mt-7" disabled={!externalAddress.trim()}>Add backend</Button>
              </form>}
          </LayerCard>
        </div>}
      </Section>

      <RoutePreview {...plan} rules={previewRules} lite={form.mode === "Lite"} />
      <GateBackendChecks
        serverId={gate.serverId}
        form={form}
        dirty={state.dirty}
        blocked={!!state.conflicts.length || invalid}
      />

      <Section
        title="Saved routes"
        description="Routing from the last saved configuration. Save backend changes to update these routes."
        actions={<Button size="sm" variant="ghost" aria-expanded={routesOpen} onClick={() => setRoutesOpen(!routesOpen)}>
          <ChevronDownIcon size={16} className={routesOpen ? "rotate-180 transition-transform" : "transition-transform"} />
          {routesOpen ? "Hide saved routes" : "View saved routes"}
        </Button>}
        flush
        contentClassName={routesOpen ? undefined : "hidden"}
      >
        {routesOpen && (gate.routes.length
          ? <Table className="record-table" aria-label="Saved routes">
            <Table.Header><Table.Row><th scope="col">Backend</th><th scope="col">Address</th><th scope="col">Hostname</th><th scope="col">Route</th></Table.Row></Table.Header>
            <Table.Body>{gate.routes.map((route) => <Table.Row key={`${route.backendKind}-${route.serverId}`}>
              <Table.Cell data-field="title" className="font-medium">{route.serverName}</Table.Cell>
              <Table.Cell data-label="Address" className="font-mono text-xs">{route.backendAddress}</Table.Cell>
              <Table.Cell data-label="Hostname" className="font-mono text-xs">{route.publicHost ?? <span className="text-kumo-subtle">None</span>}</Table.Cell>
              <Table.Cell data-label="Route" data-field="wide" className="min-w-48 whitespace-normal">
                <Badge variant="outline" icon={<SignRightIcon className="size-3.5!" />}>{route.routeKind}</Badge>
                {route.note && <p className="mt-1 text-xs text-kumo-subtle">{route.note}</p>}
              </Table.Cell>
            </Table.Row>)}</Table.Body>
          </Table>
          : <EmptyState inset size="sm" icon={<SignRightIcon />} title="No saved routes" description="Save at least one backend to create a route." />)}
      </Section>
      {gate.warnings.length > 0 && (
        <Banner
          variant="secondary"
          icon={<InfoCircleFilledIcon />}
          title={state.dirty ? "Saved routing guidance" : "Routing guidance"}
          description={
            <span className="flex flex-col gap-1">
              {gate.warnings.map((warning) => (
                <span key={warning}>{warning}</span>
              ))}
            </span>
          }
        />
      )}
    </Page>
  )
}
