import { afterAll, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Result } from "effect"
import { boilerplateOptionsConfig } from "@runbooks/core/domain/boilerplate/boilerplateOptions"
import { readBoilerplateFile } from "@runbooks/core/domain/boilerplate/formSpec"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { checkWrites } from "../../layers/boilerplateWrites.ts"
import { NodeFileSystemLive } from "../../layers/NodeFileSystem.ts"

const BINARY = path.resolve(
  import.meta.dir,
  "../../../../../resources/bin",
  process.platform === "win32" ? "boilerplate.exe" : "boilerplate",
)

const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-boilerplate-settings-")))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const template = (files: Readonly<Record<string, string>>) => {
  const at = mkdtempSync(path.join(folder, "template-"))
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(at, file)), { recursive: true })
    writeFileSync(path.join(at, file), text)
  }
  return at
}

const checked = async (at: string) => {
  const result = await Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return yield* checkWrites(fs, at, path.join(folder, `out-${path.basename(at)}`), {})
      }).pipe(Effect.provide(NodeFileSystemLive)),
    ),
  )
  return Result.isSuccess(result) ? undefined : result.failure.message
}

const rendered = (at: string, vars: ReadonlyArray<string> = []) => {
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
      ...vars.flatMap((written) => ["--var", written]),
    ],
    { encoding: "utf8", timeout: 30_000, env: { PATH: process.env["PATH"], HOME: home } },
  )
  return ran.status === 0
}

interface Case {
  readonly label: string
  readonly valid: boolean
  readonly at?: readonly [line: number, says: string]
}

interface VariableCase extends Case {
  readonly lines: ReadonlyArray<string>
  readonly form?: boolean
}

const NEEDS_A_NAME = "each variable in `variables` needs a `name`, its text"

/** An unquoted value, and whether Boilerplate takes it as an `order` and as a setting that is text. */
type Kind = "order" | "text" | "both" | "neither"

const UNQUOTED: ReadonlyArray<readonly [kind: Kind, written: ReadonlyArray<string>]> = [
  [
    "neither",
    [
      "2.0",
      "2.",
      "1e3",
      "09",
      "9223372036854775808",
      "18446744073709551616",
      "99999999999999999999",
      "0_8",
      "1_000.5",
      "1_0e3",
      ".5_0",
      ".inf",
      ".nan",
      "2001-12-14",
      "2001-1-2",
      "2001-12-14 10:00:00",
      "2001-12-14  10:00:00",
      "2001-12-14T10:00:00Z",
    ],
  ],
  [
    "order",
    [
      "1_0",
      "1_",
      "1__0",
      "0b11",
      "-0b11",
      "-0o17",
      "0X1F",
      "0x_1F",
      "1_000",
      "0b101",
      "010",
      "0b+1",
      "0b-1",
      "0o+7",
      "0o-7",
    ],
  ],
  [
    "text",
    [
      "1e400",
      "0x10000000000000000",
      "-0x8000000000000001",
      "+0xFFFFFFFFFFFFFFFF",
      "2001-13-45",
      "2001-02-29",
      "2001-12-14 10:00:00 -5",
      "2001-12-14T10:00:00+25:00",
      "_1",
      "._5",
      "1-2",
      "12:30:45",
      "yes",
      "on",
      "0x",
      "0b102",
      "1.2.3",
      '"1_000"',
      "'2001-12-14'",
      '"1_0"',
    ],
  ],
]

const wholeNumber = 'the `order` of the field "Value" must be a whole number, such as 2'

const unquoted: ReadonlyArray<VariableCase> = UNQUOTED.flatMap(([kind, written]) =>
  written.flatMap((value): ReadonlyArray<VariableCase> => {
    const order = kind === "order" || kind === "both"
    const text = kind === "text" || kind === "both"
    const quoted = `write it in quotes, as "${value}"`
    return [
      {
        label: `order: ${value}`,
        lines: ["- name: Value", `  order: ${value}`, "  default: x"],
        valid: order,
        ...(order ? {} : { at: [3, wholeNumber] }),
      },
      {
        label: `name: ${value}`,
        lines: [`- name: ${value}`, "  default: x"],
        valid: text,
        ...(text
          ? {}
          : { at: [2, `the \`name\` of a variable must be text, not \`${value}\`: ${quoted}`] }),
      },
      {
        label: `description: ${value}`,
        lines: ["- name: Value", `  description: ${value}`, "  default: x"],
        valid: text,
        ...(text
          ? {}
          : { at: [3, `the \`description\` of the field "Value" must be text: ${quoted}`] }),
      },
    ]
  }),
)

const KEY_NOT_TEXT =
  "A list or a map is used as a key, which Boilerplate refuses: write the key as text."

const READ_AS_A_MAP = "with no quotes, which YAML reads as a map: write it in quotes, as"

