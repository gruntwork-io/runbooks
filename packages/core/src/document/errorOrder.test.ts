import { describe, expect, it } from "bun:test"
import { Effect, Result, Schema, Stream } from "effect"
import { defineTask, PermissionBits, RunbookPath } from "@runbooks/blocks-core/contract"
import { configErrors } from "../test-utils/configErrors.ts"
import { reachLoginBlock } from "../test-utils/probeBlocks.ts"
import { TOY_REGISTRY, toyFormSpec } from "../test-utils/toyRegistry.ts"
import { type ConfigError, type ConfigWarning, MAX_ERRORS } from "./configError.ts"
import { ContentHash } from "./contentHash.ts"
import type { FileFact, RunbookFolderRead } from "./files.ts"
import { startParse } from "./parse.ts"

const FOUND: FileFact = {
  _tag: "Found",
  hash: Schema.decodeSync(ContentHash)(`sha256:${"0".repeat(64)}`),
  texts: [],
}

const problemsWith = (
  blocks: object,
  source: string,
  files: Readonly<Record<string, FileFact>> = {},
  folder?: RunbookFolderRead,
) => {
  const at = ({ code, location: { span, prop = "" } }: ConfigError | ConfigWarning): string =>
    `${code} ${span.start.line}:${span.start.column} ${prop}`.trim()
  const facts = Object.entries(files).map(
    ([path, fact]) => [Schema.decodeSync(RunbookPath)(path), fact] as const,
  )
  const result = startParse(
    source,
    { ...TOY_REGISTRY, ...blocks },
    { file: "demo/runbook.mdx", appVersion: "0.36.0" },
  ).finish(new Map(facts), folder)
  const { warnings } = result._tag === "Parsed" ? result.document : result
  return {
    opens: result._tag === "Parsed",
    errors: configErrors(result).map(at),
    warnings: warnings.map(at),
  }
}

const problems = (source: string, files?: Readonly<Record<string, FileFact>>) =>
  problemsWith({}, source, files)

const Suggesting = {
  ...TOY_REGISTRY.CloudLogin,
  suggests: () => ({ lists: { account: { from: "targets" as const } } }),
}

const foldersThat = ({
  outside = false,
  sensitive = false,
  suggest = false,
  calls = [],
}: {
  readonly outside?: boolean
  readonly sensitive?: boolean
  readonly suggest?: boolean
  readonly calls?: string[]
}) => ({
  CloudLogin: Suggesting,
  Folder: defineTask({
    name: "Folder",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ path: RunbookPath }),
    children: { kind: "none" },
    references: {},
    runbookFiles: ({ path }) => [path],
    ignoredSettings: ({ path }) => {
      calls.push(`settings ${path}`)
      return []
    },
    sourceFolders: ({ path }) => {
      calls.push(`sources ${path}`)
      return outside
        ? [
            {
              folder: "https://example.com/x",
              elsewhere: { is: "which is on the web", where: "" },
              of: "A dependency",
              instead: "name a folder",
              file: "folder/boilerplate.yml",
              line: 1,
              column: 1,
            },
          ]
        : []
    },
    provides: ["values"],
    effects: ["files"],
    outputs: () => ({}),
    fields: ({ path }) => {
      calls.push(`fields ${path}`)
      return Effect.succeed(
        toyFormSpec([
          {
            name: "Token",
            type: "string",
            sensitive,
            ...(suggest
              ? { suggest: { provider: "cloud", list: "account", value: "id" as const } }
              : {}),
          },
        ]),
      )
    },
    inheritsFields: true,
    writtenNames: ({ path }) => {
      calls.push(`names ${path}`)
      return Result.succeed([
        {
          text: "{{ .Token }}",
          prop: "path" as const,
          reads: [{ written: ".Token", source: { _tag: "Input", name: "Token" } }],
        },
      ])
    },
    run: () => Stream.empty,
    instruction: () => [],
  }),
})

