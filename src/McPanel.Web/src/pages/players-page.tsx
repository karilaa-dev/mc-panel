import { useServerInterval } from "@/hooks/use-panel-updates"
import { canEditServer } from "@/lib/server-lifecycle"
import { useEffect, useRef, useState, type FormEvent } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useParams } from "react-router-dom"
import { Badge, Banner, Button, DropdownMenu, Input, Select, Table, Tabs } from "@cloudflare/kumo"
import {
  ArchiveIcon,
  BanIcon,
  DoorExitIcon,
  DotsIcon,
  InfoCircleFilledIcon,
  RefreshIcon,
  ShieldCheckIcon,
  UserCheckIcon,
  UserMinusIcon,
  UsersIcon,
} from "@/components/icons"
import { api } from "@/lib/api"
import { formatDate } from "@/lib/format"
import { toast } from "@/lib/toast"
import type { PlayerDto } from "@/lib/contracts"
import { HintButton } from "@/components/controls"
import { EmptyState, QueryFeedback, Skeleton } from "@/components/feedback"
import { ConfirmDialog } from "@/components/modal"
import { Page } from "@/components/page"
import { PlayerInventorySheet } from "@/components/player-inventory-sheet"
import { Section } from "@/components/section"

type PlayerListAction = Parameters<typeof api.playerAction>[2]

type ModerationRequest = { name: string; action: PlayerListAction; onSaved?: () => void }
const moderationActions: Record<PlayerListAction, string> = {
  op: "Grant operator",
  deop: "Remove operator",
  ban: "Ban permanently",
  pardon: "Pardon",
  kick: "Kick",
  whitelist: "Whitelist",
  unwhitelist: "Remove from whitelist",
}
const reverseModeration: Partial<Record<PlayerListAction, PlayerListAction>> = {
  op: "deop",
  ban: "pardon",
  whitelist: "unwhitelist",
  unwhitelist: "whitelist",
}
function reflectsAction(player: PlayerDto | undefined, action: PlayerListAction) {
  switch (action) {
    case "kick":
      return player?.online === false
    case "op":
      return !!player?.operator
    case "deop":
      return !player?.operator
    case "ban":
      return !!player?.banned
    case "pardon":
      return !player?.banned
    case "whitelist":
      return !!player?.whitelisted
    case "unwhitelist":
      return !player?.whitelisted
  }
}

export function PlayersPage() {
  const { serverId = "" } = useParams()
  return <ServerPlayers key={serverId} serverId={serverId} />
}

