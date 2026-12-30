import type { Do, Entry, On } from "./entry.ts"
import { press } from "./reload.runbook.ts"
import { opens } from "./sessions.opens.ts"
import { restart } from "./sessions.restart.ts"
import { asking, BUILD_SCRIPT, BUTTONS, CLOSE, ORDER, RELEASE } from "./sessions.runbook.ts"

export interface SessionsLook {
  readonly [part: string]: string | ReadonlyArray<string>
  readonly loads: string
  /** Its number, by when it began among those the leg has seen. */
  readonly session: string
  readonly title: string
  readonly count: string
  readonly trust: string
  readonly notice: ReadonlyArray<string>
  /** What the page shows as an error. */
  readonly alerts: ReadonlyArray<string>
  readonly chapter: string
  /** The step or heading that the person was brought to, or which end of the page is in view. */
  readonly place: string
  readonly focus: string
  readonly steps: ReadonlyArray<string>
  /** What each step says it waits for, in the chapters out of view too. */
  readonly waits: ReadonlyArray<string>
  /** The lines of the open logs. */
  readonly logs: ReadonlyArray<string>
  /** Every file and folder, a folder with "/" at its end, under the folder above the runbook's and in the sessions' folders. */
  readonly files: ReadonlyArray<string>
  /** What a screen reader was given since the step began. */
  readonly heard: ReadonlyArray<string>
  readonly open: ReadonlyArray<string>
  readonly dialog: ReadonlyArray<string>
  readonly startScreen: ReadonlyArray<string>
  readonly openRecent: ReadonlyArray<string>
  readonly ran: ReadonlyArray<string>
}

const FIRST = "Release it (name 1) - Gruntwork Runbooks"
const SECOND = "Order the parts (name 2) - Gruntwork Runbooks"
const NOTHING_DONE = "Last used some time ago. 0 of 1 step done."
const NEXT = "Last used some time ago. 4 of 6 steps done. Next: Staging manifests."
const ABOVE = ["above the page", "Resumed at your next step", NEXT, BUTTONS]
const RESUMED = `Resumed at your next step. ${NEXT}`
const STAGING = "step staging, whole, in the middle"
const STOOD = "step staging, where it stood"
const START_LINE = "4 of 6 steps done · name 1 · runbook"
const FIRST_LISTED = `session 1: Release it; ${START_LINE}; some time ago`
const SECOND_LISTED = "session 2: Order the parts; 0 of 1 step done · name 2 · other; some time ago"

const FILES = ["other/", "other/runbook.mdx", "runbook/", "runbook/build.sh", "runbook/runbook.mdx"]

const STEPS = ["create", "build", "tag", "announce", "staging", "tell"]

const released = (run: "on" | "off", ...told: ReadonlyArray<string>) =>
  STEPS.map((id, at) => `${id} ${told[at]}, Run ${run}`)

const ORDER_WAITS = ["order Blocked, Run off"]

const FOUR = released("on", "Done", "Done", "Done", "Done", "Idle", "Idle")

const SWITCH: Do = { do: "menu", menu: "File", item: "Switch Session…" }

/** Its row on the start screen. */
const ROW: On = { role: "button", name: "Release it", more: true, session: "1" }

const CLOSED = {
  session: "none",
  title: "Gruntwork Runbooks",
  count: "none",
  trust: "none",
  notice: [],
  chapter: "none",
  place: "none",
  focus: "nothing",
  steps: [],
  waits: [],
  heard: [],
}

/** As the first runbook is come back to, at its next step. */
const AT_NEXT = {
  session: "1",
  title: FIRST,
  count: "4 of 6 steps done",
  trust: "not asked",
  chapter: "Chapter 3 of 3 · Ship",
  place: STAGING,
  focus: "step staging",
  steps: FOUR,
  waits: [],
}

