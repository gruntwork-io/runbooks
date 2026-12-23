import { Effect } from "effect"
import { AlertTriangle } from "lucide-react"
import {
  createContext,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  type DocumentBlock,
  type DocumentView,
  type TrustChanges,
  waitsForTrust,
} from "@runbooks/core/protocol"
import { type Ability, abilitiesOf, choicesAllow } from "./abilities.ts"
import {
  FollowingContext,
  useEnded,
  useInstructionMode,
  useShownViews,
  useTrust,
  useTrusting,
} from "./following.ts"
import { ignoreHeldKey } from "./heldKey.ts"
import { RunbookFileContext } from "./runbookFile.ts"
import { changeOver } from "./trust.ts"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

export const TRUST_TITLE = "Make sure you trust this runbook"

/** Whether the trust notice shows, for what stands beside it in the runbook. */
export const TrustAskedContext = createContext(false)

const andMore = (count: number) => `and ${count} more ${count === 1 ? "file" : "files"}`

/** Each changed path is drawn as the engine names it, marked and cut (`TrustChange.path`). */
function ChangedSince({ changes }: { readonly changes: TrustChanges }) {
  const list = useRef<HTMLUListElement>(null)
  const [scrolls, setScrolls] = useState(false)
  useLayoutEffect(() => {
    const box = list.current
    if (box === null) return
    const measure = () => setScrolls(box.scrollHeight > box.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [changes])
  if (changes._tag === "Unnamed")
    return (
      <div className="trust-since" role="status">
        <p>
          You chose to trust this runbook until it changed, and it has. Runbooks can't say which of
          its files changed.
        </p>
      </div>
    )
  return (
    <div className="trust-since" role="status">
      <p>You chose to trust this runbook until it changed, and it has:</p>
      <ul
        ref={list}
        aria-label="What changed since you trusted it"
        tabIndex={scrolls ? 0 : undefined}
      >
        {changes.files.map(({ path, change }, place) => (
          <li key={place}>
            <code>{path}</code> {change}
          </li>
        ))}
        {changes.more === 0 ? null : <li>{andMore(changes.more)}</li>}
      </ul>
    </div>
  )
}

/** What the trust notice is drawn from, while there is one. */
export function useTrustAsked(document: DocumentView) {
  const trust = useTrust()
  const trusting = useTrusting()
  const changed = changeOver(trusting, document)
  const instructionMode = useInstructionMode()
  const ended = useEnded()
  if (trust === undefined || trust.trusted || instructionMode || ended !== undefined)
    return undefined
  const blocks = changed?.blocks ?? document.blocks
  const configured = blocks.filter((block): block is Configured => block._tag === "Configured")
  if (!configured.some(waitsForTrust)) return undefined
  return { trust, trusting, changed, blocks, configured }
}

// One answer for every step, however many there are.
export function TrustAsked({
  document,
  children,
}: {
  readonly document: DocumentView
  readonly children: ReactNode
}) {
  const asked = useTrustAsked(document) !== undefined
  return <TrustAskedContext value={asked}>{children}</TrustAskedContext>
}

/** How many steps have an ability. No count when a block that isn't a step has it too. */
function Count({ steps, hidden, elsewhere }: Ability): ReactNode {
  if (elsewhere) return null
  const rest =
    hidden === 0
      ? ""
      : hidden < steps
        ? `, ${hidden} hidden for now`
        : steps === 1
          ? ", hidden for now"
          : ", all hidden for now"
  return (
    <>
      {" ("}
      <span className="trust-count">{steps === 1 ? "1 step" : `${steps} steps`}</span>
      {`${rest})`}
    </>
  )
}

/** A component of its own, so that why the folder did not open goes with the notice. */
function Advice({ remote }: { readonly remote: boolean }) {
  const show = useContext(RunbookFileContext)
  const [failed, setFailed] = useState<string | undefined>(undefined)
  const asking = useRef(false)
  return (
    <>
      <p>
        Trust it only if you trust its author and have reviewed its code. This window doesn't show
        everything a runbook can run or write, so read the runbook's own files too.
        {remote ? " This is a downloaded copy. Runbooks deletes it when it quits." : null}{" "}
        <button
          type="button"
          className="trust-link"
          onClick={() => {
            ignoreHeldKey()
            if (asking.current) return
            asking.current = true
            setFailed(undefined)
            Effect.runFork(
              Effect.flatMap(show, (why) =>
                Effect.sync(() => {
                  asking.current = false
                  setFailed(why)
                }),
              ),
            )
          }}
        >
          Open runbook folder
        </button>
      </p>
      {failed === undefined ? null : (
        <p className="trust-failed" role="alert">
          {failed}
        </p>
      )}
    </>
  )
}

export function TrustPrompt({
  document,
  remote,
}: {
  readonly document: DocumentView
  readonly remote: boolean
}) {
  const [remember, setRemember] = useState(false)
  const [shownOnce, setShownOnce] = useState(false)
  const asked = useTrustAsked(document)
  const shown = useShownViews()
  const following = useContext(FollowingContext)
  const note = useId()
  if (asked === undefined && remember) setRemember(false)
  if (asked !== undefined && !shownOnce) setShownOnce(true)
  // Where the notice was: what Tab reaches from here stood under it.
  if (asked === undefined) return shownOnce ? <div className="trust-after" tabIndex={-1} /> : null
  const { trust, trusting, changed, blocks, configured } = asked
  const { failed } = trusting
  const declaring = configured.filter(
    (block) => block.effects.length > 0 || choicesAllow(block).length > 0,
  )
  // A changed runbook's hidden steps aren't known until the window draws it.
  const listed = abilitiesOf(
    blocks,
    (index) => changed === undefined && shown?.get(index)?.hidden === true,
  )
  return (
    <section className="trust runbook-block" aria-label="Trust this runbook">
      <AlertTriangle />
      <div>
        <h2>{TRUST_TITLE}</h2>
        {changed === undefined ? null : (
          <p className="trust-changed" role="alert">
            This runbook changed since the window showed it, so nothing was trusted. This is what it
            holds now.
          </p>
        )}
        {changed !== undefined || trust.changed === undefined ? null : (
          <ChangedSince changes={trust.changed} />
        )}
        <p>
          A runbook can run any code on this computer, with your access. Until you trust this one,
          nothing in it runs.
        </p>
        {declaring.length === 0 ? (
          <p>None of its steps says that it changes this computer or uses the network.</p>
        ) : null}
        {listed.length === 0 ? null : (
          <div className="trust-can">
            {"If you trust it, its steps can: "}
            <ul aria-label="What trusting it allows">
              {listed.map((ability) => (
                <li key={ability.words}>
                  {ability.words}
                  <Count {...ability} />
                </li>
              ))}
            </ul>
          </div>
        )}
        <Advice remote={remote} />
        {failed === undefined ? null : (
          <p className="trust-failed" role="alert">
            {failed}
          </p>
        )}
        <div className="trust-do">
          <button
            type="button"
            className="trust-yes"
            onClick={(event) => {
              ignoreHeldKey()
              if (trusting.asking === true || event.detail > 1) return
              Effect.runFork(following.trust(remember && !remote))
            }}
          >
            I trust this runbook
          </button>
          {remote ? null : (
            <div className="trust-until">
              <label>
                <input
                  type="checkbox"
                  checked={remember}
                  aria-describedby={note}
                  onChange={(event) => setRemember(event.target.checked)}
                />
                <span>Trust this runbook until it changes, in all its sessions, new ones too.</span>
              </label>
              <p id={note}>If not ticked, only this session stays trusted, even after you quit.</p>
            </div>
          )}
        </div>
      </div>
    </section>
  )
}
