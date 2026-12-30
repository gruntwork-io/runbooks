import { describe, expect, it, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { posix } from "node:path"
import { Parser } from "acorn"
import { Effect, Result, Schema, Stream } from "effect"
import {
  ONLY_MARKS_DONE,
  type Alias,
  BlockId,
  defineCredential,
  defineDisplay,
  defineForm,
  defineLookup,
  defineTask,
  PropError,
  RunbookPath,
  PermissionBits,
} from "@runbooks/blocks-core/contract"
import { MAX_VALUE_DEPTH } from "@runbooks/blocks-core/form"
import { blocksOf, isAlias, isChooser, type Registry } from "@runbooks/blocks-core/registry"
import * as saidModule from "../domain/boilerplate/said.ts"
import { SAID_CHARS } from "../domain/boilerplate/said.ts"
import { LOG_CHANNELS } from "../domain/exec/logChannels.ts"
import { RUN_VARIABLES } from "../engine/runFiles.ts"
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
import { MAX_EXPRESSION_WORK } from "./expressionWork.ts"
import { type FileFact, RUNBOOK_FILE_LIMITS } from "./files.ts"
import { MAX_NESTING } from "./mdx.ts"
import * as nearestModule from "./nearest.ts"
import { groupIssues } from "./issueGroups.ts"
import { fileProblem, parseRunbook, writtenProps } from "./parse.ts"
import * as templateReferencesModule from "./templateReferences.ts"

const id = Schema.decodeSync(BlockId)
const toPath = Schema.decodeSync(RunbookPath)
const toHash = Schema.decodeSync(ContentHash)

const SCOPED = {
  ...TOY_REGISTRY,
  GoogleLogin: defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "GoogleLogin",
    scope: "google",
    taskProp: { name: "googleAuthId" },
  }),
  AzureLogin: defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "AzureLogin",
    scope: "azure",
    taskProp: { name: "azureAuthId" },
  }),
}

/** Longer than any warning with each quoted name cut to 60 characters, far shorter than one quoting a name whole. */
const MAX_QUOTING_MESSAGE = 1_000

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

const refusedParse = (source: string) => {
  const result = parse(source)
  if (result._tag !== "Invalid") throw new Error("the runbook was not refused")
  return result
}

const errors = (source: string): ReadonlyArray<ConfigError> => {
  const found = configErrors(parse(source))
  if (found.length === 0) throw new Error("no errors")
  return found
}

const brief = (problems: ReadonlyArray<ConfigError | ConfigWarning>) =>
  problems.map((p) => [p.code, p.location.span.start.line, p.message] as const)

