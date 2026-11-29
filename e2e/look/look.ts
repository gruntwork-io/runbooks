/**
 * The look harness: one runbook in today's app (web/, electron/) and in the
 * rebuilt app (packages/), screenshot the same way, so a reviewer can see
 * whether the rebuilt blocks look like today's. Each block PR shows the
 * pairs for its block (the human's ruling of 2026-11-29). It asserts
 * nothing about pixels and stores no reference image: what it writes is for
 * people to look at.
 *
 * It goes away with the old tree in phase 6.
 *
 * `just look <runbook> <out dir> [light|dark] [presses]` runs it (see the
 * justfile for the builds it needs). It writes, into the out dir:
 *
 * - `window-<app>.png`: the window as it opens, before trust;
 * - `page-<app>.png`: the whole runbook once trusted, the window as tall as it;
 * - `NN-<app>.png`: each outermost block, in page order, once trusted, in
 *   that tall window, so a block taller than the window shows whole;
 * - `index.html`: each pair side by side.
 *
 * The window grows no taller than TALLEST: index.html says which shots
 * that cut, a runbook or a block taller than the window there.
 *
 * Presses, such as `1:Run,3:Check`, press a block's button in both apps
 * once trusted, in that order: the block at that place on the page, the
 * button by its whole name. Where the apps name it differently, the press
 * gives both, as `2:Check|Check the tools`. The screenshots then show what
 * the runs did. A press of a block past those the app draws fails at once.
 * One whose button its block doesn't have, or has disabled, fails once it
 * has waited PRESS_WAIT_MILLIS for it. Each says which press and why.
 *
 * Blocks pair up by their order on the page, of those it shows: one on a
 * chapter not shown is left out. Where the two apps draw a different number
 * of blocks, the extra ones have no partner.
 *
 * Dark: today's app follows the OS theme by default, so the harness emulates
 * a dark OS. The rebuilt window does not follow its theme setting yet, so
 * the harness sets the `dark` class on its root, which selects the dark
 * tokens (packages/ui/src/theme.css).
 */
import fs from "node:fs"
import path from "node:path"
import { type Locator, mergeTests, type Page } from "@playwright/test"
import { deleteFilesIfPrompted, test as today } from "../../web/e2e/fixtures.ts"
import { test as rebuilt } from "../fixtures.ts"

const test = mergeTests(today, rebuilt)

type App = "today" | "new"
type Theme = "light" | "dark"

/** The window's size in both apps, as the homepage screenshots use. */
const WINDOW = { width: 1304, height: 1040 }

/** The tallest the window grows to show a whole runbook. */
const TALLEST = 12_000

/** How long a page gets to settle after it draws or after trust: statuses and checks arrive after the first draw. */
const SETTLE_MILLIS = 1_500

/** How long a press waits for its button to be there and enabled: an earlier press's run may still be drawing it. */
const PRESS_WAIT_MILLIS = 30_000

/** What one app draws, for each part `measure` finds. */
interface Drawn {
  readonly runbook: string
  readonly block: string
  readonly trust: string
}

/** Each app, as a press's errors name it. */
const NAMED: Record<App, string> = { today: "today's app", new: "the rebuilt app" }

const DRAWN: Record<App, Drawn> = {
  today: {
    runbook: ".markdown-body",
    block: ".runbook-block",
    trust: "I trust this Runbook",
  },
  new: {
    runbook: ".runbook-body",
    block: "section.block, section.block-bare",
    trust: "I trust this runbook",
  },
}

/** A button to press: the block's place on the page, from 1, and the button's name. */
interface Press {
  readonly block: number
  readonly button: string
  /** The press as written, as `2:Check|Check the tools`. */
  readonly given: string
}

interface Request {
  readonly runbook: string
  readonly out: string
  readonly theme: Theme
  readonly presses: ReadonlyArray<Press>
}

