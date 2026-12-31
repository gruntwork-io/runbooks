import { Result } from "effect"
import { type Document, isCollection, isMap, isScalar, isSeq, visit, type YAMLMap } from "yaml"
import { parseYaml, type YamlDataProblem } from "../../document/yamlData.ts"
import { writeOutAliases } from "./goAliases.ts"
import { collectionKeys } from "./goKeys.ts"

/** An unquoted value go-yaml reads as a number or a date, as it is written. */
export class Unquoted {
  readonly source: string
  constructor(source: string) {
    this.source = source
  }
}

const INTEGER = /^([-+]?)(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|0[0-7]*|[1-9][0-9]*)$/
const FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/
const DATE =
  /^(\d{4})-(\d{1,2})-(\d{1,2})(?:(?:[Tt](\d{1,2}):(\d{1,2}):(\d{1,2})(?:[.,]\d+)?(?:Z|[-+](\d{2}):(\d{2})))| +(\d{1,2}):(\d{1,2}):(\d{1,2})(?:[.,]\d+)?)?$/

const MOST_SIGNED = 2n ** 63n - 1n
const MOST_UNSIGNED = 2n ** 64n - 1n

/** A whole number go-yaml holds as one: an int64, or with no sign a uint64. It takes a sign after a lowercase `0b` or `0o` too. */
const wholeNumber = (plain: string): bigint | undefined => {
  const [, sign, digits] = INTEGER.exec(plain.replace(/^0([bo])([-+])/, "$20$1")) ?? []
  // BigInt takes quadratic time, so a number too long to fit never reaches it.
  if (digits === undefined || digits.replace(/^0[xXbBoO]?0*/, "").length > 64) return undefined
  const size = BigInt(/^0[0-7]/.test(digits) ? `0o${digits.slice(1)}` : digits)
  const value = sign === "-" ? -size : size
  const most = sign === "" ? MOST_UNSIGNED : MOST_SIGNED
  return value >= -MOST_SIGNED - 1n && value <= most ? value : undefined
}

const integerIn = (source: string): number | undefined => {
  const value = wholeNumber(source.replaceAll("_", ""))
  return value !== undefined && value <= MOST_SIGNED ? Number(value) : undefined
}

const isDate = (source: string): boolean => {
  const parts = DATE.exec(source)
  if (parts === null) return false
  const [
    year = 0,
    month = 0,
    day = 0,
    hour = 0,
    minute = 0,
    second = 0,
    zoneHour = 0,
    zoneMinute = 0,
    spacedHour = 0,
    spacedMinute = 0,
    spacedSecond = 0,
  ] = parts.slice(1).map((part) => Number(part ?? 0))
  const at = new Date(0)
  at.setUTCFullYear(year, month - 1, day)
  return (
    at.getUTCMonth() === month - 1 &&
    Math.max(hour, spacedHour) < 24 &&
    Math.max(minute, spacedMinute) < 60 &&
    Math.max(second, spacedSecond) < 60 &&
    zoneHour <= 24 &&
    zoneMinute <= 60
  )
}

const isNumber = (source: string): boolean => {
  if (!/^[-+.0-9]/.test(source)) return false
  if (source.startsWith(".") && /(?<![0-9])_|_(?![0-9])/.test(source)) return false
  const plain = source.replaceAll("_", "")
  return wholeNumber(plain) !== undefined || (FLOAT.test(plain) && Number.isFinite(Number(plain)))
}

const reread = (node: unknown, as: (source: string, value: unknown) => unknown): void => {
  if (!isScalar(node) || node.type !== "PLAIN" || node.tag !== undefined) return
  const { source, value } = node
  if (source === undefined) return
  const unbounded = typeof value === "number" && !Number.isFinite(value) && !/\d/.test(source)
  if (unbounded || isNumber(source) || isDate(source)) node.value = as(source, value)
  // A number to YAML 1.2 alone is text to go-yaml.
  else if (typeof value === "number") node.value = source
}

const asText = (node: unknown): void => {
  if (isSeq(node)) return node.items.forEach(asText)
  reread(node, (source) => new Unquoted(source))
}

