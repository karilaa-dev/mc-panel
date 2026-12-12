import { isProxyKind } from "@/lib/server-kind"
import { serverLifecycle } from "@/lib/server-lifecycle"
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react"
import { Link, Outlet, useLocation } from "react-router-dom"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Breadcrumbs, Button, DropdownMenu, LinkProvider, Sidebar, SkeletonLine, cn, useSidebar } from "@cloudflare/kumo"
import { ActivityIcon, AdjustmentsHorizontalIcon, ArchiveIcon, CalendarCheckIcon, ChevronDownIcon, CoffeeIcon, CpuIcon, DeviceDesktopIcon, FolderIcon, GaugeIcon, LayoutDashboardIcon, LogoutIcon, MenuIcon, MoonIcon, PackageIcon, PhotoIcon, PlayerStopIcon, PlayerPlayIcon, PlugIcon, PlusIcon, RefreshIcon, SelectorIcon, SettingsIcon, ShareIcon, SignRightIcon, SunIcon, Terminal2Icon, UserCircleIcon, UsersIcon } from "@/components/icons"
import { api } from "@/lib/api"
import type { ServerSummaryDto } from "@/lib/contracts"
import { toast } from "@/lib/toast"
import { useTheme } from "@/components/theme-provider"
import { StatusBadge } from "@/components/status-badge"
import { ServerAvatar } from "@/components/server-icon"
import { ImmediateStopButton } from "@/components/immediate-stop-button"
import { RouterLink } from "@/components/router-link"
import { pendingLifecycleLabels, useServerLifecycle } from "@/hooks/use-server-lifecycle"
import { ServerMetrics, WorldBanner } from "@/components/overview-panels"
import { PageFallback } from "@/components/page-fallback"
import { contentFrame } from "@/components/page"

type IconComponent = ComponentType<{ className?: string }>
type NavigationItem = {
  label: string
  path: string
  icon: IconComponent
  /** Server kinds that offer the page. Omitted means every server type. */
  kinds?: (server: ServerSummaryDto) => boolean
}

const isGate = (server: ServerSummaryDto) => server.kind === "Gate"
const isVelocity = (server: ServerSummaryDto) => server.kind === "Velocity"
const isJavaServer = (server: ServerSummaryDto) => server.kind !== "Gate"
const isMinecraft = (server: ServerSummaryDto) => !isProxyKind(server.kind)

const dashboardItem: NavigationItem = { label: "Dashboard", path: "/", icon: LayoutDashboardIcon }
const createItem: NavigationItem = { label: "Create server", path: "/create", icon: PlusIcon }
const serverItems: NavigationItem[] = [
  // Pages every server has come first, so they hold the same rows on every server type.
  { label: "Overview", path: "", icon: GaugeIcon },
  { label: "Console", path: "/console", icon: Terminal2Icon },
  { label: "Files", path: "/files", icon: FolderIcon },
  // Both proxies list their backends in the same row.
  { label: "Backends", path: "/backends", icon: SignRightIcon, kinds: isGate },
  { label: "Backends", path: "/velocity", icon: SignRightIcon, kinds: isVelocity },
  { label: "Gate settings", path: "/gate", icon: ShareIcon, kinds: isGate },
  { label: "Players", path: "/players", icon: UsersIcon, kinds: isMinecraft },
  { label: "Backups", path: "/backups", icon: ArchiveIcon, kinds: isJavaServer },
  { label: "Schedules", path: "/schedules", icon: CalendarCheckIcon, kinds: isJavaServer },
]
const configurationItems: NavigationItem[] = [
  { label: "Server properties", path: "/properties", icon: AdjustmentsHorizontalIcon, kinds: isMinecraft },
  { label: "Server icon", path: "/icon", icon: PhotoIcon, kinds: isJavaServer },
  { label: "Runtime", path: "/runtime", icon: CpuIcon, kinds: isJavaServer },
  // Loader-specific pages go last, where their presence never moves the rows above.
  { label: "Mods", path: "/mods", icon: PackageIcon, kinds: (server) => isMinecraft(server) && isModded(server) },
  { label: "Plugins", path: "/plugins", icon: PlugIcon, kinds: (server) => server.kind === "Paper" || server.kind === "Velocity" },
]
const allServerItems = [...serverItems, ...configurationItems]
const systemItems: NavigationItem[] = [
  { label: "Activity", path: "/activity", icon: ActivityIcon },
  { label: "Java", path: "/java", icon: CoffeeIcon },
  { label: "Panel settings", path: "/panel-settings", icon: SettingsIcon },
]
const sidebarStorageKey = "sidebar-collapsed"

