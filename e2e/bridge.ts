import fs from "node:fs"
import type { Page, TestInfo } from "@playwright/test"

export const BRIDGE = "engine"

export interface Bridge {
  readonly send: (message: string) => void
  readonly onMessage: (listener: (message: string) => void) => () => void
}

export const request = (id: string, tag: string, payload: unknown = null) => ({
  _tag: "Request",
  id,
  tag,
  payload,
  headers: [],
})

export function call(
  page: Page,
  id: string,
  tag: string,
  payload: unknown = null,
): Promise<unknown> {
  return page.evaluate(
    ({ name, sent }) =>
      new Promise((resolve) => {
        const bridge = Reflect.get(window, name) as Bridge
        const stop = bridge.onMessage((text) => {
          const message = JSON.parse(text)
          if (message._tag !== "Exit" || message.requestId !== sent.id) return
          stop()
          resolve(message.exit)
        })
        bridge.send(JSON.stringify(sent))
      }),
    { name: BRIDGE, sent: request(id, tag, payload) },
  )
}

export async function saveSessions(page: Page, testInfo: TestInfo, count: number): Promise<void> {
  for (let n = 0; n < count; n++) {
    const folder = testInfo.outputPath(`saved-${n}`)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(`${folder}/runbook.mdx`, `# Saved ${n}\n`)
    const opened = (await call(page, `open-${n}`, "OpenSession", {
      path: `${folder}/runbook.mdx`,
    })) as { readonly value: { readonly session: { readonly session: string } } }
    await call(page, `close-${n}`, "CloseSession", { session: opened.value.session.session })
  }
}
