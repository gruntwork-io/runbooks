import { Option } from "effect"
import { sameEntered } from "../form.ts"
import { sameOutput, sameOutputs } from "../held.ts"
import { readsKey } from "../nextFiles.ts"
import type { Origin } from "../protocol.ts"
import type { ReadSource, Session } from "../session.ts"
import type { NextFilesHost } from "../sessionNextFiles.ts"
import type { NextFilesFacts } from "./facts.ts"

const sourceChanged = (had: ReadSource, now: ReadSource): boolean => {
  if (had === now) return false
  if (now instanceof Map) return !(had instanceof Map) || !sameOutputs(had, now)
  if (Array.isArray(now)) return !Array.isArray(had) || !sameEntered(had, now)
  return had instanceof Map || Array.isArray(had)
}

interface ChangedReadsHost
  extends
    Pick<NextFilesHost, "inOnePass" | "repositoryFor" | "readsFor" | "walkReads" | "readsOf">,
    Pick<NextFilesHost, "runbook" | "records" | "credentials" | "trusted">,
    Pick<NextFilesFacts, "declaresRender"> {}

export interface ChangedReads {
  readonly askedBy: Session["askedBy"]
  readonly noteReadsChanged: (by: Origin | undefined) => void
}

export const makeChangedReads = (host: ChangedReadsHost): ChangedReads => {
  const { inOnePass, repositoryFor, readsFor, walkReads, readsOf } = host
  const { runbook, records, credentials, trusted, declaresRender } = host

  let agentAsked = false

  const noteReadsChanged = (by: Origin | undefined) =>
    inOnePass(() => {
      for (const node of runbook().document.blocks) {
        const blockRecord = records.get(node.index)
        if (blockRecord === undefined) continue
        const slot = runbook().slotAt.get(node.index)
        // Trusted or not: a record dropped while untrusted would forget an agent's change.
        if (
          (blockRecord.run === undefined && blockRecord.wrote === undefined) ||
          slot === undefined ||
          !declaresRender(node)
        ) {
          blockRecord.readsChanged = undefined
          continue
        }
        const reads = readsFor(slot)
        const seen = readsKey(reads)
        const had = blockRecord.readsChanged
        const walked = walkReads(slot)
        const sources = readsOf(slot, walked).map((read, i) => {
          const before = had?.sources[i]
          return read === undefined && before instanceof Map ? before : read
        })
        const ref = Option.getOrUndefined(repositoryFor(slot))
        const repository = ref === undefined ? had?.repository : JSON.stringify(ref)
        const signIns = new Map(had?.signIns)
        let signedIn = false
        for (const [index, names] of walked.names) {
          const signIn = runbook().slotAt.get(index)?.id
          const now = runbook().credentialSlotAt.has(index) ? credentials.outputs(index) : undefined
          if (signIn === undefined || now === undefined) continue
          const before = signIns.get(signIn)
          const moved = Array.from(names).filter(
            (name) => !sameOutput(before?.get(name), now.get(name)),
          )
          // Nothing tells who moved a sign-in, so after an agent's step its change waits.
          if (agentAsked && (before === undefined || moved.length > 0)) signedIn = true
          // Only values that were read are known, so a name's first read counts as moved.
          const known = new Map(before)
          for (const name of moved) {
            const given = now.get(name)
            if (given === undefined) known.delete(name)
            else known.set(name, given)
          }
          signIns.set(signIn, known)
        }
        if (had === undefined) {
          blockRecord.readsChanged = { seen, sources, repository, signIns, by: new Set() }
          continue
        }
        const credited =
          had.seen !== seen ||
          (by === "agent" &&
            (had.repository !== repository ||
              had.sources.length !== sources.length ||
              sources.some((read, i) => sourceChanged(had.sources[i], read))))
        blockRecord.readsChanged = {
          ...(had.seen === seen ? had : {}),
          seen,
          sources,
          repository,
          signIns,
          by: new Set<Origin>([
            ...had.by,
            ...(signedIn ? (["agent"] as const) : []),
            // An untrusted session shows nobody what trusting it would write.
            ...(credited && (by === "agent" || (by === "person" && trusted())) ? [by] : []),
          ]),
        }
      }
    })

  const askedBy: Session["askedBy"] = (origin) => {
    if (origin === "agent") agentAsked = true
  }

  return { askedBy, noteReadsChanged }
}
