import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "../..")

const COPIES = [
  "blocks/git-auth/cli.test.ts",
  "packages/app-main/src/engine.test.ts",
  "packages/cli/src/mcp.test.ts",
]

const SERVER = "createServer("

function serverCall(text: string): string {
  const start = text.indexOf(SERVER)
  let depth = 0
  for (let at = start + SERVER.length - 1; at < text.length; at++) {
    if (text[at] === "(") depth++
    if (text[at] === ")" && --depth === 0) return text.slice(start, at + 1).replace(/\s+/g, " ")
  }
  return ""
}

it("refuses each request the same way in the three tests that point a proxy at it", () => {
  const calls = COPIES.map((file) => {
    const text = readFileSync(path.join(REPO, file), "utf8")
    expect(text.split(SERVER), `${file} holds one ${SERVER})`).toHaveLength(2)
    return serverCall(text)
  })
  expect(calls[0]).toContain('socket.once("data"')
  expect(calls[1]).toBe(calls[0])
  expect(calls[2]).toBe(calls[0])
})
