import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { boilerplateOptionsConfig } from "./boilerplateOptions.ts"
import { readBoilerplateConfig, readConfigFile } from "./config.ts"
import { readBoilerplateFile } from "./formSpec.ts"
import { parseForGoYaml } from "./goYaml.ts"

const listed = (data: unknown, of: "template" | "dependency") => {
  const read = readBoilerplateConfig(data, of)
  return Result.isFailure(read)
    ? read.failure.map(({ path, message }) => [path.join("."), message] as const)
    : []
}

const dependency = (settings: Record<string, unknown>) => ({
  name: "a",
  "template-url": "./a",
  "output-folder": "o",
  ...settings,
})

const NO_OUTPUT = 'the dependency "a" needs an `output-folder`, its text'

const CASES: ReadonlyArray<readonly [string, unknown, ReadonlyArray<readonly [string, string]>]> = [
  [
    "a dependency with no output-folder",
    { dependencies: [{ name: "a", "template-url": "./a" }] },
    [["dependencies.0", NO_OUTPUT]],
  ],
  [
    "a dependency with no output-folder, beside a variable whose name is no text",
    { variables: [{ name: 7 }], dependencies: [{ name: "a", "template-url": "./a" }] },
    [
      [
        "variables.0.name",
        'the `name` of a variable must be text, not `7`: write it in quotes, as "7"',
      ],
      ["dependencies.0", NO_OUTPUT],
    ],
  ],
  [
    "a skip that is no text",
    { dependencies: [dependency({ skip: true })] },
    [
      [
        "dependencies.0.skip",
        'the `skip` of the dependency "a" must be text, not `true`: write it in quotes, as "true"',
      ],
    ],
  ],
  [
    "two dependencies of one name",
    { dependencies: [dependency({}), dependency({ "output-folder": "p" })] },
    [
      [
        "dependencies.1.name",
        'two dependencies are named "a": each dependency needs a name of its own',
      ],
    ],
  ],
  [
    "two dependencies of one name, before a skip_files entry with no path",
    {
      skip_files: [{ if: true }],
      dependencies: [dependency({}), dependency({ "output-folder": "p" })],
    },
    [
      [
        "dependencies.1.name",
        'two dependencies are named "a": each dependency needs a name of its own',
      ],
      [
        "skip_files.0.if",
        'the `if` of a `skip_files` entry must be text, not `true`: write it in quotes, as "true"',
      ],
      ["skip_files.0", "each entry in `skip_files` needs a `path` or a `not_path`, its text"],
    ],
  ],
  [
    "a dependency entry that is a list",
    { dependencies: [["a"]] },
    [
      [
        "dependencies.0",
        "each dependency in `dependencies` needs a `name`, a `template-url` and an `output-folder`",
      ],
    ],
  ],
  [
    "skip_files entries with two problems each",
    { skip_files: [{ path: 7, not_path: "x" }, { if: true }] },
    [
      [
        "skip_files.0.path",
        'the `path` of a `skip_files` entry must be text, not `7`: write it in quotes, as "7"',
      ],
      [
        "skip_files.0",
        "each entry in `skip_files` takes a `path` or a `not_path`, not both: use two entries",
      ],
      [
        "skip_files.1.if",
        'the `if` of a `skip_files` entry must be text, not `true`: write it in quotes, as "true"',
      ],
      ["skip_files.1", "each entry in `skip_files` needs a `path` or a `not_path`, its text"],
    ],
  ],
]

describe("a boilerplate config's problems", () => {
  for (const of of ["template", "dependency"] as const)
    it.each(CASES)(`lists each once, read as a ${of}'s config: %s`, (_, data, problems) => {
      expect(listed(data, of)).toEqual([...problems])
    })
})

