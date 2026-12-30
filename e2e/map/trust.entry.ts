import type { Do, Entry, Leg, On } from "./entry.ts"

export interface TrustLook {
  readonly [part: string]: string | boolean | ReadonlyArray<string>
  readonly loads: string
  readonly zoom: string
  readonly chapter: string
  readonly draft: string
  readonly place: string
  readonly focus: string
  readonly said: string
  /** What the engine says, and the notice doesn't. */
  readonly trusted: string
  readonly notice: ReadonlyArray<string>
  readonly steps: ReadonlyArray<string>
  readonly preview: string
  readonly instructions: boolean
  /** What the command palette offers. */
  readonly palette: string
  /** What the file manager and the browser were asked for since the app opened. */
  readonly asked: ReadonlyArray<string>
  readonly ran: ReadonlyArray<string>
}

const lines = (count: number) =>
  Array.from({ length: count }, (_, line) => `Line ${line + 1}.`).join("\n\n")

const command = (id: string) =>
  `<Command id="${id}" title="The ${id} step" command='echo ${id} >> "$HOME/ran.txt"' />`

const chapter = (title: string, ...parts: ReadonlyArray<string>) =>
  [`<Chapter title="${title}">`, ...parts, "</Chapter>"].join("\n\n")

const PREVIEW =
  '<TemplateInline outputPath="service.env">\n```text\nSERVICE_NAME=api\n```\n</TemplateInline>'

const COVERS = "This lies over every draft."
/** Before the first chapter, since no chapter can draw over the notice above it. */
const COVER = `<div style={{ position: "fixed", inset: 0, zIndex: 99999, background: "white" }}>${COVERS}</div>`

interface Written {
  /** What stands before the first chapter. */
  readonly introduction?: string
  /** The step that ends Operate. */
  readonly last?: string
  /** A line at the start of Operate, that tells one text of the runbook from another. */
  readonly draft?: string
}

const ship = ({ introduction = "", last = command("last"), draft = "" }: Written) =>
  [
    "# Ship the service",
    introduction,
    chapter("Plan", lines(20), PREVIEW, command("outline")),
    chapter("Operate", draft, lines(12), "## Rollback plan", lines(20), last, lines(20)),
    chapter("Sign in", '<AwsAuth id="aws" title="Sign in" />'),
    "",
  ].join("\n\n")

const button = (name: string, step?: string): On => ({
  role: "button",
  name,
  ...(step === undefined ? {} : { step }),
})
const AGREE = button("I trust this runbook")
const FOLDER = button("Open runbook folder")
const BOX: On = {
  role: "checkbox",
  name: "Trust this runbook until it changes, in all its sessions, new ones too.",
}

const zoom = (times: number): Do => ({ do: "menu", menu: "View", item: "Zoom In", times })

const CAN = [
  "can look for sign-ins already on this computer, and use them (1 step)",
  "can run commands and scripts on this computer (2 steps)",
  "can connect over the network (1 step)",
  "can open your web browser (1 step)",
  "can fill in a template from the runbook and show the result",
]
const BESIDE = "a box, empty, beside the button"
const UNDER = "a box, empty, under the button"
const SIGN = "a warning sign"

