import { AlertTriangle } from "lucide-react"
import { useId } from "react"
import {
  DOCS_URL,
  type DocumentView,
  didYouMean,
  place,
  type ReloadHeld,
  type ShellPlatform,
} from "@runbooks/core/protocol"
import { Announced } from "./announced.tsx"
import { BlockLink } from "./blockLink.tsx"
import { useEnded, useNotSaved, useReloadHeld, useUnwatched } from "./following.ts"
import { useShownFrames } from "./markdown.tsx"
import { ScriptText } from "./scriptText.tsx"
import { hostPlatform } from "./system/pathCopying.ts"

const TITLE = "Your progress isn't being saved"
const TEXT =
  "Runbooks will forget what you do here when you close this runbook, switch sessions or quit. The session's files are kept."

const REMEDY: Readonly<Record<ShellPlatform, string | undefined>> = {
  darwin:
    "To save your progress from the next start on, quit Runbooks, open it again, and allow it when macOS asks about your keychain.",
  linux:
    "To save your progress from the next start on, set up or unlock a system keyring, such as GNOME Keyring or KWallet, then start Runbooks again.",
  win32: undefined,
}

export function UnsavedNote({ platform = hostPlatform() }: { readonly platform?: ShellPlatform }) {
  const title = useId()
  const remedy = REMEDY[platform]
  return (
    <section className="unsaved" aria-labelledby={title}>
      <AlertTriangle aria-hidden />
      <div>
        <h2 id={title}>{TITLE}</h2>
        <p>{TEXT}</p>
        <p>
          {remedy === undefined ? null : `${remedy} `}
          <a href={`${DOCS_URL}commands/sessions/#when-progress-isnt-saved`}>
            Why progress isn't saved
          </a>
        </p>
      </div>
      <Announced>{`${TITLE}. ${TEXT}`}</Announced>
    </section>
  )
}

export function WatchNotes({
  document,
  runbook,
}: {
  readonly document: DocumentView
  readonly runbook: string
}) {
  const held = useReloadHeld()
  const unwatched = useUnwatched()
  const notSaved = useNotSaved()
  const ended = useEnded()
  if (ended !== undefined) return null
  return (
    <>
      {notSaved === undefined ? null : notSaved.unencrypted ? (
        <UnsavedNote />
      ) : (
        <p role="status" className="not-saved">
          <ScriptText text={notSaved.message} />
        </p>
      )}
      {unwatched === undefined ? null : (
        <p className="unwatched">
          <ScriptText text={unwatched.message} />
        </p>
      )}
      {held === undefined ? null : (
        <section className="reload-held" aria-label="Reload held back">
          <Held held={held} document={document} runbook={runbook} />
        </section>
      )}
    </>
  )
}

function Held({
  held,
  document,
  runbook,
}: {
  readonly held: ReloadHeld
  readonly document: DocumentView
  readonly runbook: string
}) {
  const onPage = useShownFrames(document)
  switch (held._tag) {
    case "Running": {
      return (
        <>
          <p>This runbook changed on disk. It reloads once these blocks stop running:</p>
          <ul>
            {held.blocks.map((block) => (
              <li key={block}>
                <BlockLink block={block} onPage={onPage} />
              </li>
            ))}
          </ul>
        </>
      )
    }
    case "Invalid":
      return (
        <>
          <p>
            This runbook changed on disk, but the saved runbook has errors, so this is still the
            runbook as it was. It reloads once they are fixed:
          </p>
          <ul>
            {held.errors.map((error, index) => (
              <li key={index}>
                {`${place(error.location, runbook)}: `}
                <ScriptText text={error.message} />
                {didYouMean(error)}
              </li>
            ))}
          </ul>
        </>
      )
    case "Unreadable":
      return (
        <p>
          {
            "This runbook changed on disk, but the saved runbook could not be read, so this is still the runbook as it was: "
          }
          <ScriptText text={held.message} />
        </p>
      )
    default: {
      const unhandled: never = held
      throw new Error(`The page has no words for the held reload ${JSON.stringify(unhandled)}.`)
    }
  }
}