const asInteger = (node: unknown): void =>
  reread(node, (source) => integerIn(source) ?? new Unquoted(source))

type Held = (whole: bigint) => number | string

const heldWhole: Held = (whole) =>
  String(Number(whole)) === String(whole) ? Number(whole) : String(whole)

const typesItsElements = (variable: YAMLMap): boolean => {
  const schema = variable.get("x-schema") ?? null
  return schema !== null && !(isMap(schema) && schema.items.length === 0)
}

/** Text only where the variable or its elements may hold text, or where a number too large to hold exactly is told to the person. */
const heldIn = (variable: YAMLMap): Held => {
  const type = variable.get("type")
  const holdsNumbers =
    type === "float" ||
    (type === "map" && !typesItsElements(variable)) ||
    (type === "list" && (variable.get("x-options") ?? null) === null && !typesItsElements(variable))
  return holdsNumbers ? Number : heldWhole
}

/** Reads each scalar under a node. A map's key is text, so it keeps its digits. */
const walk = (node: unknown, held: Held, scalar: (node: unknown, held: Held) => void): void => {
  if (isSeq(node)) return node.items.forEach((item) => walk(item, held, scalar))
  if (isMap(node))
    return node.items.forEach(({ key, value }) => {
      walk(key, heldWhole, scalar)
      walk(value, held, scalar)
    })
  scalar(node, held)
}

const goValue = (source: string, value: unknown, held: Held): unknown => {
  if (isDate(source)) return source
  const plain = source.replaceAll("_", "")
  const whole = wholeNumber(plain)
  if (whole === undefined) return FLOAT.test(plain) ? Number(plain) : value
  return held(whole)
}

const inFile = (node: unknown, held: Held): void =>
  reread(node, (source, value) => goValue(source, value, held))

const asValue = (node: unknown): void => walk(node, heldWhole, inFile)

const renumberText = (node: unknown): void => {
  if (isScalar(node) && typeof node.value === "string")
    reread(node, (source, value) => String(goValue(source, value, heldWhole)))
}

const choices =
  (item: (node: unknown) => void) =>
  (list: unknown): void => {
    if (!isSeq(list)) return
    for (const each of list.items)
      if (isMap(each) && each.has("value")) renumberText(each.get("value", true))
      else item(each)
  }

const asConditions = (node: unknown): void => {
  if (isMap(node)) for (const { value } of node.items) asValue(value)
}

type Reading = (node: unknown) => void
type Setting = (node: unknown, variable: YAMLMap) => void

const VARIABLE: Readonly<Record<string, Setting>> = {
  name: asText,
  description: asText,
  order: asInteger,
  options: choices(asValue),
  default: (node, variable) => walk(node, heldIn(variable), inFile),
  "x-options": choices(renumberText),
  "x-schema": asValue,
  "x-show-when": asConditions,
}

const eachOf =
  (settings: Readonly<Record<string, Setting>>): Reading =>
  (list) => {
    if (!isSeq(list)) return
    for (const entry of list.items)
      if (isMap(entry))
        for (const { key, value } of entry.items)
          if (isScalar(key) && Object.hasOwn(settings, String(key.value)))
            settings[String(key.value)]?.(value, entry)
  }

const SETTINGS: Readonly<Record<string, Reading>> = {
  variables: eachOf(VARIABLE),
  dependencies: eachOf({
    name: asText,
    "template-url": asText,
    "output-folder": asText,
    skip: asText,
    for_each: asText,
    for_each_reference: asText,
    var_files: asText,
    variables: eachOf(VARIABLE),
  }),
  skip_files: eachOf({ path: asText, not_path: asText, if: asText }),
}

const readSettings = (doc: Document, settings: Readonly<Record<string, Reading>>): void => {
  if (!isMap(doc.contents)) return
  for (const { key, value } of doc.contents.items)
    if (isScalar(key) && Object.hasOwn(settings, String(key.value)))
      settings[String(key.value)]?.(value)
}