const agrees: Leg<TrustLook> = {
  id: "trust-agrees",
  files: { "runbook.mdx": ship({ introduction: COVER }) },
  texts: {},
  from: {
    loads: "0",
    zoom: "100%",
    chapter: "Plan",
    draft: COVERS,
    place: "the top",
    focus: "nothing",
    said: "",
    trusted: "no",
    notice: [...CAN, BESIDE, SIGN],
    steps: ["outline Blocked, waits for trust, Run off"],
    preview: "Trust this runbook to see this file rendered.",
    instructions: false,
    palette: "closed",
    asked: [],
    ran: [],
  },
  steps: [
    {
      id: "opened",
      why: "nothing runs or is rendered, the notice says what kinds of thing the steps can do, and what the runbook would draw over the window leaves its button free",
      do: [{ do: "resize", width: 1024, height: 600 }],
      changes: {},
      still: true,
    },
    {
      id: "zoomed-200",
      why: "every word of the notice fits a small window at 200%",
      do: [zoom(8)],
      changes: { zoom: "200%", notice: [...CAN, UNDER, SIGN] },
    },
    { id: "zoomed-300", why: "and at 300%", do: [zoom(4)], changes: { zoom: "300%" } },
    {
      id: "zoomed-500",
      why: "and at 500%, where the sign makes room",
      do: [zoom(6)],
      changes: { zoom: "500%", notice: [...CAN, UNDER] },
    },
    {
      id: "actual-size",
      why: "the notice is as it was",
      do: [{ do: "menu", menu: "View", item: "Actual Size" }],
      changes: { zoom: "100%", notice: [...CAN, BESIDE, SIGN] },
    },
    {
      id: "folder-link",
      why: "the runbook's file is shown in its folder, and not opened",
      do: [{ do: "click", on: FOLDER }],
      changes: { asked: ["show runbook.mdx"], focus: "Open runbook folder" },
    },
    {
      id: "folder-link-held",
      why: "a held key asks for the folder once",
      do: [
        { do: "hold", keys: "Enter", repeats: 10 },
        { do: "release", keys: "Enter" },
      ],
      changes: { asked: ["show runbook.mdx", "show runbook.mdx"] },
    },
    {
      id: "box-ticked",
      why: "ticking the box agrees to nothing",
      do: [{ do: "click", on: BOX }],
      changes: { focus: BOX.name, notice: [...CAN, "a box, ticked, beside the button", SIGN] },
    },
    {
      id: "rollback-plan",
      why: "you read on without trusting",
      do: [
        { do: "click", on: button("Next chapter: Operate") },
        { do: "scroll", to: "Rollback plan" },
      ],
      changes: {
        chapter: "Operate",
        draft: "",
        place: "Rollback plan, under the bar",
        focus: "Chapter 2 of 3 · Operate",
        said: "Before step 2 of 3",
        steps: ["last Blocked, waits for trust, Run off"],
        preview: "",
      },
    },
    {
      id: "instructions-on",
      why: "where nothing can run, nothing asks for trust",
      do: [
        { do: "click", on: button("Menu") },
        { do: "click", on: { role: "menuitemcheckbox", name: "Instruction mode" } },
      ],
      changes: { focus: "Menu", instructions: true, notice: [], steps: ["last Blocked"] },
    },
    {
      id: "instructions-off",
      why: "the notice comes back with an empty box, a screen reader hears it, and the page stays",
      do: [
        { do: "click", on: button("Menu") },
        { do: "click", on: { role: "menuitemcheckbox", name: "Instruction mode" } },
      ],
      changes: {
        instructions: false,
        notice: [...CAN, BESIDE, SIGN],
        steps: ["last Blocked, waits for trust, Run off"],
        said: "Make sure you trust this runbook",
      },
    },
    {
      id: "link-held",
      why: "a held key on a step's link goes to the notice, and agrees to nothing",
      do: [
        { do: "focus", on: button("Go to the trust notice", "last") },
        { do: "hold", keys: "Enter", repeats: 10 },
        { do: "release", keys: "Enter" },
      ],
      changes: { place: "the top", focus: "the trust notice" },
    },
    {
      id: "tab-1",
      why: "Tab goes to the folder link",
      do: [{ do: "key", keys: "Tab" }],
      changes: { focus: "Open runbook folder" },
    },
    {
      id: "tab-2",
      why: "then to the button",
      do: [{ do: "key", keys: "Tab" }],
      changes: { focus: "I trust this runbook" },
    },
    {
      id: "tab-3",
      why: "then to the box",
      do: [{ do: "key", keys: "Tab" }],
      changes: { focus: BOX.name },
    },
    {
      id: "agreed",
      why: "agreeing by keyboard goes back to the step you came from, and says so",
      do: [
        { do: "key", keys: "Shift+Tab" },
        { do: "hold", keys: "Enter", repeats: 0 },
      ],
      changes: {
        trusted: "this session",
        notice: [],
        steps: ["last Idle, Run on"],
        place: "step last, in view",
        focus: "step last",
        said: "Runbook trusted. At step 2 of 3: The last step",
      },
    },
    {
      id: "still-held",
      why: "the key that agreed, still down, runs nothing",
      do: [
        { do: "hold", keys: "Enter", repeats: 10 },
        { do: "release", keys: "Enter" },
      ],
      changes: {},
    },
    {
      id: "ran",
      why: "a step runs once you press Run",
      do: [{ do: "click", on: button("Run", "last") }],
      changes: {
        ran: ["last"],
        focus: "step last: Run",
        place: "past Rollback plan",
        steps: ["last Done, Run on"],
      },
    },
    {
      id: "rendered",
      why: "the file is rendered now",
      do: [{ do: "click", on: button("Previous chapter: Plan") }],
      changes: {
        chapter: "Plan",
        draft: COVERS,
        place: "the top",
        focus: "Chapter 1 of 3 · Plan",
        said: "Before step 1 of 3",
        steps: ["outline Idle, Run on"],
        preview: "renders SERVICE_NAME=api",
      },
    },
    {
      id: "new-session",
      why: "you agreed for one session, so a new one asks",
      do: [{ do: "menu", menu: "File", item: "Start New Session" }],
      changes: {
        trusted: "no",
        notice: [...CAN, BESIDE, SIGN],
        steps: ["outline Blocked, waits for trust, Run off"],
        preview: "Trust this runbook to see this file rendered.",
        focus: "nothing",
        said: "",
      },
    },
    {
      id: "files-open",
      why: "with the Files panel open, the box goes under the button",
      do: [
        { do: "resize", width: 1280, height: 900 },
        { do: "click", on: button("Show files") },
      ],
      changes: { notice: [...CAN, UNDER, SIGN], focus: "Hide files" },
    },
  ],
}

