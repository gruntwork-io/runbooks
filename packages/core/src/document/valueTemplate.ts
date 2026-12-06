/**
 * Text whose `{{ }}` name values, as a block's `env` values are written:
 * `{{ .inputs.<name> }}` and `{{ .outputs.<block>.<key> }}`. It is the part
 * of Go's template language whose result needs no template engine: text,
 * references, template comments, string constants (`{{ "{{" }}`,
 * ``{{`{{.Names}}`}}``), and the `{{-` and `-}}` trims, which drop the white
 * space beside them. Any other action (`if`, a pipe, a function) is refused.
 *
 * The same reading of the actions serves the fill of the text a block shows
 * and a credential block's props (fill.ts), which also takes today's
 * conditionals: `if`, `else if`, `else` and `end`, with `eq` and `ne`.
 */
import { Redacted, Result, Schema } from "effect"
import { BlockId, type BlockOutputs, type TaskValues } from "@runbooks/blocks-core/contract"
import { type FieldValue, templateText } from "@runbooks/blocks-core/form"

/**
 * How a template names a form's values: `inputs`, only under `.inputs`, as
 * a block's props, the text it shows and its `env` do; `boilerplate`, also
 * by name at the top (`.Name`, `.Tags.env`), as a boilerplate config's
 * defaults and a template's files do. `.inputs` and `.outputs` are never a
 * name.
 */
export type ValueNames = "inputs" | "boilerplate"

/** A reference to a value, as an action or a condition holds it. */
type Reference =
  /** `.inputs.<name>`, or a map field's key: `.inputs.tags.env`. */
  | { readonly _tag: "Input"; readonly path: ReadonlyArray<string> }
  | { readonly _tag: "Output"; readonly block: BlockId; readonly key: string }

/** What a condition compares: a reference's value, or a double-quoted string's text. */
export type Operand = Reference | { readonly _tag: "Constant"; readonly text: string }

/** An `if` condition as today's app evaluates it in the text a block shows. */
export type Condition =
  /** True as Go's `if` decides on the operand's value (`isTemplateTrue`): not false, 0, or an empty text, list or map. */
  | { readonly _tag: "Set"; readonly operand: Operand }
  /** `eq` (`equal`) or `ne` of two operands. */
  | {
      readonly _tag: "Compare"
      readonly equal: boolean
      readonly left: Operand
      readonly right: Operand
    }

/** What an action holds. */
export type ActionHolds =
  | { readonly _tag: "Comment" }
  /** A string constant: its text. */
  | { readonly _tag: "Constant"; readonly text: string }
  | Reference
  /** `if` or `else if` with a condition the fill evaluates (fill.ts). */
  | { readonly _tag: "If"; readonly elseIf: boolean; readonly condition: Condition }
  | { readonly _tag: "Else" }
  | { readonly _tag: "End" }
  /** Anything else: another condition, a pipe, a function, or text for another tool. */
  | { readonly _tag: "Other" }

/** One `{{ }}` action in a text. */
export interface TemplateAction {
  readonly _tag: "Action"
  /** The index of its `{{`, and the index after its `}}`. */
  readonly start: number
  readonly end: number
  /** As written, from `{{` to `}}`. */
  readonly written: string
  readonly trimBefore: boolean
  readonly trimAfter: boolean
  readonly holds: ActionHolds
}

/** A `{{` with no `}}` after it. */
export interface UnclosedAction {
  readonly _tag: "Unclosed"
  readonly start: number
}

/** Where an action is in a template: its code runs from `codeStart` to `codeEnd`, its trim markers left out. */
export interface ActionSpan {
  readonly _tag: "Action"
  /** The index of its `{{`. */
  readonly start: number
  readonly codeStart: number
  readonly codeEnd: number
  /** The index after its `}}`. */
  readonly end: number
  readonly trimBefore: boolean
  readonly trimAfter: boolean
}

/**
 * Where each action in `text` is, in order, as Go reads them: a `}}` inside
 * a string constant or a comment does not close its action, and a trim
 * marker is a `-` with a space on its inner side. An unclosed `{{` is
 * followed by the actions after it, as text that is not a template would
 * read. Every reader of a template's actions reads them here.
 */
