/**
 * A line of a run's output as a terminal shows it, as today's TerminalText
 * and LinkifiedText draw it (web/src/components/shared/TerminalText,
 * LinkifiedText): a line with colour through ansi-to-react, with its
 * classes (app.css colours them), its backspaces and carriage returns
 * applied; any other line as text without its escape sequences. URLs are
 * links either way, which main opens in the browser.
 *
 * `shownText` (`ansi.ts`) is the text this draws, which a log search
 * matches; change the two together.
 */
import ansiToReact from "ansi-to-react"
import type { ReactElement } from "react"
import { hasCsi, stripAnsi, stripNonColorAnsi } from "./ansi.ts"

// ansi-to-react is CommonJS that sets __esModule and exports.default. Vite
// gives an importer in a "type": "module" package Node's interop, so in the
// build the default import is module.exports; bun and tsc see the component.
const Ansi = (ansiToReact as unknown as { default?: typeof ansiToReact }).default ?? ansiToReact

/** A URL in a line without colour, as today's LinkifiedText finds one. */
const URL_TEXT = /(?:https?:\/\/|www\.)[^\s<>"'`]+/gi

/** A line without colour: its text, each URL a link. */
function Linked({ text }: { readonly text: string }) {
  const parts: (string | ReactElement)[] = []
  let done = 0
  for (const found of text.matchAll(URL_TEXT)) {
    if (found.index > done) parts.push(text.slice(done, found.index))
    const url = found[0]
    parts.push(
      <a
        key={found.index}
        href={url.startsWith("www.") ? `https://${url}` : url}
        target="_blank"
        rel="noopener noreferrer"
      >
        {url}
      </a>,
    )
    done = found.index + url.length
  }
  if (done < text.length) parts.push(text.slice(done))
  return parts
}

/** One line of output, drawn as today's log view draws it. */
export function TerminalText({ text }: { readonly text: string }) {
  const cleaned = stripNonColorAnsi(text)
  return (
    <span className="terminal-text">
      {hasCsi(cleaned) ? (
        // Classes, as today's, which app.css colours for the log's dark box.
        // linkify stays the classic URL regex: "fuzzy" mode would also link
        // bare names with a real TLD, such as main.tf in terraform output.
        <Ansi useClasses linkify>
          {cleaned}
        </Ansi>
      ) : (
        <Linked text={stripAnsi(cleaned)} />
      )}
    </span>
  )
}
