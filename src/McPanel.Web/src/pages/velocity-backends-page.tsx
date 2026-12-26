import { useState, type FormEvent, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useParams } from "react-router-dom"
import { Badge, Banner, Button, Input, Select, Tabs } from "@cloudflare/kumo"
import {
  AlertTriangleFilledIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CopyIcon,
  InfoCircleFilledIcon,
  KeyIcon,
  PlusIcon,
  SignRightIcon,
  SparklesIcon,
  TrashIcon,
  XIcon,
} from "@/components/icons"
import { useProxySecret } from "@/hooks/use-proxy-secret"
import { api } from "@/lib/api"
import { serverKindLabel } from "@/lib/server-kind"
import { toast } from "@/lib/toast"
import type {
  ServerSummaryDto,
  UpdateVelocityConfigurationRequest,
  VelocityConfigurationDto,
  VelocityForwardingMode,
} from "@/lib/contracts"
import { afterRemoval, destination, duplicates, hostname } from "@/lib/proxy-routing"
import { RemoveBackend, RoutePreview } from "@/components/route-preview"
import { VelocityBackendChecks } from "@/components/gate-backend-checks"
import { ProxyDraft } from "@/components/proxy-draft"
import { useProxyDraft } from "@/hooks/use-proxy-draft"
import { SwitchField } from "@/components/controls"
import { EmptyState, ErrorBanner, QueryFeedback, SectionSkeleton } from "@/components/feedback"
import { ConfirmDialog } from "@/components/modal"
import { Page } from "@/components/page"
import { Section } from "@/components/section"

// Routing selections use a row's stable id until the request is serialized to Velocity backend names.
type RoutingDraft = Omit<UpdateVelocityConfigurationRequest, "servers"> & {
  servers: Array<{ id: string; name: string; address: string }>
}

function toRoutingRequest(draft: RoutingDraft): UpdateVelocityConfigurationRequest {
  const names = new Map(draft.servers.map(({ id, name }) => [id, name]))
  const nameFor = (id: string) => names.get(id) ?? id
  return {
    ...draft,
    servers: draft.servers.map(({ name, address }) => ({ name, address })),
    try: draft.try.map(nameFor),
    forcedHosts: draft.forcedHosts.map((host) => ({ ...host, servers: host.servers.map(nameFor) })),
  }
}

const backendName = /^[A-Za-z0-9_.-]{1,64}$/
const forwardingOptions: Array<{ value: VelocityForwardingMode; label: string; description: string }> = [
  { value: "MODERN", label: "Modern", description: "Velocity’s signed forwarding for Paper 1.13 and newer. Recommended." },
  { value: "BUNGEEGUARD", label: "BungeeGuard", description: "BungeeCord forwarding protected by a token. Needs the BungeeGuard plugin on backends." },
  { value: "LEGACY", label: "Legacy", description: "BungeeCord-compatible forwarding for Minecraft 1.12 and older. Firewall backends from direct access." },
  { value: "NONE", label: "None", description: "No forwarding. Players appear with offline-mode UUIDs and the proxy’s IP address." },
]

function backendNameError(name: string, duplicates: Set<string>) {
  if (name.toLowerCase() === "try") return "Velocity reserves ‘try’ for the connection order."
  if (!backendName.test(name)) return "Use 1–64 letters, numbers, '.', '-' or '_'."
  if (duplicates.has(name)) return "Each backend needs a unique name."
}

/** Velocity backend names allow letters, digits, '.', '-' and '_'; derive one from a panel server name. */
function suggestedName(name: string, taken: Set<string>) {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56) || "backend"
  let candidate = base
  for (let index = 2; taken.has(candidate); index++) candidate = `${base}-${index}`
  return candidate
}

