import { Redacted, Result, Schema } from "effect"
import { BlockId, type BlockOutputs, type TaskValues } from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"

export type ValueNames = "inputs" | "boilerplate"

type Reference =
  | { readonly _tag: "Input"; readonly path: ReadonlyArray<string> }
  | { readonly _tag: "Output"; readonly block: BlockId; readonly key: string }

export type Operand = Reference | { readonly _tag: "Constant"; readonly text: string }

export type Condition =
  | { readonly _tag: "Set"; readonly operand: Operand }
  | {
      readonly _tag: "Compare"
      readonly equal: boolean
      readonly left: Operand
      readonly right: Operand
    }

export type ActionHolds =
  | { readonly _tag: "Comment" }
  | { readonly _tag: "Constant"; readonly text: string }
  | Reference
  | { readonly _tag: "If"; readonly elseIf: boolean; readonly condition: Condition }
  | { readonly _tag: "Else" }
  | { readonly _tag: "End" }
  | { readonly _tag: "Other" }

export interface TemplateAction {
  readonly _tag: "Action"
  readonly start: number
  readonly end: number
  readonly written: string
  readonly trimBefore: boolean
  readonly trimAfter: boolean
  readonly holds: ActionHolds
}

export interface UnclosedAction {
  readonly _tag: "Unclosed"
  readonly start: number
}

export interface ActionSpan {
  readonly _tag: "Action"
  readonly start: number
  readonly codeStart: number
  readonly codeEnd: number
  readonly end: number
  readonly trimBefore: boolean
  readonly trimAfter: boolean
}

/** Every reader of a template's `{{ }}` actions reads them here. */
export function* actionSpans(text: string): Generator<ActionSpan | UnclosedAction> {
  let taken: Uint8Array | undefined
  let at = 0
  while (true) {
    const start = text.indexOf("{{", at)
    if (start < 0) return
    const trimBefore = text[start + 2] === "-" && isSpace(text[start + 3])
    const codeStart = start + (trimBefore ? 3 : 2)
    taken ??= new Uint8Array(text.length)
    const close = actionEnd(text, codeStart, taken)
    if (close < 0) {
      yield { _tag: "Unclosed", start }
      at = start + 2
      continue
    }
    const trimAfter = text[close - 1] === "-" && isSpace(text[close - 2])
    at = close + 2
    yield {
      _tag: "Action",
      start,
      codeStart,
      codeEnd: trimAfter ? close - 1 : close,
      end: at,
      trimBefore,
      trimAfter,
    }
  }
}

export function* templateActions(
  text: string,
  names: ValueNames = "inputs",
): Generator<TemplateAction | UnclosedAction> {
  for (const span of actionSpans(text)) {
    if (span._tag === "Unclosed") {
      yield span
      continue
    }
    const { start, end, trimBefore, trimAfter } = span
    yield {
      _tag: "Action",
      start,
      end,
      written: text.slice(start, end),
      trimBefore,
      trimAfter,
      holds: holdsOf(text.slice(span.codeStart, span.codeEnd).trim(), names),
    }
  }
}

export interface ValueReference {
  readonly written: string
  readonly at: number
  readonly source: Extract<ActionHolds, { readonly _tag: "Input" | "Output" }>
}

export type TemplatePart =
  | { readonly _tag: "Text"; readonly text: string }
  | ({ readonly _tag: "Reference" } & ValueReference)

export interface TemplateProblem {
  readonly at: number
  readonly message: string
}

export function parseValueTemplate(
  template: string,
): Result.Result<ReadonlyArray<TemplatePart>, TemplateProblem> {
  const parts: TemplatePart[] = []
  let text = ""
  let at = 0
  for (const action of templateActions(template)) {
    if (action._tag === "Unclosed")
      return Result.fail({ at: action.start, message: "A `{{` is not closed with `}}`." })
    const before = template.slice(at, action.start)
    text += action.trimBefore ? before.replace(TRAILING_SPACE, "") : before
    at = action.end
    if (action.trimAfter) at += (LEADING_SPACE.exec(template.slice(at))?.[0] ?? "").length
    const { holds, written } = action
    switch (holds._tag) {
      case "Comment":
        break
      case "Constant":
        text += holds.text
        break
      case "Input":
      case "Output":
        if (text !== "") parts.push({ _tag: "Text", text })
        text = ""
        parts.push({ _tag: "Reference", written, at: action.start, source: holds })
        break
      case "If":
      case "Else":
      case "End":
      case "Other":
        return Result.fail({
          at: action.start,
          message: `The \`{{ }}\` at character ${action.start + 1} is not a value Runbooks can insert. A \`{{ }}\` may name a value, \`{{ .inputs.<name> }}\` or \`{{ .outputs.<block>.<key> }}\`, and nothing else: no condition, pipe or function. To write \`{{\` as text, write \`{{ "{{" }}\`.`,
        })
    }
  }
  text += template.slice(at)
  if (text !== "") parts.push({ _tag: "Text", text })
  return Result.succeed(parts)
}

