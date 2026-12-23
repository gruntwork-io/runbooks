import { describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { shrinkOnly } from "@runbooks/core/test-utils/shrinkOnly"
import { productionOf } from "../oxlint-plugin.ts"
import { CHECKED_TEST_SUPPORT } from "../checked-test-support.ts"

const REPO = path.resolve(import.meta.dirname, "../..")
const read = (file: string) => readFileSync(path.join(REPO, file), "utf8")
const RULES = ["argument", "assignment", "call", "member-access", "return", "type-assertion"].map(
  (rule) => `typescript/no-unsafe-${rule}`,
)
const all = (level: string) => Object.fromEntries(RULES.map((rule) => [rule, level]))

interface Override {
  readonly files: ReadonlyArray<string>
  readonly excludeFiles?: ReadonlyArray<string>
  readonly rules?: Readonly<Record<string, unknown>>
}
const { overrides } = JSON.parse(read(".oxlintrc.json")) as {
  readonly overrides: ReadonlyArray<Override>
}
const nameOf = (rule: string) => rule.split("/").at(-1)
const setting = overrides.filter(({ rules = {} }) =>
  Object.keys(rules).some((rule) => RULES.some((each) => nameOf(each) === nameOf(rule))),
)

const leftOut = (file: string) =>
  (setting[0]?.excludeFiles ?? []).some((glob) => new Bun.Glob(glob).match(file))

const found = (): ReadonlyArray<string> => {
  const dir = mkdtempSync(path.join(tmpdir(), "runbooks-unsafe-"))
  try {
    const config = path.join(dir, "oxlintrc.json")
    writeFileSync(
      config,
      JSON.stringify({
        options: { typeAware: true },
        plugins: ["typescript"],
        categories: { correctness: "off" },
        rules: all("error"),
      }),
    )
    const oxlint = path.join(REPO, "node_modules/.bin/oxlint")
    const run = Bun.spawnSync([oxlint, "-c", config, "-f", "json", "packages", "blocks"], {
      cwd: REPO,
    })
    const { diagnostics } = JSON.parse(run.stdout.toString()) as {
      diagnostics: ReadonlyArray<{ readonly code: string; readonly filename: string }>
    }
    return diagnostics
      .filter(({ filename }) => !leftOut(filename))
      .map(({ filename, code }) => `${filename} ${code.slice("typescript(".length, -1)}`)
      .sort()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("the casts and the any that the checker can't follow", () => {
  const listed = shrinkOnly(read("scripts/source/unsafe-casts.txt").trimEnd().split("\n"), 105)
  const files = [...new Bun.Glob("{packages,blocks}/**/*.{ts,tsx}").scanSync({ cwd: REPO })]

  it("are the ones listed, and none more", () => {
    expect(found()).toEqual([...listed])
  }, 120_000)

  it("are let off only in the files listed, and refused in every other program", () => {
    expect(setting.map(({ rules }) => rules)).toEqual([all("error"), all("off")])
    expect(setting.map((each) => each.files)).toEqual([
      ["packages/**", "blocks/**"],
      [...new Set(listed.map((line) => line.split(" ")[0] ?? ""))],
    ])
    const programs = files.filter(
      (file) => productionOf(file) !== undefined && !CHECKED_TEST_SUPPORT.has(file),
    )
    expect(programs.length).toBeGreaterThan(400)
    expect(programs.filter(leftOut)).toEqual([])
  })

  it("are let through by no comment, which the list wouldn't show", () => {
    const letsThrough = (text: string) =>
      /\b(?:ox|es)lint-disable(?:-next-line|-line)?(?:\s*(?:\*\/|--|$)|[^]*no-unsafe-)/m.test(text)
    expect(
      [
        "// oxlint-disable-next-line typescript/no-unsafe-return",
        "/* oxlint-disable no-console,\n typescript/no-unsafe-return */",
        "/* oxlint-disable */",
        "x() // eslint-disable-line -- why",
        "x() // eslint-disable-line",
        "// oxlint-disable-next-line no-console",
      ].map(letsThrough),
    ).toEqual([true, true, true, true, true, false])
    expect(files.filter((file) => !leftOut(file) && letsThrough(read(file)))).toEqual([])
  })
})