export function VelocityBackendsPage() {
  const { serverId = "" } = useParams()
  const velocity = useQuery({
    queryKey: ["velocity", serverId],
    queryFn: ({ signal }) => api.velocity(serverId, signal),
    refetchInterval: 10_000,
  })
  const servers = useQuery({ queryKey: ["servers"], queryFn: api.servers })
  if (velocity.isLoading || servers.isLoading)
    return (
      <Page title="Backends" size="narrow">
        <SectionSkeleton rows={4} />
        <SectionSkeleton rows={3} />
      </Page>
    )
  if (velocity.isError && !velocity.data)
    return (
      <Page title="Backends" size="narrow">
        <ErrorBanner
          title="velocity.toml could not be read"
          description={velocity.error.message}
          onRetry={() => void velocity.refetch()}
        />
      </Page>
    )
  if (!velocity.data)
    return (
      <Page title="Backends" size="narrow">
        <EmptyState
          icon={<SignRightIcon />}
          title="Velocity is unavailable"
          description="This proxy could not be loaded."
        />
      </Page>
    )
  // Only Minecraft servers can be backends; proxies never route to each other here.
  const candidates = (servers.data ?? []).filter((server) => server.kind !== "Gate" && server.kind !== "Velocity")
  return (
    <VelocityBackendsEditor
      key={serverId}
      config={velocity.data}
      servers={candidates}
      allServers={servers.data ?? []}
      blocked={velocity.isError || servers.isError}
    >
      <QueryFeedback query={velocity} title="Could not refresh the proxy configuration" />
      <QueryFeedback query={servers} title="Could not refresh servers" />
    </VelocityBackendsEditor>
  )
}

function velocityDraft(config: VelocityConfigurationDto): RoutingDraft {
  return {
    expectedRevision: config.revision,
    port: config.port,
    servers: config.servers.map(({ name, address }) => ({ id: name, name, address })),
    try: config.try,
    forcedHosts: config.forcedHosts,
    forwardingMode: config.forwardingMode,
    onlineMode: config.onlineMode,
  }
}

