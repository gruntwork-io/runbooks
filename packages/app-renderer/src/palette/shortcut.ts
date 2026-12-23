import { useEffect } from "react"
import { latinLetter } from "../latinLetter.ts"

export const onMac = (): boolean => /Mac/i.test(globalThis.navigator.userAgent)

export const shortcutOf = (key: string, { shift = false }: { readonly shift?: boolean } = {}) =>
  onMac() ? `${shift ? "⇧" : ""}⌘${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`

function isShortcut(event: KeyboardEvent, key: string, mac: boolean): boolean {
  const command = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  return command && !event.altKey && !event.shiftKey && latinLetter(event) === key
}

export function useShortcut(key: string, run: () => void): void {
  useEffect(() => {
    const mac = onMac()
    const lower = key.toLowerCase()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || !isShortcut(event, lower, mac)) return
      event.preventDefault()
      if (!event.repeat) run()
    }
    globalThis.window.addEventListener("keydown", onKeyDown)
    return () => globalThis.window.removeEventListener("keydown", onKeyDown)
  }, [key, run])
}