const AS_A_MAP: ReadonlyArray<VariableCase> = (
  [
    ["default", "{{ .N }}", `is \`{{ .N }}\` ${READ_AS_A_MAP} \`default: "{{ .N }}"\``],
    ["default", "[{{ .N }}]", `holds \`{{ .N }}\` ${READ_AS_A_MAP} \`"{{ .N }}"\``],
    ["default", "{a: {{ .N }}}", `holds \`{{ .N }}\` ${READ_AS_A_MAP} \`"{{ .N }}"\``],
    ["x-suggest", "{{ .N }}", `\`x-suggest: "{{ .N }}"\``],
    ["x-anything", "{{ .N }}", `\`x-anything: "{{ .N }}"\``],
    ["validations", "[{{ .N }}]", `\`validations\` of the field "Value" holds`],
    ["default", "{[a]: b}", KEY_NOT_TEXT],
    ["default", "{? {a: b} : c}", KEY_NOT_TEXT],
  ] as const
).map(([setting, written, says]) => ({
  label: `${setting}: ${written}`,
  lines: ["- name: Value", `  ${setting}: ${written}`],
  valid: false,
  at: [3, says],
}))

const VARIABLES: ReadonlyArray<VariableCase> = [
  ...unquoted,
  ...AS_A_MAP,
  {
    label: "an action in quotes",
    lines: ["- name: Value", `  default: '{{ "x" }}'`],
    valid: true,
  },
  { label: 'name: "7"', lines: ['- name: "7"', "  default: x"], valid: true },
  {
    label: "name: 7",
    lines: ["- name: 7", "  default: x"],
    valid: false,
    at: [2, 'the `name` of a variable must be text, not `7`: write it in quotes, as "7"'],
  },
  {
    label: "name: 7.5",
    lines: ["- name: 7.5", "  default: x"],
    valid: false,
    at: [2, 'write it in quotes, as "7.5"'],
  },
  {
    label: "name: true",
    lines: ["- name: true", "  default: x"],
    valid: false,
    at: [2, 'write it in quotes, as "true"'],
  },
  {
    label: "name with no value",
    lines: ["- name:", "  default: x"],
    valid: false,
    at: [2, NEEDS_A_NAME],
  },
  {
    label: "name: a list",
    lines: ["- name: [a]", "  default: x"],
    valid: false,
    at: [2, NEEDS_A_NAME],
  },
  {
    label: "name: a map",
    lines: ["- name: {a: b}", "  default: x"],
    valid: false,
    at: [2, NEEDS_A_NAME],
  },
  {
    label: "no name",
    lines: ["- type: string", "  default: x"],
    valid: false,
    at: [2, NEEDS_A_NAME],
  },
  { label: "name: ''", lines: ["- name: ''", "  default: x"], valid: true, form: false },
  {
    label: "a name of 5,000 digits, too large for a number",
    lines: [`- name: ${"1".repeat(5_000)}`, "  default: x"],
    valid: true,
    form: false,
  },
  {
    label: "a name of 5,000 digits after a point",
    lines: [`- name: 1.${"1".repeat(5_000)}`, "  default: x"],
    valid: false,
    at: [2, `write it in quotes, as "1.${"1".repeat(58)}…"`],
  },
  {
    label: 'description: "42"',
    lines: ["- name: Value", '  description: "42"', "  default: x"],
    valid: true,
  },
  {
    label: "description: 42",
    lines: ["- name: Value", "  description: 42", "  default: x"],
    valid: false,
    at: [3, 'the `description` of the field "Value" must be text: write it in quotes, as "42"'],
  },
  {
    label: "description: true",
    lines: ["- name: Value", "  description: true", "  default: x"],
    valid: false,
    at: [3, 'write it in quotes, as "true"'],
  },
  {
    label: "description with no value",
    lines: ["- name: Value", "  description:", "  default: x"],
    valid: false,
    at: [3, 'the `description` of the field "Value" must be text'],
  },
  { label: "order: 2", lines: ["- name: Value", "  order: 2", "  default: x"], valid: true },
  {
    label: "order: 1.5",
    lines: ["- name: Value", "  order: 1.5", "  default: x"],
    valid: false,
    at: [3, 'the `order` of the field "Value" must be a whole number, such as 2'],
  },
  {
    label: "order with no value",
    lines: ["- name: Value", "  order:", "  default: x"],
    valid: false,
    at: [3, "must be a whole number"],
  },
  {
    label: 'order: "2"',
    lines: ["- name: Value", '  order: "2"', "  default: x"],
    valid: false,
    at: [3, "must be a whole number"],
  },
  {
    label: "options with no value on a string",
    lines: ["- name: Value", "  options:", "  default: x"],
    valid: false,
    at: [3, "`options`"],
  },
  {
    label: "options: [a, b] on a string",
    lines: ["- name: Value", "  options: [a, b]", "  default: a"],
    valid: false,
    at: [3, "`options`"],
  },
  {
    label: "options: [] on a string",
    lines: ["- name: Value", "  options: []", "  default: x"],
    valid: false,
    at: [3, "`options`"],
  },
  {
    label: "options with no value on an int",
    lines: ["- name: Value", "  type: int", "  options:", "  default: 1"],
    valid: false,
    at: [4, "`options`"],
  },
  {
    label: "options with no value on an enum",
    lines: ["- name: Value", "  type: enum", "  options:", "  default: x"],
    valid: false,
    at: [4, "`options`"],
  },
]

