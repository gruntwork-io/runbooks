import type { Do, Leg } from "./entry.ts"
import type { ReloadLook } from "./reload.entry.ts"
import { draft, echoing, press, script, TO_ROLLBACK_PLAN } from "./reload.runbook.ts"

const AGREE = press("I trust this runbook")
const RELOAD: Do = { do: "menu", menu: "View", item: "Reload" }
const SMALL: Do = { do: "resize", width: 1024, height: 600 }
const saved = (as: string, file = "runbook.mdx"): Do => ({ do: "save", file, as })
const replaced = (as: string): Do => ({
  do: "save",
  file: "runbook.mdx",
  as,
  replacing: true,
})

const CHANGED = "Runbook changed: Reload, Dismiss"
const GONE = "This runbook's file is gone: Dismiss"

const OLD_SCRIPT = script("tag, as opened")
const NEW_SCRIPT = script("tag, as edited")
const SCRIPT_CHANGE = [
  '-echo "tag, as opened" >> "$HOME/ran.txt"',
  '+echo "tag, as edited" >> "$HOME/ran.txt"',
]

const TITLE = "Reloaded runbook"
const BUILD = "Chapter 2 of 5 · Build"
const SHIP = "Chapter 3 of 5 · Ship"
const OPERATE = "Chapter 4 of 5 · Operate"
const RETIRE = "Chapter 5 of 5 · Retire"

const BLOCKED = ["outline: Blocked", "tag: Blocked", "restore: Blocked", "verify: Blocked"]
const IDLE = ["outline: Idle", "tag: Idle", "restore: Idle", "verify: Idle"]

const FROM: ReloadLook = {
  drafts: ["first"],
  loads: "0",
  session: "1",
  chapter: "Chapter 1 of 5 · Plan",
  place: "the top",
  focus: "nothing",
  notices: [],
  elsewhere: [],
  asksForTrust: true,
  steps: BLOCKED,
  scriptChange: [],
  source: "",
  ran: [],
  field: "",
  dialogs: "0",
}

const WAIT_SCRIPT = `#!/bin/bash
for _ in $(seq 600); do
  [ -f "$HOME/ended" ] && mv "$HOME/ended" "$HOME/ended-before" && exit 0
  sleep 0.1
done
exit 1
`
const waiting = (name: string) =>
  draft(name, {
    under: [echoing("restore"), '<Command id="wait" title="The wait step" path="wait.sh" />'],
  })

const withWait = (others: string, wait: string) => [
  `outline: ${others}`,
  `tag: ${others}`,
  `restore: ${others}`,
  `wait: ${wait}`,
  `verify: ${others}`,
]