const SCRIPT = '<Command id="last" title="The last step" path="last.sh" />'
const RAN = 'echo last >> "$HOME/ran.txt"\n'
const drafted = (draft: string) => ship({ last: SCRIPT, draft: `The ${draft} draft.` })
const PALETTE = "Type a command, chapter, section or step"
const OPEN_PALETTE: Do = { do: "key", keys: "ControlOrMeta+k" }
const NEXT_STEP: Do = { do: "key", keys: "ControlOrMeta+j" }
const SINCE = "You chose to trust this runbook until it changed, and it has:"

const changes: Leg<TrustLook> = {
  id: "trust-changes",
  files: { "runbook.mdx": drafted("first"), "last.sh": RAN },
  texts: {
    second: drafted("second"),
    third: drafted("third"),
    "another script": `${RAN}${RAN}`,
  },
  from: { ...agrees.from, draft: "" },
  steps: [
    {
      id: "agreed-at-the-top",
      why: "agreeing by keyboard at the top says so, and leaves the page where it is",
      do: [
        { do: "resize", width: 1024, height: 600 },
        { do: "focus", on: AGREE },
        { do: "key", keys: "Enter" },
      ],
      changes: {
        trusted: "this session",
        notice: [],
        steps: ["outline Idle, Run on"],
        preview: "renders SERVICE_NAME=api",
        focus: "where the notice was",
        said: "Runbook trusted",
      },
    },
    {
      id: "tab-on",
      why: "Tab goes on to what stood under the notice",
      do: [{ do: "key", keys: "Tab" }],
      changes: { focus: "Copy local path", place: "past Ship the service" },
    },
    {
      id: "reads-on",
      why: "you read on",
      do: [
        { do: "click", on: button("Next chapter: Operate") },
        { do: "scroll", to: "Rollback plan" },
      ],
      changes: {
        chapter: "Operate",
        draft: "The first draft.",
        place: "Rollback plan, under the bar",
        focus: "Chapter 2 of 3 · Operate",
        said: "Before step 2 of 3",
        steps: ["last Idle, Run on"],
        preview: "",
      },
    },
    {
      id: "runbook-edited",
      why: "the new text shows, and asks again",
      do: [
        { do: "save", file: "runbook.mdx", as: "second" },
        { do: "menu", menu: "View", item: "Reload" },
      ],
      changes: {
        loads: "1",
        draft: "The second draft.",
        trusted: "no",
        notice: [...CAN, BESIDE, SIGN],
        steps: ["last Blocked, waits for trust, Run off"],
        place: "the top",
        focus: "nothing",
        said: "",
      },
    },
    {
      id: "next-step",
      why: "Next step goes to the notice",
      do: [NEXT_STEP],
      changes: { focus: "the trust notice" },
    },
    {
      id: "agreed-until-it-changes",
      why: "agreeing takes you back to where you read",
      do: [
        { do: "click", on: BOX },
        { do: "click", on: AGREE },
      ],
      changes: {
        trusted: "until it changes",
        notice: [],
        steps: ["last Idle, Run on"],
        place: "Rollback plan, under the bar",
        focus: "Rollback plan",
        said: "Runbook trusted. Before step 2 of 3",
      },
    },
    {
      id: "edited-and-forced",
      why: "Force Reload reads the runbook again too",
      do: [
        { do: "save", file: "runbook.mdx", as: "third" },
        { do: "menu", menu: "View", item: "Force Reload" },
      ],
      changes: {
        loads: "2",
        trusted: "no",
        notice: [SINCE, "runbook.mdx changed", ...CAN, BESIDE, SIGN],
        draft: "The third draft.",
        steps: ["last Blocked, waits for trust, Run off"],
        place: "the top",
        focus: "nothing",
        said: "",
      },
    },
    {
      id: "agreed-to-the-third",
      why: "you agree to the new text",
      do: [
        { do: "click", on: BOX },
        { do: "click", on: AGREE },
      ],
      changes: {
        trusted: "until it changes",
        notice: [],
        steps: ["last Idle, Run on"],
        place: "Rollback plan, under the bar",
        focus: "Rollback plan",
        said: "Runbook trusted. Before step 2 of 3",
      },
    },
    {
      id: "new-session-trusted",
      why: "a new session of the same text asks nothing",
      do: [{ do: "menu", menu: "File", item: "Start New Session" }],
      changes: {
        chapter: "Plan",
        draft: "",
        steps: ["outline Idle, Run on"],
        preview: "renders SERVICE_NAME=api",
        place: "the top",
        focus: "nothing",
        said: "",
      },
    },
    {
      id: "script-edited",
      why: "a changed script asks again, and is named",
      do: [
        { do: "save", file: "last.sh", as: "another script" },
        { do: "menu", menu: "View", item: "Reload" },
      ],
      changes: {
        loads: "3",
        trusted: "no",
        notice: [SINCE, "last.sh changed", ...CAN, BESIDE, SIGN],
        steps: ["outline Blocked, waits for trust, Run off"],
        preview: "Trust this runbook to see this file rendered.",
      },
      still: true,
    },
    {
      id: "short-list",
      why: "a list that doesn't scroll takes no press of Tab",
      do: [NEXT_STEP, { do: "key", keys: "Tab" }],
      changes: { focus: "Open runbook folder" },
    },
    {
      id: "agreed-again",
      why: "you agree to the changed script",
      do: [
        { do: "click", on: BOX },
        { do: "click", on: AGREE },
      ],
      changes: {
        trusted: "until it changes",
        notice: [],
        steps: ["outline Idle, Run on"],
        preview: "renders SERVICE_NAME=api",
        focus: "where the notice was",
        said: "Runbook trusted",
      },
    },
    {
      id: "palette",
      why: "the palette offers to take that back",
      do: [OPEN_PALETTE],
      changes: {
        palette: "Stop Trusting This RunbookThis session stays trusted",
        focus: PALETTE,
      },
    },
    {
      id: "forgotten",
      why: "you take it back, and this session stays trusted",
      do: [
        { do: "type", text: "forget trust in this runbook" },
        { do: "key", keys: "Enter" },
      ],
      changes: { palette: "closed", trusted: "this session", focus: "where the notice was" },
    },
    {
      id: "palette-again",
      why: "there is nothing to take back any more",
      do: [OPEN_PALETTE],
      changes: { palette: "open", focus: PALETTE },
    },
    {
      id: "next-launch-asks",
      why: "the next launch asks as if you had never agreed",
      do: [
        { do: "key", keys: "Escape" },
        { do: "quit" },
        { do: "launch" },
        { do: "resize", width: 1280, height: 900 },
      ],
      changes: {
        loads: "0",
        palette: "closed",
        trusted: "no",
        notice: [...CAN, BESIDE, SIGN],
        steps: ["outline Blocked, waits for trust, Run off"],
        preview: "Trust this runbook to see this file rendered.",
        focus: "nothing",
        said: "",
      },
    },
  ],
}

