import { toast } from "@/lib/toast"

/** On LAN HTTP, hand the exact value back to the user for a native copy. */
export async function copyText(text: string, success: string, manual: HTMLElement | (() => void)) {
  if (!text) {
    toast.message("There is no text to copy.")
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    toast.success(success)
    return true
  } catch {
    if (typeof manual === "function") {
      manual()
      return
    }
    if (
      !manual.isConnected ||
      (manual.textContent !== text && (!(manual instanceof HTMLInputElement) || manual.value !== text))
    )
      return
    if (manual instanceof HTMLInputElement) {
      manual.focus()
      manual.select()
    } else window.getSelection()?.selectAllChildren(manual)
    toast.message("Text selected. Use your device’s copy command.")
  }
}
