import fs from "node:fs"
import path from "node:path"
import { setTimeout as after } from "node:timers/promises"
import type { RunResult, SessionSummary, SessionView } from "@runbooks/core/protocol"
import type { Page } from "@playwright/test"
import { call } from "../bridge.ts"
import { filesNamed } from "../fixtures.ts"
import { readFromMain } from "../main-process.ts"
import type { TrustLook } from "./trust.entry.ts"
import type { Reading, World } from "./walk.ts"

const TRUST_NOTICE = "Trust this runbook"
const WAITS = "waits for trust"
const ANSWERS_WITHIN = 5_000
const CHANGE = / (?:added|changed|removed)$| more files?$/u

const ranIn = (home: string): ReadonlyArray<string> => {
  const file = path.join(home, "ran.txt")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trimEnd().split("\n") : []
}

/** A look holds no path: a clone's file is told by the last two names of it. */
const withoutPaths = (line: string, folder: string): string => {
  const [what = "", file = ""] = line.split(/ (?=\/)/u)
  const told = line.replaceAll(folder, "its folder")
  if (told !== line || file === "" || !fs.statSync(file, { throwIfNoEntry: false })?.isFile())
    return told
  return `${what} ${path.join(path.basename(path.dirname(file)), path.basename(file))} of a copy`
}

let asked = 0

async function ask<Value>(page: Page, tag: string, payload: unknown): Promise<Value> {
  const exit = (await Promise.race([
    call(page, `walk-${asked++}`, tag, payload),
    after(ANSWERS_WITHIN, { _tag: "NoAnswer" }, { ref: false }),
  ])) as { readonly _tag: string; readonly value: Value }
  if (exit._tag !== "Success") throw new Error(`The engine gave ${tag} ${exit._tag}.`)
  return exit.value
}

/** The session the window shows, as the engine has it. */
async function engineSession(page: Page): Promise<SessionView> {
  const open = await ask<ReadonlyArray<SessionSummary>>(page, "ListSessions", null)
  const shown = open.findLast(({ openedBy }) => openedBy === "person")
  if (shown === undefined) throw new Error("No session is open.")
  return ask<SessionView>(page, "GetSession", { session: shown.session })
}

const isUntrusted = (reasons: ReadonlyArray<{ readonly _tag: string }>) =>
  reasons.some(({ _tag }) => _tag === "Untrusted")

const waitingIn = ({ blocks }: SessionView): ReadonlyArray<string> =>
  blocks.flatMap((block) =>
    "status" in block && block.status._tag === "Blocked" && isUntrusted(block.status.by)
      ? [String(block.block)]
      : [],
  )

const tasksIn = ({ blocks }: SessionView): ReadonlyArray<string> =>
  blocks.filter((block) => block.class === "task").map(({ block }) => String(block))

const changesIn = ({ trust }: SessionView): ReadonlyArray<string> =>
  trust.trusted || trust.changed?._tag !== "Named"
    ? []
    : [
        ...trust.changed.files.map((file) => `${file.path} ${file.change}`),
        ...(trust.changed.more === 0 ? [] : [`and ${trust.changed.more} more files`]),
      ]

const trustedIn = ({ trust }: SessionView): string => {
  if (!trust.trusted) return "no"
  return trust.remembered === true ? "until it changes" : "this session"
}

