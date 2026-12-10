import { readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import type Input from "postcss/lib/input"
import type * as Oxc from "oxc-parser"
import type * as Unbash from "unbash"
import type * as Yaml from "yaml"

export type FileKind = "production" | "test"
export type LineClass = "blank" | "directive" | "comment" | "code"

export const BUDGET: Readonly<Record<FileKind, number>> = { production: 0.01, test: 0.005 }

const KINDS: readonly FileKind[] = ["production", "test"]

type Marker = "//" | "/*" | "#"

export type DirectiveMatch =
  | { readonly by: "position"; readonly where: string }
  | { readonly by: "text"; readonly markers: readonly Marker[]; readonly pattern: RegExp }

export interface DirectiveKind {
  readonly name: string
  readonly tool: string
  readonly match: DirectiveMatch
}

export const DIRECTIVES: readonly DirectiveKind[] = [
  {
    name: "shebang",
    tool: "the OS, or just",
    match: {
      by: "position",
      where: "#! on line 1, or the first line of a justfile recipe's body",
    },
  },
  {
    name: "@ts-",
    tool: "TypeScript",
    match: { by: "text", markers: ["//", "/*"], pattern: /^[/*\s]*@ts-/ },
  },
  {
    name: "/// <reference",
    tool: "TypeScript",
    match: { by: "text", markers: ["//"], pattern: /^\/\s*<reference/ },
  },
  {
    name: "cspell:",
    tool: "cspell",
    match: { by: "text", markers: ["//", "/*", "#"], pattern: /^\s*cspell:/ },
  },
  {
    name: "# shellcheck",
    tool: "ShellCheck",
    match: { by: "text", markers: ["#"], pattern: /^\s*shellcheck/ },
  },
  {
    name: "justfile recipe doc line",
    tool: "just --list",
    match: {
      by: "position",
      where: "the # line directly above a recipe's header, past any attribute lines",
    },
  },
  {
    name: "yaml-language-server:",
    tool: "YAML editors",
    match: { by: "text", markers: ["#"], pattern: /^\s*yaml-language-server:/ },
  },
  {
    name: "@__PURE__",
    tool: "the bundler and minifier",
    match: { by: "text", markers: ["/*"], pattern: /^\s*@__PURE__/ },
  },
  {
    name: "#__PURE__",
    tool: "the bundler and minifier",
    match: { by: "text", markers: ["/*"], pattern: /^\s*#__PURE__/ },
  },
  {
    name: "/*!",
    tool: "CSS and JS minifiers keep it",
    match: { by: "text", markers: ["/*"], pattern: /^!(?=[\s\S]*(?:license|copyright))/i },
  },
  {
    name: "@license",
    tool: "CSS and JS minifiers keep it",
    match: { by: "text", markers: ["/*"], pattern: /@license/ },
  },
]

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".css",
  ".sh",
  ".yml",
  ".yaml",
  ".toml",
])

const isTestPath = (file: string): boolean =>
  path.posix.basename(file).includes(".test.") ||
  file.startsWith("e2e/") ||
  /^packages\/[^/]+\/src\/(test-utils|integration)\//.test(file)

export function isCounted(file: string): boolean {
  if (file.startsWith("docs/") || file.startsWith("testdata/") || file.includes("/testdata/")) {
    return false
  }
  return path.posix.basename(file) === "justfile" || SOURCE_EXTENSIONS.has(path.posix.extname(file))
}

export function kindOf(file: string): FileKind {
  return isTestPath(file) ? "test" : "production"
}

export class NotMeasuredError extends Error {
  override readonly name = "NotMeasuredError"
}

interface Span {
  readonly start: number
  readonly end: number
  readonly directive: boolean
}

interface Analysis {
  readonly classes: readonly LineClass[]
  readonly problem: string | undefined
}

interface Tools {
  readonly oxc: typeof Oxc
  readonly unbash: typeof Unbash
  readonly yaml: typeof Yaml
  readonly Input: typeof Input
  readonly tokenize: (input: Input, options: { ignoreErrors: boolean }) => CssTokenizer
}

interface CssTokenizer {
  endOfFile(): boolean
  nextToken(): readonly [string, string, number, number] | readonly [string, string]
}

const TOKENIZER = "postcss/lib/tokenize"

const isTokenizer = (value: unknown): value is Tools["tokenize"] => typeof value === "function"

async function loadTools(): Promise<Tools | string> {
  try {
    const [oxc, unbash, yaml, input, tokenizer] = await Promise.all([
      import("oxc-parser"),
      import("unbash"),
      import("yaml"),
      import("postcss/lib/input"),
      import(TOKENIZER) as Promise<{ readonly default: unknown }>,
    ])
    if (!isTokenizer(tokenizer.default)) return `${TOKENIZER} has no tokenizer`
    return { oxc, unbash, yaml, Input: input.default, tokenize: tokenizer.default }
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const loaded = await loadTools()

const toolsOrThrow = (): Tools => {
  if (typeof loaded === "string") throw new NotMeasuredError(`the parsers did not load: ${loaded}`)
  return loaded
}

const isDirectiveText = (marker: Marker, text: string): boolean =>
  DIRECTIVES.some(
    ({ match }) =>
      match.by === "text" && match.markers.includes(marker) && match.pattern.test(text),
  )

function lineStartsOf(source: string): number[] {
  const starts = [0]
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) {
    starts.push(at + 1)
  }
  return starts
}

function lineAt(starts: readonly number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if ((starts[middle] ?? 0) <= offset) low = middle
    else high = middle - 1
  }
  return low
}

const isSpace = (code: number): boolean =>
  code === 32 || (code >= 9 && code <= 13) || (code > 127 && /\s/.test(String.fromCharCode(code)))

function classify(source: string, spans: readonly Span[]): LineClass[] {
  const starts = lineStartsOf(source)
  const covered = new Uint8Array(starts.length)
  const cuts: Array<number[] | undefined> = []
  for (const span of spans) {
    const last = lineAt(starts, Math.max(span.start, span.end - 1))
    for (let line = lineAt(starts, span.start); line <= last; line++) {
      covered[line] = Math.max(covered[line] ?? 0, span.directive ? 2 : 1)
      const cut = cuts[line] ?? []
      cut.push(span.start, span.end)
      cuts[line] = cut
    }
  }
  return starts.map((start, line): LineClass => {
    const end = line + 1 < starts.length ? (starts[line + 1] ?? 0) - 1 : source.length
    const cut = cuts[line] ?? []
    let hasText = false
    for (let at = start; at < end; at++) {
      if (isSpace(source.charCodeAt(at))) continue
      hasText = true
      let inComment = false
      for (let each = 0; each < cut.length; each += 2) {
        if (at >= (cut[each] ?? 0) && at < (cut[each + 1] ?? 0)) inComment = true
      }
      if (!inComment) return "code"
    }
    if (!hasText) return "blank"
    return covered[line] === 2 ? "directive" : "comment"
  })
}

interface Found {
  readonly spans: readonly Span[]
  readonly problem?: string
}

function jsSpans(tools: Tools, file: string, source: string): Found {
  const result = tools.oxc.parseSync(file, source)
  const spans: Span[] = result.comments.map((comment) => ({
    start: comment.start,
    end: comment.end,
    directive: isDirectiveText(comment.type === "Line" ? "//" : "/*", comment.value),
  }))
  if (source.startsWith("#!")) {
    const end = source.indexOf("\n")
    spans.push({ start: 0, end: end === -1 ? source.length : end, directive: true })
  }

  if (/\.[jt]sx$/.test(file) && /\{\s*\//.test(source)) {
    const comments = [...spans]
    new tools.oxc.Visitor({
      JSXExpressionContainer(node) {
        if (node.expression.type !== "JSXEmptyExpression") return
        const inside = comments.filter((c) => c.start >= node.start && c.end <= node.end)
        if (inside.length === 0) return
        spans.push({
          start: node.start,
          end: node.end,
          directive: inside.some((c) => c.directive),
        })
      },
    }).visit(result.program)
  }

  const first = result.errors[0]
  return first ? { spans, problem: first.message } : { spans }
}

function cssSpans(tools: Tools, source: string): Found {
  const tokens = tools.tokenize(new tools.Input(source), { ignoreErrors: true })
  const spans: Span[] = []
  while (!tokens.endOfFile()) {
    const token = tokens.nextToken()
    if (token.length !== 4 || token[0] !== "comment") continue
    const [, text, start, end] = token
    spans.push({ start, end: end + 1, directive: isDirectiveText("/*", text.slice(2)) })
  }
  return { spans }
}

function hashLines(
  source: string,
  inside: (offset: number) => boolean,
  shebangFirst: boolean,
): Span[] {
  const spans: Span[] = []
  const starts = lineStartsOf(source)
  starts.forEach((start, line) => {
    const end = (starts[line + 1] ?? source.length + 1) - 1
    const hash = start + (/^\s*/.exec(source.slice(start, end))?.[0].length ?? 0)
    if (source[hash] !== "#" || inside(hash)) return
    const text = source.slice(hash + 1, end)
    spans.push({
      start: hash,
      end,
      directive: (shebangFirst && line === 0 && text.startsWith("!")) || isDirectiveText("#", text),
    })
  })
  return spans
}

function shellSpans(tools: Tools, source: string, isFile: boolean): Found {
  const script = tools.unbash.parse(source)
  const leaves: Array<readonly [number, number]> = []
  const collect = (node: Unbash.SyntaxNode): void => {
    const opaque = node.type === "Script" && node.source !== undefined
    let leaf = opaque || (node.type !== "Script" && node.type !== "ArrayValue")
    if (!opaque) {
      tools.unbash.forEachChild(node, (child) => {
        leaf = false
        collect(child)
      })
    }
    if (leaf) leaves.push([node.pos, node.end])
  }
  tools.unbash.forEachChild(script, collect)
  leaves.sort((a, b) => a[0] - b[0])
  const insideLeaf = (offset: number): boolean => {
    let low = 0
    let high = leaves.length - 1
    while (low <= high) {
      const middle = (low + high) >> 1
      const [start, end] = leaves[middle] ?? [0, 0]
      if (offset < start) high = middle - 1
      else if (offset >= end) low = middle + 1
      else return true
    }
    return false
  }
  const spans = hashLines(source, insideLeaf, isFile)
  const first = script.errors?.[0]
  return first ? { spans, problem: first.message } : { spans }
}

function yamlTokenComments(tools: Tools, source: string): Span[] {
  const spans: Span[] = []
  const many = (tokens: readonly Yaml.CST.Token[] | undefined): void => {
    for (const token of tokens ?? []) walk(token)
  }
  const walk = (token: Yaml.CST.Token | null | undefined): void => {
    if (!token) return
    if (token.type === "comment") {
      spans.push({
        start: token.offset,
        end: token.offset + token.source.length,
        directive: isDirectiveText("#", token.source.slice(1)),
      })
    } else if (token.type === "document") {
      many(token.start)
      walk(token.value)
      many(token.end)
    } else if (token.type === "block-scalar") {
      many(token.props)
    } else if (token.type === "block-map" || token.type === "block-seq") {
      for (const item of token.items) {
        many(item.start)
        walk(item.key)
        many(item.sep)
        walk(item.value)
      }
    } else if (token.type === "flow-collection") {
      walk(token.start)
      for (const item of token.items) {
        many(item.start)
        walk(item.key)
        many(item.sep)
        walk(item.value)
      }
      many(token.end)
    } else if ("end" in token) {
      many(token.end)
    }
  }
  for (const token of new tools.yaml.Parser().parse(source)) walk(token)
  return spans
}

function runScripts(
  tools: Tools,
  source: string,
  documents: readonly Yaml.Document[],
): { firstLine: number; text: string }[] {
  const scripts: { firstLine: number; text: string }[] = []
  const starts = lineStartsOf(source)
  for (const doc of documents) {
    tools.yaml.visit(doc, {
      Pair(_key, pair) {
        const { key, value } = pair
        if (!tools.yaml.isScalar(key) || key.value !== "run" || !tools.yaml.isScalar(value)) return
        if (value.type !== "BLOCK_LITERAL" && value.type !== "BLOCK_FOLDED") return
        const range = value.range
        const first = range ? lineAt(starts, range[0]) + 1 : starts.length
        const contentStart = starts[first]
        if (!range || contentStart === undefined || range[1] <= contentStart) return
        const lines = source.slice(contentStart, range[1]).replace(/\n$/, "").split("\n")
        const indents = lines.filter((l) => /\S/.test(l)).map((l) => /^ */.exec(l)?.[0].length ?? 0)
        const indent = indents.length === 0 ? 0 : Math.min(...indents)
        scripts.push({ firstLine: first, text: lines.map((l) => l.slice(indent)).join("\n") })
      },
    })
  }
  return scripts
}

function analyzeYaml(tools: Tools, source: string): Analysis {
  const classes = classify(source, yamlTokenComments(tools, source))
  const documents = tools.yaml.parseAllDocuments(source)
  for (const { firstLine, text } of runScripts(tools, source, documents)) {
    const embedded = classify(text, shellSpans(tools, text, false).spans)
    embedded.forEach((each, k) => {
      if (firstLine + k < classes.length) classes[firstLine + k] = each
    })
  }
  const problem = documents.flatMap((doc) => doc.errors)[0]?.message.split("\n")[0]
  return { classes, problem }
}

const ATTRIBUTE_LINE = /^\[.*\]\s*$/
const NOT_A_RECIPE = /^(set|export|unexport|import\??|mod\??|alias)\s/

const attributeNames = (lines: readonly string[]): string[] =>
  lines.flatMap((line) =>
    [...line.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "").matchAll(/[[,]\s*([\w-]+)/g)].map(
      (match) => match[1] ?? "",
    ),
  )

function justDirectiveLines(source: string): ReadonlySet<number> {
  const lines = source.split("\n")
  const directive = new Set<number>()
  const isRecipeHeader = (line: string): boolean =>
    /^\S/.test(line) &&
    !line.startsWith("#") &&
    !ATTRIBUTE_LINE.test(line) &&
    !NOT_A_RECIPE.test(line) &&
    !line.includes(":=") &&
    line.includes(":")
  let firstBodyLine = false
  lines.forEach((line, index) => {
    if (index === 0 && line.startsWith("#!")) directive.add(index)
    if (isRecipeHeader(line)) {
      firstBodyLine = true
      let above = index - 1
      while (above >= 0 && ATTRIBUTE_LINE.test(lines[above] ?? "")) above--
      const names = attributeNames(lines.slice(above + 1, index))
      // just --list skips a private recipe, and prints a [doc] attribute in place of the comment.
      const printed = !/^@?_/.test(line) && !names.includes("private") && !names.includes("doc")
      if (printed && (lines[above] ?? "").startsWith("#")) directive.add(above)
    } else if (firstBodyLine && /\S/.test(line)) {
      firstBodyLine = false
      if (/^\s+#!/.test(line)) directive.add(index)
    }
  })
  return directive
}

function analyzeLineRule(source: string, justfile: boolean): Analysis {
  const spans = hashLines(source, () => false, false)
  if (!justfile) return { classes: classify(source, spans), problem: undefined }
  const starts = lineStartsOf(source)
  const directive = justDirectiveLines(source)
  const marked = spans.map((span) => ({
    ...span,
    directive: span.directive || directive.has(lineAt(starts, span.start)),
  }))
  return { classes: classify(source, marked), problem: undefined }
}

function analyze(file: string, source: string): Analysis {
  const tools = toolsOrThrow()
  try {
    const analysis = analyzeWith(tools, file, source)
    return analysis.problem === undefined ? analysis : { classes: [], problem: analysis.problem }
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error)
    return { classes: [], problem: `the parser threw: ${reason}` }
  }
}

function analyzeWith(tools: Tools, file: string, source: string): Analysis {
  if (path.posix.basename(file) === "justfile") return analyzeLineRule(source, true)
  switch (path.posix.extname(file)) {
    case ".toml":
      return analyzeLineRule(source, false)
    case ".yml":
    case ".yaml":
      return analyzeYaml(tools, source)
    case ".sh": {
      const found = shellSpans(tools, source, true)
      return { classes: classify(source, found.spans), problem: found.problem }
    }
    case ".css": {
      const found = cssSpans(tools, source)
      return { classes: classify(source, found.spans), problem: found.problem }
    }
    default: {
      const found = jsSpans(tools, file, source)
      return { classes: classify(source, found.spans), problem: found.problem }
    }
  }
}

export function classifyLines(file: string, source: string): LineClass[] {
  return [...analyze(file, source).classes]
}

export interface Counts {
  readonly comment: number
  readonly code: number
  readonly directive: number
}

function countOf(classes: readonly LineClass[]): Counts {
  let comment = 0
  let code = 0
  let directive = 0
  for (const each of classes) {
    if (each === "comment") comment++
    else if (each === "code") code++
    else if (each === "directive") directive++
  }
  return { comment, code, directive }
}

export interface FileCounts extends Counts {
  readonly path: string
  readonly kind: FileKind
}

export interface TreeReport {
  readonly kinds: Readonly<Record<FileKind, Counts>>
  readonly files: readonly FileCounts[]
  readonly unparsed: readonly string[]
}

export const shareOf = ({ comment, code }: Pick<Counts, "comment" | "code">): number =>
  comment + code === 0 ? 0 : comment / (comment + code)

const isOver = (kind: FileKind, counts: Counts): boolean => shareOf(counts) >= BUDGET[kind]

function netShareOf(netComment: number, netCode: number): number {
  if (netComment <= 0) return 0
  if (netComment + netCode <= 0) return 1
  return shareOf({ comment: netComment, code: netCode })
}

function gitBytes(repoDir: string, args: readonly string[], stdin?: Uint8Array): Buffer {
  const run = Bun.spawnSync(["git", ...args], {
    cwd: repoDir,
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  if (!run.success) {
    throw new NotMeasuredError(
      `git ${args[0]} failed: ${run.stderr.toString().trim().split("\n")[0] ?? ""}`,
    )
  }
  return run.stdout
}

const git = (repoDir: string, args: readonly string[]): string =>
  gitBytes(repoDir, args).toString("utf8")

const listed = (output: string): string[] => output.split("\0").filter((name) => name !== "")

export function measureTree(repoDir: string): TreeReport {
  toolsOrThrow()
  const root = git(repoDir, ["rev-parse", "--show-toplevel"]).trim()
  const files: FileCounts[] = []
  const unparsed: string[] = []
  for (const file of listed(git(root, ["ls-files", "-z"])).filter(isCounted)) {
    let source: string
    try {
      source = readFileSync(path.join(root, file), "utf8")
    } catch {
      continue
    }
    const { classes, problem } = analyze(file, source)
    if (problem !== undefined) unparsed.push(`${file}: ${problem}`)
    files.push({ path: file, kind: kindOf(file), ...countOf(classes) })
  }
  const total = (kind: FileKind): Counts => {
    const mine = files.filter((file) => file.kind === kind)
    const sum = (field: keyof Counts): number => mine.reduce((all, file) => all + file[field], 0)
    return { comment: sum("comment"), code: sum("code"), directive: sum("directive") }
  }
  return { kinds: { production: total("production"), test: total("test") }, files, unparsed }
}

export interface DiffFile {
  readonly path: string
  readonly kind: FileKind
  readonly commentAdded: number
  readonly commentRemoved: number
  readonly codeAdded: number
  readonly codeRemoved: number
}

export interface DiffKind {
  readonly netComment: number
  readonly netCode: number
  readonly share: number
  readonly over: boolean
}

export interface DiffReport {
  readonly base: string
  readonly kinds: Readonly<Record<FileKind, DiffKind>>
  readonly files: readonly DiffFile[]
  readonly over: boolean
  readonly unparsed: readonly string[]
  readonly unparsedFiles: readonly string[]
}

interface Hunk {
  readonly removedFrom: number
  readonly removed: number
  readonly addedFrom: number
  readonly added: number
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

// git writes a path holding a quote, a backslash or a control character in double quotes, with C escapes.
const C_ESCAPES: Readonly<Record<string, string>> = {
  a: "\u0007",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
}

function unquoted(name: string): string {
  if (!name.startsWith('"')) return name
  const bytes = Buffer.from(name.slice(1, -1)).toString("latin1")
  const decoded = bytes.replace(/\\([0-7]{3}|.)/g, (_, escape: string) =>
    escape.length === 3 ? String.fromCharCode(parseInt(escape, 8)) : (C_ESCAPES[escape] ?? escape),
  )
  return Buffer.from(decoded, "latin1").toString("utf8")
}

function parseHunks(diff: string): Map<string, Hunk[]> {
  const hunks = new Map<string, Hunk[]>()
  let current: Hunk[] | undefined
  let removedPath = ""
  let remaining = 0
  let inHeader = false
  for (const line of diff.split("\n")) {
    if (remaining > 0 && !line.startsWith("\\")) {
      remaining--
      continue
    }
    if (line.startsWith("diff --git ")) {
      inHeader = true
      current = undefined
    } else if (inHeader && line.startsWith("--- ")) {
      removedPath = unquoted(line.slice(4).replace(/\t$/, ""))
    } else if (inHeader && line.startsWith("+++ ")) {
      const added = unquoted(line.slice(4).replace(/\t$/, ""))
      const name = added === "/dev/null" ? removedPath.slice(2) : added.slice(2)
      current = hunks.get(name) ?? []
      hunks.set(name, current)
    } else if (current) {
      const match = HUNK.exec(line)
      if (!match) continue
      inHeader = false
      const hunk: Hunk = {
        removedFrom: Number(match[1]),
        removed: match[2] === undefined ? 1 : Number(match[2]),
        addedFrom: Number(match[3]),
        added: match[4] === undefined ? 1 : Number(match[4]),
      }
      current.push(hunk)
      remaining = hunk.removed + hunk.added
    }
  }
  return hunks
}

function baseSources(root: string, base: string, files: readonly string[]): Map<string, string> {
  const sources = new Map<string, string>()
  if (files.length === 0) return sources
  // -z reads NUL-separated names, so a name with a newline stays one.
  const output = gitBytes(
    root,
    ["cat-file", "--batch", "-z"],
    Buffer.from(files.map((file) => `${base}:${file}\0`).join("")),
  )
  let at = 0
  for (const file of files) {
    const lineEnd = output.indexOf(0x0a, at)
    const header = output.toString("utf8", at, lineEnd).split(" ")
    at = lineEnd + 1
    if (header[1] === "missing") continue
    const size = Number(header[2])
    sources.set(file, output.toString("utf8", at, at + size))
    at += size + 1
  }
  return sources
}

const fileOrEmpty = (root: string, file: string): string => {
  try {
    return readFileSync(path.join(root, file), "utf8")
  } catch {
    return ""
  }
}

function baseOf(root: string, given: string | undefined): string {
  if (given !== undefined) {
    try {
      return git(root, ["rev-parse", "--verify", "--quiet", `${given}^{commit}`]).trim()
    } catch {
      throw new NotMeasuredError(`the base ${given} is not a commit`)
    }
  }
  for (const upstream of ["origin/main", "main"]) {
    try {
      return git(root, ["merge-base", "HEAD", upstream]).trim()
    } catch {
      continue
    }
  }
  throw new NotMeasuredError("no base: neither origin/main nor main has a merge base with HEAD")
}

export async function measureDiff(repoDir: string, base?: string): Promise<DiffReport> {
  toolsOrThrow()
  const root = git(repoDir, ["rev-parse", "--show-toplevel"]).trim()
  const baseCommit = baseOf(root, base)
  const hunks = parseHunks(
    git(root, [
      "-c",
      "core.quotePath=false",
      "diff",
      "-U0",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      baseCommit,
      "--",
    ]),
  )
  const untracked = listed(git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).filter(
    isCounted,
  )
  const touched = [...hunks.keys()].filter(isCounted)
  const removedIn = touched.filter((file) => hunks.get(file)?.some((hunk) => hunk.removed > 0))
  const before = baseSources(root, baseCommit, removedIn)

  const files: DiffFile[] = []
  const unparsed: string[] = []
  const unparsedFiles: string[] = []
  const classesOf = (file: string, source: string): readonly LineClass[] => {
    const { classes, problem } = analyze(file, source)
    if (problem !== undefined) {
      unparsed.push(`${file}: ${problem}`)
      unparsedFiles.push(file)
    }
    return classes
  }

  for (const file of touched) {
    const fileHunks = hunks.get(file) ?? []
    let commentAdded = 0
    let commentRemoved = 0
    let codeAdded = 0
    let codeRemoved = 0
    const add = fileHunks.some((hunk) => hunk.added > 0)
    const after = add ? classesOf(file, fileOrEmpty(root, file)) : []
    const gone = removedIn.includes(file) ? classesOf(file, before.get(file) ?? "") : []
    for (const hunk of fileHunks) {
      for (let line = hunk.addedFrom; line < hunk.addedFrom + hunk.added; line++) {
        const each = after[line - 1]
        if (each === "comment") commentAdded++
        else if (each === "code") codeAdded++
      }
      for (let line = hunk.removedFrom; line < hunk.removedFrom + hunk.removed; line++) {
        const each = gone[line - 1]
        if (each === "comment") commentRemoved++
        else if (each === "code") codeRemoved++
      }
    }
    files.push({
      path: file,
      kind: kindOf(file),
      commentAdded,
      commentRemoved,
      codeAdded,
      codeRemoved,
    })
  }
  for (const file of untracked) {
    const counts = countOf(classesOf(file, fileOrEmpty(root, file)))
    files.push({
      path: file,
      kind: kindOf(file),
      commentAdded: counts.comment,
      commentRemoved: 0,
      codeAdded: counts.code,
      codeRemoved: 0,
    })
  }

  const kindReport = (kind: FileKind): DiffKind => {
    const mine = files.filter((file) => file.kind === kind)
    const sum = (pick: (file: DiffFile) => number): number =>
      mine.reduce((all, file) => all + pick(file), 0)
    const netComment = sum((file) => file.commentAdded - file.commentRemoved)
    const netCode = sum((file) => file.codeAdded - file.codeRemoved)
    const share = netShareOf(netComment, netCode)
    return { netComment, netCode, share, over: share >= BUDGET[kind] }
  }
  const kinds = { production: kindReport("production"), test: kindReport("test") }
  return {
    base: baseCommit,
    kinds,
    files,
    over: kinds.production.over || kinds.test.over,
    unparsed,
    unparsedFiles,
  }
}

const percent = (share: number): string => `${(share * 100).toFixed(2)}%`

function treeText(report: TreeReport, withFiles: boolean): string {
  const lines = KINDS.map((kind) => {
    const counts = report.kinds[kind]
    return `${kind.padEnd(10)} comment ${counts.comment}, code ${counts.code}, share ${percent(shareOf(counts))}, directive ${counts.directive}, budget ${percent(BUDGET[kind])}${isOver(kind, counts) ? " (over)" : ""}`
  })
  if (withFiles) {
    lines.push("", "kind        comment      code   share  path")
    const sorted = [...report.files].sort((a, b) => b.comment - a.comment)
    for (const file of sorted) {
      lines.push(
        `${file.kind.padEnd(10)} ${String(file.comment).padStart(8)} ${String(file.code).padStart(9)} ${percent(shareOf(file)).padStart(7)}  ${file.path}`,
      )
    }
  }
  if (report.unparsed.length > 0) {
    lines.push("", "Not parsed cleanly:", ...report.unparsed.map((entry) => `  ${entry}`))
  }
  return `${lines.join("\n")}\n`
}

function diffText(report: DiffReport): string {
  const lines = [`comment budget against ${report.base.slice(0, 10)}`]
  for (const kind of KINDS) {
    const each = report.kinds[kind]
    lines.push(
      `${kind.padEnd(10)} net comment ${each.netComment}, net code ${each.netCode}, share ${percent(each.share)}, budget ${percent(BUDGET[kind])}${each.over ? " (over)" : ""}`,
    )
  }
  for (const kind of KINDS.filter((each) => report.kinds[each].over)) {
    lines.push("", `Files that added the most ${kind} comment lines:`)
    const top = report.files
      .filter((file) => file.kind === kind && file.commentAdded > 0)
      .sort((a, b) => b.commentAdded - a.commentAdded)
      .slice(0, 10)
    for (const file of top) {
      lines.push(`  +${file.commentAdded} -${file.commentRemoved}  ${file.path}`)
    }
  }
  if (report.unparsed.length > 0) {
    lines.push("", "Not parsed cleanly:", ...report.unparsed.map((entry) => `  ${entry}`))
  }
  return `${lines.join("\n")}\n`
}

interface Options {
  readonly files: boolean
  readonly diff: boolean
  readonly base: string | undefined
  readonly hook: boolean
}

function parseArguments(argv: readonly string[]): Options | string {
  let files = false
  let diff = false
  let hook = false
  let base: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === "--files") files = true
    else if (argument === "--hook") hook = true
    else if (argument === "--diff") {
      diff = true
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith("--")) {
        base = next
        index++
      }
    } else return `unknown argument ${argument}; use --files, --diff [base] or --diff --hook`
  }
  if (hook && !diff) return "--hook needs --diff"
  if (files && diff) return "--files and --diff don't combine"
  return { files, diff, base, hook }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

// A PostToolUse hook's stdin JSON names the edited file in tool_input.file_path or notebook_path.
async function editedFile(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined
  try {
    const input: unknown = JSON.parse(await Bun.stdin.text())
    const toolInput = isRecord(input) ? input["tool_input"] : undefined
    const file = isRecord(toolInput)
      ? (toolInput["file_path"] ?? toolInput["notebook_path"])
      : undefined
    return typeof file === "string" ? file : undefined
  } catch {
    return undefined
  }
}

const realOrResolved = (file: string): string => {
  try {
    return realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}

function isUncounted(repoDir: string, file: string): boolean {
  const root = realpathSync(git(repoDir, ["rev-parse", "--show-toplevel"]).trim())
  const relative = path.relative(root, realOrResolved(file))
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return true
  }
  return !isCounted(relative.split(path.sep).join("/"))
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseArguments(argv)
  if (typeof options === "string") {
    console.error(`comment budget: ${options}`)
    return argv.includes("--hook") ? 1 : 2
  }
  try {
    const edited = options.hook ? await editedFile() : undefined
    if (edited !== undefined && isUncounted(process.cwd(), edited)) return 0
    if (options.diff) {
      const report = await measureDiff(process.cwd(), options.base)
      const { unparsedFiles } = report
      if (options.hook) {
        if (unparsedFiles.length > 0) {
          const verb = unparsedFiles.length === 1 ? "doesn't" : "don't"
          console.error(`comment budget: not measured: ${unparsedFiles.join(", ")} ${verb} parse`)
          return 1
        }
        if (!report.over) return 0
        console.error(diffText(report))
        return 2
      }
      process.stdout.write(diffText(report))
      if (unparsedFiles.length > 0) return 2
      return report.over ? 1 : 0
    }
    const report = measureTree(process.cwd())
    process.stdout.write(treeText(report, options.files))
    if (report.unparsed.length > 0) return 2
    return KINDS.some((kind) => isOver(kind, report.kinds[kind])) ? 1 : 0
  } catch (error) {
    if (!options.hook && !(error instanceof NotMeasuredError)) throw error
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error)
    console.error(`comment budget: not measured: ${reason}`)
    return options.hook ? 1 : 2
  }
}

if (import.meta.main) {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error
  })
  process.exitCode = await main(process.argv.slice(2))
}
