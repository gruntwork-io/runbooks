import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { ElectronApplication, Page } from "@playwright/test"
import { call } from "../bridge.ts"
import { dialogShown } from "../fixtures.ts"
import type { ReloadLook } from "./reload.entry.ts"
import type { Reading } from "./walk.ts"

/** Runs in the page, so it names nothing outside itself. It looks once the page is at rest. */
async function seenOnPage() {
  const pane = document.querySelector(".app-main")
  const steps = () => [...document.querySelectorAll<HTMLElement>("section[data-class=task]")]
  const FRAME = "section.block-frame"
  const idOf = (step: Element) => step.id.replace("runbook-block-", "")
  const nameOf = (element: Element): string => {
    const step = element.closest(FRAME)
    if (element === step) return `step ${idOf(step)}`
    const labelled = element instanceof HTMLInputElement ? element.labels?.[0] : undefined
    const name =
      element.getAttribute("aria-label") ??
      ((labelled ?? element).textContent.trim() || "an empty place")
    return step === null ? name : `${name} in step ${idOf(step)}`
  }
  // Run loses the focus as its step is drawn running, and keeps it if the step ended before that.
  const focusOf = (focused: Element | null) =>
    focused === null ||
    focused === document.body ||
    (focused.textContent.trim() === "Run" &&
      focused.closest<HTMLElement>(FRAME)?.dataset["status"] === "Done")
      ? "nothing"
      : nameOf(focused)
  const place = () => {
    if (pane === null || pane.scrollTop === 0) return "the top"
    const bar = document.querySelector(".page-bar")?.getBoundingClientRect().bottom ?? 0
    const under = [...pane.querySelectorAll(`h2, ${FRAME}`)].findLast((each) => {
      const gap = Math.round(each.getBoundingClientRect().top - bar)
      return each.getClientRects().length > 0 && gap >= 0 && gap <= 16
    })
    if (under !== undefined) return nameOf(under)
    return pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1 ? "the end" : "between"
  }
  const read = () => ({
    at: pane?.scrollTop,
    seen: {
      drafts: [...document.querySelectorAll(".runbook-body p")].flatMap(
        (each) => /^The (\w+) draft\.$/u.exec(each.textContent)?.[1] ?? [],
      ),
      chapter: document.querySelector(".page-position")?.textContent ?? "none",
      place: place(),
      focus: focusOf(document.activeElement),
      notices: [...document.querySelectorAll("[data-notice]")].map(
        (each) =>
          `${each.getAttribute("aria-label")}: ${[...each.querySelectorAll("button")].map(nameOf).join(", ")}`,
      ),
      asksForTrust: document.querySelector('[aria-label="Trust this runbook"]') !== null,
      steps: steps().map((each) => `${idOf(each)}: ${each.dataset["status"]}`),
      scriptChange: [...document.querySelectorAll(".diff-hunk")].flatMap((each) =>
        each.textContent.split("\n").filter((line) => /^[-+]/u.test(line)),
      ),
      field: document.querySelector<HTMLInputElement>("#runbook-block-who input")?.value ?? "",
    },
  })
  let last = read()
  for (;;) {
    await new Promise(requestAnimationFrame)
    const now = read()
    if (JSON.stringify(now) === JSON.stringify(last)) return now.seen
    last = now
  }
}

const linesOf = (file: string) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : []

const draftsIn = (text: string) =>
  [...text.matchAll(/The (\w+) draft\./gu)].map(([, name = ""]) => name)

const dialogsOf = async (app: ElectronApplication) => {
  const shown = await dialogShown(app)
  return Array.isArray(shown) ? shown.length : 0
}

async function answered<Value>(page: Page, tag: string, payload?: unknown): Promise<Value> {
  const { value } = (await call(page, `walk-${tag}`, tag, payload)) as { readonly value: Value }
  return value
}

