import { Option, Predicate, Schema } from "effect"
import type { PlanAction, PlanAttributeChange, PlanResourceChange } from "@runbooks/core/protocol"
import { naturalCompare, splitAddress, type AddressParts } from "./planView.ts"

export type TokenKind =
  | "plain"
  | "comment"
  | "heading"
  | "keyword"
  | "key"
  | "punct"
  | "string"
  | "number"
  | "unknown"
  | "force"
  | "add"
  | "update"
  | "delete"
  | "replace"

export interface Token {
  text: string
  kind: TokenKind
}

export interface PlanLine {
  tokens: Token[]
  hang: number
}

type Sign = { text: string; kind: TokenKind }

const ADD: Sign = { text: "+", kind: "add" }
const UPDATE: Sign = { text: "~", kind: "update" }
const DELETE: Sign = { text: "-", kind: "delete" }
const NONE: Sign = { text: "", kind: "plain" }

const UNKNOWN: Token = { text: "(known after apply)", kind: "unknown" }
const ARROW: Token = { text: " -> ", kind: "punct" }
const FORCES: Token = { text: " # forces replacement", kind: "force" }
const COMMA: Token = { text: ",", kind: "punct" }
const NULL: Token = { text: "null", kind: "number" }
const CUT_NOTE = "# (value cut at 300 characters)"
const WINDOW_NOTE = "# (values cut to the 300 characters around the first change)"
const MORE_NOTE = "# (more changes past this)"

function line(pad: number, sign: Sign, tokens: Token[]): PlanLine {
  const lead: Token[] = [{ text: " ".repeat(Math.max(0, pad)), kind: "plain" }]
  if (sign.text) lead.push({ text: sign.text, kind: sign.kind }, { text: " ", kind: "plain" })
  return { tokens: [...lead, ...tokens], hang: pad + (sign.text ? sign.text.length + 1 : 0) }
}

const comment = (pad: number, text: string): PlanLine =>
  line(pad, NONE, [{ text, kind: "comment" }])

type Json = Schema.MutableJson
type Key = string | number

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.MutableJson))
const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

function parse(text: string): { ok: true; value: Json } | { ok: false; text: string } {
  const decoded = decodeJson(text)
  return Option.isSome(decoded) ? { ok: true, value: decoded.value } : { ok: false, text }
}

const isContainer = (value: Json): value is Json[] | { [key: string]: Json } =>
  Predicate.isObjectOrArray(value)

function scalarTokens(value: null | boolean | number | string): Token[] {
  if (typeof value === "string") return [{ text: JSON.stringify(value), kind: "string" }]
  return [{ text: String(value), kind: "number" }]
}

function valueTokens(text: string): { tokens: Token[]; cut: boolean } {
  const parsed = parse(text)
  if (!parsed.ok) return { tokens: [{ text, kind: "string" }], cut: true }
  if (isContainer(parsed.value)) return { tokens: [{ text, kind: "string" }], cut: false }
  return { tokens: scalarTokens(parsed.value), cut: false }
}

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/

const keyText = (key: string): string => (PLAIN_KEY.test(key) ? key : JSON.stringify(key))

const keyTokens = (key: Key, width: number): Token[] =>
  typeof key === "number"
    ? []
    : [
        { text: keyText(key).padEnd(width), kind: "key" },
        { text: " = ", kind: "punct" },
      ]

const widthOf = (keys: readonly Key[]): number =>
  Math.max(0, ...keys.filter((k) => typeof k === "string").map((k) => keyText(k).length))

const entriesOf = (value: Json[] | { [key: string]: Json }): [Key, Json][] =>
  Array.isArray(value)
    ? value.map((v, i) => [i, v])
    : Object.keys(value)
        .sort(naturalCompare)
        .map((k) => [k, value[k] ?? null])

function unquote(inner: string): string {
  return Option.getOrElse(decodeJsonString(`"${inner}"`), () => inner)
}

