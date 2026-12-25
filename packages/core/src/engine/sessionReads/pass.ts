import type { FieldValue } from "@runbooks/blocks-core/form"
import { BlockStatus } from "@runbooks/blocks-core/status"
import type { Hold } from "../../document/valueTemplate.ts"
import type { FormOutputs } from "../form.ts"
import type { Held } from "../held.ts"
import type { Linked } from "../linked.ts"
import type { BlockForm, Press, Run } from "../session.ts"
import type { ReadsHost } from "../sessionReads.ts"

export const NONE_SUPPOSED: ReadonlyMap<number, BlockForm> = new Map()

type World = "now" | "trusted" | Press

interface ReadSoFar {
  readonly values: Map<number, ReadonlyMap<string, Linked<Held<FieldValue>>> | undefined>
  readonly outputs: Map<number, FormOutputs | undefined>
}

interface Pass {
  readonly statuses: Map<number, BlockStatus>
  readonly unmet: Map<
    number,
    Extract<BlockStatus, { readonly _tag: "Blocked" | "NeedsInput" }> | undefined
  >
  readonly holds: Map<number, ReadonlyArray<Hold>>
  readonly outputs: Map<number, FormOutputs | undefined>
  readonly published: Map<number, ReadonlyMap<string, Held<string>> | undefined>
  readonly askedOf: Set<number>
  readsMoved: boolean
  running: ReadonlyArray<Run> | undefined
}

export interface ReadPass {
  readonly formHeld: (index: number) => BlockForm | undefined
  readonly worldRead: () => World
  readonly readsAPress: () => boolean
  readonly deciding: Set<number>
  readonly reading: ReadonlySet<number>
  readonly inOnePass: <A>(work: (pass: Pass) => A) => A
  readonly readingAs: <A>(as: World, work: () => A, forms?: ReadonlyMap<number, BlockForm>) => A
  readonly inOneRead: <A>(index: number, work: (soFar: ReadSoFar) => A) => A
  readonly outputsMoved: (at: number) => void
}

export const makePass = ({ records }: Pick<ReadsHost, "records">): ReadPass => {
  let supposed = NONE_SUPPOSED
  const formHeld = (index: number): BlockForm | undefined =>
    supposed.get(index) ?? records.get(index)?.form

  const deciding = new Set<number>()
  const reading = new Set<number>()
  let readSoFar: ReadSoFar | undefined

  let currentPass: Pass | undefined
  let world: World = "now"

  const worldRead = () => world
  const readsAPress = () => typeof world !== "string"

  const inOnePass = <A>(work: (pass: Pass) => A): A => {
    if (currentPass !== undefined) return work(currentPass)
    const pass: Pass = {
      statuses: new Map(),
      unmet: new Map(),
      holds: new Map(),
      outputs: new Map(),
      published: new Map(),
      askedOf: new Set(),
      readsMoved: false,
      running: undefined,
    }
    currentPass = pass
    try {
      return work(pass)
    } finally {
      currentPass = undefined
    }
  }

  const readingAs = <A>(as: World, work: () => A, forms = NONE_SUPPOSED): A => {
    const heldWorld = world
    const heldSupposed = supposed
    const held = currentPass
    const heldRead = readSoFar
    currentPass = undefined
    readSoFar = undefined
    world = as
    supposed = forms
    try {
      return inOnePass(work)
    } finally {
      world = heldWorld
      supposed = heldSupposed
      currentPass = held
      readSoFar = heldRead
    }
  }

  const inOneRead = <A>(index: number, work: (soFar: ReadSoFar) => A): A => {
    const outermost = readSoFar === undefined
    const soFar: ReadSoFar = readSoFar ?? { values: new Map(), outputs: new Map() }
    readSoFar = soFar
    reading.add(index)
    try {
      return work(soFar)
    } finally {
      reading.delete(index)
      if (outermost) readSoFar = undefined
    }
  }

  const outputsMoved = (at: number) => {
    if (currentPass?.askedOf.has(at)) currentPass.readsMoved = true
  }

  return {
    formHeld,
    worldRead,
    readsAPress,
    deciding,
    reading,
    inOnePass,
    readingAs,
    inOneRead,
    outputsMoved,
  }
}
