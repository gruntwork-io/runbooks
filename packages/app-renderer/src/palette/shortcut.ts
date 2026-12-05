/**
 * The window's keyboard shortcuts, as today's app has them
 * (web/src/lib/platform.ts): ⌘ on macOS, Ctrl elsewhere.
 */
import { useEffect } from "react"
import { latinLetter } from "../latinLetter.ts"

/** Whether the window runs on macOS, where shortcuts use ⌘ and the window controls sit at the left. */
export const onMac = (): boolean => /Mac/i.test(globalThis.navigator.userAgent)

/**
 * `key` with the platform's command key, and Shift when `shift`, as the
 * platform shows it: "⌘K" or "⇧⌘W" on macOS, "Ctrl+K" or "Ctrl+Shift+W"
 * elsewhere.
 */
export const shortcutOf = (key: string, { shift = false }: { readonly shift?: boolean } = {}) =>
  onMac() ? `${shift ? "⇧" : ""}⌘${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`

/**
 * Whether `event` is `key` with ⌘ on macOS, or with Ctrl elsewhere, and no
 * other modifier: the key's letter, or its place on a layout whose letters
 * aren't Latin (`latinLetter`).
 */
function isShortcut(event: KeyboardEvent, key: string, mac: boolean): boolean {
  const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  return command && !event.altKey && !event.shiftKey && latinLetter(event) === key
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
