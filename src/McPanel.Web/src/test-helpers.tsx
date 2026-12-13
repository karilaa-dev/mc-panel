import type { ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render } from "@testing-library/react"
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, type RouteObject } from "react-router-dom"
import { defaultGateClassicConfiguration, type CatalogDto, type GateStatusDto, type ServerSummaryDto } from "@/lib/contracts"

export function createTestQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

export function makeServer(overrides: Partial<ServerSummaryDto> = {}): ServerSummaryDto {
  return {
    id: "server-1",
    name: "Test server",
    kind: "Paper",
    version: "1.21.8",
    state: "Stopped",
    port: 25565,
    memoryMb: 2048,
    playerCount: 0,
    maxPlayers: 20,
    cpuPercent: 0,
    memoryUsedMb: 0,
    uptimeSeconds: 0,
    restartRequired: false,
    startOnBoot: false,
    ...overrides,
  }
}

export function makeCatalog(overrides: Partial<CatalogDto> = {}): CatalogDto {
  return {
    vanilla: ["1.21.8"],
    paper: ["1.21.8", "1.21.7"],
    fabric: ["1.21.8"],
    forge: ["1.21.8"],
    neoForge: ["1.21.8"],
    paperBuilds: {},
    fabricLoaders: [],
    fabricInstallers: [],
    forgeBuilds: {},
    neoForgeBuilds: {},
    fetchedAt: new Date().toISOString(),
    ...overrides,
  }
}

export function makeGateStatus(
  overrides: Omit<Partial<GateStatusDto>, "configuration"> & { configuration?: Partial<GateStatusDto["configuration"]> } = {},
): GateStatusDto {
  const { configuration, ...rest } = overrides
  return {
    serverId: "gate-1",
    installation: { installed: true, version: "0.71.1", latestVersion: "0.71.1", updateAvailable: false },
    runtime: { state: "Stopped", desiredRunning: false, activeConnections: 0, onlinePlayers: 0 },
    routes: [],
    warnings: [],
    ...rest,
    configuration: {
      mode: "Classic",
      defaultServerId: "server-1",
      backendServerIds: ["server-1"],
      externalBackends: [],
      classicForwardingMode: "Velocity",
      hasVelocitySecret: false,
      hasBungeeGuardSecret: false,
      revision: "revision-1",
      configurationDirty: false,
      listenerPort: 25565,
      startOnBoot: false,
      crashRecovery: true,
      classic: defaultGateClassicConfiguration,
      ...configuration,
    },
  }
}

export function renderWithQuery(ui: ReactElement, client = createTestQueryClient()) {
  return { ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>), client }
}

export function renderRoute(
  initialEntry: string,
  path: string,
  element: ReactElement,
  options?: { client?: QueryClient; extraRoutes?: Array<{ path: string; element: ReactElement }> },
) {
  const client = options?.client ?? createTestQueryClient()
  const view = render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <QueryClientProvider client={client}>
        <Routes>
          <Route path={path} element={element} />
          {options?.extraRoutes?.map((route) => <Route key={route.path} path={route.path} element={route.element} />)}
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  )
  return { ...view, client }
}

export function renderDataRoute(initialEntry: string, routes: RouteObject[], client = createTestQueryClient()) {
  const router = createMemoryRouter(routes, { initialEntries: [initialEntry] })
  return { ...render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>), client, router }
}
