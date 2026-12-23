import { Redacted, Result, Schema } from "effect"
import { BlockId, type TaskReads } from "@runbooks/blocks-core/contract"
import { type FieldValue, isTemplateTrue, templateText } from "@runbooks/blocks-core/form"
import { maskOutput } from "../domain/exec/outputValues.ts"

export type ValueNames = "inputs" | "boilerplate"

export type Reference =
  | { readonly _tag: "Input"; readonly path: ReadonlyArray<string> }
  | {
      readonly _tag: "Output"
      readonly block: BlockId
      readonly blockAsWritten: string
      readonly key: string
    }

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

/** Every reader of the `{{ }}` actions in a runbook's own text reads them here. */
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

export const holdsAction = (text: string): boolean => text.includes("{{")

/** Either end of an action, closed or not. */
export const holdsBraces = (text: string): boolean => holdsAction(text) || text.includes("}}")

/** The text as a template that renders it, its braces and all. */
export const escapedActions = (text: string): string => text.replaceAll("{{", '{{ "{{" }}')

export function maskActions(text: string, mask: string): string {
  let masked = ""
  let at = 0
  for (const span of actionSpans(text)) {
    if (span._tag !== "Action") continue
    masked += text.slice(at, span.start) + mask.repeat(span.end - span.start)
    at = span.end
  }
  return masked + text.slice(at)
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

export interface TemplateProblem {
  readonly at: number
  readonly message: string
}

export interface TemplatePolicy {
  readonly names: ValueNames
  readonly conditions: boolean
  readonly strict: boolean
}

export type LenientPolicy = TemplatePolicy & { readonly strict: false }

export const ENV_POLICY = {
  names: "inputs",
  conditions: true,
  strict: true,
} as const satisfies TemplatePolicy
export const SHOWN_POLICY: LenientPolicy = { names: "inputs", conditions: true, strict: false }
export const DEFAULT_POLICY: LenientPolicy = {
  names: "boilerplate",
  conditions: true,
  strict: false,
}
export const ONE_VALUE_POLICY = {
  names: "inputs",
  conditions: false,
  strict: true,
} as const satisfies TemplatePolicy
export const ONE_BOILERPLATE_VALUE_POLICY = {
  ...ONE_VALUE_POLICY,
  names: "boilerplate",
} as const satisfies TemplatePolicy

export interface Ref {
  readonly _tag: "Ref"
  readonly source: Reference
  readonly written: string
  readonly code: string
  readonly at: number
  readonly trimBefore: boolean
  readonly trimAfter: boolean
}

export interface Arm {
  readonly condition: Condition
  readonly at: number
  readonly body: TemplateBody
}

export type TemplateNode =
  | { readonly _tag: "Text"; readonly text: string }
  | Ref
  | {
      readonly _tag: "If"
      readonly arms: ReadonlyArray<Arm>
      readonly otherwise: TemplateBody | undefined
    }
  | {
      readonly _tag: "Written"
      readonly text: string
      readonly refs: ReadonlyArray<Reference>
      /** `refs` come from a search of an action Runbooks does not read, not from a value or condition it does. */
      readonly scanned: boolean
    }

export type TemplateBody = ReadonlyArray<TemplateNode>

export interface Template {
  readonly nodes: TemplateBody
  readonly unclosed: boolean
}

const MAX_DEPTH = 100

const GUIDE =
  'A `{{ }}` may hold a value, `{{ .inputs.<name> }}` or `{{ .outputs.<block>.<key> }}`, or `if`, `else if`, `else` and `end`, with a value, or `eq` or `ne` of two values, as the condition. To write `{{` as text, write `{{ "{{" }}`.'

const problemAt = (at: number, kind: string, guide = false): TemplateProblem => ({
  at,
  message: `The \`{{ }}\` at character ${at + 1} is ${kind}${guide ? `, which Runbooks can't use here. ${GUIDE}` : "."}`,
})

function refusedKind(code: string): string {
  const bare = blankConstants(code)
  if (/^(if|else\s+if)\b/.test(bare))
    return "an if whose condition is not a value, or `eq` or `ne` of two values"
  if (bare.includes("|")) return "a pipe"
  const word = /^[A-Za-z_]\w*/.exec(bare)?.[0]
  if (word === "eq" || word === "ne") return "an `eq` or `ne` outside an if"
  if (word !== undefined) return "a function other than `eq` or `ne`"
  return "a name that is not an input or an output"
}

function pairing(actions: ReadonlyArray<TemplateAction>): TemplateProblem | undefined {
  const open: Array<{ readonly at: number; otherwise: boolean }> = []
  for (const { holds, start } of actions) {
    if (holds._tag === "If" && !holds.elseIf) {
      if (open.length >= MAX_DEPTH) return problemAt(start, `an if inside ${MAX_DEPTH} others`)
      open.push({ at: start, otherwise: false })
    } else if (holds._tag === "If" || holds._tag === "Else") {
      const top = open.at(-1)
      const word = holds._tag === "If" ? "an else if" : "an else"
      if (top === undefined) return problemAt(start, `${word} outside an if`)
      if (top.otherwise) return problemAt(start, `${word} after an else`)
      if (holds._tag === "Else") top.otherwise = true
    } else if (holds._tag === "End" && open.pop() === undefined)
      return problemAt(start, "an end outside an if")
  }
  const last = open.at(-1)
  return last === undefined ? undefined : problemAt(last.at, "an if with no end")
}

type Item =
  | { readonly _tag: "Text"; text: string }
  | { readonly _tag: "Action"; readonly action: TemplateAction }

interface Frame {
  readonly parent: TemplateNode[]
  readonly arms: Arm[]
  condition: Condition
  at: number
  body: TemplateNode[]
  otherwise: TemplateNode[] | undefined
}

export function parseTemplate(
  text: string,
  policy: TemplatePolicy,
): Result.Result<Template, TemplateProblem> {
  const items: Item[] = []
  let at = 0
  let unclosed = false
  for (const action of templateActions(text, policy.names)) {
    if (action._tag === "Unclosed") {
      if (policy.strict)
        return Result.fail({
          at: action.start,
          message: `The \`{{\` at character ${action.start + 1} is not closed with \`}}\`.`,
        })
      unclosed = true
      continue
    }
    items.push({ _tag: "Text", text: text.slice(at, action.start) }, { _tag: "Action", action })
    at = action.end
  }
  items.push({ _tag: "Text", text: text.slice(at) })

  const actions = items.flatMap((item) => (item._tag === "Action" ? [item.action] : []))
  if (policy.strict) {
    for (const { holds, start, written, trimBefore, trimAfter } of actions) {
      if (holds._tag === "Other")
        return Result.fail(
          problemAt(start, refusedKind(codeOf(written, trimBefore, trimAfter)), true),
        )
      if (
        !policy.conditions &&
        (holds._tag === "If" || holds._tag === "Else" || holds._tag === "End")
      )
        return Result.fail(
          problemAt(
            start,
            holds._tag === "If" ? "an if" : holds._tag === "Else" ? "an else" : "an end",
            true,
          ),
        )
    }
  }
  const unpaired = policy.conditions ? pairing(actions) : undefined
  if (policy.strict && unpaired !== undefined) return Result.fail(unpaired)
  const structured = policy.conditions && unpaired === undefined

  for (const [index, item] of items.entries()) {
    if (item._tag !== "Action") continue
    const { holds, trimBefore, trimAfter } = item.action
    const evaluated =
      holds._tag === "Comment" ||
      holds._tag === "Constant" ||
      (structured && (holds._tag === "If" || holds._tag === "Else" || holds._tag === "End"))
    if (!evaluated) continue
    const before = items[index - 1]
    const after = items[index + 1]
    if (trimBefore && before?._tag === "Text") before.text = before.text.replace(TRAILING_SPACE, "")
    if (trimAfter && after?._tag === "Text") after.text = after.text.replace(LEADING_SPACE, "")
  }

  const root: TemplateNode[] = []
  const frames: Frame[] = []
  let body = root
  for (const item of items) {
    if (item._tag === "Text") {
      body.push({ _tag: "Text", text: item.text })
      continue
    }
    const { holds, written, start, trimBefore, trimAfter } = item.action
    switch (holds._tag) {
      case "Comment":
        break
      case "Constant":
        body.push({ _tag: "Text", text: holds.text })
        break
      case "Input":
      case "Output":
        body.push({
          _tag: "Ref",
          source: holds,
          written,
          code: codeOf(written, trimBefore, trimAfter),
          at: start,
          trimBefore,
          trimAfter,
        })
        break
      case "If":
      case "Else":
      case "End": {
        if (!structured) {
          body.push({
            _tag: "Written",
            text: written,
            refs: holds._tag === "If" ? operandsOf(holds.condition).filter(isReference) : [],
            scanned: false,
          })
          break
        }
        if (holds._tag === "If" && !holds.elseIf) {
          const frame: Frame = {
            parent: body,
            arms: [],
            condition: holds.condition,
            at: start,
            body: [],
            otherwise: undefined,
          }
          frames.push(frame)
          body = frame.body
          break
        }
        const frame = frames.at(-1)!
        if (holds._tag === "End") {
          if (frame.otherwise === undefined)
            frame.arms.push({ condition: frame.condition, at: frame.at, body: frame.body })
          frames.pop()
          body = frame.parent
          body.push({ _tag: "If", arms: frame.arms, otherwise: frame.otherwise })
          break
        }
        frame.arms.push({ condition: frame.condition, at: frame.at, body: frame.body })
        if (holds._tag === "Else") {
          frame.otherwise = []
          body = frame.otherwise
        } else {
          frame.condition = holds.condition
          frame.at = start
          frame.body = []
          body = frame.body
        }
        break
      }
      case "Other":
        body.push({
          _tag: "Written",
          text: written,
          refs: writtenReferences(written),
          scanned: true,
        })
        break
    }
  }
  return Result.succeed({ nodes: root, unclosed })
}

export const templateOf = (text: string, policy: LenientPolicy): Template =>
  Result.getOrElse(parseTemplate(text, policy), () => ({
    nodes: [{ _tag: "Text", text }],
    unclosed: false,
  }))

const codeOf = (written: string, trimBefore: boolean, trimAfter: boolean): string =>
  written.slice(trimBefore ? 3 : 2, written.length - (trimAfter ? 3 : 2)).trim()

function writtenReferences(written: string): ReadonlyArray<Reference> {
  return Array.from(blankConstants(written).matchAll(REFERENCE_PATTERN), (found) =>
    found[1] !== undefined
      ? { _tag: "Input", path: found[1].split(".") }
      : { _tag: "Output", block: toBlockId(found[2]!), blockAsWritten: found[2]!, key: found[3]! },
  )
}

export interface Mention {
  readonly reference: Reference
  readonly asWritten: boolean
}

export function references(template: Template): ReadonlyArray<Mention> {
  const found: Mention[] = []
  const walk = (body: TemplateBody): void => {
    for (const node of body) {
      switch (node._tag) {
        case "Text":
          break
        case "Ref":
          found.push({ reference: node.source, asWritten: false })
          break
        case "Written":
          for (const reference of node.refs) found.push({ reference, asWritten: node.scanned })
          break
        case "If":
          for (const arm of node.arms) {
            for (const operand of operandsOf(arm.condition))
              if (isReference(operand)) found.push({ reference: operand, asWritten: false })
            walk(arm.body)
          }
          if (node.otherwise !== undefined) walk(node.otherwise)
          break
      }
    }
  }
  walk(template.nodes)
  return found
}

export const holdsReference = (text: string): boolean =>
  references(templateOf(text, SHOWN_POLICY)).length > 0

export function fillable(template: Template): boolean {
  const clean = (body: TemplateBody): boolean =>
    body.every((node) =>
      node._tag === "Written"
        ? false
        : node._tag === "If"
          ? node.arms.every((arm) => clean(arm.body)) && clean(node.otherwise ?? [])
          : true,
    )
  return !template.unclosed && clean(template.nodes)
}

const isReference = (operand: Operand): operand is Reference => operand._tag !== "Constant"

const operandsOf = (condition: Condition): ReadonlyArray<Operand> =>
  condition._tag === "Set" ? [condition.operand] : [condition.left, condition.right]

export type ValueSources = Pick<TaskReads, "values" | "outputs" | "notDone">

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

export interface Found {
  readonly value: FieldValue
  readonly sensitive: boolean
}

export type Looked = Found | "missing" | "waiting"

/** `decides` is true when the value picks a branch, and false when it is put in the text. */
export type Lookup = (reference: Reference, decides: boolean) => Looked

/** "show" masks a sensitive value in the text and in a comparison. "use" keeps every value as it is. */
export type EvaluateMode = "show" | "use"

export type Piece =
  | { readonly _tag: "Text"; readonly text: string }
  | {
      readonly _tag: "Ref"
      readonly ref: Ref
      readonly text: string
      readonly read: Looked | undefined
    }

export interface Missing {
  readonly source: Reference
  readonly written: string
}

/** A condition that waits ends the reads of its `if`: no arm is picked. */
export interface Hold {
  readonly reference: Reference
  readonly decides: boolean
}

export interface Evaluated {
  readonly text: string
  readonly pieces: ReadonlyArray<Piece>
  readonly missing: ReadonlyArray<Missing>
  readonly holds: ReadonlyArray<Hold>
  readonly sensitive: boolean
  readonly waiting: boolean
  readonly over: boolean
}

function append(pieces: Piece[], piece: Piece): void {
  if (piece._tag === "Ref") {
    pieces.push(piece)
    return
  }
  if (piece.text === "") return
  const last = pieces.at(-1)
  if (last?._tag === "Text")
    pieces[pieces.length - 1] = { _tag: "Text", text: last.text + piece.text }
  else pieces.push(piece)
}

const isFound = (read: Looked): read is Found => read !== "missing" && read !== "waiting"

export const writtenOf = (reference: Reference): string =>
  reference._tag === "Input"
    ? `.inputs.${reference.path.join(".")}`
    : `.outputs.${reference.blockAsWritten}.${reference.key}`

export function evaluate(
  template: Template,
  lookup: Lookup,
  mode: EvaluateMode,
  limit = Number.POSITIVE_INFINITY,
): Evaluated {
  const pieces: Piece[] = []
  const missing: Missing[] = []
  const holds = new Map<string, Hold>()
  const reads = new Map<Ref, Looked>()
  let sensitive = false
  let waiting = false
  let undecided = false
  let over = false
  let size = 0

  const record = (reference: Reference, decides: boolean): void => {
    const key = `${decides ? "?" : "="}${writtenOf(reference)}`
    if (!holds.has(key)) holds.set(key, { reference, decides })
  }
  const read = (reference: Reference, decides: boolean): Looked => {
    record(reference, decides)
    const got = lookup(reference, decides)
    if (got === "waiting") waiting = true
    else if (got !== "missing" && got.sensitive) sensitive = true
    return got
  }
  const readRef = (ref: Ref): Looked => {
    const held = reads.get(ref)
    if (held !== undefined) return held
    const got = read(ref.source, false)
    reads.set(ref, got)
    if (got === "missing") missing.push({ source: ref.source, written: ref.written })
    return got
  }
  const textOf = ({ value, sensitive: secret }: Found): string => {
    const text = templateText(value)
    return mode === "show" && secret ? maskOutput(Redacted.make(text)) : text
  }
  const decide = (reference: Reference): Looked => {
    const got = read(reference, true)
    if (got === "waiting") undecided = true
    if (got === "missing" && mode === "use")
      missing.push({ source: reference, written: writtenOf(reference) })
    return got
  }
  const operandText = (operand: Operand): string => {
    if (operand._tag === "Constant") return operand.text
    const got = decide(operand)
    return isFound(got) ? textOf(got) : ""
  }
  const isTrue = (condition: Condition): boolean => {
    if (condition._tag === "Compare")
      return (operandText(condition.left) === operandText(condition.right)) === condition.equal
    const { operand } = condition
    if (operand._tag === "Constant") return isTemplateTrue(operand.text)
    const got = decide(operand)
    return isFound(got) && isTemplateTrue(got.value)
  }
  const add = (piece: Piece): void => {
    if (over) return
    size += piece.text.length
    if (size > limit) over = true
    else append(pieces, piece)
  }
  const run = (body: TemplateBody): void => {
    for (const [index, node] of body.entries()) {
      if (over) return
      switch (node._tag) {
        case "Text": {
          const before = body[index - 1]
          const after = body[index + 1]
          let { text } = node
          if (before?._tag === "Ref" && before.trimAfter && isFound(readRef(before)))
            text = text.replace(LEADING_SPACE, "")
          if (after?._tag === "Ref" && after.trimBefore && isFound(readRef(after)))
            text = text.replace(TRAILING_SPACE, "")
          add({ _tag: "Text", text })
          break
        }
        case "Ref": {
          const got = readRef(node)
          const text = isFound(got)
            ? textOf(got)
            : got === "missing" && mode === "show"
              ? node.written
              : ""
          add({ _tag: "Ref", ref: node, text, read: got })
          break
        }
        case "Written":
          for (const reference of node.refs) record(reference, false)
          add({ _tag: "Text", text: node.text })
          break
        case "If": {
          undecided = false
          let taken: (typeof node.arms)[number] | undefined
          for (const arm of node.arms) {
            const picked = isTrue(arm.condition)
            if (undecided) break
            if (picked) {
              taken = arm
              break
            }
          }
          if (undecided) break
          run(taken === undefined ? (node.otherwise ?? []) : taken.body)
          break
        }
      }
    }
  }
  run(template.nodes)
  return {
    text: pieces.map((piece) => piece.text).join(""),
    pieces,
    missing,
    holds: [...holds.values()],
    sensitive,
    waiting,
    over,
  }
}

export function largestArm(
  template: Template,
  weigh: (piece: Piece) => number,
): ReadonlyArray<Piece> {
  const collect = (body: TemplateBody): Piece[] => {
    const pieces: Piece[] = []
    for (const node of body) {
      switch (node._tag) {
        case "Text":
          append(pieces, { _tag: "Text", text: node.text })
          break
        case "Written":
          append(pieces, { _tag: "Text", text: node.text })
          break
        case "Ref":
          append(pieces, { _tag: "Ref", ref: node, text: "", read: undefined })
          break
        case "If": {
          let largest: Piece[] = []
          let most = -1
          for (const arm of [...node.arms.map(({ body: inner }) => inner), node.otherwise ?? []]) {
            const arms = collect(arm)
            const weight = arms.reduce((sum, piece) => sum + weigh(piece), 0)
            if (weight > most) {
              largest = arms
              most = weight
            }
          }
          for (const piece of largest) append(pieces, piece)
          break
        }
      }
    }
    return pieces
  }
  return collect(template.nodes)
}

export type Presence = "done" | "notDone" | "none"

export type Decided<A> =
  | { readonly _tag: "Value"; readonly value: A }
  | { readonly _tag: "Empty" | "Waiting" | "Missing" }

/** A deciding read of what is done but empty is empty, of what is not done it waits, and of what doesn't exist it is missing. */
export function decidedRead<A>(value: A | undefined, at: Presence, decides: boolean): Decided<A> {
  if (decides && at === "notDone") return { _tag: "Waiting" }
  if (value !== undefined) return { _tag: "Value", value }
  return { _tag: decides && at === "done" ? "Empty" : "Missing" }
}

const lookedFrom = (read: Decided<FieldValue>): Looked => {
  switch (read._tag) {
    case "Value":
      return { value: read.value, sensitive: false }
    case "Empty":
      return { value: "", sensitive: false }
    case "Waiting":
      return "waiting"
    case "Missing":
      return "missing"
  }
}

export const sourcesLookup =
  (sources: ValueSources): Lookup =>
  (reference, decides) => {
    if (reference._tag === "Output") {
      const outputs = sources.outputs.get(reference.block)
      const value = outputs?.get(reference.key)
      return lookedFrom(
        decidedRead(
          value === undefined ? undefined : Redacted.value(value),
          outputs === undefined ? "notDone" : "done",
          decides,
        ),
      )
    }
    const [name, ...keys] = reference.path
    const field = sources.values.get(name!)
    const value = valueAt(field === undefined ? undefined : Redacted.value(field), keys)
    return lookedFrom(
      decidedRead(
        value,
        field === undefined ? "none" : sources.notDone?.has(name!) ? "notDone" : "done",
        decides,
      ),
    )
  }

export const REFERENCE_PATTERN =
  /\.inputs\.([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)|\.outputs\.([a-zA-Z0-9_-]+)\.(\w+)/g
const INPUT = /^\.inputs((?:\.[A-Za-z0-9_-]+)+)$/
const OUTPUT = /^\.outputs\.([A-Za-z0-9_-]+)\.(\w+)$/

export function outputNamed(
  code: string,
): { readonly block: string; readonly key: string } | undefined {
  const [, block, key] = OUTPUT.exec(code) ?? []
  return block === undefined || key === undefined ? undefined : { block, key }
}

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
  if (output)
    return {
      _tag: "Output",
      block: toBlockId(output[1]!),
      blockAsWritten: output[1]!,
      key: output[2]!,
    }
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
