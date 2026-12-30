import { type DocumentBlock, MachineEffect, viewDataDoesOf } from "@runbooks/core/protocol"

type Configured = Extract<DocumentBlock, { readonly _tag: "Configured" }>

function allows(effect: MachineEffect): string {
  switch (effect) {
    case "process":
      return "run commands and scripts on this computer"
    case "files":
      return "create, change and delete files"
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
      throw new Error(`The trust notice has no words for the effect ${String(unhandled)}.`)
    }
  }
}

const FINDS_SIGN_INS = "look for sign-ins already on this computer, and use them"

const findsSignIns = (block: Configured): boolean => {
  switch (block.class) {
    case "credential":
      return block.findsSignIns === true
    case "display":
    case "form":
    case "task":
      return false
    default: {
      const unhandled: never = block
      throw new Error(`The trust notice has no reading of ${JSON.stringify(unhandled)}.`)
    }
  }
}

export function choicesAllow(
  block: Configured,
  declared: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
  switch (block.class) {
    case "task":
      return (block.choiceEffects ?? []).flatMap(({ label, effects }) =>
        effects.map((effect) => {
          const words = allows(effect)
          return declared.has(words) ? words : `${words} if you choose ${label}`
        }),
      )
    case "display":
    case "form":
    case "credential":
      return []
    default: {
      const unhandled: never = block
      throw new Error(`The trust notice has no reading of ${JSON.stringify(unhandled)}.`)
    }
  }
}

export interface Ability {
  readonly words: string
  readonly steps: number
  readonly hidden: number
  /** Whether a block that isn't a step has it too. */
  readonly elsewhere: boolean
}

const declaredBy = (blocks: ReadonlyArray<DocumentBlock>): ReadonlySet<string> =>
  new Set(blocks.flatMap((block) => (block._tag === "Configured" ? block.effects.map(allows) : [])))

export function abilitiesOf(
  blocks: ReadonlyArray<DocumentBlock>,
  hidden: (index: number) => boolean,
): ReadonlyArray<Ability> {
  const found = new Map<string, { readonly steps: Set<number>; elsewhere: boolean }>()
  const declared = declaredBy(blocks)
  for (const block of blocks) {
    if (block._tag !== "Configured") continue
    const does = viewDataDoesOf(block)
    const step = "nestedIn" in block ? block.nestedIn : block.step ? block.index : undefined
    for (const words of [
      ...(findsSignIns(block) ? [FINDS_SIGN_INS] : []),
      ...block.effects.map(allows),
      ...(does === undefined ? [] : [does]),
      ...choicesAllow(block, declared),
    ]) {
      const ability = found.get(words) ?? { steps: new Set<number>(), elsewhere: false }
      found.set(words, ability)
      if (step === undefined) ability.elsewhere = true
      else ability.steps.add(step)
    }
  }
  const first = [FINDS_SIGN_INS, ...MachineEffect.literals.map(allows)]
  const others = [...found.keys()].filter((words) => !first.includes(words)).sort()
  return [...first, ...others].flatMap((words) => {
    const ability = found.get(words)
    if (ability === undefined) return []
    return [
      {
        words,
        steps: ability.steps.size,
        hidden: [...ability.steps].filter(hidden).length,
        elsewhere: ability.elsewhere,
      },
    ]
  })
}
