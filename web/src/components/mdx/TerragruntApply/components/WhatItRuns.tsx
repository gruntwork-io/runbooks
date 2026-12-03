import type { ReactNode } from "react"
import type { BoundBlock } from "../../../../../../src/domain/lookups/validate"
import { BlockLink } from "../../_shared/components/BlockLink"
import { callerOf, type useUnitRun } from "../hooks/useUnitRun"

/** What the block runs, as a quiet list under the title: about the block, not its result. */
export function WhatItRuns({
  rows,
  runsForReal = false,
  children,
}: {
  rows: readonly { label: string; value: string }[]
  /** Whether it runs for real in a simulation, since the scenario doesn't answer it. */
  runsForReal?: boolean
  /** Who it runs as. */
  children: ReactNode
}) {
  return (
    <dl
      className="-mt-3 mb-5 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs leading-5 sm:pl-[52px]"
      aria-label="What it runs"
    >
      {rows.map((row) => (
        <div key={row.label} className="contents">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="m-0 truncate font-mono text-foreground" title={row.value}>
            {row.value}
          </dd>
        </div>
      ))}
      <dt className="text-muted-foreground">Runs as</dt>
      <dd className="m-0 flex flex-wrap gap-x-1.5 text-foreground">{children}</dd>
      {runsForReal && (
        <>
          <dt className="text-muted-foreground">Simulation</dt>
          <dd className="m-0 font-medium text-destructive">
            Runs for real: the scenario doesn&apos;t answer this block.
          </dd>
        </>
      )}
    </dl>
  )
}

type UnitRun = ReturnType<typeof useUnitRun>

/** Who each auth block is signed in as, or a link to sign in. */
export function RunsAs({
  envs,
  allOutputs,
  simulating,
}: {
  envs: UnitRun["envs"]
  allOutputs: UnitRun["allOutputs"]
  simulating: boolean
}) {
  if (envs.length === 0) return <>the session's own credentials</>
  return (
    <>
      {envs.map(({ block, env }: { block: BoundBlock; env: unknown }, i) => (
        <span key={block.id}>
          {env ? (
            callerOf(block, allOutputs)
          ) : simulating ? (
            <span>
              nobody, simulated for <BlockLink blockId={block.id} />
            </span>
          ) : (
            <span className="text-warning-foreground">
              not signed in to <BlockLink blockId={block.id} />
            </span>
          )}
          {i < envs.length - 1 && <span className="ml-1.5 text-muted-foreground">·</span>}
        </span>
      ))}
    </>
  )
}