/** Runs in the page, so it names nothing outside itself. */
async function drawnPage() {
  const shown = (element: Element | null | undefined) => element?.checkVisibility() === true
  const all = (selector: string, within: ParentNode = document) =>
    [...within.querySelectorAll<HTMLElement>(selector)].filter(shown)
  const one = (selector: string, within: ParentNode = document) => all(selector, within)[0]
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, " ").trim()
  const stepOf = (element: Element) =>
    element.closest("section[id]")?.id.replace("runbook-block-", "") ?? ""

  const scroller = one("main.app-main")
  const notice = one(".runbook > .trust")
  const bar = one(".page-bar")
  if (scroller === undefined || one(".runbook-body") === undefined)
    throw new Error("No runbook is drawn yet.")

  const lands = [
    ...(notice === undefined ? [] : [{ name: "the trust notice", element: notice }]),
    ...all(".runbook-page").map((element) => ({ name: "the chapter's start", element })),
    ...all(".runbook-body h1, .runbook-body h2").map((element) => ({
      name: text(element),
      element,
    })),
    ...all(".runbook-body section[id]").map((element) => ({
      name: `step ${stepOf(element)}`,
      element,
    })),
  ]
  const measured = () => {
    const view = scroller.getBoundingClientRect()
    const line = bar?.getBoundingClientRect().bottom ?? view.top
    return {
      scrolled: scroller.scrollTop,
      bottom: view.bottom,
      lands: lands.map(({ name, element }) => {
        const { top, bottom } = element.getBoundingClientRect()
        return { name, element, top: top - line, bottom }
      }),
    }
  }
  // A smooth scroll that the app cuts off by moving the page goes on two frames later.
  const watched = window as { walkScroll?: { moving: boolean; frames: number } }
  const scroll = watched.walkScroll ?? { moving: false, frames: 0 }
  if (watched.walkScroll === undefined) {
    watched.walkScroll = scroll
    document.addEventListener("scroll", () => (scroll.moving = true), true)
    document.addEventListener(
      "scrollend",
      () => Object.assign(scroll, { moving: false, frames: 4 }),
      true,
    )
  }
  let now = measured()
  const rests = async () => {
    const before = now
    await new Promise(requestAnimationFrame)
    now = measured()
    return (
      !scroll.moving &&
      scroll.frames-- <= 0 &&
      now.scrolled === before.scrolled &&
      now.lands.every(({ top }, at) => top === before.lands[at]?.top)
    )
  }
  for (let frames = 0; !(await rests()); frames++)
    if (frames === 120) throw new Error("The page still moves.")

  const active = document.activeElement
  const under = now.lands.find(({ top }) => top >= -1 && top <= 24)
  const held = now.lands.find(
    ({ element, top, bottom }) => element === active && top >= 0 && bottom <= now.bottom,
  )
  const passed = now.lands.filter(({ top }) => top < 0).at(-1)
  const placeOf = () => {
    if (now.scrolled === 0) return { place: "the top", at: 0 }
    if (under !== undefined) return { place: `${under.name}, under the bar`, at: under.top }
    if (held !== undefined) return { place: `${held.name}, in view`, at: held.top }
    return { place: `past ${passed?.name ?? "the top"}`, at: passed?.top ?? 0 }
  }

  const focusOf = () => {
    if (!(active instanceof HTMLElement) || active === document.body) return "nothing"
    if (active === notice) return "the trust notice"
    if (active.classList.contains("trust-after")) return "where the notice was"
    const step = stepOf(active)
    if (active.matches("section[id]")) return `step ${step}`
    // Run loses the focus as its step is drawn running, and keeps it if the step ended before that.
    const own = active.closest<HTMLElement>("section[id]")?.dataset["status"]
    if (text(active) === "Run" && own === "Done") return "nothing"
    const name =
      active.getAttribute("aria-label") ??
      (active instanceof HTMLInputElement
        ? text(active.labels?.[0]) || active.placeholder
        : text(active))
    return step === "" ? name : `step ${step}: ${name}`
  }

  const paletteOf = () => {
    const palette = one('[role=dialog][aria-label="Command Palette"], [role=dialog]')
    if (palette === undefined) return "closed"
    const offered = all("[role=option]", palette).map(text)
    return offered.find((each) => each.startsWith("Stop Trusting")) ?? "open"
  }

  const noticed = () => {
    if (notice === undefined) return []
    const button = one(".trust-yes", notice)?.getBoundingClientRect()
    const box = notice.querySelector<HTMLInputElement>("input[type=checkbox]")
    const boxTop = box?.getBoundingClientRect().top ?? 0
    const beside = button !== undefined && boxTop < button.bottom ? "beside" : "under"
    const deletedOnQuit = "This is a downloaded copy. Runbooks deletes it when it quits."
    return [
      ...all(".trust-since > p, .trust-since li", notice).map(text),
      ...all("p", notice)
        .map(text)
        .filter((line) => line.startsWith("None of its steps")),
      ...all(".trust-can li", notice).map((each) => `can ${text(each)}`),
      ...(text(notice).includes(deletedOnQuit) ? [deletedOnQuit] : []),
      ...all("[role=alert]", notice).map(text),
      ...(box === null ? [] : [`a box, ${box.checked ? "ticked" : "empty"}, ${beside} the button`]),
      ...(shown(notice.querySelector(":scope > svg")) ? ["a warning sign"] : []),
    ]
  }

  const preview = one('.runbook-body [aria-label="<TemplateInline> block"]')
  const rendered = preview && one("pre code > span > span:last-child", preview)?.textContent
  const chapter = one(".runbook-page")
  const { place, at } = placeOf()
  return {
    at,
    look: {
      zoom: `${Math.round(window.outerWidth / window.innerWidth)}00%`,
      chapter: chapter?.dataset["runbookName"] ?? text(one(".runbook-body h1")),
      draft:
        all(".runbook-body p, .runbook-body div:not(:has(*))")
          .map(text)
          .find((line) => line.endsWith("draft.")) ?? "",
      place,
      palette: paletteOf(),
      focus: focusOf(),
      said: all("header [role=status].sr-only").map(text).join(" ").trim(),
      notice: noticed(),
      steps: all(".runbook-body section[data-class=task]").map((step) => {
        const waits = one(".block-blockers", step)?.textContent?.includes("until you trust")
        const run = all("button", step).find((each) => /^Run( again)?$/u.test(text(each)))
        const button =
          run === undefined ? "" : `, ${text(run)} ${run.matches(":disabled") ? "off" : "on"}`
        const status = `${stepOf(step)} ${step.dataset["status"]}`
        return `${status}${waits === true ? ", waits for trust" : ""}${button}`
      }),
      preview: rendered === undefined ? text(preview) : `renders ${rendered}`,
      instructions: one(".instruction-mode") !== undefined,
    },
  }
}

