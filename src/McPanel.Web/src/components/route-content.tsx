import { Component, useLayoutEffect, useRef, type ReactNode } from "react"
import { Link, useLocation, useNavigate, useNavigationType } from "react-router-dom"
import { Button } from "@cloudflare/kumo"
import { Page } from "@/components/page"

export function UnavailableRoute({ reason, serverId }: { reason?: string; serverId?: string }) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  return (
    <Page
      title={reason ? "Page unavailable" : "Page not found"}
      description={reason ?? "This link doesn’t match a page in MC Panel."}
    >
      <code className="text-sm wrap-anywhere">{pathname}</code>
      <div className="flex flex-wrap items-center gap-4">
        {window.history.state?.idx > 0 && <Button onClick={() => void navigate(-1)}>Go back</Button>}
        {serverId && (
          <Link className="text-kumo-link hover:underline" to={`/servers/${serverId}`}>
            Server overview
          </Link>
        )}
        <Link className="text-kumo-link hover:underline" to="/">
          Open dashboard
        </Link>
      </div>
    </Page>
  )
}

export class RouteBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <Page
        title="This page couldn’t open"
        description="Check your connection or reload to get the latest panel version."
      >
        <div className="flex items-center gap-4">
          <Button variant="primary" onClick={() => window.location.reload()}>
            Reload page
          </Button>
          <Link to="/" className="text-kumo-link hover:underline">
            Dashboard
          </Link>
        </div>
      </Page>
    )
  }
}

const positions = new Map<string, { y: number; href?: string }>()

/** Mount inside Suspense so navigation waits for the destination, including a lazy route. */
export function RouteFocus() {
  const { key, pathname, hash } = useLocation()
  const action = useNavigationType()
  const currentEntry = useRef(key)
  // Search filters may replace an entry without mounting a different tool.
  useLayoutEffect(() => {
    currentEntry.current = key
  }, [key])

  useLayoutEffect(() => {
    const main = document.getElementById("main-content")
    if (!main) return
    const previous = action === "POP" ? positions.get(key) : undefined
    const scroller = getComputedStyle(main).overflowY === "auto" ? main : document.scrollingElement
    const shouldFocus = key !== "default" || Boolean(previous || hash)
    let target: HTMLElement | undefined
    let restored = false
    let href: string | undefined
    let y = scroller?.scrollTop ?? 0

    function place() {
      if (!main) return
      const anchor = hash ? document.getElementById(hash.slice(1)) : null
      const saved =
        previous?.href &&
        [...main.querySelectorAll<HTMLAnchorElement>("a[href]"), ...document.links].find(
          (link) => link.href === previous.href && link.getClientRects().length
        )
      const next = saved || anchor || main.querySelector("h1") || main
      if (anchor && target !== anchor) anchor.scrollIntoView({ block: "start" })
      else if (!anchor && !restored && scroller) {
        scroller.scrollTop = previous?.y ?? 0
        restored = Math.abs(scroller.scrollTop - (previous?.y ?? 0)) < 2
      }
      if (shouldFocus && next !== target) {
        // A placeholder heading can be replaced by the loaded server name.
        // Follow that replacement only until the user interacts with the new page.
        if (!next.hasAttribute("tabindex") && !saved) next.setAttribute("tabindex", "-1")
        next.focus({ preventScroll: true })
      }
      target = next
      y = scroller?.scrollTop ?? 0
    }
    const observer = new MutationObserver(place)
    const stop = () => observer.disconnect()
    place()
    if (shouldFocus) observer.observe(main, { childList: true, subtree: true })
    const deadline = window.setTimeout(stop, 15_000)
    const capture = (event: MouseEvent) => {
      href = (event.target as Element).closest?.("a")?.href
    }
    const record = () => {
      y = scroller?.scrollTop ?? 0
    }
    const scrollTarget = scroller === main ? main : document
    scrollTarget.addEventListener("scroll", record)
    document.addEventListener("click", capture, true)
    document.addEventListener("keydown", stop, true)
    document.addEventListener("pointerdown", stop, true)
    document.addEventListener("wheel", stop, true)
    return () => {
      stop()
      window.clearTimeout(deadline)
      scrollTarget.removeEventListener("scroll", record)
      document.removeEventListener("click", capture, true)
      document.removeEventListener("keydown", stop, true)
      document.removeEventListener("pointerdown", stop, true)
      document.removeEventListener("wheel", stop, true)
      positions.set(currentEntry.current, { y, href })
      if (positions.size > 50) positions.delete(positions.keys().next().value!)
    }
    // Search params are local controls. Changing them must keep input focus and scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname])
  return null
}
