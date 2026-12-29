import { afterAll, expect, it, mock } from "bun:test"
import { BRIDGE, FROM_PAGE } from "./bridge.ts"

const sent: Array<readonly [channel: string, message: unknown]> = []
const exposed = new Map<string, Readonly<Record<string, unknown>>>()
void mock.module("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, given: Readonly<Record<string, unknown>>) =>
      void exposed.set(name, given),
  },
  ipcRenderer: {
    send: (channel: string, message: unknown) => void sent.push([channel, message]),
    on: () => {},
    removeListener: () => {},
    invoke: () => {},
  },
  webFrame: { getZoomLevel: () => 1.5 },
  webUtils: { getPathForFile: () => "" },
}))
Reflect.set(globalThis, "window", { addEventListener: () => {} })
Reflect.set(process, "contextIsolated", true)
afterAll(() => void Reflect.deleteProperty(process, "contextIsolated"))
await import("./preload.ts")

it("gives the page the engine's send and listener and the zoom's level, and nothing else of Electron's", () => {
  const held = Object.fromEntries(
    [...exposed].map(([name, given]) => [
      name,
      Object.entries(given).map(([member, value]) => `${member}: ${typeof value}`),
    ]),
  )
  expect(held).toEqual({
    engine: ["send: function", "onMessage: function"],
    pageZoom: ["level: function"],
  })
  const { send } = exposed.get(BRIDGE) as { readonly send: (...given: string[]) => void }
  send("engine:other", "more")
  expect(sent).toEqual([[FROM_PAGE, "engine:other"]])
  const { level } = exposed.get("pageZoom") as { readonly level: () => unknown }
  expect(level()).toBe(1.5)
})
