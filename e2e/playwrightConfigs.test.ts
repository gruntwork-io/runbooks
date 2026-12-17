import { describe, expect, it } from "bun:test"
import path from "node:path"

const forbidOnlyOf = (file: string, ci: string | undefined): unknown => {
  const { CI: _, ...rest } = process.env
  const ran = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import(${JSON.stringify(path.join(import.meta.dirname, file))}).then((m) => console.log(JSON.stringify(m.default.forbidOnly ?? null)))`,
    ],
    { env: ci === undefined ? rest : { ...rest, CI: ci }, stdout: "pipe", stderr: "pipe" },
  )
  if (ran.exitCode !== 0) throw new Error(ran.stderr.toString())
  return JSON.parse(ran.stdout.toString())
}

describe.each(["playwright.config.ts", "playwright.packaged.config.ts"])("%s", (file) => {
  it("fails a run that has a focused test when CI is set, and allows one to a person who is working", () => {
    expect(forbidOnlyOf(file, "true")).toBe(true)
    expect(forbidOnlyOf(file, undefined)).toBe(false)
  })
})
