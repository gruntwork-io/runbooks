import { describe, expect, it } from "bun:test"
import { Result, Schema, SchemaIssue } from "effect"
import {
  checkCommands,
  DEFAULT_VERSION_ARGS,
  listTexts,
  textKey,
  ToolList,
  ToolListYaml,
  toolOutputKey,
  toolOutputs,
  versionCommand,
  writtenVersion,
} from "./toolList.ts"

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

function read(data: unknown): ToolList {
  const decoded = Schema.decodeUnknownResult(ToolListYaml)(data, { errors: "all" })
  if (Result.isFailure(decoded)) throw new Error(String(decoded.failure))
  return decoded.success
}

function problems(data: unknown): ReadonlyArray<readonly [string, string]> {
  const decoded = Schema.decodeUnknownResult(ToolListYaml)(data, { errors: "all" })
  if (Result.isSuccess(decoded)) throw new Error("expected the tool list to be refused")
  return formatIssue(decoded.failure.issue).issues.map(({ path, message }) => [
    (path ?? [])
      .map((segment) => String(typeof segment === "object" ? segment.key : segment))
      .join("."),
    message,
  ])
}

describe("a tool list", () => {
  it("reads a bare name as a required tool whose version it doesn't read", () => {
    expect(read({ tools: ["git"] })).toEqual({
      requirements: [{ _tag: "Tool", tool: { name: "git", optional: false } }],
    })
  })

  it("reads every field of a tool", () => {
    const list = read({
      tools: [
        {
          name: "kubectl",
          description: "Talks to the cluster.",
          version: ">= 1.28",
          versionArgs: ["version", "--client"],
          install: "Run `brew install kubectl`.",
          optional: true,
        },
      ],
    })
    expect<unknown>(list.requirements).toEqual([
      {
        _tag: "Tool",
        tool: {
          name: "kubectl",
          description: "Talks to the cluster.",
          version: ">= 1.28",
          versionArgs: ["version", "--client"],
          install: "Run `brew install kubectl`.",
          optional: true,
        },
      },
    ])
  })

  it("reads a version with --version when it gives no versionArgs, and splits versionArgs written as one string", () => {
    const list = read({
      tools: [
        { name: "tofu", version: "~> 1.8" },
        { name: "kubectl", versionArgs: "version  --client" },
      ],
    })
    expect<unknown>(
      list.requirements.map((r) => (r._tag === "Tool" ? r.tool.versionArgs : [])),
    ).toEqual([DEFAULT_VERSION_ARGS, ["version", "--client"]])
  })

  it("reads an anyOf list as one requirement, whose tools take its optional", () => {
    const list = read({
      tools: [
        "git",
        {
          anyOf: ["gh", { name: "glab", install: "brew install glab" }],
          optional: true,
          description: "Opens the pull request.",
        },
      ],
    })
    expect(list.requirements[1]).toEqual({
      _tag: "AnyOf",
      tools: [
        { name: "gh", optional: true },
        { name: "glab", install: "brew install glab", optional: true },
      ],
      description: "Opens the pull request.",
      optional: true,
    })
  })

  it("keeps a template in versionArgs that reads no value, which is the tool's own", () => {
    const list = read({
      tools: [{ name: "docker", versionArgs: ["version", "--format", "{{ .Client.Version }}"] }],
    })
    expect<unknown>(list.requirements).toEqual([
      {
        _tag: "Tool",
        tool: {
          name: "docker",
          versionArgs: ["version", "--format", "{{ .Client.Version }}"],
          optional: false,
        },
      },
    ])
  })

  it("encodes to YAML that reads back to the same list", () => {
    const list = read({
      tools: [
        { name: "tofu", version: ">= 1.6", optional: true },
        "git",
        { anyOf: ["gh", { name: "glab", versionArgs: ["version"] }], description: "Either CLI." },
      ],
    })
    const written = Schema.encodeSync(ToolListYaml)(list)
    expect(read(written)).toEqual(list)
  })
})

describe("a version constraint as written out", () => {
  it.each([
    ["~> 1.6", ">= 1.6, < 2.0"],
    ["~> 1.6.2", ">= 1.6.2, < 1.7"],
    ["~> 1", ">= 1"],
    ["~>v1.8", ">= 1.8, < 2.0"],
    ["~> 1.6, != 1.7, ~> 2.3.0", ">= 1.6, < 2.0, != 1.7, >= 2.3.0, < 2.4"],
    [">= 1.6, < 2", ">= 1.6, < 2"],
  ])("writes %s as %s", (constraint, written) => {
    expect(writtenVersion(constraint)).toBe(written)
  })
})