const waits: Leg<ReloadLook> = {
  id: "reload-waits",
  files: { "runbook.mdx": waiting("first"), "tag.sh": OLD_SCRIPT, "wait.sh": WAIT_SCRIPT },
  texts: {
    "the first draft": waiting("first"),
    "the second draft": waiting("second"),
    "the third draft": waiting("third"),
    "the fourth draft": waiting("fourth"),
    "the fifth draft": waiting("fifth"),
    "the new script": NEW_SCRIPT,
  },
  from: {
    ...FROM,
    steps: withWait("Blocked", "Blocked"),
  },
  steps: [
    {
      id: "agreed-until-it-changes",
      why: "you agree to this text until it changes, read on, and it is saved under you",
      do: [
        SMALL,
        {
          do: "click",
          on: { role: "checkbox", name: "Trust this runbook until it changes", more: true },
        },
        AGREE,
        ...TO_ROLLBACK_PLAN,
        saved("the second draft"),
      ],
      changes: {
        asksForTrust: false,
        steps: withWait("Idle", "Idle"),
        chapter: OPERATE,
        place: "Rollback plan",
        focus: OPERATE,
        notices: [CHANGED],
      },
    },
    {
      id: "view-reload",
      why: "View > Reload shows the new text, and asks for your trust in it",
      do: [RELOAD],
      changes: {
        drafts: ["second"],
        loads: "1",
        place: "the top",
        focus: "nothing",
        notices: [],
        asksForTrust: true,
        steps: withWait("Blocked", "Blocked"),
      },
    },
    {
      id: "agreed-from-below",
      why: "you scroll past the notice, and trusting it by the keyboard leaves you where you are",
      do: [
        { do: "focus", on: { role: "button", name: "I trust this runbook" } },
        { do: "wheel", to: "Rollback plan" },
        { do: "wheel", by: -40 },
        { do: "key", keys: "Enter" },
      ],
      changes: {
        asksForTrust: false,
        steps: withWait("Idle", "Idle"),
        place: "between",
        focus: "an empty place",
      },
    },
    {
      id: "saved-as-a-step-runs",
      why: "a save while a step runs is told like any other",
      do: [
        press("Run", "wait"),
        { do: "click", on: { role: "link", name: "what to verify" } },
        saved("the first draft"),
      ],
      changes: {
        steps: withWait("Idle", "Running"),
        place: "step verify",
        focus: "step verify",
        notices: [CHANGED],
      },
    },
    {
      id: "menu-reload",
      why: "a reload waits for the running step, says so, and keeps your place",
      do: [
        press("Menu"),
        { do: "focus", on: { role: "menuitem", name: "Reload", more: true } },
        { do: "key", keys: "Enter" },
      ],
      changes: { loads: "2", notices: ["This runbook changed on disk (The wait step): Dismiss"] },
    },
    {
      id: "step-ended",
      why: "the step ends, and the text you agreed to before shows, unasked, with nothing moved",
      do: [{ do: "end", step: "wait" }],
      changes: {
        drafts: ["first"],
        notices: [],
        steps: withWait("Idle", "Done"),
      },
    },
    {
      id: "at-the-end",
      why: "you read to the end while a step runs",
      do: [
        press("Run", "wait"),
        press("Next chapter: Retire"),
        { do: "scroll", to: "The end" },
        saved("the third draft"),
      ],
      changes: {
        steps: withWait("Idle", "Running"),
        chapter: RETIRE,
        place: "the end",
        focus: RETIRE,
        notices: [CHANGED],
      },
    },
    {
      id: "held-at-the-end",
      why: "a reload that waits comes back to the end",
      do: [press("Reload")],
      changes: {
        loads: "3",
        focus: "The end",
        notices: ["This runbook changed on disk (The wait step): Dismiss"],
      },
    },
    {
      id: "ended-at-the-end",
      why: "the last lines stay where they are as the notice goes and trust is asked for above",
      do: [
        { do: "wheel", by: 40 },
        { do: "end", step: "wait" },
      ],
      changes: {
        drafts: ["third"],
        notices: [],
        asksForTrust: true,
        steps: withWait("Blocked", "Done"),
      },
    },
    {
      id: "saved-again-as-it-runs",
      why: "you agree and go back, and it is saved while the step runs again",
      do: [
        AGREE,
        press("Previous chapter: Operate"),
        press("Run", "wait"),
        { do: "scroll", to: "Rollback plan" },
        saved("the fourth draft"),
      ],
      changes: {
        asksForTrust: false,
        steps: withWait("Idle", "Running"),
        chapter: OPERATE,
        place: "Rollback plan",
        focus: "Run in step wait",
        notices: [CHANGED],
      },
    },
    {
      id: "held-again",
      why: "the reload waits again",
      do: [{ do: "scroll", to: "Rollback plan" }, press("Reload")],
      changes: {
        loads: "4",
        focus: "Rollback plan",
        notices: ["This runbook changed on disk (The wait step): Dismiss"],
      },
    },
    {
      id: "read-on",
      why: "you scroll a little from the place it came back to, and it is saved again meanwhile",
      do: [{ do: "wheel", by: -40 }, saved("the fifth draft"), saved("the new script", "tag.sh")],
      changes: { place: "between", scriptChange: SCRIPT_CHANGE },
    },
    {
      id: "saved-meanwhile",
      why: "as the step ends, the later save is told in the notice's place, with nothing moved",
      do: [{ do: "end", step: "wait" }],
      changes: {
        drafts: ["fourth"],
        notices: [CHANGED],
        asksForTrust: true,
        steps: withWait("Blocked", "Done"),
      },
    },
    {
      id: "dismissed",
      why: "× takes the notice away, gives the focus to the heading in view, and moves nothing",
      do: [
        { do: "focus", on: { role: "button", name: "Dismiss" } },
        { do: "key", keys: "Enter" },
      ],
      changes: { notices: [] },
    },
    {
      id: "tab-on",
      why: "and Tab goes on from there",
      do: [{ do: "key", keys: "Tab" }],
      changes: { focus: "what to verify" },
    },
  ],
}

const UNKNOWN = Array.from({ length: 30 }, (_, at) => `<Unknown${at} />`)

