/**
 * The baseline gate's fakes: each entry that runs blocks loads the fake
 * credential providers only behind its `fakeCredentialsOn` guard, and picks
 * the real ones otherwise. The guard turns the fakes on only for a run from
 * source (an app that is not packaged, a `runbooks` that is not compiled)
 * with RUNBOOKS_FAKE_CREDENTIALS=1, so such a run signs blocks in against
 * the fakes, and a shipped one never does:
 *
 *   just gate-fakes   (bun baseline/gate/fakes.ts)
 *
 * For each entry that runs blocks (`ENTRIES`: the `runbooks` CLI and the
 * app's main process), it follows what the entry loads at run time
 * (scripts/import-graph.ts) and fails, naming the entry and the imports
 * from it, while:
 *
 * - a file it loads imports a fake (`fakesIn`) itself, unless it is a fake
 *   or GUARDED names it, with the guard that keeps the fake out of a
 *   shipped run, what the entry passes the guard to decide from, and the
 *   test case whose assertion proves it;
 * - no file it loads, but the fakes, picks the real providers (`REAL`);
 * - a file it loads has an `import()` of a module chosen at run time,
 *   which the graph can't follow, unless COMPUTED names it with what it
 *   loads (the lint no-computed-import already refuses a template
 *   literal in every package, and any computed one in the core and the
 *   blocks);
 * - GUARDED or COMPUTED names a file no entry loads as it says; or a
 *   guard's entry no longer passes what it says, as a line of code (not
 *   in a comment, a string or a template: `codeOf`); or its proof's test
 *   case no longer asserts it so, or asserts it more than once, so the
 *   proof doesn't say which, or doesn't run as exactly one test that
 *   passes (`bun test -t`); or the scanner can't read the entry's file or
 *   the proof's as the parser would (`faultsOf`).
 *
 * It holds the app's other test-only switches (`SWITCHES`: the session
 * key, the agent port and the trash folder, each read from the environment
 * only in an app that is not packaged) the same way, failing while main no
 * longer passes one `app.isPackaged` as it says, or the proof that a
 * packaged app ignores the environment no longer holds or runs.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { SyntaxKind } from "typescript/unstable/ast"
import { createScanner } from "typescript/unstable/ast/scanner"
import { importGraph, readsAsCode } from "../../scripts/import-graph.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

/** The entries that run blocks: the `runbooks` CLI's, and the app's main process. */
export const ENTRIES = ["packages/cli/src/main.ts", "packages/app-main/src/main.ts"] as const

/** The fake credential provider: its core, the blocks' scripts for it, and each block's script. */
export const fakesIn = (root: string): ReadonlyArray<string> => [
  "packages/core/src/credential/fake.ts",
  "blocks/fakes.ts",
  ...[...new Bun.Glob("blocks/*/fake.ts").scanSync({ cwd: root })].sort(),
]

/** The real credential providers: the plugin transport's, which runs each provider's binary. */
export const REAL = {
  module: "packages/core/src/credential/plugin.ts",
  name: "pluginCredentialProviders",
} as const

/**
 * A test case, and an assertion it makes once: a whole line of it, trimmed,
 * or whole lines of it in a row, each trimmed, joined by newlines
 * (`linesAt`).
 */
export interface Proof {
  readonly file: string
  readonly test: string
  readonly asserts: string
}

/**
 * What an entry passes a guard to decide from, each a whole line of its
 * code, trimmed (`hasLine`): a mutant of it (a packaged app told it
 * isn't) passes every test, since no test runs an entry, so the gate
 * holds the entry to it. With `call`, each of `passes` is looked for in
 * the entry's first call to it, from `call(`
 * to its closing parenthesis: the same text may be passed elsewhere.
 */
export interface EntryPasses {
  readonly file: string
  readonly call?: string
  readonly passes: ReadonlyArray<string>
}

/**
 * A file that imports a fake and picks it only behind `guard`, deciding
 * from what `entry` passes it, which `proof` shows.
 */
export interface Guard {
  readonly guard: string
  readonly entry: ReadonlyArray<EntryPasses>
  readonly proof: Proof
  readonly why: string
}

export const GUARDED: Readonly<Record<string, Guard>> = {
  "packages/app-main/src/engine.ts": {
    guard: "fakeCredentialsOn",
    entry: [
      {
        file: "packages/app-main/src/main.ts",
        call: "appEngine",
        passes: ["packaged: app.isPackaged,"],
      },
    ],
    proof: {
      file: "packages/app-main/src/engine.test.ts",
      test: "finds the fake's login for a credential block in dev mode, and a packaged app asked for the fakes signs it in through its plugin",
      asserts: [
        "expect(await stateOf({ packaged: true })).toMatchObject({",
        '_tag: "Unavailable",',
        "error: {",
        'kind: "providerFailed",',
        'message: `The aws credential plugin is not installed for ${PLATFORM} at "${binary}". ${PLUGINS_MISSING}`,',
        "},",
        "})",
      ].join("\n"),
    },
    why: "the dev mode (#733): only an app that is not packaged, with RUNBOOKS_FAKE_CREDENTIALS=1",
  },
  "packages/cli/src/credentialProviders.ts": {
    guard: "fakeCredentialsOn",
    entry: [
      {
        file: "packages/cli/src/main.ts",
        passes: ["const RUNBOOKS: Runbooks = { execPath: process.execPath, main: Bun.main }"],
      },
      {
        file: "packages/cli/src/main.ts",
        call: "cliCredentialProviders",
        passes: ["runbooks: RUNBOOKS,"],
      },
    ],
    proof: {
      file: "packages/cli/src/credentialProviders.test.ts",
      test: "are the plugins for a compiled runbooks asked for the fakes, one named bun too: it runs the aws plugin from its bin folder, pinned by the lock",
      asserts: "expect(await describeAws(providersOf(runbooks)[command])).toMatchObject({",
    },
    why: "as the app's dev mode: only a runbooks run from source by Bun, not compiled, with RUNBOOKS_FAKE_CREDENTIALS=1, for the tests whose runbooks sign in with the fakes' logins",
  },
}

