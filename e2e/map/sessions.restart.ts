import type { Leg } from "./entry.ts"
import { press } from "./reload.runbook.ts"
import type { SessionsLook } from "./sessions.entry.ts"
import { asking, ASKS, BUTTONS, MACHINE, MACHINE_SCRIPTS, PARTS } from "./sessions.runbook.ts"

const NEW_NAME = "Set up your machine (name 1) - Gruntwork Runbooks"
const NAMED = "Set up your machine (prod-2) - Gruntwork Runbooks"
const SECOND = "Order the parts (name 2) - Gruntwork Runbooks"
const IDS = ["greet", "save", "wait", "reply", "show"]

const steps = (config: string, ...told: ReadonlyArray<string>) => [
  `config ${config}`,
  ...IDS.map((id, at) => `${id} ${told[at]}`),
]

const ON = "Idle, Run on"
const DONE = "Done, Run on"
const OFF = "Blocked, Run off"
const CUT = "Stopped. It may already have changed things., Run on"
const SENT = "Done, Greeting bonjour, Submit on, Undo Submit on"
const REPLY_WAITS = "Waiting for: greet to run successfully"
const READY = "Chapter 1 of 2 · Get ready"
const TRY = "Chapter 2 of 2 · Try it"
const NEXT = "Last used some time ago. 3 of 6 steps done. Next: Wait for the update."
const PACK = "Last used some time ago. 1 of 2 steps done. Next: Pack the parts."

const FILES = [
  "other/",
  "other/runbook.mdx",
  "runbook/",
  "runbook/greet.sh",
  "runbook/reply.sh",
  "runbook/runbook.mdx",
  "runbook/save.sh",
  "runbook/show.sh",
  "runbook/wait.sh",
]
const SAVED = ["session 1/", "session 1/work/", "session 1/work/notes.txt"]

const PARTS_STEPS = ["order Done, Run on", "pack Idle, Run on"]
const ABOVE = (text: string) => ["above the page", "Resumed at your next step", text, BUTTONS]
const resumed = (text: string) => [`Resumed at your next step. ${text}`]