const refused: Leg<ReloadLook> = {
  id: "reload-refused",
  files: { "runbook.mdx": draft("first"), "tag.sh": OLD_SCRIPT },
  texts: {
    "a draft with 30 errors": draft("broken", { after: UNKNOWN }),
    "the third draft": draft("third"),
    "the fourth draft": draft("fourth", {
      under: [
        `<Command id="restore" title="The restore step" command='echo "restore, as edited" >> "$HOME/ran.txt"' />`,
      ],
    }),
    "a draft with one error": draft("broken", { after: ["<Nope />"] }),
    "a draft with a mistake in a step": draft("fifth", {
      under: ['<Command id="restore" title="The restore step" />'],
    }),
    "the new script": NEW_SCRIPT,
  },
  from: FROM,
  steps: [
    {
      id: "saved-with-errors",
      why: "a save under you is told, whatever is in it",
      do: [SMALL, AGREE, ...TO_ROLLBACK_PLAN, saved("a draft with 30 errors")],
      changes: {
        asksForTrust: false,
        steps: IDLE,
        chapter: OPERATE,
        place: "Rollback plan",
        focus: OPERATE,
        notices: [CHANGED],
      },
    },
    {
      id: "refused",
      why: "a reload that finds errors keeps the text, your trust and your place, and lists them",
      do: [{ do: "scroll", to: "Rollback plan" }, press("Reload")],
      changes: {
        loads: "1",
        focus: "Rollback plan",
        notices: ["This runbook changed on disk (30, the first in view): Reload, Dismiss"],
      },
      still: true,
    },
    {
      id: "last-error",
      why: "the keyboard reaches the last error, with the buttons still in view",
      do: [
        { do: "focus", on: { role: "button", name: "Show contents" } },
        { do: "key", keys: "Tab" },
        { do: "key", keys: "End" },
      ],
      changes: {
        focus: "the notice's text",
        notices: ["This runbook changed on disk (30, the last in view): Reload, Dismiss"],
      },
    },
    {
      id: "mended",
      why: "a save that mends it is not taken by itself, and neither is a script's",
      do: [saved("the third draft"), saved("the new script", "tag.sh")],
      changes: { scriptChange: SCRIPT_CHANGE },
    },
    {
      id: "reloaded",
      why: "Reload takes both",
      do: [press("Reload")],
      changes: {
        drafts: ["third"],
        loads: "2",
        notices: [],
        scriptChange: [],
        place: "the top",
        focus: "nothing",
        asksForTrust: true,
        steps: BLOCKED,
      },
    },
    {
      id: "agreed-and-saved",
      why: "trusting it brings you back to the heading, two reloads later",
      do: [AGREE, saved("the fourth draft")],
      changes: {
        asksForTrust: false,
        steps: IDLE,
        place: "Rollback plan",
        focus: "Rollback plan",
        notices: [CHANGED],
      },
    },
    {
      id: "run-as-read",
      why: "a step runs the command you read, though the file has another by now",
      do: [{ do: "wheel", by: -40 }, press("Run", "restore")],
      changes: {
        steps: ["outline: Idle", "tag: Idle", "restore: Done", "verify: Idle"],
        ran: ["restore"],
        place: "between",
        focus: "Run in step restore",
      },
    },
    {
      id: "dismissed",
      why: "the keyboard goes from the contents to the notice, and × takes it away with nothing moved",
      do: [
        { do: "focus", on: { role: "button", name: "Show contents" } },
        { do: "key", keys: "Tab" },
        { do: "key", keys: "Tab" },
        { do: "key", keys: "Enter" },
      ],
      changes: { notices: [], focus: "Rollback plan" },
    },
    {
      id: "saved-again",
      why: "the next save is told again, by an editor that puts a new file in the old one's place",
      do: [replaced("a draft with one error")],
      changes: { notices: [CHANGED] },
    },
    {
      id: "refused-again",
      why: "one error is told with its line",
      do: [{ do: "wheel", to: "Rollback plan" }, press("Reload")],
      changes: {
        loads: "3",
        place: "Rollback plan",
        notices: ["This runbook changed on disk (Line 317): Reload, Dismiss"],
      },
    },
    {
      id: "undone",
      why: "the edit undone takes the errors away",
      do: [saved("the third draft")],
      changes: { notices: [] },
    },
    {
      id: "next-edit",
      why: "and the edit after it is told",
      do: [press("Previous chapter: Ship"), saved("a draft with a mistake in a step")],
      changes: { chapter: SHIP, place: SHIP, focus: SHIP, notices: [CHANGED] },
    },
    {
      id: "mistake-in-a-step",
      why: "a mistake in one step holds nothing back",
      do: [{ do: "menu", menu: "View", item: "Force Reload" }],
      changes: {
        drafts: ["fifth"],
        loads: "4",
        notices: [],
        place: "the top",
        focus: "nothing",
        asksForTrust: true,
        steps: ["outline: Blocked", "tag: Blocked", "restore: Misconfigured", "verify: Blocked"],
      },
    },
  ],
}