function isModded(server?: ServerSummaryDto) {
  return Boolean(server && (["Fabric", "Forge", "NeoForge"].includes(server.kind) || server.modpack))
}

/** The pages a server offers. Until its type is known, only the pages every server has. */
function serverNavigation(server?: ServerSummaryDto, items = allServerItems) {
  return items.filter(item => !item.kinds || (server && item.kinds(server)))
}

function statusTone(state: ServerSummaryDto["state"]) {
  if (state === "Running") return "bg-kumo-success"
  if (state === "Crashed" || state === "Error") return "bg-kumo-danger"
  if (state === "Stopped") return "bg-slate-400 dark:bg-slate-500"
  return "bg-kumo-info"
}

/** Kumo draws sidebar icons at 16px and 40% opacity, which leaves Tabler's padded glyphs faint beside the labels. */
const navigationIcon = "size-4.5 shrink-0 text-kumo-subtle transition-colors group-hover/menu-button:text-kumo-default group-data-[active]/menu-button:text-kumo-default"

/**
 * A page link. `unread` marks news on that page, such as Modrinth updates nobody has looked at
 * yet; the dot sits on the icon so it stays in place when the sidebar collapses to icons.
 */
function NavigationLink({ item, href, unread }: { item: NavigationItem; href: string; unread?: string }) {
  const { pathname } = useLocation()
  const active = href === "/" ? pathname === "/" : pathname === href
  const icon = unread
    ? <span className="relative flex shrink-0">
      <item.icon className={navigationIcon} />
      <span
        aria-hidden="true"
        data-testid="unread-indicator"
        className={cn(
          "absolute -top-px -right-px size-2 rounded-full bg-kumo-brand ring-2 ring-(--sidebar-bg)",
          "group-hover/menu-button:ring-(--sidebar-active-bg) group-focus-visible/menu-button:ring-(--sidebar-active-bg) group-data-[active]/menu-button:ring-(--sidebar-active-bg)",
        )}
      />
    </span>
    : <item.icon className={navigationIcon} />
  return (
    <Sidebar.MenuButton className="server-nav-link aria-[current=page]:font-semibold" icon={icon} href={href} itemId={href} active={active} tooltip={unread ? `${item.label} · ${unread}` : item.label} aria-current={active ? "page" : undefined} aria-description={unread}>
      {item.label}
    </Sidebar.MenuButton>
  )
}

/** Unread Modrinth updates for the server's mods or plugins, checked by the panel even with no browser open. */
function useExtensionUpdateNotice(server?: ServerSummaryDto) {
  const folder = server ? extensionFolder(server) : undefined
  const { data } = useQuery({
    queryKey: ["extension-updates", server?.id ?? ""],
    queryFn: () => api.extensionUpdates(server!.id),
    enabled: Boolean(folder),
    refetchInterval: 60_000,
  })
  if (!folder || !data?.unseen) return undefined
  return { path: `/${folder}`, label: `${data.unseen} new ${data.unseen === 1 ? "update" : "updates"}` }
}

function extensionFolder(server: ServerSummaryDto) {
  if (["Fabric", "Forge", "NeoForge"].includes(server.kind)) return "mods"
  if (server.kind === "Paper" || server.kind === "Velocity") return "plugins"
  return undefined
}