const PLACES = {
  "its own config": (lines: ReadonlyArray<string>) =>
    template({
      "boilerplate.yml": ["variables:", ...lines.map((line) => `  ${line}`), ""].join("\n"),
      "out.txt": "out\n",
    }),
  "a dependency's config": (lines: ReadonlyArray<string>) =>
    template({
      "boilerplate.yml": [
        "variables: []",
        "dependencies:",
        "  - name: dep",
        "    template-url: ./dep",
        "    output-folder: ./dep-out",
        "",
      ].join("\n"),
      "top.txt": "top\n",
      "dep/boilerplate.yml": ["variables:", ...lines.map((line) => `  ${line}`), ""].join("\n"),
      "dep/out.txt": "dep\n",
    }),
  "a dependency entry's variables": (lines: ReadonlyArray<string>) =>
    template({
      "boilerplate.yml": [
        "variables: []",
        "dependencies:",
        "  - name: dep",
        "    template-url: ./dep",
        "    output-folder: ./dep-out",
        "    variables:",
        ...lines.map((line) => `      ${line}`),
        "",
      ].join("\n"),
      "top.txt": "top\n",
      "dep/boilerplate.yml": "variables: []\n",
      "dep/out.txt": "dep\n",
    }),
} as const

const verdictOf = (valid: boolean) => (valid ? "takes it" : "refuses it")

describe("a boilerplate.yml variable's settings", () => {
  for (const { label, lines, valid, form = valid, at } of VARIABLES) {
    it(`${label}: the CLI and the render check each ${verdictOf(valid)}, and the form ${verdictOf(form)}`, async () => {
      const dir = PLACES["its own config"](lines)
      const config = ["variables:", ...lines.map((line) => `  ${line}`), ""].join("\n")
      const message = await checked(dir)
      expect({
        cli: rendered(dir),
        check: message === undefined,
        form: Result.isSuccess(readBoilerplateFile("boilerplate.yml", config)),
      }).toEqual({ cli: valid, check: valid, form })
      if (at === undefined) return
      const [line, says] = at
      expect(message).toContain(`isn't valid at line ${line}: `)
      expect(message).toContain(says)
      const read = readBoilerplateFile("boilerplate.yml", config)
      if (Result.isSuccess(read)) throw new Error(`The form took ${label}.`)
      expect(read.failure.filter((problem) => problem.line === line).map((p) => p.message)).toEqual(
        expect.arrayContaining([expect.stringContaining(says)]),
      )
    })

    for (const place of ["a dependency's config", "a dependency entry's variables"] as const)
      it(`${label} in ${place}: the CLI and the render check each ${verdictOf(valid)}`, async () => {
        const dir = PLACES[place](lines)
        expect({ cli: rendered(dir), check: (await checked(dir)) === undefined }).toEqual({
          cli: valid,
          check: valid,
        })
      })
  }
})

interface ConfigCase extends Case {
  readonly config: ReadonlyArray<string>
}

const dependency = (settings: Readonly<Record<string, string | undefined>>, more: string[] = []) =>
  [
    ...Object.entries({
      name: "dep",
      "template-url": "./dep",
      "output-folder": "./dep-out",
      ...settings,
    }).flatMap(([key, value]) =>
      value === undefined ? [] : [`${key}:${value === "" ? "" : ` ${value}`}`],
    ),
    ...more,
  ].map((line, index) => (index === 0 ? `  - ${line}` : `    ${line}`))

const withDependency = (
  settings: Readonly<Record<string, string | undefined>>,
  more: string[] = [],
) => ["variables: []", "dependencies:", ...dependency(settings, more)]