const moved: Leg<ReloadLook> = {
  id: "reload-moved",
  files: { "runbook.mdx": draft("first"), "tag.sh": OLD_SCRIPT },
  texts: {
    "the first draft": draft("first"),
    "the second draft": draft("second"),
    "a draft with the heading renamed": draft("renamed", { heading: "Undo plan" }),
    "a draft with three chapters": draft("shorter", { chapters: 3 }),
    "the new script": NEW_SCRIPT,
  },
  from: FROM,
  steps: [
    {
      id: "files-over",
      why: "a reload keeps Files over the runbook, and the runbook where it was",
      do: [
        SMALL,
        AGREE,
        ...TO_ROLLBACK_PLAN,
        press("Show files"),
        { do: "focus", on: { role: "button", name: "Back to runbook" } },
        RELOAD,
        press("Back to runbook"),
      ],
      changes: {
        asksForTrust: false,
        steps: IDLE,
        loads: "1",
        chapter: OPERATE,
        place: "Rollback plan",
        focus: "Show files",
      },
    },
    {
      id: "saved",
      why: "a save under you is told",
      do: [saved("the second draft")],
      changes: { notices: [CHANGED] },
    },
    {
      id: "find",
      why: "Find's row opens under the notice",
      do: [{ do: "menu", menu: "Edit", item: "Find in Runbook…" }],
      changes: { focus: "Find in runbook" },
    },
    {
      id: "find-wide",
      why: "and in a wide window",
      do: [{ do: "resize", width: 1280, height: 900 }],
      changes: {},
    },
    {
      id: "undone",
      why: "the edit undone takes the notice away",
      do: [{ do: "key", keys: "Escape" }, SMALL, replaced("the first draft")],
      changes: { notices: [], focus: "Show files" },
    },
    {
      id: "moved-away",
      why: "the folder above the runbook's moved away is told, and moves nothing",
      do: [{ do: "move", file: "..", to: "../../elsewhere" }],
      changes: { notices: [GONE] },
    },
    {
      id: "moved-back",
      why: "and moved back takes that away",
      do: [{ do: "move", file: "../../elsewhere", to: ".." }],
      changes: { notices: [] },
    },
    {
      id: "saved-after",
      why: "saves are still told after that",
      do: [saved("a draft with the heading renamed"), saved("the new script", "tag.sh")],
      changes: { notices: [CHANGED], scriptChange: SCRIPT_CHANGE },
    },
    {
      id: "reloaded",
      why: "the new text",
      do: [{ do: "scroll", to: "Rollback plan" }, press("Reload")],
      changes: {
        drafts: ["renamed"],
        loads: "2",
        notices: [],
        scriptChange: [],
        place: "the top",
        focus: "nothing",
        asksForTrust: true,
        steps: BLOCKED,
      },
    },
    {
      id: "heading-gone",
      why: "the heading you were at is gone, so trusting brings you to its chapter's start",
      do: [AGREE],
      changes: { asksForTrust: false, steps: IDLE, place: OPERATE, focus: OPERATE },
    },
    {
      id: "chapters-cut",
      why: "at the end",
      do: [
        press("Next chapter: Retire"),
        { do: "scroll", to: "The end" },
        saved("a draft with three chapters"),
      ],
      changes: { chapter: RETIRE, place: "the end", focus: RETIRE, notices: [CHANGED] },
    },
    {
      id: "reloaded-cut",
      why: "the chapter you were in is gone, so you are in the last one",
      do: [RELOAD],
      changes: {
        drafts: ["shorter"],
        loads: "3",
        chapter: "Chapter 3 of 3 · Ship",
        notices: [],
        place: "the top",
        focus: "nothing",
        asksForTrust: true,
        steps: ["outline: Blocked", "tag: Blocked"],
      },
    },
    {
      id: "chapter-gone",
      why: "and trusting brings you to its start",
      do: [AGREE],
      changes: {
        asksForTrust: false,
        steps: ["outline: Idle", "tag: Idle"],
        place: "Chapter 3 of 3 · Ship",
        focus: "Chapter 3 of 3 · Ship",
      },
    },
  ],
}

