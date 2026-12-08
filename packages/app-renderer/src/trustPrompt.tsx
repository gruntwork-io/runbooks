/**
 * The trust prompt. While the session is untrusted it says what trusting it
 * allows, each effect in plain words: a row for each set of things a tag of
 * block may do, naming every tag that may do just those, and no block's id
 * or title.
 * Its button asks the engine to trust the session (`Following.trust`), and
 * it goes once the session's events say the session is trusted. Its
 * heading, first line and button are the old app's banner's. Below the
 * button, where the old app had "Don't show me this again", a checkbox,
 * unchecked each time the prompt shows, trusts the runbook until it
 * changes: each session that opens on it as it is now is trusted at once.
 * When the person chose that and the runbook changed since, the prompt
 * says so and names each file that changed (`TrustState.changed`).
 *
 * It shows nothing:
 *
 * - before the window has read the session's trust, and once it is trusted;
 * - in instruction mode, where nothing runs: trusting would let the engine
 *   detect credentials, which runs their providers;
 * - once the window stopped following the session, since a trust given then
 *   would never show;
 * - for a runbook with no block that waits for trust, as one of display
 *   blocks only, none of which reads view data.
 *
 * A block that reads view data (`DocumentBlock.viewDataDoes`) waits for
 * trust, a display one too: the engine reads it only once trusted, as
 * TemplateInline's file rendered or DirPicker's folders listed. The prompt
 * lists its tag with what it may do, what its read does among them. What a
 * choice of a task's question does beyond its block
 * (`DocumentBlock.choiceEffects`) is listed with the choice's label: "push
 * changes to remote repositories if you choose Create default branch".
 *
 * It lists the blocks of the runbook the page draws, and its button trusts
 * that runbook's hash (`DocumentView.hash`). Once the engine said the
 * runbook changed since the page drew it, the prompt says so and lists what
 * the runbook holds now in place of the page's blocks, and its button
 * trusts that, until the page draws another runbook (`changeOver`).
 */
import { Effect } from "effect"
import { AlertTriangle } from "lucide-react"
import { Fragment, useContext, useLayoutEffect, useRef, useState } from "react"
import {
  type DocumentBlock,
  type DocumentView,
  MachineEffect,
  type TrustChanges,
} from "@runbooks/core/protocol"
import { viewDataDoesOf } from "./byClass.ts"
import {
  FollowingContext,
  useEnded,
  useInstructionMode,
  useTrust,
  useTrusting,
} from "./following.ts"
import { changeOver } from "./trust.ts"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

/** What `effect` lets a block do, after "may". */
function allows(effect: MachineEffect): string {
  switch (effect) {
    case "process":
      return "run commands and scripts on this computer"
    case "files":
      return "create and change files"
    case "repository":
      return "clone and change git repositories"
    case "network":
      return "connect over the network"
    case "push":
      return "push changes to remote repositories"
    case "browser":
      return "open your web browser"
    default: {
      const unhandled: never = effect
      throw new Error(`The trust prompt has no words for the effect ${String(unhandled)}.`)
    }
  }
}

/** What `block`'s question's choices let it do beyond its effects, each after "may" (`allows`). */
function choicesAllow(block: Configured): ReadonlyArray<string> {
  switch (block.class) {
    case "task":
      return (block.choiceEffects ?? []).flatMap(({ label, effects }) =>
        effects.map((effect) => `${allows(effect)} if you choose ${label}`),
      )
    case "display":
    case "form":
    case "credential":
      return []
    default: {
      const unhandled: never = block
      throw new Error(`The trust prompt has no reading of ${JSON.stringify(unhandled)}.`)
    }
  }
}

/**
 * Whether `block` waits for trust: every class with a lifecycle does, and a
 * block that reads view data, which the engine reads only then.
 */
function waitsForTrust(block: Configured): boolean {
  switch (block.class) {
    case "form":
    case "task":
    case "credential":
      return true
    case "display":
      return block.viewDataDoes !== undefined
    default: {
      const unhandled: never = block
      throw new Error(`The trust prompt has no reading of ${JSON.stringify(unhandled)}.`)
    }
  }
}

/** The tags that trusting lets do one same set of things, and those things, after "may": a row of the prompt. */
interface Allowed {
  readonly tags: ReadonlyArray<string>
  readonly phrases: ReadonlyArray<string>
}

/**
 * What trusting lets the blocks of `blocks` do, a row for each set of
 * things. A tag may do what any configured block of it may: blocks of one
 * tag can differ, as a chooser's props pick its class (TemplateInline's
 * `generateFile` adds "create and change files"). A tag that may do nothing
 * has no row. Tags that may do the same set share a row, which names them
 * in the order each first appears in the runbook, by its first block,
 * whatever that block does, and the rows follow the first appearance of any
 * of their tags. A row's words are its effects in the order `MachineEffect`
 * defines them, then its reads of view data and what its choices do
 * (`choicesAllow`), sorted, so the order blocks list them in changes
 * nothing.
 */
