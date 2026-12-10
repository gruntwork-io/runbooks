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

interface Allowed {
  readonly tags: ReadonlyArray<string>
  readonly phrases: ReadonlyArray<string>
}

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

function joined(phrases: ReadonlyArray<string>): string {
  const last = phrases.at(-1) ?? ""
  return phrases.length < 2 ? last : `${phrases.slice(0, -1).join(", ")} and ${last}`
}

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
