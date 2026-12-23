import { AlertTriangle, RefreshCw } from "lucide-react"
import { type ReactNode, useContext, useState } from "react"
import {
  type DocumentView,
  didYouMean,
  markedInvisible,
  markedOneLine,
  place,
  type ReloadHeld,
  type RunbookOnDisk,
  type SessionSummary,
} from "@runbooks/core/protocol"
import { type Said, StatusRegion } from "./announced.tsx"
import { BlockLink, PagesContext } from "./blockLink.tsx"
import {
  FollowingContext,
  useDocument,
  useEnded,
  useReloadHeld,
  useReloadsOnSave,
  useRunbookOnDisk,
  useUnwatched,
} from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { useShownFrames } from "./markdown.tsx"
import { WindowCommandsContext } from "./palette/windowCommands.ts"
import { ScriptText } from "./scriptText.tsx"
import { SessionNotice } from "./sessions/notices.tsx"

type Due =
  | { readonly _tag: "Gone"; readonly path: string }
  | { readonly _tag: "Held"; readonly held: ReloadHeld }
  | { readonly _tag: "Changed" }

/** The first that is true, with a key that stays the same until the person should see it again. */
function dueOf(
  onDisk: RunbookOnDisk | undefined,
  held: ReloadHeld | undefined,
): (Due & { readonly key: string }) | undefined {
  if (onDisk?._tag === "Gone") return { ...onDisk, key: onDisk._tag }
  if (held !== undefined)
    return {
      _tag: "Held",
      held,
      key: held._tag === "Running" ? held._tag : JSON.stringify([held, onDisk]),
    }
  return onDisk === undefined ? undefined : { _tag: onDisk._tag, key: onDisk.hash }
}

interface Words {
  /** What a screen reader calls the notice. */
  readonly region: string
  readonly title?: string
  readonly text: string
}

function wordsOf(due: Due, { path, remote }: SessionSummary, reloadsItself: boolean): Words {
  switch (due._tag) {
    case "Gone": {
      const title = "This runbook's file is gone"
      const gone = `${markedOneLine(due.path)} was moved or deleted. You're still seeing the version this window read.`
      const back =
        "To keep this session, put the file back in the same place, unchanged. If you close the session first, open it again with Switch Session."
      return { region: title, title, text: remote === true ? gone : `${gone} ${back}` }
    }
    case "Held":
      return { region: "This runbook changed on disk", text: heldText(due.held, reloadsItself) }
    case "Changed": {
      const title = "Runbook changed"
      const file = markedOneLine(path.split(/[\\/]/).at(-1) ?? path)
      return {
        region: title,
        title,
        text: `${file} was saved after this window read it. Reload to see the new version. You may be asked to trust it again, and steps that changed may start over.`,
      }
    }
  }
}

function heldText(held: ReloadHeld, reloadsItself: boolean): string {
  switch (held._tag) {
    case "Running":
      return held.blocks.length === 1
        ? "This runbook changed on disk. It reloads once this step stops running:"
        : "This runbook changed on disk. It reloads once these steps stop running:"
    case "Invalid": {
      const one = held.errors.length === 1
      const then = reloadsItself
        ? `It reloads once ${one ? "this is" : "these are"} fixed:`
        : `Fix ${one ? "this" : "these"}, then reload:`
      return `This runbook changed on disk, but the new version has ${one ? "an error" : "errors"}. You're still seeing the earlier version. ${then}`
    }
    case "Unreadable": {
      const why = markedInvisible(held.message)
      return `This runbook changed on disk, but it can't be read: ${why}${why.endsWith(".") ? "" : "."} You're still seeing the earlier version.`
    }
  }
}

/**
 * The one notice about the runbook's file, for the place above the page. What a screen reader hears
 * of it stands outside `children`, which a narrow window hides while Files shows.
 */
export function RunbookFileNotice({
  document,
  session,
  children,
}: {
  readonly document: DocumentView
  readonly session: SessionSummary
  readonly children: (notice: ReactNode) => ReactNode
}) {
  const { reloadRunbook } = useContext(FollowingContext)
  const onDisk = useRunbookOnDisk()
  const held = useReloadHeld()
  const ended = useEnded()
  const reloadsOnSave = useReloadsOnSave()
  const watching = useUnwatched() === undefined
  const reloadsItself = reloadsOnSave && watching
  const [dismissed, setDismissed] = useState<string>()
  const [said, setSaid] = useState<Said>()

  const due = ended === undefined ? dueOf(onDisk, held) : undefined
  if (dismissed !== undefined && dismissed !== due?.key) setDismissed(undefined)
  const shown = due?.key === dismissed ? undefined : due
  const words = shown && wordsOf(shown, session, reloadsItself)
  const says = words && [words.title, words.text].filter((part) => part !== undefined).join(". ")
  if (says !== said?.words) setSaid(says === undefined ? undefined : { words: says })

  const changed = shown?._tag === "Changed"
  const reloads =
    changed || (shown?._tag === "Held" && shown.held._tag !== "Running" && !reloadsItself)
  return (
    <>
      <StatusRegion said={said} />
      {children(
        shown === undefined || words === undefined ? undefined : (
          <SessionNotice
            key="file"
            of="file"
            tone={changed ? "info" : "warning"}
            icon={changed ? RefreshCw : AlertTriangle}
            region={words.region}
            className={held === undefined ? undefined : "reload-held"}
            title={words.title}
            text={words.text}
            action={
              reloads
                ? {
                    label: "Reload",
                    primary: changed,
                    run: () => {
                      ignoreHeldKey()
                      reloadRunbook()
                    },
                  }
                : undefined
            }
            onDismiss={() => {
              ignoreHeldKey()
              setDismissed(shown.key)
            }}
          >
            {shown._tag === "Held" ? (
              <HeldBy held={shown.held} document={document} runbook={session.path} />
            ) : null}
          </SessionNotice>
        ),
      )}
    </>
  )
}

function HeldBy({
  held,
  document: opened,
  runbook,
}: {
  readonly held: ReloadHeld
  readonly document: DocumentView
  readonly runbook: string
}) {
  const document = useDocument() ?? opened
  const onPage = useShownFrames(document)
  const commands = useContext(WindowCommandsContext)
  switch (held._tag) {
    case "Running":
      return (
        <PagesContext
          value={{
            show: (...to) => commands?.published.get().navigation?.showHidden(...to) ?? false,
          }}
        >
          <ul>
            {held.blocks.map((block) => (
              <li key={block}>
                <BlockLink block={block} onPage={onPage} />
              </li>
            ))}
          </ul>
        </PagesContext>
      )
    case "Invalid":
      return (
        <ul>
          {held.errors.map((error, index) => (
            <li key={index}>
              {`${place(error.location, runbook)}: `}
              <ScriptText text={error.message} />
              {didYouMean(error)}
            </li>
          ))}
        </ul>
      )
    case "Unreadable":
      return null
  }
}