/** What the engine says of the session on the page. */
async function heldIn(page: Page) {
  const [open] = await answered<ReadonlyArray<{ readonly session: string }>>(page, "ListSessions")
  const session = { session: open?.session }
  return {
    session: await answered<{
      readonly trust: { readonly trusted: boolean; readonly hash: string }
      readonly blocks: ReadonlyArray<{
        readonly class: string
        readonly block: string
        readonly status?: { readonly _tag: string }
      }>
      readonly runbookOnDisk?: { readonly _tag: string }
    }>(page, "GetSession", session),
    document: await answered<{ readonly hash: string; readonly tree: unknown }>(
      page,
      "GetDocument",
      session,
    ),
  }
}

/**
 * How far the text moved since the last call, where the page is at the same heading, step or end as
 * then. At the top it moves with the notices in the page.
 */
function movedOnPage(place: string) {
  const pane = document.querySelector(".app-main")
  const bar = document.querySelector(".page-bar")?.getBoundingClientRect().bottom ?? 0
  const was: unknown = Reflect.get(globalThis, "walkSaw")
  const { at, line, top } = (was ?? {}) as { at?: string; line?: Element; top?: number }
  const now = [...(pane?.querySelectorAll(".runbook-page p") ?? [])].find(
    (each) => each.getClientRects().length > 0 && each.getBoundingClientRect().top >= bar,
  )
  Object.assign(globalThis, {
    walkSaw: now && { at: place, line: now, top: now.getBoundingClientRect().top },
  })
  if (line === undefined || top === undefined) return 0
  return place !== at || ["the top", "between"].includes(place)
    ? 0
    : line.getBoundingClientRect().top - top
}

export const reloadReading: Reading<ReloadLook> = {
  look: async ({ app, page, home, loads }) => ({
    ...(await page.evaluate(seenOnPage)),
    loads: String(loads()),
    ran: linesOf(path.join(home, "ran.txt")),
    dialogs: String(await dialogsOf(app)),
  }),
  rules: {
    text: async ({ page }, { drafts }) => {
      const { document } = await heldIn(page)
      const held = draftsIn(JSON.stringify(document.tree))
      return isDeepStrictEqual(held, drafts) ? undefined : `the engine holds ${held.join(", ")}`
    },
    notice: async ({ page, folder }, { drafts, notices }) => {
      const saved = draftsIn(fs.readFileSync(path.join(folder, "runbook.mdx"), "utf8"))
      const changed = !isDeepStrictEqual(saved, drafts)
      const { session } = await heldIn(page)
      const told = session.runbookOnDisk?._tag === "Changed"
      return changed === told && changed === notices.length > 0
        ? undefined
        : `on disk is ${saved.join(", ")}, and the engine says ${JSON.stringify(session.runbookOnDisk)}`
    },
    drawn: async ({ drawn }, { notices, asksForTrust }) => {
      const gone = (await drawn()).filter((name) =>
        name === "Trust this runbook"
          ? !asksForTrust
          : !notices.some((each) => each.startsWith(`${name}: `)),
      )
      return gone.length === 0 ? undefined : `drew ${gone.join(", ")}`
    },
    trust: async ({ page }, { asksForTrust }) => {
      const { session, document } = await heldIn(page)
      return session.trust.trusted === asksForTrust || session.trust.hash !== document.hash
        ? JSON.stringify(session.trust)
        : undefined
    },
    runs: async ({ page }, { steps }) => {
      const { session } = await heldIn(page)
      const held = session.blocks
        .filter((each) => each.class === "task")
        .map(({ block, status }) => `${block}: ${status?._tag}`)
      return isDeepStrictEqual(held, steps) ? undefined : held.join(", ")
    },
    still: async ({ page }, { place }) => {
      const moved = await page.evaluate(movedOnPage, place)
      return Math.abs(moved) <= 1 ? undefined : `moved ${moved} px`
    },
    box: async ({ page }) =>
      page.evaluate(() => {
        const box = document.querySelector('[data-notice="file"]')?.getBoundingClientRect()
        const pane = document.querySelector(".app-main")?.getBoundingClientRect()
        if (box === undefined || pane === undefined) return undefined
        const fits = box.top >= 0 && box.left >= 0 && box.right <= innerWidth
        return fits && box.bottom <= pane.top && box.height <= innerHeight / 3
          ? undefined
          : JSON.stringify(box)
      }),
  },
}
