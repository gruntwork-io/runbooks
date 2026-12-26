import fs from "node:fs"
import path from "node:path"
import { setTimeout as after } from "node:timers/promises"
import type { SessionSummary, SessionView } from "@runbooks/core/protocol"
import type { Page } from "@playwright/test"
import { call } from "../bridge.ts"

const ANSWERS_WITHIN = 5_000

/** What the scripts wrote in the app's home as they ran. */
export const ranIn = (home: string): ReadonlyArray<string> => {
  const file = path.join(home, "ran.txt")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : []
}

let asked = 0

export async function ask<Value>(page: Page, tag: string, payload: unknown): Promise<Value> {
  const exit = (await Promise.race([
    call(page, `walk-${asked++}`, tag, payload),
    after(ANSWERS_WITHIN, { _tag: "NoAnswer" }, { ref: false }),
  ])) as { readonly _tag: string; readonly value: Value }
  if (exit._tag !== "Success") throw new Error(`The engine gave ${tag} ${exit._tag}.`)
  return exit.value
}

/** The session the window shows, as the engine has it. */
export async function sessionShown(page: Page): Promise<SessionView | undefined> {
  const open = await ask<ReadonlyArray<SessionSummary>>(page, "ListSessions", null)
  const shown = open.findLast(({ openedBy }) => openedBy === "person")
  return shown && ask<SessionView>(page, "GetSession", { session: shown.session })
}