/** `1:Run,3:Check` as presses. */
function pressesOf(given: string): ReadonlyArray<Press> {
  return given
    .split(",")
    .filter((press) => press.trim() !== "")
    .map((press) => {
      const [place = "", button = ""] = press.split(":").map((part) => part.trim())
      const block = Number(place)
      if (!Number.isInteger(block) || block < 1 || button === "")
        throw new Error(
          `A press is a block's place and a button's name, as 1:Run, not ${JSON.stringify(press)}.`,
        )
      return { block, button, given: press.trim() }
    })
}

/** The runbook, out dir, theme and presses `just look` passes in the environment. */
function request(): Request {
  const given = process.env.LOOK_RUNBOOK
  const out = process.env.LOOK_OUT
  const theme = process.env.LOOK_THEME ?? "light"
  const presses = pressesOf(process.env.LOOK_PRESS ?? "")
  if (given === undefined || given === "" || out === undefined || out === "")
    throw new Error("Run the look harness with `just look <runbook> <out dir> [light|dark]`.")
  if (theme !== "light" && theme !== "dark")
    throw new Error(`The theme is light or dark, not ${JSON.stringify(theme)}.`)
  const resolved = path.resolve(given)
  if (!fs.existsSync(resolved))
    throw new Error(`No runbook, or folder holding one, at ${resolved}.`)
  const runbook = fs.statSync(resolved).isDirectory()
    ? path.join(resolved, "runbook.mdx")
    : resolved
  if (!fs.existsSync(runbook)) throw new Error(`No runbook at ${runbook}.`)
  return { runbook, out: path.resolve(out), theme, presses }
}

/** Whether the page shows a trust button, then presses it. */
async function trust(page: Page, app: App): Promise<void> {
  const button = page.getByRole("button", { name: DRAWN[app].trust })
  if ((await button.count()) > 0) await button.first().click()
}

/**
 * Marks each outermost block the page shows with `data-look`, its place on
 * the page, and returns how many there are: a block on a chapter not shown
 * has no box to screenshot. The marks are the harness's own: DevTools code
 * may change the page whatever its CSP says.
 */
function markBlocks(page: Page, selector: string): Promise<number> {
  return page.evaluate((blocks) => {
    const found = [...document.querySelectorAll(blocks)].filter(
      (block) => block.parentElement?.closest(blocks) === null && block.getClientRects().length > 0,
    )
    found.forEach((block, index) => block.setAttribute("data-look", String(index + 1)))
    return found.length
  }, selector)
}

/**
 * The pane the runbook scrolls in: how much taller the window must be for
 * it to hold all of the runbook, and how tall a block may be to show whole
 * in it. Where the document itself scrolls, a block of any height shows
 * whole: Playwright shoots an element past the window's edge.
 */
function paneOf(
  page: Page,
  selector: string,
): Promise<{ readonly overflow: number; readonly shows: number }> {
  return page.evaluate((runbook) => {
    let box = document.querySelector(runbook)?.parentElement ?? null
    while (box !== null) {
      const { overflowY } = getComputedStyle(box)
      if ((overflowY === "auto" || overflowY === "scroll") && box.scrollHeight > box.clientHeight)
        return { overflow: box.scrollHeight - box.clientHeight, shows: box.clientHeight }
      box = box.parentElement
    }
    return {
      overflow: document.documentElement.scrollHeight - window.innerHeight,
      shows: Number.POSITIVE_INFINITY,
    }
  }, selector)
}

/** The names of the buttons in `scope`, as getByRole reads them. */
async function buttonsIn(scope: Locator): Promise<ReadonlyArray<string>> {
  const tree = await scope.ariaSnapshot()
  return Array.from(tree.matchAll(/- button "((?:[^"\\]|\\.)*)"/g), ([, name = ""]) => name)
}

/**
 * Presses each button `presses` names, in order, each in its block of the
 * `blocks` `app` drew, and lets the page settle after each. A name with `|`
 * names the button in either app. A press of a block past `blocks` fails
 * before any is pressed. One whose button isn't there, or is disabled,
 * fails at its turn once it has waited for it, as an earlier press's run
 * may still be drawing it or enabling it.
 */
