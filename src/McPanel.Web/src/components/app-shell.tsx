import { isProxyKind } from "@/lib/server-kind"
import { serverLifecycle } from "@/lib/server-lifecycle"
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react"
import { Link, Outlet, useLocation } from "react-router-dom"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Breadcrumbs, Button, DropdownMenu, LinkProvider, Sidebar, SkeletonLine, cn, useSidebar } from "@cloudflare/kumo"
import { ActivityIcon, AdjustmentsHorizontalIcon, ArchiveIcon, CalendarCheckIcon, CoffeeIcon, CpuIcon, DeviceDesktopIcon, FolderIcon, GaugeIcon, LayoutDashboardIcon, LogoutIcon, MenuIcon, MoonIcon, PackageIcon, PhotoIcon, PlayerStopIcon, PlayerPlayIcon, PlugIcon, PlusIcon, RefreshIcon, SelectorIcon, SettingsIcon, ShareIcon, SignRightIcon, SunIcon, Terminal2Icon, UserCircleIcon, UsersIcon } from "@/components/icons"
import { api } from "@/lib/api"
import type { ServerSummaryDto } from "@/lib/contracts"
import { toast } from "@/lib/toast"
import { useTheme } from "@/components/theme-provider"
import { StatusBadge } from "@/components/status-badge"
import { ServerAvatar } from "@/components/server-icon"
import { ImmediateStopButton } from "@/components/immediate-stop-button"
import { RouterLink } from "@/components/router-link"
import { pendingLifecycleLabels, useServerLifecycle } from "@/hooks/use-server-lifecycle"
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
  { label: "Server properties", path: "/properties", icon: AdjustmentsHorizontalIcon, kinds: isMinecraft },
  { label: "Server icon", path: "/icon", icon: PhotoIcon, kinds: isJavaServer },
  { label: "Runtime", path: "/runtime", icon: CpuIcon, kinds: isJavaServer },
  // Loader-specific pages go last, where their presence never moves the rows above.
  { label: "Mods", path: "/mods", icon: PackageIcon, kinds: (server) => isMinecraft(server) && isModded(server) },
  { label: "Plugins", path: "/plugins", icon: PlugIcon, kinds: (server) => server.kind === "Paper" || server.kind === "Velocity" },
]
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
function serverNavigation(server?: ServerSummaryDto) {
  if (!server) return serverItems.filter((item) => !item.kinds)
  return serverItems.filter((item) => !item.kinds || item.kinds(server))
}

