import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { constants } from "node:os"
import path from "node:path"
import { TOY_REGISTRY } from "@runbooks/core/test-utils/toyRegistry"
import {
  CliFailure,
  EXIT,
  ExpectedStatus,
  StepActual,
  TestReport,
  ValidateReport,
} from "./contract.ts"
import { runCliForTest } from "./test-utils/runCliForTest.ts"

const PAGE = path.resolve(
  import.meta.dirname,
  "../../../docs/src/content/docs/commands/cli-reference.mdx",
)
const page = () => readFileSync(PAGE, "utf8")

function section(heading: string): string {
  const lines = page().split("\n")
  const start = lines.indexOf(heading)
  if (start === -1) throw new Error(`The page has no heading ${heading}`)
  const level = heading.indexOf(" ")
  const end = lines.findIndex(
    (line, i) => i > start && /^#+ /u.test(line) && line.indexOf(" ") <= level,
  )
  return lines.slice(start, end === -1 ? undefined : end).join("\n")
}

async function helpFlags(command: string, title: "FLAGS" | "GLOBAL FLAGS"): Promise<string[]> {
  const { stdout } = await runCliForTest([command, "--help"], {
    registry: TOY_REGISTRY,
    cwd: import.meta.dirname,
  })
  const block = stdout.split(`\n${title}\n`)[1]?.split("\n\n")[0] ?? ""
  return [...block.matchAll(/^ {2}(--[\w-]+)(?:, (-\w))?/gmu)].flatMap(([, long, alias]) =>
    alias === undefined ? [long!] : [long!, alias],
  )
}

const namedFlags = (text: string) => [...text.matchAll(/`(--[\w-]+)/gu)].map(([, flag]) => flag!)

const firstColumn = (text: string) =>
  [...text.matchAll(/^\| `([^`]+)`/gmu)].map(([, value]) => value!)

describe("the command line reference page", () => {
  for (const command of ["test", "validate", "mcp"]) {
    it(`lists each flag runbooks ${command} takes, and none it does not`, async () => {
      const flags = await helpFlags(command, "FLAGS")
      const global = await helpFlags(command, "GLOBAL FLAGS")
      const listed = section(`## \`runbooks ${command}\``)
      expect(flags.length).toBeGreaterThan(0)
      for (const flag of flags)
        expect({ flag, listed: listed.includes(`\`${flag}`) }).toEqual({ flag, listed: true })
      for (const flag of namedFlags(listed)) expect([...flags, ...global]).toContain(flag)
    })
  }

  it("names each RUNBOOKS_ variable contract.ts reads, and no other", () => {
    const source = readFileSync(path.join(import.meta.dirname, "contract.ts"), "utf8")
    const read = new Set([...source.matchAll(/"(RUNBOOKS_[A-Z_]+)"/gu)].map(([, name]) => name!))
    const named = new Set([...page().matchAll(/`(RUNBOOKS_[A-Z_]+)/gu)].map(([, name]) => name!))
    expect(read.size).toBeGreaterThan(0)
    expect([...named].sort()).toEqual([...read].sort())
  })

  it("gives each exit code a row: EXIT's, the installed command's 127, and 128 plus the signal for a closed terminal, Ctrl-C and SIGTERM", () => {
    const launcher = readFileSync(
      path.resolve(import.meta.dirname, "../../app-main/src/system/cli-launcher/runbooks.sh"),
      "utf8",
    )
    const notFound = Number(/^ *exit (\d+)$/mu.exec(launcher)?.[1])
    const codes = [
      ...Object.values(EXIT),
      notFound,
      128 + constants.signals.SIGHUP,
      128 + constants.signals.SIGINT,
      128 + constants.signals.SIGTERM,
    ]
    const byValue = (a: number, b: number) => a - b
    const rows = firstColumn(section("## Exit codes")).map(Number)
    expect(rows.sort(byValue)).toEqual(codes.sort(byValue))
  })

  it("names `open` in the row of the exit code the CLI gives a command it does not have", async () => {
    const { code } = await runCliForTest(["open", "./rb"], {
      registry: TOY_REGISTRY,
      cwd: import.meta.dirname,
    })
    const row = section("## Exit codes")
      .split("\n")
      .find((line) => line.startsWith(`| \`${code}\``))
    expect(row).toContain("`open`")
  })

  it("lists each report's fields and each failure", () => {
    const test = firstColumn(section("### `runbooks test --output json`"))
    for (const field of Object.keys(TestReport.fields)) expect(test).toContain(field)
    const validate = firstColumn(section("### `runbooks validate --output json`"))
    for (const field of Object.keys(ValidateReport.fields)) expect(validate).toContain(field)
    const tags = CliFailure.members.flatMap(({ fields }) => {
      const tag = fields._tag.ast.literal
      return typeof tag === "string" ? [tag] : []
    })
    expect(tags).toHaveLength(CliFailure.members.length)
    expect(firstColumn(section("### Failures")).sort()).toEqual(tags.sort())
  })

  it("lists each word a step's `expected` and `actual` hold, and no other", () => {
    const row = (field: string) =>
      section("#### A step")
        .split("\n")
        .find((line) => line.startsWith(`| \`${field}\` |`)) ?? ""
    const words = (text: string) => [...text.matchAll(/`([^`]+)`/gu)].map(([, word]) => word!)
    expect(words(row("expected")).slice(1).sort()).toEqual([...ExpectedStatus.literals].sort())
    const actual: ReadonlyArray<string> = [...ExpectedStatus.literals, ...words(row("actual"))]
    const fields = ["actual", "expected", "passed"]
    expect([...new Set(actual)].filter((word) => !fields.includes(word)).sort()).toEqual(
      [...StepActual.literals].sort(),
    )
  })

  it("says in `runbooks mcp --help` and on the page that --app forwards to every session the app has open", async () => {
    const { stdout } = await runCliForTest(["mcp", "--help"], {
      registry: TOY_REGISTRY,
      cwd: import.meta.dirname,
    })
    expect(stdout.replace(/\s+/gu, " ")).toMatch(/--app[^-]*every session/u)
    const row = section("## `runbooks mcp`")
      .split("\n")
      .find((line) => line.startsWith("| `--app`"))
    expect(row).toMatch(/every session/u)
  })
})