/**
 * The app's other test-only switches, each by the file that defines its
 * guard: each reads a variable from the environment only in an app that
 * is not packaged, deciding from what main passes it. As with GUARDED, no
 * test runs main, so a main that passes `false` would pass every test and
 * turn the switch on in a shipped app.
 */
export const SWITCHES: Readonly<Record<string, Guard>> = {
  "packages/app-main/src/sessionCipher.ts": {
    guard: "insecureSessionKeyOn",
    entry: [
      {
        file: "packages/app-main/src/main.ts",
        passes: ["const insecureKey = insecureSessionKeyOn(app.isPackaged, processEnvironment)"],
      },
    ],
    proof: {
      file: "packages/app-main/src/sessionCipher.test.ts",
      test: "asks for the hardcoded key only unpackaged, when RUNBOOKS_TEST_INSECURE_SESSION_KEY=1 asks",
      asserts: "expect(insecureSessionKeyOn(true, on)).toBe(false)",
    },
    why: "RUNBOOKS_TEST_INSECURE_SESSION_KEY=1 encrypts sessions with the key Chromium hardcodes where Linux has no secret service, so Linux CI's e2e can resume one",
  },
  "packages/app-main/src/agentAccess.ts": {
    guard: "agentPort",
    entry: [
      {
        file: "packages/app-main/src/main.ts",
        call: "serveAgentAccess",
        passes: ["port: agentPort(app.isPackaged, processEnvironment),"],
      },
    ],
    proof: {
      file: "packages/app-main/src/agentAccess.test.ts",
      test: "is DEFAULT_PORT in a packaged app, whatever its environment names",
      asserts: 'expect(agentPort(true, { [TEST_PORT_VARIABLE]: "0" })).toBe(DEFAULT_PORT)',
    },
    why: "RUNBOOKS_TEST_AGENT_PORT moves agent access off its port, so tests on one machine don't collide",
  },
  "packages/app-main/src/sessions/trash.ts": {
    guard: "testTrashFolderOn",
    entry: [
      {
        file: "packages/app-main/src/main.ts",
        call: "appTrash",
        passes: ["testTrashFolderOn(app.isPackaged, processEnvironment),"],
      },
    ],
    proof: {
      file: "packages/app-main/src/sessions/trash.test.ts",
      test: "is RUNBOOKS_TEST_TRASH_DIR only in an app that is not packaged",
      asserts:
        'expect(testTrashFolderOn(true, { RUNBOOKS_TEST_TRASH_DIR: "/tmp/trash" })).toBeUndefined()',
    },
    why: "RUNBOOKS_TEST_TRASH_DIR takes a deleted session's folders in place of the system's trash, for e2e runs",
  },
}

/** The files whose `import()` names a module chosen at run time, and what each loads. */
export const COMPUTED: Readonly<Record<string, string>> = {
  "packages/platform-node/src/layers/wasmLoad.ts":
    "the vendored boilerplate's wasm_exec.js, found beside its WASM",
}

/** A file an entry loads that imports a fake itself, and the imports from the entry to it. */
export interface Importer {
  readonly entry: string
  readonly importer: string
  readonly fakes: ReadonlyArray<string>
  readonly via: ReadonlyArray<string>
}

/**
 * The files `entry` loads at run time, each with its text and the imports
 * from the entry to it.
 */
function loadedBy(root: string, entry: string) {
  return importGraph(root, entry).files.map(({ name, via }) => ({
    name,
    via,
    text: readFileSync(path.join(root, name), "utf8"),
  }))
}

/** Of `modules`, those `file` imports itself, not through another file. */
const importedBy = (root: string, file: string, modules: ReadonlyArray<string>) =>
  importGraph(root, file)
    .files.filter(({ name, via }) => via.length === 1 && modules.includes(name))
    .map(({ name }) => name)

/**
 * The files `entry` loads at run time, but the fakes, that import one of
 * `fakes` themselves. A type-only import loads nothing, so is not one. Only
 * a file whose text says "fake" is followed: an import of a fake names it.
 */
export function importersOf(
  root: string,
  entry: string,
  fakes: ReadonlyArray<string>,
): ReadonlyArray<Importer> {
  return loadedBy(root, entry)
    .filter(({ name, text }) => !fakes.includes(name) && /fake/iu.test(text))
    .flatMap(({ name, via }) => {
      const direct = importedBy(root, name, fakes)
      return direct.length === 0 ? [] : [{ entry, importer: name, fakes: direct, via }]
    })
}

/**
 * The files `entry` loads at run time, but the fakes, that import
 * `real.module` themselves and name `real.name`: where the entry picks the
 * real providers.
 */
export function realPickersOf(
  root: string,
  entry: string,
  fakes: ReadonlyArray<string>,
  real: { readonly module: string; readonly name: string } = REAL,
): ReadonlyArray<string> {
  const names = new RegExp(`\\b${real.name}\\b`, "u")
  return loadedBy(root, entry)
    .filter(
      ({ name, text }) =>
        name !== real.module &&
        !fakes.includes(name) &&
        names.test(text) &&
        importedBy(root, name, [real.module]).length > 0,
    )
    .map(({ name }) => name)
}