function parsePath(path: string): Key[] {
  const keys: Key[] = []
  const re = /\["((?:[^"\\]|\\.)*)"\]|\[(\d+)\]|([^.[\]]+)/g
  for (let m = re.exec(path); m; m = re.exec(path)) {
    if (m[1] !== undefined) keys.push(unquote(m[1]))
    else if (m[2] !== undefined) keys.push(Number(m[2]))
    else if (m[3] !== undefined) keys.push(m[3])
  }
  return keys
}

interface Node {
  children: Map<Key, Node>
  attribute: PlanAttributeChange | null
}

function tree(attributes: readonly PlanAttributeChange[]): Node {
  const root: Node = { children: new Map(), attribute: null }
  for (const attribute of attributes) {
    let node = root
    for (const key of parsePath(attribute.path)) {
      let child = node.children.get(key)
      if (!child) {
        child = { children: new Map(), attribute: null }
        node.children.set(key, child)
      }
      node = child
    }
    node.attribute = attribute
  }
  return root
}

const sortedKeys = (node: Node): Key[] =>
  [...node.children.keys()].sort((a, b) =>
    typeof a === "number" && typeof b === "number" ? a - b : naturalCompare(String(a), String(b)),
  )

const forcesAny = (node: Node): boolean =>
  !!node.attribute?.forcesReplacement || [...node.children.values()].some(forcesAny)

function emitValue(
  out: PlanLine[],
  value: Json,
  pad: number,
  sign: Sign,
  head: Token[],
  tail: Token[],
  inList: boolean,
): void {
  const after = inList ? [COMMA] : []
  if (!isContainer(value)) {
    out.push(line(pad, sign, [...head, ...scalarTokens(value), ...tail, ...after]))
    return
  }
  const list = Array.isArray(value)
  out.push(line(pad, sign, [...head, { text: list ? "[" : "{", kind: "punct" }]))
  const entries = entriesOf(value)
  const width = widthOf(entries.map(([k]) => k))
  for (const [key, child] of entries) {
    emitValue(out, child, pad + 4, sign, keyTokens(key, width), [], list)
  }
  out.push(line(pad + 2, NONE, [{ text: list ? "]" : "}", kind: "punct" }, ...tail, ...after]))
}

type Mode = "create" | "update" | "remove"

const MODE_SIGN: Record<Mode, Sign> = { create: ADD, update: UPDATE, remove: DELETE }

function emitLeaf(
  out: PlanLine[],
  attribute: PlanAttributeChange,
  pad: number,
  key: Key,
  width: number,
  mode: Mode,
  showForces: boolean,
): void {
  const inList = typeof key === "number"
  const head = keyTokens(key, width)
  const forces = showForces && attribute.forcesReplacement ? [FORCES] : []
  const after = inList ? [COMMA] : []

  if (attribute.sensitive) {
    out.push(
      line(pad, MODE_SIGN[mode], [
        ...head,
        { text: "(sensitive value)", kind: "unknown" },
        ...after,
        ...forces,
      ]),
    )
    return
  }

  const before = attribute.before !== undefined ? valueTokens(attribute.before) : null
  const next = attribute.after !== undefined ? valueTokens(attribute.after) : null
  const cut = !!before?.cut || !!next?.cut
  const windowed = !!attribute.before?.startsWith("…") || !!attribute.after?.startsWith("…")

  if (inList) {
    if (before) out.push(line(pad, DELETE, [...before.tokens, ...after, ...forces]))
    if (attribute.unknownAfter) out.push(line(pad, ADD, [UNKNOWN, ...after]))
    else if (next) out.push(line(pad, ADD, [...next.tokens, ...after]))
  } else if (before && attribute.unknownAfter) {
    const parsed = parse(attribute.before ?? "")
    if (parsed.ok && isContainer(parsed.value)) {
      const list = Array.isArray(parsed.value)
      out.push(line(pad, UPDATE, [...head, { text: list ? "[" : "{", kind: "punct" }, ...forces]))
      const entries = entriesOf(parsed.value)
      const childWidth = widthOf(entries.map(([k]) => k))
      for (const [childKey, child] of entries) {
        emitValue(out, child, pad + 4, DELETE, keyTokens(childKey, childWidth), [], list)
      }
      out.push(line(pad + 2, NONE, [{ text: list ? "]" : "}", kind: "punct" }, ARROW, UNKNOWN]))
    } else {
      out.push(line(pad, UPDATE, [...head, ...before.tokens, ARROW, UNKNOWN, ...forces]))
    }
  } else if (before && next) {
    out.push(line(pad, UPDATE, [...head, ...before.tokens, ARROW, ...next.tokens, ...forces]))
  } else if (next) {
    const parsed = parse(attribute.after ?? "")
    if (parsed.ok && isContainer(parsed.value)) {
      emitValue(out, parsed.value, pad, ADD, head, forces, false)
    } else {
      out.push(line(pad, ADD, [...head, ...next.tokens, ...forces]))
    }
  } else if (attribute.unknownAfter) {
    out.push(line(pad, ADD, [...head, UNKNOWN, ...forces]))
  } else if (before) {
    const gone = mode === "remove" ? [] : [ARROW, NULL]
    out.push(line(pad, DELETE, [...head, ...before.tokens, ...gone, ...forces]))
  }
  if (cut) out.push(comment(pad + 2, windowed ? WINDOW_NOTE : CUT_NOTE))
  if (attribute.changesPastCut) out.push(comment(pad + 2, MORE_NOTE))
}