describe("an unquoted value in a boilerplate.yml", () => {
  it("is quoted back cut when it is long", () => {
    const digits = `1.${"1234567890".repeat(500)}`
    const read = readConfigFile(`variables:\n  - name: ${digits}\n`)
    const message = Result.isFailure(read) ? read.failure[0].message : ""
    expect(message).toContain(`${digits.slice(0, 60)}…`)
    expect(message).not.toContain(digits.slice(0, 61))
    expect(message.length).toBeLessThan(2_000)
  })

  // Too large for any number go-yaml has, so it stays text.
  it("is text when it is a whole number of 5,000 digits", () => {
    expect(Result.isSuccess(readConfigFile(`variables:\n  - name: ${"1".repeat(5_000)}\n`))).toBe(
      true,
    )
  })

  it("that Boilerplate takes leaves an enum's options from an output to be rewritten", () => {
    const rewritten = boilerplateOptionsConfig(
      'variables:\n  - name: A\n    type: enum\n    order: 1_0\n    options: "{{ fromJson .outputs.a.b }}"\n',
    )
    expect(rewritten).toContain("type: string")
    expect(rewritten).not.toContain("options")
  })
})

describe("an enum's options as Boilerplate reads them", () => {
  it("reads each unquoted value, in lists, in maps and in their keys", () => {
    const read = readConfigFile(
      [
        "variables:",
        "  - name: A",
        "    type: enum",
        "    options:",
        '      - [010, "010", 1_000.5, 1e400, 2001-12-14, .inf]',
        "      - { 0b11: { k: 0x1F }, 1_0: 09 }",
      ].join("\n"),
    )
    expect(Result.getOrThrow(read).variables?.[0]).toHaveProperty("options", [
      [8, "010", 1000.5, "1e400", "2001-12-14", Infinity],
      { 3: { k: 31 }, 10: 9 },
    ])
  })
})

describe("a default as Boilerplate reads it", () => {
  it("is read as an option is, in the config's variables and in a dependency's", () => {
    const read = readConfigFile(
      [
        "variables:",
        "  - { name: A, default: 1_0 }",
        "dependencies:",
        "  - name: d",
        "    template-url: ./d",
        "    output-folder: ./o",
        "    variables:",
        "      - { name: B, type: map, default: { 1_0: [010, 2001-12-14] } }",
      ].join("\n"),
    )
    const config = Result.getOrThrow(read)
    expect(config.variables?.[0]).toHaveProperty("default", 10)
    expect(config.dependencies?.[0]?.variables?.[0]).toHaveProperty("default", {
      10: [8, "2001-12-14"],
    })
  })
})

const valuesOf = (text: string) => {
  const read = readConfigFile(text)
  if (Result.isFailure(read)) return read.failure.map(({ line, message }) => `${line}: ${message}`)
  const { variables = [], dependencies = [] } = read.success
  return [
    ...(variables ?? []).map((entry) => [entry.name, entry.default]),
    ...(dependencies ?? []).map((entry) => [entry.name, entry["output-folder"]]),
  ]
}

it("keeps the digits of a whole number too large to hold exactly, but in a variable that holds numbers", () => {
  const large = "default: 9007199254740993"
  const text = `variables:\n  - {name: S, ${large}}\n  - {name: F, type: float, ${large}}\n`
  expect(valuesOf(text)).toEqual([
    ["S", "9007199254740993"],
    ["F", 9007199254740992],
  ])
})

const VARIABLE = "variables:\n  - name: V\n    default: a\n"
const LIST = "variables:\n  - name: V\n    type: list\n    default: "
const MAP = "variables:\n  - name: V\n    type: map\n    default: "
const PARTS = "template-url: ./parts, output-folder:"
const A = [["V", "a"]]