describe("a tool list that cannot be read", () => {
  it("needs a non-empty `tools:` list and nothing else", () => {
    expect(problems("tools")).toEqual([["", "list the tools under a `tools:` key"]])
    expect(problems({ tools: [] })).toEqual([
      ["tools", "`tools:` must be a list with at least one tool"],
    ])
    expect(problems({ tools: ["git"], tool: ["gh"] })).toEqual([
      ["tool", 'unknown key "tool": the YAML has only a `tools:` list'],
    ])
  })

  it("says what is wrong with each tool, at its path, all at once", () => {
    const found = problems({
      tools: [
        "git",
        { name: "tofu", verison: ">= 1.6" },
        { description: "no name" },
        "../bin/tofu",
        { name: "gh", optional: "yes", install: 3 },
        42,
        ["gh"],
      ],
    })
    expect(found).toEqual([
      ["tools.1.verison", expect.stringContaining('"tofu" has an unknown key "verison"')],
      ["tools.2", "Tool 3 needs a `name`: the command to look for on PATH"],
      ["tools.3", expect.stringContaining('"../bin/tofu" isn\'t a command name')],
      ["tools.4.install", '"gh": `install` must be text'],
      ["tools.4.optional", '"gh": `optional` must be true or false'],
      ["tools.5", "Tool 6 must be a name, or a map with a `name`"],
      ["tools.6", "Tool 7 must be a name, or a map with a `name`"],
    ])
  })

  it("refuses an unquoted version, which YAML reads as a number, and a constraint it can't read", () => {
    expect(problems({ tools: [{ name: "tofu", version: 1.1 }] })).toEqual([
      ["tools.0.version", expect.stringContaining("quote the version")],
    ])
    expect(problems({ tools: [{ name: "tofu", version: ">= one" }] })).toEqual([
      ["tools.0.version", expect.stringContaining('">= one" isn\'t a version condition')],
    ])
  })

  it("refuses versionArgs that are no list of text, or that read a value, which would reach the tool as written", () => {
    expect(problems({ tools: [{ name: "kubectl", versionArgs: [1] }] })).toEqual([
      ["tools.0.versionArgs", expect.stringContaining("must be a list of arguments")],
    ])
    expect(
      problems({ tools: [{ name: "kubectl", versionArgs: ["--context", "{{ .inputs.ctx }}"] }] }),
    ).toEqual([
      [
        "tools.0.versionArgs",
        expect.stringContaining("a value they read would reach the tool as `{{ }}` text"),
      ],
    ])
  })

  it("refuses a versionArgs argument that reads a value through a pipe or a condition, as it does one that reads it alone", () => {
    for (const arg of [
      "{{ .inputs.ctx | upper }}",
      "{{ .outputs.cluster.name | quote }}",
      "{{ if .inputs.ctx }}x{{ end }}",
      '{{ if eq .inputs.ctx "a" }}--client{{ else }}--short{{ end }}',
      "--context={{ .inputs.ctx }}",
    ])
      expect(problems({ tools: [{ name: "kubectl", versionArgs: ["version", arg] }] })).toEqual([
        [
          "tools.0.versionArgs",
          expect.stringContaining("a value they read would reach the tool as `{{ }}` text"),
        ],
      ])
  })

  it("keeps a versionArgs argument whose `{{ }}` names no input or output, a pipe of the tool's own among them", () => {
    for (const arg of [
      "{{ .Client.Version | upper }}",
      "{{ range .Items }}x{{ end }}",
      "{{.Names}}",
    ]) {
      const list = read({ tools: [{ name: "docker", versionArgs: ["version", arg] }] })
      expect(list.requirements).toMatchObject([
        { tool: { name: "docker", versionArgs: ["version", arg] } },
      ])
    }
  })

  it("refuses a versionArgs argument the block can't show as it runs: a control or invisible character, or too long, naming it", () => {
    expect(
      problems({
        tools: [{ name: "kubectl", versionArgs: ["version", "--client\x01;touch x\x05"] }],
      }),
    ).toEqual([
      [
        "tools.0.versionArgs",
        `"kubectl": \`versionArgs\` argument 2, "--client<U+0001>;touch x<U+0005>", can't be shown in the command the block runs and gives to paste: it holds U+0001, a control or invisible character, which a terminal may run as a key when pasted or the window doesn't show`,
      ],
    ])
    expect(problems({ tools: [{ name: "kubectl", versionArgs: ["\u202eversion"] }] })).toEqual([
      ["tools.0.versionArgs", expect.stringContaining('argument 1, "<U+202E>version"')],
    ])
    expect(
      problems({ tools: [{ name: "bash", versionArgs: ["-c", `echo ${"x".repeat(5000)}`] }] }),
    ).toEqual([["tools.0.versionArgs", expect.stringContaining('argument 2, "echo xxx')]])
  })

  it("refuses a tool listed twice, and two tools whose outputs would have the same names", () => {
    expect(problems({ tools: ["git", "git"] })).toEqual([["tools", '"git" is listed twice']])
    expect(problems({ tools: ["docker-compose", "docker_compose"] })).toEqual([
      ["tools", expect.stringContaining("would publish the same outputs (docker_compose_path)")],
    ])
    expect(problems({ tools: ["gh", { anyOf: ["gh", "glab"] }] })).toEqual([
      ["tools", '"gh" is listed twice'],
    ])
  })

  it("needs an anyOf list of two or more tools, with only its own keys, none optional itself and none a list", () => {
    expect(problems({ tools: [{ anyOf: ["gh"] }] })).toEqual([
      ["tools.0.anyOf", expect.stringContaining("must be a list of two or more tools")],
    ])
    expect(
      problems({
        tools: [
          {
            name: "gh",
            anyOf: [{ name: "glab", optional: true }, { anyOf: ["a", "b"] }],
            version: ">= 2",
          },
        ],
      }),
    ).toEqual([
      ["tools.0", expect.stringContaining("has both a `name` and an `anyOf` list")],
      ["tools.0.name", expect.stringContaining('unknown key "name"')],
      ["tools.0.version", expect.stringContaining('unknown key "version"')],
      ["tools.0.anyOf.0.optional", expect.stringContaining("set `optional` on its `anyOf` list")],
      ["tools.0.anyOf.1", expect.stringContaining("They can't be nested")],
    ])
  })
})

