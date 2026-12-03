/**
 * Where a file outside the old tree names a path inside it.
 *
 * The old tree is today's app: electron/, src/, cli/, web/ and test/. Work
 * product 6.5 deletes it, so no other file may import, read or name a path
 * in it but those old-tree-references.test.ts pins, each to the paths it
 * may still name. A file names one in its code: in TypeScript, JavaScript
 * and JSON, a string, template or regex literal, or the literals a `join(`
 * or `resolve(` call takes in a row; in markdown, a code span or block, a
 * link's target, or a tag with its attributes; in a config, script,
 * workflow or other text file, anything but a comment. A folder named
 * alone counts where a path must be: after `cd`, `working-directory:` and
 * the like, after a substitution naming the working directory
 * (`$GITHUB_WORKSPACE/web`), in `join(ROOT, "web")`, or after `../`.
 * Comments and markdown's prose don't count: they cite the old code a port
 * came from, which stays true once it is gone.
 *
 * The guard lives until 6.5 PR3, which deletes the old tree and this guard
 * with it, and adds old-tree-gone.test.ts in their place. It guards the
 * moves of PR1 and PR2, so the deletion breaks nothing that still reads
 * the tree.
 */
import path from "node:path"

/**
 * The old tree's folders, each with what it held at 11a21e7c2: the second
 * part of each path `git ls-files <folder>` lists. A path is in the old
 * tree when it is a folder alone (`src/`), a glob over one (`web/**`), or
 * starts with one of these or with a folder its tools wrote untracked
 * (`UNTRACKED`). So a runbook's own `src/infra`, or a test's
 * `web/eu-west-1` value, is not the old tree's.
 */
export const OLD_TREE = {
  cli: ["commands", "index.ts", "mcp", "test", "tsconfig.json"],
  electron: ["e2e", "main", "preload", "shared"],
  src: [
    "domain",
    "errors",
    "ini.d.ts",
    "layers",
    "logger.test.ts",
    "logger.ts",
    "mdx.test.ts",
    "mdx.ts",
    "node-crypto.d.ts",
    "path-validation.test.ts",
    "path-validation.ts",
    "remarkLiteralOnly.test.ts",
    "remarkLiteralOnly.ts",
    "remote-source.test.ts",
    "remote-source.ts",
    "runbooks-version.test.ts",
    "runbooks-version.ts",
    "services",
    "test-utils",
    "types.ts",
    "watcher.test.ts",
    "watcher.ts",
  ],
  test: ["fixtures", "integration"],
  web: [
    ".gitignore",
    "README.md",
    "e2e",
    "index.html",
    "playwright.config.ts",
    "public",
    "src",
    "tsconfig.app.json",
    "tsconfig.e2e.json",
    "tsconfig.json",
    "tsconfig.node.json",
    "vitest.config.ts",
  ],
} as const satisfies Readonly<Record<string, ReadonlyArray<string>>>

/** The folders the old tree's tools write inside it, which git ignores. */
const UNTRACKED: ReadonlyArray<string> = ["node_modules", "test-results"]

/** A path inside the old tree that a file names, by the line it is on. */
export interface Reference {
  readonly line: number
  /** The path from the repo root, as the file names it: a glob stays one. */
  readonly path: string
}

/** The paths in the old tree a file may name, each with how many times. */
export type Pins = Readonly<Record<string, number>>

/**
 * How `found`, the references in each tracked file, differs from
 * `pinned`, the paths each file may name: one line for each path a file
 * names more or fewer times than it is pinned to. A file `pinned` doesn't
 * hold may name none.
 */
export function unpinned(
  found: ReadonlyMap<string, ReadonlyArray<Reference>>,
  pinned: Readonly<Record<string, Pins>>,
): string[] {
  const files = new Set([...found.keys(), ...Object.keys(pinned)])
  return [...files].sort().flatMap((file) => {
    const references = found.get(file) ?? []
    const pins = pinned[file] ?? {}
    const paths = new Set([...references.map((r) => r.path), ...Object.keys(pins)])
    return [...paths].sort().flatMap((named) => {
      const lines = references.filter((r) => r.path === named).map((r) => r.line)
      const allowed = pins[named] ?? 0
      if (lines.length === allowed) return []
      const at = lines.length === 0 ? "" : ` (line ${lines.join(", ")})`
      return [`${file}: ${named} named ${lines.length}${at}, pinned ${allowed}`]
    })
  })
}

