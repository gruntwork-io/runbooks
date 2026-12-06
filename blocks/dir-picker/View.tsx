/**
 * DirPicker's view: today's cascading dropdowns, one for each level of
 * folders the engine listed for the block's path (its view data,
 * `DirPickerFolders`), labelled by `dirLabels`, or "Level N" past them.
 * Picking a folder sets the path to the folders picked above it and that
 * one, through `SetValues`: the engine lists the levels again for it, and
 * the form's Path box, which the frame draws below this view, shows it.
 * Picking a level's "Select ..." sets the path to the levels above it.
 * Until the engine lists the levels for a pick, the view shows the pick,
 * and no level below it.
 *
 * A level the engine could not list says why in its place, and so does a
 * listing the engine did not keep. Under the dropdowns, `pathLabel` and
 * `pathLabelDescription` caption the Path box, as today's label and
 * description of it. Before the session is trusted the engine lists no
 * folders, and the view says it lists them once the runbook is trusted;
 * in instruction mode, which asks for no trust, that they are listed only
 * in a session trusted before. While the first listing is under way, and
 * while the repository it waits for is not made, there are no folders,
 * and the view draws only the caption.
 *
 * It draws with today's classes (web/src/components/mdx/DirPicker), in
 * the theme's colours.
 */
import { type ReactNode, useId, useState } from "react"
import type { ViewPropsOf } from "@runbooks/blocks-core/registry"
import { markedOneLine } from "@runbooks/core/document/invisible"
import { LIMITS, type ViewDataDecoded } from "@runbooks/core/protocol"
import type { dirPicker, DirPickerFolders, FolderLevel } from "./block.ts"

type Props = ViewPropsOf<typeof dirPicker>
type Level = FolderLevel

/** The levels the engine listed for a path (`DirPickerFolders`' `Folders`). */
export interface Listing {
  readonly path: string
  readonly levels: ReadonlyArray<Level>
}

/** The levels the engine listed, when its view data holds them. */
export const listingOf = (
  viewData: ViewDataDecoded<DirPickerFolders> | undefined,
): Listing | undefined =>
  viewData?._tag === "Read" && viewData.data._tag === "Folders" ? viewData.data : undefined

/** A path's folders: its parts between `/`, as the engine follows them. */
const namesOf = (path: string): ReadonlyArray<string> =>
  path.split("/").filter((name) => name !== "")

/** How many folders `a` and `b` share from their start. */
function sharedLength(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  let shared = 0
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++
  return shared
}

/** What the person last picked, until the engine lists the levels for it. */
export interface Pick {
  readonly path: string
  /**
   * The listings it supersedes: the path the levels were listed for when
   * they picked, and, for a pick made while another waited, what that one
   * superseded and its own path.
   */
  readonly over: ReadonlyArray<string | undefined>
}

/**
 * The pick of `path`, made with the view's `folders` and the pick that
 * waits, if one does: a listing for that earlier pick, which may come
 * after this one is made, doesn't take this one's place.
 */
export const pickOf = (
  path: string,
  folders: Listing | undefined,
  earlier: Pick | undefined,
): Pick => ({
  path,
  over: earlier === undefined ? [folders?.path] : [...earlier.over, earlier.path],
})

/**
 * Whether `pick` still waits for its levels: no listing came since it, for
 * it or for a later path, as one the person typed. A listing for what it
 * supersedes is not one.
 */
export const waiting = (pick: Pick, folders: Listing | undefined): boolean =>
  folders?.path !== pick.path && pick.over.includes(folders?.path)

/**
 * What the view shows: the folders of the path, the pick's while it waits,
 * and the levels listed for the folders it shares with the listing's path,
 * each the folders in the one above it.
 */
export function shownOf(
  folders: Listing | undefined,
  pick: Pick | undefined,
): { readonly names: ReadonlyArray<string>; readonly levels: ReadonlyArray<Level> } {
  const listed = namesOf(folders?.path ?? "")
  const names = pick === undefined ? listed : namesOf(pick.path)
  return { names, levels: (folders?.levels ?? []).slice(0, sharedLength(listed, names) + 1) }
}

/** The path picking `name` at level `index` sets: the folders above it, and it, or none for "Select ...". */
export const pickedPath = (names: ReadonlyArray<string>, index: number, name: string): string =>
  [...names.slice(0, index), ...(name === "" ? [] : [name])].join("/")

/**
 * What the view says in place of the dropdowns, when the engine's view
 * data holds no levels to draw: before trust, or a listing it did not
 * keep. Nothing while the first listing is under way, or while there is
 * no repository yet.
 */