const DEPENDENCIES: ReadonlyArray<ConfigCase> = [
  { label: "a dependency as written", config: withDependency({}), valid: true },
  {
    label: "a }] at the first column",
    config: [
      "variables: []",
      "dependencies: [{",
      "  name: dep, template-url: ./dep, output-folder: ./dep-out",
      "}]",
    ],
    valid: true,
  },
  { label: "a bare --- at the end", config: [...withDependency({}), "---"], valid: true },
  {
    label: "a dependency with no name",
    config: withDependency({ name: undefined }),
    valid: false,
    at: [3, "a dependency needs a `name`, its text"],
  },
  {
    label: "a dependency with no template-url",
    config: withDependency({ "template-url": undefined }),
    valid: false,
    at: [3, 'the dependency "dep" needs a `template-url`, its text'],
  },
  {
    label: "a dependency with no output-folder",
    config: withDependency({ "output-folder": undefined }),
    valid: false,
    at: [3, 'the dependency "dep" needs an `output-folder`, its text'],
  },
  {
    label: "a dependency's name: 7",
    config: withDependency({ name: "7" }),
    valid: false,
    at: [3, 'the `name` of a dependency must be text, not `7`: write it in quotes, as "7"'],
  },
  {
    label: "a dependency's output-folder: true",
    config: withDependency({ "output-folder": "true" }),
    valid: false,
    at: [5, 'the `output-folder` of the dependency "dep" must be text, not `true`'],
  },
  {
    label: "two dependencies of one name",
    config: [...withDependency({}), ...dependency({ "output-folder": "./again" })],
    valid: false,
    at: [6, 'two dependencies are named "dep": each dependency needs a name of its own'],
  },
  { label: 'skip: "true"', config: withDependency({ skip: '"true"' }), valid: true },
  {
    label: "skip: true",
    config: withDependency({ skip: "true" }),
    valid: false,
    at: [
      6,
      'the `skip` of the dependency "dep" must be text, not `true`: write it in quotes, as "true"',
    ],
  },
  {
    label: "for_each: [a, b]",
    config: withDependency({ "output-folder": '"./dep-{{ .__each__ }}"', for_each: "[a, b]" }),
    valid: true,
  },
  { label: "for_each with no value", config: withDependency({ for_each: "" }), valid: true },
  {
    label: "for_each: a",
    config: withDependency({ for_each: "a" }),
    valid: false,
    at: [
      6,
      'the `for_each` of the dependency "dep" must be a list of text, such as [prod, dev], not `a`',
    ],
  },
  {
    label: "for_each: [1]",
    config: withDependency({ for_each: "[1]" }),
    valid: false,
    at: [6, "each item of the `for_each` of the dependency"],
  },
  {
    label: "for_each_reference: a list variable",
    config: [
      "variables:",
      "  - name: Items",
      "    type: list",
      "    default: [a, b]",
      "dependencies:",
      ...dependency({
        "output-folder": '"./dep-{{ .__each__ }}"',
        for_each_reference: "Items",
      }),
    ],
    valid: true,
  },
  {
    label: "for_each_reference: 7",
    config: withDependency({ for_each_reference: "7" }),
    valid: false,
    at: [6, 'the `for_each_reference` of the dependency "dep" must be text'],
  },
  { label: "var_files: []", config: withDependency({ var_files: "[]" }), valid: true },
  { label: "var_files with no value", config: withDependency({ var_files: "" }), valid: true },
  {
    label: "var_files: vars.yml",
    config: withDependency({ var_files: "vars.yml" }),
    valid: false,
    at: [6, "must be a list of text, such as [vars.yml]"],
  },
  {
    label: "dont-inherit-variables: true",
    config: withDependency({ "dont-inherit-variables": "true" }),
    valid: true,
  },
  {
    label: 'dont-inherit-variables: "true"',
    config: withDependency({ "dont-inherit-variables": '"true"' }),
    valid: false,
    at: [6, "must be true or false, without quotes"],
  },
  {
    label: "dont-inherit-variables with no value",
    config: withDependency({ "dont-inherit-variables": "" }),
    valid: false,
    at: [6, "must be true or false, without quotes"],
  },
]

const MAPS_AS_KEYS: ReadonlyArray<ConfigCase> = [
  {
    label: "a dependency's skip: {{ .N }}",
    config: withDependency({ skip: "{{ .N }}" }),
    valid: false,
    at: [6, 'The `skip` of the dependency "dep" is `{{ .N }}` with no quotes'],
  },
  {
    label: "a key Boilerplate ignores: {{ .N }}",
    config: ["variables: []", "x: {{ .N }}"],
    valid: false,
    at: [2, "The `x` is `{{ .N }}` with no quotes"],
  },
  {
    label: "an alias as a key, naming a list",
    config: ["variables: []", "x: &list [a]", "y: {? *list : b}"],
    valid: false,
    at: [2, "A list or a map is used as a key"],
  },
]

const skipping = (...entries: string[]) => ["variables: []", "skip_files:", ...entries]

const notText = (what: string, value: string) =>
  `${what} must be text, not \`${value}\`: write it in quotes, as "${value}"`

