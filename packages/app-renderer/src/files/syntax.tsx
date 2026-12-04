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

/** The extensions today's names one of those languages for, as it reads them: lower case. */
const EXTENSIONS: ReadonlyMap<string, Language> = new Map([
  [".tf", "hcl"],
  [".tofu", "hcl"],
  [".tfvars", "hcl"],
  [".hcl", "hcl"],
  [".json", "json"],
  [".tfstate", "json"],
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

/**
 * The characters of text a card colours: a longer text shows plain. Prism
 * reads all of it before the card draws, and each token is an element, so
 * the cost follows the tokens. At this limit a card of minified JSON, the
 * densest, draws in about 90 ms with 20,000 elements; the engine gives a
 * text of up to 16 times as much (512 KB).
 */
const MAX_COLOURED_CHARS = 32_768

/** `text`, the text of the file at `path`, coloured if the card colours its language. */
export function SyntaxText({ text, path }: { readonly text: string; readonly path: string }) {
  const language = EXTENSIONS.get(extensionOf(path))
  if (language === undefined || text.length > MAX_COLOURED_CHARS) return text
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
 * outside every token no element at all, which halves the elements of a
 * card's text.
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