const other: Leg<ReloadLook> = {
  id: "reload-other",
  files: {
    "runbook.mdx": draft("first"),
    "tag.sh": OLD_SCRIPT,
    "other/runbook.mdx": draft("other", { under: [echoing("restore"), echoing("list")] }),
    "other/tag.sh": OLD_SCRIPT,
  },
  texts: { "the second draft": draft("second"), "the new script": NEW_SCRIPT },
  from: FROM,
  steps: [
    {
      id: "came-back",
      why: "a reload keeps your place",
      do: [SMALL, AGREE, press("Run", "outline"), ...TO_ROLLBACK_PLAN, RELOAD],
      changes: {
        asksForTrust: false,
        ran: ["outline"],
        steps: ["outline: Done", "tag: Idle", "restore: Idle", "verify: Idle"],
        loads: "1",
        chapter: OPERATE,
        place: "Rollback plan",
        focus: "Rollback plan",
      },
    },
    {
      id: "other-opened",
      why: "another runbook with the same headings opens at its start",
      do: [{ do: "open", file: "other/runbook.mdx" }],
      changes: {
        drafts: ["other"],
        loads: "2",
        session: "2",
        chapter: "Chapter 1 of 5 · Plan",
        place: "the top",
        focus: "nothing",
        asksForTrust: true,
        steps: [
          "outline: Blocked",
          "tag: Blocked",
          "restore: Blocked",
          "list: Blocked",
          "verify: Blocked",
        ],
      },
    },
    {
      id: "first-saved",
      why: "a save of the first runbook says nothing over the other, once the app has seen it, though a save of the other's script does",
      do: [
        AGREE,
        press("Run", "outline"),
        { do: "wheel", to: TITLE },
        saved("the second draft"),
        saved("the new script", "other/tag.sh"),
      ],
      changes: {
        elsewhere: ["Changed"],
        asksForTrust: false,
        steps: ["outline: Done", "tag: Idle", "restore: Idle", "list: Idle", "verify: Idle"],
        ran: ["outline", "outline"],
        place: "between",
        scriptChange: SCRIPT_CHANGE,
        focus: "Run in step outline",
      },
    },
    {
      id: "other-reloaded",
      why: "View > Reload takes the script and shows the runbook that is open, with its step still done",
      do: [RELOAD],
      changes: {
        loads: "3",
        place: "the top",
        scriptChange: [],
        asksForTrust: true,
        steps: [
          "outline: Done",
          "tag: Blocked",
          "restore: Blocked",
          "list: Blocked",
          "verify: Blocked",
        ],
        focus: "nothing",
      },
    },
    {
      id: "back",
      why: "back in the first, the save is told, and you are at your next step",
      do: [
        { do: "menu", menu: "File", item: "Switch Session…" },
        { do: "click", on: { role: "button", name: "1 of 5 steps done", more: true } },
      ],
      changes: {
        drafts: ["first"],
        session: "1",
        chapter: "Chapter 1 of 5 · Plan",
        place: "between",
        focus: "step who",
        notices: [CHANGED],
        elsewhere: [],
        asksForTrust: false,
        steps: ["outline: Done", "tag: Idle", "restore: Idle", "verify: Idle"],
      },
    },
    {
      id: "closed",
      why: "you go to the heading and close the runbook",
      do: [...TO_ROLLBACK_PLAN, { do: "menu", menu: "File", item: "Close Runbook" }],
      changes: {
        drafts: [],
        loads: "4",
        session: "0",
        chapter: "none",
        place: "the top",
        focus: "nothing",
        notices: [],
        steps: [],
      },
    },
    {
      id: "opened-again",
      why: "opened again it starts at chapter 1",
      do: [
        { do: "pick", file: "runbook.mdx" },
        { do: "menu", menu: "File", item: "Open Runbook…" },
      ],
      changes: {
        drafts: ["second"],
        loads: "5",
        session: "1",
        chapter: "Chapter 1 of 5 · Plan",
        notices: [
          "Resumed session … (The runbook changed, so this step starts over): Start new session, Dismiss",
        ],
        steps: BLOCKED,
        asksForTrust: true,
        dialogs: "1",
      },
    },
  ],
}

const RESUMED = "Resumed session … (The runbook changed since then.): Start new session, Dismiss"

const watching = (name: string, more = {}) =>
  draft(name, { under: [echoing("restore"), "## What to watch"], ...more })

