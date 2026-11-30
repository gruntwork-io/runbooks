/**
 * The window's keyboard shortcuts, as today's app has them
 * (web/src/lib/platform.ts): ⌘ on macOS, Ctrl elsewhere.
 */
import { useEffect } from "react"

/** Whether the window runs on macOS, where shortcuts use ⌘. */
const onMac = (): boolean => /Mac/i.test(globalThis.navigator.userAgent)

/** `key` with the platform's command key, as the platform shows it: "⌘K" on macOS, "Ctrl+K" elsewhere. */
export const shortcutOf = (key: string): string => (onMac() ? `⌘${key}` : `Ctrl+${key}`)

/** Whether `event` is `key` with ⌘ on macOS, or with Ctrl elsewhere, and no other modifier. */
function isShortcut(event: KeyboardEvent, key: string, mac: boolean): boolean {
  const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  return command && !event.altKey && !event.shiftKey && event.key.toLowerCase() === key
}

/**
 * Calls `run` on `key` with the platform's command key, wherever the focus
 * is in the window, while mounted, and keeps the key from the page.
 */
export function useShortcut(key: string, run: () => void): void {
  useEffect(() => {
    const mac = onMac()
    const lower = key.toLowerCase()
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isShortcut(event, lower, mac)) return
      event.preventDefault()
      run()
    }
    globalThis.window.addEventListener("keydown", onKeyDown)
    return () => globalThis.window.removeEventListener("keydown", onKeyDown)
  }, [key, run])
}