export const restart: Leg<SessionsLook> = {
  id: "sessions-restart",
  files: { "runbook.mdx": MACHINE, ...MACHINE_SCRIPTS, "../other/runbook.mdx": PARTS },
  texts: {},
  from: {
    loads: "0",
    session: "1",
    title: NEW_NAME,
    count: "0 of 6 steps done",
    trust: "asked",
    notice: [],
    alerts: [],
    chapter: READY,
    place: "the top",
    focus: "nothing",
    steps: steps("Blocked, Greeting hello, Submit off", OFF, OFF, OFF, OFF, OFF),
    waits: [
      ...asking(["config", "greet", "save", "wait"]),
      `reply: ${ASKS} ${REPLY_WAITS}`,
      ...asking(["show"]),
    ],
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
      id: "naming",
      why: "a new session opens at its top, says of each step what it waits for, and gives you its name to change",
      do: [
        { do: "click", on: { role: "button", name: "Session ", more: true } },
        { do: "click", on: { role: "menuitem", name: "Rename Session" } },
      ],
      changes: { focus: "Session name" },
    },
    {
      id: "renamed",
      why: "the name you typed is the session's, in small letters, and trusting leaves off what waits for another step",
      do: [
        { do: "type", text: "Prod-2" },
        { do: "key", keys: "Enter" },
        press("I trust this runbook"),
      ],
      changes: {
        title: NAMED,
        trust: "not asked",
        focus: "an empty place",
        steps: steps("Idle, Greeting hello, Submit on", ON, ON, ON, OFF, ON),
        waits: [`reply: ${REPLY_WAITS}`],
        heard: ["Runbook trusted"],
      },
    },
    {
      id: "submitted",
      why: "you fill in the form and submit it",
      do: [
        { do: "focus", on: { role: "textbox", name: "Greeting", step: "config" } },
        { do: "key", keys: "ControlOrMeta+a" },
        { do: "type", text: "bonjour" },
        press("Submit", "config"),
      ],
      changes: {
        count: "1 of 6 steps done",
        focus: "Submit in step config",
        steps: steps(SENT, ON, ON, ON, OFF, ON),
        heard: [],
      },
    },
    {
      id: "saved",
      why: "one script writes its file into the session's folder, not beside the runbook, and another gets what you typed",
      do: [press("Next chapter: Try it"), press("Run", "save"), press("Run", "greet")],
      changes: {
        count: "3 of 6 steps done",
        chapter: TRY,
        focus: "Run in step greet",
        steps: steps(SENT, DONE, DONE, ON, ON, ON),
        waits: [],
        logs: ["greet: bonjour from greet"],
        files: [...FILES, ...SAVED],
        heard: ["Before step 2 of 6"],
      },
    },
    {
      id: "waiting",
      why: "a step further down runs",
      do: [press("Run", "wait")],
      changes: {
        count: "3 of 6 steps done, 1 running",
        place: "between",
        steps: steps(SENT, DONE, DONE, "Running, Run off", ON, ON),
        logs: ["greet: bonjour from greet", "wait: waiting"],
        heard: [],
        focus: "Run in step wait",
      },
    },
    {
      id: "other-started",
      why: "another runbook opens meanwhile, and you do its first step",
      do: [
        { do: "open", file: "../other/runbook.mdx" },
        press("I trust this runbook"),
        press("Run", "order"),
      ],
      changes: {
        loads: "1",
        session: "2",
        title: SECOND,
        count: "1 of 2 steps done",
        chapter: "none",
        place: "the top",
        steps: PARTS_STEPS,
        logs: [],
        files: [...FILES, ...SAVED, "session 2/"],
        heard: ["Runbook trusted"],
        openRecent: ["2", "1"],
        ran: ["order"],
        focus: "Run in step order",
      },
    },
    {
      id: "relaunched",
      why: "you quit over the running script. Started again with no runbook named, in the smallest window, the app is at the step the quit cut off, with all else as you left it",
      do: [{ do: "restart", width: 1024, height: 600 }],
      changes: {
        loads: "0",
        session: "1",
        title: NAMED,
        count: "3 of 6 steps done",
        notice: ABOVE(NEXT),
        chapter: TRY,
        place: "step wait, whole, in the middle",
        focus: "step wait",
        steps: steps(SENT, DONE, DONE, CUT, ON, ON),
        heard: resumed(NEXT),
        openRecent: ["1", "2"],
      },
    },
    {
      id: "tab-goes-in",
      why: "Tab goes on from there, in view",
      do: [{ do: "key", keys: "Tab" }],
      changes: {
        place: "step wait, where it stood",
        focus: "Copy block ID in step wait",
        heard: [],
      },
    },
    {
      id: "replied",
      why: "what a script said before the quit can still be read, a step gets what another gave then, and scripts run in the same folder with the same files",
      do: [press("View Logs", "greet"), press("Run", "show"), press("Run", "reply")],
      changes: {
        count: "5 of 6 steps done",
        notice: [],
        place: "between",
        focus: "Run in step reply",
        steps: steps(SENT, DONE, DONE, CUT, DONE, DONE),
        logs: [
          "greet: bonjour from greet",
          "reply: reply to bonjour",
          "show: ./work/notes.txt",
          "show: session 1",
        ],
        heard: [],
      },
    },
    {
      id: "zoomed",
      why: "at twice the size, the other runbook opens at its next step, with the notice in the page to leave room",
      do: [
        { do: "zoom" },
        press("Menu"),
        { do: "click", on: { role: "menuitem", name: "Switch Session…" } },
        {
          do: "click",
          on: { role: "button", name: "1 of 2 steps done", more: true, session: "2" },
        },
      ],
      changes: {
        session: "2",
        title: SECOND,
        count: "1 of 2 steps done",
        notice: ["in the page", "Resumed at your next step", PACK, BUTTONS],
        chapter: "none",
        place: "step pack, its top under the bar",
        focus: "step pack",
        steps: PARTS_STEPS,
        logs: [],
        heard: resumed(PACK),
      },
    },
  ],
}
