import { useEffect, useState } from "react"

export function uploadExpired(expiresAt: string, now = Date.now()) {
  return !(Date.parse(expiresAt) > now)
}

export function useExpiry(expiresAt?: string) {
  const [now, setNow] = useState(Date.now)
  const expires = expiresAt ? Date.parse(expiresAt) : 0
  useEffect(() => {
    if (!expires) return
    const tick = () => setNow(Date.now())
    const timer = setInterval(tick, 10_000)
    const deadline = setTimeout(tick, Math.max(0, expires - Date.now()))
    document.addEventListener("visibilitychange", tick)
    return () => {
      clearInterval(timer)
      clearTimeout(deadline)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [expires])
  return {
    expired: Boolean(expiresAt && uploadExpired(expiresAt, now)),
    remaining: Math.ceil((expires - now) / 60_000),
  }
}
