/**
 * What changed in a runbook the person chose to trust until it changes
 * (`TrustSession`'s `remember`). The store keeps its path and the hashes of
 * what it held then (`SessionStore.rememberTrust`): a session that opens on
 * that path holding the same is trusted at once, and one that holds
 * anything else asks again, naming what changed (`trustChangesOf`).
 */
import path from "node:path"
import { Schema } from "effect"
import { RunbookPath } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import type { DocumentHash } from "../document/document.ts"
import { markedOneLine, startMarkedWithin } from "../document/invisible.ts"
import { LIMITS, type TrustChange, type TrustChanges } from "./protocol.ts"

const toPath = Schema.decodeSync(RunbookPath)

/**
 * `named` as a session's trust names it (`TrustChange.path`), for the
 * window and an agent alike: one line, each invisible character, tab and
 * line break marked (`markedOneLine`), cut to
 * `LIMITS.maxTrustChangePathChars` with an ellipsis, never inside a mark
 * (`startMarkedWithin`). A mark is never shorter than the character it
 * names, so only the path's start, one character past the bound, is read.
 */
const shownPath = (named: string): string => {
  const max = LIMITS.maxTrustChangePathChars
  const read = cutText(named, max + 1)
  const shown = markedOneLine(read)
  if (read.length === named.length && shown.length <= max) return shown
  return `${markedOneLine(startMarkedWithin(read, max - 1, markedOneLine))}…`
}

/**
 * What changed in the runbook `file` since it held `then`, now that it
 * holds `now`: the runbook itself by its file name, if it changed, then
 * each file its blocks name, added, changed or removed, in path order.
 * The first `LIMITS.maxTrustChanges` are named, each as a session's trust
 * names it (`shownPath`), and the rest only counted: a stored trust may
 * hold thousands of paths, and only those named are marked.
 */
export function trustChangesOf(file: string, then: DocumentHash, now: DocumentHash): TrustChanges {
  const changes: Array<readonly [string, TrustChange["change"]]> = []
  if (then.runbook !== now.runbook) changes.push([path.basename(file), "changed"])
  const paths = new Set(
    [...Object.keys(then.files), ...Object.keys(now.files)].map((key) => toPath(key)),
  )
  for (const named of Array.from(paths).sort()) {
    const was = then.files[named]
    const is = now.files[named]
    if (was === is) continue
    changes.push([named, was === undefined ? "added" : is === undefined ? "removed" : "changed"])
  }
  const [first, ...rest] = changes
    .slice(0, LIMITS.maxTrustChanges)
    .map(([named, change]): TrustChange => ({ path: shownPath(named), change }))
  return first === undefined
    ? { _tag: "Unnamed" }
    : {
        _tag: "Named",
        files: [first, ...rest],
        more: changes.length - 1 - rest.length,
      }
}