async function pressAll(
  page: Page,
  app: App,
  presses: ReadonlyArray<Press>,
  blocks: number,
): Promise<void> {
  const past = presses.filter(({ block }) => block > blocks)
  if (past.length > 0)
    throw new Error(
      `${past
        .map(
          ({ given, block }) =>
            `Press ${given} names block ${block}, but ${NAMED[app]} draws ${blocks} blocks.`,
        )
        .join("\n")}\nA press names a block by its place on the page, from 1.`,
    )
  for (const { block, button, given } of presses) {
    const scope = page.locator(`[data-look="${block}"]`)
    const names = button.split("|")
    const named = names.map((name) => JSON.stringify(name)).join(" or ")
    const target = names
      .map((name) => scope.getByRole("button", { name, exact: true }))
      .reduce((either, next) => either.or(next))
      .first()
    const waited = `after ${PRESS_WAIT_MILLIS / 1000} s`
    await target.click({ timeout: PRESS_WAIT_MILLIS }).catch(async (error: unknown) => {
      if ((await target.count()) === 0) {
        const there = await buttonsIn(scope)
        throw new Error(
          `Press ${given}: block ${block} in ${NAMED[app]} has no button named ${named}, ${waited}. ${there.length === 0 ? "It has no buttons." : `Its buttons: ${there.map((name) => `"${name}"`).join(", ")}.`}`,
        )
      }
      if (!(await target.isEnabled()))
        throw new Error(
          `Press ${given}: block ${block} in ${NAMED[app]} has its ${named} button disabled, ${waited}.`,
        )
      throw error
    })
    await page.waitForTimeout(SETTLE_MILLIS)
  }
}

/** What `shoot` took of one app. */
interface Shots {
  /** How many blocks it drew. */
  readonly blocks: number
  /** Whether the runbook is taller than the window at TALLEST, so `page-<app>.png` shows part of it. */
  readonly pageCut: boolean
  /** The places of the blocks taller than the pane at TALLEST, whose shots show part of them. */
  readonly blocksCut: ReadonlyArray<number>
}

/** Screenshots `page` as `app` draws it into `out`. */
async function shoot(page: Page, app: App, { out, theme, presses }: Request): Promise<Shots> {
  const drawn = DRAWN[app]
  await page.setViewportSize(WINDOW)
  if (theme === "dark") {
    if (app === "today") await page.emulateMedia({ colorScheme: "dark" })
    else await page.evaluate(() => document.documentElement.classList.add("dark"))
  }
  await page.locator(drawn.runbook).first().waitFor({ state: "visible" })
  await page.waitForTimeout(SETTLE_MILLIS)
  await page.screenshot({ path: path.join(out, `window-${app}.png`) })

  await trust(page, app)
  if (app === "today") await deleteFilesIfPrompted(page)
  await page.waitForTimeout(SETTLE_MILLIS)

  const blocks = await markBlocks(page, drawn.block)
  await pressAll(page, app, presses, blocks)

  // The window grows to hold the whole runbook before any block is shot: a
  // block taller than the window, in the pane that scrolls, would be cut.
  const { overflow } = await paneOf(page, drawn.runbook)
  const height = Math.min(TALLEST, WINDOW.height + Math.max(0, overflow))
  await page.setViewportSize({ width: WINDOW.width, height })
  await page.waitForTimeout(SETTLE_MILLIS)
  // Below TALLEST the window holds the whole runbook; at it, the pane may hold more than it shows.
  const pane =
    height === TALLEST
      ? await paneOf(page, drawn.runbook)
      : { overflow: 0, shows: Number.POSITIVE_INFINITY }
  const blocksCut: Array<number> = []
  for (let index = 1; index <= blocks; index++) {
    const block = page.locator(`[data-look="${index}"]`)
    if (((await block.boundingBox())?.height ?? 0) > pane.shows) blocksCut.push(index)
    await block.screenshot({ path: path.join(out, `${String(index).padStart(2, "0")}-${app}.png`) })
  }
  await page.screenshot({ path: path.join(out, `page-${app}.png`) })
  return { blocks, pageCut: pane.overflow > 0, blocksCut }
}

