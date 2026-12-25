import { createContext, useContext, useEffect, useEffectEvent, useState } from "react"
import { ScriptText } from "../scriptText.tsx"
import { type Colourer, makeColourer } from "./colourer.ts"
import type { Language, Token } from "./syntaxTokens.ts"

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

const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot).toLowerCase() : ""
}

/* Prism's time on some texts grows with about the cube of their length. */
const MAX_COLOURED_CHARS = 8_192
const MAX_COLOURED_LINE = 1_000

const MAX_COLOURED_IN_ALL = 4 * MAX_COLOURED_CHARS

function linesWithin(text: string, max: number): boolean {
  let start = 0
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    if (end - start > max) return false
    start = end + 1
  }
  return text.length - start <= max
}

function languageOf(text: string, path: string): Language | undefined {
  const language = EXTENSIONS.get(extensionOf(path))
  return language === undefined ||
    text.length > MAX_COLOURED_CHARS ||
    !linesWithin(text, MAX_COLOURED_LINE)
    ? undefined
    : language
}

export function colouredFiles(
  files: Iterable<{ readonly path: string; readonly text: string }>,
): ReadonlySet<string> {
  const coloured = new Set<string>()
  let spent = 0
  for (const { path, text } of files) {
    if (languageOf(text, path) === undefined || spent + text.length > MAX_COLOURED_IN_ALL) continue
    spent += text.length
    coloured.add(path)
  }
  return coloured
}

export type Colour = { readonly page: object } | "plain"

export const ColourerContext = createContext<Colourer | undefined>(undefined)

export const makeWindowColourer = (): Colourer =>
  makeColourer(() => new Worker(new URL("./syntaxWorker.ts", import.meta.url), { type: "module" }))

export function SyntaxText({
  text,
  path,
  colour,
}: {
  readonly text: string
  readonly path: string
  readonly colour: Colour
}) {
  const colourer = useContext(ColourerContext)
  const language = colour === "plain" || colourer === undefined ? undefined : languageOf(text, path)
  const [found, setFound] = useState<
    | {
        readonly text: string
        readonly language: Language
        readonly tokens: ReadonlyArray<Token> | undefined
      }
    | undefined
  >(undefined)
  const ask = useEffectEvent((asked: Language, answer: (tokens?: ReadonlyArray<Token>) => void) =>
    colour === "plain" ? undefined : colourer?.colour(colour.page, text, asked, answer),
  )
  useEffect(() => {
    if (language === undefined) return undefined
    return ask(language, (tokens) => setFound({ text, language, tokens }))
  }, [text, language, colourer])
  const shown = found?.text === text && found.language === language ? found : undefined
  return (
    <span
      className="files-text"
      data-testid="files-text"
      data-colour={
        language === undefined
          ? undefined
          : shown === undefined
            ? "colouring"
            : shown.tokens === undefined
              ? "plain"
              : "coloured"
      }
    >
      <ScriptText text={text} classed={shown?.tokens} />
    </span>
  )
}
