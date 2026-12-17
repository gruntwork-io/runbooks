import fs from "node:fs"
import path from "node:path"

const ROOT = path.resolve(import.meta.dirname, "..")

export const sourceOf = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8")

const escaped = (name: string): string => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const arithmetic = (expression: string): number | undefined => {
  const tokens = expression.match(/\d[\d_]*(?:\.\d+)?|[-+*/()]/g) ?? []
  if (tokens.join("") !== expression.replace(/\s+/g, "")) return undefined
  let at = 0
  const atom = (): number => {
    const token = tokens[at++]
    if (token === "(") {
      const inner = sum()
      at++
      return inner
    }
    return Number((token ?? "").replaceAll("_", ""))
  }
  const product = (): number => {
    let total = atom()
    while (tokens[at] === "*" || tokens[at] === "/")
      total = tokens[at++] === "*" ? total * atom() : total / atom()
    return total
  }
  const sum = (): number => {
    let total = product()
    while (tokens[at] === "+" || tokens[at] === "-")
      total = tokens[at++] === "+" ? total + product() : total - product()
    return total
  }
  const value = sum()
  return at === tokens.length && Number.isFinite(value) ? value : undefined
}

const valueOf = (expression: string): number | string | undefined => {
  if (/^"(?:[^"\\]|\\.)*"$/.test(expression)) return JSON.parse(expression) as string
  return arithmetic(expression)
}

const declarations = (file: string, patterns: ReadonlyArray<RegExp>, what: string): string => {
  const source = sourceOf(file)
  for (const pattern of patterns) {
    const flags = [...new Set(`${pattern.flags}gm`)].join("")
    const found = [...source.matchAll(new RegExp(pattern.source, flags))]
    if (found.length === 0) continue
    const expression = found[0]?.[1]
    if (found.length !== 1 || expression === undefined)
      throw new Error(`${file} holds ${found.length} matches of ${what}, not one.`)
    return expression.trim()
  }
  throw new Error(`${file} holds no match of ${what}.`)
}

const read = (file: string, patterns: ReadonlyArray<RegExp>, what: string): number | string => {
  const expression = declarations(file, patterns, what)
  const value = valueOf(expression)
  if (value === undefined) throw new Error(`${file}: ${what} is \`${expression}\`, not a literal.`)
  return value
}

const declarationsOf = (name: string): ReadonlyArray<RegExp> => [
  new RegExp(`^[ \\t]*(?:export\\s+)?const\\s+${escaped(name)}\\s*=\\s*(.+?)\\s*;?\\s*$`),
  new RegExp(`^[ \\t]*${escaped(name)}\\s*:\\s*(.+?)\\s*,?\\s*$`),
]

export const numberDeclared = (file: string, name: string): number => {
  const value = read(file, declarationsOf(name), name)
  if (typeof value !== "number") throw new Error(`${file}: ${name} is not a number.`)
  return value
}

export const textDeclared = (file: string, name: string): string => {
  const value = read(file, declarationsOf(name), name)
  if (typeof value !== "string") throw new Error(`${file}: ${name} is not text.`)
  return value
}

export const numberMatching = (file: string, pattern: RegExp): number => {
  const value = read(file, [pattern], String(pattern))
  if (typeof value !== "number") throw new Error(`${file}: ${pattern} did not capture a number.`)
  return value
}
