import type { Do, Leg, On } from "./entry.ts"
import { press, script } from "./reload.runbook.ts"
import type { SessionsLook } from "./sessions.entry.ts"
import { asking, BUILD_SCRIPT, BUTTONS, CLOSE, TOOLS } from "./sessions.runbook.ts"

const FIRST = "Release the tools (name 1) - Gruntwork Runbooks"
const SECOND = "Release the tools (name 2) - Gruntwork Runbooks"
const IDS = ["create", "build", "tag", "announce"]

const steps = (run: "on" | "off", finish: string, ...told: ReadonlyArray<string>) => [
  ...IDS.map((id, at) => `${id} ${told[at]}, Run ${run}`),
  `finish ${finish}`,
]

const FREE = "Idle, Finish on"
const BARRED = "Blocked, Finish off"
const THREE = steps("on", FREE, "Done", "Done", "Done", "Idle")
const FOUR = steps("on", "Done, Finish off", "Done", "Done", "Done", "Idle")
const ONE = steps("on", FREE, "Done", "Idle", "Idle", "Idle")
const ASKED = steps("off", BARRED, "Blocked", "Blocked", "Blocked", "Blocked")

const LISTED = "The runbook changed, so this step starts over: Build the release."
const lastUsed = (rest: string) => `Last used some time ago. ${rest}`
const ABOVE = (text: string) => [
  "above the page",
  "Resumed at your next step",
  text,
  LISTED,
  BUTTONS,
]
const ANNOUNCE_NEXT = lastUsed("4 of 5 steps done. Next: Announce it.")
const DONE = lastUsed(
  "4 of 5 steps done. You finished this runbook some time ago. Next time you open the runbook, it won't come back to this session.",
)
const BACK = lastUsed("1 of 5 steps done. Next: Build the release.")
const NEW =
  "You finished this runbook in session name 1 (some time ago), so it opened in a new one. The finished session is still saved."
const BUILD = "step build, whole, in the middle"

const FILES = ["runbook/", "runbook/build.sh", "runbook/runbook.mdx"]

/** Its row on the start screen. */
const ROW: On = { role: "button", name: "Release the tools", more: true, session: "1" }

const OPEN: ReadonlyArray<Do> = [
  { do: "pick", file: "runbook.mdx" },
  { do: "menu", menu: "File", item: "Open Runbook…" },
]