function NoLevels({
  viewData,
  instructionMode,
}: {
  readonly viewData: ViewDataDecoded<DirPickerFolders> | undefined
  readonly instructionMode: boolean
}) {
  const note = (text: string) => <p className="m-0 text-sm text-muted-foreground">{text}</p>
  const alert = (text: string) => (
    <p role="alert" className="m-0 text-sm text-destructive">
      {text}
    </p>
  )
  if (viewData === undefined)
    return note(
      instructionMode
        ? "Instruction mode lists folders only in a session you trusted before: type the path."
        : "Lists folders to pick from once you trust this runbook.",
    )
  switch (viewData._tag) {
    case "Waiting":
    case "Reading":
    case "Read":
      return null
    case "TooLarge":
      return alert("The folders are too many to list: type the path.")
    case "TookTooLong":
      return alert(
        `Listing the folders took over ${LIMITS.viewDataTimeLimitMillis / 1000} seconds, so it was stopped: type the path.`,
      )
    case "SessionFull":
      return alert(
        `The folders aren't listed: the runbook's other blocks hold all the data Runbooks keeps for them, ${LIMITS.maxSessionViewDataChars.toLocaleString("en-US")} characters. Type the path.`,
      )
    case "Unencodable":
      return alert("The folders could not be listed: type the path.")
    case "ReadFailed":
      return alert("Listing the folders failed, a fault in the block: type the path.")
    default: {
      const unhandled: never = viewData
      return unhandled
    }
  }
}

export function DirPickerView({
  props,
  markdown,
  viewData,
  act,
  instructionMode = false,
}: {
  readonly props: Props
  /** `pathLabelDescription` drawn as markdown, where the window has a tree of it. */
  readonly markdown: { readonly pathLabelDescription?: ReactNode }
  /** The folders as the engine last listed them (`ViewProps.viewData`). Absent before trust. */
  readonly viewData?: ViewDataDecoded<DirPickerFolders>
  /** Sets the block's path. */
  readonly act: (request: {
    readonly _tag: "SetValues"
    readonly values: { readonly path: string }
  }) => void
  /** Whether the window is in instruction mode: `ViewProps.instructionMode`. */
  readonly instructionMode?: boolean
}) {
  const id = useId()
  const folders = listingOf(viewData)
  const [pick, setPick] = useState<Pick>()
  // A listing for the pick, or for any later path, takes the pick's place.
  if (pick !== undefined && !waiting(pick, folders)) setPick(undefined)
  const { names, levels } = shownOf(folders, pick)
  const labelOf = (index: number) => markedOneLine(props.dirLabels?.[index] ?? `Level ${index + 1}`)
  const choose = (index: number, name: string) => {
    const path = pickedPath(names, index, name)
    setPick(pickOf(path, folders, pick))
    act({ _tag: "SetValues", values: { path } })
  }
  const caption = props.pathLabel !== undefined && props.pathLabel !== ""
  const described = props.pathLabelDescription !== undefined && props.pathLabelDescription !== ""
  return (
    <div className="mt-2 grid gap-2">
      <NoLevels viewData={viewData} instructionMode={instructionMode} />
      {levels.map((level, index) => (
        <LevelView
          key={index}
          id={`${id}-${index}`}
          level={level}
          label={labelOf(index)}
          picked={names[index]}
          choose={(name) => choose(index, name)}
        />
      ))}
      {caption || described ? (
        <div className="mt-3 border-t border-border pt-3">
          {caption ? (
            <p className="mt-0 mb-0.5 text-sm font-semibold text-foreground">
              {markedOneLine(props.pathLabel)}
            </p>
          ) : null}
          {described ? (
            <p className="mt-0 mb-1.5 text-xs text-muted-foreground">
              {markdown.pathLabelDescription ?? props.pathLabelDescription}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * What a level that holds more than it lists says under its dropdown: how
 * many it lists, or, for a level below names that took all the read lists,
 * that it lists none.
 */
const truncatedNote = (listed: number): string =>
  listed === 0
    ? "None of its folders are listed: the folders above use up the names Runbooks lists. Type a path for one."
    : listed === 1
      ? "Only the first folder is listed: type a path for another."
      : `Only the first ${listed} folders are listed: type a path for another.`

/** One level: its dropdown, with a note when it holds more than it lists, or why it could not be listed. */
function LevelView({
  id,
  level,
  label,
  picked,
  choose,
}: {
  readonly id: string
  readonly level: Level
  readonly label: string
  /** The folder the path names at this level, when it names one. */
  readonly picked: string | undefined
  readonly choose: (name: string) => void
}) {
  switch (level._tag) {
    case "Listed": {
      const selected = picked !== undefined && level.folders.includes(picked) ? picked : ""
      return (
        <div className="flex items-center gap-3">
          <label
            htmlFor={id}
            className="w-24 shrink-0 text-right text-sm font-medium text-foreground"
          >
            {label}
          </label>
          <div className="grid flex-1 gap-1">
            <select
              id={id}
              value={selected}
              onChange={(event) => choose(event.target.value)}
              className="rounded-md border border-input bg-card px-2 py-1.5 text-sm text-foreground focus:border-ring focus:ring-2 focus:ring-ring focus:outline-none"
            >
              <option value="">{`Select ${label.toLowerCase()}...`}</option>
              {level.folders.map((name) => (
                // Picked, it is the name as it is on disk; drawn, each character a reader doesn't see is marked.
                <option key={name} value={name}>
                  {markedOneLine(name)}
                </option>
              ))}
            </select>
            {level.truncated === true ? (
              <p className="m-0 text-sm text-muted-foreground">
                {truncatedNote(level.folders.length)}
              </p>
            ) : null}
          </div>
        </div>
      )
    }
    case "Unreadable":
    case "Outside":
      return (
        <p role="alert" className="m-0 text-sm text-destructive">
          {`${label}: ${level.message}`}
        </p>
      )
    default: {
      const unhandled: never = level
      return unhandled
    }
  }
}
