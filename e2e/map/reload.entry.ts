import type { Entry } from "./entry.ts"
import { LEGS } from "./reload.legs.ts"
import { draft, press, script, TO_PLAN, TO_ROLLBACK_PLAN, typed } from "./reload.runbook.ts"

export interface ReloadLook {
  readonly [part: string]: string | boolean | ReadonlyArray<string>
  /** Each draft the page holds, by its name. */
  readonly drafts: ReadonlyArray<string>
  readonly loads: string
  /** Whose name the header shows, by the order the leg's sessions opened. It is 0 where none is open. */
  readonly session: string
  readonly chapter: string
  /** The heading or step just under the chapter bar, or which end of the page is in view. */
  readonly place: string
  readonly focus: string
  readonly notices: ReadonlyArray<string>
  /** What the engine says of the other open runbooks' own files, not their scripts, where one isn't as read. */
  readonly elsewhere: ReadonlyArray<string>
  readonly asksForTrust: boolean
  readonly steps: ReadonlyArray<string>
  /** The lines a script's change takes away and adds, as its step shows them. */
  readonly scriptChange: ReadonlyArray<string>
  /** What its open "View Source Code" holds, whole. */
  readonly source: string
  readonly ran: ReadonlyArray<string>
  readonly field: string
  readonly dialogs: string
}