describe("parseRunbook", () => {
  describe("a block's checks of its props as written (`writtenChecks`)", () => {
    const Props = Schema.Struct({ url: Schema.String, loose: Schema.optionalKey(Schema.Boolean) })
    const pin = defineDisplay({
      name: "Pin",
      since: "0.1.0",
      class: "display",
      props: Props,
      children: { kind: "none" },
      references: {},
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

    const inTask = (formTag: string) =>
      ['<Run id="deploy" command="ls">', formTag, "```yaml", "[]", "```", "</Form>", "</Run>"].join(
        "\n",
      )

    it.each([
      ["no id", "<Form>", "missingId" as const],
      ["a bad id", '<Form id="a b">', "badProp" as const],
    ])(
      "with %s, is still marked, and its task gets the same error, listed once",
      (_, tag, code) => {
        const doc = parsed(inTask(tag))
        const [task, own] = doc.blocks
        expect([own?.nestedIn, task?.shared.inputsId, doc.edges]).toEqual([0, undefined, []])
        expect(task?._tag).toBe("Misconfigured")
        expect(errorsOf(task).map((error) => error.code)).toEqual([code])
        expect(errorsOf(task)[0]).toBe(errorsOf(own)[0]!)
        const sent = doc.blocks.flatMap(errorsOf)
        expect(groupIssues(sent, doc.file).map((group) => group.count)).toEqual([1])
      },
    )

    it("with only a prop it doesn't have, leaves its task configured", () => {
      const doc = parsed(inTask('<Form id="opts" colour="red">'))
      expect(doc.blocks.map((b) => b._tag)).toEqual(["Configured", "Configured"])
    })

    it("with no id, past the errors listed, still breaks its task, and counts no more", () => {
      const before = Array.from(
        { length: MAX_ERRORS + 1 },
        (_, index) => `<Run id="b${index}" command={5} />`,
      )
      const doc = parsed([...before, inTask("<Form>")].join("\n\n"))
      const [task, own] = doc.blocks.slice(-2)
      expect(task?._tag).toBe("Misconfigured")
      expect(errorsOf(task)).toEqual(errorsOf(own))
      const counted = groupIssues(doc.blocks.flatMap(errorsOf), doc.file)
      expect(counted.reduce((sum, group) => sum + group.count, 0)).toBe(MAX_ERRORS + 2)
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
    const [own] = parsed('{"An expression, shown as its text."}').tree.children ?? []
    expect(own).toEqual({ type: "text", value: "An expression, shown as its text." })
    expect(JSON.stringify(doc.tree)).not.toContain("position")
  })

  describe("a <details> and its <summary>", () => {
    const summaryAndRest = (source: string) => {
      const [details] = parsed(source).tree.children ?? []
      const [summary, ...rest] = details?.children ?? []
      return { name: details?.name, summary, rest }
    }
    const text = (value: string) => ({ type: "text", value })
    const paragraph = (value: string) => ({ type: "paragraph", children: [text(value)] })

    it("draws a summary on a line of its own as the summary, the first thing in the details", () => {
      const { name, summary, rest } = summaryAndRest(
        "<details>\n<summary>More **here**</summary>\n\nText\n\n</details>\n",
      )
      expect(name).toBe("details")
      expect(summary).toMatchObject({
        name: "summary",
        children: [text("More "), { type: "strong" }],
      })
      expect(rest).toEqual([paragraph("Text")])
    })

    it("reads a summary on the line of its details the same way", () => {
      const own = summaryAndRest("<details>\n<summary>More</summary>\n\nText\n\n</details>\n")
      const one = summaryAndRest("<details><summary>More</summary>\n\nText\n\n</details>\n")
      expect(one).toEqual(own)
    })

    it("keeps the words after a summary on its line as the first paragraph of the content", () => {
      const { summary, rest } = summaryAndRest(
        "<details><summary>More</summary> and more\n\nText\n\n</details>\n",
      )
      expect(summary).toMatchObject({ name: "summary", children: [text("More")] })
      expect(rest).toEqual([paragraph("and more"), paragraph("Text")])
    })

    it("unwraps a summary that holds one paragraph to its inline content, and keeps one that holds more", () => {
      const one = summaryAndRest(
        "<details>\n\n<summary>\n\nHeading\n\n</summary>\n\nText\n\n</details>\n",
      )
      expect(one.summary).toMatchObject({ name: "summary", children: [text("Heading")] })
      const two = summaryAndRest(
        "<details>\n\n<summary>\n\nHeading\n\nSecond\n\n</summary>\n\nText\n\n</details>\n",
      )
      expect(two.summary).toMatchObject({
        name: "summary",
        children: [paragraph("Heading"), paragraph("Second")],
      })
    })

    it("leaves a details with no summary as its content", () => {
      expect(summaryAndRest("<details>\n\nText\n\n</details>\n")).toMatchObject({
        summary: paragraph("Text"),
        rest: [],
      })
    })

    it("keeps inline code that holds a one-line details whole, and opens the one-line details after it", () => {
      const doc = parsed(
        "text `a\n<details><summary>b</summary> c`\n\n<details><summary>A</summary>\n\nx\n\n</details>\n",
      )
      const [prose, details] = doc.tree.children ?? []
      expect(JSON.stringify(prose)).toContain("a\\n<details><summary>b</summary> c")
      expect(details).toMatchObject({
        name: "details",
        children: [{ name: "summary", children: [text("A")] }, paragraph("x")],
      })
    })

    it("names a real unclosed details at its own line when a one-line details inside an expression comes first", () => {
      const found = errors("{`a\n<details><summary>b</summary>`}\n\n<details>\n\nreal\n")
      expect(found.map((e) => [e.location.span.start.line, e.message])).toEqual([
        [4, expect.stringContaining("`<details>`")],
      ])
    })

    it("reports a syntax error after a one-line details at its own line, naming its span in the file's lines", () => {
      const found = errors(
        '<details><summary>A</summary>\n\nx\n\n</details>\n\nfine\n\n<Note title="x">\n\ntext\n',
      )
      expect(found.map((e) => [e.location.span.start.line, e.message])).toEqual([
        [9, expect.stringContaining("(9:1-9:17)")],
      ])
    })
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

      const [left] = errors('<Clone id="g" />')
      expect(left?.location).toMatchObject({ block: { tag: "Clone", id: "g" }, prop: "url" })
    })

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

    it("refuses a name a shell can't export", () => {
      for (const name of ["1ST", "MY-VAR", "A B", "X=Y", ""]) {
        const found = errors(`<Run id="a" env={{ ${JSON.stringify(name)}: "x", OK: "y" }} />`)
        expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "env"]])
        expect(found[0]?.message).toContain(`not a variable name`)
        expect(found[0]?.message).toEndWith(`(at ${name})`)
      }
    })

    it("refuses the names Runbooks sets for every run", () => {
      for (const name of [...RUN_VARIABLES, ...LOG_CHANNELS.map(({ envVar }) => envVar)]) {
        const found = errors(`<Run id="a" env={{ ${name}: "/elsewhere" }} />`)
        expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "env"]])
        expect(found[0]?.message).toContain("a variable Runbooks sets for every script")
        expect(found[0]?.message).toEndWith(`(at ${name})`)
      }
      expect(
        configErrors(parse('<Run id="a" env={{ MY_RUNBOOK_OUTPUT: "x", REPO_FILES_DIR: "y" }} />')),
      ).toEqual([])
    })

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
        "{{ if .inputs.a }}y",
        "{{ else }}y",
        "y{{ end }}",
        "{{ if .inputs.a }}a{{ else }}b{{ else }}c{{ end }}",
        '{{ if hasKey .outputs.b "k" }}y{{ end }}',
        "{{ if .inputs.a | upper }}y{{ end }}",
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

    it("takes an env value that chooses with if, else if, else and eq or ne", () => {
      const choosing = JSON.stringify(
        '{{ if .inputs.a }}x{{ else if eq .inputs.b "y" }}y{{ else }}z{{ end }}',
      )
      const comparing = JSON.stringify('{{ if ne .inputs.a "" }}x{{ end }}')
      const doc = parse(`<Run id="a" env={{ A: ${choosing}, B: ${comparing} }} />`)
      expect(configErrors(doc).filter((error) => error.code === "badProp")).toEqual([])
    })

    it("refuses an env value with an if inside 100 others, naming the variable", () => {
      const nested = (depth: number) =>
        `${"{{ if .inputs.a }}".repeat(depth)}x${"{{ end }}".repeat(depth)}`
      const refusedAt = (depth: number) =>
        configErrors(
          parse(`<Run id="a" env={{ OK: "y", DEEP: ${JSON.stringify(nested(depth))} }} />`),
        )
      expect(refusedAt(100)).toEqual([])
      const found = refusedAt(101)
      expect(found.map((e) => [e.code, e.location.prop])).toEqual([["badProp", "env"]])
      expect(found[0]?.message).toEndWith("(at DEEP)")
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

    describe("the repository a block needs", () => {
      const Needs = defineTask({
        name: "Needs",
        since: "0.1.0",
        class: "task",
        props: Schema.Struct({ repository: BlockId }),
        children: { kind: "none" },
        references: { repository: "repository" },
        effects: [],
        outputs: () => ({}),
        run: () => Stream.empty,
        instruction: () => [],
      })
      const Optional = defineTask({
        name: "Optional",
        since: "0.1.0",
        class: "task",
        props: Schema.Struct({ repository: Schema.optionalKey(BlockId) }),
        children: { kind: "none" },
        references: { repository: "repository" },
        effects: [],
        outputs: () => ({}),
        run: () => Stream.empty,
        instruction: () => [],
      })
      const Fetch = defineTask({
        name: "Fetch",
        since: "0.1.0",
        class: "task",
        props: Schema.Struct({
          hidden: Schema.optionalKey(Schema.Boolean),
          depth: Schema.optionalKey(Schema.Number),
        }),
        children: { kind: "none" },
        references: {},
        effects: [],
        outputs: () => ({}),
        paths: () => ({ target: { root: "working", path: "repo" } }),
        repository: { path: "target", listed: (p) => p.hidden !== true },
        run: () => Stream.empty,
        instruction: () => [],
      })
      const Copy = defineTask({
        name: "Copy",
        since: "0.1.0",
        class: "task",
        props: Schema.Struct({ repository: BlockId }),
        children: { kind: "none" },
        references: { repository: "repository" },
        effects: [],
        outputs: () => ({}),
        paths: () => ({ target: { root: "working", path: "copy" } }),
        repository: { path: "target" },
        run: () => Stream.empty,
        instruction: () => [],
      })
      const Titled = defineTask({
        ...Fetch,
        name: "Titled",
        props: Schema.Struct({
          title: Schema.String,
          hidden: Schema.optionalKey(Schema.Boolean),
        }),
      })
      const rootedProps = {
        root: Schema.optionalKey(Schema.String),
        repository: Schema.optionalKey(BlockId),
      }
      const oneRoot = Schema.makeFilter((p: { root?: string; repository?: BlockId }) =>
        p.root !== undefined && p.repository !== undefined
          ? { path: ["repository"], issue: "set `root` or `repository`, not both" }
          : undefined,
      )
      const Rooted = defineTask({
        ...Optional,
        name: "Rooted",
        props: Schema.Struct(rootedProps).check(oneRoot),
      })
      const Labeled = defineTask({
        ...Optional,
        name: "Labeled",
        props: Schema.Struct({ label: Schema.String, ...rootedProps }).check(oneRoot),
      })
      const Unchecked = defineTask({
        ...Optional,
        name: "Unchecked",
        props: Schema.Struct({ label: Schema.String, ...rootedProps }),
      })
      const FOLDERS = {
        ...SCOPED,
        Needs,
        Optional,
        Fetch,
        Copy,
        Titled,
        Rooted,
        Labeled,
        Unchecked,
      }
      const checked = (source: string) => {
        const result = parseRunbook(source, FOLDERS, {
          file: "demo/runbook.mdx",
          appVersion: "0.31.0",
        })
        return {
          errors: configErrors(result),
          warnings: result._tag === "Invalid" ? result.warnings : result.document.warnings,
        }
      }
      const CLONE = '<Clone id="infra" url="https://example.com/infra.git" />'

      it("suggests the one block on the page that gives a repository, for a missing prop", () => {
        const [error, ...rest] = checked(`${CLONE}\n\n<Needs id="n" />`).errors
        expect(rest).toEqual([])
        expect(error).toMatchObject({ code: "badProp", location: { prop: "repository" } })
        expect(error?.suggestion).toBe('repository="infra"')
      })

      it("suggests none when no block gives a repository, or two do", () => {
        const none = checked('<Needs id="n" />').errors
        expect(none.map((error) => error.suggestion)).toEqual([undefined])
        const two = checked(
          `${CLONE}\n\n<Clone id="other" url="https://example.com/other.git" />\n\n<Needs id="n" />`,
        ).errors
        expect(two.map((error) => error.suggestion)).toEqual([undefined])
      })

      it("suggests to a block that gives a repository too the one another block gives, not itself", () => {
        const [error, ...rest] = checked(`${CLONE}\n\n<Copy id="c" />`).errors
        expect(rest).toEqual([])
        expect(error?.suggestion).toBe('repository="infra"')
      })

      it("suggests nothing for an id too long to say whole", () => {
        const long = "x".repeat(100)
        const [error] = checked(
          `<Clone id="${long}" url="https://example.com/infra.git" />\n\n<Needs id="n" />`,
        ).errors
        expect(error?.code).toBe("badProp")
        expect(error?.suggestion).toBeUndefined()
      })

      it("suggests the prop that takes the block a prop of another name names, for an unknown prop", () => {
        const { warnings } = checked(`${CLONE}\n\n<Optional id="o" gitCloneId="infra" />`)
        const [warning, ...rest] = warnings
        expect(rest).toEqual([])
        expect(warning).toMatchObject({ code: "unknownProp" })
        expect(warning?.suggestion).toBe('repository="infra"')
      })

      it("says what the block would say of the prop, where it can't stand beside another", () => {
        const [warning, ...rest] = checked(
          `${CLONE}\n\n<Rooted id="o" root="x" gitCloneId="infra" />`,
        ).warnings
        expect(rest).toEqual([])
        expect(warning?.suggestion).toBeUndefined()
        expect(warning?.message).toBe(
          '<Rooted> has no `gitCloneId` prop, so it is ignored. With `repository="infra"` in its place, <Rooted> has this error: set `root` or `repository`, not both.',
        )
        const alone = checked(`${CLONE}\n\n<Rooted id="o" gitCloneId="infra" />`).warnings
        expect(alone.map(({ suggestion }) => suggestion)).toEqual(['repository="infra"'])
      })

      it.each([
        ["a required prop is missing", 'root="x"'],
        ["another prop is of the wrong type", 'label="l" root={5}'],
      ])("suggests nothing where it can't ask the block's cross checks: %s", (_, props) => {
        const { warnings } = checked(`${CLONE}\n\n<Labeled id="o" ${props} gitCloneId="infra" />`)
        expect(warnings.map(({ message, suggestion }) => [message, suggestion])).toEqual([
          ["<Labeled> has no `gitCloneId` prop, so it is ignored.", undefined],
        ])
      })

      it("suggests the prop to a block with no cross checks, whatever else is wrong", () => {
        const { warnings } = checked(`${CLONE}\n\n<Unchecked id="o" root="x" gitCloneId="infra" />`)
        expect(warnings.map(({ suggestion }) => suggestion)).toEqual(['repository="infra"'])
      })

      const HELPER = '<Fetch id="clone-catalog" hidden={true} />'
      const LISTED = '<Fetch id="clone-repo" />'

      it.each([
        [
          "a helper, named beside a listed clone",
          [HELPER, LISTED],
          "clone-catalog",
          null,
          "clone-repo",
        ],
        [
          "the listed clone, beside a helper",
          [HELPER, LISTED],
          "clone-repo",
          "clone-repo",
          "clone-repo",
        ],
        ["one of two listed clones", [LISTED, '<Fetch id="other" />'], "clone-repo", null, null],
        ["the one clone", [LISTED], "clone-repo", "clone-repo", "clone-repo"],
        ["the one clone, a helper", [HELPER], "clone-catalog", "clone-catalog", "clone-catalog"],
      ])(
        "suggests to a task the repository the page leaves one choice of: %s",
        (_page, clones, written, warned, refused) => {
          const found = checked(
            [...clones, `<Needs id="n" gitCloneId="${written}" />`].join("\n\n"),
          )
          const suggestion = (named: string | null) =>
            named === null ? undefined : `repository="${named}"`
          expect(found.warnings.map((warning) => warning.suggestion)).toEqual([suggestion(warned)])
          expect(found.errors.map((error) => error.suggestion)).toEqual([suggestion(refused)])
        },
      )

      it("counts a helper with another prop wrong as a helper still, and suggests the listed clone", () => {
        const found = checked(
          `<Fetch id="clone-catalog" hidden={true} depth="one" />\n\n${LISTED}\n\n<Needs id="n" />`,
        )
        expect(found.errors.map((error) => [error.location.prop, error.suggestion])).toEqual([
          ["depth", undefined],
          ["repository", 'repository="clone-repo"'],
        ])
      })

      it("takes a clone with a mistake in its props for no helper, so two clones leave no suggestion", () => {
        const found = checked(
          '<Fetch id="clone-repo" />\n\n<Fetch id="broken" hidden="yes" />\n\n<Needs id="n" />',
        )
        expect(found.errors.map((error) => [error.location.prop, error.suggestion])).toEqual([
          ["hidden", undefined],
          ["repository", undefined],
        ])
      })

      it("takes a clone that lacks a prop it needs for no helper either", () => {
        const found = checked(
          '<Fetch id="clone-repo" />\n\n<Titled id="bare" />\n\n<Needs id="n" />',
        )
        expect(found.errors.map((error) => [error.location.prop, error.suggestion])).toEqual([
          ["title", undefined],
          ["repository", undefined],
        ])
      })

      it("suggests a form any repository, a helper too", () => {
        const { warnings } = checked(
          `${HELPER}\n\n${LISTED}\n\n<Picker id="p" gitCloneId="clone-catalog" />`,
        )
        expect(warnings.map((warning) => warning.suggestion)).toEqual(['from="clone-catalog"'])
      })

      it("keeps the nearest known name for an unknown prop whose block gives no repository, or whose prop is written already", () => {
        const warned = (source: string) =>
          checked(source).warnings.map(({ message, suggestion }) => [message, suggestion])
        expect(warned('<Run id="r" command="ls" />\n\n<Optional id="o" repositor="r" />')).toEqual([
          ["<Optional> has no `repositor` prop, so it is ignored.", "repository"],
        ])
        const ignored = [["<Optional> has no `gitCloneId` prop, so it is ignored.", undefined]]
        expect(
          warned(`${CLONE}\n\n<Optional id="o" repository="infra" gitCloneId="infra" />`),
        ).toEqual(ignored)
        expect(warned('<Optional id="o" gitCloneId="nobody" />')).toEqual(ignored)
      })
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
      })
      const lockedErrors = (locked: Readonly<Record<string, unknown>>) =>
        configErrors(
          parseRunbook(
            "Some words.\n\n<CountThree />\n",
            {
              Count: count,
              CountThree: { name: "CountThree", since: "0.1.0", of: count, locked },
            },
            { file: "demo/runbook.mdx", appVersion: "0.31.0" },
          ),
        )

      it("is the alias's fault, not the author's: the error names the alias, at its element", () => {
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
              CountThree: { name: "CountThree", since: "0.1.0", of: count, locked: { count: 3 } },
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
    const quoted = (quotes: number) => `# Deep\n\n${"> ".repeat(quotes)}bottom\n`
    const inElements = (elements: number) =>
      `# Deep\n\n${"<div>".repeat(elements)}bottom${"</div>".repeat(elements)}\n`
    const listed = (lists: number) =>
      `# Deep\n\n${Array.from({ length: lists }, (_, i) => `${"  ".repeat(i)}- item`).join("\n")}\n`

    it("reads a runbook nested as deep as a runbook may be", () => {
      expect(parse(quoted(MAX_NESTING - 2))._tag).toBe("Parsed")
    })

    it("refuses a runbook nested deeper, at the first part too deep, with that error alone", () => {
      const found = errors(`${quoted(MAX_NESTING - 1)}\n<Unknown />\n`)
      expect(brief(found)).toEqual([["tooDeep", 3, TOO_DEEP]])
      expect(found[0]?.location.span.start.column).toBe(2 * (MAX_NESTING - 1) + 1)
      expect(found[0]?.expected).toStartWith(`at most ${MAX_NESTING} levels of nesting`)
    })

    it("ends the span of the error where the part too deep ends, or where the line that opens too many levels is refused", () => {
      const column = 2 * (MAX_NESTING - 1) + 1
      expect(errors(quoted(MAX_NESTING - 1))[0]?.location.span).toEqual({
        start: { line: 3, column },
        end: { line: 3, column: column + "bottom".length },
      })
      const at = { line: 3, column: 2 * MAX_NESTING + 1 }
      expect(errors(quoted(MAX_NESTING + 1))[0]?.location.span).toEqual({ start: at, end: at })
    })

    it("names the first part too deep in the runbook, when two parts are", () => {
      const twice = `${quoted(MAX_NESTING - 1)}\n${"<div>".repeat(MAX_NESTING)}later${"</div>".repeat(MAX_NESTING)}\n`
      expect(brief(errors(twice))).toEqual([["tooDeep", 3, TOO_DEEP]])
    })

    it("refuses elements and lists nested too deep", () => {
      expect(brief(errors(inElements(MAX_NESTING)))).toEqual([["tooDeep", 3, TOO_DEEP]])
      expect(errors(listed(MAX_NESTING / 2)).map((error) => error.code)).toEqual(["tooDeep"])
    })

    it("reads a link GFM makes from a character reference at the limit, one level past it, and refuses it a level deeper where it is", () => {
      // micromark reads `&#104;ttps://x.y` as text, and GFM's transform makes it a link after the nesting check.
      const linked = (quotes: number) => `# Deep\n\n${"> ".repeat(quotes)}&#104;ttps://x.y/z\n`
      expect(parse(linked(MAX_NESTING - 2))._tag).toBe("Parsed")
      const found = errors(linked(MAX_NESTING - 1))
      expect(brief(found)).toEqual([["tooDeep", 3, TOO_DEEP]])
      expect(found[0]?.location.span.start.column).toBe(2 * (MAX_NESTING - 1) + 1)
    })

    it("refuses a runbook nested deeper than any walk of its tree could go, without running out of stack", () => {
      // A walk taking a stack frame a level runs out about 5,600 levels down under Node, 11,000 to 22,000 under Bun.
      expect(brief(errors(inElements(30_000)))).toEqual([["tooDeep", 3, TOO_DEEP]])
    })
  })

  // In a new process acorn ran out of stack at 581 `(` and 632 `[` under Node 24, and at 3,988 and about 4,300 under Bun 1.4.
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

    it("refuses 2,000 levels, past where acorn's stack runs out under Node, as too deep", () => {
      for (const [, shape] of shapes) {
        expect(codesOf(shape(2_000))).toEqual(["tooDeep"])
      }
    })

    it.each([
      ["arrow functions", (depth: number) => `${"a=>".repeat(depth)}c`],
      ["conditions", (depth: number) => `${"a?b:".repeat(depth)}c`],
    ])("refuses a chain of %s thousands deep as too deep, at the `{`", (_what, chain) => {
      const found = errors(`# Deploy\n\n<Run id="a" args={${chain(20_000)}} />\n`)
      expect(found.map((error) => error.code)).toEqual(["tooDeep"])
      expect(found[0]?.location.span.start).toEqual({ line: 3, column: 18 })
    })

    it("reads an array of twice the elements one call takes spread, not as too deep", () => {
      expect(codesOf(`{[${"1,".repeat(2 * spreadLimit())}1]}`)).toEqual([])
    }, 30_000)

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
      const side = (levels: number) =>
        codesOf(`<Run id="a" args={[${down(levels)}, ${down(levels)}]} />`)
      expect(side(MAX_NESTING - 1)).not.toContain("tooDeep")
      expect(side(MAX_NESTING)).toContain("tooDeep")
    })
  })

  describe("the time its expressions take to read", () => {
    const MOST_MILLIS = 3_000
    const timed = (source: string) => {
      const began = performance.now()
      const found = configErrors(parse(source))
      return { codes: found.map((error) => String(error.code)), millis: performance.now() - began }
    }

    it("refuses a chain of template literals at the expression, having read no more of it than its budget", () => {
      const chain = '<Run id="a" env={{ A: ' + "`${x}`+".repeat(2_500) + "`x` }} />\n"
      const reads = spyOn(Parser, "parseExpressionAt")
      try {
        const found = errors(`# Deploy\n\n${chain}`)
        expect(found.map((error) => error.code)).toEqual(["tooSlow"])
        expect(found[0]?.location.span.start).toEqual({ line: 3, column: 17 })
        const characters = reads.mock.calls.reduce((sum, [text]) => sum + text.length, 0)
        expect(characters).toBeGreaterThan(MAX_EXPRESSION_WORK / 2)
        expect(characters).toBeLessThanOrEqual(MAX_EXPRESSION_WORK)
      } finally {
        reads.mockRestore()
      }
    }, 30_000)

    it("refuses an env of thousands of references, 130 KB, and braces nested thousands deep, each within a moment", () => {
      const keys = Array.from({ length: 4_000 }, (_, i) => `K${i}: "{{ .outputs.b.v${i} }}"`)
      expect(timed(`<Run id="a" env={{ ${keys.join(", ")} }} />\n`).codes).toEqual(["tooSlow"])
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
      expect(timed(`# Deploy\n\n${before}${"*a_".repeat(6_000)}\n`).codes).toEqual(["tooSlow"])
    })

    it("names the item or mark where a runbook passed the limit, and what the limit is", () => {
      const [item] = errors(`# Deploy\n\n${"- x\n".repeat(6_000)}`)
      expect(item?.code).toBe("tooSlow")
      expect(item?.location.span.start).toEqual({ line: 5_003, column: 1 })
      expect(item?.message).toContain("5,000 list items")
      const [mark] = errors(`# Deploy\n\n${"*a ".repeat(3_001)}`)
      expect(mark?.code).toBe("tooSlow")
      expect(mark?.location.span.start).toEqual({ line: 3, column: 9_001 })
      expect(mark?.message).toContain("3,000 link, emphasis and table characters")
    })

    it("reads a runbook of 4,000 list items, and of 2,400 links and emphases, as one may be written", () => {
      expect(timed(`# Deploy\n\n${"- x\n".repeat(4_000)}`).codes).not.toContain("tooSlow")
      expect(timed(`# Deploy\n\n${"[a](b) *c* ".repeat(800)}\n`).codes).not.toContain("tooSlow")
      expect(timed(`# Deploy\n\n${"AWS_ACCESS_KEY_ID ".repeat(2_000)}\n`).codes).not.toContain(
        "tooSlow",
      )
      expect(
        timed(`# Deploy\n\n\`\`\`sh\n${"* a | [b] ~ _c\n".repeat(4_000)}\`\`\`\n`).codes,
      ).not.toContain("tooSlow")
    })
  })

  describe("scripts", () => {
    const SCRIPT_REGISTRY = {
      ...TOY_REGISTRY,
      Sh: defineTask({
        ...TOY_REGISTRY.Run,
        name: "Sh",
        scripts: {
          sources: (p) =>
            p.command !== undefined
              ? [{ _tag: "Prop", prop: "command" }]
              : p.path !== undefined
                ? [{ _tag: "File", path: p.path }]
                : ONLY_MARKS_DONE,
        },
      }),
    }
    const found = (text: string, path = "scripts/use.sh"): FileFact => ({
      _tag: "Found",
      hash: toHash(`sha256:${createHash("sha256").update(text).digest("hex")}`),
      texts: [{ path, text, bytes: Buffer.from(text), mode: PermissionBits.make(0o644) }],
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

    it("marks an input only a filled text reads, an env value's, and gives each such text for the block to evaluate", () => {
      const env = JSON.stringify(
        '{{ if .inputs.a }}{{ .inputs.b }}{{ else if eq .inputs.c "x" }}d{{ end }}',
      )
      const result = withScripts(
        `<Sh id="gen" shell="{{ .inputs.s }}" env={{ A: ${env}, B: "{{ .inputs.s }}" }} command='ls' />`,
      )
      expect(configErrors(result)).toEqual([])
      const [block] = result._tag === "Parsed" ? result.document.blocks : []
      expect(block?.inputs.map(({ path, filledIn }) => [path, filledIn])).toEqual([
        ["s", undefined],
        ["a", true],
        ["b", true],
        ["c", true],
      ])
      expect(block?.templates).toEqual([
        { text: JSON.parse(env) as string, mode: "use" },
        { text: "{{ .inputs.s }}", mode: "use" },
      ])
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

    it("reads no reference in a script of the wrong type, and still reads one in another prop", () => {
      const result = withScripts(
        [
          `<Sh id="a" command={["echo {{ .outputs.gone.k }} {{ .inputs.zz }}"]} />`,
          `<Sh id="b" command={["echo {{ .outputs.gone.k }}"]} shell="{{ .outputs.shell.k }}" />`,
          `<Sh id="c" command={5} shell={["{{ .outputs.other.k }}"]} />`,
        ].join("\n\n"),
      )
      expect(
        configErrors(result).map((e) => [e.code, e.location.block?.id, e.location.prop]),
      ).toEqual([
        ["badProp", "a", "command"],
        ["badProp", "b", "command"],
        ["missingReference", "b", "shell"],
        ["badProp", "c", "command"],
        ["badProp", "c", "shell"],
        ["missingReference", "c", "shell"],
      ])
      expect(warningsOf(result)).toEqual([])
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
      expect(warnings[0]?.message).toContain('env={{ bucket: "{{ .inputs.bucket }}" }}')
      expect(warnings[1]?.message).toContain('env={{ k: "{{ .outputs.a.k }}" }}')
    })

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
            "run: echo \\${{ github.event.inputs.env }} \\${{ steps.a.outputs.b }}",
            "EOF`} />",
          ].join("\n"),
          '<Run id="other" command="echo {{ .inputs.region }}" />',
        ].join("\n\n"),
      )
      expect(configErrors(result)).toEqual([])
      expect(warningsOf(result)).toEqual([])
    })

    it("gives no warning for a `.inputs` or `.outputs` after `)`, `]` or `.`", () => {
      const result = withScripts(
        `<Sh id="b" command={\`echo {{ (index .x "a").inputs.y }} \\\${{ needs['b'].outputs.c.d }} {{ ..inputs.e }}\`} />`,
      )
      expect(configErrors(result)).toEqual([])
      expect(warningsOf(result)).toEqual([])
    })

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
      expect(warnings[0]?.message).toContain("`.inputs`")
      expect(warnings[0]?.message).toContain('env={{ NAME: "{{ .inputs.NAME }}" }}')
      expect(warnings[4]?.message).toContain("`.outputs`")
      expect(warnings[4]?.message).toContain('env={{ NAME: "{{ .outputs.BLOCK.NAME }}" }}')
    })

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

    it("gives no warning for a reference whose braces the shell's quotes split, or one escaped in a backquoted template string, as {{`{{ .inputs.name }}`}}", () => {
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
      expect(messages[0]).not.toContain("env={{")
    })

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
      expect(warnings.at(-1)).toMatchObject({
        message: "And 2 more references in scripts from here on, not listed one by one.",
        rest: 2,
      })
      expect(warnings.slice(0, -1).filter((warning) => "rest" in warning)).toEqual([])
    })

    it("builds no more warnings for a script file of 62,500 references than it lists, and counts the rest", () => {
      const references = 62_500
      const built = warningsBuilt(() =>
        withScripts('<Sh id="c" path="scripts/use.sh" />', "{{ .inputs.a }}\n".repeat(references)),
      )
      expect(built.count).toBeLessThanOrEqual(MAX_WARNINGS + 2)
      const warnings = warningsOf(built.result)
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${references - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
      expect(warnings.at(-1)?.rest).toBe(references - MAX_WARNINGS)
    })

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

    const namingTheFile = (count: number) =>
      Array.from({ length: count }, (_, n) => `<Sh id="b${n}" path="scripts/use.sh" />`).join(
        "\n\n",
      )

    it("builds no more warnings for a script file than it lists, however many blocks name it, and counts the rest", () => {
      const blocks = 40
      const built = warningsBuilt(() =>
        withScripts(namingTheFile(blocks), "{{ .inputs.a }}\n".repeat(150)),
      )
      expect(built.count).toBeLessThanOrEqual(MAX_WARNINGS + 2)
      const warnings = warningsOf(built.result)
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${blocks * 150 - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
    })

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

    it("builds no more warnings for the script files of a runbook than it lists, however many files there are, and counts the rest", () => {
      const [files, references] = [1_000, 101]
      const built = warningsBuilt(() => namingFiles(files, references))
      expect(built.result._tag).toBe("Parsed")
      expect(built.count).toBeLessThanOrEqual(MAX_WARNINGS + 2)
      const warnings = warningsOf(built.result)
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${files * references - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
      const listed = warnings.slice(0, MAX_WARNINGS)
      expect(listed.map(({ location }) => location.file)).toEqual(
        Array.from({ length: MAX_WARNINGS }, () => "demo/scripts/f00000.sh"),
      )
      expect(listed.map(({ location }) => location.span.start.line)).toEqual(
        Array.from({ length: MAX_WARNINGS }, (_, n) => n + 1),
      )
      expect(warnings.at(-1)?.location).toMatchObject({
        file: "demo/scripts/f00000.sh",
        span: { start: { line: MAX_WARNINGS + 1 } },
      })
    })

    it("warns for the first blocks that name a file, and counts the references of the rest", () => {
      const blocks = 40
      const warnings = warningsOf(withScripts(namingTheFile(blocks), "{{ .inputs.a }}\n".repeat(3)))
      expect(warnings).toHaveLength(MAX_WARNINGS + 1)
      expect(warnings.at(-1)?.message).toBe(
        `And ${blocks * 3 - MAX_WARNINGS} more references in scripts from here on, not listed one by one.`,
      )
    })
  })

  describe("which errors refuse the runbook", () => {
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
      const shown = refused(
        `<Run id="a" command="ls" />\n\n<When of="a" key="${key}" is={["x"]}>shown</When>`,
      )
      expect(shown).toContain(`<Run id="a"> doesn't declare \`${cut("k")}\``)
      expect(refused(`<When of="${name}" key="${key}" is={["x"]}>shown</When>`)).toContain(
        `<When> reads ${cut("n")}.${cut("k")}, and no block has the id`,
      )
    })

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

  describe("a name of more than 100 characters", () => {
    const [longest, over] = ["n".repeat(100), "n".repeat(101)]
    const cut = `${"n".repeat(60)}…`

    it("refuses a block's id at the id, cut in the error, and nothing that names the block has an error of its own", () => {
      const source = (name: string) =>
        [
          `<Run\n  id="${name}"\n  command="ls"\n  outputs={["k"]}\n/>`,
          `<Run id="b" command="echo {{ .outputs.${name}.k }}" dependsOn={["${name}"]} />`,
          `<When of="${name}" key="k" is={["x"]}>shown</When>`,
        ].join("\n\n")
      expect(configErrors(parse(source(longest)))).toEqual([])
      const [error, ...rest] = errors(source(over))
      expect(rest).toEqual([])
      expect(error).toMatchObject({
        code: "nameTooLong",
        message: `the id "${cut}" of <Run> is 101 characters long, and can have at most 100.`,
        location: { block: { tag: "Run", id: cut }, prop: "id", span: { start: { line: 2 } } },
      })
      expect(parse(source(over))._tag).toBe("Invalid")
    })

    it("refuses each output a block declares, and nothing that reads one has an error of its own", () => {
      const source = (key: string) =>
        [
          `<Run id="a" command="ls" outputs={["${key}", "x${key.slice(1)}", "ok"]} />`,
          `<Run id="b" command="echo {{ .outputs.a.${key} }}" />`,
        ].join("\n\n")
      expect(configErrors(parse(source(longest)))).toEqual([])
      const said = (name: string) =>
        `the name of the output "${name}" of <Run> is 101 characters long, and can have at most 100.`
      expect(brief(errors(source(over)))).toEqual([
        ["nameTooLong", 1, said(cut)],
        ["nameTooLong", 1, said(`x${cut.slice(1)}`)],
      ])
    })

    it("refuses a long output's name beside another wrong prop of the block", () => {
      const source = `<Run id="a" command={5} outputs={["${over}"]} />`
      expect(brief(errors(source))).toEqual([
        [
          "nameTooLong",
          1,
          `the name of the output "${cut}" of <Run> is 101 characters long, and can have at most 100.`,
        ],
        ["badProp", 1, "the `command` prop of <Run>: Expected string"],
      ])
    })

    const Path = Schema.Struct({ path: RunbookPath })
    const fileForm = defineForm({
      name: "FileForm",
      since: "0.1.0",
      class: "form",
      props: Path,
      children: { kind: "none" },
      references: {},
      runbookFiles: (p) => [p.path],
      outputs: () => ({}),
      fields: () => Effect.succeed(toyFormSpec([])),
    })
    const READING: Registry = {
      ...TOY_REGISTRY,
      FileForm: fileForm,
      FolderForm: defineForm({ ...fileForm, name: "FolderForm" }),
    }
    const named = (tag: string, block: string, path: string) =>
      `<${tag} id="${block}" path="${path}" />`
    const config = (...names: ReadonlyArray<string>) =>
      ["variables:", ...names.map((name) => `  - name: ${name}`)].join("\n")
    const refusedWith = (
      blocks: ReadonlyArray<string>,
      files: Readonly<Record<string, readonly [string, string]>>,
    ) =>
      configErrors(
        parseRunbook(
          blocks.join("\n\n"),
          READING,
          { file: "demo/runbook.mdx", appVersion: "0.31.0" },
          new Map(
            Object.entries(files).map(([namedAs, [path, text]]): [RunbookPath, FileFact] => [
              toPath(namedAs),
              {
                _tag: "Found",
                hash: toHash(`sha256:${"0".repeat(64)}`),
                texts: [
                  {
                    path,
                    text,
                    bytes: new TextEncoder().encode(text),
                    mode: PermissionBits.make(0o644),
                  },
                ],
              },
            ]),
          ),
        ),
      ).map(({ code, location }) => [
        code,
        location.file,
        location.span.start.line,
        location.block?.id,
        location.prop,
      ])
    const inFile = (file: string, block: string, line = 2) => [
      "nameTooLong",
      `demo/${file}`,
      line,
      block,
      "path",
    ]
    const VPC = "templates/vpc/boilerplate.yml"

    it.each([
      ["the folder first", "templates/vpc", VPC],
      ["the file first", VPC, "templates/vpc"],
      ["the folder with ./ in front", "./templates/vpc", VPC],
      ["the file with ./ in front", `./${VPC}`, "templates/vpc"],
    ])(
      "lists a file's long field name once, for the first block that names it: %s",
      (_, first, then) => {
        const files = Object.fromEntries(
          [first, then].map((path) => {
            const file = path.endsWith(".yml") ? path : posix.join(path, "boilerplate.yml")
            return [path, [file, config(over)] as const]
          }),
        )
        const blocks = [
          named("FileForm", "a", first),
          named("FolderForm", "b", then),
          named("FileForm", "c", first),
        ]
        expect(refusedWith(blocks, files)).toEqual([inFile(VPC, "a")])
      },
    )

    it("lists the long field names of two files of the same name, each under its own folder", () => {
      const blocks = [named("FileForm", "a", "one"), named("FileForm", "b", "two")]
      const files = {
        one: ["one/boilerplate.yml", config(over)],
        two: ["two/boilerplate.yml", config(over)],
      } as const
      expect(refusedWith(blocks, files)).toEqual([
        inFile("one/boilerplate.yml", "a"),
        inFile("two/boilerplate.yml", "b"),
      ])
    })

    it("lists each of a file's long field names once", () => {
      const blocks = [named("FileForm", "a", "vars.yml"), named("FileForm", "b", "vars.yml")]
      const files = { "vars.yml": ["vars.yml", config(over, `x${over}`)] } as const
      expect(refusedWith(blocks, files)).toEqual([
        inFile("vars.yml", "a"),
        inFile("vars.yml", "a", 3),
      ])
    })

    it("checks a file's field names for a later block, when the first that names it only runs it", () => {
      const blocks = [named("Script", "a", "vars.yml"), named("FileForm", "b", "vars.yml")]
      const files = { "vars.yml": ["vars.yml", config(over)] } as const
      expect(refusedWith(blocks, files)).toEqual([inFile("vars.yml", "b")])
    })
  })

  describe("errors beyond those listed", () => {
    const bad = (count: number, first = 0) =>
      Array.from({ length: count }, (_, index) => `<Run id="b${first + index}" command={5} />`)

    const withFile = (text: string, source = '<Run id="t" path="files/t.txt" />') => {
      const bytes = Buffer.from(text)
      expect(bytes.length).toBeLessThanOrEqual(RUNBOOK_FILE_LIMITS.fileBytes)
      return parseRunbook(
        source,
        TOY_REGISTRY,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        new Map([
          [
            toPath("files/t.txt"),
            {
              _tag: "Found",
              hash: toHash(`sha256:${createHash("sha256").update(text).digest("hex")}`),
              texts: [{ path: "files/t.txt", text, bytes, mode: PermissionBits.make(0o644) }],
            },
          ],
        ]),
      )
    }

    const reads = (count: number, block = "gone") =>
      Array.from({ length: count }, (_, index) => `{{ .outputs.${block}.k${index} }}`).join("\n")

    const more = (count: number) => `And ${count} more errors from here on, not listed one by one.`

    it("lists at most 100 errors and the one that counts the rest", () => {
      expect(MAX_ERRORS).toBe(100)
    })

    it("builds no more errors for a file of 20,000 reads of missing outputs than it lists, and counts the rest", () => {
      const reading = 20_000
      const built = errorsBuilt(() => withFile(reads(reading)))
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
      expect(configErrors(result)).toHaveLength(MAX_ERRORS + 1)
    })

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
      expect(searches(MAX_ERRORS)).toEqual([MAX_ERRORS, MAX_ERRORS])
      expect(searches(MAX_ERRORS + 50)).toEqual([MAX_ERRORS, MAX_ERRORS])
    })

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
      const one = saysFor(MAX_ERRORS + 1)
      expect(one.codes).toEqual([code])
      expect(one.listed).toBe(MAX_ERRORS + 1)
      expect(one.said).toBeGreaterThan(0)
      expect(saysFor(MAX_ERRORS + 50)).toEqual(one)
    })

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

    describe("the inputs a block's files read", () => {
      const MOST = RUNBOOK_FILE_LIMITS.inputs
      const inputs = (count: number, first = 0) =>
        Array.from({ length: count }, (_, index) => `{{ .inputs.f${first + index} }}`).join("\n")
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
                  mode: PermissionBits.make(0o644),
                })),
              },
            ]),
          ),
        )
        if (result._tag === "Invalid") throw new Error("refused")
        return { blocks: result.document.blocks, listed: configErrors(result) }
      }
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

      it("refuses it once, however many of the paths it names pass the limit", () => {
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
        expect(listed.map((error) => error.code)).toEqual(["badFile"])
        expect(listed[0]?.message).toContain("b/t0.txt")
        expect(blocks[0]?.inputs).toHaveLength(MOST)
      })

      it("counts the inputs of each block alone, and the inputs its props read among them", () => {
        const source = [
          `<Run id="t" path="files" />`,
          `<Run id="u" command="{{ .inputs.p0 }}" path="files" />`,
        ].join("\n\n")
        const { listed } = parsedWith({ files: [inputs(MOST)] }, source)
        expect(listed.map((error) => [error.code, error.location.block?.id])).toEqual([
          ["badFile", "u"],
        ])
      })

      describe("between all of a runbook's blocks", () => {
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

    it("suggests, for a mistyped older name, the prop that replaces it", () => {
      const Clone = defineTask({ ...TOY_REGISTRY.Clone, effects: ["process", "network"] })
      const suggested = (props: string) => {
        const source = `<Clone id="c" url="u" ${props} />\n\n<GitHubLogin id="gh" />`
        const result = parseRunbook(
          source,
          { ...SCOPED, Clone },
          { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        )
        const found = result._tag === "Parsed" ? result.document.warnings : result.warnings
        return found.flatMap(({ code, suggestion }) => (code === "unknownProp" ? [suggestion] : []))
      }
      expect(suggested('awsAuthID="aws"')).toEqual(["envFrom"])
      expect(suggested('gitHubAuthId="none"')).toEqual(["gitAuthId"])
      expect(suggested('gitHubAuthId="gh"')).toEqual(['gitAuthId="gh"'])
    })

    it("holds at most 60 characters of a block's id in the location of its warnings and errors, as its message quotes it", () => {
      const longId = "i".repeat(100)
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
      const refused = parse([...unknown(MAX_WARNINGS + 50), '<Runn id="x" />'].join("\n\n"))
      const refusedWarnings = refused._tag === "Invalid" ? refused.warnings : []
      expect(refused._tag).toBe("Invalid")
      expect(refusedWarnings).toHaveLength(MAX_WARNINGS + 1)
      expect(brief(refusedWarnings).slice(MAX_WARNINGS)).toEqual(many.slice(MAX_WARNINGS))
    })

    it("lists at most 100 warnings and the one that counts the rest", () => {
      expect(MAX_WARNINGS).toBe(100)
    })

    it("ignores a shared prop the block's class does not take", () => {
      expect(warnings('<Note dependsOn={["a"]} />')).toEqual([
        ["unknownProp", 1, "<Note> has no `dependsOn` prop, so it is ignored."],
      ])
    })

    it("ignores showWhenBlock on a block that is no task", () => {
      expect(warnings('<Note showWhenBlock={{ id: "a", status: "fail" }} />')).toEqual([
        ["unknownProp", 1, "<Note> has no `showWhenBlock` prop, so it is ignored."],
      ])
    })

    it("ignores a description on a display block that has none of its own, and takes its title", () => {
      const rule = defineDisplay({
        name: "Rule",
        since: "0.1.0",
        class: "display",
        props: Schema.Struct({}),
        children: { kind: "none" },
        references: {},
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
      expect(propsOf(doc.blocks[0])).toEqual({
        account: "{{ .inputs.account }}",
        title: "Sign in as {{ .inputs.name }}",
      })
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
      expect(propsOf(doc.blocks[0])).toMatchObject({ doneMessage: "Shipped to {{ .inputs.zone }}" })
    })

    it("gives a shared prop to the block as well when the block has its own", () => {
      const doc = parsed('<Note title="Careful" />')
      expect(propsOf(doc.blocks[0])).toEqual({ title: "Careful" })
      expect(doc.blocks[0]?.shared).toEqual({ title: "Careful" })
    })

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
        envFrom: [{ id: id("setup") }],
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
      const piece = secret.slice(0, 6)
      const fence = (yaml: string) => `<Form id="config">\n\`\`\`yaml\n${yaml}\n\`\`\`\n</Form>`
      const twice = fence(
        `- name: token\n  sensitive: true\n  default: ${secret}\n  default: again`,
      )
      expect(brief(errors(twice))).toEqual([
        ["badChildren", 6, "The YAML in <Form> isn't valid: a key appears twice in one map."],
      ])
      expect(errors(twice)[0]?.location.span.start).toEqual({ line: 6, column: 3 })
      const indented = `<Form id="config">\n  \`\`\`yaml\n  - name: a\n    b: 1\n    b: 2\n  \`\`\`\n</Form>`
      expect(errors(indented)[0]?.location.span.start).toEqual({ line: 5, column: 5 })
      for (const yaml of [
        `- name: token\n  default: "\\U${secret}"`,
        `- name: token\n  default: |${secret}\n    x`,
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
      const result = parse(
        '<Run id="a" command="ls" envFrom={["one", "two", "one"]} />\n\n<GitLogin id="one" />\n\n<GitHubLogin id="two" />',
      )
      const doc = result._tag === "Parsed" ? result.document : undefined
      expect(doc?.blocks[0]?.shared.envFrom).toEqual([{ id: id("one") }, { id: id("two") }])
      expect(doc?.warnings.map((w) => w.message)).toEqual([
        expect.stringContaining('A run gets them from <GitHubLogin id="two">, the later one.'),
      ])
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
      expect(doc.blocks[0]?.shared.envFrom).toEqual([{ id: id("setup") }, { id: id("aws-prod") }])
      expect(brief(doc.warnings)).toEqual([
        [
          "deprecatedProp",
          1,
          '`awsAuthId` still works, and `envFrom` replaces it: envFrom={["setup", "aws-prod"]}, in place of `envFrom` and `awsAuthId`, passes the same variables.',
        ],
      ])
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
      const spelled = parsed(
        '<Run id="a" command="ls" envFrom="git_auth" githubAuthId="git-auth" googleAuthId="g-cloud" />\n\n<GitLogin id="git-auth" />\n\n<GoogleLogin id="g-cloud" />',
      )
      expect(spelled.warnings.map((w) => w.message)).toEqual([
        expect.stringContaining('envFrom={["git_auth", "g-cloud"]}'),
        expect.stringContaining('envFrom={["git_auth", "g-cloud"]}'),
      ])
      const bad = parse(
        '<Run id="a" command="ls" awsAuthId="a b" githubAuthId="gh" />\n\n<GitHubLogin id="gh" />',
      )
      expect(bad._tag === "Parsed" ? bad.document.warnings.map((w) => w.message) : []).toEqual([
        expect.stringContaining('envFrom={["gh"]}'),
      ])
    })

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
        expect(doc.blocks[0]?.shared.envFrom).toEqual([{ id: id("login") }])
        expect(doc.edges.map((e) => [e.from, e.to, e.source])).toEqual([
          [0, 1, { _tag: "Prop", prop: key, capability: "env" }],
        ])
        expect(doc.warnings.map((w) => [w.code, w.location.prop])).toEqual([
          ["deprecatedProp", key],
        ])
        expect(doc.warnings[0]?.message).toBe(message)
      }
    })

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

    it("reads githubAuthId as gitAuthId, its old name, on a block that takes envFrom", () => {
      const doc = parsed(
        '<Run id="a" command="ls" githubAuthId="git-auth" />\n\n<GitLogin id="git-auth" />',
      )
      expect(doc.blocks.flatMap(errorsOf)).toEqual([])
      expect(doc.blocks[0]?.shared.envFrom).toEqual([{ id: id("git_auth") }])
      expect(doc.warnings.map((w) => [w.code, w.location.prop])).toEqual([
        ["deprecatedProp", "githubAuthId"],
      ])
      expect(errors('<Run id="a" command="ls" githubAuthId={3} />').map((e) => e.message)).toEqual([
        '`githubAuthId` must be a block id, such as gitAuthId="git".',
      ])
      expect(errors('<Run id="a" command="ls" googleAuthId={3} />').map((e) => e.message)).toEqual([
        '`googleAuthId` must be a block id, such as googleAuthId="google".',
      ])
    })

    it("reads the old prop a sign-in block of any scope declares, and none whose sign-in isn't registered", () => {
      const registry = {
        Run: TOY_REGISTRY.Run,
        OtherLogin: defineCredential({
          ...TOY_REGISTRY.CloudLogin,
          name: "OtherLogin",
          scope: "other",
          taskProp: { name: "otherAuthId" },
        }),
      }
      const read = (source: string) =>
        parseRunbook(source, registry, { file: "demo/runbook.mdx", appVersion: "0.31.0" })
      const named = read('<Run id="a" command="ls" otherAuthId="o" />\n\n<OtherLogin id="o" />')
      const unnamed = read('<Run id="a" command="ls" awsAuthId="o" />\n\n<OtherLogin id="o" />')
      if (named._tag !== "Parsed" || unnamed._tag !== "Parsed") throw new Error("not parsed")
      expect(named.document.blocks[0]?.shared.envFrom).toEqual([{ id: id("o") }])
      expect(named.document.warnings.map((w) => [w.code, w.location.prop])).toEqual([
        ["deprecatedProp", "otherAuthId"],
      ])
      expect(unnamed.document.blocks[0]?.shared.envFrom).toBeUndefined()
      expect(unnamed.document.warnings.map((w) => [w.code, w.location.prop])).toEqual([
        ["unknownProp", "awsAuthId"],
      ])
      const refused = read('<Run id="a" command="ls" otherAuthId={3} />')
      expect(refused._tag === "Parsed" ? refused.document.blocks[0] : refused).toMatchObject({
        errors: [{ message: '`otherAuthId` must be a block id, such as otherAuthId="other".' }],
      })
    })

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
      const run = parse(
        '<Run id="a" command="ls" githubAuthId="gh" gitAuthId="git" />\n\n<GitHubLogin id="gh" />\n\n<GitLogin id="git" />',
      )
      const doc = run._tag === "Parsed" ? run.document : undefined
      expect(doc?.blocks[0]?.shared.envFrom).toEqual([{ id: id("git") }])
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
      expect(doc.blocks[0]?.shared.envFrom).toEqual([{ id: id("one") }, { id: id("two") }])
      expect(brief(doc.warnings.filter((w) => w.code === "envConflict"))).toEqual([
        [
          "envConflict",
          1,
          '`envFrom` on <Run id="a"> names <GitLogin id="one"> and <GitHubLogin id="two">, which both declare GITHUB_TOKEN, GITLAB_TOKEN. A run gets them from <GitHubLogin id="two">, the later one.',
        ],
      ])
      const same = parsed(
        '<Run id="a" command="ls" envFrom="git_auth" githubAuthId="git-auth" />\n\n<GitLogin id="git-auth" />',
      )
      expect(same.blocks[0]?.shared.envFrom).toEqual([{ id: id("git_auth") }])
      expect(same.warnings.map((w) => w.code)).toEqual(["deprecatedProp"])
    })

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
      const doc = parsed(source)
      expect(doc.edges).toEqual([])
      expect(doc.warnings).toEqual([])
      const named = errors(
        '<Run id="a" command="ls" envFrom={["g"]} gitAuthId="g" />\n\n<GoogleLogin id="g" />',
      )
      expect(named.map((e) => [e.code, e.location.prop])).toEqual([
        ["missingCapability", "gitAuthId"],
      ])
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
      const alias = refusedParse(
        `<Clone id="g" url="https://example.com/r.git" githubAuthId="${long}" />\n\n<GitHubLogin id="${long}" />`,
      )
      const [aliased] = alias.warnings.filter(({ code }) => code === "deprecatedProp")
      expect(aliased?.message).toBe(
        `\`githubAuthId\` still works as \`gitAuthId\`, its generic name: gitAuthId="${cut}" names the same block.`,
      )
      expect(aliased?.suggestion).toBeUndefined()
      const read = refusedParse(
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
      const [warning] = unnamed(`${CLONE}\n\n<GitHubLogin id="gh-auth" />`)
      expect(warning?.location.span.start.line).toBe(1)
      expect(warning?.message).toContain('<GitHubLogin id="gh-auth">')
      expect(warning?.message).toContain(
        'Add gitAuthId="gh-auth" to name it; the block then waits for it to sign in.',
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
      const long = "x".repeat(100)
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
      expect(doc.warnings[0]?.message).toContain("REGION")
      expect(doc.warnings[0]?.message).toContain("regoin")
      expect(doc.warnings[1]?.message).toContain("inputsId")
    })

    it("warns at a field no form has that a condition reads, and not at a map key a field has, set or not", () => {
      const doc = parsed(
        [
          '<Form id="maps">\n```yaml\n- name: tags\n  type: map\n```\n</Form>',
          '<Run id="gone" command="ls" inputsId="maps" env={{ A: "{{ if .inputs.tag }}t{{ else }}no-t{{ end }}", B: "{{ if eq .inputs.tags.env \\"x\\" }}x{{ else }}no-x{{ end }}" }} />',
        ].join("\n\n"),
      )
      expect(doc.warnings.map(({ code, suggestion }) => [code, suggestion])).toEqual([
        ["unknownField", "tags"],
      ])
      expect(doc.warnings[0]?.message).toContain("`A`")
      expect(doc.warnings[0]?.message).toContain("{{ .inputs.tag }}")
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
      expect(stopped).toBe(2)
    })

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
              texts: [
                {
                  path: "vars.txt",
                  text,
                  bytes: Buffer.from(text),
                  mode: PermissionBits.make(0o644),
                },
              ],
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
        `<Run id="${"i".repeat(100)}" command="ls" env={{ ${"V".repeat(100_000)}: "{{ .inputs.${"p".repeat(100_000)} }}" }} />`,
      )
      expect(doc.warnings.map(({ code }) => code)).toEqual(["unknownField"])
      const message = doc.warnings[0]?.message ?? ""
      expect(message.length).toBeLessThan(MAX_QUOTING_MESSAGE)
      expect(message).toContain(`\`${"V".repeat(60)}…\``)
      expect(message).toContain(`{{ .inputs.${"p".repeat(60)}… }}`)
      expect(message).not.toContain("i".repeat(61))
    })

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
      expect(searches(MAX_WARNINGS)).toEqual([MAX_WARNINGS, MAX_WARNINGS])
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
    expect(writtenProps(SCOPED, TOY_REGISTRY.Run)).toEqual([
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
        "exclusive",
        "showWhenBlock",
      ),
      ...["githubAuthId", "gitAuthId", "awsAuthId", "googleAuthId", "azureAuthId"].map((name) => ({
        kind: "deprecated" as const,
        name,
        readAs: "envFrom",
      })),
    ])
  })

  it("lists a display block's id as optional, its own title and description as its own, and only the shared inputsId", () => {
    expect(writtenProps(SCOPED, TOY_REGISTRY.Note)).toEqual([
      { kind: "id", required: false },
      ...own("type", "title", "description", "confirmationText", "allowPermanentHide"),
      ...shared("inputsId"),
    ])
  })

  it("leaves out the prop a block's children fill, and lists suggestFrom on a form the author writes, not on one whose fields are code", () => {
    expect(writtenProps(SCOPED, TOY_REGISTRY.Form)).toEqual([
      { kind: "id", required: true },
      ...shared("title", "description", "autoCollapse", "inputsId", "suggestFrom"),
    ])
    for (const coded of [TOY_REGISTRY.Embed, TOY_REGISTRY.Picker])
      expect(writtenProps(SCOPED, coded)).not.toContainEqual({
        kind: "shared",
        name: "suggestFrom",
      })
  })

  it("reads githubAuthId as a block's own git credential prop, on a block that runs no process", () => {
    expect(writtenProps(SCOPED, TOY_REGISTRY.Clone)).toEqual([
      { kind: "id", required: true },
      ...own("url", "gitAuthId"),
      ...shared("title", "description", "autoCollapse", "inputsId", "dependsOn", "showWhenBlock"),
      { kind: "deprecated", name: "githubAuthId", readAs: "gitAuthId" },
    ])
  })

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
      for (const prop of blocksOf(SCOPED, tag).flatMap((block) => writtenProps(SCOPED, block))) {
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

describe("a sign-in no block names", () => {
  const unused = (source: string) => {
    const result = parse(source)
    const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
    return warnings.filter(({ code }) => code === "unusedSignIn")
  }
  const SIGN_IN = '<CloudLogin id="aws" />'
  const script = (name: string, props = "") => `<Script id="${name}" command="ls" ${props} />`

  it("warns at the sign-in, naming the script that runs without it", () => {
    const [warning, ...others] = unused(`${SIGN_IN}\n\n${script("a")}`)
    expect(others).toEqual([])
    expect(warning?.location.span.start.line).toBe(1)
    expect(warning?.location.block).toEqual({ tag: "CloudLogin", id: "aws" })
    expect(warning?.location.prop).toBeUndefined()
    expect(warning?.suggestion).toBeUndefined()
    expect(warning?.message).toBe(
      `No block names <CloudLogin id="aws">, so its credentials reach no script: <Script id="a"> runs with your machine's logins, without this sign-in's variables. To run a script with these credentials, add envFrom={["aws"]} to its block.`,
    )
  })

  it("warns once for a sign-in, whatever number of scripts run after it", () => {
    const [warning, ...others] = unused(`${SIGN_IN}\n\n${script("a")}\n\n${script("b")}`)
    expect(others).toEqual([])
    expect(warning?.message).toContain('<Script id="a"> and 1 more after it run with your machine')
  })

  it("warns at each sign-in no block names, an alias among them", () => {
    expect(
      unused(`${SIGN_IN}\n\n<GitHubLogin id="gh" />\n\n${script("a")}`).map(
        ({ location }) => location.block,
      ),
    ).toEqual([
      { tag: "CloudLogin", id: "aws" },
      { tag: "GitHubLogin", id: "gh" },
    ])
  })

  it.each([
    ["envFrom", script("a", 'envFrom="aws"')],
    ["a form's suggestFrom", `<Form id="f" suggestFrom="aws" />\n\n${script("a")}`],
    ["an envFrom list", script("a", 'envFrom={["aws"]}')],
    ["awsAuthId", script("a", 'awsAuthId="aws"')],
    ["googleAuthId", script("a", 'googleAuthId="aws"')],
    ["azureAuthId", script("a", 'azureAuthId="aws"')],
    ["githubAuthId", script("a", 'githubAuthId="aws"')],
    ["gitAuthId", script("a", 'gitAuthId="aws"')],
    ["a clone's gitAuthId", `<Clone id="c" url="u" gitAuthId="aws" />\n\n${script("a")}`],
    ["a clone's githubAuthId", `<Clone id="c" url="u" githubAuthId="aws" />\n\n${script("a")}`],
    [
      "a block whose other props have an error",
      `<Clone id="c" gitAuthId="aws" />\n\n${script("a")}`,
    ],
    [
      "a later script, when an earlier one names none",
      `${script("a")}\n\n${script("b", 'envFrom="aws"')}`,
    ],
  ])("is silent when a block names it in %s", (_, blocks) => {
    expect(unused(`${SIGN_IN}\n\n${blocks}`)).toEqual([])
  })

  it("counts a script whose envFrom names only a block that is no sign-in", () => {
    const [warning] = unused(`${script("pick")}\n\n${SIGN_IN}\n\n${script("a", 'envFrom="pick"')}`)
    expect(warning?.message).toContain(
      "<Script id=\"a\"> runs with your machine's logins, without this sign-in's variables",
    )
  })

  it.each([
    ["a task that runs no script", '<Script id="a" />'],
    ["a script that names an id no block has", script("a", 'envFrom="awz"')],
    ["no script", '<Clone id="c" url="u" />'],
  ])("is silent after %s", (_, blocks) => {
    expect(unused(`${SIGN_IN}\n\n${blocks}`)).toEqual([])
  })

  it.each([
    ["has an unknown prop that names this sign-in", script("a", 'env_from="aws"')],
    ["has an error", script("a", "outputs={5}")],
    ["runs no script and has a wrong prop", '<Script id="a" outputs={5} />'],
    ["has a wrong shared prop", script("a", "title={5}")],
  ])("is silent after a script whose block %s", (_, blocks) => {
    expect(unused(`${SIGN_IN}\n\n${blocks}`)).toEqual([])
  })

  it("counts a script whose unknown prop names one sign-in for the other", () => {
    const found = unused(
      `${SIGN_IN}\n\n<GitHubLogin id="gh" />\n\n${script("a", 'awsAuthID="aws"')}`,
    )
    expect(found.map(({ location }) => location.block?.id)).toEqual(["gh"])
  })

  it.each(['envfrom="aws"', 'envFrm={["aws"]}', 'gitHubAuthId="aws"', 'awsAuthID="aws"'])(
    "leaves it to the warning about %s, which suggests envFrom",
    (props) => {
      const found = parsed(`${SIGN_IN}\n\n${script("a", props)}`).warnings
      expect(found.filter(({ code }) => code === "unusedSignIn")).toEqual([])
      expect(found.map(({ code, suggestion }) => [code, suggestion])).toEqual([
        ["unknownProp", "envFrom"],
      ])
    },
  )

  it.each([
    ['label="aws"', script("a", 'label="aws"'), undefined],
    ['foo="aws"', script("a", 'foo="aws"'), undefined],
    ['inputId="aws"', script("a", 'inputId="aws"'), "inputsId"],
    [
      "envfrom beside an envFrom",
      `<Script id="pick" />\n\n${script("a", 'envFrom="pick" envfrom="aws"')}`,
      "envFrom",
    ],
  ])("warns too when the warning about %s doesn't say how to name it", (_, blocks, suggested) => {
    const found = parse(`${SIGN_IN}\n\n${blocks}`)
    const warnings = found._tag === "Parsed" ? found.document.warnings : found.warnings
    expect(warnings.map(({ code }) => code)).toEqual(["unusedSignIn", "unknownProp"])
    expect(warnings[1]?.suggestion).toBe(suggested)
  })

  it("is silent about a sign-in every script is in front of", () => {
    expect(unused(`${script("a")}\n\n${SIGN_IN}`)).toEqual([])
  })

  it("is silent about a sign-in that has an error of its own", () => {
    expect(unused(`<CloudLogin id="aws" region="" />\n\n${script("a")}`)).toEqual([])
  })

  it("lists the first warnings and counts the rest in one line", () => {
    const signIns = Array.from(
      { length: MAX_WARNINGS + 1 },
      (_, at) => `<CloudLogin id="s${at}" />`,
    )
    const warnings = unused([...signIns, script("a")].join("\n\n"))
    expect(warnings).toHaveLength(MAX_WARNINGS + 1)
    expect(warnings.at(-1)?.message).toBe(
      "And 1 more sign-in blocks no block names from here on, not listed one by one.",
    )
  })
})

const inProp = (text: string) => `<Script id="a" command={${JSON.stringify(text)}} />`
const fileOf = (text: string) =>
  new Map<RunbookPath, FileFact>([
    [
      toPath("run.sh"),
      {
        _tag: "Found",
        hash: toHash(`sha256:${"0".repeat(64)}`),
        texts: [
          {
            path: "run.sh",
            text,
            bytes: new TextEncoder().encode(text),
            mode: PermissionBits.make(0o755),
          },
        ],
      },
    ],
  ])

describe("a script that asks for a PowerShell Runbooks doesn't run", () => {
  const refusals = (source: string, files?: ReadonlyMap<RunbookPath, FileFact>) => {
    const result = parseRunbook(
      source,
      SCOPED,
      { file: "demo/runbook.mdx", appVersion: "0.31.0" },
      files,
    )
    const found =
      result._tag === "Invalid"
        ? result.errors
        : result.document.blocks.flatMap((node) =>
            node._tag === "Misconfigured" ? node.errors : [],
          )
    return found.map(({ code, location }) => [code, location.prop, location.file])
  }
  const reading = (text: string) => [
    refusals(inProp(text)),
    refusals('<Script id="a" path="run.sh" />', fileOf(text)),
  ]

  it.each(["#!/usr/bin/env powershell\nGet-Date", "#!/usr/bin/env -S pwsh -c Get-Date\nGet-Date"])(
    "is a configuration error for %j, in a prop and in a file",
    (text) => {
      expect(reading(text)).toEqual([
        [["badProp", "command", "demo/runbook.mdx"]],
        [["badProp", "path", "demo/run.sh"]],
      ])
    },
  )

  it("is no error for a pwsh script, in a prop or in a file", () => {
    expect(reading("#!/usr/bin/env pwsh\nGet-Date")).toEqual([[], []])
  })
})

describe("a script that reads $REPO_FILES and names no repository", () => {
  const unnamed = (source: string, files?: ReadonlyMap<RunbookPath, FileFact>) => {
    const result = parseRunbook(
      source,
      SCOPED,
      { file: "demo/runbook.mdx", appVersion: "0.31.0" },
      files,
    )
    const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
    return warnings.filter(({ code }) => code === "unnamedRepository")
  }
  const CLONE = '<Clone id="c" url="https://example.com/r.git" />'
  const reading = (text: string) => [
    unnamed(`${CLONE}\n\n${inProp(text)}`).length,
    unnamed(`${CLONE}\n\n<Script id="a" path="run.sh" />`, fileOf(text)).length,
  ]

  it.each([
    'cd "$REPO_FILES"',
    "ls ${REPO_FILES}/x",
    "echo ${REPO_FILES%/}",
    'echo "${#REPO_FILES}"',
    'cd "${REPO_FILES:?not set}"',
    '[ -z "${REPO_FILES:-}" ] && exit 1\ncd "$REPO_FILES"',
    "[[ -z ${REPO_FILES-} ]] && exit 1",
    '# REPO_FILES=here\ncd "$REPO_FILES"',
    `trap 'rm -f "$REPO_FILES/lock"' EXIT`,
    `find . -name a | xargs -I{} sh -c 'cp {} "$REPO_FILES/"'`,
    `bash -c 'cd "$REPO_FILES"'`,
    `eval 'cd "$REPO_FILES"'`,
    `y="\${x//'"'/_}"\ncd "$REPO_FILES"\necho 'done'`,
    '[ -n "$REPO_FILES" ] && echo yes\ncd "$REPO_FILES"',
    '(read -r REPO_FILES < list)\ncd "$REPO_FILES"',
    'if [ -n "$REPO_FILES" ]; then echo a; fi\nls "$REPO_FILES"',
    '[ -d "$REPO_FILES" ] && echo a || ls "$REPO_FILES"',
    'if [ -d "$REPO_FILES" ]; then echo a; else ls "$REPO_FILES"; fi',
    'ls "$REPO_FILES"\nread -r REPO_FILES',
  ])("warns for %j, in a prop and in a file", (text) => {
    expect(reading(text)).toEqual([1, 1])
  })

  it.each([
    'cd "${REPO_FILES:-.}"',
    '[ -n "${REPO_FILES:-}" ] && cd "$REPO_FILES"',
    'REPO_FILES=$(git rev-parse --show-toplevel)\ncd "$REPO_FILES"',
    'cd "$REPO_FILES"\n: && REPO_FILES=.',
    '# cd "$REPO_FILES"',
    '  # cd "$REPO_FILES"\r\nls',
    "echo $REPO_FILESYSTEM",
  ])("is silent for %j, in a prop and in a file", (text) => {
    expect(reading(text)).toEqual([0, 0])
  })

  const READS = inProp('cd "$REPO_FILES"')

  it("warns at the block and its prop, with the page's one repository to write", () => {
    const [warning, ...others] = unnamed(`${CLONE}\n\n${READS}`)
    expect(others).toEqual([])
    expect(warning?.location.span.start.line).toBe(3)
    expect(warning?.location.block).toEqual({ tag: "Script", id: "a" })
    expect(warning?.location.prop).toBe("repository")
    expect(warning?.suggestion).toBeUndefined()
    expect(warning?.message).toBe(
      `<Script id="a"> reads $REPO_FILES, which is set only in a block that names a repository. This one names none, so it is unset. Add repository="c": the script then starts in that repository's folder, which $REPO_FILES names.`,
    )
  })

  it("names the file that reads it", () => {
    const [warning] = unnamed(
      `${CLONE}\n\n<Script id="a" path="run.sh" />`,
      fileOf('cd "$REPO_FILES"'),
    )
    expect(warning?.message).toContain("reads $REPO_FILES in run.sh, which is set only")
  })

  it("says to name a repository when the page has two", () => {
    const [warning] = unnamed(
      `${CLONE}\n\n<Clone id="d" url="https://example.com/s.git" />\n\n${READS}`,
    )
    expect(warning?.message).toContain(
      "Add `repository`, with the id of the block that gives the repository: the script then",
    )
  })

  it("is silent on a page where no block gives a repository", () => {
    expect(unnamed(READS)).toEqual([])
  })

  it("is silent about a block that names one, and about one with an error", () => {
    expect(
      unnamed(`${CLONE}\n\n<Script id="a" repository="c" command="cd $REPO_FILES" />`),
    ).toEqual([])
    expect(
      unnamed(`${CLONE}\n\n<Script id="a" repository="nope" command="cd $REPO_FILES" />`),
    ).toEqual([])
    expect(
      unnamed(`${CLONE}\n\n<Script id="a" envFrom="nope" command="cd $REPO_FILES" />`),
    ).toEqual([])
  })

  it("lists the first warnings and counts the rest in one line", () => {
    const scripts = Array.from(
      { length: MAX_WARNINGS + 1 },
      (_, at) => `<Script id="s${at}" command="cd $REPO_FILES" />`,
    )
    const warnings = unnamed([CLONE, ...scripts].join("\n\n"))
    expect(warnings).toHaveLength(MAX_WARNINGS + 1)
    expect(warnings.at(-1)?.message).toBe(
      "And 1 more scripts that read `$REPO_FILES` and name no repository from here on, not listed one by one.",
    )
  })

  it("reads a script of many blank lines and spaces in a moment", () => {
    const text = `${"\n".repeat(200_000)}${" ".repeat(200_000)}cd "$REPO_FILES"`
    expect(unnamed(`${CLONE}\n\n<Script id="a" path="run.sh" />`, fileOf(text))).toHaveLength(1)
  }, 5_000)
})

describe("a name that reads a sensitive value, in a block with an error", () => {
  const Writer = defineTask({
    name: "Writer",
    since: "0.1.0",
    class: "task",
    props: Schema.Struct({ path: RunbookPath }),
    children: { kind: "none" },
    references: {},
    runbookFiles: (p) => [p.path],
    sourceFolders: () => [
      {
        folder: "https://example.com/x",
        elsewhere: { is: "which is on the web", where: "" },
        of: "A dependency",
        instead: "name a folder",
        file: "tpl/boilerplate.yml",
        line: 1,
        column: 1,
      },
    ],
    effects: ["files"],
    outputs: () => ({}),
    fields: () => Effect.succeed(toyFormSpec([{ name: "Token", type: "string", sensitive: true }])),
    inheritsFields: true,
    writtenNames: () =>
      Result.succeed([
        {
          text: "{{ .Token }}",
          prop: "path" as const,
          reads: [{ written: ".Token", source: { _tag: "Input", name: "Token" } }],
        },
      ]),
    run: () => Stream.empty,
    instruction: () => [],
  })
  const codes = (source: string, found = true) =>
    configErrors(
      parseRunbook(
        source,
        { ...SCOPED, Writer },
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        new Map<RunbookPath, FileFact>(
          found
            ? [
                [
                  toPath("tpl"),
                  { _tag: "Found", hash: toHash(`sha256:${"0".repeat(64)}`), texts: [] },
                ],
              ]
            : [[toPath("tpl"), { _tag: "Missing" }]],
        ),
      ),
    ).map(({ code, location }) => [code, location.prop])

  it("lists the name beside an address that can't work", () => {
    expect(codes('<Writer id="w" path="tpl" />')).toEqual(
      expect.arrayContaining([
        ["badProp", "path"],
        ["badFile", undefined],
      ]),
    )
  })

  it.each([
    ["its `inputsId` names no block", '<Writer id="w" path="tpl" inputsId="nope" />', true],
    ["its `inputsId` is wrong", '<Writer id="w" path="tpl" inputsId={5} />', true],
    ["its files weren't read", '<Writer id="w" path="tpl" title={5} />', false],
  ])("leaves the name out when %s", (_, source, found) => {
    expect(codes(source, found).filter(([, prop]) => prop === "path")).toEqual(
      found ? [] : [["badFile", "path"]],
    )
  })
})

describe("a file's error when another prop has the file's path as its text", () => {
  it("blames the prop the block takes the file from", () => {
    const found = configErrors(
      parseRunbook(
        '<Script id="gone" path="gone" />',
        SCOPED,
        { file: "demo/runbook.mdx", appVersion: "0.31.0" },
        new Map<RunbookPath, FileFact>([[toPath("gone"), { _tag: "Missing" }]]),
      ),
    )
    expect(found.map(({ location }) => location.prop)).toEqual(["path"])
    expect(found[0]?.message).toStartWith('`path` on <Script id="gone"> names gone')
  })
})

describe("a block with several wrong shared props", () => {
  const listed = (source: string) =>
    errors(source).map((error) => [error.code, error.location.prop])

  it("reports each one", () => {
    expect(
      listed('<Run id="a" command="ls" title={5} dependsOn={5} inputsId={5} envFrom={5} />'),
    ).toEqual([
      ["badProp", "title"],
      ["badProp", "dependsOn"],
      ["badProp", "inputsId"],
      ["badProp", "envFrom"],
    ])
  })

  it("reads the others, and reports the block each names that isn't there", () => {
    expect(
      listed('<Run id="a" command="ls" title={5} dependsOn="x" inputsId="y" envFrom="z" />'),
    ).toEqual([
      ["badProp", "title"],
      ["missingReference", "dependsOn"],
      ["missingReference", "inputsId"],
      ["missingReference", "envFrom"],
    ])
  })

  it("offers no envFrom to write in place of an older name while envFrom is wrong", () => {
    const result = parse(
      '<CloudLogin id="aws" />\n\n<Run id="a" command="ls" envFrom={["aws", 5]} awsAuthId="aws" />',
    )
    const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
    expect(warnings.filter(({ code }) => code === "deprecatedProp")).toEqual([])
  })
})

describe("a mistake in a field's `x-suggest`, in a block with a wrong prop", () => {
  const Spots = defineCredential({
    ...TOY_REGISTRY.CloudLogin,
    name: "Spots",
    suggests: () => ({ lists: { spot: { from: "targets" } } }),
  })
  const Suggesting = defineForm({
    name: "Suggesting",
    since: "0.1.0",
    class: "form",
    props: Schema.Struct({ list: Schema.optionalKey(Schema.String) }),
    children: { kind: "none" },
    references: {},
    ignoredSettings: () => [],
    outputs: () => ({}),
    fields: (p) => {
      const spec = toyFormSpec([{ name: "Spot", type: "string" }])
      const suggest = { provider: "cloud", list: p.list ?? "spot", value: "id" as const }
      return Effect.succeed({
        ...spec,
        fields: spec.fields.map((f) =>
          p.list !== undefined && f.type === "string" && f.markdown === undefined
            ? { ...f, suggest }
            : f,
        ),
      })
    },
  })
  const found = (props: string) => {
    const result = parseRunbook(
      `<Spots id="s" />\n\n<Suggesting id="f" suggestFrom="s" ${props} />`,
      { ...SCOPED, Spots, Suggesting },
      { file: "demo/runbook.mdx", appVersion: "0.31.0" },
    )
    const warnings = result._tag === "Parsed" ? result.document.warnings : result.warnings
    return {
      errors: configErrors(result).map((error) => error.location.prop),
      warnings: warnings.map((warning) => warning.code),
    }
  }

  it("lists it beside the wrong prop", () => {
    expect(found('list="nope" title={5}').errors).toEqual(["suggestFrom", "title"])
  })

  it("doesn't say `suggestFrom` does nothing when the fields weren't read", () => {
    expect(found("list={5}")).toEqual({ errors: ["list"], warnings: [] })
  })
})