function VelocityBackendsEditor({
  config,
  servers,
  children,
  blocked,
  allServers,
}: {
  allServers: ServerSummaryDto[]
  config: VelocityConfigurationDto
  servers: ServerSummaryDto[]
  children: ReactNode
  blocked: boolean
}) {
  const queryClient = useQueryClient()
  const state = useProxyDraft(velocityDraft(config))
  const { draft, setDraft } = state
  const [removal, reviewRemoval] = useState<{ id: string; revision: string }>()
  const self = allServers.find((server) => server.id === config.serverId)
  const [adding, setAdding] = useState(false)
  const [source, setSource] = useState(servers.length ? "managed" : "external")
  const [managedId, setManagedId] = useState("")
  const [externalName, setExternalName] = useState("")
  const [externalAddress, setExternalAddress] = useState("")
  const [orderCandidate, setOrderCandidate] = useState("")
  const [hostName, setHostName] = useState("")
  const [hostTarget, setHostTarget] = useState("")

  const names = draft.servers.map((server) => server.name)
  const nameSet = new Set(names)
  const duplicateNames = new Set(names.filter((name, index) => names.indexOf(name) !== index))
  const addresses = draft.servers.map((server) => destination(server.address))
  const aliases = duplicates(addresses.map((address) => address?.key))
  const repeated = duplicates(draft.forcedHosts.map((host) => hostname(host.hostname)))
  const invalidRows = draft.servers.some(
    (server, index) => backendNameError(server.name, duplicateNames) || !addresses[index]
  )
  const invalidHosts =
    draft.forcedHosts.some((host) => !hostname(host.hostname) || host.servers.length === 0) || !!repeated.size
  const conflict = allServers.find((server) => server.id !== config.serverId && draft.port === server.port)
  const invalidPort = !Number.isInteger(draft.port) || draft.port < 1024 || draft.port > 65535 || !!conflict
  const lostRoute = !!(config.try.length || config.forcedHosts.length) && !draft.try.length && !draft.forcedHosts.length
  const canSave =
    state.dirty && !blocked && !state.conflicts.length && !invalidRows && !invalidHosts && !invalidPort && !lostRoute
  const unordered = draft.servers.filter((server) => !draft.try.includes(server.id))
  const usedPorts = new Set(addresses.map((address) => address?.key))
  const availableServers = servers.filter((server) => !usedPorts.has(`localhost:${server.port}`))
  const plan = { backends: draft.servers, order: draft.try, rules: draft.forcedHosts }

  const save = useMutation({
    mutationFn: (submitted: RoutingDraft) => api.saveVelocity(config.serverId, toRoutingRequest(submitted)),
    onSuccess: async (value, submitted) => {
      const queryKey = ["velocity", config.serverId]
      await queryClient.cancelQueries({ queryKey, exact: true })
      state.commit(submitted, velocityDraft(value))
      queryClient.setQueryData(queryKey, value)
      void queryClient.invalidateQueries({ queryKey: ["server", config.serverId] })
      void queryClient.invalidateQueries({ queryKey: ["servers"] })
      toast.success(
        "Velocity configuration saved",
        value.restartRequired ? { description: "Restart the proxy to apply it." } : undefined
      )
    },
    onError: (error) => {
      toast.error(error.message)
      void queryClient.invalidateQueries({ queryKey: ["velocity", config.serverId] })
    },
  })

  function addBackend(name: string, address: string) {
    setDraft((current) => {
      const id = suggestedName(name, new Set(current.servers.map((server) => server.id)))
      return {
        ...current,
        servers: [...current.servers, { id, name, address }],
        // The first backend becomes the default so a new proxy is usable after one step.
        try: current.servers.length === 0 && current.try.length === 0 ? [id] : current.try,
      }
    })
  }

  function addManaged(event: FormEvent) {
    event.preventDefault()
    const server = availableServers.find((item) => item.id === managedId)
    if (!server) return
    addBackend(suggestedName(server.name, nameSet), `127.0.0.1:${server.port}`)
    setManagedId("")
  }

  function addExternal(event: FormEvent) {
    event.preventDefault()
    if (!externalAddress.trim()) return
    addBackend(suggestedName(externalName || externalAddress.split(":")[0] || "backend", nameSet), externalAddress.trim())
    setExternalName("")
    setExternalAddress("")
  }

  function rename(id: string, name: string) {
    setDraft((current) => ({
      ...current,
      servers: current.servers.map((server) => server.id === id ? { ...server, name } : server),
    }))
  }

  function remove(replacement?: string) {
    if (!removal) return
    const id = removal.id
    setDraft((current) => ({
      ...current,
      servers: current.servers.filter((server) => server.id !== id),
      try: afterRemoval(current.try, id, replacement),
      forcedHosts: current.forcedHosts
        .map((host) => ({ ...host, servers: host.servers.filter((target) => target !== id) }))
        .filter((host) => host.servers.length > 0),
    }))
  }

  function move(index: number, offset: number) {
    setDraft((current) => {
      const next = [...current.try]
      const target = index + offset
      if (target < 0 || target >= next.length) return current
      ;[next[index], next[target]] = [next[target], next[index]]
      return { ...current, try: next }
    })
  }

  const managedServer = (address: string) => {
    const parsed = destination(address)
    return parsed?.local ? servers.find((server) => server.port === parsed.port) : undefined
  }
  const serverItems = draft.servers.map(({ id, name }) => ({ value: id, label: name }))
  const namesById = new Map(draft.servers.map(({ id, name }) => [id, name]))
  const nameFor = (id: string) => namesById.get(id) ?? id
  const selectedOrderId = unordered.find((server) => server.id === orderCandidate)?.id ?? unordered[0]?.id
  const selectedHostId = namesById.has(hostTarget) ? hostTarget : draft.servers[0]?.id

  return (
    <Page
      title="Backends"
      size="narrow"
      description="The servers players reach through Velocity, the order it tries them, and how it forwards player identity."
      actions={
        <Button
          variant="primary"
          loading={save.isPending}
          disabled={!canSave || save.isPending}
          onClick={() => save.mutate(draft)}
        >
          Save configuration
        </Button>
      }
    >
      {children}
      <ProxyDraft draft={state} adding={!!(hostName || (adding && (managedId || externalName || externalAddress)))} />
      <RemoveBackend
        plan={plan}
        itemId={removal?.id ?? ""}
        choose={remove}
        close={() => reviewRemoval(undefined)}
        players={self?.state === "Stopped" ? 0 : self?.playerCountKnown ? self.playerCount : null}
        revisionChanged={!!removal && removal.revision !== draft.expectedRevision}
      />
      {lostRoute && (
        <p role="alert" className="text-sm text-kumo-danger">
          Add a connection order or forced host before saving. Players have no destination in this draft.
        </p>
      )}
      {config.restartRequired && (
        <Banner
          variant="alert"
          icon={<AlertTriangleFilledIcon />}
          title="Restart required"
          description="The running proxy still uses its previous configuration. Restart it from the overview to apply saved changes."
        />
      )}

      <Section
        title={
          <>
            Backend list <Badge variant="neutral">{draft.servers.length}</Badge>
          </>
        }
        description="Each backend has a name players can /server to and the address Velocity connects to."
        actions={
          <Button
            size="sm"
            icon={adding ? <XIcon size={16} /> : <PlusIcon size={16} />}
            aria-expanded={adding}
            onClick={() => {
              if (!adding) setSource(availableServers.length ? "managed" : "external")
              setAdding(!adding)
            }}
          >
            {adding ? "Cancel adding" : "Add backend"}
          </Button>
        }
        contentClassName="@container/backends gap-0 p-0"
      >
        {draft.servers.length ? (
          <div className="divide-y divide-kumo-hairline">
            <div
              aria-hidden="true"
              className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_2rem] gap-3 px-4 py-2 text-xs font-medium text-kumo-subtle @2xl/backends:grid"
            >
              <span>Name</span>
              <span>Address</span>
              <span className="sr-only">Actions</span>
            </div>
            {draft.servers.map((server, index) => {
              const managed = managedServer(server.address)
              const nameError = backendNameError(server.name, duplicateNames)
              return (
                <fieldset
                  key={server.id}
                  aria-label={`Backend ${server.name || index + 1}`}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-start gap-x-3 gap-y-2 px-4 py-3 @2xl/backends:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_2rem]"
                >
                  {/* Errors render beside the input: Kumo's error prop re-mounts it and would drop focus mid-edit. */}
                  <div className="flex min-w-0 flex-col gap-1">
                    <Input
                      aria-label={`Name for backend ${index + 1}`}
                      aria-invalid={Boolean(nameError)}
                      value={server.name}
                      maxLength={64}
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(event) => rename(server.id, event.target.value)}
                    />
                    {nameError && <p className="text-xs text-kumo-danger">{nameError}</p>}
                  </div>
                  <div className="col-span-full row-start-2 flex min-w-0 flex-col gap-1 @2xl/backends:col-span-1 @2xl/backends:col-start-2 @2xl/backends:row-start-1">
                    <Input
                      aria-label={`Address for ${server.name || `backend ${index + 1}`}`}
                      className="font-mono"
                      value={server.address}
                      placeholder="host:port"
                      autoCapitalize="none"
                      spellCheck={false}
                      aria-invalid={!addresses[index]}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          servers: current.servers.map((item, position) =>
                            position === index ? { ...item, address: event.target.value } : item
                          ),
                        }))
                      }
                    />
                    {!!addresses[index] && aliases.has(addresses[index]!.key) && (
                      <p className="text-xs text-kumo-warning">
                        Duplicate destination. Keep both names only if this alias is intentional.
                      </p>
                    )}
                    {!addresses[index] ? (
                      <p className="text-xs text-kumo-danger">
                        Enter a host with an optional port. Bracket IPv6 addresses with ports.
                      </p>
                    ) : (
                      managed && (
                        <p className="text-xs text-kumo-subtle">
                          Panel server {managed.name} · {serverKindLabel(managed.kind)}
                        </p>
                      )
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    shape="square"
                    icon={<TrashIcon size={16} />}
                    className="col-start-2 row-start-1 @2xl/backends:col-start-3"
                    aria-label={`Remove ${server.name || `backend ${index + 1}`}`}
                    onClick={() => reviewRemoval({ id: server.id, revision: draft.expectedRevision })}
                  />
                </fieldset>
              )
            })}
          </div>
        ) : (
          <EmptyState
            inset
            icon={<SignRightIcon />}
            title="No backends yet"
            description="Add a panel server or an external address. Your first backend becomes the default."
          />
        )}
        {adding && (
          <div className="border-t border-kumo-hairline p-4">
            <div className="flex flex-col gap-4 rounded-lg bg-kumo-elevated p-4 ring ring-kumo-hairline">
              <Tabs
                variant="segmented"
                value={source}
                onValueChange={setSource}
                tabs={[
                  { value: "managed", label: "Panel server" },
                  { value: "external", label: "External address" },
                ]}
              />
              {source === "managed" ? (
                availableServers.length ? (
                  <form className="flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={addManaged}>
                    <Select
                      label="Server"
                      className="w-full sm:min-w-64"
                      placeholder="Choose a panel server"
                      items={availableServers.map((server) => ({
                        value: server.id,
                        label: `${server.name} · ${serverKindLabel(server.kind)} · port ${server.port}`,
                      }))}
                      value={managedId}
                      onValueChange={(value) => setManagedId((value as string) ?? "")}
                    />
                    <Button type="submit" variant="primary" disabled={!managedId}>
                      Add backend
                    </Button>
                  </form>
                ) : (
                  <p className="text-sm text-kumo-subtle">
                    Every panel server is already a backend. Add an external address, or create another Minecraft
                    server.
                  </p>
                )
              ) : (
                <form
                  className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start"
                  onSubmit={addExternal}
                >
                  <Input
                    label="Name"
                    value={externalName}
                    maxLength={64}
                    placeholder="lobby"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(event) => setExternalName(event.target.value)}
                  />
                  <Input
                    label="Address"
                    value={externalAddress}
                    placeholder="minecraft.internal:25565"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(event) => setExternalAddress(event.target.value)}
                    description="Host-only addresses use port 25565. Bracket IPv6 addresses."
                  />
                  <Button type="submit" variant="primary" className="sm:mt-7" disabled={!externalAddress.trim()}>
                    Add backend
                  </Button>
                </form>
              )}
            </div>
          </div>
        )}
      </Section>

      <Section
        title="Connection order"
        description="Velocity sends joining players to the first available backend and falls back down the list when one is offline or kicks them."
        contentClassName="gap-0 p-0"
      >
        {draft.try.length ? <ol className="divide-y divide-kumo-hairline">
          {draft.try.map((id, index) => <li key={id} className="flex min-w-0 items-center gap-3 px-4 py-2.5">
            <span className="w-5 shrink-0 text-right text-sm text-kumo-subtle tabular-nums">{index + 1}</span>
            <span className="min-w-0 flex-1 truncate font-medium">{nameFor(id)}{index === 0 && <Badge variant="outline" className="ml-3">Default</Badge>}</span>
            <Button variant="ghost" size="sm" shape="square" icon={<ArrowUpIcon size={16} />} aria-label={`Move ${nameFor(id)} up`} disabled={index === 0} onClick={() => move(index, -1)} />
            <Button variant="ghost" size="sm" shape="square" icon={<ArrowDownIcon size={16} />} aria-label={`Move ${nameFor(id)} down`} disabled={index === draft.try.length - 1} onClick={() => move(index, 1)} />
            <Button variant="ghost" size="sm" shape="square" icon={<XIcon size={16} />} aria-label={`Remove ${nameFor(id)} from the connection order`} onClick={() => setDraft((current) => ({ ...current, try: current.try.filter((value) => value !== id) }))} />
          </li>)}
        </ol> : <p className="px-4 py-3 text-sm text-kumo-subtle">No backends are in the connection order. Players can only join through a forced host.</p>}
        {selectedOrderId && <form className="flex flex-col gap-3 border-t border-kumo-hairline px-4 py-3 sm:flex-row sm:items-end" onSubmit={(event) => {
          event.preventDefault()
          setDraft((current) => ({ ...current, try: [...current.try, selectedOrderId] }))
          setOrderCandidate("")
        }}>
          <Select label="Add to the order" className="w-full sm:min-w-64" items={unordered.map(({ id, name }) => ({ value: id, label: name }))} value={selectedOrderId} onValueChange={(value) => setOrderCandidate((value as string) ?? "")} />
          <Button type="submit">Add</Button>
        </form>}
      </Section>

      <Section
        title="Forced hosts"
        description="Send players who connect with a specific hostname straight to a backend. Point the hostname’s DNS at this proxy."
        contentClassName="gap-0 p-0"
      >
        {draft.forcedHosts.length > 0 && (
          <div className="divide-y divide-kumo-hairline">
            {draft.forcedHosts.map((host, index) => (
              <fieldset
                key={index}
                aria-label={`Forced host ${host.hostname || index + 1}`}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_2rem] items-start gap-x-3 gap-y-2 px-4 py-3 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_2rem]"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <Input
                    aria-label={`Hostname ${index + 1}`}
                    aria-invalid={!hostname(host.hostname) || repeated.has(hostname(host.hostname) ?? "")}
                    value={host.hostname}
                    placeholder="play.example.com"
                    maxLength={253}
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        forcedHosts: current.forcedHosts.map((item, position) =>
                          position === index ? { ...item, hostname: event.target.value } : item
                        ),
                      }))
                    }
                  />
                  {!hostname(host.hostname) ? (
                    <p className="text-xs text-kumo-danger">Enter a hostname without a scheme, port or path.</p>
                  ) : (
                    repeated.has(hostname(host.hostname)!) && (
                      <p className="text-xs text-kumo-danger">Another rule uses this hostname.</p>
                    )
                  )}
                </div>
                <div className="col-span-full row-start-2 flex min-w-0 flex-col gap-1 sm:col-span-1 sm:col-start-2 sm:row-start-1">
                  <Select
                    aria-label={`Backend for ${host.hostname || `forced host ${index + 1}`}`}
                    className="w-full"
                    items={serverItems}
                    value={host.servers[0] ?? ""}
                    placeholder="Choose a backend"
                    onValueChange={(value) =>
                      value &&
                      setDraft((current) => ({
                        ...current,
                        forcedHosts: current.forcedHosts.map((item, position) =>
                          position === index
                            ? {
                                ...item,
                                servers: [value as string, ...item.servers.slice(1).filter((name) => name !== value)],
                              }
                            : item
                        ),
                      }))
                    }
                  />
                  {host.servers.length > 1 && (
                    <p className="text-xs text-kumo-subtle">
                      Then tries {host.servers.slice(1).map(nameFor).join(", ")}
                    </p>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  shape="square"
                  icon={<TrashIcon size={16} />}
                  className="col-start-2 row-start-1 sm:col-start-3"
                  aria-label={`Remove forced host ${host.hostname || index + 1}`}
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      forcedHosts: current.forcedHosts.filter((_, position) => position !== index),
                    }))
                  }
                />
              </fieldset>
            ))}
          </div>
        )}
        {selectedHostId ? (
          <form
            className={`grid gap-3 px-4 py-3 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto] sm:items-end ${draft.forcedHosts.length ? "border-t border-kumo-hairline" : ""}`}
            onSubmit={(event) => {
              event.preventDefault()
              if (!hostName.trim()) return
              setDraft((current) => ({
                ...current,
                forcedHosts: [...current.forcedHosts, { hostname: hostName.trim(), servers: [selectedHostId] }],
              }))
              setHostName("")
            }}
          >
            <Input
              label="Hostname"
              value={hostName}
              placeholder="play.example.com"
              maxLength={253}
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => setHostName(event.target.value)}
            />
            <Select
              label="Backend"
              className="w-full"
              items={serverItems}
              value={selectedHostId}
              onValueChange={(value) => setHostTarget((value as string) ?? "")}
            />
            <Button type="submit" disabled={!hostName.trim()}>
              Add forced host
            </Button>
          </form>
        ) : (
          <p className="px-4 py-3 text-sm text-kumo-subtle">Add a backend before creating forced hosts.</p>
        )}
      </Section>

      <RoutePreview {...plan} />
      <Section
        title="Listener and player forwarding"
        description="How players reach this proxy and how it passes their identity to backends."
      >
        <div className="grid gap-5 @xl/section:grid-cols-[10rem_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-1">
            <Input
              label="Listener port"
              type="number"
              min={1024}
              max={65535}
              aria-invalid={invalidPort}
              value={Number.isFinite(draft.port) ? draft.port : ""}
              onChange={(event) => setDraft((current) => ({ ...current, port: Number(event.target.value) }))}
            />
            {invalidPort && (
              <p className="text-xs text-kumo-danger">
                {conflict ? `${conflict.name} already uses this listener.` : "Use a port from 1024 to 65535."}
              </p>
            )}
          </div>
          <Select
            label="Player forwarding"
            className="w-full"
            description={forwardingOptions.find((option) => option.value === draft.forwardingMode)?.description}
            items={forwardingOptions.map((option) => ({ value: option.value, label: option.label }))}
            value={draft.forwardingMode}
            onValueChange={(value) =>
              value && setDraft((current) => ({ ...current, forwardingMode: value as VelocityForwardingMode }))
            }
          />
        </div>
        <SwitchField
          id="velocity-online-mode"
          label="Authenticate players with Mojang"
          description="Velocity’s online-mode. Leave it on unless another authentication system is intentional."
          checked={draft.onlineMode}
          onCheckedChange={(checked) => setDraft((current) => ({ ...current, onlineMode: checked }))}
        />
        <ForwardingSecret serverId={config.serverId} hasSecret={config.hasForwardingSecret} />
      </Section>

      <VelocityBackendChecks
        serverId={config.serverId}
        draft={toRoutingRequest(draft)}
        dirty={state.dirty}
        blocked={invalidRows || invalidHosts || !!state.conflicts.length}
      />
      {config.warnings.length > 0 && (
        <Banner
          variant="secondary"
          icon={<InfoCircleFilledIcon />}
          title={state.dirty ? "Guidance for the saved configuration" : "Routing guidance"}
          description={
            <span className="flex flex-col gap-1">
              {config.warnings.map((warning) => (
                <span key={warning}>{warning}</span>
              ))}
            </span>
          }
        />
      )}
      <p className="text-sm text-kumo-subtle">
        Other settings, such as the MOTD and compression, stay in{" "}
        <span className="font-mono text-[0.9em]">velocity.toml</span>. Edit them from Files; saving here keeps them
        unchanged.
      </p>
    </Page>
  )
}

