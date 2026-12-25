import fs from "node:fs"
import { isDeepStrictEqual } from "node:util"
import type { ElectronApplication, Page, TestInfo } from "@playwright/test"
import { expect, test } from "../fixtures.ts"
import { inWords, type Entry, type Leg, type Seen, type Step } from "./entry.ts"
import { act } from "./act.ts"
import { type Line, variesIn } from "./record.ts"

/** Where the walk is. `launch` and `quit` change it. */
export interface World {
  app: ElectronApplication
  page: Page
  readonly folder: string
  /** The app's own, empty at the start: a script can leave there what it did. */
  readonly home: string
  /** The app's user data folder, the same one at each launch. */
  readonly userData: string
  readonly launch: (
    args: ReadonlyArray<string>,
  ) => Promise<{ app: ElectronApplication; page: Page }>
  /** How often the page loaded anew since the app opened: a step that changes nothing else can wait for it. */
  readonly loads: () => number
  /** What the app asked of the file manager and the browser since it opened, which a stand-in took. */
  readonly asked: () => Promise<ReadonlyArray<string>>
  /** The notices drawn since it was last asked, also one that went again at once. */
  readonly drawn: () => Promise<ReadonlyArray<string>>
  /** The sessions seen so far, in that order: their ids and names differ by run, so a look has their numbers. */
  readonly sessions: Array<{ readonly id: string; readonly name: string }>
}

export interface Reading<Look extends Seen> {
  /** Before the window opens, at each launch: for a recorder or a stand-in of the look's own. */
  readonly starting?: (app: ElectronApplication) => Promise<void>
  /** Before a step does anything: marks what the look counts from there. */
  readonly begins?: (world: World) => Promise<void>
  readonly look: (world: World) => Promise<Look>
  /** One for each name in the entry's `holds`: what is wrong, or nothing. */
  readonly rules: Readonly<
    Record<string, (world: World, seen: Look) => Promise<string | undefined>>
  >
}

/** The most a step waits for what it changes: on a slow runner a file event comes late. */
const WITHIN = 15_000

/** A leg stops there: one fault fails most steps after it, and each waits its limits out. */
const MOST_WRONG = 3

const failureOf = (does: Promise<unknown>): Promise<string | undefined> =>
  does.then(
    () => undefined,
    (error: unknown) => String(error),
  )

async function still({ page }: World, id: string, testInfo: TestInfo): Promise<void> {
  await page.screenshot({ path: testInfo.outputPath(`${id}.png`) })
}

/**
 * Looks until it sees `expected`. A look that a page load cuts off is taken again, where
 * `expect.poll` alone would stop at it.
 */
async function lookedFor<Look extends Seen>(
  expected: Look,
  reading: Reading<Look>,
  world: World,
): Promise<{ readonly seen: Look | undefined; readonly unread: string | undefined }> {
  let last: { seen?: Look; unread?: string } = {}
  await failureOf(
    expect
      .poll(
        async () => {
          last = await reading.look(world).then(
            (seen) => ({ seen }),
            (error: unknown) => ({ unread: String(error) }),
          )
          return isDeepStrictEqual(last.seen, expected) || world.page.isClosed()
        },
        { timeout: WITHIN },
      )
      .toBe(true),
  )
  const { seen, unread = `It took more than ${WITHIN} ms.` } = last
  return { seen, unread: seen === undefined ? unread : undefined }
}

async function walk<Look extends Seen>(
  entry: Entry<Look>,
  leg: Leg<Look>,
  reading: Reading<Look>,
  world: World,
  testInfo: TestInfo,
): Promise<void> {
  const record = testInfo.outputPath("record.jsonl")
  const write = (line: unknown) => fs.appendFileSync(record, `${JSON.stringify(line)}\n`)
  fs.writeFileSync(record, "")
  write({ feature: entry.feature, leg: leg.id })
  // A wrong step waits its limits out, and those after it still run.
  testInfo.setTimeout(testInfo.timeout + 2 * WITHIN * MOST_WRONG)
  let was = leg.from
  let wrongSteps = 0

  const play = async (step: Step<Look>) => {
    const wrong: string[] = []
    const softly = (name: string, failure: string | undefined, rule: string) => {
      if (failure !== undefined) wrong.push(name)
      expect.soft(failure, `${step.id}: ${name}: ${rule}`).toBeUndefined()
    }
    const did = inWords(step)
    const begun = async () => {
      await reading.begins?.(world)
      await act(world, leg, step.do)
    }
    softly("do", await failureOf(begun()), did)

    const expected: Look = { ...was, ...step.changes }
    const { seen, unread } = await lookedFor(expected, reading, world)
    softly("look", unread, "the look can be read")
    const looked = seen ?? expected
    wrong.push(
      ...Object.keys({ ...expected, ...looked }).filter(
        (part) => !isDeepStrictEqual(looked[part], expected[part]),
      ),
    )
    expect.soft(looked, `${step.id}: what is seen`).toEqual(expected)

    for (const [name, rule] of Object.entries(reading.rules)) {
      let why: string | undefined
      const failed = await failureOf(rule(world, looked).then((said) => (why = said)))
      softly(name, failed ?? why, entry.holds[name] ?? "")
    }
    const first = wrong.length > 0 && wrongSteps === 0
    if (step.still === true || first) {
      const failure = await failureOf(still(world, step.id, testInfo))
      if (step.still === true) softly("still", failure, "a still is taken")
    }
    const line: Line = { step: step.id, did, seen: seen ?? {}, wrong }
    expect.soft(variesIn(line), `${step.id}: what would differ by run`).toEqual([])
    write(line)
    was = looked
    if (wrong.length > 0) wrongSteps++
  }

  for (const [at, step] of leg.steps.entries()) {
    if (wrongSteps === MOST_WRONG) {
      const stopped = `stopped after ${wrongSteps} wrong steps; ${leg.steps.length - at} steps not walked`
      write({ stopped })
      expect.soft(stopped, leg.id).toBeUndefined()
      return
    }
    await test.step(`${step.id}: ${step.why}`, () => play(step))
  }
}

/** An entry with its reading. The two look at the same parts, which `paired` checks and a list of them needn't know. */
export interface Walk {
  readonly entry: Entry<Seen>
  readonly starting: Reading<Seen>["starting"]
  readonly legs: ReadonlyArray<{
    readonly leg: Leg<Seen>
    readonly play: (world: World, testInfo: TestInfo) => Promise<void>
  }>
}

export const paired = <Look extends Seen>(entry: Entry<Look>, reading: Reading<Look>): Walk => ({
  entry,
  starting: reading.starting,
  legs: entry.legs.map((leg) => ({
    leg,
    play: (world, testInfo) => walk(entry, leg, reading, world, testInfo),
  })),
})
