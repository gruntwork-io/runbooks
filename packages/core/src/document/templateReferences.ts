/** The only reader of `.inputs` and `.outputs` references: every other reader uses it. */
import { Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import type { Position, Span } from "./configError.ts"
import { actionSpans, blankConstants } from "./valueTemplate.ts"

export interface InputReference {
  readonly _tag: "Input"
  readonly path: string
  readonly span: Span
}

export interface OutputReference {
  readonly _tag: "Output"
  readonly block: BlockId
  readonly blockAsWritten: string
  /** An identifier, like every key a block can output, so `.outputs.b.k.x` reads `k`. */
  readonly key: string
  readonly guarded: boolean
  readonly span: Span
}

export type TemplateReference = InputReference | OutputReference

export type RootRead =
  | InputReference
  | {
      readonly _tag: "Output"
      readonly blockAsWritten: string
      readonly key: string
      readonly span: Span
    }
  | { readonly _tag: "Whole"; readonly root: "inputs" | "outputs"; readonly span: Span }

export function* rootReads(template: string): Generator<RootRead> {
  const position = positionsIn(template)
  for (const action of actionsIn(template)) {
    const code = blankConstants(action.text)
    if (code.trimStart().startsWith("/*")) continue
    for (const root of code.matchAll(ROOT_PATTERN)) {
      REFERENCE_AT.lastIndex = root.index
      const [written = root[0], path, block, key] = REFERENCE_AT.exec(code) ?? []
      const start = action.at + root.index
      const span = { start: position(start), end: position(start + written.length) }
      yield path !== undefined
        ? { _tag: "Input", path, span }
        : block !== undefined && key !== undefined
          ? { _tag: "Output", blockAsWritten: block, key, span }
          : { _tag: "Whole", root: root[1] === "inputs" ? "inputs" : "outputs", span }
    }
  }
}

export function distinctOutputs(
  references: Iterable<TemplateReference>,
): ReadonlyArray<OutputReference> {
  const reads = new Map<string, OutputReference>()
  for (const reference of references) {
    if (reference._tag !== "Output") continue
    const id = guardKey(reference.block, reference.key)
    const first = reads.get(id)
    if (first === undefined) reads.set(id, reference)
    else if (first.guarded && !reference.guarded) reads.set(id, { ...first, guarded: false })
  }
  return [...reads.values()]
}

export interface OutputRead {
  readonly block: BlockId
  readonly blockAsWritten: string
  readonly key: string
  readonly optional: boolean
}

export function templateReferences(template: string): ReadonlyArray<TemplateReference> {
  return Array.from(referencesIn(template))
}

export function* referencesIn(template: string): Generator<TemplateReference> {
  const position = positionsIn(template)
  for (const { code, guarded } of scanGuarded(template)) {
    for (const match of blankConstants(code.text).matchAll(REFERENCE_PATTERN)) {
      const start = code.at + match.index
      const span = { start: position(start), end: position(start + match[0].length) }
      const [, path, written, key] = match
      if (path !== undefined) {
        yield { _tag: "Input", path, span }
        continue
      }
      const block = toBlockId(written!)
      yield {
        _tag: "Output",
        block,
        blockAsWritten: written!,
        key: key!,
        guarded: guarded.has(guardKey(block, key!)),
        span,
      }
    }
  }
}

export function outputsRead(...templates: ReadonlyArray<string>): ReadonlyArray<OutputRead> {
  return distinctOutputs(templates.flatMap((template) => templateReferences(template))).map(
    ({ block, blockAsWritten, key, guarded }) => ({
      block,
      blockAsWritten,
      key,
      optional: guarded,
    }),
  )
}

const toBlockId = Schema.decodeSync(BlockId)

const REFERENCE_PATTERN =
  /\.inputs\.([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)|\.outputs\.([a-zA-Z0-9_-]+)\.(\w+)/g
const REFERENCE_AT = new RegExp(REFERENCE_PATTERN.source, "y")
const ROOT_PATTERN = /(?<![\w.)\]])\.(inputs|outputs)\b/g
const KEYWORD_PATTERN = /^(if|else|end|with|range|block|define)\b\s*([\s\S]*)$/
const ELSE_IF_PATTERN = /^if\b\s*([\s\S]*)$/
const GUARDED_MAP_PATTERN = /^\$?\.outputs\.([a-zA-Z0-9_-]+)$/
const GUARDED_KEY_PATTERN = /^(?:"([a-zA-Z0-9_-]+)"|`([a-zA-Z0-9_-]+)`)$/

const guardKey = (block: BlockId, key: string) => `${block}.${key}`

function positionsIn(text: string): (index: number) => Position {
  const lineStarts = [0]
  for (const match of text.matchAll(/\n/g)) lineStarts.push(match.index + 1)
  return (index) => {
    let line = 0
    let last = lineStarts.length - 1
    while (line < last) {
      const middle = Math.ceil((line + last) / 2)
      if (lineStarts[middle]! <= index) line = middle
      else last = middle - 1
    }
    return { line: line + 1, column: index - lineStarts[line]! + 1 }
  }
}

/** Go parses no template with an unclosed `{{`, so the scan ends there. */
function* actionsIn(template: string): Generator<Slice> {
  for (const span of actionSpans(template)) {
    if (span._tag === "Unclosed") return
    yield { text: template.slice(span.codeStart, span.codeEnd), at: span.codeStart }
  }
}

interface Slice {
  readonly text: string
  readonly at: number
}

const sliceOf = (s: Slice, start: number, end = s.text.length): Slice => ({
  text: s.text.slice(start, end),
  at: s.at + start,
})

function trimmed(s: Slice): Slice {
  const start = s.text.length - s.text.trimStart().length
  return sliceOf(s, start, start + s.text.trim().length)
}