export const sessions: Entry<SessionsLook> = {
  feature: "resume-session",
  holds: {
    engine: "The session, the trust and the steps on the page are the ones the engine holds.",
    fits: "Nothing scrolls sideways, and each control of an open menu, dialog or question is whole in the window and is what the pointer lands on.",
    first:
      "While a runbook opens, its page and its count can't be seen before the app knows where to open it.",
  },
  legs: [
    {
      id: "sessions-ways-back",
      files: {
        "runbook.mdx": RELEASE,
        "build.sh": BUILD_SCRIPT,
        "../other/runbook.mdx": ORDER,
      },
      texts: {},
      from: {
        loads: "0",
        session: "1",
        title: FIRST,
        count: "0 of 6 steps done",
        trust: "asked",
        notice: [],
        alerts: [],
        chapter: "Chapter 1 of 3 · Prepare",
        place: "the top",
        focus: "nothing",
        steps: released("off", "Blocked", "Blocked", "Blocked", "Blocked", "Blocked", "Blocked"),
        waits: asking(STEPS),
        logs: [],
        files: FILES,
        heard: [],
        open: [],
        dialog: [],
        startScreen: [],
        openRecent: ["1"],
        ran: [],
      },
      steps: [
        {
          id: "first-chapter",
          why: "you trust the runbook and do its first step",
          do: [
            { do: "resize", width: 1024, height: 600 },
            press("I trust this runbook"),
            press("Run", "create"),
          ],
          changes: {
            trust: "not asked",
            count: "1 of 6 steps done",
            steps: released("on", "Done", "Idle", "Idle", "Idle", "Idle", "Idle"),
            waits: [],
            files: [...FILES, "session 1/"],
            heard: ["Runbook trusted"],
            ran: ["create"],
            focus: "Run in step create",
          },
        },
        {
          id: "second-chapter",
          why: "you go on to the next chapter, and a screen reader hears how far that is",
          do: [press("Next chapter: Build"), press("Run", "build")],
          changes: {
            chapter: "Chapter 2 of 3 · Build",
            count: "2 of 6 steps done",
            steps: released("on", "Done", "Done", "Idle", "Idle", "Idle", "Idle"),
            heard: ["Before step 2 of 6"],
            ran: ["build", "create"],
            focus: "Run in step build",
          },
        },
        {
          id: "four-done",
          why: "four of six steps are done, and the fifth is further down in the last chapter",
          do: [press("Run", "tag"), press("Next chapter: Ship"), press("Run", "announce")],
          changes: {
            chapter: "Chapter 3 of 3 · Ship",
            count: "4 of 6 steps done",
            steps: FOUR,
            heard: ["Before step 4 of 6"],
            ran: ["announce", "build", "create", "tag"],
            focus: "Run in step announce",
          },
        },
        {
          id: "closed",
          why: "closed, the runbook is on the start screen with how far you are",
          do: [CLOSE],
          changes: { ...CLOSED, loads: "1", startScreen: [FIRST_LISTED] },
        },
        {
          id: "from-start-screen",
          why: "opened from there, you are at your next step, whole under the chapter bar in the smallest window, and are told once",
          do: [
            { do: "focus", on: ROW },
            { do: "hold", keys: "Enter", repeats: 1 },
          ],
          changes: { ...AT_NEXT, notice: ABOVE, heard: [RESUMED], startScreen: [] },
        },
        {
          id: "reloaded",
          why: "a reload brings you back to where you were reading, not to the next step, and doesn't tell you again",
          do: [
            { do: "hold", keys: "Enter", repeats: 5 },
            { do: "release", keys: "Enter" },
            { do: "wheel", to: "After the release" },
            { do: "menu", menu: "View", item: "Reload" },
          ],
          changes: {
            loads: "2",
            notice: [],
            place: "After the release, under the bar",
            focus: "After the release",
            heard: ["After step 6 of 6"],
          },
        },
        {
          id: "other-in-front",
          why: "another runbook from the file manager opens at its own start",
          do: [{ do: "open", file: "../other/runbook.mdx" }],
          changes: {
            loads: "3",
            session: "2",
            title: SECOND,
            count: "0 of 1 step done",
            trust: "asked",
            chapter: "none",
            place: "the top",
            focus: "nothing",
            steps: ORDER_WAITS,
            waits: asking(["order"]),
            heard: [],
            openRecent: ["2", "1"],
          },
        },
        {
          id: "from-behind",
          why: "closing it brings you to the next step of the one behind, with no notice, as you never left",
          do: [CLOSE],
          changes: { ...AT_NEXT, loads: "4", heard: ["At step 5 of 6: Staging manifests"] },
        },
        {
          id: "closed-again",
          why: "the start screen lists both, the one you closed last first",
          do: [CLOSE],
          changes: {
            ...CLOSED,
            loads: "5",
            startScreen: [FIRST_LISTED, SECOND_LISTED],
            openRecent: ["1", "2"],
          },
        },
        {
          id: "second-in-front",
          why: "a session with nothing done opens at its top, says when it was last used, and asks for trust again",
          do: [
            {
              do: "click",
              on: { role: "button", name: "Order the parts", more: true, session: "2" },
            },
          ],
          changes: {
            session: "2",
            title: SECOND,
            count: "0 of 1 step done",
            trust: "asked",
            notice: ["in the page", "Resumed session name 2", NOTHING_DONE, BUTTONS],
            place: "the top",
            steps: ORDER_WAITS,
            waits: asking(["order"]),
            heard: [`Resumed session name 2. ${NOTHING_DONE}`],
            startScreen: [],
            openRecent: ["2", "1"],
          },
        },
        {
          id: "from-dialog",
          why: "chosen in Switch Session, the first is at its next step again, and tells you so, as you had closed it",
          do: [
            press("Menu"),
            { do: "click", on: { role: "menuitem", name: "Switch Session…" } },
            {
              do: "click",
              on: { role: "button", name: "4 of 6 steps done", more: true, session: "1" },
            },
          ],
          changes: { ...AT_NEXT, notice: ABOVE, heard: [RESUMED] },
        },
        {
          id: "dismissed",
          why: "× on the notice works as Enter goes down, moves nothing, and leaves the keyboard on the step",
          do: [
            { do: "focus", on: { role: "button", name: "Dismiss" } },
            { do: "hold", keys: "Enter", repeats: 1 },
          ],
          changes: { notice: [], place: STOOD, heard: [] },
        },
        {
          id: "tab-in-view",
          why: "Tab goes on from there, in view",
          do: [
            { do: "release", keys: "Enter" },
            { do: "key", keys: "Tab" },
          ],
          changes: { place: STOOD, focus: "Copy block ID in step staging" },
        },
        {
          id: "landed",
          why: "a click on its row brings you to the next step as Enter does",
          do: [CLOSE, { do: "click", on: ROW }],
          changes: {
            loads: "6",
            notice: ABOVE,
            place: STAGING,
            focus: "step staging",
            heard: [RESUMED],
            openRecent: ["1", "2"],
          },
        },
        {
          id: "ran-next",
          why: "the run takes the notice away, and the step doesn't move under the pointer",
          do: [press("Run", "staging")],
          changes: {
            count: "5 of 6 steps done",
            notice: [],
            place: STOOD,
            focus: "Run in step staging",
            steps: released("on", "Done", "Done", "Done", "Done", "Done", "Idle"),
            heard: [],
            ran: ["announce", "build", "create", "staging", "tag"],
          },
        },
        {
          id: "told",
          why: "Switch Session knows the step you just did, and that this session is the one on screen",
          do: [SWITCH],
          changes: {
            focus: "Filter sessions",
            open: ["dialog Sessions"],
            dialog: [
              "Release it, runbook/runbook.mdx",
              "session 1: 5 of 6 steps done · next: Tell the team; On screen; name 1 · used some time ago; can't be chosen; bin off: Switch to another session to delete this one",
              "Order the parts, other/runbook.mdx",
              "session 2: 0 of 1 step done · next: Place the order; name 2 · used some time ago; can be chosen; bin on: Delete session",
            ],
          },
        },
      ],
    },
    opens,
    restart,
  ],
}
