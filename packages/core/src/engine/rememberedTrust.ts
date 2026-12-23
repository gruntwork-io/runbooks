import path from "node:path"
import { Schema } from "effect"
import { RunbookPath } from "@runbooks/blocks-core/contract"
import { cutText } from "../cut-text.ts"
import type { DocumentHash } from "../document/document.ts"
import { markedOneLine, startMarkedWithin } from "../document/invisible.ts"
import { LIMITS, type TrustChange, type TrustChanges } from "./protocol.ts"

const toPath = Schema.decodeSync(RunbookPath)

const shownPath = (named: string): string => {
  const max = LIMITS.maxTrustChangePathChars
  const read = cutText(named, max + 1)
  const shown = markedOneLine(read)
  if (read.length === named.length && shown.length <= max) return shown
  return `${markedOneLine(startMarkedWithin(read, max - 1, markedOneLine))}…`
}

export function trustChangesOf(file: string, then: DocumentHash, now: DocumentHash): TrustChanges {
  const changes: Array<readonly [string, TrustChange["change"]]> = []
  if (then.runbook !== now.runbook) changes.push([path.basename(file), "changed"])
  const paths = new Set(
    [...Object.keys(then.files), ...Object.keys(now.files)].map((key) => toPath(key)),
  )
  for (const named of Array.from(paths).sort()) {
    const was = Object.hasOwn(then.files, named) ? then.files[named] : undefined
    const is = Object.hasOwn(now.files, named) ? now.files[named] : undefined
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