const suffix = (s: Slice, tail: string): Slice => sliceOf(s, s.text.length - tail.length)

interface GuardedCode {
  readonly code: Slice
  readonly guarded: ReadonlySet<string>
}

const NONE: ReadonlySet<string> = new Set()

interface Branch {
  current: ReadonlySet<string>
  otherwise: ReadonlySet<string>
}

interface Condition {
  readonly parts: ReadonlyArray<GuardedCode>
  readonly holds: ReadonlySet<string>
  readonly fails: ReadonlySet<string>
}

function* scanGuarded(template: string): Generator<GuardedCode> {
  const branches: Branch[] = []
  const inForce = () => branches.at(-1)?.current ?? NONE

  for (const action of actionsIn(template)) {
    const code = trimmed(action)
    if (code.text.startsWith("/*")) continue

    const [, keyword = "", restText = ""] = KEYWORD_PATTERN.exec(code.text) ?? []
    const rest = suffix(code, restText)
    switch (keyword) {
      case "if": {
        const outer = inForce()
        const condition = parseCondition(rest, outer)
        yield* condition.parts
        branches.push({
          current: union(outer, condition.holds),
          otherwise: union(outer, condition.fails),
        })
        break
      }
      case "else": {
        const branch = branches.at(-1)
        if (!branch) break
        const elseIf = ELSE_IF_PATTERN.exec(rest.text)
        if (elseIf) {
          const condition = parseCondition(suffix(rest, elseIf[1] ?? ""), branch.otherwise)
          yield* condition.parts
          branch.current = union(branch.otherwise, condition.holds)
          branch.otherwise = union(branch.otherwise, condition.fails)
        } else {
          if (rest.text) yield { code: rest, guarded: branch.otherwise }
          branch.current = branch.otherwise
        }
        break
      }
      case "end":
        branches.pop()
        break
      case "define":
        branches.push({ current: NONE, otherwise: NONE })
        break
      case "with":
      case "range":
      case "block":
        yield { code: rest, guarded: inForce() }
        branches.push({ current: inForce(), otherwise: inForce() })
        break
      default:
        yield { code, guarded: inForce() }
    }
  }
}

/** Since Go 1.18 `and` stops at its first false argument: each runs under the guards before it. */
function parseCondition(pipeline: Slice, outer: ReadonlySet<string>): Condition {
  const guard = guardOf(pipeline)
  if (guard) return { parts: [], holds: new Set([guard]), fails: NONE }

  const args = splitArgs(unwrap(pipeline))
  if (args?.[0]?.text === "not" && args.length === 2) {
    const negated = guardOf(args[1]!)
    if (negated) return { parts: [], holds: NONE, fails: new Set([negated]) }
  }
  if (args?.[0]?.text === "and") {
    const held = new Set<string>()
    const parts: GuardedCode[] = []
    for (const arg of args.slice(1)) {
      parts.push({ code: arg, guarded: union(outer, held) })
      const argGuard = guardOf(arg)
      if (argGuard) held.add(argGuard)
    }
    return { parts, holds: held, fails: NONE }
  }

  return { parts: [{ code: pipeline, guarded: outer }], holds: NONE, fails: NONE }
}

function guardOf(expr: Slice): string | undefined {
  const args = splitArgs(unwrap(expr))
  if (args?.length !== 3 || args[0]!.text !== "hasKey") return undefined
  const [, written] = GUARDED_MAP_PATTERN.exec(unwrap(args[1]!).text) ?? []
  const [, quoted, backquoted] = GUARDED_KEY_PATTERN.exec(args[2]!.text) ?? []
  const key = quoted ?? backquoted
  if (!written || !key) return undefined
  return guardKey(toBlockId(written), key)
}

function splitArgs(pipeline: Slice): Slice[] | undefined {
  const { text } = pipeline
  const args: Slice[] = []
  let depth = 0
  let start = -1
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (depth === 0 && /\s/.test(char)) {
      if (start >= 0) args.push(sliceOf(pipeline, start, i))
      start = -1
      continue
    }
    if (depth === 0 && char === "|") return undefined
    if (start < 0) start = i
    if (char === '"' || char === "`" || char === "'") {
      i = closingQuote(text, i)
      if (i < 0) return undefined
    } else if (char === "(") {
      depth++
    } else if (char === ")" && --depth < 0) {
      return undefined
    }
  }
  if (depth !== 0) return undefined
  if (start >= 0) args.push(sliceOf(pipeline, start))
  return args
}

function unwrap(expr: Slice): Slice {
  const inner = trimmed(expr)
  const { text } = inner
  const closes = closingParens(text)
  let start = 0
  let end = text.length
  while (text[start] === "(" && closes.get(start) === end - 1) {
    start++
    end--
    while (start < end && /\s/.test(text[start]!)) start++
    while (end > start && /\s/.test(text[end - 1]!)) end--
  }
  return sliceOf(inner, start, end)
}

function closingParens(code: string): ReadonlyMap<number, number> {
  const closes = new Map<number, number>()
  const open: number[] = []
  for (let i = 0; i < code.length; i++) {
    const char = code[i]
    if (char === '"' || char === "`" || char === "'") {
      i = closingQuote(code, i)
      if (i < 0) break
    } else if (char === "(") {
      open.push(i)
    } else if (char === ")") {
      const opened = open.pop()
      if (opened !== undefined) closes.set(opened, i)
    }
  }
  return closes
}

function closingQuote(code: string, open: number): number {
  const quote = code[open]
  for (let i = open + 1; i < code.length; i++) {
    if (code[i] === "\\" && quote !== "`") i++
    else if (code[i] === quote) return i
  }
  return -1
}

function union(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  if (b.size === 0) return a
  if (a.size === 0) return b
  return new Set([...a, ...b])
}