export interface ValueSources {
  readonly values: TaskValues
  readonly outputs: BlockOutputs
}

export function valueAt(
  value: FieldValue | undefined,
  keys: ReadonlyArray<string>,
): FieldValue | undefined {
  let at = value
  for (const key of keys) {
    at =
      at !== undefined && typeof at === "object" && !Array.isArray(at)
        ? Object.hasOwn(at, key)
          ? (at as { readonly [key: string]: FieldValue })[key]
          : undefined
        : undefined
  }
  return at
}

function valueOf(
  reference: ValueReference,
  sources: ValueSources,
): Result.Result<Redacted.Redacted<string>, TemplateProblem> {
  const { source, written, at } = reference
  if (source._tag === "Output") {
    const value = sources.outputs.get(source.block)?.get(source.key)
    return value === undefined
      ? Result.fail({
          at,
          message: `\`${written}\` names an output block ${source.block} has not given.`,
        })
      : Result.succeed(value)
  }
  const [name, ...keys] = source.path
  const field = sources.values.get(name!)
  const value = valueAt(field === undefined ? undefined : Redacted.value(field), keys)
  return value === undefined
    ? Result.fail({
        at,
        message: `\`${written}\` names no field of the forms this block reads (its \`inputsId\` forms and its own).`,
      })
    : Result.succeed(Redacted.make(templateText(value)))
}

export function renderValueTemplate(
  template: string,
  sources: ValueSources,
): Result.Result<Redacted.Redacted<string>, TemplateProblem> {
  const parsed = parseValueTemplate(template)
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  let text = ""
  for (const part of parsed.success) {
    if (part._tag === "Text") {
      text += part.text
      continue
    }
    const value = valueOf(part, sources)
    if (Result.isFailure(value)) return Result.fail(value.failure)
    text += Redacted.value(value.success)
  }
  return Result.succeed(Redacted.make(text))
}

const INPUT = /^\.inputs((?:\.[A-Za-z0-9_-]+)+)$/
const OUTPUT = /^\.outputs\.([A-Za-z0-9_-]+)\.(\w+)$/
const NAMED = /^\.([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_-]+)*)$/
const OPERANDS: Record<ValueNames, string> = {
  inputs: String.raw`(\.(?:inputs|outputs)\.[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*")`,
  boilerplate: String.raw`(\.[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*")`,
}
const BRANCH = /^(if|else\s+if)\s+([\s\S]+)$/
const COMPARE: Record<ValueNames, RegExp> = {
  inputs: new RegExp(String.raw`^(eq|ne)\s+${OPERANDS.inputs}\s+${OPERANDS.inputs}$`),
  boilerplate: new RegExp(
    String.raw`^(eq|ne)\s+${OPERANDS.boilerplate}\s+${OPERANDS.boilerplate}$`,
  ),
}
const BARE: Record<ValueNames, RegExp> = {
  inputs: new RegExp(String.raw`^${OPERANDS.inputs}$`),
  boilerplate: new RegExp(String.raw`^${OPERANDS.boilerplate}$`),
}
const toBlockId = Schema.decodeSync(BlockId)
const LEADING_SPACE = /^[ \t\r\n]+/
const TRAILING_SPACE = /[ \t\r\n]+$/
const isSpace = (char: string | undefined) =>
  char === " " || char === "\t" || char === "\r" || char === "\n"

const CODE = 1
const COMMENT = 2
const AFTER_COMMENT = 4
const DOUBLE_QUOTED = 8
const SINGLE_QUOTED = 16
const RAW_QUOTED = 32

const readingConstant = (quote: string | undefined): number =>
  quote === '"' ? DOUBLE_QUOTED : quote === "'" ? SINGLE_QUOTED : RAW_QUOTED

