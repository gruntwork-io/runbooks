import { type ReactNode, useId, useState } from "react"
import { markedOneLine } from "@runbooks/core/document/invisible"
import { LIMITS, type ViewDataDecoded } from "@runbooks/core/protocol"
import { type DirPickerFolders, dirPickerShape, type FolderLevel } from "./shape.ts"

type Level = FolderLevel

export interface Listing {
  readonly path: string
  readonly levels: ReadonlyArray<Level>
}

export const listingOf = (
  viewData: ViewDataDecoded<DirPickerFolders> | undefined,
): Listing | undefined =>
  viewData?._tag === "Read" && viewData.data._tag === "Folders" ? viewData.data : undefined

const namesOf = (path: string): ReadonlyArray<string> =>
  path.split("/").filter((name) => name !== "")

function sharedLength(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  let shared = 0
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++
  return shared
}

export interface Pick {
  readonly path: string
  readonly over: ReadonlyArray<string | undefined>
}

export const pickOf = (
  path: string,
  folders: Listing | undefined,
  earlier: Pick | undefined,
): Pick => ({
  path,
  over: earlier === undefined ? [folders?.path] : [...earlier.over, earlier.path],
})

export const waiting = (pick: Pick, folders: Listing | undefined): boolean =>
  folders?.path !== pick.path && pick.over.includes(folders?.path)

export function shownOf(
  folders: Listing | undefined,
  pick: Pick | undefined,
): { readonly names: ReadonlyArray<string>; readonly levels: ReadonlyArray<Level> } {
  const listed = namesOf(folders?.path ?? "")
  const names = pick === undefined ? listed : namesOf(pick.path)
  return { names, levels: (folders?.levels ?? []).slice(0, sharedLength(listed, names) + 1) }
}

export const pickedPath = (names: ReadonlyArray<string>, index: number, name: string): string =>
  [...names.slice(0, index), ...(name === "" ? [] : [name])].join("/")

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
  locked = false,
}: {
  readonly props: typeof dirPickerShape.props.Type
  readonly markdown: { readonly pathLabelDescription?: ReactNode }
  readonly viewData?: ViewDataDecoded<DirPickerFolders>
  readonly act: (request: {
    readonly _tag: "SetValues"
    readonly values: { readonly path: string }
  }) => void
  readonly instructionMode?: boolean
  readonly locked?: boolean
}) {
  const id = useId()
  const folders = listingOf(viewData)
  const [pick, setPick] = useState<Pick>()
  // A held form may have refused the pick, and no listing would then come for it.
  if (pick !== undefined && (locked || !waiting(pick, folders))) setPick(undefined)
  const { names, levels } = shownOf(folders, pick)
  const labelOf = (index: number) => markedOneLine(props.dirLabels?.[index] ?? `Level ${index + 1}`)
  const choose = (index: number, name: string) => {
    if (locked) return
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
          locked={locked}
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

const truncatedNote = (listed: number): string =>
  listed === 0
    ? "None of its folders are listed: the folders above use up the names Runbooks lists. Type a path for one."
    : listed === 1
      ? "Only the first folder is listed: type a path for another."
      : `Only the first ${listed} folders are listed: type a path for another.`

function LevelView({
  id,
  level,
  label,
  picked,
  locked,
  choose,
}: {
  readonly id: string
  readonly level: Level
  readonly label: string
  readonly picked: string | undefined
  readonly locked: boolean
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
              aria-disabled={locked || undefined}
              onChange={(event) => choose(event.target.value)}
              className="rounded-md border border-input bg-card py-1.5 pl-2 text-sm text-foreground focus:border-ring focus:ring-2 focus:ring-ring focus:outline-none"
            >
              <option value="">{`Select ${label.toLowerCase()}...`}</option>
              {level.folders.map((name) => (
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

DirPickerView.shapes = [dirPickerShape] as const
