/* eslint-disable react-refresh/only-export-components */
import { readPreference, writePreference } from "@/lib/preferences"
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react"

export type Theme = "dark" | "light" | "system"
type ResolvedTheme = "dark" | "light"

interface ThemeProviderProps {
  children: ReactNode
  defaultTheme?: Theme
  storageKey?: string
  disableTransitionOnChange?: boolean
}

interface ThemeProviderState {
  theme: Theme
  resolvedTheme: ResolvedTheme
  setTheme: (theme: Theme) => void
  shortcut: boolean
  setShortcut: (enabled: boolean) => void
}

const COLOR_SCHEME_QUERY = "(prefers-color-scheme: dark)"
const isTheme = (value: string | null): value is Theme => value === "dark" || value === "light" || value === "system"
const getSystemTheme = (): ResolvedTheme => (window.matchMedia(COLOR_SCHEME_QUERY).matches ? "dark" : "light")
const isEditableTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || Boolean(target.closest("input, textarea, select, [contenteditable='true']")))

function suppressTransitions() {
  const style = document.createElement("style")
  style.textContent = "*,*::before,*::after{-webkit-transition:none!important;transition:none!important}"
  document.head.appendChild(style)
  return () => {
    window.getComputedStyle(document.body)
    requestAnimationFrame(() => requestAnimationFrame(() => style.remove()))
  }
}

const ThemeProviderContext = createContext<ThemeProviderState | undefined>(undefined)

export function ThemeProvider({
  children,
  defaultTheme = "system",
  storageKey = "theme",
  disableTransitionOnChange = true,
}: ThemeProviderProps) {
  const [theme, setThemeState] = useState<Theme>(() => {
    const stored = readPreference(storageKey)
    return isTheme(stored) ? stored : defaultTheme
  })
  const [shortcut, updateShortcut] = useState(() => readPreference("theme-shortcut") === "true")
  const setShortcut = useCallback((enabled: boolean) => {
    writePreference("theme-shortcut", String(enabled))
    updateShortcut(enabled)
  }, [])
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemTheme)
  const resolvedTheme: ResolvedTheme = theme === "system" ? systemTheme : theme

  const setTheme = useCallback((next: Theme) => {
    writePreference(storageKey, next)
    setThemeState(next)
  }, [storageKey])

  useEffect(() => {
    const restore = disableTransitionOnChange ? suppressTransitions() : undefined
    document.documentElement.dataset.mode = resolvedTheme
    document.documentElement.style.colorScheme = resolvedTheme
    restore?.()
  }, [resolvedTheme, disableTransitionOnChange])

  useEffect(() => {
    const media = window.matchMedia(COLOR_SCHEME_QUERY)
    const onChange = () => setSystemTheme(media.matches ? "dark" : "light")
    media.addEventListener("change", onChange)
    return () => media.removeEventListener("change", onChange)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shortcut || event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || isEditableTarget(event.target) || event.key.toLowerCase() !== "d") return
      setTheme(resolvedTheme === "dark" ? "light" : "dark")
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [resolvedTheme, setTheme, shortcut])

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === "theme-shortcut") updateShortcut(event.newValue === "true")
      if (event.key !== storageKey) return
      setThemeState(isTheme(event.newValue) ? event.newValue : defaultTheme)
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [defaultTheme, storageKey])

  const value = useMemo(() => ({ theme, resolvedTheme, setTheme, shortcut, setShortcut }), [theme, resolvedTheme, setTheme, shortcut, setShortcut])
  return <ThemeProviderContext.Provider value={value}>{children}</ThemeProviderContext.Provider>
}

export function useTheme() {
  const context = useContext(ThemeProviderContext)
  if (!context) throw new Error("useTheme must be used within a ThemeProvider")
  return context
}
