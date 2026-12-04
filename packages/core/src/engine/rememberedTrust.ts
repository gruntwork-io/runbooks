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
import type { DocumentHash } from "../document/document.ts"
import { LIMITS, type TrustChange, type TrustChanges } from "./protocol.ts"

const toPath = Schema.decodeSync(RunbookPath)

/**
 * What changed in the runbook `file` since it held `then`, now that it
 * holds `now`: the runbook itself by its file name, if it changed, then
 * each file its blocks name, added, changed or removed, in path order. The
 * first `LIMITS.maxTrustChanges` are named, and the rest counted.
 */
export function trustChangesOf(file: string, then: DocumentHash, now: DocumentHash): TrustChanges {
  const changes: TrustChange[] = []
  if (then.runbook !== now.runbook)
    changes.push({ path: toPath(path.basename(file)), change: "changed" })
  const paths = new Set<RunbookPath>([
    ...(Object.keys(then.files) as RunbookPath[]),
    ...(Object.keys(now.files) as RunbookPath[]),
  ])
  for (const named of Array.from(paths).sort()) {
    const was = then.files[named]
    const is = now.files[named]
    if (was === is) continue
    changes.push({
      path: named,
      change: was === undefined ? "added" : is === undefined ? "removed" : "changed",
    })
  }
  const [first, ...rest] = changes.slice(0, LIMITS.maxTrustChanges)
  return first === undefined
    ? { _tag: "Unnamed" }
    : {
        _tag: "Named",
        files: [first, ...rest],
        more: changes.length - 1 - rest.length,
      }
}
