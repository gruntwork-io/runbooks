import { describe, expect, it } from "bun:test"
import { Result } from "effect"
import { readBoilerplateConfig } from "./config.ts"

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
