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
    | "link"
    | "menuitem"
    | "menuitemcheckbox"
    | "tab"
    | "textbox"
  readonly name: string
  /** The id of the step it is in, or none for the window's own. */
  readonly step?: string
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
  | { readonly do: "scroll"; readonly to: string }
  | { readonly do: "resize"; readonly width: number; readonly height: number }
  | { readonly do: "save"; readonly file: string; readonly as: string }
  | { readonly do: "move"; readonly file: string; readonly to: string }
  | { readonly do: "pick"; readonly file: string }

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
  /** Whether a fake GitHub serves acme/runbooks, with a runbook in its walk/. */
  readonly github?: true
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

const named = ({ name, step }: On) => `"${name}"${step === undefined ? "" : ` in step ${step}`}`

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
        : `hold ${each.keys} for ${each.repeats} repeats`
    case "release":
      return `let go of ${each.keys}`
    case "click":
      return `click ${named(each.on)}`
    case "focus":
      return `move the focus to ${named(each.on)}`
    case "type":
      return `type "${each.text}"${each.into === undefined ? "" : ` into ${named(each.into)}`}`
    case "scroll":
      return `scroll to ${each.to}`
    case "resize":
      return `make the window ${each.width} by ${each.height}`
    case "save":
      return `save ${each.file} as "${each.as}"`
    case "move":
      return `move ${each.file} to ${each.to}`
    case "pick":
      return `pick ${each.file} in the open dialog`
  }
}

export const inWords = ({ do: does }: Step<Seen>): string => does.map(words).join(", then ")
