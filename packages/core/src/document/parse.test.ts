import { describe, expect, it, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { Effect, Result, Schema } from "effect"
import {
  type Alias,
  BlockId,
  defineCredential,
  defineDisplay,
  defineForm,
  defineLookup,
  defineTask,
  PropError,
  RunbookPath,
} from "@runbooks/blocks-core/contract"
import { MAX_VALUE_DEPTH } from "@runbooks/blocks-core/form"
import { blocksOf, isAlias, isChooser } from "@runbooks/blocks-core/registry"
import * as saidModule from "../domain/boilerplate/said.ts"
import { SAID_CHARS } from "../domain/boilerplate/said.ts"
import { errorsOf, propsOf } from "../test-utils/blockNode.ts"
import { spreadLimit } from "../test-utils/spreadLimit.ts"
import { TOY_REGISTRY, toyFormSpec } from "../test-utils/toyRegistry.ts"
import * as configErrorModule from "./configError.ts"
import {
  type ConfigError,
  type ConfigWarning,
  didYouMean,
  MAX_ERRORS,
  MAX_WARNINGS,
} from "./configError.ts"
import { configErrors } from "../test-utils/configErrors.ts"
import type { RunbookDocument } from "./document.ts"
import { fillProps } from "./fill.ts"
import { ContentHash } from "./contentHash.ts"
import { type FileFact, RUNBOOK_FILE_LIMITS } from "./files.ts"
import { MAX_NESTING } from "./mdx.ts"
import * as nearestModule from "./nearest.ts"
import { fileProblem, parseRunbook, writtenProps } from "./parse.ts"
import * as templateReferencesModule from "./templateReferences.ts"

const id = Schema.decodeSync(BlockId)
const toPath = Schema.decodeSync(RunbookPath)
const toHash = Schema.decodeSync(ContentHash)

/**
 * The toy registry, with a credential block of each scope an *AuthId names
 * that it has none of. CloudLogin's scope is "aws", GitLogin's "git".
 */
const SCOPED = {
  ...TOY_REGISTRY,
  GoogleLogin: defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "GoogleLogin",
    scope: "google",
  }),
  AzureLogin: defineCredential({ ...TOY_REGISTRY.CloudLogin, name: "AzureLogin", scope: "azure" }),
}

/**
 * Longer than any warning's words with each name it quotes cut to 60
 * characters, and far shorter than one that quotes a long name whole.
 */
const MAX_QUOTING_MESSAGE = 1_000

/**
 * What `run` returns, and how many warnings it built. The spy builds the
 * real one: a class can't be called without `new`, so it can't just wrap it.
 */
const warningsBuilt = <A>(run: () => A): { readonly result: A; readonly count: number } => {
  const Original = configErrorModule.ConfigWarning
  const spy = spyOn(configErrorModule, "ConfigWarning").mockImplementation(((
    ...args: ConstructorParameters<typeof Original>
  ) => Reflect.construct(Original, args)) as never)
  try {
    const result = run()
    return { result, count: spy.mock.calls.length }
  } finally {
    spy.mockRestore()
  }
}

/**
 * What `run` returns, and how many errors it built. The spy builds the real
 * one: a class can't be called without `new`, so it can't just wrap it.
 */
const errorsBuilt = <A>(run: () => A): { readonly result: A; readonly count: number } => {
  const Original = configErrorModule.ConfigError
  const spy = spyOn(configErrorModule, "ConfigError").mockImplementation(((
    ...args: ConstructorParameters<typeof Original>
  ) => Reflect.construct(Original, args)) as never)
  try {
    const result = run()
    return { result, count: spy.mock.calls.length }
  } finally {
    spy.mockRestore()
  }
}

const parse = (source: string, appVersion = "0.31.0") =>
  parseRunbook(source, SCOPED, { file: "demo/runbook.mdx", appVersion })

const parsed = (source: string): RunbookDocument => {
  const result = parse(source)
  if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.document
}

/** Every error, whether it refuses the runbook or stops one block. */
const errors = (source: string): ReadonlyArray<ConfigError> => {
  const found = configErrors(parse(source))
  if (found.length === 0) throw new Error("no errors")
  return found
}

/** Code, line and message of each error or warning, for compact assertions. */
const brief = (problems: ReadonlyArray<ConfigError | ConfigWarning>) =>
  problems.map((p) => [p.code, p.location.span.start.line, p.message] as const)