/** Counts the presses of the trust button, from the first look at a page on. Runs in the page. */
function countPresses(): number {
  const counted = window as { walkPresses?: number }
  if (counted.walkPresses === undefined)
    document.addEventListener(
      "click",
      ({ target }) => {
        if (target instanceof Element && target.closest(".trust-yes") !== null)
          counted.walkPresses = (counted.walkPresses ?? 0) + 1
      },
      true,
    )
  const presses = counted.walkPresses ?? 0
  counted.walkPresses = 0
  return presses
}

/** What stands wrong in a notice that a look at the whole of it wouldn't name. Runs in the page. */
function misplaced(): ReadonlyArray<string> {
  const notice = document.querySelector<HTMLElement>(".runbook > .trust")
  const button = notice?.querySelector<HTMLElement>(".trust-yes")
  if (notice == null || button == null) return []
  const edge = notice.getBoundingClientRect()
  const wrong: string[] = []
  if (edge.left < 0 || edge.right > window.innerWidth + 1)
    wrong.push("the notice is wider than the window")
  const words = document.createTreeWalker(notice, NodeFilter.SHOW_TEXT)
  for (let node = words.nextNode(); node !== null; node = words.nextNode()) {
    const range = document.createRange()
    range.selectNodeContents(node)
    for (const { left, right } of range.getClientRects())
      if (left < edge.left - 1 || right > edge.right + 1)
        wrong.push(`"${node.textContent?.slice(0, 40)}" stands outside the notice`)
  }
  for (const each of notice.querySelectorAll("button, input, ul"))
    if (each.getBoundingClientRect().right > edge.right + 1 || each.scrollWidth > each.clientWidth)
      wrong.push(`a ${each.localName} is wider than its place`)
  for (const list of notice.querySelectorAll<HTMLElement>(".trust-since ul"))
    if (list.scrollHeight <= list.clientHeight && list.offsetWidth > list.clientWidth)
      wrong.push("a list has a scroll bar and nothing to scroll")
  const { left, top, width, height } = button.getBoundingClientRect()
  const [x, y] = [left + width / 2, top + height / 2]
  const scroller = document.querySelector("main.app-main")
  const view = scroller?.getBoundingClientRect()
  const from = document.querySelector(".page-bar")?.getBoundingClientRect().bottom ?? view?.top ?? 0
  if (y > from && y < (view?.bottom ?? 0)) {
    if (!button.contains(document.elementFromPoint(x, y)))
      wrong.push("something covers the trust button")
  } else if (scroller?.scrollTop === 0 && window.innerHeight >= 600)
    wrong.push("the trust button is out of the window")
  const laidOut = () =>
    [notice, ...notice.querySelectorAll("*")]
      .map((each) => {
        const box = each.getBoundingClientRect()
        const isSeen = each.checkVisibility({ visibilityProperty: true })
        return [box.x, box.y, box.width, box.height, each.scrollWidth, isSeen].join(" ")
      })
      .join("; ")
  const scheme = document.documentElement.classList
  const asDrawn = laidOut()
  scheme.toggle("dark")
  const inTheOther = laidOut()
  scheme.toggle("dark")
  if (inTheOther !== asDrawn) wrong.push("the notice is laid out otherwise in the other colours")
  return wrong
}

/** What a look read: all of it is of one moment, and the rules judge that. */
interface Read {
  readonly look: TrustLook
  readonly view: SessionView
  readonly app: World["app"]
  /** How far the place it names is from the chapter bar, which no look may hold. */
  readonly at: number
}

const reads = new WeakMap<World, Read>()

type Judge = (world: World, now: Read, before: Read | undefined) => Promise<string | undefined>

