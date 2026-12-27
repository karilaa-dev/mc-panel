import { lazy, Suspense, useEffect, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { createBrowserRouter, RouterProvider, Route, Routes } from "react-router-dom"
import { Button, Loader, Toasty, TooltipProvider } from "@cloudflare/kumo"
import { WifiOffIcon } from "@/components/icons"
import { UnavailableRoute } from "@/components/route-content"
import { AppShell } from "@/components/app-shell"
import { EmptyState } from "@/components/feedback"
import { errorMessage } from "@/lib/errors"
import { api } from "@/lib/api"
import { clearPendingRequests } from "@/lib/pending-requests"
import type { AuthStatusDto } from "@/lib/contracts"
import { toastManager } from "@/lib/toast"

const AuthScreen = lazy(() => import("@/components/auth-screen").then((module) => ({ default: module.AuthScreen })))

const pageModules = {
  activity: () => import("@/pages/activity-page"),
  dashboard: () => import("@/pages/dashboard-page"),
  createServer: () => import("@/pages/create-server-page"),
  overview: () => import("@/pages/overview-page"),
  serverSettings: () => import("@/pages/server-settings-pages"),
  mods: () => import("@/pages/mods-page"),
  console: () => import("@/pages/console-page"),
  files: () => import("@/pages/files-page"),
  players: () => import("@/pages/players-page"),
  backups: () => import("@/pages/backups-page"),
  management: () => import("@/pages/management-pages"),
  gateProxy: () => import("@/pages/gate-proxy-page"),
  gateBackends: () => import("@/pages/gate-backends-page"),
  velocityBackends: () => import("@/pages/velocity-backends-page"),
}

const ActivityPage = lazy(() => pageModules.activity().then((module) => ({ default: module.ActivityPage })))
const DashboardPage = lazy(() => pageModules.dashboard().then((module) => ({ default: module.DashboardPage })))
const CreateServerPage = lazy(() => pageModules.createServer().then((module) => ({ default: module.CreateServerPage })))
const ServerCreationPage = lazy(() =>
  pageModules.createServer().then((module) => ({ default: module.ServerCreationPage }))
)
const ServerOverviewPage = lazy(() => pageModules.overview().then((module) => ({ default: module.ServerOverviewPage })))
const ServerPropertiesPage = lazy(() =>
  pageModules.serverSettings().then((module) => ({ default: module.ServerPropertiesPage }))
)
const ServerIconPage = lazy(() => pageModules.serverSettings().then((module) => ({ default: module.ServerIconPage })))
const RuntimeSettingsPage = lazy(() =>
  pageModules.serverSettings().then((module) => ({ default: module.RuntimeSettingsPage }))
)
const ModsPage = lazy(() => pageModules.mods().then((module) => ({ default: module.ModsPage })))
const PluginsPage = lazy(() => pageModules.mods().then((module) => ({ default: module.PluginsPage })))
const ConsolePage = lazy(() => pageModules.console().then((module) => ({ default: module.ConsolePage })))
const FilesPage = lazy(() => pageModules.files().then((module) => ({ default: module.FilesPage })))
const PlayersPage = lazy(() => pageModules.players().then((module) => ({ default: module.PlayersPage })))
const BackupsPage = lazy(() => pageModules.backups().then((module) => ({ default: module.BackupsPage })))
const SchedulesPage = lazy(() => pageModules.management().then((module) => ({ default: module.SchedulesPage })))
const JavaPage = lazy(() => pageModules.management().then((module) => ({ default: module.JavaPage })))
const PanelSettingsPage = lazy(() => pageModules.management().then((module) => ({ default: module.PanelSettingsPage })))
const GateProxyPage = lazy(() => pageModules.gateProxy().then((module) => ({ default: module.GateProxyPage })))
const GateBackendsPage = lazy(() => pageModules.gateBackends().then((module) => ({ default: module.GateBackendsPage })))
const VelocityBackendsPage = lazy(() => pageModules.velocityBackends().then((module) => ({ default: module.VelocityBackendsPage })))

function LoadingScreen() {
  return (
    <main className="delayed-appear flex min-h-svh flex-col items-center justify-center gap-4 p-6">
      <img src="/mcpanel.svg" alt="" className="size-12" />
      <Loader size="sm" className="text-kumo-subtle" aria-label="Loading MC Panel" />
    </main>
  )
}

function UnavailableScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      <EmptyState
        className="max-w-lg"
        icon={<WifiOffIcon />}
        title="Panel unavailable"
        description={message}
        action={<Button variant="primary" onClick={onRetry}>Try again</Button>}
      />
    </main>
  )
}

