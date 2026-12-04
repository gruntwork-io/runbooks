/**
 * A Files card's text, coloured by its language as today's cards colour it
 * (CodeFileCollection.tsx, RepositoryFileBrowser.tsx): Prism, through
 * react-syntax-highlighter, with the language from the file's name, as
 * today's reads it (src/domain/workspace/file.ts). Only the languages
 * runbooks generate are bundled; a file in any other shows plain.
 *
 * No inline style: a renderer of its own draws each token as a span with
 * Prism's classes, which syntax.css colours, light and dark, and the
 * highlighter's own `<pre>` and `<code>`, and their styles, are left out
 * for the card's (fileCard.tsx). The highlighter's `useInlineStyles` is
 * read only by those two and its own renderer, so it is not set.
 */
import { Fragment, type ReactNode } from "react"
import type { SyntaxHighlighterProps } from "react-syntax-highlighter"
import bash from "react-syntax-highlighter/dist/esm/languages/prism/bash"
import go from "react-syntax-highlighter/dist/esm/languages/prism/go"
import hcl from "react-syntax-highlighter/dist/esm/languages/prism/hcl"
import json from "react-syntax-highlighter/dist/esm/languages/prism/json"
import markdown from "react-syntax-highlighter/dist/esm/languages/prism/markdown"
import python from "react-syntax-highlighter/dist/esm/languages/prism/python"
import typescript from "react-syntax-highlighter/dist/esm/languages/prism/typescript"
import yaml from "react-syntax-highlighter/dist/esm/languages/prism/yaml"
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-light"

/** Each language a card colours, by Prism's name for it, which picks its grammar. */
const GRAMMARS = { bash, go, hcl, json, markdown, python, typescript, yaml } as const
type Language = keyof typeof GRAMMARS
for (const [name, grammar] of Object.entries(GRAMMARS))
  SyntaxHighlighter.registerLanguage(name, grammar)

/**
 * The extensions today's names one of those languages for, as it reads them:
 * lower case. As there, `.env` and the JSON settings files' names name a
 * file with a stem (`prod.env`, `base.tsconfig`); a bare `.env` or
 * `.eslintrc` has no extension, and shows plain.
 */
const EXTENSIONS: ReadonlyMap<string, Language> = new Map([
  [".tf", "hcl"],
  [".tofu", "hcl"],
  [".tfvars", "hcl"],
  [".hcl", "hcl"],
  [".json", "json"],
  [".tfstate", "json"],
  [".eslintrc", "json"],
  [".prettierrc", "json"],
  [".babelrc", "json"],
  [".tsconfig", "json"],
  [".jsconfig", "json"],
  [".package", "json"],
  [".yaml", "yaml"],
  [".yml", "yaml"],
  [".sh", "bash"],
  [".bash", "bash"],
  [".zsh", "bash"],
  [".fish", "bash"],
  [".env", "bash"],
  [".md", "markdown"],
  [".ts", "typescript"],
  [".go", "go"],
  [".py", "python"],
])

/**
 * A path's extension, as Node's `path.extname` gives it: from the last dot
 * in its name, unless that dot starts the name, so `.env` has none.
 */
const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot).toLowerCase() : ""
}

/*
 * What a card colours. Prism reads all of a text before the card draws, on
 * the window's thread, and some of its grammars take time with the square
 * of a run's length: a run within a line (letters in TypeScript, dashes in
 * HCL or YAML) and, in Markdown, a run of short lines (`[` on each). The
 * time to open a card, in the built window (fold, then click; to the
 * click's commit and its layout), median of 5 runs (3 past a second):
 *
 *   text                                    8,192   16,384   32,768 chars
 *   Markdown, lines of 64 `[`              123 ms   444 ms  1,788 ms
 *   Markdown, lines of `a<b`                54 ms   188 ms    736 ms
 *   TypeScript, one line of `$`            337 ms
 *   TypeScript, lines of 4,096 `$`         174 ms   319 ms    638 ms
 *   TypeScript, lines of 1,024 `$`          46 ms    84 ms    165 ms
 *   TypeScript, lines of 1,000 `$`          42 ms
 *   YAML, lines of 4,096 `-`               108 ms   207 ms    395 ms
 *   shell, lines of `<<A`                   32 ms    88 ms    290 ms
 *   TypeScript, lines of a backtick         39 ms    76 ms    172 ms
 *   JSON, lines of 64 `[`, a token each     32 ms    59 ms    114 ms
 *
 * Of 26 shapes in 6 languages in the window, and in Node (the window's
 * V8) 61 units at 5 line widths and 300 random mixes of them in each of
 * the 8, the slowest at 8,192 characters with no line over 1,000 is
 * Markdown's `[`; every other takes under half of it (54 ms or less in
 * the window), and a string, comment, heredoc or template literal left
 * open across short lines in HCL, TypeScript or Markdown 39 ms or less.
 * At 16,384 Markdown's `[` takes 444 ms. So a card colours at
 * most 8,192 characters and no line longer than 1,000; the engine gives a
 * text of up to 512 KB.
 */