const UNQUOTED_IN_DEPENDENCIES: ReadonlyArray<ConfigCase> = ["2001-12-14", "1_000"].flatMap(
  (value): ReadonlyArray<ConfigCase> => {
    const refused = (
      setting: string,
      config: ReadonlyArray<string>,
      line: number,
      what: string,
    ): ConfigCase => ({
      label: `a dependency's ${setting}: ${value}`,
      config,
      valid: false,
      at: [line, notText(what, value)],
    })
    const of = 'of the dependency "dep"'
    return [
      refused("name", withDependency({ name: value }), 3, "the `name` of a dependency"),
      refused(
        "template-url",
        withDependency({ "template-url": value }),
        4,
        `the \`template-url\` ${of}`,
      ),
      refused(
        "output-folder",
        withDependency({ "output-folder": value }),
        5,
        `the \`output-folder\` ${of}`,
      ),
      refused("skip", withDependency({ skip: value }), 6, `the \`skip\` ${of}`),
      refused(
        "for_each item",
        withDependency({ for_each: `[${value}]` }),
        6,
        `each item of the \`for_each\` ${of}`,
      ),
      refused(
        "for_each_reference",
        withDependency({ for_each_reference: value }),
        6,
        `the \`for_each_reference\` ${of}`,
      ),
      refused(
        "var_files item",
        withDependency({ var_files: `[${value}]` }),
        6,
        `each item of the \`var_files\` ${of}`,
      ),
    ]
  },
)

const UNQUOTED_IN_SKIP_FILES: ReadonlyArray<ConfigCase> = ["2001-12-14", "1_000"].flatMap(
  (value): ReadonlyArray<ConfigCase> =>
    [
      ["path", [`  - path: ${value}`], 3],
      ["not_path", [`  - not_path: ${value}`], 3],
      ["if", ["  - path: a.txt", `    if: ${value}`], 4],
    ].map((entry) => {
      const [key, lines, line] = entry as [string, ReadonlyArray<string>, number]
      return {
        label: `${key}: ${value}`,
        config: skipping(...lines),
        valid: false,
        at: [line, notText(`the \`${key}\` of a \`skip_files\` entry`, value)],
      }
    }),
)

const SKIP_FILES: ReadonlyArray<ConfigCase> = [
  { label: "a path", config: skipping("  - path: a.txt"), valid: true },
  { label: "a not_path", config: skipping("  - not_path: out.txt"), valid: true },
  {
    label: 'a path and an if: "true"',
    config: skipping("  - path: a.txt", '    if: "true"'),
    valid: true,
  },
  {
    label: "an empty path and a not_path",
    config: skipping('  - path: ""', "    not_path: out.txt"),
    valid: true,
  },
  { label: "skip_files with no value", config: ["variables: []", "skip_files:"], valid: true },
  {
    label: "a path and a not_path",
    config: skipping("  - path: a.txt", "    not_path: b.txt"),
    valid: false,
    at: [3, "each entry in `skip_files` takes a `path` or a `not_path`, not both: use two entries"],
  },
  {
    label: "an empty entry",
    config: skipping("  - {}"),
    valid: false,
    at: [3, "each entry in `skip_files` needs a `path` or a `not_path`, its text"],
  },
  {
    label: "an empty path alone",
    config: skipping('  - path: ""'),
    valid: false,
    at: [3, "each entry in `skip_files` needs a `path` or a `not_path`, its text"],
  },
  {
    label: "path: 7",
    config: skipping("  - path: 7"),
    valid: false,
    at: [3, 'the `path` of a `skip_files` entry must be text, not `7`: write it in quotes, as "7"'],
  },
  {
    label: "if: true",
    config: skipping("  - path: a.txt", "    if: true"),
    valid: false,
    at: [
      4,
      'the `if` of a `skip_files` entry must be text, not `true`: write it in quotes, as "true"',
    ],
  },
  {
    label: "an entry that is no map",
    config: skipping("  - a.txt"),
    valid: false,
    at: [3, "each entry in `skip_files` needs a `path` or a `not_path`"],
  },
  {
    label: "skip_files: a.txt",
    config: ["variables: []", "skip_files: a.txt"],
    valid: false,
    at: [2, "`skip_files` must be a list of entries, each with a `path` or a `not_path`"],
  },
]

describe.each([
  ["a boilerplate.yml dependency's settings", [...DEPENDENCIES, ...UNQUOTED_IN_DEPENDENCIES]],
  ["a boilerplate.yml skip_files entry", [...SKIP_FILES, ...UNQUOTED_IN_SKIP_FILES]],
  ["a list or a map used as a key", MAPS_AS_KEYS],
] as const)("%s", (_, cases) => {
  for (const { label, config, valid, at } of cases)
    it(`${label}: the CLI and the render check each ${verdictOf(valid)}`, async () => {
      const dir = template({
        "boilerplate.yml": [...config, ""].join("\n"),
        "out.txt": "out\n",
        "a.txt": "a\n",
        "dep/boilerplate.yml": "variables: []\n",
        "dep/out.txt": "dep\n",
      })
      const message = await checked(dir)
      expect({ cli: rendered(dir), check: message === undefined }).toEqual({
        cli: valid,
        check: valid,
      })
      if (at === undefined) return
      const [line, says] = at
      expect(message).toContain(`isn't valid at line ${line}: `)
      expect(message).toContain(says)
    })
})