export const reload: Entry<ReloadLook> = {
  feature: "reload",
  holds: {
    text: "The page shows the text the engine holds, and no other.",
    notice:
      "The one notice about the file says what it is beside the text shown: gone, held back, or changed. There is none while it is as shown, nor for a save that --watch takes.",
    drawn: "No notice was drawn that went again.",
    trust: "The page asks for trust when the text it shows isn't trusted, and at no other time.",
    runs: "Each step shows the status the engine gives it.",
    still:
      "What is on screen stays where it is unless the person, a step's own lines or a page load moves it.",
    box: "The notice is under the app's header and above Find's row and the page, whole in the window with its buttons, and a third of its height at most.",
  },
  legs: [
    {
      id: "reload-a",
      files: { "runbook.mdx": draft("first"), "tag.sh": script("tag, as opened") },
      texts: {
        "the first draft": draft("first"),
        "the second draft": draft("second"),
        "the new script": script("tag, as edited"),
      },
      from: {
        drafts: ["first"],
        loads: "0",
        session: "1",
        chapter: "Chapter 1 of 5 · Plan",
        place: "the top",
        focus: "nothing",
        notices: [],
        elsewhere: [],
        asksForTrust: true,
        steps: ["outline: Blocked", "tag: Blocked", "restore: Blocked", "verify: Blocked"],
        scriptChange: [],
        source: "",
        ran: [],
        field: "",
        dialogs: "0",
      },
      steps: [
        {
          id: "A0-open",
          why: "a runbook opens at its top, and asks for your trust",
          do: [{ do: "resize", width: 1024, height: 600 }],
          changes: {},
        },
        {
          id: "A0-trust",
          why: "you agree to the text you read",
          do: [press("I trust this runbook")],
          changes: {
            asksForTrust: false,
            focus: "an empty place",
            steps: ["outline: Idle", "tag: Idle", "restore: Idle", "verify: Idle"],
          },
        },
        {
          id: "A0-run",
          why: "a step you ran is done",
          do: [press("Run", "outline")],
          changes: {
            ran: ["outline"],
            steps: ["outline: Done", "tag: Idle", "restore: Idle", "verify: Idle"],
            place: "between",
            focus: "Run in step outline",
          },
        },
        {
          id: "A0-place",
          why: "you read on in a later chapter",
          do: TO_ROLLBACK_PLAN,
          changes: {
            chapter: "Chapter 4 of 5 · Operate",
            place: "Rollback plan",
            focus: "Chapter 4 of 5 · Operate",
          },
        },
        {
          id: "A1-reload",
          why: "View > Reload brings you back to the heading you were at",
          do: [{ do: "menu", menu: "View", item: "Reload" }],
          changes: { loads: "1", focus: "Rollback plan" },
        },
        {
          id: "A1-force-reload",
          why: "so does View > Force Reload, and nothing creeps down the page",
          do: [{ do: "menu", menu: "View", item: "Force Reload" }],
          changes: { loads: "2" },
        },
        {
          id: "A2-step",
          why: "you go to a step",
          do: [{ do: "click", on: { role: "link", name: "what to verify" } }],
          changes: { place: "step verify", focus: "step verify" },
        },
        {
          id: "A2-held-key",
          why: "a reload while Enter is down brings you back to the step",
          do: [
            { do: "hold", keys: "Enter", repeats: 0 },
            { do: "menu", menu: "View", item: "Reload" },
          ],
          changes: { loads: "3" },
        },
        {
          id: "A2-let-go",
          why: "Enter still down after the reload runs nothing on the step that has the focus, and leaves it there",
          do: [
            { do: "hold", keys: "Enter", repeats: 5 },
            { do: "release", keys: "Enter" },
          ],
          changes: {},
        },
        {
          id: "A2-tab",
          why: "and Tab goes on from it",
          do: [{ do: "key", keys: "Tab" }],
          changes: { focus: "Copy block ID in step verify" },
        },
        {
          id: "A2-open-again",
          why: "opening the runbook that is on screen keeps its session and your place",
          do: [
            { do: "pick", file: "runbook.mdx" },
            { do: "menu", menu: "File", item: "Open Runbook…" },
          ],
          changes: { dialogs: "1" },
        },
        {
          id: "A3-end",
          why: "you read to the end of the runbook",
          do: [press("Next chapter: Retire"), { do: "scroll", to: "The end" }],
          changes: {
            chapter: "Chapter 5 of 5 · Retire",
            place: "the end",
            focus: "Chapter 5 of 5 · Retire",
          },
        },
        {
          id: "A3-saved",
          why: "a save under you is told, and moves nothing",
          do: [{ do: "save", file: "runbook.mdx", as: "the second draft" }],
          changes: { notices: ["Runbook changed: Reload, Dismiss"] },
          still: true,
        },
        {
          id: "A3-undone",
          why: "the edit undone takes the notice away, and moves nothing",
          do: [{ do: "save", file: "runbook.mdx", as: "the first draft" }],
          changes: { notices: [] },
        },
        {
          id: "A4-script-saved",
          why: "a script saved under you shows in its step, and isn't taken; a new file with the runbook's own text says nothing",
          do: [
            { do: "save", file: "runbook.mdx", as: "the first draft", replacing: true },
            { do: "save", file: "tag.sh", as: "the new script" },
          ],
          changes: {
            scriptChange: [
              '-echo "tag, as opened" >> "$HOME/ran.txt"',
              '+echo "tag, as edited" >> "$HOME/ran.txt"',
            ],
          },
        },
        {
          id: "A4-run-old",
          why: "until you take it, the step runs the script you agreed to",
          do: [...TO_PLAN, press("Run", "tag")],
          changes: {
            chapter: "Chapter 1 of 5 · Plan",
            place: "between",
            focus: "Run in step tag",
            steps: ["outline: Done", "tag: Done", "restore: Idle", "verify: Idle"],
            ran: ["outline", "tag, as opened"],
          },
        },
        {
          id: "A4-take",
          why: "you take the new script",
          do: [press("Reload script", "tag")],
          changes: {
            scriptChange: [],
            steps: ["outline: Done", "tag: Idle", "restore: Idle", "verify: Idle"],
            focus: "The tag step in step tag",
          },
        },
        {
          id: "A4-run-new",
          why: "and it is what runs",
          do: [press("Run", "tag")],
          changes: {
            steps: ["outline: Done", "tag: Done", "restore: Idle", "verify: Idle"],
            ran: ["outline", "tag, as opened", "tag, as edited"],
            focus: "Run in step tag",
          },
        },
        {
          id: "A5-typing",
          why: "a save while you type eats no letter",
          do: [
            press("Next chapter: Build"),
            press("Previous chapter: Plan"),
            {
              do: "type",
              into: { role: "textbox", name: "Owner", step: "who" },
              text: "the launch ",
            },
            { do: "save", file: "runbook.mdx", as: "the second draft" },
            ...typed("team"),
          ],
          changes: {
            place: "the top",
            field: "the launch team",
            focus: "Owner in step who",
            notices: ["Runbook changed: Reload, Dismiss"],
          },
        },
        {
          id: "A5-typing-on",
          why: "nor does its notice take the focus from the field",
          do: typed("s"),
          changes: { field: "the launch teams" },
        },
        {
          id: "A6-place",
          why: "you go back to where you were, with the notice on screen",
          do: TO_ROLLBACK_PLAN,
          changes: {
            chapter: "Chapter 4 of 5 · Operate",
            place: "Rollback plan",
            focus: "Chapter 4 of 5 · Operate",
          },
        },
        {
          id: "A6-reload",
          why: "the notice's Reload brings the new text, and asks for your trust again",
          do: [press("Reload")],
          changes: {
            drafts: ["second"],
            loads: "4",
            place: "the top",
            focus: "nothing",
            notices: [],
            asksForTrust: true,
            steps: ["outline: Done", "tag: Done", "restore: Blocked", "verify: Blocked"],
          },
          still: true,
        },
        {
          id: "A6-reload-again",
          why: "a second reload before you trust it keeps your place too",
          do: [{ do: "menu", menu: "View", item: "Reload" }],
          changes: { loads: "5" },
        },
        {
          id: "A6-next-step",
          why: "Next step's key goes to the notice, since nothing runs before you trust it",
          do: [{ do: "key", keys: "ControlOrMeta+j" }],
          changes: { focus: "Trust this runbook" },
        },
        {
          id: "A6-trust",
          why: "trusting the new text with Enter held down brings you back to the heading",
          do: [
            { do: "key", keys: "Tab" },
            { do: "key", keys: "Tab" },
            { do: "hold", keys: "Enter", repeats: 1 },
          ],
          changes: {
            asksForTrust: false,
            place: "Rollback plan",
            focus: "Rollback plan",
            steps: ["outline: Done", "tag: Done", "restore: Idle", "verify: Idle"],
          },
        },
        {
          id: "A6-let-go",
          why: "and the key still down runs nothing there",
          do: [
            { do: "hold", keys: "Enter", repeats: 5 },
            { do: "release", keys: "Enter" },
            { do: "key", keys: "Tab" },
          ],
          changes: { focus: "what to verify" },
        },
      ],
    },
    ...LEGS,
  ],
}
