import {
  type Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from "yaml"
import { HOLDS_ITSELF, TOO_LARGE, type YamlDataProblem } from "../../document/yamlData.ts"
import { saidInCode } from "./said.ts"

const MOST_COPIED = 10_000

type Holder = YAMLMap<Node, Node | null> | YAMLSeq<Node>

const isMerge = ({ key }: Pair): boolean =>
  isScalar(key) && key.type === "PLAIN" && key.source === "<<"

const keyOf = ({ key }: Pair): string => String(isScalar(key) ? key.value : key)

const sourceOf = ({ range }: Node, text: string): string => text.slice(range?.[0], range?.[1])

const ANCHOR_NAME = /^[A-Za-z0-9_-]+$/

const QUOTED = /^(?:'(?:[^']|'')*'|"(?:[^"\\]|\\[^])*")$/

const FIRST_KEYS_ANCHOR = /&\S+[ \t]+$/

/** `{a:,}` and `[a:]`: a key to yaml, and the text `a:` to go-yaml. */
const COLON_IN_NAME = /\s*:[,[\]{}]/y

function colonInName(node: Scalar, text: string): boolean {
  COLON_IN_NAME.lastIndex = node.range?.[1] ?? 0
  return COLON_IN_NAME.test(text)
}

/** Whether a text outside quotes takes in a line go-yaml ends it before. yaml loses count of the indentation at a comment such as `#c`, with no space, indented less than the text under it. */
function runsOn(node: Scalar, holder: Holder, text: string): boolean {
  if (holder.flow === true) return false
  const [, ...lines] = sourceOf(node, text).split("\n")
  if (lines.length === 0) return false
  const start = holder.range?.[0] ?? 0
  const before = text.slice(text.lastIndexOf("\n", start - 1) + 1, start)
  const column = before.replace(FIRST_KEYS_ANCHOR, "").length
  return lines.some((line) => /[^ \r]/.test(line) && line.search(/[^ ]/) <= column)
}

/** Why go-yaml and yaml read different data here, if they do. */
function unlikeGoYaml(node: Node, holder: Holder | undefined, text: string): string | undefined {
  const name = isAlias(node) ? node.source : node.anchor
  if (name !== undefined && !ANCHOR_NAME.test(name))
    return `The anchor name \`${saidInCode(name)}\` holds more than letters, digits, \`-\` and \`_\`, and Boilerplate ends it there: rename it.`
  if (!isAlias(node) && node.tag !== undefined)
    return `It holds the tag \`${saidInCode(node.tag.replace("tag:yaml.org,2002:", "!!"))}\`, and Runbooks reads no tags: take it out, and write a text in quotes.`
  if (!isScalar(node) || holder === undefined) return undefined
  if (holder.flow === true && node.type === "PLAIN" && node.source?.startsWith("?") === true)
    return "A value inside `[ ]` or `{ }` starts with a `?`, which Boilerplate reads as the mark of a key: write the value in quotes."
  if (holder.flow === true && node.type === "PLAIN" && colonInName(node, text))
    return "A key inside `[ ]` or `{ }` has a `:` with no space after it, which Boilerplate reads as part of the key: put a space after the `:`."
  if (node.type === "QUOTE_SINGLE" || node.type === "QUOTE_DOUBLE")
    return QUOTED.test(sourceOf(node, text))
      ? undefined
      : "A value in quotes isn't closed before a line indented too little: close it, or indent the line."
  if (runsOn(node, holder, text))
    return "A text takes in a line indented too little, which Boilerplate reads as what comes after it: put a space after the `#` of the comment above the text."
  return undefined
}

/** yaml ends the last line of a block text with a line feed, go-yaml only when the file has one there. */
function endWithTheFile(node: Scalar, text: string): void {
  if (typeof node.value !== "string" || !node.type?.startsWith("BLOCK_")) return
  if (text.endsWith("\n") || node.range?.[1] !== text.length) return
  const keeps = /^[|>][1-9]?\+/.test(sourceOf(node, text))
  if (keeps || !/\n[ \t]*$/.test(text)) node.value = node.value.replace(/\n$/, "")
}

interface Named {
  readonly node: Node
  /** Unset while the node is being read, when an alias of it is inside it. */
  size?: number
}

/** Puts a copy of what each alias names, and of what each `<<` merges, where it stands, as go-yaml reads them, or gives the first thing go-yaml would read as other data. A copy keeps the place its text is written at. */
export function writeOutAliases(doc: Document, text: string): YamlDataProblem | undefined {
  const anchors = new Map<string, Named>()
  let nodes = 0
  let copied = 0
  let problem: YamlDataProblem | undefined
  const stop = (message: string, at: Node) => {
    problem ??= { message, offset: at.range?.[0] ?? 0 }
    return at
  }

  const read = (node: Node, holder?: Holder): Node => {
    if (problem !== undefined) return node
    const unlike = unlikeGoYaml(node, holder, text)
    if (unlike !== undefined) return stop(unlike, node)
    if (isAlias(node)) {
      const named = anchors.get(node.source)
      if (named === undefined)
        return stop(`No anchor \`&${saidInCode(node.source)}\` comes before this alias.`, node)
      if (named.size === undefined) return stop(HOLDS_ITSELF, node)
      nodes += named.size
      copied += named.size
      return copied > MOST_COPIED ? stop(TOO_LARGE, node) : (named.node.clone() as Node)
    }
    const before = nodes++
    const named: Named = { node }
    if (node.anchor !== undefined) anchors.set(node.anchor, named)
    delete node.anchor
    if (isScalar(node)) endWithTheFile(node, text)
    if (isSeq<Node>(node)) node.items = node.items.map((item) => read(item, node))
    if (isMap<Node, Node | null>(node)) readMap(node)
    named.size = nodes - before
    return node
  }

  const readMap = (map: YAMLMap<Node, Node | null>): void => {
    const sources: Node[] = []
    const items = map.items.filter((pair) => {
      const { value } = pair
      const merge = isMerge(pair)
      pair.key = read(pair.key, map)
      if (value !== null) pair.value = read(value, map)
      if (merge) sources.push(...(isSeq<Node>(value) ? value.items : [pair.value ?? pair.key]))
      return !merge
    })
    const held = new Set(items.map(keyOf))
    for (const source of sources)
      if (isMap<Node, Node | null>(source))
        for (const pair of source.items) {
          if (held.has(keyOf(pair))) continue
          held.add(keyOf(pair))
          items.push(pair)
        }
      else
        stop("A `<<` merges a map or a list of maps, and what it is given here is neither.", source)
    map.items = items
  }

  if (doc.contents !== null) doc.contents = read(doc.contents)
  return problem
}