function statusTone(state: ServerSummaryDto["state"]) {
  if (state === "Running") return "bg-kumo-success"
  if (state === "Crashed" || state === "Error") return "bg-kumo-danger"
  if (state === "Stopped") return "bg-kumo-interact"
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
    <Sidebar.MenuButton className="aria-[current=page]:font-semibold" icon={icon} href={href} itemId={href} active={active} tooltip={unread ? `${item.label} · ${unread}` : item.label} aria-current={active ? "page" : undefined} aria-description={unread}>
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

/** A roster row. The status dot sits on the avatar so it stays put when the sidebar collapses to icons. */
function ServerLink({ server, selected }: { server: ServerSummaryDto; selected: boolean }) {
  const { pathname } = useLocation()
  const section = pathname.match(/^\/servers\/[^/]+(\/[^/]+)$/)?.[1]
  const destination = serverNavigation(server).find((item) => item.path === section)
  const href = `/servers/${server.id}${destination?.path ?? ""}`
  const stateLabel = server.state === "BackingUp" ? "Backing up" : server.state
  const avatar = (
    <span className="relative flex size-4.5 shrink-0">
      <ServerAvatar server={server} className="size-full rounded-[5px]" />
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
    <Sidebar.MenuButton icon={avatar} href={href} aria-description={stateLabel} active={selected} tooltip={`${server.name} · ${stateLabel}`} aria-current={selected ? "true" : undefined}>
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

/**
 * Three fixed zones: the roster under Dashboard, the selected server's pages below it, and the
 * system links pinned above the footer. Opening a server fills space below the roster, so nothing
 * the pointer is on moves.
 */
function AppSidebar({ servers, serversLoading, currentServer, serverId }: { servers: ServerSummaryDto[]; serversLoading: boolean; currentServer?: ServerSummaryDto; serverId?: string }) {
  const { pathname } = useLocation()
  const { isMobile, setOpenMobile, scrollItemIntoView } = useSidebar()
  // On a short screen the selected server's pages can sit below the fold; bring the current one into view.
  // Type-specific pages only mount once the server's kind is known, so scroll again when it arrives.
  const serverKind = currentServer?.kind
  useEffect(() => { scrollItemIntoView(pathname) }, [pathname, serverKind, scrollItemIntoView])
  const updateNotice = useExtensionUpdateNotice(currentServer)

  return (
    <Sidebar
      aria-label="Application sidebar"
      className="md:sticky md:top-0 md:h-svh"
      // Any link closes the mobile sheet, including one to the current page.
      onClick={(event) => { if (isMobile && (event.target as Element).closest("a[href]")) setOpenMobile(false) }}
    >
      <Sidebar.Header className="gap-2.5 px-3.5">
        <Link to="/" className="flex min-w-0 items-center gap-2.5 rounded-lg text-kumo-strong no-underline focus-visible:ring-2 focus-visible:ring-kumo-brand focus-visible:outline-none">
          <img src="/mcpanel.svg" alt="" className="size-7 shrink-0" />
          <span className="truncate text-base font-semibold">MC Panel</span>
        </Link>
      </Sidebar.Header>
      <Sidebar.Content>
        <Sidebar.Group>
          <Sidebar.Menu><NavigationLink item={dashboardItem} href="/" /></Sidebar.Menu>
        </Sidebar.Group>
        <Sidebar.Group>
          <Sidebar.GroupLabel>Servers</Sidebar.GroupLabel>
          <Sidebar.Menu>
            {serversLoading ? <ServerRowsPlaceholder /> : servers.map((server) => <ServerLink key={server.id} server={server} selected={server.id === serverId} />)}
            <NavigationLink item={createItem} href={createItem.path} />
          </Sidebar.Menu>
        </Sidebar.Group>
        {serverId && (
          <Sidebar.Group>
            <Sidebar.GroupLabel>
              {currentServer?.name ?? (serversLoading ? <SkeletonLine className="my-[5px] h-2.5 w-24 rounded-full" /> : "Server")}
            </Sidebar.GroupLabel>
            <Sidebar.Menu>
              {serverNavigation(currentServer).map((item) => <NavigationLink key={item.path} item={item} href={`/servers/${serverId}${item.path}`} unread={updateNotice?.path === item.path ? updateNotice.label : undefined} />)}
            </Sidebar.Menu>
          </Sidebar.Group>
        )}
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
function ServerHeaderActions({ server: summary, compact }: { server: ServerSummaryDto; compact: boolean }) {
  // Overview and the header must observe the same state before releasing a pending action.
  const { data: server } = useQuery({
    queryKey: ["server", summary.id], queryFn: () => api.server(summary.id),
    initialData: summary, initialDataUpdatedAt: 0, refetchInterval: 3_000,
  })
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

function AppHeader({ currentServer, serverId }: { currentServer?: ServerSummaryDto; serverId?: string }) {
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
  const serverSection = serverId ? serverItems.find((item) => pathname === `/servers/${serverId}${item.path}`) : undefined
  const pageName = /^\/servers\/[^/]+\/creating\/[^/]+$/.test(pathname) ? "Creating server"
    : serverSection?.label
      ?? [dashboardItem, createItem, ...systemItems].find((item) => item.path === pathname)?.label
      ?? "MC Panel"
  const onOverview = Boolean(serverId && pathname === `/servers/${serverId}`)

  return (
    <header ref={headerRef} className="@container sticky top-0 z-10 shrink-0 border-b border-kumo-line bg-kumo-canvas/85 backdrop-blur-md">
      <div className={cn(contentFrame, "flex min-h-14 items-center gap-3", currentServer && !onOverview && "@max-3xl:grid @max-3xl:gap-y-1 @max-3xl:py-2", isMobile && "@max-3xl:grid-cols-[auto_minmax(0,1fr)]")}>
        {isMobile && <Button variant="ghost" shape="square" size="sm" className="-ml-1" icon={<MenuIcon size={20} />} aria-label="Open navigation" onClick={() => setOpenMobile(true)} />}
        <Breadcrumbs className="min-w-0 flex-1">
          {currentServer && pathname !== `/servers/${currentServer.id}` ? <>
            <Breadcrumbs.Link href={`/servers/${currentServer.id}`} icon={<ServerAvatar server={currentServer} className="size-4 rounded-[4px] ring-0" />}>
              <span className="max-w-28 truncate sm:max-w-48">{currentServer.name}</span>
            </Breadcrumbs.Link>
            <Breadcrumbs.Separator />
          </> : currentServer ? <>
            <Breadcrumbs.Link href="/">Dashboard</Breadcrumbs.Link>
            <Breadcrumbs.Separator />
          </> : null}
          <Breadcrumbs.Current icon={currentServer && onOverview ? <ServerAvatar server={currentServer} className="size-4 rounded-[4px] ring-0" /> : undefined}>
            {onOverview && currentServer ? currentServer.name : pageName}
          </Breadcrumbs.Current>
        </Breadcrumbs>
        {currentServer && !onOverview && <ServerHeaderActions server={currentServer} compact={isMobile} />}
      </div>
    </header>
  )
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
      <Sidebar.Provider defaultOpen={defaultOpen} collapsible="icon" onOpenChange={persistSidebar}>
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
          <AppHeader currentServer={currentServer} serverId={serverId} />
          <main ref={mainRef} id="main-content" tabIndex={-1} className="flex scroll-mt-[var(--panel-header-height)] min-w-0 flex-1 flex-col">
            <Suspense fallback={<PageFallback />}><Outlet key={serverId} /></Suspense>
          </main>
        </div>
      </Sidebar.Provider>
    </LinkProvider>
  )
}