/** A macro import's attribute: Bun's transpiler would run the macro, so it is read as a plain import. */
const MACRO = /\s+with\s*\{\s*type:\s*["']macro["']\s*\}/gu

/**
 * The arguments of `text`'s `import()`s that are not a plain string: a
 * module chosen at run time. The file is transpiled first, so a comment or
 * a type is not read as one.
 */
export function computedImports(text: string, loader: "ts" | "tsx"): ReadonlyArray<string> {
  const code = new Bun.Transpiler({ loader }).transformSync(text.replace(MACRO, ""))
  return [...code.matchAll(/\bimport\(\s*([^)]*)\)/gu)]
    .map(([, argument = ""]) => argument.trim())
    .filter((argument) => !/^(["'])[^"'`$]*\1$/u.test(argument))
}

/** The computed `import()`s of each code file `entry` loads, by file (`readsAsCode`). */
export function computedIn(
  root: string,
  entry: string,
): Readonly<Record<string, ReadonlyArray<string>>> {
  return Object.fromEntries(
    loadedBy(root, entry).flatMap(({ name, text }) => {
      if (!readsAsCode(name)) return []
      const found = computedImports(text, name.endsWith(".tsx") ? "tsx" : "ts")
      return found.length === 0 ? [] : [[name, found]]
    }),
  )
}

/**
 * A source as two texts the length of it, line for line: `text` with each
 * comment blanked, and `code` with each string's, template's and regular
 * expression's contents blanked as well, so what is inside a comment, a
 * string, a template or a pattern is no line of code.
 */
export interface Code {
  readonly text: string
  readonly code: string
}

/** The tokens after which a `/` divides, rather than starting a regular expression. */
const DIVIDES_AFTER: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.Identifier,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateTail,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.CloseBraceToken,
  SyntaxKind.ThisKeyword,
  SyntaxKind.SuperKeyword,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
])

/** The tokens whose contents, between their quotes or backticks, are no code. */
const QUOTED: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateTail,
])

/** The tokens of space between tokens that are no comment. */
const TRIVIA: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.WhitespaceTrivia,
  SyntaxKind.NewLineTrivia,
  SyntaxKind.ConflictMarkerTrivia,
])

/** What a token the scanner can leave unterminated is, by its kind. */
const UNTERMINATED: ReadonlyMap<SyntaxKind, string> = new Map([
  [SyntaxKind.StringLiteral, "string"],
  [SyntaxKind.NoSubstitutionTemplateLiteral, "template"],
  [SyntaxKind.TemplateHead, "template"],
  [SyntaxKind.TemplateMiddle, "template"],
  [SyntaxKind.TemplateTail, "template"],
  [SyntaxKind.RegularExpressionLiteral, "regular expression"],
  [SyntaxKind.MultiLineCommentTrivia, "comment"],
])

/**
 * `source` as `Code`, and what in it the scanner couldn't read as the
 * parser would (`faultsOf`). The scanner can't tell on its own a
 * template's `}` from a block's, or a regular expression's `/` from a
 * division, which the parser tells it: this keeps a stack of the braces
 * and templates open, and reads a `/` after an operand (`DIVIDES_AFTER`)
 * as a division and anywhere else as a regular expression. It reads
 * TypeScript, not JSX: in a .tsx file it reads JSX's text as code, where a
 * `'` opens a string to the line's end, and it throws at an entity such
 * as `&#8984;` (below).
 *
 * Where the scanner reads no further, as typescript@7.0.2's doesn't past a
 * `#` that starts no private name (`#`, `#1`, an entity's), handing back
 * the same empty token for ever, this throws a plain Error naming `file`
 * (or only the source), the line and offset, and the token, rather than
 * loop.
 */
function read(source: string, file?: string): Code & { readonly faults: ReadonlyArray<string> } {
  const text = source.split("")
  const code = source.split("")
  const faults: Array<string> = []
  const lineOf = (at: number) => source.slice(0, at).split("\n").length
  const blank = (chars: Array<string>, start: number, end: number) => {
    for (let at = start; at < end; at++)
      if (chars[at] !== "\n" && chars[at] !== "\r") chars[at] = " "
  }
  const scanner = createScanner(false, undefined, source)
  const open: Array<{ readonly kind: "{" | "template"; readonly at: number }> = []
  let last: SyntaxKind | undefined
  let through = 0
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    if (kind === SyntaxKind.CloseBraceToken) {
      const closes = open.pop()
      if (closes === undefined)
        faults.push(`line ${lineOf(scanner.getTokenStart())}: a } that closes nothing`)
      else if (closes.kind === "template") kind = scanner.reScanTemplateToken(false)
    } else if (
      (kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
      (last === undefined || !DIVIDES_AFTER.has(last))
    )
      kind = scanner.reScanSlashToken()
    const start = scanner.getTokenStart()
    const end = scanner.getTokenEnd()
    if (end <= through)
      throw new Error(
        `TypeScript's scanner reads no further in ${file ?? "the source"}, at line ${lineOf(start)} (offset ${start}): a ${SyntaxKind[kind]} token ${JSON.stringify(source.slice(start, end))} before ${JSON.stringify(source.slice(start, start + 12))}`,
      )
    through = end
    if (TRIVIA.has(kind)) continue
    // A file's first line may be a shebang, which the scanner knows as no token.
    if (start === 0 && kind === SyntaxKind.Unknown && source.startsWith("#!")) continue
    const unterminated = scanner.isUnterminated()
    if (unterminated)
      faults.push(`line ${lineOf(start)}: an unterminated ${UNTERMINATED.get(kind) ?? "token"}`)
    if (kind === SyntaxKind.Unknown)
      faults.push(`line ${lineOf(start)}: \`${source.slice(start, end)}\`, which is no token`)
    if (kind === SyntaxKind.SingleLineCommentTrivia || kind === SyntaxKind.MultiLineCommentTrivia) {
      blank(text, start, end)
      blank(code, start, end)
      continue
    }
    if (kind === SyntaxKind.OpenBraceToken) open.push({ kind: "{", at: start })
    else if (kind === SyntaxKind.TemplateHead || kind === SyntaxKind.TemplateMiddle) {
      open.push({ kind: "template", at: start })
      blank(code, start + 1, end - 2)
    } else if (QUOTED.has(kind)) blank(code, start + 1, unterminated ? end : end - 1)
    else if (kind === SyntaxKind.RegularExpressionLiteral)
      blank(code, start + 1, unterminated ? end : start + source.slice(start, end).lastIndexOf("/"))
    last = kind
  }
  for (const { kind, at } of open)
    faults.push(`line ${lineOf(at)}: a ${kind === "{" ? "{" : "template's ${"} never closed`)
  return { text: text.join(""), code: code.join(""), faults }
}