/** Text for HTML: the runbook's path and names come from the command line. */
function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

/** What index.html says under a shot the window's cap cut. */
const CUT_NOTE = `Cut at ${TALLEST} px: the window grows no taller.`

/** The page that shows each pair side by side. */
function indexPage({ runbook, theme, presses }: Request, shots: Record<App, Shots>): string {
  const cell = (file: string, exists: boolean, cut: boolean) =>
    exists
      ? `<td><img src="${escapeHtml(file)}" alt="${escapeHtml(file)}">${cut ? `<p>${CUT_NOTE}</p>` : ""}</td>`
      : "<td>(none)</td>"
  const row = (
    label: string,
    name: (app: App) => string,
    has: (app: App) => boolean,
    cut: (app: App) => boolean,
  ) =>
    `<tr><th colspan="2">${label}</th></tr><tr>${cell(name("today"), has("today"), cut("today"))}${cell(name("new"), has("new"), cut("new"))}</tr>`
  const rows = [
    row(
      "The window, before trust",
      (app) => `window-${app}.png`,
      () => true,
      () => false,
    ),
    ...Array.from({ length: Math.max(shots.today.blocks, shots.new.blocks) }, (_, at) => {
      const index = at + 1
      const name = (app: App) => `${String(index).padStart(2, "0")}-${app}.png`
      return row(
        `Block ${index}`,
        name,
        (app) => index <= shots[app].blocks,
        (app) => shots[app].blocksCut.includes(index),
      )
    }),
    row(
      "The whole runbook, trusted",
      (app) => `page-${app}.png`,
      () => true,
      (app) => shots[app].pageCut,
    ),
  ]
  return `<!doctype html>
<meta charset="utf-8">
<style>body{font-family:system-ui;margin:16px}table{border-collapse:collapse}td{vertical-align:top;padding:8px;border:1px solid #ccc}th{text-align:left;padding-top:24px}img{max-width:640px}</style>
<title>Look: ${escapeHtml(path.basename(path.dirname(runbook)))} (${theme})</title>
<h1>${escapeHtml(runbook)} (${theme})</h1>
<p>Today's app on the left, the rebuilt app on the right. Blocks pair up by their order on the page: today's draws ${shots.today.blocks}, the rebuilt app ${shots.new.blocks}.</p>
${presses.length === 0 ? "" : `<p>Pressed, once trusted: ${presses.map(({ block, button }) => `block ${block}'s ${escapeHtml(button)}`).join(", ")}.</p>`}
<table>
${rows.join("\n")}
</table>
`
}

test("the runbook in today's app and the rebuilt app, screenshot the same way", async ({
  launchRunbook,
  launch,
}) => {
  const asked = request()
  fs.mkdirSync(asked.out, { recursive: true })

  const todayPage = await launchRunbook(asked.runbook)
  const todayShots = await shoot(todayPage, "today", asked)

  const { page: newPage } = await launch({ args: [asked.runbook] })
  const shots = { today: todayShots, new: await shoot(newPage, "new", asked) }

  fs.writeFileSync(path.join(asked.out, "index.html"), indexPage(asked, shots))
  const cut = Object.values(shots).reduce(
    (sum, { pageCut, blocksCut }) => sum + Number(pageCut) + blocksCut.length,
    0,
  )
  console.log(
    `Wrote ${asked.out}/index.html: today's app drew ${shots.today.blocks} blocks, the rebuilt app ${shots.new.blocks}.${cut === 0 ? "" : ` The window's cap at ${TALLEST} px cut ${cut} shots.`}`,
  )
})