function ServerPlayers({ serverId }: { serverId: string }) {
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState("all")
  const [confirmation, setConfirmation] = useState<ModerationRequest>()
  const [reason, setReason] = useState("")
  const [receipt, setReceipt] = useState<{
    name: string
    action: PlayerListAction
    state: "checking" | "unconfirmed" | "saved"
    reversible: boolean
  }>()
  const active = useRef(true)
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])
  const queryClient = useQueryClient()
  const [tab, setTab] = useState("players")
  const [inventoryPlayer, setInventoryPlayer] = useState<PlayerDto>()
  const server = useQuery({
    queryKey: ["server", serverId],
    queryFn: ({ signal }) => api.server(serverId, signal),
    refetchInterval: useServerInterval(),
  })
  const players = useQuery({
    queryKey: ["players", serverId],
    queryFn: ({ signal }) => api.players(serverId, signal),
    refetchInterval: 10_000,
  })
  const canManage =
    canEditServer(server.data?.state) &&
    !server.isError &&
    !players.isError &&
    !!players.data &&
    !server.data?.recoveryRequired
  const running = server.data?.state === "Running"
  const manageHint =
    server.isError || players.isError
      ? "Refresh the server and roster before changing access."
      : server.data?.recoveryRequired
        ? "Resolve the recovery incident before changing access."
        : server.isLoading || players.isLoading
          ? "Player actions are unavailable while the server state loads."
          : canManage
            ? undefined
            : `Player lists cannot be changed while the server is ${server.data?.state.toLowerCase() ?? "unavailable"}.`
  const action = useMutation({
    mutationFn: ({ name, action, reason }: ModerationRequest & { reason?: string }) =>
      reason ? api.playerAction(serverId, name, action, reason) : api.playerAction(serverId, name, action),
    onMutate: () => setReceipt(undefined),
    onSuccess: async (updated, request) => {
      setConfirmation(undefined)
      const name = updated.name,
        action = request.action
      const same = (player: PlayerDto) =>
        updated.uuid && player.uuid ? updated.uuid === player.uuid : player.name.toLowerCase() === name.toLowerCase()
      const current = players.data?.find(same)
      const reversible = !!reverseModeration[action] && !reflectsAction(current, action)
      if (updated.commandSent ?? running) {
        setReceipt({ name, action, state: "checking", reversible })
        for (const delay of [200, 600, 1400]) {
          await new Promise((resolve) => setTimeout(resolve, delay))
          if (!active.current) return
          const snapshot = await players.refetch()
          if (!active.current) return
          if (snapshot.isSuccess && reflectsAction(snapshot.data.find(same), action)) {
            setReceipt({ name, action, state: "saved", reversible })
            request.onSaved?.()
            return
          }
        }
        setReceipt({ name, action, state: "unconfirmed", reversible: false })
        return
      }
      queryClient.setQueryData<PlayerDto[]>(["players", serverId], (all = []) => {
        if (!all.some(same)) return [...all, updated].sort((a, b) => a.name.localeCompare(b.name))
        return all.map((player) =>
          same(player)
            ? {
                ...player,
                ...updated,
                inventoryAvailable: player.inventoryAvailable,
                inventorySavedAt: player.inventorySavedAt,
              }
            : player
        )
      })
      setReceipt({ name, action, state: "saved", reversible })
      request.onSaved?.()
    },
    onError: (error) => toast.error(error.message),
  })
  const mutate = (name: string, nextAction: PlayerListAction, onSaved?: () => void) => {
    if (!canManage || action.isPending) return
    action.reset()
    const request = { name, action: nextAction, onSaved }
    if (["op", "ban", "kick"].includes(nextAction)) {
      setConfirmation(request)
      setReason("")
    } else action.mutate(request)
  }
  const all = players.data ?? []
  const query = search.toLowerCase().trim()
  const data = all.filter(
    (player) =>
      (!query || player.name.toLowerCase().includes(query) || player.uuid?.toLowerCase().includes(query)) &&
      (filter === "all" ||
        (filter === "online" && player.online) ||
        (filter === "offline" && !player.online) ||
        (filter === "banned" && player.banned) ||
        (filter === "operator" && player.operator) ||
        (filter === "whitelisted" && player.whitelisted))
  )
  const reverse = receipt?.reversible && receipt.state === "saved" ? reverseModeration[receipt.action] : undefined
  const refresh = async () => {
    const result = await players.refetch()
    if (
      result.isSuccess &&
      receipt?.state === "unconfirmed" &&
      reflectsAction(
        result.data.find((p) => p.name.toLowerCase() === receipt.name.toLowerCase()),
        receipt.action
      )
    )
      setReceipt((current) => (current === receipt ? { ...receipt, state: "saved" } : current))
  }
  const tabs = [
    { value: "players", label: "Players", count: data.length },
    { value: "whitelist", label: "Whitelist", count: data.filter((player) => player.whitelisted).length },
    { value: "operators", label: "Operators", count: data.filter((player) => player.operator).length },
    { value: "banned", label: "Banned", count: data.filter((player) => player.banned).length },
  ]
  const activeLabel = tabs.find((item) => item.value === tab)?.label

  return (
    <Page
      title="Players"
      description="Observed players and Minecraft’s saved access lists."
      actions={
        <Button icon={RefreshIcon} loading={players.isFetching} onClick={() => void refresh()}>
          Refresh players
        </Button>
      }
    >
      <QueryFeedback query={server} title="Server state unavailable" />
      <QueryFeedback query={players} title="Could not load player lists" />
      <div className="flex flex-wrap gap-2">
        <div className="min-w-0 flex-[1_1_15rem]">
          <Input
            aria-label="Find players"
            type="search"
            placeholder="Name or UUID"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select
          className="min-w-44"
          aria-label="Filter players"
          value={filter}
          onValueChange={(value) => setFilter(String(value ?? "all"))}
          items={["all", "online", "offline", "operator", "whitelisted", "banned"].map((value) => ({
            value,
            label: value === "all" ? "All players" : value[0].toUpperCase() + value.slice(1),
          }))}
        />
        {(search || filter !== "all") && (
          <Button
            onClick={() => {
              setSearch("")
              setFilter("all")
            }}
          >
            Clear filters
          </Button>
        )}
      </div>
      {action.error && !confirmation && (
        <p role="alert" className="text-sm text-kumo-danger">
          {action.error.message}
        </p>
      )}
      {receipt && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-kumo-elevated p-3 text-sm ring ring-kumo-hairline">
          <span role="status">
            {receipt.name} · {moderationActions[receipt.action]} ·{" "}
            {receipt.state === "checking"
              ? "Command sent. Checking server state…"
              : receipt.state === "unconfirmed"
                ? "Command sent. Change unconfirmed. Refresh before trying again."
                : "Confirmed"}
          </span>
          {receipt.state === "unconfirmed" && (
            <Button size="sm" onClick={() => void refresh()}>
              Check again
            </Button>
          )}
          {reverse && (
            <Button size="sm" disabled={!canManage || action.isPending} onClick={() => mutate(receipt.name, reverse)}>
              {moderationActions[reverse]} {receipt.name}
            </Button>
          )}
        </div>
      )}
      <Tabs
        variant="underline"
        value={tab}
        onValueChange={setTab}
        tabs={tabs.map((item) => ({
          value: item.value,
          label: (
            <span className="flex items-center gap-1.5" aria-label={item.label}>
              {item.label}
              {players.data && <span className="text-xs text-kumo-subtle tabular-nums">{item.count}</span>}
            </span>
          ),
        }))}
      />
      {manageHint && !server.isLoading && (
        <Banner
          variant="secondary"
          icon={<InfoCircleFilledIcon />}
          title="Player lists are read-only right now"
          description={manageHint}
        />
      )}
      {players.data && (
        <div role="tabpanel" aria-label={activeLabel}>
          {tab === "players" && (
            <Section
              title="Known players"
              description="List actions work while the server is running, stopped, or crashed. Kicking requires a running server."
              flush
            >
              {players.isLoading ? (
                <div className="flex flex-col gap-3 p-4">
                  {Array.from({ length: 3 }, (_, index) => (
                    <Skeleton key={index} className="h-10" />
                  ))}
                </div>
              ) : data.length ? (
                <Table className="record-table">
                  <Table.Header>
                    <Table.Row>
                      <th scope="col" className="w-1/3">
                        Player
                      </th>
                      <th scope="col" className="w-1/6">
                        Status
                      </th>
                      <th scope="col">Access</th>
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {data.map((player) => (
                      <Table.Row key={player.uuid ?? player.name}>
                        <Table.Cell data-field="title">
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <span className="font-medium">{player.name}</span>
                            {player.uuid && (
                              <span className="font-mono text-xs [overflow-wrap:anywhere] text-kumo-subtle">
                                {player.uuid}
                              </span>
                            )}
                            <span className="text-sm text-kumo-subtle">
                              {player.inventorySavedAt
                                ? `Saved ${formatDate(player.inventorySavedAt)}`
                                : player.inventoryAvailable
                                  ? "Saved inventory"
                                  : "No saved data yet"}
                            </span>
                          </div>
                        </Table.Cell>
                        <Table.Cell data-field="status">
                          <Badge variant={player.online ? "success" : "neutral"} appearance="dot">
                            {player.online ? "Online" : "Offline"}
                          </Badge>
                        </Table.Cell>
                        <Table.Cell data-label="Access" data-field="wide">
                          <div className="flex flex-wrap gap-1.5">
                            {player.operator && <Badge variant="purple">Operator</Badge>}
                            {player.whitelisted && <Badge variant="info">Whitelisted</Badge>}
                            {player.banned && <Badge variant="error">Banned</Badge>}
                            {!player.operator && !player.whitelisted && !player.banned && (
                              <span className="text-sm text-kumo-subtle">—</span>
                            )}
                          </div>
                        </Table.Cell>
                        <Table.Cell data-field="actions" className="text-right">
                          <div className="flex justify-end gap-2">
                            <HintButton
                              size="sm"
                              icon={ArchiveIcon}
                              aria-label={`Inventory for ${player.name}`}
                              disabled={!player.uuid}
                              hint={player.uuid ? "View the saved inventory" : "A known UUID is required"}
                              onClick={() => setInventoryPlayer(player)}
                            >
                              Inventory
                            </HintButton>
                            <DropdownMenu>
                              <DropdownMenu.Trigger
                                render={
                                  <HintButton
                                    size="sm"
                                    icon={DotsIcon}
                                    aria-label={`Manage ${player.name}`}
                                    disabled={!canManage || action.isPending}
                                    hint={manageHint}
                                  >
                                    Manage
                                  </HintButton>
                                }
                              />
                              <DropdownMenu.Content align="end">
                                <DropdownMenu.Item
                                  icon={player.whitelisted ? UserMinusIcon : UserCheckIcon}
                                  onClick={() => mutate(player.name, player.whitelisted ? "unwhitelist" : "whitelist")}
                                >
                                  {player.whitelisted ? "Remove from whitelist" : "Whitelist"}
                                </DropdownMenu.Item>
                                <DropdownMenu.Item
                                  icon={ShieldCheckIcon}
                                  onClick={() => mutate(player.name, player.operator ? "deop" : "op")}
                                >
                                  {player.operator ? "Remove operator" : "Make operator"}
                                </DropdownMenu.Item>
                                {player.online && (
                                  <DropdownMenu.Item
                                    icon={DoorExitIcon}
                                    disabled={!running}
                                    onClick={() => mutate(player.name, "kick")}
                                  >
                                    Kick
                                  </DropdownMenu.Item>
                                )}
                                <DropdownMenu.Separator />
                                <DropdownMenu.Item
                                  icon={player.banned ? UserCheckIcon : BanIcon}
                                  variant={player.banned ? "default" : "danger"}
                                  onClick={() => mutate(player.name, player.banned ? "pardon" : "ban")}
                                >
                                  {player.banned ? "Pardon" : "Ban"}
                                </DropdownMenu.Item>
                              </DropdownMenu.Content>
                            </DropdownMenu>
                          </div>
                        </Table.Cell>
                      </Table.Row>
                    ))}
                  </Table.Body>
                </Table>
              ) : (
                <EmptyState
                  inset
                  size="sm"
                  icon={<UsersIcon />}
                  title={all.length ? "No players match your filters" : "No known players"}
                  description={
                    all.length
                      ? "Try a different name or filter."
                      : "Players appear after joining or being added to a server list."
                  }
                />
              )}
            </Section>
          )}
          {tab === "whitelist" && (
            <PlayerListTab
              title="Whitelist"
              description="Players allowed to join when whitelist enforcement is enabled."
              players={data.filter((player) => player.whitelisted)}
              addLabel="Add to whitelist"
              removeLabel="Remove"
              addAction="whitelist"
              removeAction="unwhitelist"
              canManage={canManage}
              pending={action.isPending}
              hint={manageHint}
              onAction={mutate}
            />
          )}
          {tab === "operators" && (
            <PlayerListTab
              title="Operators"
              description="Operators added here receive permission level 4 by default."
              players={data.filter((player) => player.operator)}
              addLabel="Add operator"
              removeLabel="Deop"
              addAction="op"
              removeAction="deop"
              canManage={canManage}
              pending={action.isPending}
              hint={manageHint}
              onAction={mutate}
            />
          )}
          {tab === "banned" && (
            <PlayerListTab
              title="Banned players"
              description="Bans have no expiry. Add an optional reason before confirming."
              players={data.filter((player) => player.banned)}
              addLabel="Ban player"
              removeLabel="Pardon"
              addAction="ban"
              removeAction="pardon"
              canManage={canManage}
              pending={action.isPending}
              hint={manageHint}
              onAction={mutate}
            />
          )}
        </div>
      )}
      {!players.data && players.isLoading && <Skeleton className="h-28" />}
      <ConfirmDialog
        open={!!confirmation}
        onOpenChange={(open) => {
          if (!open) {
            setConfirmation(undefined)
            action.reset()
          }
        }}
        title={confirmation ? `${moderationActions[confirmation.action]} · ${confirmation.name}` : "Manage access"}
        tone="danger"
        confirmLabel={confirmation ? moderationActions[confirmation.action] : "Confirm"}
        description={`${server.data?.name} · ${confirmation?.action === "op" ? (running ? "Minecraft grants the server’s configured operator level. This can allow privileged commands." : "This grants level 4 access, including server management commands.") : confirmation?.action === "ban" ? "The ban lasts until a moderator pardons this player." : "The player will be disconnected and can rejoin."}`}
        closeOnConfirm={false}
        pending={action.isPending}
        disabled={!canManage || (confirmation?.action === "kick" && !running)}
        onConfirm={() => confirmation && action.mutate({ ...confirmation, reason: reason.trim() })}
      >
        {confirmation && confirmation.action !== "op" && (
          <Input label="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={120} />
        )}
        {action.error && (
          <p role="alert" className="text-sm text-kumo-danger">
            {action.error.message}
          </p>
        )}
      </ConfirmDialog>
      <PlayerInventorySheet
        serverId={serverId}
        player={inventoryPlayer}
        open={Boolean(inventoryPlayer)}
        onOpenChange={(open) => !open && setInventoryPlayer(undefined)}
      />
    </Page>
  )
}