function sessionScreen(loading: boolean, status?: AuthStatusDto) {
  if (loading) return { phase: "loading" } as const
  if (!status) return { phase: "unavailable" } as const
  if (status.authenticated) return { phase: "authenticated" } as const
  return { phase: status.setupRequired ? "setup" : "login", status } as const
}

function AppRoutes() {
  const queryClient = useQueryClient()
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    const onExpiry = () => {
      clearPendingRequests()
      const previous = queryClient.getQueryData<AuthStatusDto>(["auth-status"])
      if (!previous?.authenticated) return
      if (previous.admin?.username)
        window.dispatchEvent(new CustomEvent("mcpanel-preserve-form", { detail: previous.admin.username }))
      setExpired(true)
      queryClient.setQueryData(["auth-status"], { authenticated: false, setupRequired: false })
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== "auth-status" })
      queryClient.getMutationCache().clear()
    }
    window.addEventListener("mcpanel-session-expired", onExpiry)
    return () => window.removeEventListener("mcpanel-session-expired", onExpiry)
  }, [queryClient])
  const auth = useQuery({
    queryKey: ["auth-status"],
    queryFn: async ({ signal }) => {
      // Start the requested route chunk during authentication, without requesting private data.
      if (window.location.pathname === "/" && !queryClient.getQueryData(["auth-status"])) {
        const connection = (navigator as Navigator & {connection?: {saveData?:boolean; effectiveType?:string}}).connection
        if (!connection?.saveData && !connection?.effectiveType?.includes("2g")) void pageModules.dashboard().catch(() => {})
      }
      const status = await api.authStatus({ signal })
      if (!status.authenticated) window.dispatchEvent(new Event("mcpanel-session-expired"))
      return status
    },
    retry: false,
    staleTime: 30_000,
    refetchInterval: 30_000,
  })
  const session = sessionScreen(auth.isLoading, auth.data)

  if (session.phase === "loading") return <LoadingScreen />
  // A failed background refresh keeps the app on screen; only a failed first load blocks it.
  if (session.phase === "unavailable")
    return (
      <UnavailableScreen
        message={errorMessage(auth.error, "Could not reach MC Panel.")}
        onRetry={() => void auth.refetch()}
      />
    )
  if (session.phase === "setup" || session.phase === "login")
    return (
      <AuthScreen
        status={session.status}
        expired={expired}
        onSignedIn={async () => {
          const result = await auth.refetch()
          if (!result.data?.authenticated || result.error)
            throw new Error("Sign-in could not be verified. Check your connection and try again.")
          setExpired(false)
        }}
      />
    )

  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<DashboardPage />} />
        <Route path="activity" element={<ActivityPage />} />
        <Route path="create" element={<CreateServerPage />} />
        <Route path="servers/:serverId/creating/:jobId" element={<ServerCreationPage />} />
        <Route path="servers/:serverId" element={<ServerOverviewPage />} />
        <Route path="servers/:serverId/console" element={<ConsolePage />} />
        <Route path="servers/:serverId/backends" element={<GateBackendsPage />} />
        <Route path="servers/:serverId/gate" element={<GateProxyPage />} />
        <Route path="servers/:serverId/velocity" element={<VelocityBackendsPage />} />
        <Route path="servers/:serverId/properties" element={<ServerPropertiesPage />} />
        <Route path="servers/:serverId/icon" element={<ServerIconPage />} />
        <Route path="servers/:serverId/runtime" element={<RuntimeSettingsPage />} />
        <Route path="servers/:serverId/mods" element={<ModsPage />} />
        <Route path="servers/:serverId/plugins" element={<PluginsPage />} />
        <Route path="servers/:serverId/files" element={<FilesPage />} />
        <Route path="servers/:serverId/players" element={<PlayersPage />} />
        <Route path="servers/:serverId/backups" element={<BackupsPage />} />
        <Route path="servers/:serverId/schedules" element={<SchedulesPage />} />
        <Route path="java" element={<JavaPage />} />
        <Route path="panel-settings" element={<PanelSettingsPage />} />
        <Route path="*" element={<UnavailableRoute />} />
      </Route>
    </Routes>
  )
}

const router = createBrowserRouter([{ path: "*", element: <AppRoutes /> }])

export function App() {
  return (
    <Toasty toastManager={toastManager}>
      <TooltipProvider>
        <Suspense fallback={<LoadingScreen />}>
          <RouterProvider router={router} />
        </Suspense>
      </TooltipProvider>
    </Toasty>
  )
}

export default App