/** Each place in `text`, the tracked file `file` (its path from the repo root), that names a path in the old tree. */
export function referencesIn(file: string, text: string): Reference[] {
  const dir = path.posix.dirname(file)
  const start = startOf(file)
  return piecesOf(file, text).flatMap((piece) =>
    Array.from(piece.text.matchAll(CANDIDATE)).flatMap((match): Reference[] => {
      const { subst, dots = "", folder = "", rest } = match.groups ?? {}
      const before = piece.text.slice(0, match.index)
      const fromWorkingDir = subst !== undefined && ROOT_EXPRESSIONS.has(expressionName(subst))
      // A folder named alone is a path only where a path must be.
      const isPath =
        rest !== undefined ||
        dots !== "" ||
        fromWorkingDir ||
        piece.bare === true ||
        IN_FOLDER.test(before)
      if (!isPath) return []
      const named = dots + folder + (rest ?? "")
      const from = subst !== undefined ? "root" : (piece.base ?? fromOf(start, dots))
      const fromRoot = path.posix.normalize(from === "file" ? path.posix.join(dir, named) : named)
      if (!isInOldTree(fromRoot)) return []
      const line = piece.line + linesIn(before)
      // A sentence's full stop after a path is not part of it.
      return [{ line, path: fromRoot.replace(/\.+$/, "") }]
    }),
  )
}

/**
 * Text that may be a path into the old tree: one of its folders, after
 * `./` and `../` parts or none, alone or with a `/` and more. It starts a
 * word, or follows a substitution and a `/`, as
 * `${{ github.workspace }}/web` and `$PWD/web` do.
 */
const CANDIDATE = new RegExp(
  [
    String.raw`(?:(?<subst>\$\{\{[^{}]*\}\}|\$\{[^{}]*\}|\$\([^()]*\)|\$[A-Za-z_]\w*)\/|(?<![\w.@~/\\$-]))`,
    String.raw`(?<dots>(?:\.{1,2}\/)*)`,
    String.raw`(?<folder>cli|electron|src|test|web)`,
    String.raw`(?:(?<rest>\/[^\s"'\x60<>()[\]{},;|&:]*)|(?![\w@-]|\.\w))`,
  ].join(""),
  "g",
)