/** Stay on the same tool when switching servers. Proxy backend routes differ by implementation. */
function serverDestination(pathname: string, server: ServerSummaryDto) {
  const section = pathname.match(/^\/servers\/[^/]+(\/[^/]+)\/?$/)?.[1]
  const destination = serverNavigation(server).find((item) =>
    item.path === section || (item.label === "Backends" && (section === "/backends" || section === "/velocity")))
  return `/servers/${server.id}${destination?.path ?? ""}`
}

function ServerTabs({ servers, serverId }: { servers: ServerSummaryDto[]; serverId: string }) {
  const { pathname } = useLocation()
  const active = useRef<HTMLAnchorElement>(null)
  const { isMobile, setOpenMobile } = useSidebar()
  useLayoutEffect(() => {
    const tab = active.current
    if (!tab?.parentElement) return
    const reveal = () => tab.scrollIntoView({ block: "nearest", inline: "nearest" })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(tab.parentElement)
    return () => observer.disconnect()
  }, [serverId, servers.length])

  return <div className="flex h-13 min-w-0 items-center border-b border-kumo-line bg-kumo-base">
    {isMobile && <Button variant="ghost" shape="square" className="mx-1" icon={<MenuIcon size={20} />} aria-label="Open navigation" onClick={() => setOpenMobile(true)} />}
    <nav aria-label="Servers" className="flex h-full min-w-0 overflow-x-auto overscroll-x-contain">
      {servers.map((server) => {
        const selected = server.id === serverId
        const state = server.state === "BackingUp" ? "Backing up" : server.state
        return <Link key={server.id} ref={selected ? active : undefined} to={serverDestination(pathname, server)}
          aria-label={server.name} aria-current={selected ? "true" : undefined} aria-description={state} title={`${server.name} · ${state}`}
          className={cn("relative flex max-w-48 shrink-0 items-center gap-2.5 border-r border-kumo-line px-3 text-sm font-medium no-underline outline-offset-[-3px] sm:max-w-60 sm:px-5",
            selected ? "bg-kumo-canvas text-kumo-strong before:absolute before:inset-x-0 before:top-0 before:h-[3px] before:bg-kumo-brand" : "text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default")}>
          <ServerAvatar server={server} className="size-6" />
          <span className="truncate">{server.name}</span>
          <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", statusTone(server.state),
            (server.state === "Error" || server.state === "Crashed") && "rotate-45 rounded-[1px]")} />
        </Link>
      })}
    </nav>
    <Link to="/create" aria-label="Create server" title="Create server" className="mx-1.5 flex size-9 shrink-0 items-center justify-center rounded-lg text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default"><PlusIcon size={20} /></Link>
  </div>
}

function ServerPicker({ servers, current }: { servers: ServerSummaryDto[]; current: ServerSummaryDto }) {
  const { pathname } = useLocation()
  return <DropdownMenu>
    <DropdownMenu.Trigger render={<button type="button" aria-label={`Switch server, ${current.name}`}
      className="flex min-w-0 cursor-pointer items-center gap-3 rounded-xl bg-kumo-recessed px-3 py-2.5 text-sm font-medium text-kumo-strong ring ring-kumo-line hover:bg-kumo-tint group-data-[state=collapsed]/sidebar:justify-center group-data-[state=collapsed]/sidebar:p-1" />}>
      <ServerAvatar server={current} className="size-8 group-data-[state=collapsed]/sidebar:size-6" />
      <span className="truncate group-data-[state=collapsed]/sidebar:hidden">{current.name}</span>
      <SelectorIcon className="ml-auto shrink-0 text-kumo-subtle group-data-[state=collapsed]/sidebar:hidden" size={18} />
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="start" className="max-h-80 w-56 overflow-y-auto">
      <DropdownMenu.LinkItem href="/" icon={LayoutDashboardIcon}>Dashboard</DropdownMenu.LinkItem>
      <DropdownMenu.Separator />
      {servers.map(server => <DropdownMenu.LinkItem key={server.id} href={serverDestination(pathname, server)}>
        <ServerAvatar server={server} className="size-5" /><span className="truncate">{server.name}</span>
      </DropdownMenu.LinkItem>)}
      <DropdownMenu.Separator />
      <DropdownMenu.LinkItem href="/create" icon={PlusIcon}>Create server</DropdownMenu.LinkItem>
    </DropdownMenu.Content>
  </DropdownMenu>
}

