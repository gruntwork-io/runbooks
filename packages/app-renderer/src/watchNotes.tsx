/**
 * What the page says above the runbook's box of the session's saving and
 * of the runbook on disk: that the session is not saved, and why
 * (`SessionView.notSaved`), that the session stopped watching the runbook
 * (`SessionView.unwatched`), and why the session holds back a reload of it
 * (`SessionView.reloadHeld`):
 *
 * - the blocks the reload waits for, each linked to its frame as a
 *   block's waits are (`BlockLink`);
 * - the saved runbook's errors, each with its file and line, as a
 *   misconfigured block's are (`place`);
 * - why the saved runbook could not be read.
 *
 * Each shows as the session's events say, and the held reload and the
 * unsaved session go when one clears them. None shows once the window
 * stopped following the session, since nothing reloads or saves then. The
 * words are plain: the old app held no reload back, and its watch-mode spec
 * says nothing of either.
 * Each message is the system's or the runbook's words, so each invisible
 * character in one is marked where it is (`ScriptText`).
 */
import { type DocumentView, didYouMean, place, type ReloadHeld } from "@runbooks/core/protocol"
import { BlockLink } from "./blockLink.tsx"
import { useEnded, useNotSaved, useReloadHeld, useUnwatched } from "./following.ts"
import { useShownFrames } from "./markdown.tsx"
import { ScriptText } from "./scriptText.tsx"

export function WatchNotes({
  document,
  runbook,
}: {
  /** The runbook the page draws. */
  readonly document: DocumentView
  /** The runbook file, which the saved runbook's errors are located in. */
  readonly runbook: string
}) {
  const held = useReloadHeld()
  const unwatched = useUnwatched()
  const notSaved = useNotSaved()
  const ended = useEnded()
  if (ended !== undefined) return null
  return (
    <>
      {notSaved === undefined ? null : (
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