function ForwardingSecret({ serverId, hasSecret }: { serverId: string; hasSecret: boolean }) {
  const { secret, copy, changed, pending, show, generate } = useProxySecret(serverId, "native")
  const present = hasSecret || changed || Boolean(secret)
  return (
    <div data-secret className="flex flex-col gap-3 rounded-lg bg-kumo-elevated px-4 py-3.5 ring ring-kumo-hairline">
      <div className="flex flex-col gap-1">
        <p className="font-medium text-kumo-default">Forwarding secret</p>
        <p className="text-sm text-kumo-subtle">
          Modern and BungeeGuard forwarding use a shared secret. If you replace it here, update the secret on each
          backend.
        </p>
      </div>
      {present && (
        <Input
          aria-label="Forwarding secret value"
          className="font-mono"
          type={secret ? "text" : "password"}
          readOnly
          value={secret ?? "Secret is hidden"}
        />
      )}
      {secret && <p className="text-sm text-kumo-subtle">Hidden after copying, leaving this tab or 30 seconds.</p>}
      {changed && (
        <p role="status" className="text-sm">
          Update the shared value on every affected backend. Recheck settings and restart the backends before the proxy.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {present && (
          <Button icon={KeyIcon} loading={pending} onClick={show}>
            {secret ? "Hide" : "Reveal"}
          </Button>
        )}
        {present && (
          <Button icon={CopyIcon} disabled={!secret || pending} onClick={(event) => void copy(event.currentTarget)}>
            Copy
          </Button>
        )}
        {present ? (
          <ConfirmDialog
            trigger={
              <Button icon={SparklesIcon} disabled={pending}>
                Generate new secret
              </Button>
            }
            title="Replace the forwarding secret?"
            description="Players cannot join forwarded backends until each one uses the new secret and the proxy restarts."
            confirmLabel="Generate new secret"
            tone="danger"
            onConfirm={() => generate(true)}
          />
        ) : (
          <Button icon={SparklesIcon} loading={pending} onClick={() => generate(false)}>
            Generate secret
          </Button>
        )}
      </div>
    </div>
  )
}