function ServerLink({ server }: { server: ServerSummaryDto }) {
  const stateLabel = server.state === "BackingUp" ? "Backing up" : server.state
  const avatar = (
    <span className="relative flex size-4.5 shrink-0">
      <ServerAvatar server={server} className="size-full" />
      <span
        aria-hidden="true"
        className={cn(
          "absolute -right-[3px] -bottom-[3px] size-2 rounded-full ring-2 ring-(--sidebar-bg)",
          "group-hover/menu-button:ring-(--sidebar-active-bg) group-focus-visible/menu-button:ring-(--sidebar-active-bg) group-data-[active]/menu-button:ring-(--sidebar-active-bg)",
          statusTone(server.state),
          (server.state === "Crashed" || server.state === "Error") && "rotate-45 rounded-[1px]",
        )}
      />
    </span>
  )
  return (
    <Sidebar.MenuButton icon={avatar} href={`/servers/${server.id}`} aria-description={stateLabel} tooltip={`${server.name} · ${stateLabel}`}>
      {server.name}
    </Sidebar.MenuButton>
  )
}

/** Holds the roster's place while the first server list loads. */
function ServerRowsPlaceholder() {
  return Array.from({ length: 2 }, (_, index) => (
    <li key={index} aria-hidden="true" className="delayed-appear flex min-h-8.5 items-center gap-3 px-3 group-data-[state=collapsed]/sidebar:justify-center group-data-[state=collapsed]/sidebar:px-0">
      <SkeletonLine className="size-4.5 shrink-0 rounded-[5px]" />
      <SkeletonLine className="h-2.5 w-24 rounded-full group-data-[state=collapsed]/sidebar:hidden" />
    </li>
  ))
}

/** Closes the mobile navigation sheet whenever the route changes. */
function MobileSidebarCloser() {
  const sidebar = useSidebar()
  const { pathname } = useLocation()
  const latest = useRef(sidebar)
  useEffect(() => { latest.current = sidebar })
  useEffect(() => {
    if (latest.current.isMobile) latest.current.setOpenMobile(false)
  }, [pathname])
  return null
}