/** The text before a folder named alone that makes it a path: `cd` or `pushd`, a workflow's `working-directory:`, or a `--cwd` or `-C` option. */
const IN_FOLDER =
  /(?:(?:^|[\s;&|(])(?:cd|pushd)\s+|working-directory:\s*|--cwd(?:=|\s+)|(?:^|\s)-C\s+)["']?$/

/** A substitution's or an expression's name, without `$`, braces, parentheses or spaces: `${{ github.workspace }}` is `github.workspace`. */
const expressionName = (expression: string): string => expression.replace(/[\s${}()]/g, "")

/** The names of the working directory, which the repo's tools and tests run in: the repo root. */
const ROOT_EXPRESSIONS: ReadonlySet<string> = new Set([
  "GITHUB_WORKSPACE",
  "github.workspace",
  "PWD",
  "pwd",
  "process.cwd",
  "cwd",
  "ROOT",
  "REPO",
  "REPO_ROOT",
  "repoRoot",
  "root",
])

/** The names of a script's own folder. */
const FILE_FOLDER_EXPRESSIONS: ReadonlySet<string> = new Set([
  "import.meta.dirname",
  "import.meta.dir",
  "__dirname",
])

/** Where a path after `expression` starts, if the name says. */
function baseAfter(expression: string): Piece["base"] {
  const name = expressionName(expression)
  if (FILE_FOLDER_EXPRESSIONS.has(name)) return "file"
  if (ROOT_EXPRESSIONS.has(name)) return "root"
  return undefined
}

/**
 * Where a file's relative paths start: all from its own folder (`own`),
 * all from the working directory it runs in, the repo root (`workdir`),
 * or a plain one from the root and a `./` or `../` one from its folder, as
 * an import's (`import`).
 */
function startOf(file: string): "own" | "workdir" | "import" {
  const base = path.posix.basename(file)
  if (OWN_FOLDER.test(base) || TEST_DATA.test(file)) return "own"
  if (RUN_IN_WORKING_DIR.has(path.posix.extname(base).slice(1)) || RUN_IN_WORKING_DIR.has(base)) {
    return "workdir"
  }
  return "import"
}

const fromOf = (start: ReturnType<typeof startOf>, dots: string): "file" | "root" =>
  start === "own" || (start === "import" && dots !== "") ? "file" : "root"

/** Workflows, shell and Python scripts, the justfile and a Dockerfile: they run in the working directory, the repo root, wherever they are. */
const RUN_IN_WORKING_DIR: ReadonlySet<string> = new Set([
  "yml",
  "yaml",
  "sh",
  "bash",
  "py",
  "justfile",
  "Dockerfile",
])

/**
 * Files whose plain relative paths are from their own folder, not from the
 * repo root: JSON and TOML configs, as a tsconfig's `include` is; a tool's
 * `*.config.*` file, as Playwright's `testDir` and Astro's paths are; and
 * the git and Vercel dotfiles.
 */
const OWN_FOLDER =
  /\.jsonc?$|\.toml$|\.config\.[cm]?[jt]sx?$|^\.(?:gitignore|vercelignore|gitattributes)$/

/**
 * Runbooks and the data tests run them on: in a `testdata/` or `runbooks/`
 * folder, whose paths are from their own folder too, as a runbook runs in
 * its own working directory, never in the repo's. So a runbook's
 * `mkdir web/src` is its own, and only a `../` out of it reaches the repo.
 */
const TEST_DATA = /(?:^|\/)(?:testdata|runbooks)\//

const isOldFolder = (name: string): name is keyof typeof OLD_TREE => Object.hasOwn(OLD_TREE, name)

function isInOldTree(fromRoot: string): boolean {
  const [top = "", next = ""] = fromRoot.split("/")
  if (!isOldFolder(top)) return false
  const held: ReadonlyArray<string> = OLD_TREE[top]
  return next === "" || /[*?{[]/.test(next) || held.includes(next) || UNTRACKED.includes(next)
}

const linesIn = (text: string): number => text.split("\n").length - 1

/** A run of a file's code that a path can be named in, by the line it starts on. */
interface Piece {
  readonly line: number
  readonly text: string
  /** Where its paths start, when its place says: after `${ROOT}/` or in `join(import.meta.dirname, ...)`. */
  readonly base?: "file" | "root" | undefined
  /** Whether a folder named alone is a path here, as `join(ROOT, "web")`'s is. */
  readonly bare?: boolean
}

/** `file`'s code, by its kind. */
function piecesOf(file: string, text: string): Piece[] {
  const base = path.posix.basename(file)
  const ext = path.posix.extname(base).slice(1)
  if (SCRIPT_LIKE.has(ext)) return scriptPieces(text)
  if (ext === "md" || ext === "mdx") return markdownPieces(text)
  if (HASH_COMMENTED.has(ext) || HASH_COMMENTED.has(base)) return hashPieces(text)
  if (ext === "css") return [{ line: 1, text: blank(text, /\/\*[\s\S]*?\*\//g) }]
  return [{ line: 1, text: blank(text, /<!--[\s\S]*?-->/g) }]
}

/** Files with JavaScript's literals and `//` and `/* *\/` comments. */
const SCRIPT_LIKE = new Set(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc"])

/** Files, by extension or name, whose comments start with `#`. */
const HASH_COMMENTED = new Set([
  "yml",
  "yaml",
  "sh",
  "bash",
  "toml",
  "py",
  "hcl",
  "tf",
  "justfile",
  "Dockerfile",
  ".gitignore",
  ".vercelignore",
  ".gitattributes",
])

/** `text` with each match of `pattern` cut down to its newlines, so the lines after keep their numbers. */
const blank = (text: string, pattern: RegExp): string =>
  text.replace(pattern, (comment) => comment.replace(/[^\n]/g, ""))

/** Each line up to its comment: a `#` that starts the line or follows a space, outside quotes. */
function hashPieces(text: string): Piece[] {
  return text.split("\n").map((line, index) => {
    let quote = ""
    for (let i = 0; i < line.length; i++) {
      const c = line[i]
      if (quote !== "") {
        if (c === quote) quote = ""
      } else if (c === '"' || c === "'") quote = c
      else if (c === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
        return { line: index + 1, text: line.slice(0, i) }
      }
    }
    return { line: index + 1, text: line }
  })
}

/**
 * Markdown's code: fenced blocks, MDX's `import` and `export` lines, code
 * spans, link targets, and tags with their attributes. HTML comments and
 * the prose are left out.
 */
function markdownPieces(text: string): Piece[] {
  const pieces: Piece[] = []
  const prose: string[] = []
  let fence = ""
  blank(text, /<!--[\s\S]*?-->/g)
    .split("\n")
    .forEach((line, index) => {
      const opens = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
      const isCode = fence !== "" || opens !== undefined || /^(?:import|export)\s/.test(line)
      if (fence !== "" && opens?.startsWith(fence)) fence = ""
      else if (fence === "" && opens !== undefined) fence = opens
      else if (isCode) pieces.push({ line: index + 1, text: line })
      prose.push(isCode ? "" : line)
    })
  const rest = prose.join("\n")
  for (const pattern of MARKDOWN_CODE) {
    for (const match of rest.matchAll(pattern)) {
      const line = 1 + linesIn(rest.slice(0, match.index))
      pieces.push({ line, text: match.groups?.["code"] ?? "" })
    }
  }
  return pieces
}

/** Markdown's inline code, each in its `code` group. */
const MARKDOWN_CODE = [
  // A code span: between runs of backticks of one length, within a paragraph.
  /(?<ticks>`+)(?<code>[^`](?:(?!\n\s*\n)[\s\S])*?)\k<ticks>(?!`)/g,
  // A link's or image's target, inline or by reference.
  /\]\(\s*<?(?<code>[^)\s>]+)/g,
  /^[ \t]*\[[^\]]+\]:[ \t]*<?(?<code>[^\s>]+)/gm,
  // An HTML or MDX tag, with its attributes.
  /(?<code><[A-Za-z][^<>]*>)/g,
]

/** The words after which a `/` starts a regex literal rather than dividing. */
const REGEX_AFTER = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
])

/** A token of script code, as far as the scan needs one. A literal is a piece too. */
interface Token extends Piece {
  readonly kind: "literal" | "word" | "punct"
}

/**
 * A script's literals: strings, regexes and templates (each part between
 * substitutions), and the literals a `join(` or `resolve(` call takes in a
 * row, joined by `/`. Comments are skipped. A string or regex ends at its
 * line, so text a scan misreads as one, as in JSX's prose, is a line's.
 */
function scriptPieces(text: string): Piece[] {
  const tokens: Token[] = []
  /** For each `{` open, where its tokens start if it opened a template's substitution. */
  const braces: Array<number | undefined> = []
  let line = 1
  let i = 0

  const take = (kind: Token["kind"], tokenText: string, at = line, place: Partial<Piece> = {}) => {
    tokens.push({ ...place, kind, text: tokenText, line: at })
  }
  const moveTo = (end: number) => {
    line += linesIn(text.slice(i, end))
    i = end
  }
  /**
   * Read a template's text from `i` to its closing backtick or next `${`.
   * After a substitution, `substitution`'s code, a leading `/` joins a path
   * to it: from the repo root, or the script's folder if the code names it.
   */
  const templatePart = (substitution?: string) => {
    let end = i
    while (end < text.length && text[end] !== "`" && !text.startsWith("${", end)) {
      end += text[end] === "\\" ? 2 : 1
    }
    const at = line
    const part = text.slice(i, end)
    if (substitution === undefined) take("literal", part, at)
    else {
      const base = baseAfter(substitution)
      const place = { base: base ?? "root", bare: base !== undefined }
      take("literal", part.replace(/^\//, ""), at, place)
    }
    moveTo(end)
    if (text[i] === "`") i++
    else if (i < text.length) {
      i += 2
      braces.push(tokens.length)
    }
  }
  const regexMayStart = () => {
    const last = tokens.at(-1)
    return (
      last === undefined ||
      (last.kind === "punct" && last.text !== ")" && last.text !== "]") ||
      (last.kind === "word" && REGEX_AFTER.has(last.text))
    )
  }

  while (i < text.length) {
    const c = text[i] ?? ""
    if (c === "\n") {
      line++
      i++
    } else if (/\s/.test(c)) i++
    else if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i)
      i = end === -1 ? text.length : end
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2)
      moveTo(end === -1 ? text.length : end + 2)
    } else if (c === '"' || c === "'") {
      let end = i + 1
      while (end < text.length && text[end] !== c && text[end] !== "\n") {
        end += text[end] === "\\" ? 2 : 1
      }
      take("literal", text.slice(i + 1, end))
      moveTo(text[end] === c ? end + 1 : end)
    } else if (c === "`") {
      i++
      templatePart()
    } else if (c === "/" && regexMayStart() && regexEnd(text, i) !== undefined) {
      const end = regexEnd(text, i) ?? i
      take("literal", text.slice(i + 1, end).replace(/\\(.)/g, "$1"))
      i = end + 1
    } else if (/[\w$]/.test(c)) {
      const word = /[\w$]+/y
      word.lastIndex = i
      const found = word.exec(text)?.[0] ?? c
      take("word", found)
      i += found.length
    } else if (c === "}" && braces.at(-1) !== undefined) {
      const from = braces.pop()
      i++
      templatePart(
        tokens
          .slice(from)
          .map((token) => token.text)
          .join(""),
      )
    } else {
      if (c === "{") braces.push(undefined)
      if (c === "}") braces.pop()
      take("punct", c)
      i++
    }
  }
  const runs = joinedRuns(tokens)
  const inRuns = new Set(runs.flatMap((run) => run.literals))
  const literals = tokens.filter((token) => token.kind === "literal" && !inRuns.has(token))
  return [...literals, ...runs.map((run) => run.piece)]
}

/** Where the regex literal that starts at `start` ends (its closing `/`), if it closes on its line. */
function regexEnd(text: string, start: number): number | undefined {
  let inClass = false
  for (let j = start + 1; j < text.length; j++) {
    const c = text[j]
    if (c === "\n") return undefined
    if (c === "\\") j++
    else if (c === "[") inClass = true
    else if (c === "]") inClass = false
    else if (c === "/" && !inClass) return j === start + 1 ? undefined : j
  }
  return undefined
}

/**
 * The literals a `join(` or `resolve(` call takes in a row, joined by `/`
 * into one piece that stands for them. After an argument that names the
 * repo root or the script's folder, a run of one counts, and is from
 * there: `join(ROOT, "web")`. After another argument, a run of two or more
 * counts, as the file's other paths do.
 */
function joinedRuns(
  tokens: ReadonlyArray<Token>,
): Array<{ readonly piece: Piece; readonly literals: ReadonlyArray<Token> }> {
  return tokens.flatMap((token, k) => {
    if (token.kind !== "word" || (token.text !== "join" && token.text !== "resolve")) return []
    if (tokens[k + 1]?.text !== "(") return []
    const args: Token[][] = [[]]
    let depth = 0
    for (const t of tokens.slice(k + 2)) {
      if (t.kind === "punct" && "([{".includes(t.text)) depth++
      else if (t.kind === "punct" && ")]}".includes(t.text) && depth-- === 0) break
      if (t.kind === "punct" && t.text === "," && depth === 0) args.push([])
      else args.at(-1)?.push(t)
    }
    const runs: Array<{ literals: Token[]; after?: string }> = [{ literals: [] }]
    for (const arg of args) {
      const [only] = arg
      if (arg.length === 1 && only?.kind === "literal") runs.at(-1)?.literals.push(only)
      else runs.push({ literals: [], after: arg.map((t) => t.text).join("") })
    }
    return runs.flatMap(({ literals, after }) => {
      const base = after === undefined ? undefined : baseAfter(after)
      if (literals.length < (base === undefined ? 2 : 1)) return []
      const text = literals.map((t) => t.text).join("/")
      const line = literals[0]?.line ?? 1
      const piece = base === undefined ? { line, text } : { line, text, base, bare: true }
      return [{ piece, literals }]
    })
  })
}
