/**
 * A boilerplate.yml variable's `type`, read as the vendored boilerplate CLI
 * (`just fetch-boilerplate`, resources/bin) reads it: the seven types in
 * lowercase, or none, which is `string`. The form (readBoilerplateFile), the
 * render check (checkWrites) and the CLI's render agree on each spelling, in
 * a template's own config and in a dependency's.
 */
import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Result } from "effect"
import { readBoilerplateFile } from "@runbooks/core/domain/boilerplate/formSpec"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { checkWrites } from "../../layers/boilerplateWrites.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

const BINARY = path.resolve(
  import.meta.dir,
  "../../../../../resources/bin",
  process.platform === "win32" ? "boilerplate.exe" : "boilerplate",
)

const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-boilerplate-types-")))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

/** A value of each type, written as the lines under its `type`. */
const DEFAULTS = {
  string: ["default: x"],
  int: ["default: 1"],
  float: ["default: 1.5"],
  bool: ["default: true"],
  list: ["default: [a]"],
  map: ["default: {a: b}"],
  enum: ["options: [a, b]", "default: a"],
} as const

interface Spelling {
  /** The YAML after `type:`, empty for a null; or no `type` key. */
  readonly written: string | undefined
  /** The type whose default the variable is given. */
  readonly type: keyof typeof DEFAULTS
  readonly valid: boolean
}

const invalid = (written: string, type: keyof typeof DEFAULTS = "string"): Spelling => ({
  written,
  type,
  valid: false,
})

const SPELLINGS: ReadonlyArray<Spelling> = [
  ...(["string", "int", "float", "bool", "list", "map", "enum"] as const).map((type) => ({
    written: type,
    type,
    valid: true,
  })),
  { written: undefined, type: "string", valid: true },
  invalid("String"),
  invalid("STRING"),
  invalid("sTrInG"),
  invalid("Enum", "enum"),
  invalid("Int", "int"),
  invalid("nonsense"),
  invalid(""),
  invalid('""'),
  invalid("5"),
  invalid("true"),
  invalid("[string]"),
  invalid('" string"'),
]

/** The variable's lines, each indented by `indent`: its name, its `type` and its default. */
const variableLines = ({ written, type }: Spelling, indent: string) =>
  [
    "- name: Value",
    ...(written === undefined ? [] : [`  type:${written === "" ? "" : ` ${written}`}`]),
    ...DEFAULTS[type].map((line) => `  ${line}`),
  ].map((line) => indent + line)

/** A config that declares the variable. Line 3 is the `type`'s, when there is one. */
const configOf = (spelling: Spelling) =>
  ["variables:", ...variableLines(spelling, "  "), ""].join("\n")

/** Writes `files` under a new folder and gives its path. */
const template = (files: Readonly<Record<string, string>>) => {
  const at = mkdtempSync(path.join(folder, "template-"))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(at, file)), { recursive: true })
    writeFileSync(path.join(at, file), text)
  }
  return at
}

const DEPENDENCY = [
  "variables: []",
  "dependencies:",
  "  - name: dep",
  "    template-url: ./dep",
  "    output-folder: ./dep-out",
]

/** The template folders that declare the variable, each in another place. */
const PLACES = {
  "its own config": (spelling: Spelling) =>
    template({ "boilerplate.yml": configOf(spelling), "out.txt": "{{ .Value }}\n" }),
  "a dependency's config": (spelling: Spelling) =>
    template({
      "boilerplate.yml": [...DEPENDENCY, ""].join("\n"),
      "top.txt": "top\n",
      "dep/boilerplate.yml": configOf(spelling),
      // Static: the type is read as the config loads, whatever the files use.
      "dep/out.txt": "dep\n",
    }),
  "a dependency entry's variables": (spelling: Spelling) =>
    template({
      "boilerplate.yml": [
        ...DEPENDENCY,
        "    variables:",
        ...variableLines(spelling, "      "),
        "",
      ].join("\n"),
      "top.txt": "top\n",
      "dep/boilerplate.yml": "variables: []\n",
      "dep/out.txt": "dep\n",
    }),
} as const

/** The render check's verdict on rendering `at` with its defaults, and its message if it refuses. */
const checked = (at: string) =>
  Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return yield* checkWrites(fs, at, path.join(folder, `out-${path.basename(at)}`), {})
      }).pipe(Effect.provide(NodeFileSystemLive)),
    ),
  )

/** Whether the vendored CLI renders `at` with its defaults, as the Template block's run calls it. */
const rendered = (at: string) => {
  if (!existsSync(BINARY)) throw new Error(`${BINARY} is missing: run \`just fetch-boilerplate\`.`)
  const home = mkdtempSync(path.join(folder, "home-"))
  const ran = spawnSync(
    BINARY,
    [
      "--template-url",
      at,
      "--output-folder",
      path.join(folder, `cli-${path.basename(at)}`),
      "--non-interactive",
      "--disable-dependency-prompt",
      "--no-hooks",
      "--no-shell",
    ],
    { encoding: "utf8", timeout: 30_000, env: { PATH: process.env["PATH"], HOME: home } },
  )
  return ran.status === 0
}

const label = ({ written }: Spelling) =>
  written === undefined ? "no type" : written === "" ? "a null type" : `type: ${written}`

describe("a boilerplate.yml variable's type", () => {
  for (const spelling of SPELLINGS) {
    const verdict = spelling.valid ? "takes it" : "refuses it"
    it(`${label(spelling)}: the form, the render check and the CLI each ${verdict}`, async () => {
      const at = PLACES["its own config"](spelling)
      const verdicts = {
        form: Result.isSuccess(readBoilerplateFile("boilerplate.yml", configOf(spelling))),
        check: Result.isSuccess(await checked(at)),
        cli: rendered(at),
      }
      expect(verdicts).toEqual({ form: spelling.valid, check: spelling.valid, cli: spelling.valid })
    })

    for (const place of ["a dependency's config", "a dependency entry's variables"] as const)
      it(`${label(spelling)} in ${place}: the render check and the CLI each ${verdict}`, async () => {
        const at = PLACES[place](spelling)
        const verdicts = { check: Result.isSuccess(await checked(at)), cli: rendered(at) }
        expect(verdicts).toEqual({ check: spelling.valid, cli: spelling.valid })
      })
  }

  for (const spelling of SPELLINGS.filter(({ valid }) => !valid)) {
    it(`${label(spelling)}: the form's error is at the type's line`, () => {
      const form = readBoilerplateFile("boilerplate.yml", configOf(spelling))
      if (Result.isSuccess(form)) throw new Error(`The form took ${label(spelling)}.`)
      expect(form.failure.map(({ line }) => line)).toContain(3)
    })
  }

  // A case difference says the type to write, in lowercase.
  for (const spelling of SPELLINGS.filter(
    ({ written, valid }) => !valid && written !== undefined && written.toLowerCase() in DEFAULTS,
  )) {
    const lower = `\`${spelling.written?.toLowerCase()}\``
    it(`${label(spelling)}: the form's and the render check's errors name ${lower}`, async () => {
      const form = readBoilerplateFile("boilerplate.yml", configOf(spelling))
      if (Result.isSuccess(form)) throw new Error(`The form took ${label(spelling)}.`)
      const atType = form.failure.filter(({ line }) => line === 3)
      expect(atType.map(({ message }) => message).join("\n")).toContain(lower)
      const check = await checked(PLACES["its own config"](spelling))
      if (Result.isSuccess(check)) throw new Error(`The render check took ${label(spelling)}.`)
      expect(check.failure.message).toContain(lower)
    })
  }
})