const TOO_DEEP: YamlDataProblem = {
  message: "Its lists and maps are nested too deep to read.",
  offset: 0,
}

const keepDigits = (node: unknown, held: Held): void => {
  if (!isScalar(node)) return
  const { type, value, source } = node
  if (type !== "PLAIN" || typeof value !== "number" || source === undefined) return
  const whole = wholeNumber(source)
  if (whole !== undefined && Number(whole) === value) node.value = held(whole)
}

const withDigits = (node: unknown): void => walk(node, heldWhole, keepDigits)

const BLOCK_SETTINGS: Readonly<Record<string, Reading>> = {
  variables: eachOf({
    default: (node, variable) => walk(node, heldIn(variable), keepDigits),
    options: (node) => {
      if (isSeq(node)) node.items.forEach((item) => keepDigits(item, heldWhole))
    },
    "x-schema": withDigits,
    "x-show-when": withDigits,
  }),
}

/** For YAML read as YAML 1.2: in a variable's values, a whole number a JavaScript number would change keeps its digits where text is held. */
export const keepWholeNumbers = (doc: Document): Result.Result<void, YamlDataProblem> =>
  Result.mapError(
    Result.try(() => readSettings(doc, BLOCK_SETTINGS)),
    () => TOO_DEEP,
  )

/** Makes the document hold what go-yaml reads in the text, or gives what go-yaml would refuse or read as different data. */
export const readAsGoYaml = (doc: Document, text: string): ReadonlyArray<YamlDataProblem> => {
  const read = Result.try(() => {
    const unlike = writeOutAliases(doc, text)
    return unlike === undefined ? collectionKeys(doc, text) : [unlike]
  })
  if (Result.isFailure(read)) return [TOO_DEEP]
  if (read.success.length === 0) readSettings(doc, SETTINGS)
  return read.success
}

const MARKER_LINE = /(?<![^\r\u2028\u2029])---(?:[ \t]+(?:#.*)?)?\r?$/
const TAIL_LINE = /^(?:(?:---|\.\.\.)(?:[ \t]+(?:#.*)?)?| *(?:#.*)?)\r?$/

const REFUSED_BY_GO_YAML = /[^\t\r\n\P{Cc}]|[\ufffe\uffff]/u

const withoutEmptyDocuments = (text: string): string => {
  const lines = text.split("\n")
  let from = lines.length - 1
  while (from > 0 && TAIL_LINE.test(lines[from] ?? "")) from--
  let at = lines.slice(0, from).reduce((length, line) => length + line.length + 1, 0)
  for (const line of lines.slice(from)) {
    const marker = MARKER_LINE.exec(line)
    if (marker !== null) {
      const cut = at + marker.index
      return REFUSED_BY_GO_YAML.test(text.slice(cut)) ? text : text.slice(0, cut)
    }
    at += line.length + 1
  }
  return text
}

const CLOSING_LINE = /^[\]}](?:[ \t]*[\]},])*(?:[ \t]+(?:#.*)?)?$/gm

const INDENT = " ".repeat(200)

function closeCollections(doc: Document, lines: ReadonlyMap<number, string>): boolean {
  const ends = new Set<number>()
  visit(doc, (_, node) => {
    if (isCollection(node) && node.flow === true && node.range) ends.add(node.range[1] - 1)
  })
  return [...lines].every(([start, line]) =>
    [...line.replace(/#.*/, "").matchAll(/[\]}]/g)].every(({ index }) => ends.has(start + index)),
  )
}

export function parseForGoYaml(text: string) {
  const first = withoutEmptyDocuments(text)
  const parsed = parseYaml(first)
  if (parsed.problems.length === 0) return { ...parsed, text: first }
  const closing = new Map<number, string>()
  const indented = first.replace(CLOSING_LINE, (line: string, at: number) => {
    closing.set(at + (closing.size + 1) * INDENT.length, line)
    return INDENT + line
  })
  const again = parseYaml(indented)
  return again.problems.length === 0 && closeCollections(again.doc, closing)
    ? { ...again, text: indented }
    : { ...parsed, text: first }
}
