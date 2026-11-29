import type { ServerKind } from "@/lib/contracts"

export const serverKindLabel = (kind: ServerKind) => kind === "CustomJar" ? "Custom JAR" : kind === "Gate" ? "Gate Proxy" : kind === "Velocity" ? "Velocity Proxy" : kind

/** Proxies route players to other servers instead of running a world. */
export const isProxyKind = (kind: ServerKind) => kind === "Gate" || kind === "Velocity"