describe("parseRunbook", () => {
  // GitAuth's allowPlainHttp beside a literal https://
  // instance allows nothing, but beside a value it allows one that fills
  // to http://. Only the props as written tell the two apart.
  describe("a block's checks of its props as written (`writtenChecks`)", () => {
    const Props = Schema.Struct({ url: Schema.String, loose: Schema.optionalKey(Schema.Boolean) })
    const pin = defineDisplay({
      name: "Pin",
      since: "0.1.0",
      class: "display",
      props: Props,
      children: { kind: "none" },
      references: {},
      runbookFiles: () => [],
      provides: [],
      effects: [],
      writtenChecks: [
        Schema.makeFilter((p: typeof Props.Type) =>
          p.loose === true && p.url.startsWith("https://")
            ? { path: ["loose"], issue: "it does nothing for an https:// url" }
            : undefined,
        ),
      ],
    })
    const registry = { ...TOY_REGISTRY, Pin: pin }
    const pinErrors = (source: string) =>
      configErrors(
        parseRunbook(source, registry, { file: "demo/runbook.mdx", appVersion: "0.31.0" }),
      ).map((e) => [e.code, e.location.prop, e.message])

    it("refuses at load what they refuse, at the prop, with the props' own errors", () => {
      expect(pinErrors('<Pin url="https://a.example" loose />')).toEqual([
        ["badProp", "loose", "the `loose` prop of <Pin>: it does nothing for an https:// url"],
      ])
      expect(pinErrors('<Pin url="https://a.example" />')).toEqual([])
      expect(pinErrors('<Pin url="http://a.example" loose />')).toEqual([])
    })

    it("are no part of the props' schema, which the fill decodes a value filled in with", () => {
      expect(
        Schema.decodeUnknownResult(pin.props)({ url: "https://a.example", loose: true }),
      ).toEqual(Result.succeed({ url: "https://a.example", loose: true }))
      expect(
        fillProps(
          pin.props,
          { url: "{{ .inputs.url }}", loose: true },
          { input: () => "https://a.example", output: () => undefined },
        ),
      ).toEqual(
        Result.succeed({
          value: { url: "https://a.example", loose: true },
          missing: [],
          templated: [],
        }),
      )
    })
  })

  describe("a block whose children are a code fence", () => {
    it("takes the last fence's text as written, in any language, and ignores its other children", () => {
      const doc = parsed(
        [
          '<Snippet file="a.txt">',
          "Some words, which show nowhere.",
          "> ```",
          "> first",
          "> ```",
          "```hcl",
          "second",
          "```",
          "```",
          'third {{ .inputs.x | default "y" }}',
          "```",
          "</Snippet>",
        ].join("\n"),
      )
      expect(doc.warnings).toEqual([])
      expect(propsOf(doc.blocks[0])).toEqual({
        file: "a.txt",
        text: 'third {{ .inputs.x | default "y" }}',
      })
      // A fence inside its markdown counts, as today's took one at any depth.
      const quoted = parsed("<Snippet>\n> ```\n> quoted\n> ```\n</Snippet>")
      expect(propsOf(quoted.blocks[0])).toEqual({ text: "quoted" })
    })

    it("needs one, and says so at the block", () => {
      expect(brief(errors('<Snippet file="a.txt">\nNo fence here.\n</Snippet>'))).toEqual([
        ["badChildren", 1, "<Snippet> needs its `text`, in a code fence inside it."],
      ])
    })

    it("refuses a block written inside it, and is misconfigured", () => {
      const source = [
        "<Snippet>",
        "```",
        "outer",
        "```",
        '<Note title="Inside">',
        "```",
        "inner",
        "```",
        "</Note>",
        "</Snippet>",
      ].join("\n")
      expect(brief(errors(source))).toEqual([
        [
          "badChildren",
          5,
          "<Snippet> reads only the code fence inside it, so <Note> in it never appears or runs. Move it out of <Snippet>.",
        ],
      ])
      expect(parsed(source).blocks.map((node) => [node.tag, node._tag])).toEqual([
        ["Snippet", "Misconfigured"],
      ])
    })

    it("ignores the prop written as an attribute: its text is only the fence's", () => {
      const doc = parsed('<Snippet text="attr">\n```\nfenced\n```\n</Snippet>')
      expect(propsOf(doc.blocks[0])).toEqual({ text: "fenced" })
      expect(brief(doc.warnings)).toEqual([
        [
          "unknownProp",
          1,
          "<Snippet> takes its `text` only from a code fence inside it, so the `text` prop is ignored.",
        ],
      ])
    })

    it("reads the fence's references as the prop's: a task waits for them, a display block only shows them", () => {
      const doc = parsed(
        [
          '<Run id="make" outputs={["name"]} />',
          '<Render id="render" file="x.txt">',
          "```",
          "{{ .outputs.make.name }} in {{ .inputs.region }}",
          "```",
          "</Render>",
          "<Snippet>",
          "```",
          "{{ .outputs.make.name }} in {{ .inputs.zone }}",
          "```",
          "</Snippet>",
        ].join("\n\n"),
      )
      expect(doc.blocks.map((block) => block.inputs.map(({ path }) => path))).toEqual([
        [],
        ["region"],
        [],
      ])
      // A reference a block only shows is checked, but makes no edge.
      expect(doc.edges.map((edge) => [edge.from, edge.to, edge.source._tag])).toEqual([
        [1, 0, "Output"],
      ])
    })

    it("places a reference to a block no block is at the fence", () => {
      const source = ["<Snippet>", "", "```", "{{ .outputs.nobody.name }}", "```", "</Snippet>"]
      expect(errors(source.join("\n")).map((e) => [e.code, e.location.span.start.line])).toEqual([
        ["missingReference", 3],
      ])
    })
  })

  describe("a chooser's tag", () => {
    it("parses as the variant its props as written pick, which decodes them and sets its class", () => {
      const doc = parsed(
        [
          '<Ask question="Shown?" />',
          "",
          '<Ask id="where" question="Region?" answers={["region", "zone"]} />',
        ].join("\n"),
      )
      expect(doc.blocks.map((b) => [b.tag, b.class, b.id, propsOf(b)])).toEqual([
        ["Ask", "display", undefined, { question: "Shown?" }],
        ["Ask", "form", "where", { question: "Region?", answers: ["region", "zone"] }],
      ])
    })

    it("reports each problem against the variant chosen, as for any block", () => {
      expect(
        brief(
          errors(
            ['<Ask question="Region?" answers={["region"]} />', "", "<Ask question={5} />"].join(
              "\n",
            ),
          ),
        ),
      ).toEqual([
        [
          "missingId",
          1,
          '<Ask> needs an id, such as id="deploy", so other blocks and the runbook\'s tests can name it.',
        ],
        ["badProp", 3, "the `question` prop of <Ask>: Expected string"],
      ])
      // An answers prop of another shape picks the display block, which has none.
      expect(brief(parsed('<Ask question="Shown?" answers="region" />').warnings)).toEqual([
        ["unknownProp", 1, "<Ask> has no `answers` prop, so it is ignored."],
      ])
    })
  })

  it("parses blocks into nodes with decoded props, ids and lines, and the tree points at them", () => {
    const doc = parsed(
      [
        "# Deploy",
        "",
        '<Form id="config">',
        "```yaml",
        "- name: region",
        "  type: string",
        "```",
        "</Form>",
        "",
        '<Run id="create-account" command="make account" inputsId={["config"]} />',
      ].join("\n"),
    )
    expect(
      doc.blocks.map((b) => [b.index, b.tag, b.class, b.id, b.idAsWritten, b.span.start.line]),
    ).toEqual([
      [0, "Form", "form", "config", "config", 3],
      [1, "Run", "task", "create_account", "create-account", 10],
    ])
    expect(propsOf(doc.blocks[0])).toEqual({ variables: [{ name: "region", type: "string" }] })
    expect(propsOf(doc.blocks[1])).toEqual({ command: "make account" })
    expect(doc.blocks[1]?.shared).toEqual({ inputsId: [id("config")] })
    expect(doc.tree.children?.map((node) => node.type)).toEqual(["heading", "block", "block"])
    expect(doc.tree.children?.[2]).toEqual({ type: "block", index: 1, children: [] })
  })

  describe("each block's node", () => {
    it("is configured, with its registry block and its decoded props, for a block of each class", () => {
      const doc = parsed(
        [
          '<Note type="info">Read this.</Note>',
          "",
          '<Form id="config">',
          "```yaml",
          "- name: region",
          "  type: string",
          "```",
          "</Form>",
          "",
          '<Run id="deploy" command="make" />',
          "",
          '<CloudLogin id="aws" region="us-east-1" />',
          "",
          '<GitHubLogin id="git" />',
        ].join("\n"),
      )
      expect(doc.blocks.map((node) => [node._tag, node.class, node.tag])).toEqual([
        ["Configured", "display", "Note"],
        ["Configured", "form", "Form"],
        ["Configured", "task", "Run"],
        ["Configured", "credential", "CloudLogin"],
        ["Configured", "credential", "GitHubLogin"],
      ])
      const [note, form, run, login, alias] = doc.blocks
      expect(note?.block).toBe(SCOPED.Note)
      expect(form?.block).toBe(SCOPED.Form)
      expect(run?.block).toBe(SCOPED.Run)
      expect(login?.block).toBe(SCOPED.CloudLogin)
      // An alias's node holds the block it names, and its props hold what it locks.
      expect(alias?.block).toBe(SCOPED.GitLogin)
      expect(doc.blocks.map(propsOf)).toEqual([
        { type: "info" },
        { variables: [{ name: "region", type: "string" }] },
        { command: "make" },
        { region: "us-east-1" },
        { provider: "github" },
      ])
    })

    it("is misconfigured, with its errors and no props, when its props don't decode or another check fails", () => {
      const doc = parsed(
        [
          '<Run id="bad" command={42} />',
          "",
          '<Run id="lost" command="make" dependsOn="nowhere" />',
        ].join("\n"),
      )
      const [bad, lost] = doc.blocks
      expect(doc.blocks.map((node) => [node._tag, node.block])).toEqual([
        ["Misconfigured", SCOPED.Run],
        ["Misconfigured", SCOPED.Run],
      ])
      expect(bad?._tag === "Misconfigured" ? bad.errors.map((e) => e.code) : []).toEqual([
        "badProp",
      ])
      // Its props decoded, but a block with any error has none to read.
      expect(lost?._tag === "Misconfigured" ? lost.errors.map((e) => e.code) : []).toEqual([
        "missingReference",
      ])
      expect(doc.blocks.map((node) => "props" in node)).toEqual([false, false])
    })
  })

  it("gives nested blocks indices in document order, inside their parent's children", () => {
    const doc = parsed(
      '<Note title="Outer">\n  Run this:\n\n  <Run id="inner" command="ls" />\n</Note>\n\n<Run id="after" command="pwd" />',
    )
    expect(doc.blocks.map((b) => [b.index, b.tag])).toEqual([
      [0, "Note"],
      [1, "Run"],
      [2, "Run"],
    ])
    const outer = doc.tree.children?.[0]
    expect(outer).toMatchObject({ type: "block", index: 0 })
    expect(outer?.children?.map((node) => node.type)).toEqual(["paragraph", "block"])
  })

  describe("a form nested in a task", () => {
    const form = (formId: string) =>
      [
        '<Form id="' + formId + '">',
        "```yaml",
        "- name: region",
        "  type: string",
        "```",
        "</Form>",
      ].join("\n")

    it("is the last form the task reads, as an inputsId that names it would be", () => {
      const doc = parsed(
        [
          form("config"),
          "",
          '<Run id="deploy" command="ls" inputsId="config">',
          form("here"),
          "</Run>",
        ].join("\n"),
      )
      expect(doc.blocks.map((b) => [b.index, b.tag, b.id])).toEqual([
        [0, "Form", "config"],
        [1, "Run", "deploy"],
        [2, "Form", "here"],
      ])
      expect(doc.blocks[1]?.shared).toEqual({ inputsId: [id("config"), id("here")] })
      expect(
        doc.edges.filter((edge) => edge.from === 1).map((edge) => [edge.to, edge.source]),
      ).toEqual([
        [0, { _tag: "Prop", prop: "inputsId", capability: "values" }],
        [2, { _tag: "Prop", prop: "inputsId", capability: "values" }],
      ])
    })

    it("is read last even when the task's inputsId names it first, with one edge to it", () => {
      const doc = parsed(
        [
          form("config"),
          "",
          '<Run id="deploy" command="ls" inputsId={["here", "config"]}>',
          form("here"),
          "</Run>",
        ].join("\n"),
      )
      expect(doc.blocks[1]?.shared).toEqual({ inputsId: [id("config"), id("here")] })
      expect(
        doc.edges
          .filter((edge) => edge.from === 1)
          .map((edge) => edge.to)
          .sort((a, b) => a - b),
      ).toEqual([0, 2])
    })

    it("counts the first form in the task's own markdown, not one in a block nested in it", () => {
      const doc = parsed(
        [
          '<Run id="deploy" command="ls">',
          "<div>",
          form("first"),
          "</div>",
          form("second"),
          '<Note title="Inner">',
          form("in-note"),
          "</Note>",
          "</Run>",
        ].join("\n"),
      )
      expect(doc.blocks[0]?.shared).toEqual({ inputsId: [id("first")] })
    })

    it("is not taken by a task whose children take no form (`ownForm: false`): it is a block of its own", () => {
      const registry = {
        ...TOY_REGISTRY,
        Next: defineTask({
          ...TOY_REGISTRY.Run,
          name: "Next",
          children: { kind: "markdown", ownForm: false },
        }),
      }
      const result = parseRunbook(
        ['<Next id="done" command="ls">', form("here"), "</Next>"].join("\n"),
        registry,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
      )
      if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
      const doc = result.document
      expect(doc.blocks.map((b) => [b.tag, b.id, b.nestedIn])).toEqual([
        ["Next", "done", undefined],
        ["Form", "here", undefined],
      ])
      expect(doc.blocks[0]?.shared.inputsId).toBeUndefined()
      expect(doc.edges.filter((edge) => edge.from === 0)).toEqual([])
      // Still drawn where it is written: inside the task's children.
      expect(doc.tree.children?.[0]).toMatchObject({
        type: "block",
        index: 0,
        children: [{ type: "block", index: 1 }],
      })
    })

    it("is no form a display block reads", () => {
      const doc = parsed(['<Note title="Outer">', form("here"), "</Note>"].join("\n"))
      expect(doc.blocks[0]?.shared.inputsId).toBeUndefined()
    })

    it("says which task it is the own form of, and no other form does", () => {
      const doc = parsed(
        [
          form("config"),
          "",
          '<Run id="deploy" command="ls" inputsId="config">',
          "<div>",
          form("first"),
          "</div>",
          form("second"),
          '<Note title="Inner">',
          form("in-note"),
          "</Note>",
          "</Run>",
          "",
          '<Note title="Outer">',
          form("in-outer"),
          "</Note>",
        ].join("\n"),
      )
      expect(doc.blocks.map((b) => [b.tag, b.id, b.nestedIn])).toEqual([
        ["Form", "config", undefined],
        ["Run", "deploy", undefined],
        ["Form", "first", 1],
        ["Form", "second", undefined],
        ["Note", undefined, undefined],
        ["Form", "in_note", undefined],
        ["Note", undefined, undefined],
        ["Form", "in_outer", undefined],
      ])
      expect(doc.blocks.filter((b) => "nestedIn" in b).map((b) => b.idAsWritten)).toEqual(["first"])
    })
  })

  it("leaves a block in a code fence or inline code as text", () => {
    const doc = parsed('```mdx\n<Run command="rm -rf /" />\n```\n\nInline `<Run />` too.')
    expect(doc.blocks).toEqual([])
  })

  it("keeps HTML elements with their literal props, and literal text expressions as text", () => {
    const doc = parsed('<details open>\n<summary>More</summary>\n\nText {"and more"}\n</details>')
    const details = doc.tree.children?.[0]
    expect(details).toMatchObject({
      type: "mdxJsxFlowElement",
      name: "details",
      props: { open: true },
    })
    expect(JSON.stringify(details)).toContain('"value":"and more"')
    expect(JSON.stringify(doc.tree)).not.toContain("position")
  })

  it("reads the front matter, and keeps the file's line numbers after it", () => {
    const doc = parsed(
      '---\ntitle: Deploy\nrunbooks: ">= 0.30"\n---\n\n<Run id="a" command="ls" />',
    )
    expect(doc.frontMatter).toEqual({ title: "Deploy", runbooks: ">= 0.30" })
    expect(doc.blocks[0]?.span.start.line).toBe(6)
  })

  it("hashes the runbook's source", () => {
    const source = '<Run id="a" command="ls" />'
    const digest = `sha256:${createHash("sha256").update(source).digest("hex")}`
    expect(String(parsed(source).hash.runbook)).toBe(digest)
    expect(parsed(`${source}\n`).hash.combined).not.toBe(parsed(source).hash.combined)
  })

  describe("configuration errors", () => {
    it("reports every error in one pass, in file order, each with its line", () => {
      expect(
        brief(
          errors(
            ['<Run command="ls" />', "", '<Runn id="b" />', "", '<Run id="c" command={5} />'].join(
              "\n",
            ),
          ),
        ),
      ).toEqual([
        [
          "missingId",
          1,
          '<Run> needs an id, such as id="deploy", so other blocks and the runbook\'s tests can name it.',
        ],
        [
          "unknownBlock",
          3,
          "This runbook uses <Runn>, a block that Runbooks 0.31.0 doesn't have. If a later version of Runbooks added it, update Runbooks to use this runbook. Otherwise, check its name.",
        ],
        ["badProp", 5, "the `command` prop of <Run>: Expected string"],
      ])
    })

    it("names the block, the prop and the likely fix", () => {
      const [unknown] = errors('<Runn id="b" />')
      expect(unknown?.location).toMatchObject({
        file: "demo/runbook.mdx",
        block: { tag: "Runn" },
      })
      expect(unknown?.suggestion).toBe("<Run>")

      const [bad] = errors('<Run id="c" args="x" />')
      expect(bad?.location).toMatchObject({ block: { tag: "Run", id: "c" }, prop: "args" })
      expect(bad?.received).toBe("text")
    })

    // An id names its block's credential state folder, so it may not reach
    // outside that folder or share another block's.
    it("refuses an id, a reference or an *AuthId that is not letters, digits, `-` and `_`", () => {
      for (const written of ["../x", "x/.", "a b", "a.b"]) {
        const ids = errors(`<Run id=${JSON.stringify(written)} command="ls" />`)
        expect(ids.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "id"]])
        expect(ids[0]?.message).toContain("must be letters, digits, `-` and `_`")

        const refs = errors(`<Run id="a" command="ls" dependsOn={[${JSON.stringify(written)}]} />`)
        expect(refs.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "dependsOn"]])

        const aliases = errors(`<Run id="a" command="ls" awsAuthId=${JSON.stringify(written)} />`)
        expect(aliases.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "awsAuthId"]])
      }
    })

    // The next two are today's src/domain/exec/blockEnv.test.ts guards, by
    // name: the parser checks the `env` prop's names, as parseBlockEnv did.
    it("refuses a name a shell can't export", () => {
      for (const name of ["1ST", "MY-VAR", "A B", "X=Y", ""]) {
        const found = errors(`<Run id="a" env={{ ${JSON.stringify(name)}: "x", OK: "y" }} />`)
        expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "env"]])
        expect(found[0]?.message).toContain(`not a variable name`)
        expect(found[0]?.message).toEndWith(`(at ${name})`)
      }
    })

    it("refuses the names Runbooks sets for every run", () => {
      for (const name of [
        "RUNBOOK_OUTPUT",
        "RUNBOOK_ENV",
        "RUNBOOK_LOG",
        "RUNBOOK_ERROR_LOG",
        "GENERATED_FILES",
        "REPO_FILES",
      ]) {
        const found = errors(`<Run id="a" env={{ ${name}: "/elsewhere" }} />`)
        expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "env"]])
        expect(found[0]?.message).toContain("a variable Runbooks sets for every script")
        expect(found[0]?.message).toEndWith(`(at ${name})`)
      }
      // A name that only contains a reserved one is the author's.
      expect(
        configErrors(parse('<Run id="a" env={{ MY_RUNBOOK_OUTPUT: "x", REPO_FILES_DIR: "y" }} />')),
      ).toEqual([])
    })

    // Today's blockEnv.test.ts guard for values, by name: parseBlockEnv took
    // a number or a boolean as its text.
    it("takes a number or boolean in env as its text, as a template prints it", () => {
      const doc = parsed(
        '<Run id="a" env={{ PORT: 8080, RATIO: 0.5, DOWN: -1, DEBUG: true, QUIET: false, NAME: "x" }} />',
      )
      expect(doc.blocks[0]?.shared.env).toEqual({
        PORT: "8080",
        RATIO: "0.5",
        DOWN: "-1",
        DEBUG: "true",
        QUIET: "false",
        NAME: "x",
      })
    })

    it("refuses an env value that is not text, a number or a boolean", () => {
      for (const value of ['["a"]', '{ b: "c" }', "null"]) {
        const found = errors(`<Run id="a" env={{ OK: "y", BAD: ${value} }} />`)
        expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "env"]])
        expect(found[0]?.message).toEndWith("(at BAD)")
      }
    })

    it("refuses an env value whose {{ }} Runbooks cannot fill in, naming the variable", () => {
      for (const value of [
        "{{ if .inputs.a }}y{{ end }}",
        "{{ .inputs.a | upper }}",
        '{{ eq .inputs.a "x" }}',
        "{{.Names}}",
        "x {{ .inputs.a",
      ]) {
        const found = errors(
          `<Run id="a" env={{ OK: "{{ .inputs.a }}", BAD: ${JSON.stringify(value)} }} />`,
        )
        expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "env"]])
        expect(found[0]?.message).toEndWith("(at BAD)")
      }
      expect(
        configErrors(
          parse(
            '<Run id="a" env={{ A: "{{- .inputs.a -}}", B: "{{/* note */}}{{ `{{.Names}}` }}" }} />',
          ),
        ),
      ).toEqual([])
    })

    it("refuses an env value that reads an output of a block the runbook does not have", () => {
      expect(
        errors('<Run id="a" env={{ X: "{{ .outputs.nope.k }}" }} />').map((e) => [
          e.code,
          e.location.prop,
        ]),
      ).toEqual([["missingReference", "env"]])
    })

    it("says when a required prop is missing", () => {
      expect(brief(errors('<Clone id="g" />'))).toEqual([
        ["badProp", 1, "<Clone> needs the `url` prop."],
      ])
    })

    it("reports a refused prop once when the block has its own and it is a shared prop too", () => {
      expect(brief(errors('<Note description={42} type="nope" />'))).toEqual([
        ["badProp", 1, "the `description` prop of <Note>: Expected string"],
        [
          "badProp",
          1,
          'the `type` prop of <Note>: Expected "note" | "info" | "warning" | "danger"',
        ],
      ])
      // A block without its own reports it from the shared props.
      expect(brief(errors('<Run id="a" command="ls" title={42} />'))).toEqual([
        ["badProp", 1, "the `title` prop of <Run>: Expected string"],
      ])
    })

    it("refuses a duplicate id, and names the first block's line", () => {
      const found = brief(
        errors(
          [
            '<Run id="deploy" command="a" />',
            '<Run id="deploy" command="b" />',
            '<Run id="create-account" command="c" />',
            '<Run id="create_account" command="d" />',
          ].join("\n\n"),
        ),
      )
      expect(found).toEqual([
        [
          "duplicateId",
          3,
          '<Run> on line 1 already has the id "deploy". Each block needs its own id.',
        ],
        [
          "duplicateId",
          7,
          '"create_account" is the same id as "create-account" on line 5: a hyphen and an underscore are the same in an id. Each block needs its own id.',
        ],
      ])
    })

    it("refuses a prop an alias sets itself, and applies the alias's value", () => {
      expect(brief(errors('<Bash id="b" shell="zsh" command="ls" />'))).toEqual([
        ["lockedProp", 1, "<Bash> sets `shell` itself. Remove the prop, or use <Run>."],
      ])
      const doc = parsed('<Bash id="b" command="ls" />')
      expect(doc.blocks[0]?.tag).toBe("Bash")
      expect(doc.blocks[0]?.block).toBe(SCOPED.Run)
      expect(propsOf(doc.blocks[0])).toMatchObject({ shell: "bash" })
    })

    describe("a value an alias locks that its block refuses", () => {
      const Counted = Schema.Struct({
        count: Schema.optionalKey(Schema.NumberFromString),
        label: Schema.optionalKey(Schema.NonEmptyString),
      })
      const count = defineDisplay({
        name: "Count",
        since: "0.1.0",
        class: "display",
        props: Counted,
        children: { kind: "none" },
        references: {},
        runbookFiles: () => [],
        provides: [],
        effects: [],
      })
      const lockedErrors = (locked: Readonly<Record<string, unknown>>) =>
        configErrors(
          parseRunbook(
            "Some words.\n\n<CountThree />\n",
            {
              Count: count,
              CountThree: { name: "CountThree", since: "0.1.0", of: "Count", locked },
            },
            { file: "demo/runbook.mdx", appVersion: "0.31.0" },
          ),
        )

      it("is the alias's fault, not the author's: the error names the alias, at its element", () => {
        // `3` is `count` decoded, and the parser decodes a lock as written.
        const found = lockedErrors({ count: 3 })
        expect(found[0]?.message).toStartWith(
          "<CountThree> sets `count` itself, to a value <Count> refuses: ",
        )
        expect(found[0]?.message).toEndWith("use <Count> and set `count` yourself.")
        expect(
          found.map((e) => [e.code, e.location.prop, e.location.span.start, e.received]),
        ).toEqual([["badProp", "count", { line: 3, column: 1 }, "a number"]])
      })

      it("names the alias too for a lock its type takes, which only decoding refuses", () => {
        const locked: Alias<typeof Counted>["locked"] = { label: "" }
        const found = lockedErrors(locked)
        expect(found[0]?.message).toStartWith(
          "<CountThree> sets `label` itself, to a value <Count> refuses: ",
        )
        expect(found.map((e) => [e.code, e.location.prop, e.received])).toEqual([
          ["badProp", "label", "text"],
        ])
      })

      it("names the alias, not the author, when the author sets the prop too", () => {
        const found = configErrors(
          parseRunbook(
            '<CountThree count="3" />\n',
            {
              Count: count,
              CountThree: { name: "CountThree", since: "0.1.0", of: "Count", locked: { count: 3 } },
            },
            { file: "demo/runbook.mdx", appVersion: "0.31.0" },
          ),
        )
        expect(found.map((e) => [e.code, e.location.prop, e.location.span.start.column])).toEqual([
          ["badProp", "count", 1],
          ["lockedProp", "count", 13],
        ])
        expect(found[0]?.message).toStartWith("<CountThree> sets `count` itself, to a value")
      })
    })

    it("refuses YAML children its schema refuses with an error for each problem, at its own line", () => {
      const found = errors(
        [
          '<Form id="f">',
          "```yaml",
          "- name: a",
          "  type: nope",
          "- name: b",
          "  type: string",
          "  required: maybe",
          "```",
          "</Form>",
        ].join("\n"),
      )
      // A field's members are by its type, so a type none has is its item's
      // problem, and a setting's of a type it has is that setting's.
      expect(found.map((e) => [e.code, e.location.span.start, e.location.prop])).toEqual([
        ["badChildren", { line: 3, column: 3 }, "variables"],
        ["badChildren", { line: 7, column: 3 }, "variables"],
      ])
      for (const error of found)
        expect(error.message).toStartWith("The YAML in <Form> isn't valid: ")
      expect(found[0]?.message).toEndWith("(at 0).")
      expect(found[1]?.message).toEndWith("(at 1.required).")
    })

    describe("a string field with markdown", () => {
      /** A form whose one field is the string field `rest` sets, written as YAML lines. */
      const markdownForm = (...rest: ReadonlyArray<string>) =>
        ['<Form id="f">', "```yaml", "- name: a", "  type: string", ...rest, "```", "</Form>"].join(
          "\n",
        )

      it("is read when it is multiline and no secret", () => {
        expect(configErrors(parse(markdownForm("  multiline: true", "  markdown: true")))).toEqual(
          [],
        )
      })

      it("is refused without multiline, as a one-line box has no preview", () => {
        const found = errors(markdownForm("  markdown: true"))
        expect(found.map((e) => [e.code, e.location.span.start, e.location.prop])).toEqual([
          ["badChildren", { line: 3, column: 3 }, "variables"],
        ])
        expect(found[0]?.message).toContain(
          "its markdown needs multiline, as a one-line box has no preview",
        )
      })

      it("is refused when it is sensitive, as a preview draws the value in clear", () => {
        const found = errors(
          markdownForm("  multiline: true", "  markdown: true", "  sensitive: true"),
        )
        expect(found.map((e) => [e.code, e.location.span.start, e.location.prop])).toEqual([
          ["badChildren", { line: 3, column: 3 }, "variables"],
        ])
        expect(found[0]?.message).toContain(
          "its markdown can't be sensitive, as a preview draws the value in clear",
        )
      })
    })

    it("refuses YAML children that do not parse, at their line", () => {
      const found = errors('<Form id="i">\n```yaml\n- name: [unclosed\n```\n</Form>')
      expect(found).toHaveLength(1)
      expect(found[0]?.code).toBe("badChildren")
      expect(found[0]?.location.span.start.line).toBe(3)
      expect(found[0]?.location.prop).toBe("variables")
    })

    describe("a page", () => {
      it("is written at the top of the runbook, a fragment's included", () => {
        const doc = parsed(
          '# Intro\n\n<Part title="One">\n\nFirst.\n\n</Part>\n\n<>\n<Part title="Two">\n\nSecond.\n\n</Part>\n</>',
        )
        expect(doc.blocks.map((b) => [b.tag, errorsOf(b)])).toEqual([
          ["Part", []],
          ["Part", []],
        ])
      })

      it("is an error inside a block, another page, an element, a quote or a list, at its line, and keeps its content", () => {
        const doc = parsed(
          [
            '<Part title="Outer">',
            "",
            '<Part title="Inner">',
            "",
            "Inner text.",
            "",
            "</Part>",
            "",
            "</Part>",
            "",
            '<Run id="r" command="ls">',
            "",
            '<Part title="In a task" />',
            "",
            "</Run>",
            "",
            "<div>",
            '<Part title="In an element" />',
            "</div>",
            "",
            '> <Part title="In a quote" />',
            "",
            '- <Part title="In a list" />',
          ].join("\n"),
        )
        const message =
          "A <Part> must be at the top level of the runbook, not inside another block or part."
        expect(doc.blocks.map((b) => [b.tag, brief(errorsOf(b))])).toEqual([
          ["Part", []],
          ["Part", [["nestedPage", 3, message]]],
          ["Run", []],
          ["Part", [["nestedPage", 13, message]]],
          ["Part", [["nestedPage", 18, message]]],
          ["Part", [["nestedPage", 21, message]]],
          ["Part", [["nestedPage", 23, message]]],
        ])
        expect(errorsOf(doc.blocks[1])[0]?.location.block).toEqual({ tag: "Part" })
        const outer = doc.tree.children?.[0]
        expect(outer?.children?.[0]).toMatchObject({
          type: "block",
          index: 1,
          children: [{ type: "paragraph", children: [{ type: "text", value: "Inner text." }] }],
        })
      })
    })

    describe("a block inside a block that shows no markdown", () => {
      it("is an error on the outer block, at the inner block's line, and the runbook opens", () => {
        const doc = parsed(
          '<Clone id="c" url="https://x/y.git">\n\n<Run id="inner" command="ls" />\n\n</Clone>',
        )
        expect(doc.blocks.map((b) => b.tag)).toEqual(["Clone"])
        const [error, ...rest] = errorsOf(doc.blocks[0])
        expect(rest).toEqual([])
        expect(error?.code).toBe("badChildren")
        expect(error?.location.span.start).toEqual({ line: 3, column: 1 })
        expect(error?.location.block).toEqual({ tag: "Clone", id: "c" })
        expect(error?.message).toContain('<Run id="inner">')
        expect(error?.message).toContain("out of <Clone")
      })

      it("is found at any depth in YAML children, and only the outermost one", () => {
        const found = errors(
          [
            '<Form id="f">',
            "```yaml",
            "- name: region",
            "  type: string",
            "```",
            "",
            '> <Run id="deep" command="ls" />',
            "",
            "<Note>",
            "",
            '<Run id="in-note" command="ls" />',
            "",
            "</Note>",
            "</Form>",
          ].join("\n"),
        )
        expect(
          found.map((e) => [e.code, e.location.span.start.line, e.location.block?.tag]),
        ).toEqual([
          ["badChildren", 7, "Form"],
          ["badChildren", 9, "Form"],
        ])
        expect(found[1]?.message).toContain("<Note>")
      })
    })

    it("never quotes what a prop holds, which may be a secret, and says what kind of value it is", () => {
      const SECRET = "fake-secret-7f3a"
      const cases = [
        `<Run id="r" command="ls" env={{ "1BAD": "${SECRET}" }} />`,
        `<Run id="r" command="ls" env={{ A: null, B: "${SECRET}" }} />`,
        `<Run id="r" command="ls" env={{ A: "{{ printf \\"%s\\" \\"${SECRET}\\" }}" }} />`,
        `<Run id="r" command="ls" env={{ A: "x{{${SECRET}}}y" }} />`,
        `<Run id="r" command="ls" env={{ A: "{{ ${SECRET} | x }}" }} />`,
        `<Run id="r" command="ls" env="${SECRET}" />`,
        `<Run id="r" command={["${SECRET}"]} />`,
        `<Run id="r" command="ls" awsAuthId={["${SECRET}"]} />`,
        `<Run id="${SECRET} x" command="ls" />`,
        `<Run id="r" command="ls" dependsOn={["${SECRET} x"]} />`,
        `<Clone id="c" url="u" githubAuthId="${SECRET} x" />`,
      ]
      for (const source of cases) {
        const result = parse(source)
        const found = configErrors(result)
        const warned = result._tag === "Parsed" ? result.document.warnings : result.warnings
        expect(found.length).toBeGreaterThan(0)
        expect(JSON.stringify([...found, ...warned])).not.toContain(SECRET)
      }
      expect(errors(`<Run id="r" command="ls" env="${SECRET}" />`)[0]?.received).toBe("text")
      expect(errors(`<Run id="r" command={["${SECRET}"]} />`)[0]?.received).toBe("a list")
    })

    it("refuses an empty path as a bad prop of its block, and throws nothing", () => {
      expect(
        errors('<Run id="r" path="" />').map((e) => [e.code, e.location.prop, e.location.block]),
      ).toEqual([["badProp", "path", { tag: "Run", id: "r" }]])
    })

    it("refuses a value no block takes", () => {
      expect(brief(errors('<Run id="a" command={/ls/} />'))).toEqual([
        [
          "badProp",
          1,
          "the `command` prop of <Run> holds a regular expression or a bigint, which no block takes.",
        ],
      ])
    })

    it("reports MDX that does not parse, with the line", () => {
      expect(brief(errors('# Title\n\n<Run id="a" command="ls">'))).toEqual([
        ["syntax", 3, "Expected a closing tag for `<Run>` (3:1-3:26)"],
      ])
      expect(brief(errors('# T\n\n<Run a={"x} />'))).toEqual([
        ["syntax", 3, "Unterminated string constant"],
      ])
    })

    it("refuses a runbook that needs another version of Runbooks, with that error alone", () => {
      const source = '---\nrunbooks: ">= 0.40"\n---\n\n<Unknown />'
      expect(brief(errors(source))).toEqual([
        [
          "versionRequired",
          2,
          "This runbook needs Runbooks >= 0.40, and this is Runbooks 0.31.0. Update Runbooks to use it.",
        ],
      ])
    })

    it("puts a requirement's error at its key's line, however the key is written", () => {
      for (const yaml of [
        'title: x\nrunbooks: ">= 0.40"',
        'title: x\n"runbooks": ">= 0.40"',
        "title: x\n'runbooks': \">= 0.40\"",
        '{ title: x,\n  "runbooks": ">= 0.40" }',
      ]) {
        const found = errors(`---\n${yaml}\n---\n\n# Deploy\n`)
        expect(found.map((e) => [e.code, e.location.span.start.line])).toEqual([
          ["versionRequired", 3],
        ])
      }
    })

    it("reports a requirement it can't read, and front matter that isn't YAML", () => {
      expect(brief(errors("---\nruns: 1\nrunbooks: 0.30\n---\n"))).toEqual([
        [
          "versionRequired",
          3,
          'Quote the version of Runbooks in the front matter, as in runbooks: ">= 0.28". YAML reads an unquoted 0.30 as the number 0.3.',
        ],
      ])
      expect(errors("---\ntitle: [Deploy\n---\n")[0]).toMatchObject({ code: "syntax" })
    })
  })

  describe("nesting", () => {
    const TOO_DEEP = `Flatten the runbook: it may nest at most ${MAX_NESTING} levels deep.`
    /** A runbook whose `bottom` is inside `quotes` blockquotes, on line 3. */
    const quoted = (quotes: number) => `# Deep\n\n${"> ".repeat(quotes)}bottom\n`
    /** A runbook whose `bottom` is inside `elements` divs, on line 3. */
    const inElements = (elements: number) =>
      `# Deep\n\n${"<div>".repeat(elements)}bottom${"</div>".repeat(elements)}\n`
    /** A runbook whose last item is inside `lists` lists, from line 3. */
    const listed = (lists: number) =>
      `# Deep\n\n${Array.from({ length: lists }, (_, i) => `${"  ".repeat(i)}- item`).join("\n")}\n`

    it("reads a runbook nested as deep as a runbook may be", () => {
      // The quotes, then the paragraph, then its text, MAX_NESTING levels down.
      expect(parse(quoted(MAX_NESTING - 2))._tag).toBe("Parsed")
    })

    it("refuses a runbook nested deeper, at the first part too deep, with that error alone", () => {
      const found = errors(`${quoted(MAX_NESTING - 1)}\n<Unknown />\n`)
      expect(brief(found)).toEqual([["tooDeep", 3, TOO_DEEP]])
      // The text `bottom`, after the quotes' markers.
      expect(found[0]?.location.span.start.column).toBe(2 * (MAX_NESTING - 1) + 1)
      expect(found[0]?.expected).toStartWith(`at most ${MAX_NESTING} levels of nesting`)
    })

    it("ends the span of the error where the part too deep ends, or where the line that opens too many levels is refused", () => {
      // The text `bottom`: six characters from its start.
      const column = 2 * (MAX_NESTING - 1) + 1
      expect(errors(quoted(MAX_NESTING - 1))[0]?.location.span).toEqual({
        start: { line: 3, column },
        end: { line: 3, column: column + "bottom".length },
      })
      // A line of more quotes than a runbook may nest is refused before it is read: no part spans it, so the error is at the 101st quote.
      const at = { line: 3, column: 2 * MAX_NESTING + 1 }
      expect(errors(quoted(MAX_NESTING + 1))[0]?.location.span).toEqual({ start: at, end: at })
    })

    it("names the first part too deep in the runbook, when two parts are", () => {
      const twice = `${quoted(MAX_NESTING - 1)}\n${"<div>".repeat(MAX_NESTING)}later${"</div>".repeat(MAX_NESTING)}\n`
      expect(brief(errors(twice))).toEqual([["tooDeep", 3, TOO_DEEP]])
    })

    it("refuses elements and lists nested too deep", () => {
      expect(brief(errors(inElements(MAX_NESTING)))).toEqual([["tooDeep", 3, TOO_DEEP]])
      // Each list and its item are a level each.
      expect(errors(listed(MAX_NESTING / 2)).map((error) => error.code)).toEqual(["tooDeep"])
    })

    it("reads a link GFM makes from a character reference at the limit, one level past it, and refuses it a level deeper where it is", () => {
      // micromark reads `&#104;ttps://x.y` as text, and GFM's transform
      // makes it a link after the nesting check, a level below the text.
      // So a runbook at the limit with one is read, MAX_NESTING + 1 deep.
      const linked = (quotes: number) => `# Deep\n\n${"> ".repeat(quotes)}&#104;ttps://x.y/z\n`
      expect(parse(linked(MAX_NESTING - 2))._tag).toBe("Parsed")
      const found = errors(linked(MAX_NESTING - 1))
      expect(brief(found)).toEqual([["tooDeep", 3, TOO_DEEP]])
      expect(found[0]?.location.span.start.column).toBe(2 * (MAX_NESTING - 1) + 1)
    })

    it("refuses a runbook nested deeper than any walk of its tree could go, without running out of stack", () => {
      // A walk that takes a stack frame a level runs out of stack about
      // 5,600 levels down under Node and Electron, and 11,000 to 22,000
      // under Bun, by how far its JIT has compiled the walk. This is past
      // all of them.
      expect(brief(errors(inElements(30_000)))).toEqual([["tooDeep", 3, TOO_DEEP]])
    })
  })

  // acorn reads a nested `[`, `{` or `(` by calling itself. In a new process it ran out of stack at
  // 581 `(` and 632 `[` under Node 24, and at 3,988 and about 4,300 under Bun 1.4, which MDX reported as
  // a syntax error.
  describe("the `[`, `{` and `(` an expression nests", () => {
    const shapes: ReadonlyArray<readonly [string, (depth: number) => string, number]> = [
      [
        "arrays in a prop",
        (depth) => `<Run id="a" args={${"[".repeat(depth)}${"]".repeat(depth)}} />`,
        18,
      ],
      [
        "objects in a prop",
        (depth) => `<Run id="a" env={${"{a:".repeat(depth)}1${"}".repeat(depth)}} />`,
        17,
      ],
      [
        "parentheses in a prop",
        (depth) => `<Run id="a" args={${"(".repeat(depth)}1${")".repeat(depth)}} />`,
        18,
      ],
      [
        "templates in a prop",
        (depth) => `<Run id="a" args={${"`${".repeat(depth)}1${"}`".repeat(depth)}} />`,
        18,
      ],
      ["arrays in the text", (depth) => `{${"[".repeat(depth)}${"]".repeat(depth)}}`, 1],
      [
        "arrays in an ESM block",
        (depth) => `export const a = ${"[".repeat(depth)}${"]".repeat(depth)}`,
        1,
      ],
    ]
    const codesOf = (source: string) =>
      configErrors(parse(`# Deploy\n\n${source}\n`)).map((error) => String(error.code))

    it.each(shapes)("reads %s as deep as MAX_NESTING", (_what, shape) => {
      const codes = codesOf(shape(MAX_NESTING))
      expect(codes).not.toContain("tooDeep")
      expect(codes).not.toContain("syntax")
    })

    it.each(shapes)("refuses %s one level deeper, at the `{`", (_what, shape, column) => {
      const found = errors(`# Deploy\n\n${shape(MAX_NESTING + 1)}\n`)
      expect(found.map((error) => error.code)).toEqual(["tooDeep"])
      expect(found[0]?.location.span.start).toEqual({ line: 3, column })
    })

    // More than acorn reads under Node (632 `[` in a new process, 1,171 after many reads), and
    // fewer than it reads under Bun (about 4,300). More than 3,000 `[` are refused by the markdown pass
    // as too slow (MAX_INLINE_MARKS), before an expression is read.
    it("refuses 2,000 levels, past where acorn's stack runs out under Node, as too deep", () => {
      for (const [, shape] of shapes) {
        expect(codesOf(shape(2_000))).toEqual(["tooDeep"])
      }
    })

    // A chain of arrow functions or conditions nests with no bracket to count, and runs acorn out of
    // stack all the same: at 544 arrows in a new process under Node 24, and 3,511 under Bun 1.4.
    it.each([
      ["arrow functions", (depth: number) => `${"a=>".repeat(depth)}c`],
      ["conditions", (depth: number) => `${"a?b:".repeat(depth)}c`],
    ])("refuses a chain of %s thousands deep as too deep, at the `{`", (_what, chain) => {
      const found = errors(`# Deploy\n\n<Run id="a" args={${chain(20_000)}} />\n`)
      expect(found.map((error) => error.code)).toEqual(["tooDeep"])
      expect(found[0]?.location.span.start).toEqual({ line: 3, column: 18 })
    })

    // The tree of a flat expression is looked at node by node, and a node holds as many parts as an
    // author writes: 248 KB of `1,` is an array of 124,000. Node 24 spreads about 124,000 values into
    // one call and Bun 1.4 about 638,000, past which it throws the `RangeError` a stack that ran out does.
    it.each([
      ["elements of an array", (count: number) => `[${"1,".repeat(count)}1]`],
      ["holes of an array", (count: number) => `[${",".repeat(count)}]`],
      ["arguments of a call", (count: number) => `f(${"a,".repeat(count)}a)`],
    ])("reads the %s past where one call takes them spread, not as too deep", (_what, flat) => {
      const codes = codesOf(`{${flat(spreadLimit() + 1_000)}}`)
      expect(codes).not.toContain("tooDeep")
      expect(codes).not.toContain("syntax")
    })

    it("refuses a chain of arrow functions in an ESM block as too deep, at its first character", () => {
      const found = errors(`export const a = ${"a=>".repeat(20_000)}c\n\n# Deploy\n`)
      expect(found.map((error) => error.code)).toEqual(["tooDeep"])
      expect(found[0]?.location.span.start).toEqual({ line: 1, column: 1 })
    })

    it("reads a list of 500 options, which is long and nests little", () => {
      const options = Array.from({ length: 500 }, (_, i) => `{ value: "v${i}", label: [("L")] }`)
      expect(codesOf(`<Run id="a" args={[${options.join(", ")}]} />`)).not.toContain("tooDeep")
    })

    it("counts the deepest place, as a pair that is closed no longer nests", () => {
      const down = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`
      // Two of MAX_NESTING - 1 side by side in one are MAX_NESTING deep, and two of MAX_NESTING one more.
      const side = (levels: number) =>
        codesOf(`<Run id="a" args={[${down(levels)}, ${down(levels)}]} />`)
      expect(side(MAX_NESTING - 1)).not.toContain("tooDeep")
      expect(side(MAX_NESTING)).toContain("tooDeep")
    })
  })

  describe("the time its expressions take to read", () => {
    /** The most a runbook that is refused may take to be, in milliseconds: far past what it takes, far below what it took. */
    const MOST_MILLIS = 3_000
    /** `source` parsed, and the codes of its errors, with how long that took. */
    const timed = (source: string) => {
      const began = performance.now()
      const found = configErrors(parse(source))
      return { codes: found.map((error) => String(error.code)), millis: performance.now() - began }
    }

    it("refuses a chain of template literals that reads minutes, at the expression, within a moment", () => {
      // MDX reads the expression so far at each `}`: 80 KB of this took 40 s.
      const chain = '<Run id="a" env={{ A: ' + "`${x}`+".repeat(12_000) + "`x` }} />\n"
      expect(chain.length).toBeGreaterThan(80_000)
      const { codes, millis } = timed(`# Deploy\n\n${chain}`)
      expect(codes).toEqual(["tooSlow"])
      expect(millis).toBeLessThan(MOST_MILLIS)
      const [error] = errors(`# Deploy\n\n${chain}`)
      // At the `{` of the expression, in the prop `env`.
      expect(error?.location.span.start).toEqual({ line: 3, column: 17 })
    }, 90_000)

    it("refuses an env of thousands of references, 130 KB, and braces nested thousands deep, each within a moment", () => {
      const keys = Array.from({ length: 4_000 }, (_, i) => `K${i}: "{{ .outputs.b.v${i} }}"`)
      expect(timed(`<Run id="a" env={{ ${keys.join(", ")} }} />\n`).codes).toEqual(["tooSlow"])
      // Nested deeper than an expression may be, it is refused for that and not for its time.
      const nested = `<Run id="a" env={{ A: ${"{a:".repeat(8_000)}1${"}".repeat(8_000)} }} />\n`
      const { codes, millis } = timed(nested)
      expect(codes).toEqual(["tooDeep"])
      expect(millis).toBeLessThan(MOST_MILLIS)
    }, 90_000)

    it("refuses an expression of many nodes over many lines, whose positions each take a walk of its lines", () => {
      const lines = `<Run id="a" args={[\n${"1,\n".repeat(16_000)}1]} />\n`
      expect(timed(lines).codes).toEqual(["tooSlow"])
    })

    it("refuses an ESM block of many nodes at its first character, where MDX places it at column 0", () => {
      const [error] = errors(`export const a = [\n${"1,\n".repeat(16_000)}1]\n\n# Deploy\n`)
      expect(error?.code).toBe("tooSlow")
      expect(error?.location.span.start).toEqual({ line: 1, column: 1 })
    })

    it("reads an env of 300 references, and a list of 500 options, as a runbook may write them", () => {
      const keys = Array.from({ length: 300 }, (_, i) => `K${i}: "{{ .outputs.b.v${i} }}"`)
      expect(timed(`<Run id="a" env={{ ${keys.join(", ")} }} />\n`).codes).not.toContain("tooSlow")
      const options = Array.from({ length: 500 }, (_, i) => `{ value: "v${i}", label: "L${i}" }`)
      expect(timed(`<Run id="a" args={[\n${options.join(",\n")}\n]} />\n`).codes).not.toContain(
        "tooSlow",
      )
    })
  })

  describe("the time its markdown takes to read", () => {
    /** The most a runbook that is refused may take to be, in milliseconds: far past what it takes, far below what it took. */
    const MOST_MILLIS = 1_000
    const timed = (source: string) => {
      const began = performance.now()
      const found = configErrors(parse(source))
      return { codes: found.map((error) => String(error.code)), millis: performance.now() - began }
    }

    it("refuses a list of 60,000 items within a moment", () => {
      const { codes, millis } = timed(`# Deploy\n\n${"- x\n".repeat(60_000)}`)
      expect(codes).toEqual(["tooSlow"])
      expect(millis).toBeLessThan(MOST_MILLIS)
    }, 30_000)

    it("refuses a list of numbered items the same, however it is spread over the runbook", () => {
      expect(timed(`# Deploy\n\n${"1. x\n\n".repeat(30_000)}`).codes).toEqual(["tooSlow"])
    })

    it.each([
      ["a list in a quote", "> - a\n"],
      ["a numbered list in a quote", "> 1. a\n"],
      ["a list in a quote in a quote", "> > - a\n"],
    ])("refuses %s of 6,000 items, as one outside a quote", (_what, line) => {
      expect(timed(`# Deploy\n\n${line.repeat(6_000)}`).codes).toEqual(["tooSlow"])
    })

    it.each([
      ["links nested 16,000 deep", "[".repeat(16_000) + "]".repeat(16_000)],
      ["emphasis opened and closed 8,000 times", "**a ".repeat(4_000) + "a** ".repeat(4_000)],
      ["a table of 16,000 rows", `| a |\n|---|\n${"| 1 |\n".repeat(16_000)}`],
    ])("refuses %s, within a moment", (_what, text) => {
      const { codes, millis } = timed(`# Deploy\n\n${text}\n`)
      expect(codes).toEqual(["tooSlow"])
      expect(millis).toBeLessThan(MOST_MILLIS)
    })

    it.each([
      // micromark took 18.5 s to read these and refuse them, and more than twice that at 256 KiB.
      ["16,000 `- `", "- ".repeat(16_000)],
      ["120,000 `>`", ">".repeat(120_000)],
    ])(
      "refuses a line of %s as nested too deep, within a moment",
      (_what, line) => {
        const { codes, millis } = timed(`# Deploy\n\n${line}a\n`)
        expect(codes).toEqual(["tooDeep"])
        expect(millis).toBeLessThan(MOST_MILLIS)
      },
      90_000,
    )

    it.each([
      ["a fence in a list item, which ends with the item", "- a\n  ```\n"],
      ["a fence in a quote in a list item", "- a\n  > ```\n> "],
    ])("counts what follows %s", (_what, before) => {
      // micromark reads the emphasis after the fence, which ended with the item before it.
      expect(timed(`# Deploy\n\n${before}${"*a_".repeat(6_000)}\n`).codes).toEqual(["tooSlow"])
    })

    it("names the item or mark where a runbook passed the limit, and what the limit is", () => {
      const [item] = errors(`# Deploy\n\n${"- x\n".repeat(6_000)}`)
      expect(item?.code).toBe("tooSlow")
      // The 5,001st item.
      expect(item?.location.span.start).toEqual({ line: 5_003, column: 1 })
      expect(item?.message).toContain("5,000 list items")
      // Three characters for each, the 3,001st `*` the first of its three.
      const [mark] = errors(`# Deploy\n\n${"*a ".repeat(3_001)}`)
      expect(mark?.code).toBe("tooSlow")
      expect(mark?.location.span.start).toEqual({ line: 3, column: 9_001 })
      expect(mark?.message).toContain("3,000 link, emphasis and table characters")
    })

    it("reads a runbook of 4,000 list items, and of 2,400 links and emphases, as one may be written", () => {
      expect(timed(`# Deploy\n\n${"- x\n".repeat(4_000)}`).codes).not.toContain("tooSlow")
      expect(timed(`# Deploy\n\n${"[a](b) *c* ".repeat(800)}\n`).codes).not.toContain("tooSlow")
      // A word with underscores marks no emphasis, nor does a fenced block hold any.
      expect(timed(`# Deploy\n\n${"AWS_ACCESS_KEY_ID ".repeat(2_000)}\n`).codes).not.toContain(
        "tooSlow",
      )
      expect(
        timed(`# Deploy\n\n\`\`\`sh\n${"* a | [b] ~ _c\n".repeat(4_000)}\`\`\`\n`).codes,
      ).not.toContain("tooSlow")
    })
  })

  describe("scripts", () => {
    /** A task whose `command` prop or `path` file is its script, as Command's is. */
    const SCRIPT_REGISTRY = {
      ...TOY_REGISTRY,
      Sh: defineTask({
        ...TOY_REGISTRY.Run,
        name: "Sh",
        scripts: (p) =>
          p.command !== undefined
            ? [{ _tag: "Prop", prop: "command" }]
            : p.path !== undefined
              ? [{ _tag: "File", path: p.path }]
              : [],
      }),
    }
    const found = (text: string, path = "scripts/use.sh"): FileFact => ({
      _tag: "Found",
      hash: toHash(`sha256:${createHash("sha256").update(text).digest("hex")}`),
      texts: [{ path, text, bytes: Buffer.from(text), mode: 0o644 }],
    })
    const withScripts = (source: string, script?: string) =>
      parseRunbook(
        source,
        SCRIPT_REGISTRY,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        new Map(script === undefined ? [] : [[toPath("scripts/use.sh"), found(script)]]),
      )
    const edgesFrom = (result: ReturnType<typeof parseRunbook>) =>
      result._tag === "Parsed" ? result.document.edges.map((edge) => edge.from) : "refused"

    it("reads no `{{ }}` in a script prop as a reference: no edge, no error", () => {
      const result = withScripts(
        [
          '<Sh id="a" command="true" outputs={["b"]} />',
          `<Sh id="gen" command='echo "{{ .outputs.a.b }}" {{ .inputs.region }}\ncat > ci.yml <<"EOF"\nrun: echo \${{ steps.a.outputs.b }} {{ .outputs.gone.k }}\nEOF' />`,
          '<Run id="old" command="{{ .outputs.a.b }}" />',
        ].join("\n\n"),
      )
      expect(configErrors(result)).toEqual([])
      // A block that does not name its scripts, the toy Run here, still reads its props' references.
      expect(edgesFrom(result)).toEqual([2])
    })

    it("reads a script block's other own props as references when its props are accepted", () => {
      const result = withScripts(
        [
          '<Sh id="a" command="true" outputs={["k"]} />',
          `<Sh id="b" shell="{{ .outputs.a.k }}" command='echo {{ .outputs.a.k }}' />`,
        ].join("\n\n"),
      )
      expect(configErrors(result)).toEqual([])
      expect(edgesFrom(result)).toEqual([1])
    })

    it("keeps each input a block's props read once, in the order written, and none a script, a title or a description reads", () => {
      const result = withScripts(
        `<Sh id="gen" title="{{ .inputs.name }}" description="{{ .inputs.note }}" shell="{{ .inputs.shell }}" env={{ A: "{{ .inputs.tags.env }}", B: "{{ .inputs.shell }}" }} command='echo {{ .inputs.region }}' />`,
      )
      expect(configErrors(result)).toEqual([])
      expect(
        result._tag === "Parsed" && result.document.blocks[0]!.inputs.map(({ path }) => path),
      ).toEqual(["shell", "tags.env"])
    })

    it("keeps an input two props read at the first place that gives it, the prop and the span of that one", () => {
      // A block's own props come before its shared ones, as `inputs` lists them.
      const result = withScripts(
        `<Sh id="gen" shell="{{ .inputs.region }}" env={{ A: "{{ .inputs.region }}" }} command='ls' />`,
      )
      expect(configErrors(result)).toEqual([])
      expect(
        result._tag === "Parsed" &&
          result.document.blocks[0]!.inputs.map(({ path, prop, span }) => [
            path,
            prop,
            span.start.column,
          ]),
      ).toEqual([["region", "shell", 14]])
    })

    it("reads none of a script block's own props when they are refused, only its shared ones", () => {
      const result = withScripts(
        `<Sh id="gen" outputs={5} env={{ X: "{{ .outputs.gone.k }}" }} command='echo {{ .outputs.gone.k }}' />`,
      )
      expect(configErrors(result).map((error) => [error.code, error.location.prop])).toEqual([
        ["badProp", "outputs"],
        ["missingReference", "env"],
      ])
    })

    it("reads no `{{ }}` in a script file as a reference, though the same file read by another block is", () => {
      const result = withScripts(
        [
          '<Sh id="a" command="true" outputs={["k"]} />',
          '<Sh id="b" path="scripts/use.sh" />',
          '<Run id="c" path="scripts/use.sh" />',
        ].join("\n\n"),
        '#!/usr/bin/env bash\nuse "{{ .outputs.a.k }}" {{ if .inputs.x }}\n',
      )
      expect(configErrors(result)).toEqual([])
      expect(edgesFrom(result)).toEqual([2])
    })

    const warningsOf = (result: ReturnType<typeof parseRunbook>) =>
      result._tag === "Parsed" ? result.document.warnings : result.warnings

    // Earlier versions filled these in; now the script gets the text, and the run misbehaves.
    it("warns at each `{{ .inputs }}` and `{{ .outputs }}` reference in a script, and the block still runs", () => {
      const result = withScripts(
        [
          '<Sh id="a" command="true" outputs={["k"]} />',
          `<Sh id="b" command='aws s3 mb "s3://{{ .inputs.bucket }}"' />`,
          '<Sh id="c" path="scripts/use.sh" />',
        ].join("\n\n"),
        '#!/usr/bin/env bash\necho ready\ndeploy --tag "{{ .outputs.a.k }}"\n',
      )
      expect(configErrors(result)).toEqual([])
      expect(result._tag === "Parsed" && result.document.blocks.map((node) => node._tag)).toEqual([
        "Configured",
        "Configured",
        "Configured",
      ])
      const warnings = warningsOf(result)
      expect(
        warnings.map(({ code, location: { file, span, block, prop } }) => [
          code,
          file,
          span.start.line,
          span.start.column,
          block?.id,
          prop,
        ]),
      ).toEqual([
        ["referenceInScript", "demo/runbook.mdx", 3, 12, "b", "command"],
        ["referenceInScript", "demo/scripts/use.sh", 3, 18, "c", "path"],
      ])
      // What the author acts on: the `env` entry that passes the value instead.
      expect(warnings[0]?.message).toContain('env={{ bucket: "{{ .inputs.bucket }}" }}')
      expect(warnings[1]?.message).toContain('env={{ k: "{{ .outputs.a.k }}" }}')
    })

    // The rule tells another tool's `{{ }}` by what it holds, not by where it
    // is: a heredoc in an earlier version's script was filled in as well.
    it("warns at a reference in a heredoc, once per reference an inline script holds", () => {
      const result = withScripts(
        `<Sh id="b" command={\`cat > app.env <<'EOF'\nNAME={{ .inputs.name }}\nALSO={{ .inputs.name }}\nEOF\`} />`,
      )
      expect(
        warningsOf(result).map(({ code, message }) => [code, message.includes("name")]),
      ).toEqual([["referenceInScript", true]])
    })

    it("gives no warning for another tool's `{{ }}` in a script, or for a reference in a prop that is no script", () => {
      const result = withScripts(
        [
          '<Sh id="a" command="true" outputs={["k"]} />',
          `<Sh id="docker" command="docker ps --format '{{.Names}}'" />`,
          [
            `<Sh id="files" shell="{{ .outputs.a.k }}" command={\`cat > values.yaml <<'EOF'`,
            "image: {{ .Values.image.tag }}",
            "env: {{ .Values.inputs.env }}",
            "EOF",
            "cat > deploy.yml <<'EOF'",
            // Escaped as a template literal in MDX needs: the script holds `${{ ... }}`.
            "run: echo \\${{ github.event.inputs.env }} \\${{ steps.a.outputs.b }}",
            "EOF`} />",
          ].join("\n"),
          '<Run id="other" command="echo {{ .inputs.region }}" />',
        ].join("\n\n"),
      )
      expect(configErrors(result)).toEqual([])
      expect(warningsOf(result)).toEqual([])
    })

    // In each, `.inputs` or `.outputs` goes on from what is before it: another tool's value.
    it("gives no warning for a `.inputs` or `.outputs` after `)`, `]` or `.`", () => {
      const result = withScripts(
        `<Sh id="b" command={\`echo {{ (index .x "a").inputs.y }} \\\${{ needs['b'].outputs.c.d }} {{ ..inputs.e }}\`} />`,
      )
      expect(configErrors(result)).toEqual([])
      expect(warningsOf(result)).toEqual([])
    })

    // A field of another value, not the values whole: the name goes on past `inputs` or `outputs`.
    it("gives no warning for a name that only starts with inputs or outputs, and warns at the two themselves", () => {
      const named = withScripts(
        "<Sh id=\"b\" command='echo {{ .inputsfoo }} {{ .outputsDir }} {{ .inputs_x }} {{ .outputs2.k }}' />",
      )
      expect(warningsOf(named)).toEqual([])
      const whole = withScripts("<Sh id=\"b\" command='echo {{ .inputs }} {{ .outputs }}' />")
      expect(warningsOf(whole)).toHaveLength(2)
    })

    it("warns at a reference a function or an `if` takes", () => {
      const result = withScripts(
        "<Sh id=\"b\" command='{{ if .inputs.x }}on{{ end }} {{ upper .inputs.y }}' />",
      )
      expect(
        warningsOf(result).map(({ message }) => message.match(/`\{\{ [^`]* \}\}`/)?.[0]),
      ).toEqual(["`{{ .inputs.x }}`", "`{{ .inputs.y }}`"])
    })

    // Each is a value of its own to move into `env`, though both end in the same name.
    it("warns once per reference an inline script holds, not once per variable it suggests, each as written", () => {
      const result = withScripts(
        "<Sh id=\"b\" command='echo {{ .inputs.name }} {{ .outputs.a-b.name }} {{ .inputs.name }}' />",
      )
      expect(
        warningsOf(result).map(({ message }) => message.match(/`\{\{ [^`]* \}\}`/)?.[0]),
      ).toEqual(["`{{ .inputs.name }}`", "`{{ .outputs.a-b.name }}`"])
    })

    it("tells apart two references that read one key of two blocks, or that share their first 60 characters", () => {
      const long = "x".repeat(60)
      const result = withScripts(
        `<Sh id="b" command='echo {{ .outputs.a.name }} {{ .outputs.c.name }} {{ .inputs.${long}1 }} {{ .inputs.${long}2 }}' />`,
      )
      expect(warningsOf(result)).toHaveLength(4)
    })

    // The author acts on the words: a read of the values whole has no one value to pass.
    it("words a read of the values whole as each value it reads, and a reference as the value it holds", () => {
      const [whole] = warningsOf(withScripts("<Sh id=\"c\" command='echo {{ .inputs }}' />"))
      expect(whole?.message).toContain("script reads `.inputs` in a `{{ }}`")
      expect(whole?.message).toContain("Pass each value it reads in `env`")
      expect(whole?.message).toContain("read the variable NAME in the script")
      expect(whole?.message).not.toContain("holds")
      const [one] = warningsOf(withScripts("<Sh id=\"c\" command='echo {{ .inputs.bucket }}' />"))
      expect(one?.message).toContain("script holds `{{ .inputs.bucket }}`")
      expect(one?.message).toContain("Pass the value in `env`")
      expect(one?.message).toContain("read the variable bucket in the script")
      expect(one?.message).not.toContain("each value it reads")
      expect(one?.message).not.toContain("reads `")
    })

    it("names the `env` variable for a reference by its last name, or VALUE when a variable can't take it", () => {
      const result = withScripts(
        "<Sh id=\"b\" command='echo {{ .inputs.tags.env }} {{ .inputs.my-field }} {{ .inputs.RUNBOOK_X }}' />",
      )
      const messages = warningsOf(result).map(({ message }) => message)
      expect(messages).toHaveLength(3)
      expect(messages[0]).toContain('env={{ env: "{{ .inputs.tags.env }}" }}')
      expect(messages[1]).toContain('env={{ VALUE: "{{ .inputs.my-field }}" }}')
      expect(messages[2]).toContain('env={{ VALUE: "{{ .inputs.RUNBOOK_X }}" }}')
    })

    // There the author finds each one to move.
    it("warns at every reference in a script file, each at its own line", () => {
      const result = withScripts(
        '<Sh id="c" path="scripts/use.sh" />',
        'echo "{{ .inputs.a }}"\necho "{{ .inputs.b }}"\necho "{{ .inputs.a }}"\n',
      )
      expect(
        warningsOf(result).map(({ location: { file, span } }) => [file, span.start.line]),
      ).toEqual([
        ["demo/scripts/use.sh", 1],
        ["demo/scripts/use.sh", 2],
        ["demo/scripts/use.sh", 3],
      ])
    })

    // Earlier versions filled these in too: each reads the values whole, or by a key a function takes.
    it("warns at a `.inputs` or `.outputs` a script reads whole", () => {
      const result = withScripts(
        '<Sh id="c" path="scripts/use.sh" />',
        [
          'echo {{ index .inputs "x" }}',
          "echo {{ .inputs }}",
          "echo {{ toJson .inputs }}",
          "{{ range $k, $v := .inputs }}echo $k{{ end }}",
          'echo {{ index .outputs "b" "k" }}',
          "echo {{ .outputs.b }}",
        ].join("\n"),
      )
      const warnings = warningsOf(result)
      expect(warnings.map(({ code, location: { span } }) => [code, span.start.line])).toEqual(
        [1, 2, 3, 4, 5, 6].map((line) => ["referenceInScript", line]),
      )
      // What the author acts on: the value to move, and an `env` entry to write for each.
      expect(warnings[0]?.message).toContain("`.inputs`")
      expect(warnings[0]?.message).toContain('env={{ NAME: "{{ .inputs.NAME }}" }}')
      expect(warnings[4]?.message).toContain("`.outputs`")
      expect(warnings[4]?.message).toContain('env={{ NAME: "{{ .outputs.BLOCK.NAME }}" }}')
    })

    // Each is another tool's: its `inputs` or `outputs` goes on from a name, or has no dot.
    it("gives no warning for another tool's template that names inputs or outputs", () => {
      const result = withScripts(
        '<Sh id="c" path="scripts/use.sh" />',
        [
          "docker inspect -f '{{json .Config.Labels.inputs}}' web",
          "docker inspect -f '{{ .State.outputs }}' web",
          "echo '${{ inputs.env }}' '${{ needs.b.outputs.x }}' '${{ fromJSON(needs.a.outputs.matrix).include }}'",
          "echo '{{ inputs.x }} {{ outputs.a.b }} {{ item.outputs.foo.bar }}'",
          "echo '{{#inputs}}{{.}}{{/inputs}}'",
          'ansible -m debug -a "msg={{ hostvars.inputs.x }}"',
          "echo '{{ $labels.inputs }} {{ .Labels.outputs.x.y }} {{ $.Params.outputs.a.b }}'",
          "awk '{{print $1}}' f",
          "echo '{{ \"{{ .inputs.x }}\" }}' '{{/* .inputs.x */}}'",
        ].join("\n"),
      )
      expect(warningsOf(result)).toEqual([])
    })

    // A script that writes a template for a later fill means its reference: the shell's quotes split it.
    it("gives no warning for a reference whose braces the shell's quotes split, or in an earlier version's escape", () => {
      const result = withScripts(
        '<Sh id="c" path="scripts/use.sh" />',
        [
          "echo '{''{ .inputs.name }}' > name.tmpl",
          "open='{''{'",
          "cat > region.tmpl <<EOF",
          "${open} .inputs.region }}",
          "EOF",
          "echo '{{`{{ .inputs.name }}`}}'",
        ].join("\n"),
      )
      expect(warningsOf(result)).toEqual([])
    })

    // A file a block names may hold a MiB, so a message quoting it whole, four
    // times, could fill what lists the warnings.
    it("quotes at most 60 characters of each name the script warning holds", () => {
      const result = withScripts(
        [
          '<Sh id="c" path="scripts/use.sh" />',
          `<Sh id="${"i".repeat(100_000)}" command='echo {{ .inputs.x }}' />`,
        ].join("\n\n"),
        `echo "{{ .inputs.${"a".repeat(900_000)} }}"\n`,
      )
      const messages = warningsOf(result).map(({ message }) => message)
      expect(messages).toHaveLength(2)
      for (const message of messages) expect(message.length).toBeLessThan(MAX_QUOTING_MESSAGE)
      expect(messages[1]).toContain(`{{ .inputs.${"a".repeat(60)}… }}`)
      expect(messages[0]).toContain(`<Sh id="${"i".repeat(60)}…">`)
    })

    it("quotes at most 60 characters of the block and the key of an output the script warning holds", () => {
      const result = withScripts(
        '<Sh id="c" path="scripts/use.sh" />',
        `echo "{{ .outputs.${"b".repeat(100_000)}.${"k".repeat(100_000)} }}"\n`,
      )
      const messages = warningsOf(result).map(({ message }) => message)
      expect(messages).toHaveLength(1)
      expect(messages[0]?.length).toBeLessThan(MAX_QUOTING_MESSAGE)
      expect(messages[0]).toContain(`{{ .outputs.${"b".repeat(60)}….${"k".repeat(60)}… }}`)
      // A cut name makes no entry to copy.
      expect(messages[0]).not.toContain("env={{")
    })

    // A name cut at 60 characters ends in `…`, which no variable or template holds: an entry with one would not paste.
    it("shows the `env` entry to copy only when no name in it is cut", () => {
      const long = "n".repeat(100)
      const result = withScripts(
        `<Sh id="b" command='echo {{ .inputs.${long} }} {{ .outputs.a.${long} }} {{ .outputs.${long}.k }} {{ .inputs.short }}' />`,
      )
      const messages = warningsOf(result).map(({ message }) => message)
      expect(messages).toHaveLength(4)
      for (const message of messages.slice(0, 3)) {
        expect(message).toContain("Pass the value in `env`")
        expect(message).toContain(
          "and read its variable in the script. A name in it is too long to show the entry.",
        )
        expect(message).not.toContain("env={{")
      }
      expect(messages[3]).toContain('env={{ short: "{{ .inputs.short }}" }}')
      expect(messages[3]).not.toContain("too long to show")
    })

    it("counts the references in scripts past the warnings it lists", () => {
      const references = Array.from(
        { length: MAX_WARNINGS + 2 },
        (_, index) => `{{ .inputs.a${index} }}`,
      )
      const warnings = warningsOf(
        withScripts(`<Sh id="b" command='echo ${references.join(" ")}' />`),
      )
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        "And 2 more references in scripts from here on, not listed one by one.",
      )
    })

    // A file a block names may hold a MiB, and the parse runs when a runbook
    // opens, before it is trusted: a warning built for each reference holds
    // about 1.6 KB of a reference's 16 bytes.
    it("builds no more warnings for a script file of 62,500 references than it lists, and counts the rest", () => {
      const references = 62_500
      const built = warningsBuilt(() =>
        withScripts('<Sh id="c" path="scripts/use.sh" />', "{{ .inputs.a }}\n".repeat(references)),
      )
      // Those it lists, the one past them that places the count, and the count itself.
      expect(built.count).toBeLessThanOrEqual(MAX_WARNINGS + 2)
      const warnings = warningsOf(built.result)
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${references - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
    })

    // Each block that names a file warns at its own references, but the file is the same text.
    it("reads a script file once, however many blocks name it, and counts each block's references", () => {
      const read = spyOn(templateReferencesModule, "rootReads")
      try {
        const warnings = warningsOf(
          withScripts(
            ["a", "b", "c"].map((name) => `<Sh id="${name}" path="scripts/use.sh" />`).join("\n\n"),
            "{{ .inputs.a }}\n".repeat(150),
          ),
        )
        expect(read.mock.calls).toHaveLength(1)
        expect(warnings.at(-1)?.message).toBe(
          `And ${3 * 150 - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
        )
      } finally {
        read.mockRestore()
      }
    })

    /** `count` blocks that name `scripts/use.sh`, one per paragraph. */
    const namingTheFile = (count: number) =>
      Array.from({ length: count }, (_, n) => `<Sh id="b${n}" path="scripts/use.sh" />`).join(
        "\n\n",
      )

    // What a file costs must not grow with the blocks that name it: 6,000
    // blocks naming a MiB of references built 606,000 warnings, about 1.3 GB,
    // that the document never lists.
    it("builds no more warnings for a script file than it lists, however many blocks name it, and counts the rest", () => {
      const blocks = 40
      const built = warningsBuilt(() =>
        withScripts(namingTheFile(blocks), "{{ .inputs.a }}\n".repeat(150)),
      )
      // Those it lists, the one past them that places the count, and the count itself.
      expect(built.count).toBeLessThanOrEqual(MAX_WARNINGS + 2)
      const warnings = warningsOf(built.result)
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${blocks * 150 - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
    })

    /**
     * A runbook of `files` blocks, each naming a script file of its own, of
     * `references` references each. The files are `scripts/f00000.sh` and
     * on, so they sort as the blocks that name them are written.
     */
    const namingFiles = (files: number, references: number) => {
      const text = "{{ .inputs.a }}\n".repeat(references)
      const paths = Array.from(
        { length: files },
        (_, n) => `scripts/f${String(n).padStart(5, "0")}.sh`,
      )
      return parseRunbook(
        paths.map((path, n) => `<Sh id="b${n}" path="${path}" />`).join("\n\n"),
        SCRIPT_REGISTRY,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        new Map(paths.map((path) => [toPath(path), found(text, path)])),
      )
    }

    // The files a runbook names are as many as it has blocks, and each holds references of its own:
    // 1,000 files of 101 built 101,000 warnings that the document never lists.
    it("builds no more warnings for the script files of a runbook than it lists, however many files there are, and counts the rest", () => {
      const [files, references] = [1_000, 101]
      const built = warningsBuilt(() => namingFiles(files, references))
      // Those it lists, the one past them that places the count, and the count itself.
      expect(built.count).toBeLessThanOrEqual(MAX_WARNINGS + 2)
      const warnings = warningsOf(built.result)
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${files * references - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
      // The first references of the first file, in the order they are written.
      const listed = warnings.slice(0, MAX_WARNINGS)
      expect(listed.map(({ location }) => location.file)).toEqual(
        Array.from({ length: MAX_WARNINGS }, () => "demo/scripts/f00000.sh"),
      )
      expect(listed.map(({ location }) => location.span.start.line)).toEqual(
        Array.from({ length: MAX_WARNINGS }, (_, n) => n + 1),
      )
      // The count is placed at the first reference not listed.
      expect(warnings.at(-1)?.location).toMatchObject({
        file: "demo/scripts/f00000.sh",
        span: { start: { line: MAX_WARNINGS + 1 } },
      })
    })

    // A runbook file is read before it is trusted, and each `<Sh path="…" />` in it names a file of
    // its own: 10,000 of them, of 101 references each, are a million warnings to filter.
    it("parses a runbook that names 10,000 script files of 101 references each", () => {
      const files = 10_000
      const result = namingFiles(files, 101)
      expect(result._tag).toBe("Parsed")
      const warnings = warningsOf(result)
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${files * 101 - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
    }, 60_000)

    it("warns for the first blocks that name a file, and counts the references of the rest", () => {
      // Three references a block: the 34th block holds the 101st, the last one built.
      const blocks = 40
      const warnings = warningsOf(withScripts(namingTheFile(blocks), "{{ .inputs.a }}\n".repeat(3)))
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${blocks * 3 - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
    })
  })

  describe("which errors refuse the runbook", () => {
    // What a reference names is written by the author, of any length: each name a message
    // quotes is cut and marked, as a block's id is.
    it("quotes at most 60 characters of each name a reference that has no block, or no output, is refused with", () => {
      const name = "n".repeat(100_000)
      const key = "k".repeat(100_000)
      const cut = (letter: string) => `${letter.repeat(60)}…`
      const refused = (source: string) => {
        const [error, ...rest] = errors(source)
        expect(rest).toEqual([])
        expect(error?.message.length).toBeLessThan(MAX_QUOTING_MESSAGE)
        return error?.message ?? ""
      }
      expect(refused(`<Run id="a" command="ls" dependsOn={["${name}"]} />`)).toContain(
        `names "${cut("n")}"`,
      )
      const missing = refused(`<Run id="a" command="echo {{ .outputs.${name}.${key} }}" />`)
      expect(missing).toContain(`{{ .outputs.${cut("n")}.${cut("k")} }}`)
      expect(missing).toContain(`no block has the id "${cut("n")}"`)
      expect(
        refused(
          `<Run id="b" command="ls" />\n\n<Run id="a" command="echo {{ .outputs.b.${key} }}" />`,
        ),
      ).toContain(`doesn't declare \`${cut("k")}\``)
      // A show condition names the output it reads in its own words.
      const shown = refused(
        `<Run id="a" command="ls" />\n\n<When of="a" key="${key}" is={["x"]}>shown</When>`,
      )
      expect(shown).toContain(`<When> reads a.${cut("k")}, and`)
      expect(refused(`<When of="${name}" key="${key}" is={["x"]}>shown</When>`)).toContain(
        `<When> reads ${cut("n")}.${cut("k")}, and no block has the id`,
      )
    })

    // An id, a prop's name or a tag is the author's, of any length, and each message that names one
    // quotes the start of it, as the messages about a reference do.
    it("quotes at most 60 characters of an id, a prop's name or a tag the runbook gives, in the message that names it", () => {
      const long = "x".repeat(80_000)
      const cut = (name: string) => `${name.slice(0, 60)}…`
      const only = (found: ReadonlyArray<ConfigError | ConfigWarning>, code: string) => {
        const [first, ...rest] = found.filter((problem) => problem.code === code)
        expect(rest).toEqual([])
        expect(first?.message.length).toBeLessThan(MAX_QUOTING_MESSAGE)
        return first?.message
      }
      const run = (named: string) => `<Run id="${named}" command="ls" />`
      // The same id, and ids that differ only in a hyphen where the other has an underscore.
      expect(only(errors(`${run(long)}\n\n${run(long)}`), "duplicateId")).toBe(
        `<Run> on line 1 already has the id "${cut(long)}". Each block needs its own id.`,
      )
      expect(only(errors(`${run(`a-${long}`)}\n\n${run(`a_${long}`)}`), "duplicateId")).toBe(
        `"${cut(`a_${long}`)}" is the same id as "${cut(`a-${long}`)}" on line 1: a hyphen and an underscore are the same in an id. Each block needs its own id.`,
      )
      expect(only(parsed(`<Run id="a" command="ls" ${long}="1" />`).warnings, "unknownProp")).toBe(
        `<Run> has no \`${cut(long)}\` prop, so it is ignored.`,
      )
      const inSnippet = (inner: string) => `<Snippet>\n\`\`\`\nouter\n\`\`\`\n${inner}\n</Snippet>`
      expect(only(errors(inSnippet(`<Note id="${long}" />`)), "badChildren")).toBe(
        `<Snippet> reads only the code fence inside it, so <Note id="${cut(long)}"> in it never appears or runs. Move it out of <Snippet>.`,
      )
      expect(only(errors(inSnippet(`<U${long} id="b" />`)), "badChildren")).toBe(
        `<Snippet> reads only the code fence inside it, so <${cut(`U${long}`)} id="b"> in it never appears or runs. Move it out of <Snippet>.`,
      )
      expect(only(errors(inSnippet(`<U${long} />`)), "badChildren")).toBe(
        `<Snippet> reads only the code fence inside it, so <${cut(`U${long}`)}> in it never appears or runs. Move it out of <Snippet>.`,
      )
      expect(only(errors(`<U${long} id="a" />`), "unknownBlock")).toStartWith(
        `This runbook uses <${cut(`U${long}`)}>, a block that Runbooks 0.31.0 doesn't have.`,
      )
      expect(only(errors(`<Run id="${long}" path="gone.sh" />`), "badFile")).toStartWith(
        `\`path\` on <Run id="${cut(long)}"> names gone.sh`,
      )
      expect(only(errors(`<Run id="a" ${long}={/ls/} />`), "badProp")).toBe(
        `the \`${cut(long)}\` prop of <Run> holds a regular expression or a bigint, which no block takes.`,
      )
    })

    it("opens a runbook whose errors are all in blocks, each on its block, and the others run", () => {
      const result = parse(
        [
          '<Run id="a" command="ls" />',
          '<Run id="b" command={5} />',
          '<Run id="a" command="pwd" />',
        ].join("\n\n"),
      )
      if (result._tag === "Invalid") throw new Error("refused")
      expect(
        result.document.blocks.map((b) => [b.idAsWritten, errorsOf(b).map((e) => e.code)]),
      ).toEqual([
        ["a", []],
        ["b", ["badProp"]],
        ["a", ["duplicateId"]],
      ])
    })

    it("refuses a runbook with an unknown block, and reports its block errors too", () => {
      const result = parse('<Runn id="x" />\n\n<Run id="b" command={5} />')
      expect(result._tag).toBe("Invalid")
      expect(configErrors(result).map((e) => e.code)).toEqual(["unknownBlock", "badProp"])
    })
  })

  // A runbook, and each file its blocks name, is read when it opens, before
  // it is trusted: an author's file of a MiB may hold tens of thousands of
  // problems, and a runbook of thousands of blocks one each.
  describe("errors beyond those listed", () => {
    const bad = (count: number, first = 0) =>
      Array.from({ length: count }, (_, index) => `<Run id="b${first + index}" command={5} />`)

    /** A runbook whose one block names `files/t.txt`, which holds `text`. */
    const withFile = (text: string, source = '<Run id="t" path="files/t.txt" />') =>
      parseRunbook(
        source,
        TOY_REGISTRY,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        new Map([
          [
            toPath("files/t.txt"),
            {
              _tag: "Found",
              hash: toHash(`sha256:${createHash("sha256").update(text).digest("hex")}`),
              texts: [{ path: "files/t.txt", text, bytes: Buffer.from(text), mode: 0o644 }],
            },
          ],
        ]),
      )

    /** A line of each of `count` reads of an output of `block`, a block no block has unless a test makes it, by its own key. */
    const reads = (count: number, block = "gone") =>
      Array.from({ length: count }, (_, index) => `{{ .outputs.${block}.k${index} }}`).join("\n")

    // The count says how many, at the first of them, as a warning's does.
    const more = (count: number) => `And ${count} more errors from here on, not listed one by one.`

    // The tests below count from it, so its value is pinned here.
    it("lists at most 100 errors and the one that counts the rest", () => {
      expect(MAX_ERRORS).toBe(100)
    })

    it("builds no more errors for a file of 20,000 reads of missing outputs than it lists, and counts the rest", () => {
      const reading = 20_000
      const built = errorsBuilt(() => withFile(reads(reading)))
      // Those it lists, and the one that counts the rest.
      expect(built.count).toBeLessThanOrEqual(MAX_ERRORS + 2)
      const listed = configErrors(built.result)
      expect(listed).toHaveLength(MAX_ERRORS + 1)
      expect(listed.slice(0, MAX_ERRORS).map((error) => error.location.span.start.line)).toEqual(
        Array.from({ length: MAX_ERRORS }, (_, index) => 1 + index),
      )
      const last = listed.at(-1)
      expect(last?.message).toBe(more(reading - MAX_ERRORS))
      expect(last?.location.file).toBe("demo/files/t.txt")
      expect(last?.location.span.start.line).toBe(MAX_ERRORS + 1)
    })

    it("lists the first errors in file order, whichever of the parse's steps found them", () => {
      // Its reference is checked after every block is read, so after the others' errors.
      const result = parse(
        ['<Run id="first" command="{{ .outputs.gone.k }}" />', ...bad(MAX_ERRORS + 20)].join(
          "\n\n",
        ),
      )
      const listed = configErrors(result)
      expect(listed).toHaveLength(MAX_ERRORS + 1)
      expect(brief(listed.slice(0, 2)).map(([code, line]) => [code, line])).toEqual([
        ["missingReference", 1],
        ["badProp", 3],
      ])
      expect(listed.slice(0, MAX_ERRORS).map((error) => error.location.span.start.line)).toEqual([
        1,
        ...Array.from({ length: MAX_ERRORS - 1 }, (_, index) => 3 + 2 * index),
      ])
      expect(listed.at(-1)?.message).toBe(more(21))
    })

    it("lists the first errors of a runbook it refuses, with the one that refuses it, and counts the rest", () => {
      const result = parse([...bad(MAX_ERRORS + 20), '<Runn id="x" />'].join("\n\n"))
      expect(result._tag).toBe("Invalid")
      const listed = configErrors(result)
      expect(listed).toHaveLength(MAX_ERRORS + 1)
      expect(listed.map((error) => error.code)).toContain("unknownBlock")
      expect(listed.at(-1)?.message).toBe(more(21))
    })

    it("lists only the first 100 of the errors that refuse a runbook, and counts the rest", () => {
      const refusing = Array.from({ length: 300 }, (_, index) => `<Runn id="x${index}" />`)
      const result = parse(refusing.join("\n\n"))
      expect(result._tag).toBe("Invalid")
      const listed = configErrors(result)
      expect(listed).toHaveLength(MAX_ERRORS + 1)
      expect(listed.slice(0, MAX_ERRORS).map((error) => error.code)).toEqual(
        Array.from({ length: MAX_ERRORS }, () => "unknownBlock"),
      )
      expect(listed.at(-1)?.message).toBe(more(200))
    })

    it("lists each of a few errors, and counts none", () => {
      const listed = configErrors(parse(bad(MAX_ERRORS).join("\n\n")))
      expect(listed).toHaveLength(MAX_ERRORS)
      expect(listed.some((error) => error.message.startsWith("And "))).toBe(false)
    })

    it("cuts the id of the block an error is in as a message cuts it, so a long id is not repeated in each error listed", () => {
      const long = "a".repeat(100_000)
      const listed = configErrors(withFile(reads(150), `<Run id="${long}" path="files/t.txt" />`))
      // Those it lists, and the one that counts the rest.
      expect(listed).toHaveLength(MAX_ERRORS + 1)
      for (const error of listed)
        expect(error.location.block?.id).toBe(`${"a".repeat(SAID_CHARS)}…`)
      expect(JSON.stringify(listed).length).toBeLessThan(100_000)
    })

    it("keeps every block whose errors it did not list misconfigured, and says why on each", () => {
      const result = parse(bad(MAX_ERRORS + 20).join("\n\n"))
      if (result._tag === "Invalid") throw new Error("refused")
      const { blocks } = result.document
      expect(blocks.map((block) => block._tag)).toEqual(blocks.map(() => "Misconfigured"))
      for (const block of blocks.slice(MAX_ERRORS)) {
        expect(errorsOf(block).map((error) => error.message)).toEqual([more(20)])
      }
    })

    it("puts the count in the block of the first error it did not list, beside that block's listed ones", () => {
      // The 100th error is the first of `last`'s two, so the second and `beyond`'s are not listed.
      const result = parse(
        [
          ...bad(MAX_ERRORS - 1),
          '<Run id="last" command={5} args="x" />',
          '<Run id="beyond" command={5} />',
        ].join("\n\n"),
      )
      if (result._tag === "Invalid") throw new Error("refused")
      const [last, beyond] = result.document.blocks.slice(-2)
      expect(errorsOf(last).map((error) => error.message.slice(0, 7))).toEqual([
        "the `co",
        "And 2 m",
      ])
      expect(errorsOf(beyond).map((error) => error.message)).toEqual([more(2)])
      // The same count, in both blocks, is one error in the list.
      expect(configErrors(result)).toHaveLength(MAX_ERRORS + 1)
    })

    // The suggestion is a search of every block's id or output, and a
    // reference past the errors listed gets no error to put it in.
    it("searches for a suggestion only for an error it lists", () => {
      const searches = (reading: number) => {
        const search = spyOn(nearestModule, "nearest")
        try {
          const found = configErrors(
            parse(
              [
                '<Run id="gone2" command="ls" />',
                ...Array.from(
                  { length: reading },
                  (_, index) => `<Run id="r${index}" command="{{ .outputs.gone.k }}" />`,
                ),
              ].join("\n\n"),
            ),
          )
          return [
            found.filter(({ suggestion }) => suggestion !== undefined).length,
            search.mock.calls.length,
          ]
        } finally {
          search.mockRestore()
        }
      }
      // Each read names `gone`, a letter from `gone2`.
      expect(searches(MAX_ERRORS)).toEqual([MAX_ERRORS, MAX_ERRORS])
      // The reads past the errors listed are counted, and searched for no more.
      expect(searches(MAX_ERRORS + 50)).toEqual([MAX_ERRORS, MAX_ERRORS])
    })

    // A message says the block, the file's name and the output it names, each cut as
    // a message cuts it (`said`), and a read past the errors listed gets no error to say them in.
    // Each place the graph reports a reference builds its message the same way.
    it.each([
      [
        "a read of an output of a block no block has",
        "missingReference",
        (count: number) => withFile(reads(count)),
      ],
      [
        "a read of an output a block doesn't declare",
        "undeclaredOutput",
        (count: number) =>
          withFile(
            reads(count, "build"),
            '<Run id="build" command="true" />\n\n<Run id="t" path="files/t.txt" />',
          ),
      ],
      [
        "a prop that names a block that doesn't give what it needs",
        "missingCapability",
        (count: number) =>
          parse(
            [
              '<Run id="build" command="true" />',
              ...Array.from(
                { length: count },
                (_, index) => `<Run id="r${index}" command="x" inputsId="build" />`,
              ),
            ].join("\n\n"),
          ),
      ],
      [
        "a prop that names a credential block of another kind",
        "missingCapability",
        (count: number) =>
          parse(
            [
              '<GoogleLogin id="g" />',
              ...Array.from(
                { length: count },
                (_, index) => `<Run id="r${index}" command="x" awsAuthId="g" />`,
              ),
            ].join("\n\n"),
          ),
      ],
      [
        "a block that waits for itself",
        "cycle",
        (count: number) =>
          parse(
            Array.from(
              { length: count },
              (_, index) => `<Run id="c${index}" command="x" dependsOn="c${index}" />`,
            ).join("\n\n"),
          ),
      ],
      [
        "a show condition that reads an output its block declares sensitive",
        "badProp",
        (count: number) =>
          parse(
            [
              '<CloudLogin id="cloud" />',
              ...Array.from({ length: count }, () => '<When of="cloud" key="token" is={["x"]} />'),
            ].join("\n\n"),
          ),
      ],
      [
        "a show condition that reads the result of its own block",
        "badProp",
        (count: number) =>
          parse(
            Array.from(
              { length: count },
              (_, index) => `<When id="w${index}" of="w${index}" key="K" is={["x"]} />`,
            ).join("\n\n"),
          ),
      ],
    ])("builds the message of %s only for an error it lists", (_what, code, source) => {
      // Only the names the graph says: a warning, which a parse builds as it finds it, says the
      // block's too (`awsAuthId` warns that it is the old way to name a credential).
      const saysFor = (reading: number) => {
        const said = saidModule.said
        let byTheGraph = 0
        const say = spyOn(saidModule, "said").mockImplementation((text: string) => {
          if ((new Error().stack ?? "").includes("/document/graph.ts")) byTheGraph += 1
          return said(text)
        })
        try {
          const listed = configErrors(source(reading))
          return {
            codes: [...new Set(listed.slice(0, MAX_ERRORS).map((error) => String(error.code)))],
            listed: listed.length,
            said: byTheGraph,
          }
        } finally {
          say.mockRestore()
        }
      }
      // One read past the errors it lists, which it counts.
      const one = saysFor(MAX_ERRORS + 1)
      expect(one.codes).toEqual([code])
      expect(one.listed).toBe(MAX_ERRORS + 1)
      expect(one.said).toBeGreaterThan(0)
      // 49 more reads are counted, and said no more.
      expect(saysFor(MAX_ERRORS + 50)).toEqual(one)
    })

    // A file of a MiB holds tens of thousands of reads, most of the same few
    // outputs: each is read as the one it is, where it is first read.
    it("lists a read of the same output once, at its first place in the file", () => {
      const listed = configErrors(
        withFile(
          ["a {{ .outputs.gone.k }}", "b {{ .outputs.gone.j }}", "c {{ .outputs.gone.k }}"].join(
            "\n",
          ),
        ),
      )
      expect(brief(listed).map(([code, line]) => [code, line])).toEqual([
        ["missingReference", 1],
        ["missingReference", 2],
      ])
    })

    it("lists a read of the same output in a prop once", () => {
      const listed = configErrors(
        parse(
          [
            '<Run id="r" command="{{ .outputs.gone.k }} {{ .outputs.gone.k }}" env={{ A: "{{ .outputs.gone.j }}", B: "{{ .outputs.gone.k }}" }} />',
          ].join("\n"),
        ),
      )
      expect(listed.map((error) => [error.code, error.location.prop])).toEqual([
        ["missingReference", "command"],
        ["missingReference", "env"],
        ["missingReference", "env"],
      ])
    })

    // An output is required if any read of it is not guarded: the one edge
    // for the reads of a file says it as the edge for each did.
    it("makes one edge for the reads of an output in a file, required when any is not guarded", () => {
      const edgesOf = (text: string) => {
        const result = withFile(
          text,
          '<Run id="a" command="true" outputs={["k"]} />\n\n<Run id="t" path="files/t.txt" />',
        )
        if (result._tag === "Invalid") throw new Error("refused")
        expect(configErrors(result)).toEqual([])
        return result.document.edges.map((edge) => [edge.from, edge.to, edge.source])
      }
      const guarded = '{{ if hasKey .outputs.a "k" }}{{ .outputs.a.k }}{{ end }}'
      expect(edgesOf(`${guarded}\n${guarded}`)).toEqual([
        [1, 0, { _tag: "Output", key: "k", guarded: true }],
      ])
      expect(edgesOf(`${guarded}\n{{ .outputs.a.k }}\n${guarded}`)).toEqual([
        [1, 0, { _tag: "Output", key: "k", guarded: false }],
      ])
    })

    // A file holds tens of thousands of reads of an input, each its own, and
    // a block's node holds one entry for each.
    describe("the inputs a block's files read", () => {
      const MOST = RUNBOOK_FILE_LIMITS.inputs
      /** A line of each of `count` reads of an input, by its own name, from `first`. */
      const inputs = (count: number, first = 0) =>
        Array.from({ length: count }, (_, index) => `{{ .inputs.f${first + index} }}`).join("\n")
      /** Each of `files` is a folder the runbook names, with a file for each of its texts. */
      const parsedWith = (
        files: Readonly<Record<string, ReadonlyArray<string>>>,
        source: string,
        registry: Parameters<typeof parseRunbook>[1] = TOY_REGISTRY,
      ) => {
        const result = parseRunbook(
          source,
          registry,
          { file: "demo/runbook.mdx", appVersion: "0.31.0" },
          new Map(
            Object.entries(files).map(([folder, texts]) => [
              toPath(folder),
              {
                _tag: "Found",
                hash: toHash(`sha256:${createHash("sha256").update(folder).digest("hex")}`),
                texts: texts.map((text, index) => ({
                  path: `${folder}/t${index}.txt`,
                  text,
                  bytes: Buffer.from(text),
                  mode: 0o644,
                })),
              },
            ]),
          ),
        )
        if (result._tag === "Invalid") throw new Error("refused")
        return { blocks: result.document.blocks, listed: configErrors(result) }
      }
      /** The block `t`'s node, for the one folder `files` it names, and the errors listed. */
      const nodeOf = (text: ReadonlyArray<string>, source = '<Run id="t" path="files" />') => {
        const { blocks, listed } = parsedWith({ files: text }, source)
        const [node] = blocks
        if (node === undefined) throw new Error("no block")
        return { node, listed }
      }

      it("reads a block's files up to the most it may, each input once", () => {
        const { node, listed } = nodeOf([inputs(MOST), inputs(MOST)])
        expect(listed).toEqual([])
        expect(node.inputs).toHaveLength(MOST)
      })

      it("refuses a block whose files read one input more, at the path it names, and keeps no more", () => {
        const { node, listed } = nodeOf([inputs(MOST - 1), inputs(10, MOST - 1)])
        expect(listed.map((error) => [error.code, error.location.prop])).toEqual([
          ["badFile", "path"],
        ])
        expect(listed[0]?.location.block).toEqual({ tag: "Run", id: "t" })
        expect(listed[0]?.message).toContain("files/t1.txt")
        expect(listed[0]?.message).toContain("1,000 distinct inputs")
        expect(node.inputs).toHaveLength(MOST)
        expect(node._tag).toBe("Misconfigured")
      })

      it("refuses it once, however many of the files in a folder it names pass the limit", () => {
        const { listed } = nodeOf([inputs(MOST), inputs(5, MOST), inputs(5, MOST + 5)])
        expect(listed.map((error) => error.code)).toEqual(["badFile"])
      })

      // A block names each of its paths as its own, and reads them one after another.
      it("refuses it once, however many of the paths it names pass the limit", () => {
        // Run, which also names the paths in its `args`.
        const Three = defineTask({
          ...TOY_REGISTRY.Run,
          name: "Three",
          runbookFiles: (p) =>
            [p.path, ...(p.args ?? [])].flatMap((path) =>
              path === undefined ? [] : [toPath(path)],
            ),
        })
        const { blocks, listed } = parsedWith(
          { a: [inputs(MOST)], b: [inputs(5, MOST)], c: [inputs(5, MOST + 5)] },
          '<Three id="t" path="a" args={["b", "c"]} />',
          { ...TOY_REGISTRY, Three },
        )
        // Where it passes the limit, in the second path, and none after.
        expect(listed.map((error) => error.code)).toEqual(["badFile"])
        expect(listed[0]?.message).toContain("b/t0.txt")
        expect(blocks[0]?.inputs).toHaveLength(MOST)
      })

      it("counts the inputs of each block alone, and the inputs its props read among them", () => {
        // `t` reads MOST inputs in its files, and `u` the same MOST and `p0` in its props.
        const source = [
          `<Run id="t" path="files" />`,
          `<Run id="u" command="{{ .inputs.p0 }}" path="files" />`,
        ].join("\n\n")
        const { listed } = parsedWith({ files: [inputs(MOST)] }, source)
        expect(listed.map((error) => [error.code, error.location.block?.id])).toEqual([
          ["badFile", "u"],
        ])
      })

      // Any number of blocks may name one folder, and each holds its own entry for each input.
      describe("between all of a runbook's blocks", () => {
        /** The most the files of all a runbook's blocks may read between them: 10 blocks of MOST. */
        const BETWEEN = 10 * MOST
        const runBlocks = (count: number) =>
          Array.from({ length: count }, (_, at) => `<Run id="t${at}" path="files" />`).join("\n\n")

        it("reads the files of blocks up to the most they may between them, each block counting its own", () => {
          const { blocks, listed } = parsedWith(
            { files: [inputs(MOST)] },
            runBlocks(BETWEEN / MOST),
          )
          expect(listed).toEqual([])
          expect(blocks.map((node) => node.inputs.length)).toEqual(
            Array.from({ length: BETWEEN / MOST }, () => MOST),
          )
        })

        it("refuses each block whose files read an input past that, at the path it names, and keeps none of its inputs", () => {
          const count = BETWEEN / MOST + 3
          const { blocks, listed } = parsedWith({ files: [inputs(MOST)] }, runBlocks(count))
          expect(listed.map((error) => [error.code, error.location.block?.id])).toEqual([
            ["badFile", "t10"],
            ["badFile", "t11"],
            ["badFile", "t12"],
          ])
          expect(listed[0]?.location.prop).toBe("path")
          expect(listed[0]?.message).toContain("files/t0.txt")
          expect(listed[0]?.message).toContain("10,000")
          expect(blocks.map((node) => node._tag)).toEqual([
            ...Array.from({ length: BETWEEN / MOST }, () => "Configured" as const),
            "Misconfigured",
            "Misconfigured",
            "Misconfigured",
          ])
          expect(blocks.slice(BETWEEN / MOST).map((node) => node.inputs.length)).toEqual([0, 0, 0])
        })

        it("says the block's own limit, not the runbook's, where one input passes both", () => {
          // Nine blocks read 9,000 between them, and the tenth 1,000: its 1,001st input is the 1,001st
          // of its own, and the 10,001st of the runbook's.
          const source = [runBlocks(BETWEEN / MOST - 1), '<Run id="last" path="more" />'].join(
            "\n\n",
          )
          const { listed } = parsedWith({ files: [inputs(MOST)], more: [inputs(MOST + 1)] }, source)
          expect(listed.map((error) => [error.code, error.location.block?.id])).toEqual([
            ["badFile", "last"],
          ])
          expect(listed[0]?.message).toContain("A block may read at most 1,000")
          expect(listed[0]?.message).not.toContain("10,000")
        })

        it("refuses the block that reads the one input past it, and none that reads nothing more", () => {
          const source = [
            runBlocks(BETWEEN / MOST),
            '<Run id="one" path="more" />',
            '<Run id="plain" path="plain" />',
          ].join("\n\n")
          const { listed } = parsedWith(
            { files: [inputs(MOST)], more: ["{{ .inputs.extra }}"], plain: ["no inputs here"] },
            source,
          )
          expect(listed.map((error) => [error.code, error.location.block?.id])).toEqual([
            ["badFile", "one"],
          ])
        })
      })
    })

    it("searches for an unknown block's suggestion only for an error it lists", () => {
      const search = spyOn(nearestModule, "nearest")
      try {
        const source = Array.from({ length: MAX_ERRORS + 50 }, () => "<Runn />").join("\n\n")
        const found = configErrors(parse(source))
        expect(found.slice(0, MAX_ERRORS).map(({ suggestion }) => suggestion)).toEqual(
          Array.from({ length: MAX_ERRORS }, () => "<Run>"),
        )
        expect(search.mock.calls).toHaveLength(MAX_ERRORS)
      } finally {
        search.mockRestore()
      }
    })
  })

  describe("warnings", () => {
    const warnings = (source: string) => brief(parsed(source).warnings)

    it("ignores a prop the block does not take, with a warning and the likely fix", () => {
      const doc = parsed('<Run id="a" command="ls" comand="pwd" />')
      expect(propsOf(doc.blocks[0])).toEqual({ command: "ls" })
      expect(brief(doc.warnings)).toEqual([
        ["unknownProp", 1, "<Run> has no `comand` prop, so it is ignored."],
      ])
      expect(doc.warnings[0]?.suggestion).toBe("command")
    })

    // A location is what a client reads to find the block, in every warning
    // and error the block has: a 100,000-character id a warning's location
    // held whole would be held again in each of them.
    it("holds at most 60 characters of a block's id in the location of its warnings and errors, as its message quotes it", () => {
      const longId = "i".repeat(100_000)
      const warned = parsed(`<Run id="${longId}" command="ls" comand="pwd" />`).warnings
      expect(warned.map(({ code }) => code)).toEqual(["unknownProp"])
      expect(warned[0]?.location.block).toEqual({ tag: "Run", id: `${"i".repeat(60)}…` })
      const refused = errors(`<Run id="${longId}" command={5} />`)
      expect(refused.map(({ code }) => code)).toEqual(["badProp"])
      expect(refused[0]?.location.block).toEqual({ tag: "Run", id: `${"i".repeat(60)}…` })
    })

    it("holds at most 60 characters of the tag of a block the runbook has none of in the location of its error", () => {
      const tag = "U".repeat(100_000)
      const refused = errors(`<${tag} id="x" />`)
      expect(refused.map(({ code }) => code)).toEqual(["unknownBlock"])
      expect(refused[0]?.location.block?.tag).toBe(`${"U".repeat(60)}…`)
    })

    // A prop's name is the author's too, and the location of its warning carries it, apart from the message.
    it("holds a prop's name in the location of its warning as its message quotes it, at most 60 characters and each invisible one named", () => {
      const joiner = String.fromCodePoint(0x200c)
      const name = `a${joiner}${"x".repeat(100_000)}`
      const warned = parsed(`<Run id="a" command="ls" ${name}="1" />`).warnings
      expect(warned.map(({ code }) => code)).toEqual(["unknownProp"])
      expect(warned[0]?.location.prop).toBe(`a<U+200C>${"x".repeat(51)}…`)
      const refused = errors(`<Run id="a" command="ls" ${name}={1n} />`)
      expect(refused.map(({ code }) => code)).toEqual(["badProp"])
      expect(refused[0]?.location.prop).toBe(`a<U+200C>${"x".repeat(51)}…`)
    })

    it("ignores a front matter title that isn't text, with a warning at its line", () => {
      for (const [value, kind] of [
        ["2024", "a number"],
        ["true", "true"],
        ["", "null"],
        ["[Deploy]", "a list"],
      ]) {
        const doc = parsed(`---\nrunbooks: ">= 0.28"\ntitle: ${value}\n---\n\n# Deploy\n`)
        expect(doc.frontMatter, value).toEqual({ runbooks: ">= 0.28" })
        expect(brief(doc.warnings), value).toEqual([
          [
            "ignoredSetting",
            3,
            `The front matter's \`title\` is ${kind}, not text, so it is ignored. Quote it, as in title: "2024".`,
          ],
        ])
      }
      expect(parsed('---\ntitle: "2024"\n---\n').frontMatter).toEqual({ title: "2024" })
      expect(parsed('---\ntitle: "2024"\n---\n').warnings).toEqual([])
    })

    // So many can come from one runbook, and the files its blocks name, that
    // what lists them would be too big to show, send or read.
    it("lists the first warnings in file order, and then one that counts the rest, naming their kind when they share one", () => {
      const unknown = (count: number) =>
        Array.from(
          { length: count },
          (_, index) => `<Run id="r${index}" command="ls" comand="pwd" />`,
        )
      const many = warnings(unknown(MAX_WARNINGS + 50).join("\n\n"))
      expect(many.slice(0, MAX_WARNINGS).map(([code, line]) => [code, line])).toEqual(
        Array.from({ length: MAX_WARNINGS }, (_, index) => ["unknownProp", 1 + 2 * index]),
      )
      expect(many.slice(MAX_WARNINGS)).toEqual([
        [
          "unknownProp",
          1 + 2 * MAX_WARNINGS,
          "And 50 more props a block doesn't take from here on, not listed one by one.",
        ],
      ])
      expect(warnings(unknown(MAX_WARNINGS).join("\n\n"))).toHaveLength(MAX_WARNINGS)
      const mixed = [
        ...unknown(MAX_WARNINGS),
        '<Run id="z" command="ls" awsAuthId="aws" />',
        '<CloudLogin id="aws" />',
        '<Run id="y" command="ls" comand="pwd" />',
      ].join("\n\n")
      expect(warnings(mixed).slice(MAX_WARNINGS)).toEqual([
        [
          "deprecatedProp",
          1 + 2 * MAX_WARNINGS,
          "And 2 more warnings from here on, not listed one by one.",
        ],
      ])
      // A runbook it refuses lists them the same way, beside its errors.
      const refused = parse([...unknown(MAX_WARNINGS + 50), '<Runn id="x" />'].join("\n\n"))
      const refusedWarnings = refused._tag === "Invalid" ? refused.warnings : []
      expect(refused._tag).toBe("Invalid")
      expect(refusedWarnings).toHaveLength(MAX_WARNINGS + 1)
      expect(brief(refusedWarnings).slice(MAX_WARNINGS)).toEqual(many.slice(MAX_WARNINGS))
    })

    // The tests above count from it, so its value is pinned here.
    it("lists at most 100 warnings and the one that counts the rest", () => {
      expect(MAX_WARNINGS).toBe(100)
    })

    it("ignores a shared prop the block's class does not take", () => {
      expect(warnings('<Note dependsOn={["a"]} />')).toEqual([
        ["unknownProp", 1, "<Note> has no `dependsOn` prop, so it is ignored."],
      ])
    })

    // A block shows by another's result only when it has a result of its own to hide.
    it("ignores showWhenBlock on a block that is no task", () => {
      expect(warnings('<Note showWhenBlock={{ id: "a", status: "fail" }} />')).toEqual([
        ["unknownProp", 1, "<Note> has no `showWhenBlock` prop, so it is ignored."],
      ])
    })

    // The frame draws a description under a block's header, and a display
    // block draws itself, with no header: only its own description shows.
    it("ignores a description on a display block that has none of its own, and takes its title", () => {
      const rule = defineDisplay({
        name: "Rule",
        since: "0.1.0",
        class: "display",
        props: Schema.Struct({}),
        children: { kind: "none" },
        references: {},
        runbookFiles: () => [],
        provides: [],
        effects: [],
      })
      const result = parseRunbook(
        '<Rule id="r" title="Named for agents" description="Shown nowhere" />',
        { ...TOY_REGISTRY, Rule: rule },
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
      )
      if (result._tag === "Invalid") throw new Error("invalid")
      expect(brief(result.document.warnings)).toEqual([
        ["unknownProp", 1, "<Rule> has no `description` prop, so it is ignored."],
      ])
      expect(result.document.blocks[0]?.shared).toEqual({ title: "Named for agents" })
      // One with its own takes it, as its own and as a shared prop.
      const note = parsed('<Note description="Shown by the note" />')
      expect(note.warnings).toEqual([])
      expect(propsOf(note.blocks[0])).toEqual({ description: "Shown by the note" })
      expect(note.blocks[0]?.shared).toEqual({ description: "Shown by the note" })
    })

    it("reads a block's YAML only from the fence inside it: the prop written as an attribute is ignored", () => {
      const doc = parsed(
        '<Form id="f" variables={[{ name: "attr", type: "string" }]}>\n```yaml\n- name: fenced\n  type: string\n```\n</Form>',
      )
      expect(propsOf(doc.blocks[0])).toEqual({ variables: [{ name: "fenced", type: "string" }] })
      expect(brief(doc.warnings)).toEqual([
        [
          "unknownProp",
          1,
          "<Form> takes its YAML only in a ```yaml code fence inside it, so the `variables` prop is ignored.",
        ],
      ])
      expect(doc.warnings[0]?.location.prop).toBe("variables")
      expect(doc.warnings[0]).not.toHaveProperty("suggestion")
      // Without a fence, it has none.
      expect(brief(errors('<Form id="f" variables={[]} />'))).toEqual([
        ["badChildren", 1, "<Form> needs its YAML, in a ```yaml code fence inside it."],
      ])
    })

    it("suggests no YAML prop for a near miss: the block takes its YAML only from the fence", () => {
      const doc = parsed(
        '<Form id="f" variabls={[]}>\n```yaml\n- name: a\n  type: string\n```\n</Form>',
      )
      expect(brief(doc.warnings)).toEqual([
        ["unknownProp", 1, "<Form> has no `variabls` prop, so it is ignored."],
      ])
      expect(doc.warnings[0]).not.toHaveProperty("suggestion")
    })

    it("takes a display block's inputsId, and gives the block no inputs: it only shows its text", () => {
      const doc = parsed(
        '<Note title="Hello {{ .inputs.name }}" confirmationText="Yes, {{ .inputs.name }}" inputsId="config" />\n\n<Form id="config">\n```yaml\n- name: name\n  type: string\n```\n</Form>',
      )
      expect(doc.warnings).toEqual([])
      expect(doc.blocks[0]?.shared).toEqual({
        title: "Hello {{ .inputs.name }}",
        inputsId: [id("config")],
      })
      // The engine fills its text as it shows it; nothing waits for `name`.
      expect(propsOf(doc.blocks[0])).toEqual({
        title: "Hello {{ .inputs.name }}",
        confirmationText: "Yes, {{ .inputs.name }}",
      })
      expect(doc.blocks[0]?.inputs).toEqual([])
      expect(doc.edges.map((edge) => [edge.from, edge.to, edge.source])).toEqual([
        [0, 1, { _tag: "Prop", prop: "inputsId", capability: "values" }],
      ])
    })

    it("takes a credential block's inputsId, and gives it the inputs its own props read, not its title's or description's", () => {
      const doc = parsed(
        '<CloudLogin id="cloud" title="Sign in as {{ .inputs.name }}" description="For {{ .inputs.team }}" account="{{ .inputs.account }}" inputsId="config" />\n\n<Form id="config">\n```yaml\n- name: name\n  type: string\n- name: account\n  type: string\n```\n</Form>',
      )
      expect(doc.warnings).toEqual([])
      expect(doc.blocks[0]?.shared).toEqual({
        title: "Sign in as {{ .inputs.name }}",
        description: "For {{ .inputs.team }}",
        inputsId: [id("config")],
      })
      expect(propsOf(doc.blocks[0])).toEqual({ account: "{{ .inputs.account }}" })
      expect(doc.blocks[0]?.inputs.map(({ path }) => path)).toEqual(["account"])
    })

    it("gives a form or task block no inputs from the props it only shows, only from those it is given, and a credential block, which shows none, from each", () => {
      const doc = parsed(
        [
          '<Run id="ship" command="echo {{ .inputs.region }}" doneMessage="Shipped to {{ .inputs.zone }}" />',
          '<Publisher id="pick" outputs={{ PATH: "path" }} label="In {{ .inputs.zone }}" levels={["{{ .inputs.team }}"]}>\n```yaml\n- name: path\n  type: string\n```\n</Publisher>',
          '<CloudLogin id="cloud" account="{{ .inputs.account }}" note="As {{ .inputs.who }}" />',
        ].join("\n\n"),
      )
      expect(doc.warnings).toEqual([])
      expect(doc.blocks.map((block) => block.inputs.map(({ path }) => path))).toEqual([
        ["region"],
        [],
        ["account", "who"],
      ])
      // They are still the block's props.
      expect(propsOf(doc.blocks[0])).toMatchObject({ doneMessage: "Shipped to {{ .inputs.zone }}" })
    })

    it("gives a shared prop to the block as well when the block has its own", () => {
      const doc = parsed('<Note title="Careful" />')
      expect(propsOf(doc.blocks[0])).toEqual({ title: "Careful" })
      expect(doc.blocks[0]?.shared).toEqual({ title: "Careful" })
    })

    // The docs give inputsId and dependsOn as string | string[], and most
    // runbooks write inputsId="config".
    it("reads inputsId, dependsOn and envFrom written as one id as a list of it, with its reference", () => {
      const doc = parsed(
        [
          '<Run id="a" command="ls" inputsId="config" dependsOn="setup" envFrom="setup" />',
          '<Run id="setup" command="make" />',
          '<Form id="config">\n```yaml\n[]\n```\n</Form>',
        ].join("\n\n"),
      )
      expect(doc.blocks[0]?.shared).toEqual({
        inputsId: [id("config")],
        dependsOn: [id("setup")],
        envFrom: [id("setup")],
      })
      expect(doc.edges.filter((edge) => edge.from === 0).map((edge) => edge.to)).toEqual([2, 1, 1])
    })

    it("reads showWhenBlock's status written as one result as a list of it", () => {
      const doc = parsed(
        '<Run id="check" command="c" />\n\n<Run id="fix" command="f" showWhenBlock={{ id: "check", status: "fail" }} />',
      )
      expect(doc.blocks[1]?.shared).toEqual({
        showWhenBlock: { id: id("check"), status: ["fail"] },
      })
    })

    it("refuses a showWhenBlock that isn't an id and the results of its run, at the prop", () => {
      const refused = (value: string) => {
        const found = errors(
          `<Run id="check" command="c" />\n\n<Run id="fix" command="f"\n  showWhenBlock={${value}} />`,
        )
        return found.map((e) => [e.code, e.location.span.start.line, e.location.prop, e.message])
      }
      const at = (message: string) => [
        ["badProp", 4, "showWhenBlock", `the \`showWhenBlock\` prop of <Run>: ${message}`],
      ]
      const STATUS = 'its `status` is "success", "warn" or "fail", or a list of them'
      expect(refused('"check"')).toEqual(
        at(
          'it names a block and the results of its run that show this one, such as showWhenBlock={{ id: "check-plan", status: "fail" }}',
        ),
      )
      expect(refused('{ status: "fail" }')).toEqual(
        at("it needs the `id` of the block whose result shows this one (at id)"),
      )
      expect(refused('{ id: "check" }')).toEqual(
        at('it needs a `status`: "success", "warn" or "fail", or a list of them (at status)'),
      )
      expect(refused('{ id: "check", status: "done" }')).toEqual(at(`${STATUS} (at status)`))
      expect(refused('{ id: "check", status: 2 }')).toEqual(at(`${STATUS} (at status)`))
      expect(refused('{ id: "check", status: ["fail", "cancelled"] }')).toEqual(
        at(`${STATUS} (at status.1)`),
      )
      expect(refused('{ id: "check", status: [] }')).toEqual(
        at('its `status` lists one result or more, such as status: ["warn", "fail"] (at status)'),
      )
      expect(refused('{ id: "check", status: "fail", when: "now" }')).toEqual(
        at("it takes only `id` and `status` (at when)"),
      )
    })

    it("stops at YAML whose alias names a node that holds it, at the alias's line, and throws nothing", () => {
      const front = parse("---\ntitle: x\nloop: &l [*l]\n---\n\n# Hi")
      expect(front._tag).toBe("Invalid")
      expect(brief(configErrors(front))).toEqual([
        [
          "syntax",
          3,
          "The front matter isn't valid YAML: An alias names a node that holds it, so the data would hold itself.",
        ],
      ])
      const fenced = errors('<Form id="config">\n```yaml\n- name: a\n- &x [*x]\n```\n</Form>')
      expect(brief(fenced)).toEqual([
        [
          "badChildren",
          4,
          "The YAML in <Form> isn't valid: An alias names a node that holds it, so the data would hold itself.",
        ],
      ])
    })

    it("refuses a field value nested deeper than a form's values may be, at its line, and throws nothing", () => {
      const deep = (depth: number) => `${"[".repeat(depth)}"fake-secret-d33p"${"]".repeat(depth)}`
      const fenced = (depth: number) =>
        `<Form id="config">\n\`\`\`yaml\n- name: a\n  type: list\n  default: ${deep(depth)}\n\`\`\`\n</Form>`
      expect(configErrors(parse(fenced(MAX_VALUE_DEPTH)))).toEqual([])
      const found = errors(fenced(MAX_VALUE_DEPTH + 1))
      expect(brief(found)).toEqual([
        [
          "badChildren",
          5,
          `The YAML in <Form> isn't valid: Expected a value nested at most ${MAX_VALUE_DEPTH} levels deep (at 0.default).`,
        ],
      ])
      expect(found[0]?.location.prop).toBe("variables")
      expect(JSON.stringify(found)).not.toContain("fake-secret-d33p")
      // Deeper than the yaml library can read: it stops, and says why in our words.
      expect(brief(errors(fenced(8_000)))).toEqual([
        [
          "badChildren",
          5,
          "The YAML in <Form> isn't valid: its lists and maps are nested too deep to read.",
        ],
      ])
    })

    it("quotes none of the runbook's text in a YAML error, a secret beside the mistake included", () => {
      const secret = "fake-secret-yaml-41c7"
      // Any piece of the secret: the yaml library's own messages quote parts of it.
      const piece = secret.slice(0, 6)
      const fence = (yaml: string) => `<Form id="config">\n\`\`\`yaml\n${yaml}\n\`\`\`\n</Form>`
      const twice = fence(
        `- name: token\n  sensitive: true\n  default: ${secret}\n  default: again`,
      )
      expect(brief(errors(twice))).toEqual([
        ["badChildren", 6, "The YAML in <Form> isn't valid: a key appears twice in one map."],
      ])
      expect(errors(twice)[0]?.location.span.start).toEqual({ line: 6, column: 3 })
      // A fence indented in its block: the column is the file's, not the YAML's.
      const indented = `<Form id="config">\n  \`\`\`yaml\n  - name: a\n    b: 1\n    b: 2\n  \`\`\`\n</Form>`
      expect(errors(indented)[0]?.location.span.start).toEqual({ line: 5, column: 5 })
      for (const yaml of [
        // An escape YAML doesn't know: the library quotes it, and the characters after it.
        `- name: token\n  default: "\\U${secret}"`,
        // Text after a block scalar's \`|\`: the library quotes it.
        `- name: token\n  default: |${secret}\n    x`,
        // A quote that never closes.
        `- name: token\n  default: "${secret}\n- name: b`,
      ]) {
        const found = errors(fence(yaml))
        expect(found.length).toBeGreaterThan(0)
        for (const error of found) {
          expect(error.code).toBe("badChildren")
          expect(error.message).not.toContain(piece)
        }
      }
      const front = parse(`---\ntitle: x\napi_key: ${secret}\napi_key: again\n---\n\n# Hi`)
      expect(front._tag).toBe("Invalid")
      expect(brief(configErrors(front))).toEqual([
        ["syntax", 4, "The front matter isn't valid YAML: a key appears twice in one map."],
      ])
      const nested = parse("---\ntitle: x\nmeta:\n  a: 1\n  a: 2\n---\n\n# Hi")
      expect(configErrors(nested)[0]?.location.span.start).toEqual({ line: 5, column: 3 })
    })

    // A later source overrides an earlier one, so a repeat leaves which place counts unsaid.
    it("refuses an envFrom that names a block more than once, naming it as written", () => {
      const found = errors(
        '<Run id="a" command="ls" envFrom={["one", "two", "one"]} />\n\n<GitLogin id="one" />\n\n<GitHubLogin id="two" />',
      )
      expect(found.map((e) => [e.code, e.location.prop, e.location.span.start, e.message])).toEqual(
        [
          [
            "badProp",
            "envFrom",
            { line: 1, column: 26 },
            "`envFrom` names \"one\" more than once. Name each block once, in the order the run reads them: a later one's variables override an earlier one's.",
          ],
        ],
      )
      expect(found[0]?.expected).toBe("each block id once")
      // The block keeps each at its first place, so the later one the warning names is the one a run would get.
      const result = parse(
        '<Run id="a" command="ls" envFrom={["one", "two", "one"]} />\n\n<GitLogin id="one" />\n\n<GitHubLogin id="two" />',
      )
      const doc = result._tag === "Parsed" ? result.document : undefined
      expect(doc?.blocks[0]?.shared.envFrom).toEqual([id("one"), id("two")])
      expect(doc?.warnings.map((w) => w.message)).toEqual([
        expect.stringContaining('A run gets them from <GitHubLogin id="two">, the later one.'),
      ])
      // The one id comparison: `-` and `_` are the same.
      const spelled = errors(
        '<Run id="a" command="ls" envFrom={["git-auth", "two", "git_auth", "two"]} />\n\n<GitLogin id="git-auth" />\n\n<GitHubLogin id="two" />',
      )
      expect(spelled.map((e) => e.message)).toEqual([
        expect.stringContaining('`envFrom` names "git-auth" and "two" more than once.'),
      ])
    })

    it("refuses a reference prop that is neither an id nor a list of them", () => {
      const found = errors('<Run id="a" command="ls" inputsId={3} />')
      expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "inputsId"]])
    })

    it("reads an *AuthId prop as an envFrom source after envFrom's own, with a warning that names the whole envFrom to write", () => {
      const doc = parsed(
        '<Run id="a" command="ls" envFrom={["setup"]} awsAuthId="aws-prod" />\n\n<Run id="setup" command="make" />\n\n<CloudLogin id="aws-prod" />',
      )
      expect(doc.blocks[0]?.shared.envFrom).toEqual([id("setup"), id("aws-prod")])
      expect(brief(doc.warnings)).toEqual([
        [
          "deprecatedProp",
          1,
          '`awsAuthId` still works, and `envFrom` replaces it: envFrom={["setup", "aws-prod"]}, in place of `envFrom` and `awsAuthId`, passes the same variables.',
        ],
      ])
      // The message says it, so the warning has no suggestion for a window to say again.
      expect(doc.warnings[0]).not.toHaveProperty("suggestion")
    })

    it("names, at each *AuthId of a block, the one envFrom that replaces them all", () => {
      const doc = parsed(
        '<Run id="a" command="ls" awsAuthId="cloud" githubAuthId="gh" />\n\n<CloudLogin id="cloud" />\n\n<GitHubLogin id="gh" />',
      )
      expect(doc.warnings.map((w) => w.location.prop)).toEqual(["awsAuthId", "githubAuthId"])
      expect(doc.warnings.map((w) => w.message)).toEqual([
        '`awsAuthId` still works, and `envFrom` replaces it: envFrom={["cloud", "gh"]}, in place of `awsAuthId` and `githubAuthId`, passes the same variables.',
        '`githubAuthId` still works as `gitAuthId`, its generic name, and `envFrom` replaces both: envFrom={["cloud", "gh"]}, in place of `awsAuthId` and `githubAuthId`, passes the same variables.',
      ])
      // Each id as the author wrote it, envFrom's spelling first.
      const spelled = parsed(
        '<Run id="a" command="ls" envFrom="git_auth" githubAuthId="git-auth" googleAuthId="g-cloud" />\n\n<GitLogin id="git-auth" />\n\n<GoogleLogin id="g-cloud" />',
      )
      expect(spelled.warnings.map((w) => w.message)).toEqual([
        expect.stringContaining('envFrom={["git_auth", "g-cloud"]}'),
        expect.stringContaining('envFrom={["git_auth", "g-cloud"]}'),
      ])
      // One that is not an id is an error, and is not in the envFrom the others name.
      const bad = parse(
        '<Run id="a" command="ls" awsAuthId="a b" githubAuthId="gh" />\n\n<GitHubLogin id="gh" />',
      )
      expect(bad._tag === "Parsed" ? bad.document.warnings.map((w) => w.message) : []).toEqual([
        expect.stringContaining('envFrom={["gh"]}'),
      ])
    })

    // Today's Command and Check take all five (src/domain/exec/authEnv.ts).
    it("reads each of the five *AuthId props as an envFrom source, with a warning that names the envFrom to write", () => {
      const replaces = (key: string) =>
        `\`${key}\` still works, and \`envFrom\` replaces it: envFrom={["login"]} passes the same variables.`
      const kinds = [
        ["awsAuthId", "CloudLogin", replaces("awsAuthId")],
        ["googleAuthId", "GoogleLogin", replaces("googleAuthId")],
        ["azureAuthId", "AzureLogin", replaces("azureAuthId")],
        [
          "githubAuthId",
          "GitHubLogin",
          '`githubAuthId` still works as `gitAuthId`, its generic name, and `envFrom` replaces both: envFrom={["login"]} passes the same variables.',
        ],
        ["gitAuthId", "GitLogin", replaces("gitAuthId")],
      ] as const
      for (const [key, tag, message] of kinds) {
        const doc = parsed(`<Run id="a" command="ls" ${key}="login" />\n\n<${tag} id="login" />`)
        expect(doc.blocks[0]?.shared.envFrom).toEqual([id("login")])
        expect(doc.edges.map((e) => [e.from, e.to, e.source])).toEqual([
          [0, 1, { _tag: "Prop", prop: key, capability: "env" }],
        ])
        expect(doc.warnings.map((w) => [w.code, w.location.prop])).toEqual([
          ["deprecatedProp", key],
        ])
        expect(doc.warnings[0]?.message).toBe(message)
      }
    })

    // A window says ` Did you mean "..."?` after a problem's message when it has a suggestion.
    it("names the prop that replaces an *AuthId once: what a window shows is the message, with no suggestion after it", () => {
      const sources = [
        '<Run id="a" command="ls" awsAuthId="login" />\n\n<CloudLogin id="login" />',
        '<Run id="a" command="ls" googleAuthId="login" />\n\n<GoogleLogin id="login" />',
        '<Run id="a" command="ls" azureAuthId="login" />\n\n<AzureLogin id="login" />',
        '<Run id="a" command="ls" githubAuthId="login" />\n\n<GitHubLogin id="login" />',
        '<Run id="a" command="ls" gitAuthId="login" />\n\n<GitLogin id="login" />',
        '<Run id="a" command="ls" envFrom={["setup"]} awsAuthId="aws-prod" />\n\n<Run id="setup" command="make" />\n\n<CloudLogin id="aws-prod" />',
        '<Clone id="g" url="https://example.com/r.git" githubAuthId="gh" />\n\n<GitHubLogin id="gh" />',
      ]
      for (const source of sources) {
        const found = parsed(source).warnings
        expect(found.map((w) => w.code)).toContain("deprecatedProp")
        for (const warning of found)
          expect(`${warning.message}${didYouMean(warning)}`).toBe(warning.message)
      }
    })

    // `githubAuthId` is the old name of `gitAuthId`, so it names any git sign-in.
    it("reads githubAuthId as gitAuthId, its old name, on a block that takes envFrom", () => {
      const doc = parsed(
        '<Run id="a" command="ls" githubAuthId="git-auth" />\n\n<GitLogin id="git-auth" />',
      )
      expect(doc.blocks.flatMap(errorsOf)).toEqual([])
      expect(doc.blocks[0]?.shared.envFrom).toEqual([id("git_auth")])
      expect(doc.warnings.map((w) => [w.code, w.location.prop])).toEqual([
        ["deprecatedProp", "githubAuthId"],
      ])
      // An example in its error writes the new name.
      expect(errors('<Run id="a" command="ls" githubAuthId={3} />').map((e) => e.message)).toEqual([
        '`githubAuthId` must be a block id, such as gitAuthId="git-auth".',
      ])
    })

    // Like an envFrom that names a block twice: which block the run reads is unsaid.
    it("refuses a block that has both githubAuthId and gitAuthId, saying to write only gitAuthId", () => {
      const message =
        "`githubAuthId` is the old name of `gitAuthId`, and the block has both. Write only `gitAuthId`."
      for (const both of [
        '<Run id="a" command="ls" githubAuthId="gh" gitAuthId="git" />',
        '<Run id="a" command="ls" gitAuthId="gh" githubAuthId="gh" />',
        '<Clone id="a" url="https://example.com/r.git" githubAuthId="gh" gitAuthId="git" />',
      ]) {
        const source = `${both}\n\n<GitHubLogin id="gh" />\n\n<GitLogin id="git" />`
        const found = errors(source)
        expect(found.map((e) => [e.code, e.location.prop, e.message, e.expected])).toEqual([
          ["badProp", "githubAuthId", message, "only `gitAuthId`"],
        ])
        expect(source.split("\n")[0]?.indexOf("githubAuthId")).toBe(
          (found[0]?.location.span.start.column ?? 0) - 1,
        )
      }
      // The block reads gitAuthId alone: the old name gives no source, edge or warning.
      const run = parse(
        '<Run id="a" command="ls" githubAuthId="gh" gitAuthId="git" />\n\n<GitHubLogin id="gh" />\n\n<GitLogin id="git" />',
      )
      const doc = run._tag === "Parsed" ? run.document : undefined
      expect(doc?.blocks[0]?.shared.envFrom).toEqual([id("git")])
      expect(doc?.edges.map((e) => [e.to, e.source])).toEqual([
        [2, { _tag: "Prop", prop: "gitAuthId", capability: "env" }],
      ])
      expect(doc?.warnings.map((w) => w.location.prop)).toEqual(["gitAuthId"])
      const clone = parse(
        '<Clone id="a" url="https://example.com/r.git" githubAuthId="gh" gitAuthId="git" />\n\n<GitHubLogin id="gh" />\n\n<GitLogin id="git" />',
      )
      const cloned = clone._tag === "Parsed" ? clone.document : undefined
      expect(cloned?.edges.map((e) => [e.to, e.source])).toEqual([
        [2, { _tag: "Prop", prop: "gitAuthId", capability: "git-credential" }],
      ])
      expect(cloned?.edges.map((e) => [e.to, e.source])).toEqual([
        [2, { _tag: "Prop", prop: "gitAuthId", capability: "git-credential" }],
      ])
      expect(cloned?.warnings).toEqual([])
    })

    it("adds no second source for an *AuthId that names a block envFrom names", () => {
      const doc = parsed(
        '<Run id="a" command="ls" envFrom={["one", "two"]} gitAuthId="one" />\n\n<GitLogin id="one" />\n\n<GitHubLogin id="two" />',
      )
      expect(doc.blocks.flatMap(errorsOf)).toEqual([])
      expect(doc.blocks[0]?.shared.envFrom).toEqual([id("one"), id("two")])
      expect(brief(doc.warnings.filter((w) => w.code === "envConflict"))).toEqual([
        [
          "envConflict",
          1,
          '`envFrom` on <Run id="a"> names <GitLogin id="one"> and <GitHubLogin id="two">, which both declare GITHUB_TOKEN, GITLAB_TOKEN. A run gets them from <GitHubLogin id="two">, the later one.',
        ],
      ])
      // The one id comparison: `-` and `_` are the same.
      const same = parsed(
        '<Run id="a" command="ls" envFrom="git_auth" githubAuthId="git-auth" />\n\n<GitLogin id="git-auth" />',
      )
      expect(same.blocks[0]?.shared.envFrom).toEqual([id("git_auth")])
      expect(same.warnings.map((w) => w.code)).toEqual(["deprecatedProp"])
    })

    // Today's app gave a run only an *AuthId's own variables, from whatever
    // block it named (web/src/components/mdx/_shared/hooks/useScriptExecution.ts):
    // from a block of another kind, none. As a source, it would give them all.
    it("refuses an *AuthId that names a block of another kind, saying to name it in envFrom", () => {
      const source =
        '<Run id="a" command="ls" awsAuthId="g" githubAuthId="setup" />\n\n<GoogleLogin id="g" />\n\n<Run id="setup" command="make" />'
      expect(errors(source).map((e) => [e.code, e.location.prop, e.message])).toEqual([
        [
          "missingCapability",
          "awsAuthId",
          '`awsAuthId` on <Run id="a"> names <GoogleLogin id="g">, and `awsAuthId` names only a block that gives aws credentials: <CloudLogin>. To give the run the variables of <GoogleLogin id="g">, name it in `envFrom` in place of `awsAuthId`.',
        ],
        [
          "missingCapability",
          "githubAuthId",
          '`githubAuthId` on <Run id="a"> names <Run id="setup">, and `githubAuthId` names only a block that gives git credentials: <GitHubLogin>, <GitLogin>. To give the run the variables of <Run id="setup">, name it in `envFrom` in place of `githubAuthId`.',
        ],
      ])
      // No edge, and no warning that says it still works.
      const doc = parsed(source)
      expect(doc.edges).toEqual([])
      expect(doc.warnings).toEqual([])
      // What it may name does not depend on envFrom naming the block too.
      const named = errors(
        '<Run id="a" command="ls" envFrom={["g"]} gitAuthId="g" />\n\n<GoogleLogin id="g" />',
      )
      expect(named.map((e) => [e.code, e.location.prop])).toEqual([
        ["missingCapability", "gitAuthId"],
      ])
      // Read as a block's git-credential prop, one the graph refuses says it no more than one read as a source.
      const clone = parse(
        '<Clone id="c" url="https://example.com/r.git" githubAuthId="cloud" />\n\n<CloudLogin id="cloud" />',
      )
      expect(configErrors(clone).map((e) => [e.code, e.location.prop])).toEqual([
        ["missingCapability", "githubAuthId"],
      ])
      expect(clone._tag === "Parsed" ? clone.document.warnings : undefined).toEqual([])
    })

    it("warns when two credential blocks in one envFrom declare a name in common", () => {
      const doc = parsed(
        '<Run id="a" command="ls" envFrom={["one", "setup", "two"]} />\n\n<Run id="setup" command="make" />\n\n<GitLogin id="one" />\n\n<GitHubLogin id="two" />',
      )
      expect(brief(doc.warnings)).toEqual([
        [
          "envConflict",
          1,
          '`envFrom` on <Run id="a"> names <GitLogin id="one"> and <GitHubLogin id="two">, which both declare GITHUB_TOKEN, GITLAB_TOKEN. A run gets them from <GitHubLogin id="two">, the later one.',
        ],
      ])
      expect(doc.warnings[0]?.location.prop).toBe("envFrom")
    })

    it("does not warn for credential blocks whose names differ, or a task's exports, which it cannot know", () => {
      expect(
        warnings(
          '<Run id="a" command="ls" envFrom={["git", "cloud", "setup"]} />\n\n<Run id="setup" command="make" />\n\n<GitLogin id="git" />\n\n<CloudLogin id="cloud" />',
        ),
      ).toEqual([])
    })

    it("reads githubAuthId as the block's git-credential prop, gitAuthId, with a warning", () => {
      const doc = parsed(
        '<Clone id="g" url="https://example.com/r.git" githubAuthId="gh" />\n\n<GitHubLogin id="gh" />',
      )
      expect(propsOf(doc.blocks[0])).toEqual({ url: "https://example.com/r.git", gitAuthId: "gh" })
      expect(doc.blocks[0]?.shared).toEqual({})
      expect(brief(doc.warnings)).toEqual([
        [
          "deprecatedProp",
          1,
          '`githubAuthId` still works as `gitAuthId`, its generic name: gitAuthId="gh" names the same block.',
        ],
      ])
      expect(doc.warnings[0]).not.toHaveProperty("suggestion")
    })

    it("quotes an id as a message quotes a name, its first 60 characters, in the warning for githubAuthId and for each *AuthId, and suggests none it cut", () => {
      const long = "x".repeat(100_000)
      const cut = `${"x".repeat(60)}…`
      const alias = parsed(
        `<Clone id="g" url="https://example.com/r.git" githubAuthId="${long}" />\n\n<GitHubLogin id="${long}" />`,
      )
      const [aliased] = alias.warnings.filter(({ code }) => code === "deprecatedProp")
      expect(aliased?.message).toBe(
        `\`githubAuthId\` still works as \`gitAuthId\`, its generic name: gitAuthId="${cut}" names the same block.`,
      )
      expect(aliased?.suggestion).toBeUndefined()
      const read = parsed(
        `<Run id="a" command="ls" awsAuthId="${long}" githubAuthId="gh" />\n\n<CloudLogin id="${long}" />\n\n<GitHubLogin id="gh" />`,
      )
      expect(read.warnings.map((w) => [w.message.length < 1_000, w.suggestion])).toEqual([
        [true, undefined],
        [true, undefined],
      ])
      expect(read.warnings[0]?.message).toContain(`envFrom={["${cut}", "gh"]}`)
    })

    it("leaves an *AuthId prop to a block that has it as its own", () => {
      const doc = parsed(
        '<Clone id="g" url="https://example.com/r.git" gitAuthId="git-auth" />\n\n<GitLogin id="git-auth" />',
      )
      expect(propsOf(doc.blocks[0])).toEqual({
        url: "https://example.com/r.git",
        gitAuthId: "git_auth",
      })
      expect(doc.blocks[0]?.shared).toEqual({})
      expect(doc.warnings).toEqual([])
    })
  })

  describe("a block that names no git credential", () => {
    // Clone has no lookup. Browse has one, and runs a process, so it takes `envFrom`.
    const REGISTRY = {
      ...SCOPED,
      Browse: defineTask({
        ...TOY_REGISTRY.Clone,
        name: "Browse",
        effects: ["process", "network"],
        lookup: defineLookup({
          does: "list what the toy knows",
          request: Schema.Struct({}),
          reply: Schema.Struct({}),
          answer: () => Effect.succeed({}),
        }),
      }),
    }
    const unnamed = (source: string) => {
      const result = parseRunbook(source, REGISTRY, {
        file: "demo/runbook.mdx",
        appVersion: "0.31.0",
      })
      const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
      return warnings.filter(({ code }) => code === "unnamedGitCredential")
    }
    const CLONE = '<Clone id="c" url="https://example.com/r.git" />'

    it("warns, at the block and the prop to write, in a runbook with one git sign-in", () => {
      const [warning, ...others] = unnamed(`<GitLogin id="git" />\n\n${CLONE}`)
      expect(others).toEqual([])
      expect(warning?.location.span.start.line).toBe(3)
      expect(warning?.location.block).toEqual({ tag: "Clone", id: "c" })
      expect(warning?.location.prop).toBe("gitAuthId")
      // The message says what to write, so the window adds no "Did you mean".
      expect(warning?.suggestion).toBeUndefined()
      expect(warning?.message).toContain('<Clone id="c"> names no git credential')
      expect(warning?.message).toContain('<GitLogin id="git">')
      expect(warning?.message).toContain(
        'Add gitAuthId="git" to name it; the block then waits for it to sign in.',
      )
      expect(warning?.message).toContain("token only from its variables")
    })

    it("says the form lists nothing from the host only of a block that has a lookup", () => {
      const [clone] = unnamed(`<GitLogin id="git" />\n\n${CLONE}`)
      const [browse] = unnamed(
        '<GitLogin id="git" />\n\n<Browse id="b" url="https://example.com/r.git" />',
      )
      expect(clone?.message).not.toContain("lists nothing")
      expect(browse?.message).toContain("the block's form lists nothing from the git host")
      expect(browse?.message).toContain("token only from its variables")
    })

    it("names the sign-in as it is written, when it is an alias or in front of the block", () => {
      const [warning] = unnamed(`${CLONE}\n\n<GitHubLogin id="gh_auth" />`)
      expect(warning?.location.span.start.line).toBe(1)
      expect(warning?.message).toContain('<GitHubLogin id="gh_auth">')
      expect(warning?.message).toContain(
        'Add gitAuthId="gh_auth" to name it; the block then waits for it to sign in.',
      )
    })

    it("warns for each block that names none, and only those", () => {
      const found = unnamed(
        `<GitLogin id="git" />\n\n${CLONE}\n\n<Clone id="d" url="https://example.com/r.git" gitAuthId="git" />\n\n<Browse id="b" url="https://example.com/r.git" />`,
      )
      expect(found.map(({ location }) => location.block?.id)).toEqual(["c", "b"])
    })

    it("still warns for a block that names the sign-in in envFrom, which no lookup reads", () => {
      const [warning] = unnamed(
        '<GitLogin id="git" />\n\n<Browse id="b" url="https://example.com/r.git" envFrom="git" />',
      )
      expect(warning?.location.block?.id).toBe("b")
    })

    it("warns in a runbook with one git sign-in and a sign-in of another kind, which gives no git credential", () => {
      const [warning, ...others] = unnamed(
        `<GitLogin id="git" />\n\n<CloudLogin id="aws" />\n\n${CLONE}`,
      )
      expect(others).toEqual([])
      expect(warning?.message).toContain('the runbook has one, <GitLogin id="git">')
      expect(warning?.message).toContain('Add gitAuthId="git" to name it')
    })

    it("lists the first warnings and counts the rest in one line", () => {
      const clones = Array.from(
        { length: MAX_WARNINGS + 2 },
        (_, at) => `<Clone id="c${at}" url="https://example.com/r.git" />`,
      )
      const result = parseRunbook([`<GitLogin id="git" />`, ...clones].join("\n\n"), REGISTRY, {
        file: "demo/runbook.mdx",
        appVersion: "0.31.0",
      })
      const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.slice(0, MAX_WARNINGS).map(({ location }) => location.block?.id)).toEqual(
        clones.slice(0, MAX_WARNINGS).map((_, at) => `c${at}`),
      )
      expect(warnings.at(-1)?.message).toBe(
        "And 2 more blocks that name no git credential from here on, not listed one by one.",
      )
    })

    it("warns for none in a runbook with no git sign-in or with two", () => {
      expect(unnamed(CLONE)).toEqual([])
      expect(unnamed(`<CloudLogin id="aws" />\n\n${CLONE}`)).toEqual([])
      expect(unnamed(`<GitLogin id="one" />\n\n<GitHubLogin id="two" />\n\n${CLONE}`)).toEqual([])
    })

    it("warns for none when the block names a sign-in, by gitAuthId or its old name githubAuthId", () => {
      for (const prop of ["gitAuthId", "githubAuthId"])
        expect(
          unnamed(
            `<GitLogin id="git" />\n\n<Clone id="c" url="https://example.com/r.git" ${prop}="git" />`,
          ),
        ).toEqual([])
    })

    it("warns for none of a block with no git-credential prop, whether or not it names the sign-in", () => {
      expect(
        unnamed(
          '<GitLogin id="git" />\n\n<Run id="a" command="ls" />\n\n<Run id="b" command="ls" envFrom="git" />',
        ),
      ).toEqual([])
    })

    it("warns for none of a block with configuration errors, nor when the one sign-in has no id to write", () => {
      expect(unnamed('<GitLogin id="git" />\n\n<Clone id="c" />')).toEqual([])
      expect(unnamed(`<GitLogin />\n\n${CLONE}`)).toEqual([])
    })

    it("quotes a long id cut at 60 characters", () => {
      const long = "x".repeat(100_000)
      const [warning] = unnamed(`<GitLogin id="${long}" />\n\n${CLONE}`)
      expect(warning?.message.length).toBeLessThan(1_000)
      expect(warning?.message).toContain(`gitAuthId="${"x".repeat(60)}…"`)
    })
  })

  describe("an `env` value that reads a field", () => {
    const form = (formId: string, ...fields: ReadonlyArray<string>) =>
      [
        `<Form id="${formId}">`,
        "```yaml",
        ...fields.flatMap((name) => [`- name: ${name}`, "  type: string"]),
        "```",
        "</Form>",
      ].join("\n")

    // Its run fails before it starts, naming the variable.
    it("warns at a field no form the block reads has, with the nearest field, and the block still runs", () => {
      const doc = parsed(
        [
          form("config", "region", "bucket"),
          '<Run id="deploy" command="ls" inputsId="config" env={{ REGION: "{{ .inputs.regoin }}", BUCKET: "{{ .inputs.bucket }}" }} />',
          '<Run id="alone" command="ls" env={{ NAME: "{{ .inputs.name }}" }} />',
        ].join("\n\n"),
      )
      expect(doc.blocks.map((node) => node._tag)).toEqual([
        "Configured",
        "Configured",
        "Configured",
      ])
      expect(
        doc.warnings.map(({ code, location: { span, block, prop }, suggestion }) => [
          code,
          span.start.line,
          block?.id,
          prop,
          suggestion,
        ]),
      ).toEqual([
        ["unknownField", 10, "deploy", "env", "region"],
        ["unknownField", 12, "alone", "env", undefined],
      ])
      // What the author acts on: the variable, the field, and where a field comes from.
      expect(doc.warnings[0]?.message).toContain("REGION")
      expect(doc.warnings[0]?.message).toContain("regoin")
      expect(doc.warnings[1]?.message).toContain("inputsId")
    })

    it("gives no warning for a field of a form the block reads: one inputsId names, one nested in it, or its own", () => {
      const registry = {
        ...TOY_REGISTRY,
        Own: defineTask({
          ...TOY_REGISTRY.Run,
          name: "Own",
          fields: () => Effect.succeed(toyFormSpec([{ name: "branch", type: "string" }])),
        }),
      }
      const result = parseRunbook(
        [
          form("config", "region"),
          '<Run id="a" command="ls" inputsId="config" env={{ R: "{{ .inputs.region }}" }} />',
          '<Run id="b" command="ls" env={{ N: "{{ .inputs.name }}" }}>',
          form("here", "name"),
          "</Run>",
          '<Own id="c" command="ls" env={{ B: "{{ .inputs.branch }}" }} />',
          '<Form id="maps">\n```yaml\n- name: tags\n  type: map\n```\n</Form>',
          '<Run id="d" command="ls" inputsId="maps" env={{ E: "{{ .inputs.tags.env }}" }} />',
        ].join("\n\n"),
        registry,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
      )
      expect(configErrors(result)).toEqual([])
      expect(result._tag === "Parsed" && result.document.warnings).toEqual([])
    })

    it("reads the fields of every form inputsId names, and suggests the nearest of them all", () => {
      const doc = parsed(
        [
          form("one", "region"),
          form("two", "bucket"),
          form("three", "zone"),
          '<Run id="a" command="ls" inputsId={["one", "two", "three"]} env={{ R: "{{ .inputs.region }}", B: "{{ .inputs.bucket }}", Z: "{{ .inputs.zone }}", X: "{{ .inputs.zon }}" }} />',
        ].join("\n\n"),
      )
      expect(doc.warnings.map(({ code, suggestion }) => [code, suggestion])).toEqual([
        ["unknownField", "zone"],
      ])
      expect(doc.warnings[0]?.message).toContain("`X`")
    })

    // A field it can't know of isn't one the run lacks: no guess.
    it("gives no warning when a form the block reads can't be read here, or the block has configuration errors", () => {
      const registry = {
        ...TOY_REGISTRY,
        Unread: defineForm({
          ...TOY_REGISTRY.Form,
          name: "Unread",
          fields: () => Effect.fail([new PropError({ prop: "variables", message: "unread" })]),
        }),
      }
      const result = parseRunbook(
        [
          '<Run id="a" command="ls" inputsId="gone" env={{ R: "{{ .inputs.region }}" }} />',
          '<Form id="broken">\n```yaml\n- name: region\n  type: nope\n```\n</Form>',
          '<Run id="b" command="ls" inputsId="broken" env={{ R: "{{ .inputs.regoin }}" }} />',
          '<Unread id="unread">\n```yaml\n- name: region\n  type: string\n```\n</Unread>',
          '<Run id="c" command="ls" inputsId="unread" env={{ R: "{{ .inputs.regoin }}" }} />',
          '<Run id="plain" command="ls" />',
          '<Run id="d" command="ls" inputsId="plain" env={{ R: "{{ .inputs.region }}" }} />',
        ].join("\n\n"),
        registry,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
      )
      expect(configErrors(result).map((error) => [error.code, error.location.block?.id])).toEqual([
        ["missingReference", "a"],
        ["badChildren", "broken"],
        ["missingCapability", "d"],
      ])
      expect(result._tag === "Parsed" && result.document.warnings).toEqual([])
    })

    // A form's `fields` is block code, and the parse runs for every client: a
    // bug in one must not stop the parse, nor leave work running after it.
    it("reads no fields of a form whose `fields` throws or waits, and leaves none of it running", () => {
      let stopped = 0
      const registry = {
        ...TOY_REGISTRY,
        Throws: defineForm({
          ...TOY_REGISTRY.Form,
          name: "Throws",
          fields: () => {
            throw new Error("a bug in the block")
          },
        }),
        Waits: defineForm({
          ...TOY_REGISTRY.Form,
          name: "Waits",
          fields: () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => stopped++))),
        }),
      }
      const read = () =>
        parseRunbook(
          [
            form("t", "region").replaceAll("Form", "Throws"),
            form("w", "region").replaceAll("Form", "Waits"),
            '<Run id="a" command="ls" inputsId="t" env={{ R: "{{ .inputs.regoin }}" }} />',
            '<Run id="b" command="ls" inputsId="w" env={{ R: "{{ .inputs.regoin }}" }} />',
          ].join("\n\n"),
          registry,
          { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        )
      expect(read).not.toThrow()
      const result = read()
      expect(configErrors(result)).toEqual([])
      expect(result._tag === "Parsed" && result.document.warnings).toEqual([])
      // Stopped by the time each parse returned.
      expect(stopped).toBe(2)
    })

    // A form such as Inputs with `path` reads its fields from the file it names.
    it("reads a form's fields from the files it names", () => {
      const registry = {
        ...TOY_REGISTRY,
        FileForm: defineForm({
          name: "FileForm",
          since: "0.1.0",
          class: "form",
          props: Schema.Struct({ path: RunbookPath }),
          children: { kind: "none" },
          references: {},
          runbookFiles: (p) => [p.path],
          provides: ["values"],
          effects: [],
          outputs: () => ({}),
          fields: (p, files) => {
            const text = files.get(p.path)
            return text === undefined
              ? Effect.fail([new PropError({ prop: "path", message: "not read" })])
              : Effect.succeed(
                  toyFormSpec(
                    text
                      .split("\n")
                      .flatMap((name) => (name === "" ? [] : [{ name, type: "string" }])),
                  ),
                )
          },
        }),
      }
      const text = "region\nbucket\n"
      const result = parseRunbook(
        [
          '<FileForm id="config" path="vars.txt" />',
          '<Run id="deploy" command="ls" inputsId="config" env={{ R: "{{ .inputs.regoin }}", B: "{{ .inputs.bucket }}" }} />',
        ].join("\n\n"),
        registry,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        new Map([
          [
            toPath("vars.txt"),
            {
              _tag: "Found",
              hash: toHash(`sha256:${createHash("sha256").update(text).digest("hex")}`),
              texts: [{ path: "vars.txt", text, bytes: Buffer.from(text), mode: 0o644 }],
            },
          ],
        ]),
      )
      expect(configErrors(result)).toEqual([])
      expect(
        result._tag === "Parsed" &&
          result.document.warnings.map(({ code, location: { block }, suggestion }) => [
            code,
            block?.id,
            suggestion,
          ]),
      ).toEqual([["unknownField", "deploy", "region"]])
    })

    // An output is no form's field: the block that gives it is checked as it runs.
    it("gives no warning for an `env` value that reads an output", () => {
      const doc = parsed(
        [
          '<Run id="mk" command="true" outputs={["k"]} />',
          '<Run id="use" command="ls" env={{ K: "{{ .outputs.mk.k }}" }} />',
        ].join("\n\n"),
      )
      expect(doc.warnings).toEqual([])
    })

    it("warns once for a field one variable reads twice, and suggests the field a map key is read from", () => {
      const doc = parsed(
        [
          form("config", "region"),
          '<Run id="a" command="ls" inputsId="config" env={{ A: "{{ .inputs.regoin }}-{{ .inputs.regoin }}", T: "{{ .inputs.regoin.env }}" }} />',
        ].join("\n\n"),
      )
      expect(doc.warnings.map(({ code, suggestion }) => [code, suggestion])).toEqual([
        ["unknownField", "region"],
        ["unknownField", "region"],
      ])
      expect(doc.warnings[0]?.message).toContain("`A`")
      expect(doc.warnings[1]?.message).toContain("`T`")
    })

    // A run reads the first block with an id; a later one with the same id is an error.
    it("reads the first of two forms that share an id, as a run does", () => {
      const result = parse(
        [
          form("config", "region"),
          form("config", "bucket"),
          '<Run id="a" command="ls" inputsId="config" env={{ B: "{{ .inputs.bucket }}" }} />',
        ].join("\n\n"),
      )
      expect(configErrors(result).map(({ code }) => code)).toEqual(["duplicateId"])
      expect(
        (result._tag === "Parsed" ? result.document.warnings : []).map(({ code, message }) => [
          code,
          message.includes("`bucket`"),
        ]),
      ).toEqual([["unknownField", true]])
    })

    // The search compares each field with the name, so a form of a MiB, with 12,000, is not searched.
    it("lists a field no form has without a suggestion when the forms hold more fields than a search compares", () => {
      const suggestionFor = (fields: number) =>
        parsed(
          [
            form("config", ...Array.from({ length: fields }, (_, at) => `field_${at}`)),
            '<Run id="a" command="ls" inputsId="config" env={{ F: "{{ .inputs.fieldd_7 }}" }} />',
          ].join("\n\n"),
        ).warnings.map(({ code, suggestion }) => [code, suggestion])
      expect(suggestionFor(500)).toEqual([["unknownField", "field_7"]])
      expect(suggestionFor(501)).toEqual([["unknownField", undefined]])
    })

    // There the author changes it, though the block starts lines above.
    it("warns at the `env` prop", () => {
      const doc = parsed(
        [
          form("config", "region"),
          '<Run id="a" command="ls" inputsId="config"\n  env={{ R: "{{ .inputs.regoin }}" }} />',
        ].join("\n\n"),
      )
      expect(
        doc.warnings.map(({ location: { span } }) => [span.start.line, span.start.column]),
      ).toEqual([[9, 3]])
    })

    it("counts the `env` values that read a field no form has past the warnings it lists", () => {
      const reads = Array.from(
        { length: MAX_WARNINGS + 2 },
        (_, index) => `V${index}: "{{ .inputs.a${index} }}"`,
      )
      const doc = parsed(`<Run id="a" command="ls" env={{ ${reads.join(", ")} }} />`)
      expect(doc.warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(doc.warnings.at(-1)?.message).toBe(
        "And 2 more `env` values that read a field no form has from here on, not listed one by one.",
      )
    })

    it("quotes at most 60 characters of each name the env warning holds", () => {
      const doc = parsed(
        `<Run id="${"i".repeat(100_000)}" command="ls" env={{ ${"V".repeat(100_000)}: "{{ .inputs.${"p".repeat(100_000)} }}" }} />`,
      )
      expect(doc.warnings.map(({ code }) => code)).toEqual(["unknownField"])
      const message = doc.warnings[0]?.message ?? ""
      expect(message.length).toBeLessThan(MAX_QUOTING_MESSAGE)
      expect(message).toContain(`\`${"V".repeat(60)}…\``)
      expect(message).toContain(`{{ .inputs.${"p".repeat(60)}… }}`)
    })

    // The parse runs when a runbook opens, before it is trusted, and the
    // search compares each field with every field the forms have.
    it("searches for a suggestion only for a warning it lists", () => {
      const searches = (reads: number) => {
        const search = spyOn(nearestModule, "nearest")
        try {
          const env = Array.from(
            { length: reads },
            (_, index) => `V${index}: "{{ .inputs.region${index} }}"`,
          )
          const doc = parsed(
            [
              form("config", "region"),
              `<Run id="a" command="ls" inputsId="config" env={{ ${env.join(", ")} }} />`,
            ].join("\n\n"),
          )
          return [
            doc.warnings.filter(({ suggestion }) => suggestion !== undefined).length,
            search.mock.calls.length,
          ]
        } finally {
          search.mockRestore()
        }
      }
      // Each read's field is `region` and a number, so each listed warning suggests `region`.
      expect(searches(MAX_WARNINGS)).toEqual([MAX_WARNINGS, MAX_WARNINGS])
      // The reads past the warnings listed are counted, and searched for no more.
      expect(searches(MAX_WARNINGS + 50)).toEqual([MAX_WARNINGS, MAX_WARNINGS])
    })
  })
})

