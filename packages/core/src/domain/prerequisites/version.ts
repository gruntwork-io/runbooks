/** Main, the renderer and the test CLI share this module, so it has no imports. */
export type Version = readonly number[]

const VERSION_IN_TEXT = /\d+(?:\.\d+)+/

export function extractVersion(output: string): string | null {
  return VERSION_IN_TEXT.exec(output)?.[0] ?? null
}

const VERSION_TEXT = /^v?(\d+(?:\.\d+)*)$/

export function parseVersion(text: string): Version | null {
  const match = VERSION_TEXT.exec(text.trim())
  if (!match) return null
  return match[1]!.split(".").map(Number)
}

export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return Math.sign(diff)
  }
  return 0
}

type Operator = "=" | "!=" | ">" | ">=" | "<" | "<=" | "~>"

interface Condition {
  readonly operator: Operator
  readonly version: Version
}

export interface VersionConstraint {
  readonly conditions: readonly Condition[]
}

const CONDITION = /^(~>|>=|<=|!=|=|>|<)?\s*(\S+)$/

export function parseConstraint(
  text: string,
): { ok: true; constraint: VersionConstraint } | { ok: false; error: string } {
  const conditions: Condition[] = []
  for (const part of text.split(",")) {
    const condition = part.trim()
    const match = CONDITION.exec(condition)
    const version = match ? parseVersion(match[2]!) : null
    if (!match || !version) {
      return {
        ok: false,
        error:
          condition === ""
            ? `"${text}" has an empty condition`
            : `"${condition}" isn't a version condition such as ">= 1.6" or "~> 1.6"`,
      }
    }
    conditions.push({ operator: (match[1] as Operator | undefined) ?? "=", version })
  }
  return { ok: true, constraint: { conditions } }
}

export function satisfiesConstraint(version: Version, constraint: VersionConstraint): boolean {
  return constraint.conditions.every(({ operator, version: bound }) => {
    const order = compareVersions(version, bound)
    switch (operator) {
      case "=":
        return order === 0
      case "!=":
        return order !== 0
      case ">":
        return order > 0
      case ">=":
        return order >= 0
      case "<":
        return order < 0
      case "<=":
        return order <= 0
      case "~>":
        return order >= 0 && bound.slice(0, -1).every((n, i) => (version[i] ?? 0) === n)
    }
  })
}