describe("a tool list's schema, without the YAML reader", () => {
  const named = (name: string) => ({ name, optional: false })
  const one = (tool: object) => ({ requirements: [{ _tag: "Tool", tool }] })
  const decodes = (list: unknown) => Result.isSuccess(Schema.decodeUnknownResult(ToolList)(list))

  it.each([
    ["no requirement", { requirements: [] }],
    [
      "an anyOf list of one tool",
      { requirements: [{ _tag: "AnyOf", tools: [named("gh")], optional: false }] },
    ],
    ["a version and no version arguments", one({ ...named("tofu"), version: ">= 1.6" })],
  ])("refuses a list with %s", (_name, list) => {
    expect(decodes(list)).toBe(false)
  })

  it("takes the least of each: one requirement, two tools in an anyOf list, a version with its arguments", () => {
    expect(
      [
        one(named("git")),
        { requirements: [{ _tag: "AnyOf", tools: [named("gh"), named("glab")], optional: false }] },
        one({ ...named("tofu"), version: ">= 1.6", versionArgs: ["--version"] }),
      ].map(decodes),
    ).toEqual([true, true, true])
  })
})

describe("the markdown in a tool list", () => {
  it("is each tool's description and install hint, and an anyOf list's description, by its place in the list", () => {
    const list = read({
      tools: [
        { name: "git", install: "Run `brew install git`." },
        "jq",
        {
          anyOf: [
            { name: "gh", description: "**GitHub**" },
            { name: "glab", install: "[Get it](https://gitlab.com)" },
          ],
          description: "Opens the pull request.",
        },
        { name: "tofu", description: "Runs the plan.", install: "Use mise." },
      ],
    })
    expect(listTexts(list)).toEqual({
      "0.install": "Run `brew install git`.",
      "2.description": "Opens the pull request.",
      "2.0.description": "**GitHub**",
      "2.1.install": "[Get it](https://gitlab.com)",
      "3.description": "Runs the plan.",
      "3.install": "Use mise.",
    })
    expect(textKey([2, 1], "install")).toBe("2.1.install")
  })
})