describe("writtenProps", () => {
  const shared = <N extends string>(...names: ReadonlyArray<N>) =>
    names.map((name) => ({ kind: "shared" as const, name }))
  const own = (...names: ReadonlyArray<string>) =>
    names.map((name) => ({ kind: "own" as const, name }))

  it("lists a task's id, its own props, the shared props of a task that runs a process, and the *AuthId names it reads as envFrom", () => {
    expect(writtenProps(TOY_REGISTRY.Run)).toEqual([
      { kind: "id", required: true },
      ...own("command", "path", "shell", "args", "outputs", "doneMessage"),
      ...shared(
        "title",
        "description",
        "autoCollapse",
        "inputsId",
        "dependsOn",
        "envFrom",
        "env",
        "showWhenBlock",
      ),
      ...["awsAuthId", "googleAuthId", "azureAuthId", "githubAuthId", "gitAuthId"].map((name) => ({
        kind: "deprecated" as const,
        name,
        readAs: "envFrom",
      })),
    ])
  })

  it("lists a display block's id as optional, its own title and description as its own, and only the shared inputsId", () => {
    expect(writtenProps(TOY_REGISTRY.Note)).toEqual([
      { kind: "id", required: false },
      ...own("type", "title", "description", "confirmationText", "allowPermanentHide"),
      ...shared("inputsId"),
    ])
  })

  it("leaves out the prop a block's children fill", () => {
    expect(writtenProps(TOY_REGISTRY.Form)).toEqual([
      { kind: "id", required: true },
      ...shared("title", "description", "autoCollapse", "inputsId"),
    ])
  })

  it("reads githubAuthId as a block's own git credential prop, on a block that runs no process", () => {
    expect(writtenProps(TOY_REGISTRY.Clone)).toEqual([
      { kind: "id", required: true },
      ...own("url", "gitAuthId"),
      ...shared("title", "description", "autoCollapse", "inputsId", "dependsOn", "showWhenBlock"),
      { kind: "deprecated", name: "githubAuthId", readAs: "gitAuthId" },
    ])
  })

  /** A block of the scope each deprecated name reads, as SCOPED has them. */
  const SCOPE_BLOCK: Readonly<Record<string, string>> = {
    awsAuthId: "CloudLogin",
    googleAuthId: "GoogleLogin",
    azureAuthId: "AzureLogin",
    githubAuthId: "GitLogin",
    gitAuthId: "GitLogin",
  }

  it("names each prop the parser takes: each own or shared one draws no warning, and each deprecated one a deprecatedProp", () => {
    let checked = 0
    for (const [tag, entry] of Object.entries(SCOPED)) {
      if (isAlias(entry) || isChooser(entry)) continue
      for (const prop of blocksOf(SCOPED, tag).flatMap(writtenProps)) {
        if (prop.kind === "id") continue
        const target = prop.kind === "deprecated" ? `<${SCOPE_BLOCK[prop.name]} id="x" />\n\n` : ""
        const result = parse(`${target}<${tag} id="a" ${prop.name}="x" />`)
        const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
        expect(
          warnings.filter((w) => w.location.prop === prop.name).map((w) => w.code),
          `<${tag}> ${prop.name}`,
        ).toEqual(prop.kind === "deprecated" ? ["deprecatedProp"] : [])
        checked++
      }
      const result = parse(`<${tag} id="a" notAProp="x" />`)
      const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
      expect(
        warnings.map((w) => w.code),
        `<${tag}> notAProp`,
      ).toEqual(["unknownProp"])
    }
    expect(checked).toBeGreaterThan(50)
  })
})