// The Template block rewrites these in its own boilerplate.yml, and in no
// dependency's, before Boilerplate renders (boilerplateOptionsConfig).
describe("an enum's options as only Runbooks writes them, in a template's own config", () => {
  const OWN_FORMS = [
    ["from a block's output", '  options: "{{ fromJson .outputs.pick.choices }}"'],
    ["as values with labels", "  options: [{value: a, label: A}, {value: b, label: B}]"],
  ] as const

  for (const [label, line] of OWN_FORMS)
    it(`${label}: the render check and the form take it`, async () => {
      const lines = ["- name: Value", "  type: enum", line, "  default: a"]
      expect(await checked(PLACES["its own config"](lines))).toBeUndefined()
      const config = ["variables:", ...lines.map((at) => `  ${at}`), ""].join("\n")
      expect(Result.isSuccess(readBoilerplateFile("boilerplate.yml", config))).toBe(true)
    })
})

describe("an enum's options from a block's output, in a dependency, which nothing rewrites", () => {
  const LINES = [
    "- name: Value",
    "  type: enum",
    '  options: "{{ fromJson .outputs.pick.choices }}"',
    "  default: a",
  ]

  for (const [place, line, file] of [
    ["a dependency's config", 4, "dep/boilerplate.yml"],
    ["a dependency entry's variables", 9, "boilerplate.yml"],
  ] as const)
    it(`in ${place}: the CLI and the render check each refuse it, at the options line`, async () => {
      const dir = PLACES[place](LINES)
      const message = await checked(dir)
      expect({ cli: rendered(dir), check: message === undefined }).toEqual({
        cli: false,
        check: false,
      })
      expect(message).toContain(`${path.join(dir, file)} isn't valid at line ${line}: `)
      expect(message).toContain("`options`")
    })
})

// Boilerplate reads a dependency's own config as it reads any, and an
// entry's variables only for their values.
describe("a variable's settings Boilerplate reads differently in a dependency's config and in an entry's variables", () => {
  const CASES = [
    {
      label: "an enum's options with labels",
      lines: ["- name: Value", "  type: enum", "  options: [{value: a, label: A}]", "  default: a"],
      config: false,
      entry: true,
    },
    {
      label: 'validations: "required"',
      lines: ["- name: Value", '  validations: "required"', "  default: x"],
      config: false,
      entry: false,
    },
    {
      label: "validations: [required]",
      lines: ["- name: Value", "  validations: [required]", "  default: x"],
      config: true,
      entry: true,
    },
    {
      label: "an enum's options: []",
      lines: ["- name: Value", "  type: enum", "  options: []", "  default: a"],
      config: false,
      entry: true,
    },
  ] as const

  for (const { label, lines, config, entry } of CASES)
    for (const [place, valid] of [
      ["a dependency's config", config],
      ["a dependency entry's variables", entry],
    ] as const)
      it(`${label} in ${place}: the CLI and the render check each ${verdictOf(valid)}`, async () => {
        const dir = PLACES[place](lines)
        expect({ cli: rendered(dir), check: (await checked(dir)) === undefined }).toEqual({
          cli: valid,
          check: valid,
        })
      })
})

const OPTIONS = [
  ["[010, 020]", ["8", "16"], "10"],
  ["[1_0, 0b11]", ["10", "3"], "1_0"],
  ["[0x1F, 0o17]", ["31", "15"], "0x1F"],
  ["[0X1F, -010]", ["31", "-8"], "-10"],
  ["[1_000.5, 1e3]", ["1000.5", "1000"], "1_000.5"],
  ["[1e400, 9007199254740993]", ["1e400", "9007199254740993"], "9007199254740992"],
] as const

describe("an enum's unquoted options, as the form offers them", () => {
  const LABELLED = [
    "- name: L",
    "  type: enum",
    "  options: [{value: a, label: A}]",
    "  default: a",
  ]

  for (const [written, offered, refused] of OPTIONS)
    for (const rewritten of [false, true])
      it(`${written}${rewritten ? ", in a file Runbooks rewrites" : ""}: the form offers what the CLI takes`, () => {
        const config = [
          "variables:",
          "  - name: Value",
          "    type: enum",
          `    options: ${written}`,
          ...(rewritten ? LABELLED.map((line) => `  ${line}`) : []),
          "",
        ].join("\n")
        const [field] = Result.getOrThrow(readBoilerplateFile("boilerplate.yml", config)).spec
          .fields
        expect(field).toHaveProperty("options.values", offered)
        const dir = template({
          "boilerplate.yml": rewritten ? (boilerplateOptionsConfig(config) ?? "") : config,
          "out.txt": "{{ .Value }}",
        })
        const takes = (value: string) => rendered(dir, [`Value=${JSON.stringify(value)}`])
        expect([...offered, refused].map(takes)).toEqual([...offered.map(() => true), false])
      })
})