export function* actionSpans(text: string): Generator<ActionSpan | UnclosedAction> {
  // How the scans for each action's end have read the text (`actionEnd`), made once there is a `{{`.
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

/** Each action in `text`, in order, as `actionSpans` finds them, with what each holds, its values named as `names` says. */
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

/** A reference to a value, and the index of its `{{` in the template. */
export interface ValueReference {
  /** As written, for a message. */
  readonly written: string
  readonly at: number
  readonly source: Extract<ActionHolds, { readonly _tag: "Input" | "Output" }>
}

/** A template's text, in order, with each reference apart. */
export type TemplatePart =
  | { readonly _tag: "Text"; readonly text: string }
  | ({ readonly _tag: "Reference" } & ValueReference)

/** Why a template cannot be filled in, and the index in it where that starts. */
export interface TemplateProblem {
  readonly at: number
  readonly message: string
}

/**
 * The template as text and references, its trims applied and its comments
 * and constants made text. The first action Runbooks cannot fill in, or an
 * unclosed `{{`, is the problem.
 */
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
          // Nothing of the action is quoted: it may hold a secret, quoted or not.
          message: `The \`{{ }}\` at character ${action.start + 1} is not a value Runbooks can insert. A \`{{ }}\` may name a value, \`{{ .inputs.<name> }}\` or \`{{ .outputs.<block>.<key> }}\`, and nothing else: no condition, pipe or function. To write \`{{\` as text, write \`{{ "{{" }}\`.`,
        })
    }
  }
  text += template.slice(at)
  if (text !== "") parts.push({ _tag: "Text", text })
  return Result.succeed(parts)
}

/**
 * What a template's references read: the block's values and the outputs its
 * templates name, each redacted, as the task reads them.
 */
export interface ValueSources {
  readonly values: TaskValues
  readonly outputs: BlockOutputs
}

/**
 * What `{{ .inputs.<name>.<keys> }}` reads in a field's `value`: the value
 * itself, or, for each key, the map's entry, as `.inputs.tags.env` reads
 * `env`. Undefined where there is none.
 */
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

/** The value a reference names, as text, redacted. */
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

/** `template` with each reference replaced by its value, redacted. */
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
/** A value by name at the top, as boilerplate reads it: a Go identifier, then a map's keys. */
const NAMED = /^\.([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_-]+)*)$/
/** An operand of a condition: a reference, or a double-quoted string, as today's app reads one. */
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
/** White space as Go's template trim markers trim it. */
const LEADING_SPACE = /^[ \t\r\n]+/
const TRAILING_SPACE = /[ \t\r\n]+$/
const isSpace = (char: string | undefined) =>
  char === " " || char === "\t" || char === "\r" || char === "\n"

/**
 * How a scan for an action's `}}` reads the text at an index: as code, as a
 * comment, as code after a comment, or inside a constant, by its quote. Each
 * is a bit of the byte `taken` holds for the index.
 */
const CODE = 1
const COMMENT = 2
const AFTER_COMMENT = 4
const DOUBLE_QUOTED = 8
const SINGLE_QUOTED = 16
const RAW_QUOTED = 32

/** How a scan reads inside the constant that opens with `quote`. */
const readingConstant = (quote: string | undefined): number =>
  quote === '"' ? DOUBLE_QUOTED : quote === "'" ? SINGLE_QUOTED : RAW_QUOTED

/** Whether a scan read the index `at` as `reading` before, marking that it is read so now. */
function readBefore(taken: Uint8Array, at: number, reading: number): boolean {
  const before = taken[at] ?? 0
  taken[at] = before | reading
  return (before & reading) !== 0
}

/**
 * The index of the `}}` that closes the action whose code starts at `start`, or -1.
 *
 * `taken` is shared by the scans of one text. It holds, for each index, the
 * ways a scan has read it. A scan goes on from an index as any scan that
 * read it that way did, so one that reaches an index an earlier scan read
 * that way ends as that scan did, without a `}}`: a scan that found one is
 * followed only by scans that start after it. A text is read once in each
 * way an index can be read, where a scan from each `{{` read it again from
 * each, as `{{ ` repeated before a stray `"` made it.
 */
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

/**
 * `code` with each string or character constant, quotes included, blanked
 * to spaces, so a search of it finds only what Go runs. It keeps `code`'s
 * length, so an index into it is one into `code`. A constant left open
 * blanks the rest.
 */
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

/**
 * The index after the constant that starts with the quote at `start`, or -1.
 * With `taken`, a constant read at an index the scans read before as one
 * has no end either (`actionEnd`).
 */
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

/** What an action's code, its trims and spaces removed, holds. */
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

/** The condition `code` is, if it is one the fill evaluates. */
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
    // A Go-only escape, which the fill leaves as written.
    return undefined
  }
}