function AccountMenu() {
  const queryClient = useQueryClient()
  const { theme, setTheme } = useTheme()
  async function logout() {
    try {
      await api.logout()
      queryClient.clear()
      window.location.assign("/")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not log out.")
    }
  }
  const themes = [
    { value: "system", label: "System", icon: DeviceDesktopIcon },
    { value: "light", label: "Light", icon: SunIcon },
    { value: "dark", label: "Dark", icon: MoonIcon },
  ] as const
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={
        <button type="button" aria-label="Administrator" className="flex h-8.5 min-w-0 flex-1 group-data-[state=collapsed]/sidebar:flex-none cursor-pointer items-center gap-2 rounded-lg px-2 text-sm font-medium text-kumo-default hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none data-[popup-open]:bg-kumo-tint" />
      }>
        <UserCircleIcon size={20} className="shrink-0 text-kumo-subtle" />
        <span className="truncate group-data-[state=collapsed]/sidebar:hidden">Administrator</span>
        <SelectorIcon size={16} className="ml-auto shrink-0 text-kumo-subtle group-data-[state=collapsed]/sidebar:hidden" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Content side="top" align="end" className="min-w-52">
        <DropdownMenu.Group>
          <DropdownMenu.Label>Theme</DropdownMenu.Label>
          {themes.map((option) => <DropdownMenu.Item key={option.value} icon={option.icon} selected={theme === option.value} onClick={() => setTheme(option.value)}>{option.label}</DropdownMenu.Item>)}
        </DropdownMenu.Group>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={LogoutIcon} variant="danger" onClick={() => void logout()}>Log out</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

function AppSidebar({ servers, serversLoading, currentServer, serverId }: { servers: ServerSummaryDto[]; serversLoading: boolean; currentServer?: ServerSummaryDto; serverId?: string }) {
  const { pathname } = useLocation()
  const { isMobile, setOpenMobile, scrollItemIntoView } = useSidebar()
  // On a short screen the selected server's pages can sit below the fold; bring the current one into view.
  // Type-specific pages only mount once the server's kind is known, so scroll again when it arrives.
  const serverKind = currentServer?.kind
  useEffect(() => { scrollItemIntoView(pathname) }, [pathname, serverKind, scrollItemIntoView])
  const updateNotice = useExtensionUpdateNotice(currentServer)
  const groups = [serverItems, configurationItems].map(items => serverNavigation(currentServer, items))

  return (
    <Sidebar
      aria-label="Application sidebar"
      className="md:sticky md:top-0 md:h-svh"
      // Any link closes the mobile sheet, including one to the current page.
      onClick={(event) => { if (isMobile && (event.target as Element).closest("a[href]")) setOpenMobile(false) }}
    >
      <Sidebar.Header className="h-13 gap-2.5 px-3.5">
        <Link to="/" aria-label={serverId ? "Dashboard" : "MC Panel"} className="flex min-w-0 items-center gap-2.5 rounded-lg text-kumo-strong no-underline focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none">
          <img src="/mcpanel.svg" alt="" className="size-8 shrink-0" />
          <span className="truncate text-lg font-semibold">MC Panel</span>
        </Link>
      </Sidebar.Header>
      <Sidebar.Content>
        {serverId ? <>
          <Sidebar.Group className="pb-3">
            {currentServer ? <ServerPicker servers={servers} current={currentServer} /> : <NavigationLink item={dashboardItem} href="/" />}
          </Sidebar.Group>
          {groups.map((group, index) =>
            group.length > 0 && <Sidebar.Group key={index}>
              {index === 1 && <Sidebar.GroupLabel>Configuration</Sidebar.GroupLabel>}
              <Sidebar.Menu>
                {group.map((item) => <NavigationLink key={item.path} item={item} href={`/servers/${serverId}${item.path}`} unread={updateNotice?.path === item.path ? updateNotice.label : undefined} />)}
              </Sidebar.Menu>
            </Sidebar.Group>)}
        </> : <>
          <Sidebar.Group>
            <Sidebar.Menu><NavigationLink item={dashboardItem} href="/" /></Sidebar.Menu>
          </Sidebar.Group>
          <Sidebar.Group>
            <Sidebar.GroupLabel>Servers</Sidebar.GroupLabel>
            <Sidebar.Menu>
              {serversLoading ? <ServerRowsPlaceholder /> : servers.map((server) => <ServerLink key={server.id} server={server} />)}
              <NavigationLink item={createItem} href={createItem.path} />
            </Sidebar.Menu>
          </Sidebar.Group>
        </>}
      </Sidebar.Content>
      <div className="shrink-0 border-t border-kumo-line px-[11px] py-2 transition-[padding] duration-(--sidebar-animation-duration) group-not-data-[state=collapsed]/sidebar:px-3.5">
        <Sidebar.Menu>{systemItems.map((item) => <NavigationLink key={item.path} item={item} href={item.path} />)}</Sidebar.Menu>
      </div>
      <Sidebar.Footer className="gap-1 px-[11px] group-not-data-[state=collapsed]/sidebar:px-2.5 group-data-[state=collapsed]/sidebar:h-auto group-data-[state=collapsed]/sidebar:flex-col group-data-[state=collapsed]/sidebar:py-2">
        <Sidebar.Trigger />
        <AccountMenu />
      </Sidebar.Footer>
    </Sidebar>
  )
}

/** Keep the normal stop and restart paths visible on server work pages. */
function ServerHeaderActions({ server, compact }: { server: ServerSummaryDto; compact: boolean }) {
  const lifecycle = useServerLifecycle(server)
  const pending = lifecycle.pendingAction
  const action = serverLifecycle[server.state]?.action
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 @max-3xl:col-span-full">
      <span className="mr-auto"><StatusBadge state={server.state} /></span>
      {pending ? <Button size="sm" loading>{pendingLifecycleLabels[pending]}</Button> : <>
        {action && <Button size="sm" variant={action === "start" ? "primary" : "secondary"}
          icon={action === "start" ? PlayerPlayIcon : PlayerStopIcon} disabled={lifecycle.busy} onClick={() => lifecycle.run(action)}>
          {serverLifecycle[server.state].label}
        </Button>}
        {server.state === "Running" && <Button size="sm" icon={RefreshIcon} disabled={lifecycle.busy} onClick={() => lifecycle.run("restart")}>Restart</Button>}
      </>}
      <ImmediateStopButton server={server} size="sm" compact={compact} />
    </div>
  )
}