const LARGE = [
  "9007199254740991",
  "9007199254740992",
  "9007199254740993",
  "10000000000000000",
].flatMap((number) => [number, `-${number}`])

const DEFAULTS = [
  [undefined, "1_0", "10"],
  [undefined, "010", "8"],
  ["string", "1_000.5", "1000.5"],
  ["string", "1e400", "1e400"],
  ["string", "1000000.0", "1000000"],
  ["string", "12345678901", "12345678901"],
  ["string", "1.10", "1.1"],
  ["int", "010", "8"],
  ...[undefined, "int"].flatMap((type) => LARGE.map((number) => [type, number, number] as const)),
  ["list", "[10000000000000000, 9007199254740992]", "[10000000000000000 9007199254740992]"],
  [
    "map",
    "{a: 10000000000000000, b: 9007199254740992}",
    "map[a:10000000000000000 b:9007199254740992]",
  ],
  [undefined, "4611686018427387904", "4611686018427387904"],
  ["float", "1_000.5", "1000.5"],
  ["list", "[010, 1_0]", "[8 10]"],
  ["map", "{a: 010, b: 1_0}", "map[a:8 b:10]"],
] as const

const asGoPrints = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(asGoPrints).join(" ")}]`
  if (typeof value !== "object" || value === null) return String(value)
  const entries = Object.entries(value).map(([key, item]) => `${key}:${asGoPrints(item)}`)
  return `map[${entries.join(" ")}]`
}

const startOf = (config: string) => {
  const [field] = Result.getOrThrow(readBoilerplateFile("boilerplate.yml", config)).spec.fields
  return field?.default
}

const printed = (config: string, vars: ReadonlyArray<string> = []) => {
  const dir = template({ "boilerplate.yml": config, "out.txt": "{{ .Value }}" })
  if (!rendered(dir, vars)) return undefined
  return readFileSync(path.join(folder, `cli-${path.basename(dir)}`, "out.txt"), "utf8")
}

describe("an unquoted default, as the form starts with it", () => {
  const LABELLED = [
    "- name: L",
    "  type: enum",
    "  options: [{value: a, label: A}]",
    "  default: a",
  ]

  const configOf = (lines: ReadonlyArray<string>, rewritten: boolean) => {
    const config = [
      "variables:",
      ...["- name: Value", ...lines, ...(rewritten ? LABELLED : [])].map((line) => `  ${line}`),
      "",
    ].join("\n")
    return { config, read: rewritten ? (boilerplateOptionsConfig(config) ?? "") : config }
  }

  for (const rewritten of [false, true]) {
    const where = rewritten ? ", in a file Runbooks rewrites" : ""

    for (const [type, written, text] of DEFAULTS)
      it(`${type ?? "no type"} ${written}${where}: the CLI renders what the form shows`, () => {
        const { config, read } = configOf(
          [...(type === undefined ? [] : [`  type: ${type}`]), `  default: ${written}`],
          rewritten,
        )
        const start = startOf(config)
        expect([
          typeof start === "object" ? asGoPrints(start) : String(start),
          printed(read),
        ]).toEqual([text, text])
      })

    it(`an enum's 010 among [010, 020]${where}: the form starts with an option the CLI takes`, () => {
      const { config, read } = configOf(
        ["  type: enum", "  options: [010, 020]", "  default: 010"],
        rewritten,
      )
      expect(startOf(config)).toBe("8")
      expect([printed(read), printed(read, ['Value="8"'])]).toEqual([undefined, "8"])
    })
  }

  for (const written of ["10000000000000000", "1_000_000_000_000_000_000", "-0x2386f26fc10000"])
    it(`int ${written}: starts the field with a number, which Boilerplate reads as the same`, () => {
      const { config } = configOf(["  type: int", `  default: ${written}`], false)
      const start = startOf(config)
      expect(typeof start).toBe("number")
      expect(Number(printed(config))).toBe(Number(start))
    })

  it("warns of each number too big for JavaScript that a text field doesn't show as written", () => {
    const { config } = configOf(["  default: 0x1234567890abcdef"], false)
    expect(startOf(config)).toBe(printed(config))
    const { warnings } = Result.getOrThrow(readBoilerplateFile("boilerplate.yml", config))
    expect(warnings.map(({ line, code }) => [line, code])).toEqual([[3, "numberDefault"]])
    const asWritten = configOf(["  default: 9007199254740993"], false).config
    expect(Result.getOrThrow(readBoilerplateFile("boilerplate.yml", asWritten)).warnings).toEqual(
      [],
    )
  })

  const start = (...lines: ReadonlyArray<string>) => startOf(configOf(lines, false).config)

  it("starts with a large whole number's text where text is held and a number would change it, else with the number", () => {
    for (const written of LARGE) {
      const number = Number(written)
      const text = written.endsWith("9007199254740993") ? written : number
      expect(start(`  default: ${written}`)).toBe(String(text))
      expect(start("  type: int", `  default: ${written}`)).toBe(text)
      expect(
        start("  type: list", `  x-options: ["${written}"]`, `  default: [${written}]`),
      ).toEqual([String(text)])
      expect(start("  type: float", `  default: ${written}`)).toBe(number)
      expect(start("  type: list", `  default: [${written}]`)).toEqual([number])
      expect(start("  type: map", `  default: {a: ${written}}`)).toEqual({ a: number })
    }
  })

  it("keeps the digits of a large whole number that is a map's key or is written in quotes", () => {
    const written = "9007199254740993"
    expect(start("  type: map", `  default: {${written}: ${written}}`)).toEqual({
      [written]: Number(written),
    })
    expect(start("  type: list", `  default: ["${written}"]`)).toEqual([written])
    expect(start("  type: map", `  default: {a: "${written}"}`)).toEqual({ a: written })
  })

  for (const written of ["10000000000000000", "9007199254740993", "9223372036854775807"])
    for (const [type, held, compared] of [
      ["map", `{a: ${written}}`, "{{ gt .Value.a 5 }}"],
      ["list", `[${written}]`, "{{ range .Value }}{{ gt . 5 }}{{ end }}"],
    ] as const)
      it(`${type} ${held}: a template compares what the form starts with as a number`, () => {
        const { config } = configOf([`  type: ${type}`, `  default: ${held}`], false)
        const dir = template({ "boilerplate.yml": config, "out.txt": compared })
        expect(rendered(dir, [`Value=${JSON.stringify(startOf(config))}`])).toBe(true)
        expect(
          readFileSync(path.join(folder, `cli-${path.basename(dir)}`, "out.txt"), "utf8"),
        ).toBe("true")
      })

  for (const written of LARGE)
    it(`float ${written}: the CLI refuses the whole number`, () => {
      const { config } = configOf(["  type: float", `  default: ${written}`], false)
      expect(printed(config)).toBeUndefined()
    })
})