function readBefore(taken: Uint8Array, at: number, reading: number): boolean {
  const before = taken[at] ?? 0
  taken[at] = before | reading
  return (before & reading) !== 0
}

function actionEnd(text: string, start: number, taken: Uint8Array): number {
  let at = start
  while (at < text.length && isSpace(text[at])) at++
  let reading = CODE
  if (text.startsWith("/*", at)) {
    reading = COMMENT
    at += 2
  }
  while (at < text.length) {
    if (readBefore(taken, at, reading)) return -1
    const char = text[at]
    if (reading === COMMENT) {
      if (text.startsWith("*/", at)) {
        reading = AFTER_COMMENT
        at += 2
      } else at++
    } else if (reading === CODE && (char === "`" || char === '"' || char === "'")) {
      at = constantEnd(text, at, taken)
      if (at < 0) return -1
    } else if (text.startsWith("}}", at)) return at
    else at++
  }
  return -1
}

export function blankConstants(code: string): string {
  const kept: string[] = []
  let from = 0
  let at = 0
  while (at < code.length) {
    const char = code[at]
    if (char !== "`" && char !== '"' && char !== "'") {
      at++
      continue
    }
    const end = constantEnd(code, at)
    const stop = end < 0 ? code.length : end
    kept.push(code.slice(from, at), " ".repeat(stop - at))
    from = at = stop
  }
  kept.push(code.slice(from))
  return kept.join("")
}

function constantEnd(text: string, start: number, taken?: Uint8Array): number {
  const quote = text[start]
  const reading = readingConstant(quote)
  let at = start + 1
  while (at < text.length) {
    if (taken !== undefined && readBefore(taken, at, reading)) return -1
    const char = text[at]
    if (char === quote) return at + 1
    if (quote !== "`" && char === "\\") at++
    else if (quote !== "`" && char === "\n") return -1
    at++
  }
  return -1
}

function holdsOf(code: string, names: ValueNames): ActionHolds {
  if (code.startsWith("/*")) return { _tag: "Comment" }
  if (/^`[^`]*`$/.test(code)) return { _tag: "Constant", text: code.slice(1, -1) }
  if (code.startsWith('"') && code.endsWith('"')) {
    try {
      const constant: unknown = JSON.parse(code)
      if (typeof constant === "string") return { _tag: "Constant", text: constant }
    } catch {
      // Not a constant JSON can read, such as one with a Go-only escape.
    }
  }
  if (code === "else") return { _tag: "Else" }
  if (code === "end") return { _tag: "End" }
  const branch = BRANCH.exec(code)
  if (branch) {
    const condition = conditionOf(branch[2]!.trim(), names)
    return condition === undefined
      ? { _tag: "Other" }
      : { _tag: "If", elseIf: branch[1] !== "if", condition }
  }
  return referenceOf(code, names) ?? { _tag: "Other" }
}

function referenceOf(code: string, names: ValueNames): Reference | undefined {
  const input = INPUT.exec(code)
  if (input) return { _tag: "Input", path: input[1]!.slice(1).split(".") }
  const output = OUTPUT.exec(code)
  if (output) return { _tag: "Output", block: toBlockId(output[1]!), key: output[2]! }
  const named = names === "boilerplate" ? NAMED.exec(code) : null
  if (named === null || named[1] === "inputs" || named[1] === "outputs") return undefined
  return { _tag: "Input", path: code.slice(1).split(".") }
}

function conditionOf(code: string, names: ValueNames): Condition | undefined {
  const compare = COMPARE[names].exec(code)
  if (compare) {
    const left = operandOf(compare[2]!, names)
    const right = operandOf(compare[3]!, names)
    return left === undefined || right === undefined
      ? undefined
      : { _tag: "Compare", equal: compare[1] === "eq", left, right }
  }
  const bare = BARE[names].exec(code)
  const operand = bare === null ? undefined : operandOf(bare[1]!, names)
  return operand === undefined ? undefined : { _tag: "Set", operand }
}

function operandOf(code: string, names: ValueNames): Operand | undefined {
  if (!code.startsWith('"')) return referenceOf(code, names)
  try {
    const text: unknown = JSON.parse(code)
    return typeof text === "string" ? { _tag: "Constant", text } : undefined
  } catch {
    return undefined
  }
}
