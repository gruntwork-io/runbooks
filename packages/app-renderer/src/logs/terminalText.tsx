import ansiToReact from "ansi-to-react"
import type { ReactElement } from "react"
import { stripAnsi } from "@runbooks/core/protocol"
import { drawnText, hasCsi } from "./ansi.ts"

// TODO: drop the `.default` unwrap once ansi-to-react ships ESM (https://github.com/nteract/ansi-to-react/issues/77): Vite 8 gives its CommonJS default import as module.exports.
const Ansi = (ansiToReact as unknown as { default?: typeof ansiToReact }).default ?? ansiToReact

const URL_TEXT = /(?:https?:\/\/|www\.)[^\s<>"'`]+/gi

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

export function TerminalText({ text }: { readonly text: string }) {
  const cleaned = drawnText(text)
  return (
    <span className="terminal-text">
      {hasCsi(cleaned) ? (
        <Ansi useClasses linkify>
          {cleaned}
        </Ansi>
      ) : (
        <Linked text={stripAnsi(cleaned)} />
      )}
    </span>
  )
}
