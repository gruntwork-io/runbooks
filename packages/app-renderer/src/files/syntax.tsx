/**
 * A Files card's text, coloured by its language as today's cards colour it
 * (CodeFileCollection.tsx, RepositoryFileBrowser.tsx), with the language
 * from the file's name, as today's reads it (src/domain/workspace/file.ts).
 * A file in a language not bundled (syntaxTokens.ts) shows plain.
 *
 * The card shows its text plain at once, and asks the colourer
 * (colourer.ts) for its tokens, which a worker thread finds; once they
 * come, it draws each token as a span with Prism's classes, which
 * syntax.css colours, light and dark. No inline style, and no element
 * inside another.
 */
import { createContext, useContext, useEffect, useEffectEvent, useState } from "react"
import { type Colourer, makeColourer } from "./colourer.ts"
import type { Language, Token } from "./syntaxTokens.ts"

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
 * What a card colours, and what bounds the time it takes. Prism reads all
 * of a text before it gives its tokens, and on some texts its time grows
 * with about the cube of their length. Within these limits, in the built
 * window, the time to open a card that coloured on the window's thread
 * (fold, then click; to the click's commit and its layout), at 8,192
 * characters:
 *
 *   Markdown, lines of `~*~`                       8,427 ms
 *   shell, lines of `'` and a backtick             5,547 ms
 *   shell, lines of 40 `"` and 40 backticks,
 *   in turn                                        5,089 ms
 *   TypeScript, lines of 3 backticks and 2 `'`,
 *   in turn                                        2,027 ms
 *
 * So these limits don't bound Prism's time: the colourer's worker does
 * (colourer.ts), off the window's thread, a second at most a card and
 * three in all a page. The limits are cheap checks before it.
 * A card colours at most 8,192 characters, as String.length counts them,
 * and no line longer than 1,000, so its tokens, which the window's thread
 * draws, are at most 8,192: 80 ms to draw, for lines of `[` in JSON, a
 * token each. The engine gives a text of up to 512 KB.
 */
const MAX_COLOURED_CHARS = 8_192
const MAX_COLOURED_LINE = 1_000

/**
 * The characters the generated files' open cards colour in all, in the
 * panel's order: four cards at the limit. A card that would pass it shows
 * plain, and a smaller one after it may still fit. A folded card counts
 * for nothing: it draws no text. So opening a card can leave one after it
 * plain, past the total. It bounds what the coloured cards cost the
 * window: an element a token. 25 cards of 8,192
 * characters, drawn at once in the built window, the renderer's working
 * set added (median of 3 sessions):
 *
 *   25 cards of                every one coloured       within this total
 *   JSON, lines of `[`         201,650 el, +663 MB      32,264 el, +159 MB
 *   minified JSON              121,975 el                19,516 el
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
 * The paths of `files`, the open cards in the panel's order, whose cards
 * colour their text: each that fits within MAX_COLOURED_IN_ALL with those
 * coloured before it. A file shown plain counts for nothing.
 */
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

/**
 * Whether a card may colour its text, and for which page: an object that
 * stands for what its panel shows, which the time spent on its cards
 * counts against (`PAGE_TIME_MS`), such as the generated files as the
 * engine last read them. "plain": the card shows its text plain.
 */
export type Colour = { readonly page: object } | "plain"

/**
 * The colourer the window's cards ask for their tokens. The window gives
 * one (`makeWindowColourer`, which main.tsx makes); without one, as in a
 * test that doesn't colour, every card shows its text plain.
 */
export const ColourerContext = createContext<Colourer | undefined>(undefined)

/** A colourer over the syntax worker, which starts when a card first asks. */
export const makeWindowColourer = (): Colourer =>
  makeColourer(() => new Worker(new URL("./syntaxWorker.ts", import.meta.url), { type: "module" }))

/**
 * `text`, the text of the file at `path`, in its card: plain, then
 * coloured once the colourer finds its tokens, if the card colours its
 * language and `colour` allows it. `data-colour` says how it stands:
 * "colouring" until the tokens come, "coloured" once they did, and
 * "plain" if they never will; a text the card doesn't colour has none.
 */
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
  // The page when the card asks: the panel's next read of its files is
  // another, but the card asks again only for another text.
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
      {shown?.tokens === undefined ? text : shown.tokens.map(drawn)}
    </span>
  )
}

/**
 * A token as a span with its classes; the text outside every token, no
 * element at all. Giving that text a span too, as react-syntax-highlighter's
 * own renderer does, takes 2.22 times the elements of the HCL files under
 * testdata/ that fit a card (64 at this commit), and 2.04 times those of
 * its YAML files (88): the `<span`s react-syntax-highlighter 16.1.2's
 * PrismLight renders for each file, with no line numbers, over the spans
 * drawn here, in all. Minified JSON takes the same, where nearly every
 * character is a token: package.json, minified, 643 spans each.
 */
const drawn = ([classes, run]: Token, key: number) =>
  classes === "" ? (
    run
  ) : (
    <span key={key} className={classes}>
      {run}
    </span>
  )
