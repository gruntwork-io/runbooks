/**
 * Conditional fields: a variable's `x-show-when`.
 *
 * A variable with `x-show-when: { OtherVar: value | [values] }` shows only
 * while every condition holds. A hidden one isn't asked for: it isn't
 * validated, and the block uses its default instead of what was entered
 * before it was hidden. The engine's form decides which fields count with
 * this module, and the boilerplate reader checks the conditions with it.
 */

import type { Field } from "@runbooks/blocks-core/form"

/** The values each variable a field depends on must have for it to show, by variable name. */
type ShowWhen = Record<string, string[]>

/** The parts of a field `showsOf` reads. */
export interface ShowWhenVariable {
  readonly name: string
  readonly showWhen?: Readonly<Record<string, readonly string[]>>
}

/** The values a field lists in its config, an enum's or a multi-select list's; none from an output. */
const listedValues = (field: Field): ReadonlyArray<string> | undefined => {
  const options =
    field.type === "enum"
      ? field.options
      : field.type === "list" && field.items?._tag === "Choices"
        ? field.items.options
        : undefined
  return options?._tag === "Listed" ? options.values : undefined
}

/** A condition's value as the field's value is compared with it. */
const conditionValue = (value: unknown): string | undefined =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : undefined

/**
 * Parse a variable's `x-show-when`: a mapping of variable names to a value, or
 * a list of values any of which matches. Values are compared as strings, so
 * `Enabled: true` matches a bool that is true. Returns undefined for no
 * conditions, and a problem for a malformed one.
 */
export function parseShowWhen(raw: unknown): { showWhen?: ShowWhen; problem?: string } {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { problem: "x-show-when must map variable names to values" }
  }
  const showWhen: Record<string, string[]> = {}
  for (const [name, accepted] of Object.entries(raw)) {
    const list: unknown[] = Array.isArray(accepted) ? accepted : [accepted]
    const values = list.map(conditionValue)
    if (values.length === 0 || values.some((value) => value === undefined)) {
      return {
        problem: `x-show-when gives ${name} a value that isn't a string, number or true/false, or a list of them`,
      }
    }
    showWhen[name] = values as string[]
  }
  return Object.keys(showWhen).length > 0 ? { showWhen } : {}
}

/** Whether a field's value meets a condition. A list (a multi-select) does when any element does. */
function meets(value: unknown, accepted: readonly string[]): boolean {
  if (Array.isArray(value)) return value.some((element) => meets(element, accepted))
  const compared = conditionValue(value)
  return compared !== undefined && accepted.includes(compared)
}

/**
 * Whether `x-show-when` shows each variable, decided when it is first
 * asked: a condition sees `valueOf` the variable it names, told whether
 * that variable is shown itself, so a caller gives a hidden one's default.
 * A condition naming a variable the form doesn't have doesn't hide the
 * field, and nor does a cycle: both are configuration errors
 * (`showWhenProblems`), and a field nobody can see would be lost silently.
 */
export function showsOf<T extends ShowWhenVariable>(
  variables: readonly T[],
  valueOf: (variable: T, shown: boolean) => unknown,
): (variable: T) => boolean {
  const byName = new Map(variables.map((variable) => [variable.name, variable]))
  const shown = new Map<string, boolean>()
  const resolving = new Set<string>()

  const isShown = (variable: T): boolean => {
    const known = shown.get(variable.name)
    if (known !== undefined) return known
    if (!variable.showWhen || resolving.has(variable.name)) return true

    resolving.add(variable.name)
    const result = Object.entries(variable.showWhen).every(([name, accepted]) => {
      const other = byName.get(name)
      if (!other) return true
      return meets(valueOf(other, isShown(other)), accepted)
    })
    resolving.delete(variable.name)
    shown.set(variable.name, result)
    return result
  }
  return isShown
}

/**
 * A configuration error in a field's `x-show-when`: the field it is on, the
 * condition at fault (none for a cycle), and what is wrong, naming the field.
 */
export interface ShowWhenProblem {
  readonly variable: string
  readonly condition?: string
  /** A clause, lowercase, with no closing period. */
  readonly message: string
}

/**
 * The configuration errors in the form's `x-show-when` conditions: a
 * condition on a variable the form doesn't have, a value that isn't one of
 * the variable's options, and conditions that depend on each other in a
 * cycle, which is on the first variable in it.
 */
export function showWhenProblems(variables: ReadonlyArray<Field>): ShowWhenProblem[] {
  const byName = new Map(variables.map((variable) => [variable.name, variable]))
  const problems: ShowWhenProblem[] = []

  for (const variable of variables) {
    for (const [name, accepted] of Object.entries(variable.showWhen ?? {})) {
      const other = byName.get(name)
      const on = `the \`x-show-when\` of the field "${variable.name}"`
      if (!other) {
        problems.push({
          variable: variable.name,
          condition: name,
          message: `${on} names "${name}", which is no field here`,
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
            message: `${on} gives "${name}" the value "${value}", which is not one of its options (${options.join(", ")})`,
          })
        }
      }
    }
  }

  // A cycle: a field whose conditions lead back to it
  const done = new Set<string>()
  const path: string[] = []
  const visit = (name: string): void => {
    if (done.has(name)) return
    const start = path.indexOf(name)
    if (start >= 0) {
      const cycle = [...path.slice(start), name]
      problems.push({
        variable: cycle[0]!,
        message: `the \`x-show-when\` conditions of these fields depend on each other in a cycle: ${cycle.join(" → ")}`,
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