describe("problems at one place", () => {
  it("lists a page inside a block before that page's missing prop", () => {
    expect(problems("<Note>\n\n<Part>\n\nx\n\n</Part>\n\n</Note>").errors).toEqual([
      "nestedPage 3:1",
      "badProp 3:1 title",
    ])
  })

  it("lists a missing id before the block's missing prop", () => {
    expect(problemsWith(foldersThat({}), "<Folder />").errors).toEqual([
      "missingId 1:1 id",
      "badProp 1:1 path",
    ])
  })

  it("lists an id used twice before a file of that block nobody can read", () => {
    const Gone = { ...TOY_REGISTRY.Run, name: "Gone", runbookFiles: () => ["gone"] }
    const gone = `<Gone id="a" command="ls" />`
    expect(
      problemsWith({ Gone }, `${gone}\n\n${gone}`, { gone: { _tag: "Missing" } }).errors,
    ).toEqual(["badFile 1:1", "duplicateId 3:1 id", "badFile 3:1"])
  })

  it("lists a file nobody can read before a reference in the prop that names it", () => {
    const path = "{{ .outputs.gone.k }}"
    expect(
      problems(`<Script id="c" path="${path}" />`, { [path]: { _tag: "Missing" } }).errors,
    ).toEqual(["badFile 1:16 path", "missingReference 1:16 path"])
  })

  it("lists what it says of the runbook's folder after what it says of the first block", () => {
    expect(
      problemsWith(
        {},
        `<CloudLogin id="aws" />\n\n<Script id="c" command="ls $RUNBOOK_SOURCE_FILES" />`,
        {},
        { _tag: "Unreadable" },
      ).warnings,
    ).toEqual(["unusedSignIn 1:1", "notCopied 1:1"])
  })
})

describe("the line for the errors that aren't listed", () => {
  it("takes its code from the one of them that the parser met first", () => {
    const hidden = `<Run id="x" command="ls" />`
    const { errors } = problemsWith(
      foldersThat({}),
      [
        `<Form id="i">\n\n\`\`\`yaml\n[]\n\`\`\`\n\n${hidden}\n\n${hidden}\n\n</Form>`,
        ...Array.from({ length: 60 }, () => "<Folder />"),
      ].join("\n\n"),
    )
    expect(errors).toHaveLength(MAX_ERRORS + 1)
    expect(errors.at(-1)).toBe("missingId 111:1 id")
  })
})

describe("a problem another one silences", () => {
  it("is a field no form has, when the form holds an address that can't work", () => {
    const source = `<Folder id="f" path="folder" />\n\n<Run id="c" command="ls" inputsId="f" env={{ V: "{{ .inputs.nope }}" }} />`
    const found = (outside: boolean) =>
      problemsWith(foldersThat({ outside }), source, { folder: FOUND })
    expect(found(true)).toMatchObject({ errors: ["badFile 1:1"], warnings: [] })
    expect(found(false)).toMatchObject({ errors: [], warnings: ["unknownField 3:39 env"] })
  })

  it("is an unused sign-in, when the one script after it names a list no block has", () => {
    const page = (envFrom: string) =>
      `<Script id="d" command="ls" />\n\n<CloudLogin id="aws" />\n\n<Script id="c" command="ls" envFrom={[${envFrom}]} />`
    expect(problems(page(`{ id: "d", tenants: ["dev"] }`))).toMatchObject({
      errors: ["badProp 5:29 envFrom"],
      warnings: [],
    })
    expect(problems(page(`"d"`))).toMatchObject({ errors: [], warnings: ["unusedSignIn 3:1"] })
  })

  it("is a field with no suggestions, when a file's name shows a sensitive value", () => {
    const found = (sensitive: boolean) =>
      problemsWith(foldersThat({ sensitive, suggest: true }), `<Folder id="f" path="folder" />`, {
        folder: FOUND,
      })
    expect(found(true)).toMatchObject({ errors: ["badProp 1:16 path"], warnings: [] })
    expect(found(false)).toMatchObject({ errors: [], warnings: ["ignoredSetting 1:1"] })
  })

  it("is a role a sign-in doesn't list, when two sign-ins have that id", () => {
    const signIn = `<ReachLogin id="az" tenants={[{ role: "dev", id: "1" }]} />`
    const reader = `<Run id="c" command="ls" envFrom={[{ id: "az", tenants: ["nope"] }]} />`
    const found = (...blocks: ReadonlyArray<string>) =>
      problemsWith({ ReachLogin: reachLoginBlock }, blocks.join("\n\n")).errors
    expect(found(signIn, reader)).toEqual(["unknownRole 3:26 envFrom"])
    expect(found(signIn, signIn, reader)).toEqual(["duplicateId 3:1 id"])
  })

  it("is any warning but those of the props, the scripts and the settings, when the runbook is refused", () => {
    const page = (tag: string) =>
      `<${tag} />\n\n<CloudLogin id="aws" />\n\n<Script id="c" command="echo {{ .inputs.a }}" colour="red" />`
    const own = ["referenceInScript 5:16 command", "unknownProp 5:47 colour"]
    expect(problems(page("Nope"))).toEqual({
      opens: false,
      errors: ["unknownBlock 1:1"],
      warnings: own,
    })
    expect(problems(page("Note")).warnings).toEqual(["unusedSignIn 3:1", ...own])
  })

  it("is the warning of a folder scripts get no copy of, and not of a setting that does nothing, when the runbook is refused", () => {
    const Set = {
      ...TOY_REGISTRY.Run,
      name: "Set",
      ignoredSettings: () => [
        {
          _tag: "InFile" as const,
          prop: "command",
          message: "it does nothing",
          at: { file: "folder/boilerplate.yml", line: 2, column: 3 },
        },
      ],
    }
    const warnings = (tag: string) =>
      problemsWith(
        { Set },
        `<${tag} />\n\n<Set id="a" command="ls" />\n\n<Script id="c" command="ls $RUNBOOK_SOURCE_FILES" />`,
        {},
        { _tag: "Unreadable" },
      ).warnings
    expect(warnings("Nope")).toEqual(["ignoredSetting 2:3 command"])
    expect(warnings("Note")).toEqual(["notCopied 1:1", "ignoredSetting 2:3 command"])
  })
})