function PlayerListTab({
  title,
  description,
  players,
  addLabel,
  removeLabel,
  addAction,
  removeAction,
  canManage,
  pending,
  hint,
  onAction,
}: {
  title: string
  description: string
  players: PlayerDto[]
  addLabel: string
  removeLabel: string
  addAction: PlayerListAction
  removeAction: PlayerListAction
  canManage: boolean
  pending: boolean
  hint?: string
  onAction: (name: string, action: PlayerListAction, onSaved?: () => void) => void
}) {
  const [nickname, setNickname] = useState("")
  const valid = /^[A-Za-z0-9_]{1,16}$/.test(nickname)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!valid || !canManage || pending) return
    onAction(nickname, addAction, () => setNickname((value) => (value === nickname ? "" : value)))
  }
  return (
    <Section title={title} description={description} flush>
      <form
        onSubmit={submit}
        className="flex flex-col gap-2 border-b border-kumo-hairline p-4 sm:flex-row sm:items-end"
      >
        <div className="flex-1 sm:max-w-sm">
          <Input
            label="Player nickname"
            value={nickname}
            onChange={(event) => setNickname(event.target.value)}
            minLength={1}
            maxLength={16}
            pattern="[A-Za-z0-9_]+"
            placeholder="Minecraft nickname"
            autoComplete="off"
            disabled={!canManage || pending}
          />
        </div>
        <HintButton type="submit" variant="primary" loading={pending} disabled={!canManage || !valid} hint={hint}>
          {addLabel}
        </HintButton>
      </form>
      {players.length ? (
        <Table className="record-table">
          <Table.Header>
            <Table.Row>
              <th scope="col">Player</th>
              <th scope="col">UUID</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {players.map((player) => (
              <Table.Row key={player.uuid ?? player.name}>
                <Table.Cell data-field="title" className="font-medium">
                  {player.name}
                </Table.Cell>
                <Table.Cell data-label="UUID" data-field="wide" className="font-mono text-xs text-kumo-subtle">
                  {player.uuid ?? "Unknown"}
                </Table.Cell>
                <Table.Cell data-field="actions" className="text-right">
                  <HintButton
                    size="sm"
                    variant="secondary-destructive"
                    disabled={!canManage || pending}
                    hint={hint}
                    aria-label={`${removeLabel} ${player.name}`}
                    onClick={() => onAction(player.name, removeAction)}
                  >
                    {removeLabel}
                  </HintButton>
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      ) : (
        <EmptyState
          inset
          size="sm"
          icon={<UsersIcon />}
          title={`No ${title.toLowerCase()}`}
          description="Add a player by nickname to get started."
        />
      )}
    </Section>
  )
}