const watched: Leg<ReloadLook> = {
  id: "reload-watch",
  files: { "runbook.mdx": watching("first"), "tag.sh": OLD_SCRIPT },
  flags: ["--watch"],
  texts: {
    "the second draft": watching("second"),
    "the third draft, with no script": watching("third", { tag: "" }),
    "a draft with one error": watching("broken", { tag: "", after: ["<Nope />"] }),
    "the fourth draft": watching("fourth", { tag: "" }),
    "the new script": NEW_SCRIPT,
  },
  from: FROM,
  steps: [
    {
      id: "agreed",
      why: "you read on",
      do: [SMALL, AGREE, ...TO_ROLLBACK_PLAN],
      changes: {
        asksForTrust: false,
        steps: IDLE,
        chapter: OPERATE,
        place: "Rollback plan",
        focus: OPERATE,
      },
    },
    {
      id: "saved",
      why: "with --watch a save shows by itself, still trusted, with nothing said and nothing moved",
      do: [saved("the second draft")],
      changes: { drafts: ["second"] },
    },
    {
      id: "view-reload",
      why: "a reload after that comes back to where you went since",
      do: [{ do: "wheel", to: "What to watch" }, RELOAD],
      changes: { loads: "1", place: "What to watch", focus: "What to watch" },
    },
    {
      id: "script-saved",
      why: "a saved script is told in its step, and the source you have open stays as it was",
      do: [
        press("Previous chapter: Ship"),
        press("Previous chapter: Build"),
        press("Previous chapter: Plan"),
        press("View Source Code", "tag"),
        saved("the new script", "tag.sh"),
      ],
      changes: {
        chapter: "Chapter 1 of 5 · Plan",
        place: "between",
        focus: "View Source Code in step tag",
        source: OLD_SCRIPT,
        scriptChange: SCRIPT_CHANGE,
      },
    },
    {
      id: "saved-unchanged",
      why: "a save of the runbook takes the script, though its own text is the same",
      do: [saved("the second draft")],
      changes: { scriptChange: [], source: NEW_SCRIPT },
    },
    {
      id: "new-script-runs",
      why: "and that is what runs",
      do: [press("Run", "tag")],
      changes: {
        focus: "Run in step tag",
        steps: ["outline: Idle", "tag: Done", "restore: Idle", "verify: Idle"],
        ran: ["tag, as edited"],
      },
    },
    {
      id: "resumed",
      why: "its session opened again from the start screen asks you to trust what it had taken",
      do: [
        { do: "menu", menu: "File", item: "Close Runbook" },
        { do: "click", on: { role: "button", name: TITLE, more: true } },
      ],
      changes: {
        loads: "2",
        place: "the top",
        source: "",
        notices: [RESUMED],
        asksForTrust: true,
        steps: ["outline: Blocked", "tag: Done", "restore: Blocked", "verify: Blocked"],
        focus: "nothing",
      },
    },
    {
      id: "agreed-again",
      why: "you agree, and are at your next step",
      do: [AGREE],
      changes: {
        asksForTrust: false,
        place: "between",
        focus: "step who",
        notices: [
          "Resumed at your next step (The runbook changed since then.): Start new session, Dismiss",
        ],
        steps: ["outline: Idle", "tag: Done", "restore: Idle", "verify: Idle"],
      },
    },
    {
      id: "saved-after",
      why: "and a save still shows by itself",
      do: [press("Next chapter: Build"), saved("the third draft, with no script")],
      changes: {
        drafts: ["third"],
        chapter: BUILD,
        place: BUILD,
        focus: BUILD,
        notices: [],
        steps: ["outline: Idle", "restore: Idle", "verify: Idle"],
      },
    },
    {
      id: "saved-with-an-error",
      why: "an error is told with no button, since the next save reloads by itself",
      do: [saved("a draft with one error")],
      changes: { notices: ["This runbook changed on disk (Line 319): Dismiss"] },
    },
    {
      id: "moved-away",
      why: "the runbook's folder moved away is told instead",
      do: [{ do: "move", file: ".", to: "../elsewhere" }],
      changes: { notices: [GONE] },
    },
    {
      id: "mended-and-back",
      why: "mended and moved back, it shows by itself",
      do: [
        saved("the fourth draft", "../elsewhere/runbook.mdx"),
        { do: "move", file: "../elsewhere", to: "." },
      ],
      changes: { drafts: ["fourth"], notices: [] },
    },
  ],
}

export const LEGS: ReadonlyArray<Leg<ReloadLook>> = [waits, refused, moved, other, watched]