function emitNode(
  out: PlanLine[],
  node: Node,
  pad: number,
  key: Key,
  width: number,
  mode: Mode,
  forcesShown: boolean,
  top: boolean,
): void {
  const nullSide = node.attribute?.nullSide
  const own: Mode = nullSide === "before" ? "create" : nullSide === "after" ? "remove" : mode
  const sign = nullSide && !top ? UPDATE : MODE_SIGN[own]
  const fromNull = nullSide === "before" && !top ? [NULL, ARROW] : []
  if (node.children.size === 0) {
    if (node.attribute && nullSide) {
      const forces = !forcesShown && node.attribute.forcesReplacement ? [FORCES] : []
      out.push(
        line(pad, sign, [
          ...keyTokens(key, width),
          ...fromNull,
          { text: "{}", kind: "punct" },
          ...(own === "remove" && mode !== "remove" ? [ARROW, NULL] : []),
          ...(typeof key === "number" ? [COMMA] : []),
          ...forces,
        ]),
      )
    } else if (node.attribute) {
      emitLeaf(out, node.attribute, pad, key, width, own, !forcesShown)
    }
    return
  }
  const keys = sortedKeys(node)
  const list = keys.every((k) => typeof k === "number")
  const forces = !forcesShown && forcesAny(node)
  out.push(
    line(pad, sign, [
      ...keyTokens(key, width),
      ...fromNull,
      { text: list ? "[" : "{", kind: "punct" },
      ...(forces ? [FORCES] : []),
    ]),
  )
  const childWidth = widthOf(keys)
  for (const childKey of keys) {
    const child = node.children.get(childKey)
    if (child) {
      emitNode(out, child, pad + 4, childKey, childWidth, own, forcesShown || forces, false)
    }
  }
  out.push(
    line(pad + 2, NONE, [
      { text: list ? "]" : "}", kind: "punct" },
      ...(own === "remove" && mode !== "remove" ? [ARROW, NULL] : []),
      ...(typeof key === "number" ? [COMMA] : []),
    ]),
  )
}

const SIGN: Partial<Record<PlanAction, Sign>> = {
  create: ADD,
  update: UPDATE,
  delete: DELETE,
  forget: { text: ".", kind: "delete" },
  read: { text: "<=", kind: "plain" },
}

const DESTROY_FIRST: Sign = { text: "-/+", kind: "replace" }
const CREATE_FIRST: Sign = { text: "+/-", kind: "replace" }

const signOf = (resource: PlanResourceChange): Sign =>
  resource.action === "replace"
    ? resource.createBeforeDestroy
      ? CREATE_FIRST
      : DESTROY_FIRST
    : (SIGN[resource.action] ?? NONE)

