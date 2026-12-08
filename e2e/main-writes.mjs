/**
 * At most this many characters of what was written are kept, the last ones,
 * so a long session's log can't fill main's memory.
 */
const KEPT_CHARACTERS = 1024 * 1024

/** The last `KEPT_CHARACTERS` of `text`, starting at a line when the cut lands inside one. */
function lastOf(text) {
  if (text.length <= KEPT_CHARACTERS) return text
  const from = text.length - KEPT_CHARACTERS
  if (text[from - 1] === "\n") return text.slice(from)
  const lineEnd = text.indexOf("\n", from)
  // A tail with no line break is kept as it is: it is all there is.
  return lineEnd === -1 ? text.slice(from) : text.slice(lineEnd + 1)
}

/**
 * Keeps what this process writes to `streams`, apart from what other
 * processes write to the same descriptors. Electron's Chromium processes
 * inherit main's standard error and write their own lines (GPU and D-Bus
 * warnings on Linux CI) to it between main's, so what a parent reads from
 * the pipe has them in the middle of main's multi-line messages. The
 * wrapped `write` passes every call on unchanged. Gives a function that
 * returns, in order, the last `KEPT_CHARACTERS` characters written so far.
 */
export function keepWrites(streams) {
  let written = ""
  for (const stream of streams) {
    const write = stream.write
    stream.write = function (chunk, ...rest) {
      const accepted = write.call(this, chunk, ...rest)
      // After the call: a chunk the stream refuses (it throws) was not written.
      written = lastOf(
        written + (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()),
      )
      return accepted
    }
  }
  return () => written
}