function allowedOf(blocks: ReadonlyArray<DocumentBlock>): ReadonlyArray<Allowed> {
  const tags = new Map<
    string,
    { readonly effects: Set<MachineEffect>; readonly phrased: Set<string> }
  >()
  for (const block of blocks) {
    const tag = tags.get(block.tag) ?? { effects: new Set(), phrased: new Set() }
    tags.set(block.tag, tag)
    if (block._tag !== "Configured") continue
    for (const effect of block.effects) tag.effects.add(effect)
    const does = viewDataDoesOf(block)
    if (does !== undefined) tag.phrased.add(does)
    for (const chosen of choicesAllow(block)) tag.phrased.add(chosen)
  }
  const rows = new Map<
    string,
    { readonly tags: Array<string>; readonly phrases: ReadonlyArray<string> }
  >()
  for (const [tag, { effects, phrased }] of tags) {
    if (effects.size === 0 && phrased.size === 0) continue
    const phrases = [
      ...MachineEffect.literals.filter((effect) => effects.has(effect)).map(allows),
      ...[...phrased].sort(),
    ]
    const key = JSON.stringify(phrases)
    const row = rows.get(key) ?? { tags: [], phrases }
    row.tags.push(tag)
    rows.set(key, row)
  }
  return [...rows.values()]
}

/** `phrases` as one: "a", "a and b", "a, b and c". */
function joined(phrases: ReadonlyArray<string>): string {
  const last = phrases.at(-1) ?? ""
  return phrases.length < 2 ? last : `${phrases.slice(0, -1).join(", ")} and ${last}`
}

/** The files past those named: "and 1 more file", "and 2 more files". */
const andMore = (count: number) => `and ${count} more ${count === 1 ? "file" : "files"}`

/**
 * What changed since the person chose to trust the runbook until it
 * changed, in a status region (`role="status"`). A live region drawn with
 * its words already in it is announced unreliably, so this does not count
 * on a screen reader announcing it as the prompt shows.
 * Each path is drawn as the engine names it, marked and cut
 * (`TrustChange.path`); two cut alike are listed by their place.
 */
function ChangedSince({ changes }: { readonly changes: TrustChanges }) {
  const list = useRef<HTMLUListElement>(null)
  const [scrolls, setScrolls] = useState(false)
  // Whether the list holds more than its box shows: measured as it is drawn, and again when its rows change or a resize of the window rewraps them.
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
      {/* It scrolls in a box of its own, a tab stop only once there is something to scroll to, so a keyboard scrolls it too. */}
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

/**
 * The trust prompt over `document`. On a `remote` runbook (`SessionSummary`'s
 * `remote`) it offers no trust until it changes: its next open is another
 * clone, which that trust would never match.
 */
export function TrustPrompt({
  document,
  remote,
}: {
  readonly document: DocumentView
  readonly remote: boolean
}) {
  const [remember, setRemember] = useState(false)
  const trust = useTrust()
  const trusting = useTrusting()
  const changed = changeOver(trusting, document)
  const { failed } = trusting
  const instructionMode = useInstructionMode()
  const ended = useEnded()
  const following = useContext(FollowingContext)
  if (trust === undefined || trust.trusted || instructionMode || ended !== undefined) return null
  const blocks = changed?.blocks ?? document.blocks
  const configured = blocks.filter((block): block is Configured => block._tag === "Configured")
  if (!configured.some(waitsForTrust)) return null
  const declaring = configured.filter(
    (block) => block.effects.length > 0 || choicesAllow(block).length > 0,
  )
  const listed = allowedOf(blocks)
  return (
    <section className="trust runbook-block" aria-label="Trust this runbook">
      <AlertTriangle />
      <div>
        <h2>Make sure you trust this runbook</h2>
        {changed === undefined ? null : (
          <p className="trust-changed">
            This runbook changed since the window showed it, so nothing was trusted. This is what it
            holds now.
          </p>
        )}
        {changed !== undefined || trust.changed === undefined ? null : (
          <ChangedSince changes={trust.changed} />
        )}
        <p>
          Runbooks can execute arbitrary code directly in your environment. Until you trust this
          one, nothing in it runs.
          {declaring.length === 0
            ? " No block in it declares that it does anything to this computer or over the network."
            : ""}
          {listed.length === 0 ? "" : " Once you do:"}
        </p>
        {listed.length === 0 ? null : (
          <ul aria-label="What trusting it allows">
            {listed.map(({ tags, phrases }) => (
              <li key={tags.join(" ")}>
                {tags.map((tag, place) => (
                  <Fragment key={tag}>
                    {place === 0 ? "" : " "}
                    <code>{`<${tag}>`}</code>
                  </Fragment>
                ))}
                {` may ${joined(phrases)}.`}
              </li>
            ))}
          </ul>
        )}
        <p>Trust it only if you trust its author and have reviewed its code.</p>
        {failed === undefined ? null : <p className="trust-failed">{failed}</p>}
        <button
          type="button"
          disabled={trusting.asking === true}
          onClick={() => Effect.runFork(following.trust(remember && !remote))}
        >
          I trust this runbook
        </button>
        {remote ? null : (
          <label className="trust-remember">
            <input
              type="checkbox"
              checked={remember}
              onChange={(event) => setRemember(event.target.checked)}
            />
            <span>Trust this runbook until it changes</span>
          </label>
        )}
      </div>
    </section>
  )
}