function heading(resource: PlanResourceChange): string {
  const { address, action, actionReason, previousAddress } = resource
  switch (action) {
    case "create":
      return `${address} will be created`
    case "update":
      return `${address} will be updated in-place`
    case "delete":
      return `${address} will be destroyed`
    case "forget":
      return `${address} will be removed from the OpenTofu state but will not be destroyed`
    case "import":
      return `${address} will be imported`
    case "move":
      return `${previousAddress ?? "it"} has moved to ${address}`
    case "read":
      return `${address} will be read during apply`
    case "replace":
      if (actionReason === "replace_because_tainted")
        return `${address} is tainted, so it must be replaced`
      if (actionReason === "replace_by_request") return `${address} will be replaced, as requested`
      if (actionReason === "replace_by_triggers") {
        return `${address} will be replaced due to changes in replace_triggered_by`
      }
      return `${address} must be replaced`
  }
}

function deleteReason(reason: string | undefined, parts: AddressParts): string | null {
  if (!reason) return null
  switch (reason) {
    case "delete_because_no_resource_config": {
      const data = parts.prefix.endsWith("data.") ? "data." : ""
      return `(because ${data}${parts.type}.${parts.name} is not in configuration)`
    }
    case "delete_because_no_module":
      return `(because ${parts.prefix.replace(/\.(data\.)?$/, "")} is not in configuration)`
    case "delete_because_wrong_repetition":
      if (!parts.key) return "(because resource uses count or for_each)"
      return parts.key.startsWith('["')
        ? "(because resource does not use for_each)"
        : "(because resource does not use count)"
    case "delete_because_count_index":
      return `(because index ${parts.key} is out of range for count)`
    case "delete_because_each_key":
      return `(because key ${parts.key} is not in for_each map)`
    case "delete_because_no_move_target":
      return "(because it was moved to an address that is not in configuration)"
    default:
      return null
  }
}

const NAME_COLUMN = 8

export function planLines(resource: PlanResourceChange): PlanLine[] {
  const parts = splitAddress(resource.address)
  const out: PlanLine[] = [
    {
      tokens: [
        { text: "  # ", kind: "comment" },
        { text: heading(resource), kind: "heading" },
      ],
      hang: 4,
    },
  ]
  const why = resource.action === "delete" ? deleteReason(resource.actionReason, parts) : null
  if (why) out.push(comment(2, `# ${why}`))
  if (resource.previousAddress && resource.action !== "move") {
    out.push(comment(2, `# (moved from ${resource.previousAddress})`))
  }
  if (resource.importing) out.push(comment(2, "# (imported)"))

  const sign = signOf(resource)
  const keyword = parts.prefix.endsWith("data.") ? "data" : "resource"
  out.push(
    line(sign.text ? 3 - sign.text.length : 4, sign, [
      { text: keyword, kind: "keyword" },
      { text: " ", kind: "plain" },
      { text: JSON.stringify(parts.type), kind: "string" },
      { text: " ", kind: "plain" },
      { text: JSON.stringify(parts.name), kind: "string" },
      { text: " {", kind: "punct" },
    ]),
  )
  if (resource.action === "delete" || resource.action === "forget") {
    const word = resource.action === "delete" ? "destroy" : "forget"
    out.push(comment(NAME_COLUMN, `# (attributes not shown for a ${word})`))
  }

  const root = tree(resource.attributes)
  const keys = sortedKeys(root)
  const width = widthOf(keys)
  for (const key of keys) {
    const node = root.children.get(key)
    if (node) {
      emitNode(
        out,
        node,
        NAME_COLUMN - 2,
        key,
        width,
        resource.action === "create" ? "create" : "update",
        false,
        true,
      )
    }
  }
  if (resource.omittedAttributes) {
    out.push(
      comment(
        NAME_COLUMN,
        `# (${resource.omittedAttributes} more changed ${resource.omittedAttributes === 1 ? "attribute" : "attributes"}: see the log)`,
      ),
    )
  }
  if (resource.unchangedAttributes) {
    const n = resource.unchangedAttributes
    out.push(
      comment(NAME_COLUMN, `# (${n} unchanged ${n === 1 ? "attribute" : "attributes"} hidden)`),
    )
  }
  out.push(line(4, NONE, [{ text: "}", kind: "punct" }]))
  return out
}
