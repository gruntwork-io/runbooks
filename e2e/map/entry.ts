import type { FEATURES } from "./features.ts"

type Areas = typeof FEATURES
type Rows = {
  [A in keyof Areas]: { [Id in keyof Areas[A]]: [Id, Areas[A][Id]] }[keyof Areas[A]]
}[keyof Areas]
export type FeatureId = Rows[0]
type Ways = Extract<Rows[1], { readonly ways: ReadonlyArray<string> }>["ways"][number]
/** An item the feature list names, which its test holds to the app's menus. */
type MenuItem = Ways extends infer Way ? (Way extends `menu: ${infer Item}` ? Item : never) : never

export interface On {
  readonly role:
    | "button"
    | "checkbox"
    | "combobox"
    | "link"
    | "menuitem"
    | "menuitemcheckbox"
    | "menuitemradio"
    | "option"
    | "separator"
    | "tab"
    | "textbox"
    | "treeitem"
  readonly name: string
  /** Its name goes on, with what differs by run or by system. */
  readonly more?: true
  /** The id of the step it is in, or none for the window's own. */
  readonly step?: string
  /** The number of the session whose row it is in: its id and name differ by run. */
  readonly session?: string
}

/** What a person does. The words a reader sees are made from it, so they can't differ from what runs. */
export type Do =
  | { readonly do: "launch"; readonly flags?: ReadonlyArray<"--watch"> }
  | { readonly do: "quit" }
  | {
      readonly do: "menu"
      readonly menu: "File" | "Edit" | "View"
      readonly item: MenuItem
      /** Once, if not given. */
      readonly times?: number
    }
  | { readonly do: "key"; readonly keys: string }
  /** Stays down, over the steps after it too, until `release`. */
  | { readonly do: "hold"; readonly keys: string; readonly repeats: number }
  | { readonly do: "release"; readonly keys: string }
  | { readonly do: "click"; readonly on: On }
  /** Gives it the focus and presses nothing. */
  | { readonly do: "focus"; readonly on: On }
  /** Into what has the focus, if not said. */
  | { readonly do: "type"; readonly into?: On; readonly text: string }
  /** To a heading, or with `line` to a text that is none. */
  | { readonly do: "scroll"; readonly to: string; readonly line?: true }
  /** As a hand does, which ends the app's hold on the place a reload came back to. */
  | { readonly do: "wheel"; readonly to: string }
  | { readonly do: "wheel"; readonly by: number }
  | { readonly do: "resize"; readonly width: number; readonly height: number }
  /** Its window opens so large, where the last one stood. */
  | { readonly do: "restart"; readonly width: number; readonly height: number }
  | { readonly do: "zoom" }
  | { readonly do: "save"; readonly file: string; readonly as: string; readonly replacing?: true }
  | { readonly do: "move"; readonly file: string; readonly to: string }
  | { readonly do: "pick"; readonly file: string }
  /** By the file manager. */
  | { readonly do: "open"; readonly file: string }
  /** Of a step whose script waits for the file `ended` in the app's home. */
  | { readonly do: "end"; readonly step: string }

/** A look is text, so that a record of it can be compared. */
export type Seen = Readonly<Record<string, string | boolean | ReadonlyArray<string>>>

export interface Step<Look extends Seen> {
  readonly id: string
  /** What a person would miss if this broke. */
  readonly why: string
  readonly do: ReadonlyArray<Do>
  /** What of the look changes. All it doesn't name must be as it was. */
  readonly changes: Partial<Look>
  readonly still?: true
}

export interface Leg<Look extends Seen> {
  readonly id: string
  /** The runbook's files, by path, as the leg finds them. */
  readonly files: Readonly<Record<string, string>>
  readonly flags?: ReadonlyArray<"--watch">
  /** Whether a fake GitHub serves acme/runbooks, with a runbook in its walk/. */
  readonly github?: true
  /** Variables the app gets beside those of every walk, and in place of one of the same name. */
  readonly environment?: Readonly<Record<string, string>>
  /** The other texts a step saves, by the name `as` gives. */
  readonly texts: Readonly<Record<string, string>>
  readonly from: Look
  readonly steps: ReadonlyArray<Step<Look>>
}

export interface Entry<Look extends Seen> {
  readonly feature: FeatureId
  /** What must hold after every step, by the name a failure gives. */
  readonly holds: Readonly<Record<string, string>>
  readonly legs: ReadonlyArray<Leg<Look>>
}

const named = ({ name, more, step, session }: On) =>
  `"${name}${more === undefined ? "" : "…"}"${step === undefined ? "" : ` in step ${step}`}${session === undefined ? "" : ` in the row of session ${session}`}`

/** A file by its path from the runbook's folder. */
const placed = (file: string) =>
  ({ ".": "the runbook's folder", "..": "the folder above the runbook's" })[file] ?? file

function words(each: Do): string {
  switch (each.do) {
    case "launch":
      return `open the runbook${(each.flags ?? []).map((flag) => ` with ${flag}`).join("")}`
    case "quit":
      return "quit the app"
    case "menu":
      return `choose ${each.menu} > ${each.item}${each.times === undefined ? "" : ` ${each.times} times`}`
    case "key":
      return `press ${each.keys}`
    case "hold":
      return each.repeats === 0
        ? `press and keep down ${each.keys}`
        : `hold ${each.keys} for ${each.repeats} repeat${each.repeats === 1 ? "" : "s"}`
    case "release":
      return `let go of ${each.keys}`
    case "click":
      return `click ${named(each.on)}`
    case "focus":
      return `move the focus to ${named(each.on)}`
    case "type":
      return `type "${each.text}"${each.into === undefined ? "" : ` into ${named(each.into)}`}`
    case "scroll":
      return `scroll to ${each.line === undefined ? "" : "the line "}${each.to}`
    case "wheel":
      return "to" in each ? `turn the wheel to ${each.to}` : `turn the wheel by ${each.by}`
    case "resize":
      return `make the window ${each.width} by ${each.height}`
    case "restart":
      return `quit the app, then open it with no runbook named, its window ${each.width} by ${each.height}`
    case "zoom":
      return "make everything twice as large"
    case "save":
      return `save ${each.file} as "${each.as}"${each.replacing === undefined ? "" : ", by putting a new file in its place"}`
    case "move":
      return `move ${placed(each.file)} to ${placed(each.to)}`
    case "pick":
      return `pick ${each.file} in the open dialog`
    case "open":
      return `open ${each.file} from the file manager`
    case "end":
      return `let step ${each.step} end`
  }
}

export const inWords = ({ do: does }: Step<Seen>): string => does.map(words).join(", then ")
