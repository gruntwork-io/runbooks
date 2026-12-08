/**
 * Keeps what this process writes to `streams`, apart from what other
 * processes write to the same descriptors. Electron's Chromium processes
 * inherit main's standard error and write their own lines (GPU and D-Bus
 * warnings on Linux CI) to it between main's, so what a parent reads from
 * the pipe has them in the middle of main's multi-line messages. The
 * wrapped `write` passes every call on unchanged. Gives a function that
 * returns, in order, the text written so far.
 */
export function keepWrites(streams) {
  let written = ""
  for (const stream of streams) {
    const write = stream.write
    stream.write = function (chunk, ...rest) {
      const accepted = write.call(this, chunk, ...rest)
      // After the call, so a chunk the stream refuses (it throws) is not kept.
      written += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()
      return accepted
    }
  }
  return () => written
}
