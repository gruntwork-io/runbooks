const KEPT_CHARACTERS = 1024 * 1024

function lastOf(text) {
  if (text.length <= KEPT_CHARACTERS) return text
  const from = text.length - KEPT_CHARACTERS
  if (text[from - 1] === "\n") return text.slice(from)
  const lineEnd = text.indexOf("\n", from)
  return lineEnd === -1 ? text.slice(from) : text.slice(lineEnd + 1)
}

/** Electron's Chromium processes inherit main's standard error and write their own lines to it between main's. */
export function keepWrites(streams) {
  let written = ""
  for (const stream of streams) {
    const write = stream.write
    stream.write = function (chunk, ...rest) {
      const accepted = write.call(this, chunk, ...rest)
      written = lastOf(
        written + (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()),
      )
      return accepted
    }
  }
  return () => written
}
