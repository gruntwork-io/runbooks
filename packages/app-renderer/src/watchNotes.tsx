import { AlertTriangle } from "lucide-react"
import { useContext, useId } from "react"
import {
  DOCS_URL,
  type DocumentView,
  didYouMean,
  place,
  type ReloadHeld,
  type ShellPlatform,
} from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { Announced } from "./announced.tsx"
import { BlockLink } from "./blockLink.tsx"
import {
  FollowingContext,
  useEnded,
  useNotSaved,
  useReloadHeld,
  useReloadsOnSave,
  useUnwatched,
} from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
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
        <section className="reload-held" aria-label="This runbook changed on disk">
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
  const reloadsOnSave = useReloadsOnSave()
  const watching = useUnwatched() === undefined
  const reloadsItself = reloadsOnSave && watching
  switch (held._tag) {
    case "Running": {
      return (
        <>
          <p>
            {held.blocks.length === 1
              ? "This runbook changed on disk. It reloads once this step stops running:"
              : "This runbook changed on disk. It reloads once these steps stop running:"}
          </p>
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
    case "Invalid": {
      const one = held.errors.length === 1
      const then = reloadsItself
        ? `It reloads once ${one ? "this is" : "these are"} fixed:`
        : `Fix ${one ? "this" : "these"}, then reload:`
      return (
        <>
          <p>
            {`This runbook changed on disk, but the new version has ${one ? "an error" : "errors"}. You're still seeing the earlier version. ${then}`}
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
          {reloadsItself ? null : <Reload />}
        </>
      )
    }
    case "Unreadable":
      return (
        <>
          <p>
            {"This runbook changed on disk, but it can't be read: "}
            <ScriptText text={held.message} />
            {`${held.message.endsWith(".") ? "" : "."} You're still seeing the earlier version.`}
          </p>
          {reloadsItself ? null : <Reload />}
        </>
      )
    default: {
      const unhandled: never = held
      throw new Error(`The page has no words for the held reload ${JSON.stringify(unhandled)}.`)
    }
  }
}

function Reload() {
  const { reloadRunbook } = useContext(FollowingContext)
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => {
        ignoreHeldKey()
        reloadRunbook()
      }}
    >
      Reload
    </Button>
  )
}