/** `source`, from `file` if one, as `Code`, read by TypeScript's scanner (`read`). */
export function codeOf(source: string, file?: string): Code {
  const { text, code } = read(source, file)
  return { text, code }
}

/**
 * What in `source` the scanner can't read as the parser would, each with
 * its line: a token it doesn't know, a string, template, regular
 * expression or comment left unterminated, a `}` that closes nothing, and
 * a `{` or a template's `${` never closed. With one, its `Code` may take
 * code for a comment or a string, so a gate that reads it fails.
 */
export const faultsOf = (source: string, file?: string): ReadonlyArray<string> =>
  read(source, file).faults

/** Where a piece of a source is: from `start` to `end`. */
export interface Span {
  readonly start: number
  readonly end: number
}

export const spanOf = (code: Code, span: Span | undefined): Code =>
  span === undefined
    ? { text: "", code: "" }
    : { text: code.text.slice(span.start, span.end), code: code.code.slice(span.start, span.end) }

/**
 * Where the test case `name` is in `code`: from its call, after its
 * first letter, to the parenthesis that closes the call (`closing`), so
 * neither a describe nor a helper after it is in it. Its title is looked
 * for outside a comment, and its call must be code, not text in a string
 * or a template. The title may start on the line after the call's `(`, as
 * oxfmt prints a call that passes details (`{ tag: "@packaged" }`)
 * between the title and the test.
 */
export function caseIn(code: Code, name: string): Span | undefined {
  const title = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  for (const callee of ["it", "test"])
    for (const { index } of code.text.matchAll(
      new RegExp(`(?<![\\w$])${callee}\\(\\s*"${title}"`, "gu"),
    ))
      if (code.code.startsWith(`${callee}(`, index))
        return { start: index + 1, end: closing(code.code, index + callee.length) }
  return undefined
}

/** The text of the test case `name` in `source` (`caseIn`), or undefined with no such case. */
export function testCaseIn(source: string, name: string): string | undefined {
  const span = caseIn(codeOf(source), name)
  return span === undefined ? undefined : source.slice(span.start, span.end)
}

/**
 * Each line of `code` at which `pin` starts: there, and on the lines after
 * it, each of the pin's lines is a line's text, comments blanked and
 * trimmed, and its code is that line's code (`codeOf`), so the pin is code
 * there, not inside a comment, a string or a template. A longer line
 * isn't: not with code before or after the pin (`packaged: app.isPackaged,
 * packaged: false,`).
 */
export function linesAt(code: Code, pin: string): ReadonlyArray<number> {
  const pins = pin.split("\n")
  const pinCodes = codeOf(pin)
    .code.split("\n")
    .map((line) => line.trim())
  const texts = code.text.split("\n")
  const codes = code.code.split("\n")
  const starts: Array<number> = []
  for (let first = 0; first + pins.length <= texts.length; first++)
    if (
      pins.every(
        (line, n) => texts[first + n]?.trim() === line && codes[first + n]?.trim() === pinCodes[n],
      )
    )
      starts.push(first)
  return starts
}

/** Whether `pin` is lines of `code`, as code (`linesAt`). */
export const hasLine = (code: Code, pin: string): boolean => linesAt(code, pin).length > 0

/**
 * How many times the proof's test case makes the assertion it names, as
 * whole lines of code (`linesAt`), or undefined when its file has no such
 * case.
 */
export function timesAsserted(proof: Proof, textOf: (file: string) => string): number | undefined {
  const code = codeOf(textOf(proof.file), proof.file)
  const span = caseIn(code, proof.test)
  return span === undefined ? undefined : linesAt(spanOf(code, span), proof.asserts).length
}

/** Whether the proof's test case is in its file and asserts what it says (`timesAsserted`). */
export const proofHolds = (proof: Proof, textOf: (file: string) => string): boolean =>
  (timesAsserted(proof, textOf) ?? 0) > 0

/**
 * A call that skips the tests it reaches or marks them to fail:
 * Playwright's `test.skip(`, `test.fixme(` and `test.fail(`, its
 * `testInfo`'s, bun's `it.skip(`, and the same on a describe. The
 * receiver is one of those: `Effect.fail(` is not a skip.
 */
