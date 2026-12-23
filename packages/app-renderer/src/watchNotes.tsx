import { AlertTriangle } from "lucide-react"
import { useId } from "react"
import { DOCS_URL, type ShellPlatform } from "@runbooks/core/protocol"
import { Announced } from "./announced.tsx"
import { useEnded, useNotSaved, useUnwatched } from "./following.ts"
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

export function WatchNotes() {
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
    </>
  )
}