describe("a bracket at the first column of a boilerplate.yml", () => {
  it.each([
    ["}] after dependencies", `dependencies: [{\n  name: d, ${PARTS} ./o\n}]\n`, [["d", "./o"]]],
    [
      "} and ] on lines of their own",
      `dependencies: [\n  {\n    name: d, ${PARTS} ./o\n}\n]\n`,
      [["d", "./o"]],
    ],
    [
      "}, between two entries",
      `dependencies: [{\n  name: d, ${PARTS} ./o\n},\n  {name: e, ${PARTS} ./p}]\n`,
      [
        ["d", "./o"],
        ["e", "./p"],
      ],
    ],
    ["}] after variables", "variables: [{\n  name: V,\n  default: a\n}]\n", A],
    ["a comment after }]", "variables: [{\n  name: V, default: a\n}] # ]\n", A],
    ["a tab between } and ]", "variables: [{\n  name: V, default: a\n}\t]\n", A],
    ["CRLF line ends", `dependencies: [{\r\n  name: d, ${PARTS} ./o\r\n}]\r\n`, [["d", "./o"]]],
    ["a list in a block map", `${LIST}[\n      a, b\n]\n`, [["V", ["a", "b"]]]],
    ["a map in a block map", `${MAP}{\n      k: v\n}\n`, [["V", { k: "v" }]]],
    [
      "a list three maps deep",
      `${MAP}\n      x:\n        y: [\n          a\n]\n`,
      [["V", { x: { y: ["a"] } }]],
    ],
    ["lists in a list", `${LIST}[[\n      a\n]\n]\n`, [["V", [["a"]]]]],
    ["}}] of maps in a list", `${LIST}[{a: {\n      b: c\n}}]\n`, [["V", [{ a: { b: "c" } }]]]],
    ["a list as an item of a block list", `${LIST}\n      - [\n          a\n]\n`, [["V", [["a"]]]]],
    ["a text over two lines before ]", `${LIST}[a\n      b\n]\n`, [["V", ["a b"]]]],
    [
      "beside a block text that holds brackets",
      "variables: [{name: V, default: a\n}]\nx: |\n  {\n  }\n",
      A,
    ],
  ])("is read: %s", (_, text, values) => {
    expect(valuesOf(text)).toEqual(values)
  })

  it.each([
    ["a ] that closes nothing", `${VARIABLE}]\n`],
    ["a ] under a text", "variables:\n  - name: V\n    default: a\n]\n"],
    ["a ] too many", "variables: [\n  {name: V}\n]\n]\n"],
    ["a } for a [", "variables: [\n  {name: V}\n}\n"],
    ["a list left open", "variables: [{\n  name: V\n}\n"],
    ["a ] under a block text", "variables:\n  - name: V\n    default: |\n      a\n]\n"],
    ["a ] in a quoted text over two lines", `${VARIABLE.replace("a\n", '"a\n]\n      b"\n')}`],
    ["a ] that makes the list a key", `${LIST}[\n      a\n]: b\n`],
    ["a text at the first column", "variables: [\n{name: V}\n]\n"],
    ["a ] under a text, beside a list closed at the first column", `x: [\n  a\n]\ny: b\n]\n`],
  ])("is refused: %s", (_, text) => {
    expect(Result.isFailure(readConfigFile(text))).toBe(true)
  })
})

describe("text beside a bracket at the first column", () => {
  it("keeps a ] in a block text", () => {
    const list = "  - name: L\n    type: list\n    default: [\n      y\n]\n"
    const text = `${VARIABLE.replace("a\n", "|\n      a\n      ]\n")}${list}`
    expect(valuesOf(text)).toEqual([
      ["V", "a\n]\n"],
      ["L", ["y"]],
    ])
  })

  it.each([
    ["a byte order mark in a comment", "variables: [{name: V\n}]\n# \uFEFF\n", [3, 3]],
    ["U+2028 after a last ---", `${VARIABLE}---\n# \u2028\n`, [5, 3]],
  ])("places %s where it is written", (_, text, place) => {
    const read = readConfigFile(text)
    expect(Result.isFailure(read) && [read.failure[0].line, read.failure[0].column]).toEqual(place)
  })

  it("places the warning of a number default where it is written", () => {
    const text = `${LIST}[\n      x\n]\n  - name: W\n    default: 1_000\n`
    const { warnings } = Result.getOrThrow(readBoilerplateFile("boilerplate.yml", text))
    expect(warnings).toMatchObject([{ line: 8, column: 5, code: "numberDefault" }])
    expect(warnings[0]?.message).toContain("is written `1_000`")
  })

  it("places the warning of a number in a map's or a tuple's default where it is written", () => {
    const map = `${MAP}{\n      prod: {\n        id: 1_000\n}\n}\n    x-schema: { id: string }\n`
    const tuple =
      '  - name: L\n    type: list\n    x-schema: { "0": string }\n    default: [\n      1_0\n]\n'
    const { warnings } = Result.getOrThrow(readBoilerplateFile("boilerplate.yml", map + tuple))
    expect(warnings).toMatchObject([
      { line: 6, column: 9, code: "numberDefault" },
      { line: 14, column: 7, code: "numberDefault" },
    ])
  })
})

