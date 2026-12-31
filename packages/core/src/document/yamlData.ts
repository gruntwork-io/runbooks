import { Predicate, Result } from "effect"
import {
  type Alias,
  type Document,
  type ErrorCode,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  parseDocument,
  visit,
  type YAMLError,
  type YAMLMap,
} from "yaml"

const REASONS: { readonly [Code in ErrorCode]: string } = {
  ALIAS_PROPS: "an alias has an anchor or a tag, which it can't",
  BAD_ALIAS: "an anchor or alias name is empty or ends in a colon",
  BAD_COLLECTION_TYPE: "a tag is for another kind of collection than the one it is on",
  BAD_DIRECTIVE: "a `%` directive isn't one YAML knows",
  BAD_DQ_ESCAPE:
    "a double-quoted value has a backslash escape YAML doesn't know (single quotes keep a backslash as it is)",
  BAD_INDENT: "the indentation doesn't line up",
  BAD_PROP_ORDER: "an anchor or tag comes before an indicator it must follow",
  BAD_SCALAR_START: "a plain value starts with a character YAML reserves; quote the value",
  BLOCK_AS_IMPLICIT_KEY: "a list or map is used as a key",
  BLOCK_IN_FLOW: "a block list or map is inside `[ ]` or `{ }`",
  DUPLICATE_KEY: "a key appears twice in one map",
  IMPOSSIBLE: "the YAML can't be read here",
  KEY_OVER_1024_CHARS: "a key is longer than 1024 characters",
  MISSING_CHAR:
    "a character is missing: a closing quote, a comma, a colon or space after a key, or a `-` before a list item",
  MULTILINE_IMPLICIT_KEY: "a key runs over more than one line",
  MULTIPLE_ANCHORS: "a node has more than one anchor",
  MULTIPLE_DOCS: "it holds more than one YAML document",
  MULTIPLE_TAGS: "a node has more than one tag",
  NON_STRING_KEY: "a key isn't text",
  // yaml gives this for a stack overflow while it builds a list or map, which only nesting causes.
  RESOURCE_EXHAUSTION: "its lists and maps are nested too deep to read",
  TAB_AS_INDENT: "a tab indents a line; YAML indents with spaces only",
  TAG_RESOLVE_FAILED: "a `!` tag isn't one YAML knows",
  UNEXPECTED_TOKEN:
    "something here doesn't belong, such as a stray comma or text after a block scalar's `|` or `>`",
}

/** Out of stack while it reads one value, yaml says the value's tag failed, with the overflow's own message. */
export const reasonOf = ({ code, message }: Pick<YAMLError, "code" | "message">): string =>
  REASONS[message.startsWith("Maximum call stack size exceeded") ? "RESOURCE_EXHAUSTION" : code]

export interface YamlProblem {
  readonly line: number
  readonly column: number
  readonly reason: string
}

export function parseYaml(text: string): {
  readonly doc: Document.Parsed
  readonly lines: LineCounter
  readonly problems: ReadonlyArray<YamlProblem>
} {
  const lines = new LineCounter()
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false })
  return {
    doc,
    lines,
    problems: doc.errors.map((error) => {
      const { line, col } = lines.linePos(error.pos[0])
      return { line, column: col, reason: reasonOf(error) }
    }),
  }
}

const pairAt = (map: YAMLMap, key: PropertyKey) =>
  map.items.find((pair) => isScalar(pair.key) && String(pair.key.value) === String(key))

export function nodeAt(root: Node | null, path: ReadonlyArray<PropertyKey>): Node | null {
  let node = root
  for (const [i, key] of path.entries()) {
    if (isMap(node)) {
      const pair = pairAt(node, key)
      if (pair === undefined) return node
      if (i === path.length - 1) return pair.key as Node
      node = pair.value as Node | null
    } else if (isSeq(node)) {
      const item = typeof key === "number" ? node.items[key] : undefined
      if (item === undefined) return node
      node = item as Node
    } else return node
  }
  return node
}

export const writtenIn = (doc: Document) => (path: ReadonlyArray<PropertyKey>) => {
  const node = path.reduce<unknown>((within, key) => {
    if (isMap(within)) return pairAt(within, key)?.value
    return isSeq(within) ? within.get(key, true) : undefined
  }, doc.contents)
  return isScalar(node) && node.type === "PLAIN" ? node.source : undefined
}

export const HOLDS_ITSELF = "An alias names a node that holds it, so the data would hold itself."

export const TOO_LARGE =
  "Its aliases repeat a node so often that the data would grow too large to read."

export interface YamlDataProblem {
  readonly message: string
  readonly offset: number
}

export function yamlData(doc: Document): Result.Result<unknown, YamlDataProblem> {
  let data: unknown
  try {
    data = doc.toJS()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // yaml throws an alias bomb as a plain ReferenceError, told apart only by its message.
    return Result.fail(
      message.includes("Excessive alias count")
        ? {
            message: TOO_LARGE,
            offset: aliasOffset(doc, () => true),
          }
        : { message: `It could not be read: ${message}`, offset: 0 },
    )
  }
  if (holdsItself(data))
    return Result.fail({
      message: HOLDS_ITSELF,
      offset: aliasOffset(doc, (alias, path) => {
        const named = alias.resolve(doc)
        return named !== undefined && path.includes(named)
      }),
    })
  return Result.succeed(data)
}

export function readYamlData(text: string): Result.Result<unknown, string> {
  const { doc, problems } = parseYaml(text)
  const [first] = problems
  if (first !== undefined) return Result.fail(`Line ${first.line}: ${first.reason}.`)
  return Result.mapError(yamlData(doc), ({ message }) => message)
}

function aliasOffset(
  doc: Document,
  matches: (alias: Alias, path: readonly unknown[]) => boolean,
): number {
  let offset = 0
  visit(doc, {
    Alias: (_, node, path) => {
      if (!matches(node, path) || !node.range) return undefined
      offset = node.range[0]
      return visit.BREAK
    },
  })
  return offset
}

function holdsItself(data: unknown): boolean {
  const done = new Set<object>()
  const open = new Set<object>()
  const path: Array<{ readonly node: object; readonly children: unknown[]; next: number }> = []
  const enter = (value: unknown): boolean => {
    if (!Predicate.isObjectOrArray(value) || done.has(value)) return false
    if (open.has(value)) return true
    open.add(value)
    const children = value instanceof Map ? [...value.values()] : Object.values(value)
    path.push({ node: value, children, next: 0 })
    return false
  }
  if (enter(data)) return true
  for (let top = path.at(-1); top !== undefined; top = path.at(-1)) {
    if (top.next < top.children.length) {
      if (enter(top.children[top.next++])) return true
    } else {
      open.delete(top.node)
      done.add(top.node)
      path.pop()
    }
  }
  return false
}