function AppHeader({ servers, currentServer, serverId }: { servers: ServerSummaryDto[]; currentServer?: ServerSummaryDto; serverId?: string }) {
  const headerRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const header = headerRef.current
    if (!header) return
    const measure = () => header.parentElement?.style.setProperty("--panel-header-height", `${header.offsetHeight}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(header, { box: "border-box" })
    return () => observer.disconnect()
  }, [])
  const { pathname } = useLocation()
  const { isMobile, setOpenMobile } = useSidebar()
  const serverSection = serverId ? allServerItems.find((item) => pathname === `/servers/${serverId}${item.path}`) : undefined
  const pageName = /^\/servers\/[^/]+\/creating\/[^/]+$/.test(pathname) ? "Creating server"
    : serverSection?.label
      ?? [dashboardItem, createItem, ...systemItems].find((item) => item.path === pathname)?.label
      ?? "MC Panel"
  const onOverview = Boolean(serverId && pathname.replace(/\/$/, "") === `/servers/${serverId}`)
  const [showSummary, setShowSummary] = useState(true)
  const { data: server } = useQuery({
    queryKey: ["server", serverId], queryFn: () => api.server(serverId!),
    enabled: Boolean(currentServer && !onOverview), placeholderData: currentServer, refetchInterval: 3_000,
  })
  const showTools = !onOverview && currentServer && server
  const summary = showTools && serverSection

  return <>
    <header ref={headerRef} className="@container sticky top-0 z-10 shrink-0 bg-kumo-canvas/95 backdrop-blur-md">
      {serverId && <ServerTabs serverId={serverId} servers={servers} />}
      {!onOverview && <div className={cn(contentFrame, "flex min-h-14 items-center gap-3 border-b border-kumo-line", currentServer && "@max-3xl:grid @max-3xl:grid-cols-[minmax(0,1fr)_auto] @max-3xl:gap-y-1 @max-3xl:py-2")}>
        {isMobile && !serverId && <Button variant="ghost" shape="square" size="sm" className="-ml-1" icon={<MenuIcon size={20} />} aria-label="Open navigation" onClick={() => setOpenMobile(true)} />}
        <Breadcrumbs className="min-w-0 flex-1">
          {currentServer && <>
            <Breadcrumbs.Link aria-label={`${currentServer.name} overview`} href={`/servers/${currentServer.id}`}><span className="max-w-28 truncate sm:max-w-48">{currentServer.name}</span></Breadcrumbs.Link>
            <Breadcrumbs.Separator />
          </>}
          <Breadcrumbs.Current>{pageName}</Breadcrumbs.Current>
        </Breadcrumbs>
        {summary && <Button size="sm" variant="ghost" shape="square" icon={<ChevronDownIcon size={18} className={showSummary ? "rotate-180" : undefined} />}
          aria-expanded={showSummary} aria-label={showSummary ? "Hide server summary" : "Show server summary"}
          title={showSummary ? "Hide server summary" : "Show server summary"} onClick={() => setShowSummary(!showSummary)} />}
        {showTools && <ServerHeaderActions server={server} compact={isMobile} />}
      </div>}
    </header>
    {summary && showSummary && <div className={cn(contentFrame, "@container flex flex-col gap-4 pt-4 md:gap-5")}>
      <WorldBanner server={server} secondary />
      <ServerMetrics server={server} />
    </div>}
  </>
}

function MobileShortcuts({ server }: { server: ServerSummaryDto }) {
  const { isMobile } = useSidebar()
  const { pathname } = useLocation()
  if (!isMobile) return null
  return <nav aria-label="Server shortcuts" className="sticky bottom-0 z-10 flex justify-around border-t border-kumo-line bg-kumo-base pb-[env(safe-area-inset-bottom)] md:hidden">
    {serverNavigation(server).slice(0, 5).map((item) => {
      const href = `/servers/${server.id}${item.path}`
      return <Link key={href} to={href} aria-current={pathname === href ? "page" : undefined}
        className="flex min-w-0 flex-1 flex-col items-center gap-1 py-2.5 text-sm font-medium text-kumo-subtle no-underline aria-[current=page]:text-kumo-link">
        <item.icon className="size-5" /><span className="max-w-full truncate">{item.label}</span>
      </Link>
    })}
  </nav>
}

export function AppShell() {
  const mainRef = useRef<HTMLElement>(null)
  const location = useLocation()
  const serverId = location.pathname.match(/^\/servers\/([^/]+)/)?.[1]
  const { data: servers = [], isPending: serversLoading } = useQuery({ queryKey: ["servers"], queryFn: api.servers, refetchInterval: 5_000 })
  const currentServer = servers.find((server) => server.id === serverId)
  const [defaultOpen] = useState(() => localStorage.getItem(sidebarStorageKey) !== "true")
  const persistSidebar = useCallback((open: boolean) => localStorage.setItem(sidebarStorageKey, String(!open)), [])

  return (
    <LinkProvider component={RouterLink}>
      <Sidebar.Provider className="panel-shell" defaultOpen={defaultOpen} collapsible="icon" onOpenChange={persistSidebar}>
        <a href="#main-content" className="sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:not-sr-only focus:rounded-lg focus:bg-kumo-base focus:px-4 focus:py-2 focus:text-kumo-strong"
          onClick={(event) => {
            if (!mainRef.current) return
            event.preventDefault()
            mainRef.current.focus({ preventScroll: true })
            mainRef.current.scrollIntoView({ block: "start" })
          }}
        >Skip to content</a>
        <MobileSidebarCloser />
        <AppSidebar servers={servers} serversLoading={serversLoading} currentServer={currentServer} serverId={serverId} />
        <div className="flex min-h-svh min-w-0 flex-1 flex-col bg-kumo-canvas">
          <AppHeader servers={servers} currentServer={currentServer} serverId={serverId} />
          <main ref={mainRef} id="main-content" tabIndex={-1} className="flex scroll-mt-[var(--panel-header-height)] min-w-0 flex-1 flex-col">
            <Suspense fallback={<PageFallback />}><Outlet key={serverId} /></Suspense>
          </main>
          {serverId && currentServer && <MobileShortcuts server={currentServer} />}
        </div>
      </Sidebar.Provider>
    </LinkProvider>
  )
}
