// Follow the API’s host-only port default and treat loopback aliases like Velocity.LocalPort.
export function hostname(input: string) {
  const value = input.trim().toLowerCase()
  if (!value || /[\s/?#@\\%]/u.test(value) || value.endsWith(".")) return
  try {
    const withBrackets = value.includes(":") && !value.startsWith("[") ? `[${value}]` : value
    if (withBrackets.startsWith("[") && !withBrackets.endsWith("]")) return
    const host = new URL(`http://${withBrackets}/`).hostname
    if (host.startsWith("[")) return host
    if (
      host.length <= 253 &&
      host.split(".").every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label))
    )
      return host
  } catch {
    return
  }
}

export function destination(input: string, { requirePort = false, allowZero = false } = {}) {
  const value = input.trim()
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(value)
  if (!match && requirePort) return
  const host = hostname(match?.[1] ?? value)
  const port = match ? Number(match[2]) : 25565
  if (!host || !Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) return
  const local =
    host === "localhost" || host === "[::1]" || (host.startsWith("127.") && /^127\.\d+\.\d+\.\d+$/.test(host))
  return { host, port, local, key: `${local ? "localhost" : host}:${port}` }
}

export function duplicates(values: Array<string | undefined>) {
  const seen = new Set<string>()
  const repeated = new Set<string>()
  for (const value of values)
    if (value) {
      if (seen.has(value)) repeated.add(value)
      seen.add(value)
    }
  return repeated
}

export type RouteRule = { hostname: string; servers: string[] }
export function matchingRoute(sample: string, rules: RouteRule[], fallback: string[]) {
  const host = hostname(sample)
  const explicit = host ? rules.filter((rule) => hostname(rule.hostname) === host) : []
  return {
    valid: !!host,
    ambiguous: explicit.length > 1,
    exact: explicit.length === 1,
    targets: explicit[0]?.servers ?? fallback,
  }
}

export function afterRemoval(order: string[], id: string, replacement?: string) {
  const remaining = order.filter((target) => target !== id)
  return replacement && order[0] === id
    ? [replacement, ...remaining.filter((target) => target !== replacement)]
    : remaining
}