describe("the markers cut from the end of a boilerplate.yml", () => {
  const many = "---\n".repeat(80_000)

  it.each([
    ["", ""],
    ["a\n", "a\n"],
    ["a\n---", "a\n"],
    ["a\n---\n\n# c\n  \n", "a\n"],
    ["a\n# c\n---\n", "a\n# c\n"],
    ["---\na\n---\n...\n", "---\na\n"],
    ["a\n...\n", "a\n...\n"],
    ["a\n---x\n", "a\n---x\n"],
    ["a\n--- #\r\n", "a\n"],
    ["a\r---\n", "a\r"],
    ["a\u2028---\u2028---\n", "a\u2028---\u2028"],
    ["a --- \n---\n", "a --- \n"],
    ["a\n---\nb\n---\n", "a\n---\nb\n"],
    ["a\n---\n\t\n", "a\n---\n\t\n"],
    ["a\n---\n...x\n", "a\n---\n...x\n"],
    ["a\n---\n# \u0001\n", "a\n---\n# \u0001\n"],
    [`${many}a`, `${many}a`],
    [`a\n${many}`, "a\n"],
  ])("leaves %#", (text, left) => {
    expect(parseForGoYaml(text).text).toBe(left)
  })
})

describe("a --- that ends a boilerplate.yml", () => {
  it.each([
    ["bare", "---\n"],
    ["with no line end", "---"],
    ["with spaces and a tab", "--- \t\n"],
    ["with a comment", "--- # c\n"],
    ["with empty lines after it", "---\n\n   \n"],
    ["with CRLF line ends", "---\r\n"],
    ["with a comment in the next line", "---\n  # c"],
    ["twice", "---\n---\n"],
    ["before ...", "---\n... # c\n"],
    ["after ...", "...\n---\n"],
  ])("is read: %s", (_, end) => {
    expect(valuesOf(VARIABLE + end)).toEqual(A)
  })

  it.each([
    [
      "a block text",
      "variables:\n  - name: V\n    default: |+\n      a\n\n---\n",
      [["V", "a\n\n"]],
    ],
    ["a list in [ ]", "variables: [{name: V, default: a}]\n---\n", A],
    ["a --- that starts the file", `---\n${VARIABLE}---\n`, A],
    ["nothing but another ---", "---\n---\n", []],
  ])("is read after %s", (_, text, values) => {
    expect(valuesOf(text)).toEqual(values)
  })

  it.each([
    ["a second document", `${VARIABLE}---\nvariables: []\n`],
    ["a second document of null", `${VARIABLE}---\nnull\n`],
    ["a value after ---", `${VARIABLE}--- x\n`],
    ["an empty first document", `---\n---\n${VARIABLE}`],
    ["a text after ...", `${VARIABLE}...\nx: 1\n`],
    ["a line a tab indents", `${VARIABLE}---\n\t# c\n`],
    ["a control character in a comment", `${VARIABLE}--- # \u0001\n`],
    ["U+FFFF in a comment", `${VARIABLE}---\n# \uffff\n`],
    ["a quote left open before it", 'variables:\n  - name: V\n    default: "a\n---\n'],
    ["a list left open before it", "variables: [{name: V}\n---\n"],
  ])("is refused with %s", (_, text) => {
    expect(Result.isFailure(readConfigFile(text))).toBe(true)
  })
})