describe("the order the parser asks blocks in", () => {
  it("is what decides whose patterns the runbook's budget leaves uncompiled", () => {
    const calls: string[] = []
    problemsWith(
      foldersThat({ calls }),
      `<Folder id="a" path="a" />\n\n<Folder id="b" path="b" suggestFrom="aws" />\n\n<Folder id="c" path="c" />\n\n<CloudLogin id="aws" />`,
      { a: FOUND, b: FOUND, c: FOUND },
    )
    expect(calls.join(", ")).toBe(
      "settings a, settings b, settings c, fields b, sources a, sources b, sources c, fields a, names a, names b, fields c, names c",
    )
  })
})

describe("the order of a runbook's edges", () => {
  it("has what the blocks inside a block read before what that block reads itself", () => {
    const Wrap = { ...TOY_REGISTRY.Run, name: "Wrap", children: { kind: "markdown" as const } }
    const run = (id: string, more: string) => `<Run id="${id}" command="ls" ${more}/>`
    const result = startParse(
      `${run("a", "")}\n\n<Wrap id="w" command="ls" dependsOn="a">\n\n${run("b", 'dependsOn="a" ')}\n\n</Wrap>`,
      { ...TOY_REGISTRY, Wrap },
      { file: "demo/runbook.mdx", appVersion: "0.36.0" },
    ).finish(new Map())
    const edges = result._tag === "Parsed" ? result.document.edges : []
    expect(edges.map(({ from, to }) => `${from} to ${to}`)).toEqual(["2 to 0", "1 to 0"])
  })
})

describe("the order of what blocks read", () => {
  it("names what their props read before what their files read, where a block with a file comes first", () => {
    const text = "# {{ .outputs.x.fromfile }}\n"
    const files: FileFact = {
      _tag: "Found",
      hash: FOUND.hash,
      texts: [
        {
          path: "main.tf",
          text,
          bytes: Buffer.from(text),
          mode: PermissionBits.make(0o644),
        },
      ],
    }
    const result = startParse(
      `<Run id="gen" path="files" />\n\n<Run id="x" command="ls" />\n\n<Run id="c" command="echo {{ .outputs.x.fromprop }}" />`,
      TOY_REGISTRY,
      { file: "demo/runbook.mdx", appVersion: "0.36.0" },
    ).finish(new Map([[Schema.decodeSync(RunbookPath)("files"), files]]))
    expect(configErrors(result).map(({ message }) => message)).toContainEqual(
      expect.stringContaining("doesn't declare `fromprop`, `fromfile`, which other blocks read"),
    )
  })
})
