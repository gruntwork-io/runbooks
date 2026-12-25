import type { Do, Leg } from "./entry.ts"
import type { ReloadLook } from "./reload.entry.ts"
import { draft, echoing, press, script, TO_ROLLBACK_PLAN } from "./reload.runbook.ts"

const AGREE = press("I trust this runbook")
const RELOAD: Do = { do: "menu", menu: "View", item: "Reload" }
const SMALL: Do = { do: "resize", width: 1024, height: 600 }
const saved = (as: string, file = "runbook.mdx"): Do => ({ do: "save", file, as })
const CHANGED = "Runbook changed: Reload, Dismiss"
const OLD_SCRIPT = script("tag, as opened")
const NEW_SCRIPT = script("tag, as edited")
const SCRIPT_CHANGE = [
  '-echo "tag, as opened" >> "$HOME/ran.txt"',
  '+echo "tag, as edited" >> "$HOME/ran.txt"',
]

const OPERATE = "Chapter 4 of 5 · Operate"
const RETIRE = "Chapter 5 of 5 · Retire"

const BLOCKED = ["outline: Blocked", "tag: Blocked", "restore: Blocked", "verify: Blocked"]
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
      changes: { loads: "2", notices: ["This runbook changed on disk (wait): Dismiss"] },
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
        notices: ["This runbook changed on disk (wait): Dismiss"],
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
        focus: "nothing",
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
        notices: ["This runbook changed on disk (wait): Dismiss"],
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
  ],
}

export const LEGS: ReadonlyArray<Leg<ReloadLook>> = [waits]
