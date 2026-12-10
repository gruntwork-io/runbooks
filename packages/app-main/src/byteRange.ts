/** Chromium sizes non-http(s) media as start plus Content-Length: a short answer ends the media. */
import { Effect, Stream } from "effect"
import { FileSystem } from "@runbooks/core/services/FileSystem"

interface ByteRange {
  readonly start: number
  readonly end: number
}

export function parseByteRange(
  header: string | null,
  size: number,
): ByteRange | "unsatisfiable" | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() ?? "")
  if (match === null) return undefined
  const [, first = "", last = ""] = match
  if (first === "") {
    if (last === "") return undefined
    const suffix = Number(last)
    if (suffix === 0 || size === 0) return "unsatisfiable"
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(first)
  if (last !== "" && Number(last) < start) return undefined
  if (start >= size) return "unsatisfiable"
  return { start, end: last === "" ? size - 1 : Math.min(Number(last), size - 1) }
}

export const fileResponse = (
  file: string,
  size: number,
  contentType: string,
  range: string | null,
): Effect.Effect<Response, never, FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem
    const asked = parseByteRange(range, size)
    if (asked === "unsatisfiable")
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes" },
      })
    const { start, end } = asked ?? { start: 0, end: size - 1 }
    const length = end - start + 1
    const body = length === 0 ? null : Stream.toReadableStream(fs.readFileRange(file, start, end))
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(length),
      "Accept-Ranges": "bytes",
    }
    if (asked === undefined) return new Response(body, { status: 200, headers })
    return new Response(body, {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}` },
    })
  })