export const opens: Leg<SessionsLook> = {
  id: "sessions-opens",
  files: { "runbook.mdx": TOOLS, "build.sh": BUILD_SCRIPT },
  texts: { changed: script("build, as changed") },
  from: {
    loads: "0",
    session: "1",
    title: FIRST,
    count: "0 of 5 steps done",
    trust: "asked",
    notice: [],
    alerts: [],
    chapter: "Chapter 1 of 3 · Prepare",
    place: "the top",
    focus: "nothing",
    steps: ASKED,
    waits: asking([...IDS, "finish"]),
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
      id: "nothing-done",
      why: "trusted and closed with nothing done, a session opens at its top, trusted still, and says when it was last used",
      do: [
        press("I trust this runbook"),
        { do: "focus", on: { role: "button", name: "Run", step: "create" } },
        CLOSE,
        { do: "click", on: { role: "button", name: "Release the tools", more: true } },
      ],
      changes: {
        loads: "1",
        trust: "not asked",
        notice: ["in the page", "Resumed session name 1", lastUsed("0 of 5 steps done."), BUTTONS],
        steps: steps("on", FREE, "Idle", "Idle", "Idle", "Idle"),
        waits: [],
        heard: [`Resumed session name 1. ${lastUsed("0 of 5 steps done.")}`],
      },
    },
    {
      id: "three-done",
      why: "you do three steps, and the notice counts along",
      do: [
        press("Run", "create"),
        press("Next chapter: Build"),
        press("Run", "tag"),
        press("Run", "build"),
      ],
      changes: {
        count: "3 of 5 steps done",
        notice: ["in the page", "Resumed session name 1", lastUsed("3 of 5 steps done."), BUTTONS],
        chapter: "Chapter 2 of 3 · Build",
        place: "between",
        steps: THREE,
        files: [...FILES, "session 1/"],
        heard: ["Before step 2 of 5"],
        ran: ["build", "create", "tag"],
        focus: "Run in step build",
      },
    },
    {
      id: "changed",
      why: "a script changed while the runbook was closed: it asks for trust again, and names by title the step that starts over",
      do: [
        CLOSE,
        { do: "focus", on: ROW },
        { do: "save", file: "build.sh", as: "changed" },
        { do: "click", on: ROW },
      ],
      changes: {
        loads: "2",
        count: "2 of 5 steps done",
        trust: "asked",
        notice: [
          "in the page",
          "Resumed session name 1",
          lastUsed("2 of 5 steps done."),
          LISTED,
          BUTTONS,
        ],
        chapter: "Chapter 1 of 3 · Prepare",
        place: "the top",
        steps: steps("off", BARRED, "Done", "Blocked", "Done", "Blocked"),
        waits: asking(["build", "announce", "finish"]),
        heard: [`Resumed session name 1. ${lastUsed("2 of 5 steps done.")}`],
        focus: "nothing",
      },
    },
    {
      id: "agreed",
      why: "trusted, the page goes to that step and rests with it in the middle, with the notice now above the page",
      do: [press("I trust this runbook")],
      changes: {
        trust: "not asked",
        notice: ABOVE(lastUsed("2 of 5 steps done. Next: Build the release.")),
        chapter: "Chapter 2 of 3 · Build",
        place: BUILD,
        focus: "step build",
        steps: steps("on", FREE, "Done", "Idle", "Done", "Idle"),
        waits: [],
        heard: ["Runbook trusted. At step 2 of 5: Build the release"],
      },
    },
    {
      id: "notice-stays",
      why: "the notice that names a step stays as you run it, and the script that runs is the new one",
      do: [press("Run", "build")],
      changes: {
        count: "3 of 5 steps done",
        notice: ABOVE(lastUsed("3 of 5 steps done. Next: Announce it.")),
        place: "step build, where it stood",
        focus: "Run in step build",
        steps: THREE,
        heard: [],
        ran: ["build", "build, as changed", "create", "tag"],
      },
    },
    {
      id: "finished",
      why: "Finish finishes the runbook, with a step left out, and stays where it was pressed as the result comes above it",
      do: [press("Next chapter: Ship"), press("Finish", "finish")],
      changes: {
        count: "4 of 5 steps done",
        notice: ABOVE(ANNOUNCE_NEXT),
        chapter: "Chapter 3 of 3 · Ship",
        place: "Release the tools, under the bar",
        steps: FOUR,
        heard: ["Before step 4 of 5"],
        focus: "Finish in step finish",
      },
    },
    {
      id: "new-in-its-place",
      why: "opened again, a finished runbook begins a new session, and says where the old one is",
      do: [CLOSE, { do: "focus", on: ROW }, ...OPEN],
      changes: {
        loads: "4",
        session: "2",
        title: SECOND,
        count: "0 of 5 steps done",
        trust: "asked",
        notice: ["in the page", "New session name 2", NEW, "buttons: Switch session…, Dismiss"],
        chapter: "Chapter 1 of 3 · Prepare",
        place: "the top",
        steps: ASKED,
        waits: asking([...IDS, "finish"]),
        heard: [`New session name 2. ${NEW}`],
        openRecent: ["2", "1"],
        focus: "nothing",
      },
    },
    {
      id: "agreed-again",
      why: "in the new session you trust anew and do the first step anew, and the notice stays",
      do: [press("I trust this runbook"), press("Run", "create")],
      changes: {
        trust: "not asked",
        count: "1 of 5 steps done",
        steps: ONE,
        waits: [],
        files: [...FILES, "session 1/", "session 2/"],
        heard: ["Runbook trusted"],
        ran: ["build", "build, as changed", "create", "create", "tag"],
        focus: "Run in step create",
      },
    },
    {
      id: "listed-finished",
      why: "from the notice you get to Switch Session, which says which one is finished",
      do: [press("Switch session…")],
      changes: {
        focus: "Filter sessions",
        heard: [],
        open: ["dialog Sessions"],
        dialog: [
          "Release the tools, runbook/runbook.mdx",
          "session 2: 1 of 5 steps done · next: Build the release; On screen; name 2 · used some time ago; can't be chosen; bin off: Switch to another session to delete this one",
          "session 1: 4 of 5 steps done · next: Announce it; Finished; name 1 · used some time ago; can be chosen; bin on: Delete session",
        ],
      },
    },
    {
      id: "finished-again",
      why: "the finished session is as you left it, and says that it won't come back by itself",
      do: [
        {
          do: "click",
          on: { role: "button", name: "4 of 5 steps done", more: true, session: "1" },
        },
      ],
      changes: {
        session: "1",
        title: FIRST,
        count: "4 of 5 steps done",
        notice: ["in the page", "Resumed session name 1", DONE, BUTTONS],
        focus: "nothing",
        steps: FOUR,
        heard: [`Resumed session name 1. ${DONE}`],
        open: [],
        dialog: [],
      },
    },
    {
      id: "newest-resumed",
      why: "opened once more, the runbook goes on with the new session, at its next step",
      do: [CLOSE, { do: "focus", on: ROW }, ...OPEN],
      changes: {
        loads: "6",
        session: "2",
        title: SECOND,
        count: "1 of 5 steps done",
        notice: ["above the page", "Resumed at your next step", BACK, BUTTONS],
        chapter: "Chapter 2 of 3 · Build",
        place: BUILD,
        focus: "step build",
        steps: ONE,
        heard: [`Resumed at your next step. ${BACK}`],
      },
    },
  ],
}