// A path inside a folder a block names is the runbook's own text, so each
// message that says one quotes it through `saidPath`: marked, and cut.
describe("what is wrong with a file in a folder a block names", () => {
  const folder = toPath("scripts")
  const inside = `scripts/x\u202E.sh`
  const marked = "scripts/x<U+202E>.sh"

  it.each([
    [
      "can't be read",
      { _tag: "Unreadable", path: inside },
      `, and ${marked} in it can't be read. Check its permissions.`,
    ],
    [
      "is over a limit",
      { _tag: "OverLimit", limit: "fileBytes", path: inside },
      `, and ${marked} in it is over 1 MiB. A file a block names may hold at most 1 MiB.`,
    ],
    [
      "is not text",
      { _tag: "NotText", notText: "nul", path: inside },
      `, and ${marked} in it holds a NUL byte. A script file must be text, with no NUL, so a run runs what Runbooks shows.`,
    ],
    [
      "is neither a file nor a folder",
      { _tag: "NotAFile", path: inside },
      `, and ${marked} in it is neither a file nor a folder: a symbolic link, say. A folder a block names may hold only files and folders.`,
    ],
  ] as const)("quotes the path of a file that %s, marked", (_, fact, said) => {
    expect(fileProblem(folder, fact)).toBe(said)
  })

  it("says where the files a block names pass the inputs it may read, which the parse finds", () => {
    expect(fileProblem(folder, { _tag: "OverLimit", limit: "inputs", path: inside })).toBe(
      `, and ${marked} in it is where the files a block names pass 1,000 distinct inputs, each read as \`{{ .inputs.<name> }}\`. A block may read at most 1,000.`,
    )
  })

  it("says where the files of the runbook's blocks pass the inputs they may read between them, which the parse finds", () => {
    expect(fileProblem(folder, { _tag: "OverLimit", limit: "runbookInputs", path: inside })).toBe(
      `, and ${marked} in it is where the files the runbook's blocks name pass 10,000 inputs between them, each block counting the distinct inputs its own files read as \`{{ .inputs.<name> }}\`. A runbook may read at most 10,000.`,
    )
  })

  it("lets the loader name no limit it doesn't find, the inputs a block's files read among them", () => {
    // @ts-expect-error: the loader never finds the inputs a block's files read: the parse counts them.
    const found: FileFact = { _tag: "OverLimit", limit: "inputs", path: inside }
    // @ts-expect-error: nor the inputs the files of all a runbook's blocks read between them.
    const between: FileFact = { _tag: "OverLimit", limit: "runbookInputs", path: inside }
    expect([found._tag, between._tag]).toEqual(["OverLimit", "OverLimit"])
  })

  it("cuts a path of 200,000 characters at 1,024", () => {
    const long = `scripts/${"x".repeat(200_000)}`
    expect(fileProblem(folder, { _tag: "NotAFile", path: long })).toStartWith(
      `, and scripts/${"x".repeat(1_016)}… in it is neither`,
    )
  })
})

