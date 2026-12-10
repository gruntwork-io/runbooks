import { expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const REPO = path.resolve(import.meta.dirname, "../..")
const TOOLS = { gh: "GH_ENV_OVERRIDES", glab: "GLAB_ENV_OVERRIDES" } as const
type Tool = keyof typeof TOOLS

const sources = (): string[] => {
  const listed = Bun.spawnSync(
    ["git", "ls-files", "-z", "--", "packages/*.ts", "packages/*.tsx", "blocks/*.ts"],
    { cwd: REPO },
  )
  expect(listed.exitCode).toBe(0)
  return listed.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .filter((file) => !/\.test\.tsx?$|\/test-utils\/|\/integration\/|\/testdata\//.test(file))
}

const callFrom = (text: string, open: number): string => {
  let depth = 0
  for (let at = open; at < text.length; at++) {
    if (text[at] === "(") depth++
    else if (text[at] === ")" && --depth === 0) return text.slice(open, at + 1)
  }
  return text.slice(open)
}

const spawnsOf = (text: string): ReadonlyArray<{ tool: Tool; call: string; kind: string }> => [
  ...Array.from(text.matchAll(/\.spawn\(\s*"(gh|glab)"/g), (found) => ({
    tool: found[1] as Tool,
    call: callFrom(text, found.index + ".spawn".length),
    kind: "spawn",
  })),
  ...Array.from(text.matchAll(/\bdetectCliToken\(\s*"(gh|glab)"/g), (found) => ({
    tool: found[1] as Tool,
    call: callFrom(text, found.index + "detectCliToken".length),
    kind: "detectCliToken",
  })),
  ...Array.from(text.matchAll(/\bprobe(Gh|Glab)Status\(/g), (found) => ({
    tool: found[1]!.toLowerCase() as Tool,
    call: callFrom(text, found.index + found[0].length - 1),
    kind: "probe",
  })),
]

const builtWith = (text: string, overrides: string): boolean =>
  new RegExp(String.raw`\bbuildCliEnv\([^;]*\b${overrides}\b`).test(text)

it("starts every gh and glab process with the env built from its tool's overrides", () => {
  const found = sources().flatMap((file) => {
    const text = readFileSync(path.join(REPO, file), "utf8")
    return spawnsOf(text).map((spawn) => ({ file, text, ...spawn }))
  })
  expect(new Set(found.map((spawn) => spawn.tool))).toEqual(new Set(["gh", "glab"]))
  const without = found.filter(({ tool, call, kind, text }) => {
    const overrides = TOOLS[tool]
    if (kind === "detectCliToken") return !call.includes(overrides)
    if (kind === "probe") return !builtWith(call, overrides)
    return !/\benv\b/.test(call) || !builtWith(text, overrides)
  })
  expect(without.map(({ file, tool, kind }) => `${file}: ${kind} of ${tool}`)).toEqual([])
})
