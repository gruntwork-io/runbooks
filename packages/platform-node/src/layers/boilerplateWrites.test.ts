import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Result } from "effect"
import { elsewhereOf } from "@runbooks/core/domain/boilerplate/dependencies"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { checkWrites } from "./boilerplateWrites.ts"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"

let root = ""

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "runbooks-writes-")))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const checked = (config: string, given: Record<string, unknown> = {}, readRoot?: string) => {
  const template = path.join(root, "template")
  mkdirSync(path.join(template, "x"), { recursive: true })
  writeFileSync(path.join(template, "boilerplate.yml"), config)
  writeFileSync(path.join(template, "x", "boilerplate.yml"), "variables: []\n")
  return Effect.runPromise(
    Effect.result(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        return yield* checkWrites(fs, template, path.join(root, "out"), given, readRoot)
      }).pipe(Effect.provide(NodeFileSystemLive)),
    ),
  )
}

describe("the check of what a template writes, reading its boilerplate.yml", () => {
  it("passes a dependency written as a local folder", async () => {
    const result = await checked(
      ["dependencies:", "  - name: a", "    template-url: ./x", "    output-folder: ./a"].join(
        "\n",
      ),
    )
    expect(Result.isSuccess(result)).toBe(true)
  })

  it("passes a file named by a variable called `__proto__` that has a default", async () => {
    const template = path.join(root, "template")
    mkdirSync(template)
    writeFileSync(path.join(template, "{{ .__proto__ }}.txt"), "x")
    const result = await checked(
      ["variables:", "  - name: __proto__", "    type: string", "    default: named"].join("\n"),
    )
    expect(Result.isSuccess(result)).toBe(true)
  })

  it.each(["Name", "__proto__"])(
    "refuses a file of a dependency named by a variable with a default that is given as dep.%s",
    async (name) => {
      const dependency = path.join(root, "x")
      mkdirSync(dependency)
      writeFileSync(path.join(dependency, `{{ .${name} }}.txt`), "x")
      writeFileSync(
        path.join(dependency, "boilerplate.yml"),
        `variables:\n  - name: ${name}\n    type: string\n    default: named\n`,
      )
      const result = await checked(
        ["dependencies:", "  - name: dep", "    template-url: ../x", "    output-folder: ./a"].join(
          "\n",
        ),
        Object.fromEntries([[`dep.${name}`, "../../outside"]]),
        root,
      )
      expect(Result.isFailure(result) ? result.failure.message : "passed").toContain(
        "cannot check before rendering",
      )
    },
  )

  it("refuses a file named by a variable that has no default, or one its type converts from text, and takes the first default of two", async () => {
    const template = path.join(root, "template")
    mkdirSync(template)
    writeFileSync(path.join(template, "{{ .Name }}.txt"), "x")
    const refusal = async (...lines: string[]) => {
      const result = await checked(["variables:", ...lines].join("\n"))
      return Result.isFailure(result) ? result.failure.message : "passed"
    }
    const text = ["  - name: Name", "    type: string"]
    expect(await refusal(...text)).toContain("cannot check before rendering")
    expect(await refusal(...text, "    default:")).toContain("cannot check before rendering")
    expect(await refusal("  - name: Name", "    type: int", '    default: "1"')).toContain(
      "cannot check before rendering",
    )
    const [inside, outside] = ["    default: a", "    default: ../../a"]
    expect(await refusal(...text, inside, ...text, outside)).toBe("passed")
    expect(await refusal(...text, outside, ...text, inside)).toContain("outside the output folder")
  })

  const MAP_DEFAULT = ["  - name: M", "    type: map", "    default: {k: 3, s: text, in: {k: 3}}"]
  const outcomeOf = async (name: string, variables: string[], given: Record<string, unknown>) => {
    const template = path.join(root, "template")
    mkdirSync(template)
    writeFileSync(path.join(template, name), "x")
    const result = await checked(["variables:", ...variables].join("\n"), given)
    return Result.isFailure(result) ? result.failure.message : "passed"
  }

  it.each([
    ["{{ .N }}.txt", "int", 0],
    ["{{ .N }}.txt", "int", -5],
    ["node-{{ .N }}.txt", "int", 1_000_000],
    ["{{ .N }}.txt", "int", Number.MAX_SAFE_INTEGER],
    ["{{ .N }}.txt", "bool", true],
    ["{{ .N }}.txt", "bool", false],
    ["{{ .N.k }}.txt", "map", { k: 3 }],
    ["{{ .inputs.N }}.txt", "int", 3],
  ])("passes a file named %s, of type %s, given %j", async (name, type, N) => {
    const variables = ["  - name: N", `    type: ${type}`]
    expect(await outcomeOf(name, variables, { N, inputs: { N } })).toBe("passed")
  })

  it.each([
    ["an int's default", "{{ .N }}.txt", ["  - name: N", "    type: int", "    default: 3"]],
    ["a bool's default", "{{ .N }}.txt", ["  - name: N", "    type: bool", "    default: true"]],
    ["the text beside a number in a map's default", "{{ .M.s }}.txt", MAP_DEFAULT],
  ])("passes a file named by %s", async (_what, name, variables) => {
    expect(await outcomeOf(name, variables, {})).toBe("passed")
  })

  it.each([
    ["a fraction", ".N", ["  - name: N", "    type: float"], { N: 2.5 }],
    ["a float's whole number, given as text", ".N", ["  - name: N", "    type: float"], { N: "5" }],
    ["a number past 2^53", ".N", ["  - name: N", "    type: int"], { N: 2 ** 53 }],
    [
      "an int's default past 2^53",
      ".N",
      ["  - name: N", "    type: int", "    default: 9007199254740993"],
      {},
    ],
    ["a float's default", ".N", ["  - name: N", "    type: float", "    default: 2.0"], {}],
    ["a number in a map's default", ".M.k", MAP_DEFAULT, {}],
    ["a number deeper in a map's default", ".M.in.k", MAP_DEFAULT, {}],
  ])("refuses a file named by %s, naming what it reads", async (_what, read, variables, given) => {
    expect(await outcomeOf(`x-{{ ${read} }}.txt`, variables, given)).toContain(
      `cannot check before rendering. It reads {{ ${read} }}, a number Boilerplate may write another way`,
    )
  })

  it("refuses a dependency's file named by a number that a default of the template gives it", async () => {
    const dependency = path.join(root, "template", "x")
    mkdirSync(dependency, { recursive: true })
    writeFileSync(path.join(dependency, "{{ .M.k }}.txt"), "x")
    const result = await checked(
      [
        "variables:",
        ...MAP_DEFAULT,
        "skip_files:",
        "  - path: x/**",
        "dependencies:",
        "  - name: a",
        "    template-url: ./x",
        "    output-folder: ./a",
      ].join("\n"),
    )
    expect(Result.isFailure(result) ? result.failure.message : "passed").toContain(
      "It reads {{ .M.k }}, a number",
    )
  })

  it("passes an output-folder an int and a bool fill in, and refuses one a fraction does, naming it", async () => {
    const config = [
      "dependencies:",
      "  - name: a",
      "    template-url: ./x",
      '    output-folder: "n-{{ .N }}-{{ .On }}"',
    ].join("\n")
    expect(Result.isSuccess(await checked(config, { N: 3, On: true }))).toBe(true)
    const result = await checked(config, { N: 2.5, On: true })
    expect(Result.isFailure(result) ? result.failure.message : "passed").toContain(
      'writes to "n-{{ .N }}-{{ .On }}", which Runbooks cannot check before rendering. It reads {{ .N }}, a number',
    )
  })

  const refusalFor = async (file: string, value: string) => {
    const template = path.join(root, "template")
    mkdirSync(path.dirname(path.join(template, file)), { recursive: true })
    writeFileSync(path.join(template, file), "x")
    const result = await checked("variables:\n  - name: Name\n    type: string", { Name: value })
    return Result.isFailure(result) ? result.failure.message : "passed"
  }

  it.skipIf(process.platform === "win32").each([
    ["a:b.tf", "has a colon"],
    ["nul", "is the name of a device on Windows"],
    ["envs./main.tf", "ends in a dot"],
  ])("refuses a file written as %s", async (file, problem) => {
    expect(await refusalFor(file, "")).toContain(`a name that ${problem}`)
  })

  it.skipIf(process.platform === "win32")(
    "passes a name Windows reads as something else where skip_files or a dependency's skip may leave it out",
    async () => {
      const template = path.join(root, "template")
      for (const folder of ["docs", "aux"])
        mkdirSync(path.join(template, folder), { recursive: true })
      writeFileSync(path.join(template, "docs", "ADR: one.md"), "x")
      writeFileSync(path.join(template, "aux", "boilerplate.yml"), "variables: []\n")
      const result = await checked(
        [
          "skip_files:",
          "  - path: aux/**",
          "  - path: docs/*.md",
          "dependencies:",
          "  - name: off",
          "    template-url: ./aux",
          "    output-folder: ./nul",
          '    skip: "true"',
        ].join("\n"),
      )
      expect(Result.isFailure(result) ? result.failure.message : "passed").toBe("passed")
    },
  )

  it.each([
    ["{{ .Name }}.tf", "a:b", "has a colon"],
    ["{{ .Name }}/main.tf", "envs.", "ends in a dot"],
  ])(
    "refuses %s filled with %s, quoting the name and not the value",
    async (file, value, problem) => {
      const message = await refusalFor(file, value)
      expect(message).toContain('The name "{{ .Name }}')
      expect(message).toContain(`a name that ${problem}`)
      expect(message).not.toContain(value)
    },
  )

  it.each(["./envs/nul", "{{ outputFolder }}/a:b"])(
    "refuses a dependency that writes to %s",
    async (folder) => {
      const result = await checked(
        [
          "dependencies:",
          "  - name: a",
          "    template-url: ./x",
          `    output-folder: "${folder}"`,
        ].join("\n"),
      )
      expect(Result.isFailure(result) ? result.failure.message : "passed").toContain(
        `writes to "${folder}", where a folder's name`,
      )
    },
  )

  const eachOver = (list: string) => [
    "dependencies:",
    "  - name: a",
    "    template-url: ./x",
    '    output-folder: "envs/{{ .__each__ }}{{ lower .Name }}"',
    `    for_each: ${list}`,
  ]

  it.each([
    [
      "an empty list",
      "[]",
      "{{ outputFolder }}, {{ templateFolder }} and",
      ", as {{ outputFolder }}/envs does",
    ],
    [
      "a list with an item",
      "[prod]",
      "{{ outputFolder }}, {{ templateFolder }},",
      " and {{ .__each__ }}",
    ],
  ])(
    "offers {{ .__each__ }} in an output-folder it refuses only where there is an item: %s",
    async (_shape, list, first, last) => {
      const result = await checked(eachOver(list).join("\n"))
      expect(Result.isFailure(result) ? result.failure.message : "passed").toEndWith(
        `A dependency's output-folder may use only ${first} a value by name whose text Runbooks knows before rendering${last}.`,
      )
    },
  )

  it.each([
    ["the template itself", undefined, "{{ .Name }} or {{ .inputs.Name }}"],
    ["a dependency with an empty list", "[]", "{{ .Name }} or {{ .inputs.Name }}"],
    ["a dependency with an item", "[prod]", "{{ .Name }}, {{ .inputs.Name }} or {{ .__each__ }}"],
  ])(
    "offers {{ .__each__ }} in a file name it refuses only where there is an item: %s",
    async (_shape, list, examples) => {
      const template = path.join(root, "template")
      mkdirSync(path.join(template, "x"), { recursive: true })
      writeFileSync(
        path.join(template, list === undefined ? "" : "x", "{{ lower .Name }}.txt"),
        "x",
      )
      const result = await checked(
        list === undefined
          ? "variables: []"
          : [...eachOver(list), "skip_files:", "  - path: x/**"]
              .join("\n")
              .replace("envs/{{ .__each__ }}{{ lower .Name }}", "a"),
      )
      expect(Result.isFailure(result) ? result.failure.message : "passed").toContain(
        `such as ${examples}, with no trim marker`,
      )
    },
  )

  it("passes the output-folder it gives as an example where a list is empty", async () => {
    const result = await checked(
      eachOver("[]")
        .join("\n")
        .replace("envs/{{ .__each__ }}{{ lower .Name }}", "{{ outputFolder }}/envs"),
    )
    expect(Result.isSuccess(result)).toBe(true)
  })

  it("refuses a config whose alias names a node that holds it, naming the file", async () => {
    const result = await checked(
      [
        "dependencies:",
        "  - &dependency",
        "    name: a",
        "    template-url: ./x",
        "    output-folder: ./a",
        "    again: *dependency",
      ].join("\n"),
    )
    expect(Result.isFailure(result) ? result.failure._tag : "passed").toBe("RenderError")
    if (Result.isFailure(result)) expect(result.failure.message).toContain("boilerplate.yml")
  })
})

