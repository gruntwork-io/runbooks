import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { boilerplateOptionsConfig } from "./boilerplateOptions.ts"
import { readBoilerplateConfig, readConfigFile } from "./config.ts"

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