const MAX_COLOURED_CHARS = 8_192
const MAX_COLOURED_LINE = 1_000

/**
 * The characters the generated files' cards colour in all, in the panel's
 * order: four cards at the limit; the rest show plain. 25 cards of 8,192
 * characters, drawn at once in the built window (its longest task after
 * the run, the renderer's working set added; median of 3 sessions):
 *
 *   25 cards of                every one coloured       within this total
 *   Markdown, lines of `[`     2,667 ms                   487 ms
 *   JSON, lines of `[`           722 ms, 201,650 el,      148 ms, 32,264 el,
 *                                +663 MB                  +159 MB
 *   minified JSON                472 ms, 121,975 el        98 ms, 19,516 el
 */
const MAX_COLOURED_IN_ALL = 32_768

/** Whether no line of `text` is longer than `max` characters. */
function linesWithin(text: string, max: number): boolean {
  let start = 0
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    if (end - start > max) return false
    start = end + 1
  }
  return text.length - start <= max
}

/** The language a card colours `text`, the file at `path`, in, or none: plain. */
function languageOf(text: string, path: string): Language | undefined {
  const language = EXTENSIONS.get(extensionOf(path))
  return language === undefined ||
    text.length > MAX_COLOURED_CHARS ||
    !linesWithin(text, MAX_COLOURED_LINE)
    ? undefined
    : language
}

/**
 * The paths of `files`, in the panel's order, whose cards colour their text:
 * the first, while the characters coloured stay within MAX_COLOURED_IN_ALL.
 * A file shown plain counts for nothing.
 */
export function colouredFiles(
  files: Iterable<{ readonly path: string; readonly text: string }>,
): ReadonlySet<string> {
  const coloured = new Set<string>()
  let spent = 0
  for (const { path, text } of files) {
    if (languageOf(text, path) === undefined) continue
    spent += text.length
    if (spent > MAX_COLOURED_IN_ALL) break
    coloured.add(path)
  }
  return coloured
}

/**
 * `text`, the text of the file at `path`, coloured if the card colours its
 * language and `colour`, the page's total, allows it.
 */
export function SyntaxText({
  text,
  path,
  colour,
}: {
  readonly text: string
  readonly path: string
  readonly colour: boolean
}) {
  const language = colour ? languageOf(text, path) : undefined
  if (language === undefined) return text
  return (
    <SyntaxHighlighter
      language={language}
      wrapLines={false}
      PreTag={Bare}
      CodeTag={Bare}
      renderer={tokens}
    >
      {text}
    </SyntaxHighlighter>
  )
}

/** The highlighter's `<pre>` and `<code>`: their children alone. */
const Bare = ({ children }: { readonly children?: ReactNode }) => children

type Part = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0]["rows"][number]

/**
 * The highlighter's tokens: each a span with Prism's classes, and the text
 * outside every token no element at all. The highlighter's own renderer
 * gives that text a span too: 2.45 times the elements of an HCL file's
 * text, 2.13 times a YAML file's, and the same for minified JSON, where
 * nearly every character is a token.
 */
const tokens = ({ rows }: { readonly rows: ReadonlyArray<Part> }): ReactNode => rows.map(token)

function token(node: Part, key: number): ReactNode {
  if (node.type === "text") return String(node.value ?? "")
  const children = (node.children ?? []).map(token)
  const className = (node.properties?.className ?? []).join(" ")
  return className === "" ? (
    <Fragment key={key}>{children}</Fragment>
  ) : (
    <span key={key} className={className}>
      {children}
    </span>
  )
}