describe("a template-url refused when the runbook opens", () => {
  const REFUSED = [
    "git::https://github.com/org/repo//templates/a?ref=v1",
    "https://example.com/t.zip",
    "github.com/org/repo",
    "git@github.com:org/repo.git",
    "s3::https://s3.amazonaws.com/b/k",
    "file:///etc",
    "C:\\templates\\a",
    "github.com/{{ .V }}/repo",
    "git::https://{{ .V }}/x",
    "./shared.v2",
    "../shared.v2",
    "{{ templateFolder }}/x.y",
    "x/{{ .V }}/a.b",
    "/opt/templates/a",
    "/{{ .V }}",
    "{{ outputFolder }}/x",
    "{{outputFolder}}",
    "{{ outputFolder }}/../shared",
    "{{ outputFolder }}{{ .V }}",
  ]
  const MAY_RENDER = [
    "../shared",
    "x",
    "{{ templateFolder }}/../shared",
    "{{ .V }}",
    "./{{ .V }}",
    "../{{ .V }}",
    "{{ .V }}/shared",
    ".{{ .V }}/shared",
    "{{ templateFolder }}/{{ .V }}",
    "x/{{ outputFolder }}/y",
    "{{ .V }}{{ outputFolder }}",
  ]
  // None is the render's own folder: an absolute path into it renders, and each run's has a new name.
  const VALUES = ["", ".", "..", "x", "shared", "../shared", "/", "github.com", "v2", "{{ .V }}"]

  const renders = async (url: string) => {
    const copy = path.join(root, "copy")
    const template = path.join(copy, "templates", "t")
    for (const folder of ["templates/t/x", "templates/shared", "shared"]) {
      mkdirSync(path.join(copy, folder), { recursive: true })
      writeFileSync(path.join(copy, folder, "boilerplate.yml"), "variables: []\n")
    }
    writeFileSync(
      path.join(template, "boilerplate.yml"),
      [
        "variables:",
        "  - name: V",
        "    type: string",
        "dependencies:",
        "  - name: a",
        `    template-url: ${JSON.stringify(url)}`,
        "    output-folder: ./a",
      ].join("\n"),
    )
    const rendered: string[] = []
    for (const V of VALUES) {
      const result = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const fs = yield* FileSystem
            return yield* checkWrites(fs, template, path.join(root, "out"), { V }, copy)
          }).pipe(Effect.provide(NodeFileSystemLive)),
        ),
      )
      if (Result.isSuccess(result)) rendered.push(V)
    }
    return rendered
  }

  it("is one the render refuses, whatever the value", async () => {
    const refused: string[] = []
    for (const url of [...REFUSED, ...MAY_RENDER]) {
      if (elsewhereOf(url) === undefined) continue
      refused.push(url)
      expect({ url, rendersWith: await renders(url) }).toEqual({ url, rendersWith: [] })
    }
    expect(refused).toEqual(REFUSED)
  })
})