/** A rule that is told what it judged after the step before. */
function sinceLast(judge: Judge) {
  const judged = new WeakMap<World, Read>()
  return async (world: World): Promise<string | undefined> => {
    const now = reads.get(world)
    if (now === undefined) throw new Error("Nothing was looked at yet.")
    const before = judged.get(world)
    judged.set(world, now)
    return judge(world, now, before)
  }
}

const blockersOf = (result: RunResult): ReadonlyArray<{ readonly _tag: string }> =>
  result._tag === "Refused" && result.reason._tag === "Blocked" ? result.reason.by : []

const nothingRuns: Judge = async ({ page, app }, { look, view }) => {
  const data = await readFromMain(app, (electron) => electron.app.getPath("userData"), undefined)
  if (filesNamed(data, "service.env").length > 0) return "the previewed file was written"
  if (view.trust.trusted) return undefined
  if (view.shown.some(({ viewData }) => viewData !== undefined)) return "a file preview was read"
  // Instruction mode refuses a run too, and gives itself as the reason.
  if (look.instructions) return undefined
  for (const block of tasksIn(view)) {
    const result = await ask<RunResult>(page, "RunBlock", { session: view.session, block })
    if (!isUntrusted(blockersOf(result))) return `${block} isn't refused for want of trust`
  }
  return undefined
}

const asksWhileUntrusted: Judge = async (_world, { look, view }) => {
  const asks = !view.trust.trusted && !look.instructions
  if (asks !== look.notice.length > 0) return asks ? "no notice is drawn" : "a notice is drawn"
  const held = new Set(asks ? waitingIn(view) : [])
  const wrong = look.steps.find((step) => held.has(step.split(" ")[0]!) !== step.includes(WAITS))
  return wrong === undefined ? undefined : `the step's line is wrong: ${wrong}`
}

const onlyYouAgree: Judge = async ({ page }, { view, app }, before) => {
  const pressed = (await page.evaluate(countPresses)) > 0
  if (before === undefined) return undefined
  const { trust, session } = before.view
  const remembered = trust.trusted && trust.remembered === true
  const agreed =
    trust.trusted && trust.hash === view.trust.hash && (session === view.session || remembered)
  if (view.trust.trusted) return pressed || agreed ? undefined : "nobody agreed to this text"
  // Trust that was taken back ends as the app quits.
  return agreed && (remembered || before.app === app)
    ? "you agreed to this text already"
    : undefined
}

const namesWhatChanged: Judge = async (_world, { look, view }, before) => {
  if (look.notice.length === 0) return undefined
  const named = look.notice.filter((line) => CHANGE.test(line))
  const changed = changesIn(view)
  if (named.join() !== changed.join())
    return `the engine found this changed: ${changed.join(", ") || "nothing"}`
  const back = before === undefined || before.look.notice.length === 0
  return back && look.notice.some((line) => line.includes("a box, ticked"))
    ? "the box is ticked already"
    : undefined
}

const neverInPassing: Judge = async (world, { look }, before) => {
  const drew = await world.drawn()
  const absent = before?.look.notice.length === 0 && look.notice.length === 0
  return absent && drew.includes(TRUST_NOTICE) ? "the notice came and went" : undefined
}

const staysPut: Judge = async (_world, { look, at }, before) => {
  const same =
    before !== undefined && before.look.place === look.place && before.look.loads === look.loads
  const by = same ? Math.round(at - before.at) : 0
  return Math.abs(by) > 1 ? `the page moved ${by} px under you` : undefined
}

export const trustReading: Reading<TrustLook> = {
  look: async (world) => {
    const { app, page, home, loads } = world
    // First, so that what the engine just began has a frame or two to show.
    const view = await engineSession(page)
    const { look: drawn, at } = await page.evaluate(drawnPage)
    const told = (line: string) => withoutPaths(line, world.folder)
    const look = {
      loads: String(loads()),
      ...drawn,
      notice: drawn.notice.map(told),
      trusted: trustedIn(view),
      asked: (await world.asked()).map(told),
      ran: ranIn(home),
    }
    reads.set(world, { look, view, app, at })
    return look
  },
  rules: {
    "nothing-runs": sinceLast(nothingRuns),
    "asks-while-untrusted": sinceLast(asksWhileUntrusted),
    "only-you-agree": sinceLast(onlyYouAgree),
    "names-what-changed": sinceLast(namesWhatChanged),
    "in-reach": async ({ page }) => (await page.evaluate(misplaced)).join("; ") || undefined,
    "never-in-passing": sinceLast(neverInPassing),
    "stays-put": sinceLast(staysPut),
  },
}
