import { Predicate } from "effect"
import { type Field, optionsOf } from "@runbooks/blocks-core/form"
import { said } from "./said.ts"

type ShowWhen = Record<string, string[]>

export interface ShowWhenVariable {
  readonly name: string
  readonly showWhen?: Readonly<Record<string, readonly string[]>>
}

const listedValues = (field: Field): ReadonlyArray<string> | undefined => {
  const options = optionsOf(field)
  return options?._tag === "Listed" ? options.values : undefined
}

const conditionValue = (value: unknown): string | undefined =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : undefined

export function parseShowWhen(raw: unknown): { showWhen?: ShowWhen; problem?: string } {
  if (raw === undefined || raw === null) return {}
  if (!Predicate.isObject(raw)) {
    return { problem: "x-show-when must map variable names to values" }
  }
  const conditions: Array<readonly [string, string[]]> = []
  for (const [name, accepted] of Object.entries(raw)) {
    const list: unknown[] = Array.isArray(accepted) ? accepted : [accepted]
    const values = list.map(conditionValue)
    if (values.length === 0 || values.some((value) => value === undefined)) {
      return {
        problem: `x-show-when gives ${said(name)} a value that isn't a string, number or true/false, or a list of them`,
      }
    }
    conditions.push([name, values as string[]])
  }
  return conditions.length > 0 ? { showWhen: Object.fromEntries(conditions) } : {}
}

const WHOLE_NUMBER = /^-?(?:0|[1-9]\d*)$/

/** A large whole number is held rounded, so a condition that rounds to the same number names it. */
const roundsTo = (condition: string, value: number): boolean =>
  WHOLE_NUMBER.test(condition) && Number(condition) === value

function meets(value: unknown, accepted: readonly string[]): boolean {
  if (Array.isArray(value)) return value.some((element) => meets(element, accepted))
  const compared = conditionValue(value)
  if (compared === undefined) return false
  return (
    accepted.includes(compared) ||
    (typeof value === "number" && accepted.some((condition) => roundsTo(condition, value)))
  )
}

export const UNDECIDED: unique symbol = Symbol("UNDECIDED")

export function showsOf<T extends ShowWhenVariable>(
  variables: readonly T[],
  valueOf: (variable: T, shown: boolean) => unknown,
): (variable: T) => boolean | undefined {
  const byName = new Map(variables.map((variable) => [variable.name, variable]))
  const shown = new Map<string, boolean | undefined>()
  const resolving = new Set<string>()

  const isShown = (variable: T): boolean | undefined => {
    if (shown.has(variable.name)) return shown.get(variable.name)
    if (!variable.showWhen || resolving.has(variable.name)) return true

    resolving.add(variable.name)
    let result: boolean | undefined = true
    for (const [name, accepted] of Object.entries(variable.showWhen)) {
      const other = byName.get(name)
      if (!other) continue
      const otherShown = isShown(other)
      const value = otherShown === undefined ? UNDECIDED : valueOf(other, otherShown)
      if (value === UNDECIDED) result = undefined
      else if (!meets(value, accepted)) {
        result = false
        break
      }
    }
    resolving.delete(variable.name)
    shown.set(variable.name, result)
    return result
  }
  return isShown
}

export interface ShowWhenProblem {
  readonly variable: string
  readonly condition?: string
  readonly message: string
}

export function showWhenProblems(variables: ReadonlyArray<Field>): ShowWhenProblem[] {
  const byName = new Map(variables.map((variable) => [variable.name, variable]))
  const problems: ShowWhenProblem[] = []

  for (const variable of variables) {
    for (const [name, accepted] of Object.entries(variable.showWhen ?? {})) {
      const other = byName.get(name)
      const on = `the \`x-show-when\` of the field "${said(variable.name)}"`
      if (!other) {
        problems.push({
          variable: variable.name,
          condition: name,
          message: `${on} names "${said(name)}", which is no field here`,
        })
        continue
      }
      const options = listedValues(other)
      if (options === undefined) continue
      for (const value of accepted) {
        if (!options.includes(value)) {
          problems.push({
            variable: variable.name,
            condition: name,
            message: `${on} gives "${said(name)}" the value "${said(value)}", which is not one of its options (${said(options.join(", "))})`,
          })
        }
      }
    }
  }

  const done = new Set<string>()
  const path: string[] = []
  const visit = (name: string): void => {
    if (done.has(name)) return
    const start = path.indexOf(name)
    if (start >= 0) {
      const cycle = [...path.slice(start), name]
      problems.push({
        variable: cycle[0]!,
        message: `the \`x-show-when\` conditions of these fields depend on each other in a cycle: ${cycle.map(said).join(" → ")}`,
      })
      return
    }
    path.push(name)
    for (const other of Object.keys(byName.get(name)?.showWhen ?? {})) {
      if (byName.has(other)) visit(other)
    }
    path.pop()
    done.add(name)
  }
  for (const variable of variables) visit(variable.name)

  return problems
}