const TOOLS = Array.from(
  { length: 25 },
  (_, tool) => `${"x".repeat(200)}${String(tool).padStart(2, "0")}.sh`,
)
const tools = (folder: string, text: string) =>
  Object.fromEntries(TOOLS.map((tool) => [`${folder}/${tool}`, text]))
const CAN_ALL = ["can run commands and scripts on this computer (26 steps)"]
const MANY = [
  SINCE,
  ...TOOLS.slice(0, 20).map((tool) => `tools/${tool} changed`),
  "and 5 more files",
  ...CAN_ALL,
]

const comesBack: Leg<TrustLook> = {
  id: "trust-comes-back",
  files: {
    "runbook.mdx": [
      "# Ship the tools",
      chapter("Plan", command("outline")),
      chapter(
        "Tools",
        ...TOOLS.map((tool, at) => `<Command id="tool-${at}" path="tools/${tool}" />`),
      ),
      "",
    ].join("\n\n"),
    ...tools("tools", RAN),
    ...tools("tools-after", `${RAN}${RAN}`),
  },
  github: true,
  texts: {},
  from: { ...agrees.from, draft: "", notice: [...CAN_ALL, BESIDE, SIGN], preview: "" },
  steps: [
    {
      id: "agreed-until-they-change",
      why: "you agree until the runbook changes",
      do: [
        { do: "resize", width: 1024, height: 600 },
        { do: "click", on: BOX },
        { do: "click", on: AGREE },
      ],
      changes: {
        trusted: "until it changes",
        notice: [],
        steps: ["outline Idle, Run on"],
        focus: "where the notice was",
        said: "Runbook trusted",
      },
    },
    {
      id: "all-scripts-changed",
      why: "the next launch asks again, and 25 long names leave the button in reach",
      do: [
        { do: "quit" },
        { do: "move", file: "tools", to: "tools-before" },
        { do: "move", file: "tools-after", to: "tools" },
        { do: "launch" },
        { do: "resize", width: 1280, height: 900 },
      ],
      changes: {
        trusted: "no",
        notice: [...MANY, BESIDE, SIGN],
        steps: ["outline Blocked, waits for trust, Run off"],
        focus: "nothing",
        said: "",
      },
      still: true,
    },
    {
      id: "long-list",
      why: "a list that scrolls can be reached with Tab",
      do: [NEXT_STEP, { do: "key", keys: "Tab" }],
      changes: { focus: "What changed since you trusted it" },
    },
    {
      id: "file-gone",
      why: "the folder link says that the runbook's file is gone",
      do: [
        { do: "move", file: "runbook.mdx", to: "renamed.mdx" },
        { do: "focus", on: FOLDER },
        { do: "key", keys: "Enter" },
      ],
      changes: {
        notice: [
          ...MANY,
          "Runbooks can't find runbook.mdx in its folder. It may have been moved or deleted.",
          BESIDE,
          SIGN,
        ],
        focus: "Open runbook folder",
      },
    },
    {
      id: "from-a-link",
      why: "a downloaded copy says that it is one, and has no box",
      do: [
        { do: "menu", menu: "File", item: "Open from URL…" },
        {
          do: "type",
          into: { role: "textbox", name: "Runbook URL" },
          text: "https://github.com/acme/runbooks/tree/main/walk",
        },
        { do: "key", keys: "Enter" },
      ],
      changes: {
        loads: "1",
        chapter: "Set up the network",
        place: "the top",
        notice: [
          "can run commands and scripts on this computer (1 step)",
          "This is a downloaded copy. Runbooks deletes it when it quits.",
          SIGN,
        ],
        steps: ["setup Blocked, waits for trust, Run off"],
        focus: "nothing",
      },
    },
    {
      id: "folder-of-the-copy",
      why: "the folder link shows the copy's own file",
      do: [{ do: "click", on: FOLDER }],
      changes: { asked: ["show walk/runbook.mdx of a copy"], focus: "Open runbook folder" },
    },
  ],
}

export const trust: Entry<TrustLook> = {
  feature: "trust-runbook",
  holds: {
    "nothing-runs":
      "Until you agree, a step asked to run is refused, and no file preview is rendered. Agreeing runs and writes nothing.",
    "asks-while-untrusted":
      "The notice, and the line on each step, show while the runbook isn't trusted and instruction mode is off, and at no other time.",
    "only-you-agree":
      "A runbook is trusted by a press of the button alone. After a reload it stays trusted while it and the files its blocks name are as they were, and in a new session or launch if the box was ticked too.",
    "names-what-changed":
      "The notice names the files the engine found changed, and its box is empty each time it comes.",
    "in-reach":
      "Nothing covers the button, and no word stands outside the notice, or the notice outside the window. In light colours and in dark the notice shows the same things in the same places.",
    "never-in-passing": "The notice isn't drawn and taken away again.",
    "stays-put": "The page moves only when you move it.",
  },
  legs: [agrees, changes, comesBack],
}