describe("what a tool list declares and runs", () => {
  const list = read({
    tools: [
      "git",
      { name: "tofu", version: ">= 1.6" },
      { name: "session-manager-plugin" },
      { name: "7z", versionArgs: [] },
      { anyOf: [{ name: "kubectl", versionArgs: ["version", "--client"] }, "oc"] },
      { name: "bash", versionArgs: ["-c", "echo it's $HOME"] },
      { name: "docker", versionArgs: ["version", "--format", "{{ .Client.Version }}"] },
    ],
  })

  it("names each tool's outputs from its name, a version and an error only for a tool whose version it reads", () => {
    expect(toolOutputKey("session-manager-plugin")).toBe("session_manager_plugin")
    expect(toolOutputKey("7z")).toBe("_7z")
    expect(Object.keys(toolOutputs(list))).toEqual([
      "git_path",
      "tofu_path",
      "tofu_version",
      "tofu_error",
      "session_manager_plugin_path",
      "_7z_path",
      "_7z_version",
      "_7z_error",
      "kubectl_path",
      "kubectl_version",
      "kubectl_error",
      "oc_path",
      "bash_path",
      "bash_version",
      "bash_error",
      "docker_path",
      "docker_version",
      "docker_error",
    ])
    expect(Object.values(toolOutputs(list)).every(({ sensitive }) => !sensitive)).toBe(true)
  })

  it("says each version command as bash would need it typed, and checks the others with command -v, an anyOf list's on one line", () => {
    const tools = list.requirements.flatMap((r) => (r._tag === "Tool" ? [r.tool] : r.tools))
    expect(tools.map(versionCommand)).toEqual([
      undefined,
      "tofu --version",
      undefined,
      "7z",
      "kubectl version --client",
      undefined,
      `bash -c 'echo it'\\''s $HOME'`,
      `docker version --format '{{ .Client.Version }}'`,
    ])
    expect(checkCommands(list).split("\n")).toEqual([
      "command -v git",
      "tofu --version",
      "command -v session-manager-plugin",
      "7z",
      "kubectl version --client || command -v oc",
      `bash -c 'echo it'\\''s $HOME'`,
      `docker version --format '{{ .Client.Version }}'`,
    ])
  })

  it("takes a script with line breaks in versionArgs, which the command to paste holds in quotes", () => {
    const script = "import sys\nprint(sys.version)"
    expect(checkCommands(read({ tools: [{ name: "python3", versionArgs: ["-c", script] }] }))).toBe(
      `python3 -c 'import sys\nprint(sys.version)'`,
    )
  })
})

describe("a name or key a tool list quotes", () => {
  const RLO = "\u202E"
  const messages = (data: unknown) => problems(data).map(([, message]) => message)

  it("marks a name that isn't a command name, and the name beside each other problem of the tool", () => {
    expect(
      messages({
        tools: [{ name: `a/b${RLO}`, description: 1, version: 1.1, versionArgs: 5, optional: "x" }],
      }),
    ).toEqual([
      '"a/b<U+202E>" isn\'t a command name. Use the name you\'d type to run it, such as "tofu", not a path',
      '"a/b<U+202E>": `description` must be text',
      '"a/b<U+202E>": `optional` must be true or false',
      '"a/b<U+202E>": quote the version, as in version: ">= 1.6". YAML reads an unquoted 1.10 as the number 1.1',
      '"a/b<U+202E>": `versionArgs` must be a list of arguments, such as [version, --client]',
    ])
  })

  it("marks a key a tool or the list doesn't take, and the tool's name beside it", () => {
    expect(messages({ tools: [{ name: "git", [`ke${RLO}y`]: 1 }] })).toEqual([
      `"git" has an unknown key "ke<U+202E>y". A tool can have name, description, version, versionArgs, install, optional`,
    ])
    expect(messages({ [`ke${RLO}y`]: 1, tools: ["git"] })).toEqual([
      'unknown key "ke<U+202E>y": the YAML has only a `tools:` list',
    ])
  })

  it("cuts a name of 200,000 characters", () => {
    const [message] = messages({ tools: [`${"x/".repeat(100_000)}`] })
    expect(message?.length).toBeLessThan(300)
  })
})
