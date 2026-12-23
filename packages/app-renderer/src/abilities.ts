import { type DocumentBlock, MachineEffect } from "@runbooks/core/protocol"
import { viewDataDoesOf } from "./byClass.ts"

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

export function choicesAllow(block: Configured): ReadonlyArray<string> {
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

export interface Ability {
  readonly words: string
  readonly steps: number
  readonly hidden: number
  /** Whether a block that isn't a step has it too. */
  readonly elsewhere: boolean
}

export function abilitiesOf(
  blocks: ReadonlyArray<DocumentBlock>,
  hidden: (index: number) => boolean,
): ReadonlyArray<Ability> {
  const found = new Map<string, { readonly steps: Set<number>; elsewhere: boolean }>()
  for (const block of blocks) {
    if (block._tag !== "Configured") continue
    const does = viewDataDoesOf(block)
    const step = "nestedIn" in block ? block.nestedIn : block.step ? block.index : undefined
    for (const words of [
      ...block.effects.map(allows),
      ...(does === undefined ? [] : [does]),
      ...choicesAllow(block),
    ]) {
      const ability = found.get(words) ?? { steps: new Set<number>(), elsewhere: false }
      found.set(words, ability)
      if (step === undefined) ability.elsewhere = true
      else ability.steps.add(step)
    }
  }
  const effects = MachineEffect.literals.map(allows)
  const others = [...found.keys()].filter((words) => !effects.includes(words)).sort()
  return [...effects, ...others].flatMap((words) => {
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