const UNQUOTED_ACTIONS = [
  "{{ .N }}",
  "{{ .N | default 'x' }}",
  '{{ .N | default "x" }}',
  `{{ .N | replaceAll "b" "it's" }}`,
  '{{ regexReplaceAll "\\\\d" .N "" }}',
  '{{ eq .N "a: b" }}',
]

describe("the copy an error gives of a `{{ }}` with no quotes", () => {
  for (const action of UNQUOTED_ACTIONS)
    it(`${action}: put in its place, it loads and renders what the action does`, () => {
      const configWith = (line: string) =>
        `variables:\n  - name: Value\n    ${line}\n  - name: N\n    default: abc\n`
      const refused = readBoilerplateFile("boilerplate.yml", configWith(`default: ${action}`))
      const message = Result.isFailure(refused) ? refused.failure[0].message : ""
      const config = configWith(/, as `(default: .*)`\.$/.exec(message)?.[1] ?? "")
      expect(startOf(config)).toBe(action)
      const dir = template({ "boilerplate.yml": config, "out.txt": `{{ .Value }}\n${action}` })
      expect(rendered(dir)).toBe(true)
      const [value, direct] = readFileSync(
        path.join(folder, `cli-${path.basename(dir)}`, "out.txt"),
        "utf8",
      ).split("\n")
      expect(value).toBe(direct)
    })
})

const AS_GO_YAML_READS = [
  [
    "a ] at the first column",
    ["- name: Value", "  type: list", "  default: [", "    a, b", "]"],
    "[a b]",
  ],
  ["a --- at the end", ["- name: Value", "  default: a", "---"], "a"],
] as const

describe("a boilerplate.yml that go-yaml reads and yaml alone doesn't", () => {
  const LABELLED = [
    "  - name: L",
    "    type: enum",
    "    options: [{value: a, label: A}]",
    "    default: a",
  ]

  for (const [label, lines, text] of AS_GO_YAML_READS)
    for (const rewritten of [false, true])
      it(`${label}${rewritten ? ", in a file Runbooks rewrites" : ""}: the CLI renders what the form shows`, () => {
        const config = [
          "variables:",
          ...(rewritten ? LABELLED : []),
          ...lines.map((line) => (line === "]" || line === "---" ? line : `  ${line}`)),
          "",
        ].join("\n")
        const fields = Result.getOrThrow(readBoilerplateFile("boilerplate.yml", config)).spec.fields
        const start = fields.find((field) => field.name === "Value")?.default
        expect([
          asGoPrints(start),
          printed(rewritten ? (boilerplateOptionsConfig(config) ?? "") : config),
        ]).toEqual([text, text])
      })
})