const SKIPS =
  /(?<![\w$.])(?:test|it|describe|testInfo)(?:\s*\.\s*(?:describe|serial|parallel))*\s*\.\s*(?:skip|fixme|fail)\s*\(/gu

/**
 * A call that focuses a test: `test.only(`, `it.only(`, `describe.only(`,
 * `test.describe.serial.only(`. It runs alone, and every other test in the
 * run is left unrun, so it counts against each case in the file, not only
 * the one it is on.
 */
const FOCUSES =
  /(?<![\w$.])(?:test|it|describe)(?:\s*\.\s*(?:describe|serial|parallel))*\s*\.\s*only\s*\(/gu

/** A test or describe declared with its title: `test("…"`, `it.skip("…"`, `test.describe.serial("…"`. */
const DECLARED = /(?<![\w$.])(?:test|it|describe)(?:\s*\.\s*\w+)*\s*\(\s*["'`]/gu

/** Where the call whose `(` is at `open` ends, after its `)`, in `codeOf`'s code: every parenthesis there is code. */
function closing(code: string, open: number): number {
  let depth = 0
  for (let at = open; at < code.length; at++) {
    if (code[at] === "(") depth++
    else if (code[at] === ")" && --depth === 0) return at + 1
  }
  return code.length
}

/** Each test, it or describe declared with a title in `code`, from its callee to its closing parenthesis. */
const declaredIn = (code: Code): ReadonlyArray<Span> =>
  [...code.code.matchAll(DECLARED)].map(({ index }) => ({
    start: index,
    end: closing(code.code, code.code.indexOf("(", index)),
  }))

/**
 * The titles of the describes around the test case at `span` (`caseIn`),
 * outermost first, as written: `test.describe("Finish", …` is "Finish".
 */
export function describesAround(code: Code, span: Span): ReadonlyArray<string> {
  return [...code.code.matchAll(DECLARED)].flatMap(({ 0: head, index }) => {
    const around =
      index < span.start - 1 && closing(code.code, code.code.indexOf("(", index)) >= span.end
    if (!around || !/\bdescribe\b/u.test(head)) return []
    const from = index + head.length
    return [code.text.slice(from, code.text.indexOf(head.slice(-1), from))]
  })
}

/** A top-level declaration of a file that starts a line: `const NAME`, `async function NAME`. */
const DECLARATION = /^(?:export\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+([\w$]+)/u

/**
 * The text of each top-level declaration in `code`, by its name: from the
 * line it starts on, in column 0, to the next line that starts a statement
 * there (not a closing bracket, nor inside a template, whose text is blank
 * in `code`). Its text is as written, comments blanked.
 */
function declarationsIn(code: Code): ReadonlyMap<string, string> {
  const codes = code.code.split("\n")
  const texts = code.text.split("\n")
  const starts = codes.flatMap((line, at) => (/^[^\s})\]`]/u.test(line) ? [at] : []))
  const declared = new Map<string, string>()
  for (const [n, at] of starts.entries()) {
    const name = DECLARATION.exec(codes[at] ?? "")?.[1]
    if (name !== undefined)
      declared.set(name, texts.slice(at, starts[n + 1] ?? texts.length).join("\n"))
  }
  return declared
}

/**
 * What the test case at `span` (`caseIn`) reaches in its file, as text:
 * its own, the titles of the describes around it (`describesAround`), and
 * each top-level declaration of the file whose name the text so far uses,
 * and those that one uses in turn. A test that opens a runbook held in a
 * constant, or built by a helper, reaches the runbook's text.
 */
export function reachedBy(code: Code, span: Span): string {
  const reached = [spanOf(code, span).text, ...describesAround(code, span)]
  const declared = declarationsIn(code)
  const taken = new Set<string>()
  for (let grew = true; grew;) {
    grew = false
    const text = reached.join("\n")
    for (const [name, body] of declared)
      if (
        !taken.has(name) &&
        new RegExp(`(?<![\\w$.])${name.replace(/\$/gu, "\\$")}(?![\\w$])`, "u").test(text)
      ) {
        taken.add(name)
        reached.push(body)
        grew = true
      }
  }
  return reached.join("\n")
}

/**
 * What skips the test case at `span` (`caseIn`) or marks it to fail, each
 * as its line, comments blanked: a call in the case; a call in a describe
 * around it or at its file's top level, outside each test and describe
 * declared there; and a describe around it declared so
 * (`test.describe.skip("…"`).
 */
export function skipsOf(code: Code, span: Span): ReadonlyArray<string> {
  const declared = declaredIn(code)
  const own = declared.find(({ start }) => start === span.start - 1) ?? span
  const scopes = [
    { start: 0, end: code.code.length },
    ...declared.filter(({ start, end }) => start < own.start && end >= own.end),
  ]
  const found = new Set<number>()
  for (const { index } of code.code.slice(own.start, own.end).matchAll(SKIPS))
    found.add(own.start + index)
  for (const scope of scopes) {
    const chars = code.code.slice(scope.start, scope.end).split("")
    for (const inner of declared)
      if (inner !== scope && inner.start >= scope.start && inner.end <= scope.end)
        for (let at = inner.start; at < inner.end; at++)
          if (chars[at - scope.start] !== "\n") chars[at - scope.start] = " "
    for (const { index } of chars.join("").matchAll(SKIPS)) found.add(scope.start + index)
  }
  return linesAtIndexes(code, found)
}

/** Each focused test or describe in the file, comments blanked, as its line (`FOCUSES`): it leaves every other test in the file unrun. */
const focusesOf = (code: Code): ReadonlyArray<string> =>
  linesAtIndexes(
    code,
    Array.from(code.code.matchAll(FOCUSES), ({ index }) => index),
  )

/**
 * Why the test case at `span` is left unrun, or undefined while nothing
 * leaves it: it is skipped or marked to fail (`skipsOf`), or a test in the
 * file is focused (`focusesOf`), each said as what it is.
 */
export function unrunOf(code: Code, span: Span): string | undefined {
  const skips = skipsOf(code, span)
  const focused = focusesOf(code)
  const reasons = [
    ...(skips.length > 0 ? [`is skipped, or marked to fail: ${skips.join("; ")}`] : []),
    ...(focused.length > 0
      ? [`is left unrun by a test focused with only: ${focused.join("; ")}`]
      : []),
  ]
  return reasons.length > 0 ? reasons.join(", and ") : undefined
}

/** Each of `indexes`, places in `code`'s code, as its line, in order: `line 3: test.fixme()`. */
function linesAtIndexes(code: Code, indexes: Iterable<number>): ReadonlyArray<string> {
  const lines = code.text.split("\n")
  return [...indexes]
    .sort((a, b) => a - b)
    .map((at) => {
      const line = code.code.slice(0, at).split("\n").length
      return `line ${line}: ${lines[line - 1]?.trim() ?? ""}`
    })
}

/**
 * The helpers of e2e/fixtures.ts's a test may call in place of `expect(`:
 * each asserts, and clean-checks.spec.ts tests that it fails on each thing
 * it checks. A helper a spec defines for itself is no assertion.
 */
export const ASSERTION_HELPERS = ["expectCleanRunbook"] as const

/** One literal, as a call's whole argument: `true`, `null`, `1`, `"a"`. */
const LITERAL = "(?:true|false|null|undefined|NaN|[+-]?\\d[\\w.]*|\"[^\"]*\"|'[^']*'|`[^`]*`)"

/**
 * A call that asserts, as every gate that reads a test asks it:
 * `expect(`, `expect.poll(` or a call of ASSERTION_HELPERS, unless its
 * argument is one literal, as in `expect(true).toBe(true)`, which checks
 * nothing the code under test does. It captures the call's name.
 */
const ASSERTING_CALL = `(expect\\.poll|expect|${ASSERTION_HELPERS.join("|")})\\(\\s*(?!${LITERAL}\\s*[,)])`

/** Whether a test's body, as `codeOf`'s code, calls an assertion. */
const ASSERTS = new RegExp(`(?<![\\w$.])${ASSERTING_CALL}`, "u")

/** An assertion that starts a statement, awaited or not. */
const ASSERTION = new RegExp(`^(?:await )?${ASSERTING_CALL}`, "u")

/**
 * The call a statement of a test is an assertion by: `expect`,
 * `expect.poll` or a helper of ASSERTION_HELPERS, or undefined where it is
 * not one (`ASSERTING_CALL`).
 */
export const assertionCallOf = (statement: string): string | undefined =>
  ASSERTION.exec(statement)?.[1]

/**
 * Why the test case at `span` of `code` can't be counted on to run and
 * assert, or undefined while it can: it is skipped, marked to fail or left
 * unrun by a focused test (`unrunOf`), or its body calls no assertion
 * outside a comment or string.
 */
function spanFaultOf(code: Code, span: Span): string | undefined {
  const unrun = unrunOf(code, span)
  if (unrun !== undefined) return unrun
  if (!ASSERTS.test(spanOf(code, span).code))
    return "asserts nothing: it calls no expect( outside a comment or a string"
  return undefined
}

/**
 * Why the test case `name` in `source` can't be counted on to run and
 * assert, or undefined while it can: the source can't be read as code
 * (`faultsOf`); no `it(` or `test(` call in code has the title (`caseIn`),
 * so a describe, a skipped, todo or focused test, and a title in a comment,
 * a string or a template are none; the case is skipped, marked to fail or
 * left unrun by a focused test (`unrunOf`); or its body calls no assertion
 * outside a comment or string.
 */
export function caseFaultOf(source: string, name: string, file?: string): string | undefined {
  const faults = faultsOf(source, file)
  if (faults.length > 0) return `can't be read as code: ${faults.join("; ")}`
  const code = codeOf(source, file)
  const span = caseIn(code, name)
  if (span === undefined)
    return "is no it(...) or test(...) call in code, as a describe, a skipped, todo or focused test, or a title in a comment or a string is not one"
  return spanFaultOf(code, span)
}

/** A test case's call: its callee, the quote that opens its title, and the title. */
const CASE_CALL = /(?<![\w$])(it|test)\(\s*(["'`])((?:\\.|(?!\2)[^\\])*)\2/gu

/** Each `it(` or `test(` call in code that has a title, with the span `caseIn` gives and its title. */
function casesIn(code: Code): ReadonlyArray<{ readonly title: string; readonly span: Span }> {
  return [...code.text.matchAll(CASE_CALL)].flatMap((found) => {
    const callee = found[1] ?? ""
    return code.code.startsWith(`${callee}(`, found.index)
      ? [
          {
            title: found[3] ?? "",
            span: { start: found.index + 1, end: closing(code.code, found.index + callee.length) },
          },
        ]
      : []
  })
}

/** Whether `value` is a string in double quotes in `code`, and not in a comment, nor inside another string. */
function namesString(code: Code, value: string): boolean {
  const quoted = JSON.stringify(value)
  const blanked = `"${" ".repeat(quoted.length - 2)}"`
  for (let at = code.text.indexOf(quoted); at >= 0; at = code.text.indexOf(quoted, at + 1))
    if (code.code.slice(at, at + quoted.length) === blanked) return true
  return false
}

/** What starts a file's top-level `const` at the left margin, as oxfmt prints it. */
const TOP_LEVEL_CONST = /^(?:export\s+)?const\s+([\w$]+)/u

/**
 * The names of `code`'s top-level `const`s whose declaration holds `value`
 * as a string, as `const FIXTURE = path.join(root, "preview")` does: a
 * declaration runs from its `const` at the left margin to the next line
 * that starts a statement there, as oxfmt prints one.
 */
function constsNaming(code: Code, value: string): ReadonlyArray<string> {
  const texts = code.text.split("\n")
  const codes = code.code.split("\n")
  const names: Array<string> = []
  let open: { readonly name: string; readonly first: number } | undefined
  const close = (end: number) => {
    if (
      open !== undefined &&
      namesString(
        {
          text: texts.slice(open.first, end).join("\n"),
          code: codes.slice(open.first, end).join("\n"),
        },
        value,
      )
    )
      names.push(open.name)
    open = undefined
  }
  for (const [at, line] of codes.entries()) {
    if (!/^[A-Za-z_$@]/u.test(line)) continue
    close(at)
    const name = TOP_LEVEL_CONST.exec(line)?.[1]
    if (name !== undefined) open = { name, first: at }
  }
  close(codes.length)
  return names
}

/**
 * Why no test case in `source` that runs and asserts names `value` as a
 * string (`testdata("value")`), or undefined while one does: the source
 * can't be read as code (`faultsOf`); no `it(` or `test(` call in code holds
 * the string, or uses a top-level `const` that does (`constsNaming`), so a
 * comment, a string inside a string, and other code outside a test are
 * none; or each test that does is skipped, marked to fail or left unrun by a
 * focused test, or asserts nothing (`caseFaultOf`'s rules, by case).
 */
export function caseNamingFaultOf(
  source: string,
  value: string,
  file?: string,
): string | undefined {
  const faults = faultsOf(source, file)
  if (faults.length > 0) return `can't be read as code: ${faults.join("; ")}`
  const code = codeOf(source, file)
  const aliases = constsNaming(code, value).map(
    (name) => new RegExp(`(?<![\\w$.])${name.replace(/\$/gu, "\\$")}(?![\\w$])`, "u"),
  )
  const naming = casesIn(code).filter(({ span }) => {
    const body = spanOf(code, span)
    return namesString(body, value) || aliases.some((alias) => alias.test(body.code))
  })
  if (naming.length === 0)
    return `no it(...) or test(...) call in code holds ${JSON.stringify(value)} as a string, or uses a top-level const that does: a comment, a string inside a string, and other code outside a test are none`
  const faulty = naming.map(({ title, span }) => ({ title, fault: spanFaultOf(code, span) }))
  if (faulty.some(({ fault }) => fault === undefined)) return undefined
  return faulty.map(({ title, fault }) => `its test "${title}" ${fault}`).join("; ")
}

/** Where `code`'s first call to `callee` is, from `callee(` to the parenthesis that closes it. */
function callSpanIn(code: string, callee: string): Span | undefined {
  const start = code.search(new RegExp(`(?<![\\w.$])${callee}\\(`, "u"))
  if (start < 0) return undefined
  let depth = 0
  for (let at = code.indexOf("(", start); at < code.length; at++) {
    if (code[at] === "(") depth++
    else if (code[at] === ")" && --depth === 0) return { start, end: at + 1 }
  }
  return undefined
}

/**
 * The text of `code`'s first call to `callee`, from `callee(` to the
 * parenthesis that closes it, or undefined with no such call. It counts
 * every parenthesis: given `codeOf`'s code, none in a string or comment.
 */
export function callIn(code: string, callee: string): string | undefined {
  const span = callSpanIn(code, callee)
  return span === undefined ? undefined : code.slice(span.start, span.end)
}

/** What `entry` lacks of what it says it passes: the pins missing from its file, or its call. */
function missingFrom(entry: EntryPasses, textOf: (file: string) => string): ReadonlyArray<string> {
  const code = codeOf(textOf(entry.file), entry.file)
  const scope = entry.call === undefined ? code : spanOf(code, callSpanIn(code.code, entry.call))
  return entry.passes.filter((pin) => !hasLine(scope, pin))
}

/** Why a GUARDED file's guard no longer stands, or undefined while it does. */
export function staleness(
  guard: Guard,
  loaded: boolean,
  textOf: (file: string) => string,
  ran: (proof: Proof) => boolean,
): string | undefined {
  if (!loaded) return "no entry loads a fake through it"
  for (const file of new Set([...guard.entry.map((entry) => entry.file), guard.proof.file])) {
    const faults = faultsOf(textOf(file), file)
    if (faults.length > 0) return `${file} can't be read as code: ${faults.join("; ")}`
  }
  for (const entry of guard.entry) {
    const missing = missingFrom(entry, textOf)
    if (missing.length > 0)
      return `${entry.file}${entry.call === undefined ? "" : `'s ${entry.call}(…)`} no longer passes ${missing.map((text) => `\`${text}\``).join(", ")}`
  }
  const { file, test, asserts } = guard.proof
  const shown = `\`${asserts.split("\n").join(" ")}\``
  const times = timesAsserted(guard.proof, textOf) ?? 0
  if (times === 0) return `${file}'s "${test}" no longer asserts ${shown}`
  if (times > 1)
    return `${file}'s "${test}" asserts ${shown} ${times} times, so the proof doesn't say which`
  if (!ran(guard.proof)) return `${file}'s "${test}" doesn't run as one test that passes`
  return undefined
}

/**
 * Whether the proof's test case runs as exactly one test, which passes:
 * `bun test <file> -t <its name>`, from the package the file is in, with
 * no failure and no error between tests.
 */
export function proofRuns(root: string, proof: Proof): boolean {
  const file = path.join(root, proof.file)
  let cwd = path.dirname(file)
  while (cwd.startsWith(root) && cwd !== root && !existsSync(path.join(cwd, "package.json")))
    cwd = path.dirname(cwd)
  const name = `${proof.test.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`
  const run = spawnSync(process.execPath, ["test", file, "-t", name], { cwd, encoding: "utf8" })
  const out = `${run.stdout}${run.stderr}`
  return (
    run.status === 0 &&
    /^\s*1 pass$/mu.test(out) &&
    /^\s*0 fail$/mu.test(out) &&
    !/^\s*\d+ errors?$/mu.test(out) &&
    /\bRan 1 test\b/u.test(out)
  )
}

/** What the gate finds, over every entry. */
export interface Verdict {
  readonly unguarded: ReadonlyArray<Importer>
  /** GUARDED files whose guard no longer stands, and why (`staleness`). */
  readonly staleGuards: ReadonlyArray<{ readonly file: string; readonly why: string }>
  /** SWITCHES files whose guard no longer stands, and why (`staleness`). */
  readonly staleSwitches: ReadonlyArray<{ readonly file: string; readonly why: string }>
  /** Entries that pick no real provider. */
  readonly noReal: ReadonlyArray<string>
  /** Computed `import()`s COMPUTED does not name, as "file: argument". */
  readonly computed: ReadonlyArray<string>
  /** COMPUTED files no entry loads with a computed `import()`. */
  readonly staleComputed: ReadonlyArray<string>
}

export function verdictOf(
  found: {
    readonly importers: ReadonlyArray<Importer>
    readonly real: Readonly<Record<string, ReadonlyArray<string>>>
    readonly computed: Readonly<Record<string, ReadonlyArray<string>>>
  },
  allowed: {
    readonly guarded: Readonly<Record<string, Guard>>
    readonly switches: Readonly<Record<string, Guard>>
    readonly computed: Readonly<Record<string, string>>
  },
  textOf: (file: string) => string,
  ran: (proof: Proof) => boolean,
): Verdict {
  return {
    unguarded: found.importers.filter(({ importer }) => !Object.hasOwn(allowed.guarded, importer)),
    staleGuards: Object.entries(allowed.guarded).flatMap(([file, guard]) => {
      const loaded = found.importers.some(({ importer }) => importer === file)
      const why = staleness(guard, loaded, textOf, ran)
      return why === undefined ? [] : [{ file, why }]
    }),
    // main passes each switch its guard's decision, so no import graph says whether it is loaded.
    staleSwitches: Object.entries(allowed.switches).flatMap(([file, guard]) => {
      const why = staleness(guard, true, textOf, ran)
      return why === undefined ? [] : [{ file, why }]
    }),
    noReal: Object.entries(found.real)
      .filter(([, pickers]) => pickers.length === 0)
      .map(([entry]) => entry),
    computed: Object.entries(found.computed)
      .filter(([file]) => !Object.hasOwn(allowed.computed, file))
      .flatMap(([file, argument]) => argument.map((one) => `${file}: import(${one})`)),
    staleComputed: Object.keys(allowed.computed).filter(
      (file) => !Object.hasOwn(found.computed, file),
    ),
  }
}

/** How many failures the verdict holds: each item of each of its lists. */
const failuresOf = (verdict: Verdict): number =>
  verdict.unguarded.length +
  verdict.staleGuards.length +
  verdict.staleSwitches.length +
  verdict.noReal.length +
  verdict.computed.length +
  verdict.staleComputed.length

/** The gate's exit code: 1 with any failure in the verdict, of any of its kinds, and 0 with none. */
export const exitCodeOf = (verdict: Verdict): 0 | 1 => (failuresOf(verdict) === 0 ? 0 : 1)

/** The lines the gate prints for each GUARDED, SWITCHES and COMPUTED file that no longer stands. */
export const staleLinesOf = (verdict: Verdict): ReadonlyArray<string> => [
  ...verdict.staleGuards.map(({ file, why }) => `STALE GUARD ${file}: ${why}`),
  ...verdict.staleSwitches.map(({ file, why }) => `STALE SWITCH ${file}: ${why}`),
  ...verdict.staleComputed.map(
    (file) => `STALE COMPUTED ${file}: no entry loads it with a computed import()`,
  ),
]

const chainOf = ({ via, importer }: Importer) => [...via, importer].join(" > ")
const passesOf = (guard: Guard) =>
  guard.entry
    .map(
      (entry) =>
        `${entry.file}${entry.call === undefined ? "" : `'s ${entry.call}(…)`} passes ${entry.passes.map((text) => `\`${text}\``).join(", ")}`,
    )
    .join("; ")
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function main(): number {
  const fakes = fakesIn(ROOT)
  const textOf = (file: string) => readFileSync(path.join(ROOT, file), "utf8")
  const found = {
    importers: ENTRIES.flatMap((entry) => importersOf(ROOT, entry, fakes)),
    real: Object.fromEntries(ENTRIES.map((entry) => [entry, realPickersOf(ROOT, entry, fakes)])),
    computed: Object.assign({}, ...ENTRIES.map((entry) => computedIn(ROOT, entry))),
  }
  const verdict = verdictOf(
    found,
    { guarded: GUARDED, switches: SWITCHES, computed: COMPUTED },
    textOf,
    (proof) => proofRuns(ROOT, proof),
  )
  for (const importer of found.importers) {
    const guard = GUARDED[importer.importer]
    console.log(
      guard === undefined
        ? `UNGUARDED ${importer.entry} loads ${importer.fakes.join(", ")} through ${chainOf(importer)}`
        : `GUARDED ${importer.entry} loads ${importer.fakes.join(", ")} through ${chainOf(importer)}, behind ${guard.guard}: ${guard.why} (${passesOf(guard)}; ${guard.proof.file}: "${guard.proof.test}")`,
    )
  }
  for (const [entry, pickers] of Object.entries(found.real))
    console.log(
      pickers.length === 0
        ? `NO REAL PROVIDERS ${entry}: no file it loads, but the fakes, picks ${REAL.name} (${REAL.module})`
        : `REAL ${entry} picks ${REAL.name} in ${pickers.join(", ")}`,
    )
  for (const [file, guard] of Object.entries(SWITCHES))
    console.log(
      `SWITCH ${file}'s ${guard.guard}: ${guard.why}; off in a packaged app (${passesOf(guard)}; ${guard.proof.file}: "${guard.proof.test}")`,
    )
  for (const line of verdict.computed)
    console.log(`COMPUTED IMPORT ${line}: the import graph can't follow it`)
  for (const line of staleLinesOf(verdict)) console.log(line)
  const failures = failuresOf(verdict)
  console.log(
    `${ENTRIES.length} entries that run blocks: ${count(new Set(verdict.unguarded.map(({ entry }) => entry)).size, "loads", "load")} a fake past no guard, ${count(verdict.noReal.length, "picks", "pick")} no real provider; ${count(Object.keys(SWITCHES).length, "test-only switch", "test-only switches")}, ${verdict.staleSwitches.length} stale; ${failures} failures in all.`,
  )
  return exitCodeOf(verdict)
}

if (import.meta.main) process.exitCode = main()