// A name the author wrote reaches a configuration error as the place in a
// prop where it is wrong, or as the character the MDX parser refuses. Each
// is marked, so `runbooks validate` prints nothing a terminal would act on
// and no one reads text that isn't there.
describe("an author's name in a configuration error", () => {
  const messagesOf = (source: string) => errors(source).map((error) => error.message)

  it("marks a variable name in `env` that isn't one, and cuts it", () => {
    expect(messagesOf('<Run id="a" env={{ "A\u202E": "x" }} />')).toEqual([
      "the `env` prop of <Run>: not a variable name. Use letters, digits and underscores, and don't start with a digit (at A<U+202E>)",
    ])
    const [long] = messagesOf(`<Run id="a" env={{ "${"X".repeat(5_000)}-": "x" }} />`)
    expect(long?.length).toBeLessThan(400)
  })

  it("marks a key in the path of a problem in a block's YAML", () => {
    expect(
      messagesOf(
        '<Form id="f">\n```yaml\n- name: a\n  type: string\n  showWhen: { "B\u202E": 1 }\n```\n</Form>',
      ),
    ).toEqual(["The YAML in <Form> isn't valid: Expected array (at 0.showWhen.B<U+202E>)."])
  })

  it("marks the character the MDX parser refuses, where it quotes it", () => {
    const [message] = messagesOf('<Run id="a" a\u202Eb="1" />')
    expect(message).toStartWith("Unexpected character `[U+202E]` (U+202E) in attribute name")
    expect(message).not.toMatch(/\u202E/u)
  })
})
