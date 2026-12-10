import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { BlockId } from "@runbooks/blocks-core/contract"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import type { ConfigError } from "./configError.ts"
import { configErrors } from "../test-utils/configErrors.ts"
import type { RunbookDocument } from "./document.ts"
import { parseRunbook } from "./parse.ts"

const parse = (blocks: ReadonlyArray<string>) =>
  parseRunbook(blocks.join("\n\n"), TOY_REGISTRY, {
    file: "demo/runbook.mdx",
    appVersion: "0.31.0",
  })

const parsed = (blocks: ReadonlyArray<string>): RunbookDocument => {
  const result = parse(blocks)
  if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.document
}

const errors = (blocks: ReadonlyArray<string>): ReadonlyArray<ConfigError> => {
  const found = configErrors(parse(blocks))
  if (found.length === 0) throw new Error("no errors")
  return found
}

const brief = (found: ReadonlyArray<ConfigError>) =>
  found.map((e) => [e.code, e.location.span.start.line, e.message] as const)

const edges = (doc: RunbookDocument) => doc.edges.map((edge) => [edge.from, edge.to, edge.source])

const id = Schema.decodeSync(BlockId)

const INPUTS = '<Form id="config">\n```yaml\n- name: region\n  type: string\n```\n</Form>'

describe("the reference graph", () => {
  it("makes an edge for each block a reference prop names, by index, in the order written", () => {
    const doc = parsed([
      INPUTS,
      '<GitHubLogin id="gh" />',
      '<Run id="setup" command="make" />',
      '<Run id="deploy" command="make deploy" inputsId={["config"]} dependsOn={["setup"]} envFrom={["gh", "setup"]} />',
      '<Clone id="clone" url="https://example.com/r.git" gitAuthId="gh" />',
    ])
    expect(edges(doc)).toEqual([
      [3, 0, { _tag: "Prop", prop: "inputsId", capability: "values" }],
      [3, 2, { _tag: "Prop", prop: "dependsOn", capability: "run" }],
      [3, 1, { _tag: "Prop", prop: "envFrom", capability: "env" }],
      [3, 2, { _tag: "Prop", prop: "envFrom", capability: "env" }],
      [4, 1, { _tag: "Prop", prop: "gitAuthId", capability: "git-credential" }],
    ])
    expect(doc.edges[1]).toMatchObject({ file: "demo/runbook.mdx", span: { start: { line: 12 } } })
  })

  it("makes one edge for each output a template reads, and marks the guarded ones", () => {
    const doc = parsed([
      '<Run id="build" command="make" outputs={["path", "sha"]} />',
      '<Run id="ship" command=\'cp {{ .outputs.build.path }} out {{ if hasKey .outputs.build "sha" }}{{ .outputs.build.sha }}{{ end }}\' env={{ TARGET: "{{ .outputs.build.path }}" }} />',
    ])
    expect(edges(doc)).toEqual([
      [1, 0, { _tag: "Output", key: "path", guarded: false }],
      [1, 0, { _tag: "Output", key: "sha", guarded: true }],
    ])
  })

  it("makes an edge for a display block's inputsId", () => {
    const doc = parsed(['<Note inputsId={["config"]} />', INPUTS])
    expect(edges(doc)).toEqual([[0, 1, { _tag: "Prop", prop: "inputsId", capability: "values" }]])
    expect(doc.warnings).toEqual([])
  })

  it("makes no edge for an output that text a block only shows names, so nothing waits for it", () => {
    const doc = parsed([
      '<Run id="build" command="make" outputs={["path"]} />',
      '<Note title="Built {{ .outputs.build.path }}" description="See {{ .outputs.build.path }}" confirmationText="Got {{ .outputs.build.path }}" />',
      '<Run id="ship" title="Ship {{ .outputs.build.path }}" description="Shipped {{ .outputs.ship.path }}" command="ship" outputs={["path"]} />',
    ])
    expect(edges(doc)).toEqual([])
    expect(doc.warnings).toEqual([])
  })

  it("checks an output that text a block only shows names, as any reference", () => {
    expect(
      brief(
        errors([
          '<Run id="build" command="make" outputs={["path"]} />',
          '<Note title="Built {{ .outputs.biuld.path }}" />',
          '<Run id="ship" title="Ship {{ .outputs.build.pth }}" command="ship" />',
        ]),
      ),
    ).toEqual([
      [
        "missingReference",
        3,
        '`title` on <Note> reads {{ .outputs.biuld.path }}, and no block has the id "biuld".',
      ],
      [
        "undeclaredOutput",
        5,
        '`title` on <Run id="ship"> reads {{ .outputs.build.pth }}, and <Run id="build"> doesn\'t declare `pth`. It declares: `path`.',
      ],
    ])
  })

  it("makes no edge for an output the props a form or task block only shows name", () => {
    const doc = parsed([
      '<Run id="build" command="make" outputs={["path"]} />',
      '<Run id="ship" command="ship" doneMessage="Shipped {{ .outputs.build.path }}" />',
      '<Publisher id="pick" outputs={{ PATH: "path" }} label="Under {{ .outputs.build.path }}" levels={["{{ .outputs.build.path }}"]}>\n```yaml\n- name: path\n  type: string\n```\n</Publisher>',
      '<CloudLogin id="cloud" region="{{ .outputs.build.path }}" />',
    ])
    expect(edges(doc)).toEqual([[3, 0, { _tag: "Output", key: "path", guarded: false }]])
    expect(doc.warnings).toEqual([])
  })

  it("reads no output in a string constant of a template, though the constant holds `}}`", () => {
    const blocks = [
      '<Run id="build" command="make" outputs={["path"]} />',
      `<Run id="ship" command='echo {{ "}}{{ .outputs.build.pth }}" }}' />`,
    ]
    expect(brief(configErrors(parse(blocks)))).toEqual([])
    expect(edges(parsed(blocks))).toEqual([])
  })

  it("checks an output the props a block only shows name, as any reference", () => {
    expect(
      brief(
        errors([
          '<Run id="build" command="make" outputs={["path"]} />',
          '<Run id="ship" command="ship" doneMessage="Shipped {{ .outputs.biuld.path }}" />',
          '<CloudLogin id="cloud" title="For {{ .outputs.build.pth }}" />',
        ]),
      ),
    ).toEqual([
      [
        "missingReference",
        3,
        '`doneMessage` on <Run id="ship"> reads {{ .outputs.biuld.path }}, and no block has the id "biuld".',
      ],
      [
        "undeclaredOutput",
        5,
        '`title` on <CloudLogin id="cloud"> reads {{ .outputs.build.pth }}, and <Run id="build"> doesn\'t declare `pth`. It declares: `path`.',
      ],
    ])
  })

  it("makes an edge for a credential block's inputsId and each output its own props read, beside its reference props'", () => {
    const doc = parsed([
      '<Run id="build" command="make" outputs={["path"]} />',
      INPUTS,
      '<CloudLogin id="cloud" keysFrom="build" title="For {{ .outputs.build.path }}" account="{{ .outputs.build.path }}" role="{{ .inputs.region }}" inputsId={["config"]} />',
    ])
    expect(edges(doc)).toEqual([
      [2, 1, { _tag: "Prop", prop: "inputsId", capability: "values" }],
      [2, 0, { _tag: "Prop", prop: "keysFrom", capability: "run" }],
      [2, 0, { _tag: "Output", key: "path", guarded: false }],
    ])
    expect(doc.blocks[2]?.inputs.map(({ path }) => path)).toEqual(["region"])
    expect(doc.warnings).toEqual([])
  })

  it("makes an edge for each block a prop names inside its value, in the value's order, at the prop", () => {
    const doc = parsed([
      '<Run id="keys" command="keys" />',
      '<Run id="more-keys" command="keys" />',
      '<CloudLogin id="cloud" sources={["env", { block: "more-keys" }, { block: "keys" }]} />',
    ])
    expect(edges(doc)).toEqual([
      [2, 1, { _tag: "Prop", prop: "sources", capability: "run" }],
      [2, 0, { _tag: "Prop", prop: "sources", capability: "run" }],
    ])
    expect(doc.edges.map((edge) => edge.span.start)).toEqual([
      { line: 5, column: 24 },
      { line: 5, column: 24 },
    ])
  })

  it("names the prop an *AuthId edge was written as", () => {
    const doc = parsed([
      '<GitHubLogin id="gh" />',
      '<Run id="a" command="ls" githubAuthId="gh" />',
      '<Clone id="c" url="https://example.com/r.git" githubAuthId="gh" />',
    ])
    expect(edges(doc)).toEqual([
      [1, 0, { _tag: "Prop", prop: "githubAuthId", capability: "env" }],
      [2, 0, { _tag: "Prop", prop: "githubAuthId", capability: "git-credential" }],
    ])
  })

  describe("configuration errors", () => {
    it("refuses an *AuthId that names a block giving environment variables of another scope or of none", () => {
      expect(
        brief(
          errors([
            '<CloudLogin id="aws" />',
            '<Run id="env" command="ls" />',
            '<Run id="a" command="ls" githubAuthId="aws" />',
            '<Run id="b" command="ls" githubAuthId="env" />',
          ]),
        ),
      ).toEqual([
        [
          "missingCapability",
          5,
          '`githubAuthId` on <Run id="a"> names <CloudLogin id="aws">, and `githubAuthId` names only a block that gives git credentials: <GitHubLogin>, <GitLogin>. To give the run the variables of <CloudLogin id="aws">, name it in `envFrom` in place of `githubAuthId`.',
        ],
        [
          "missingCapability",
          7,
          '`githubAuthId` on <Run id="b"> names <Run id="env">, and `githubAuthId` names only a block that gives git credentials: <GitHubLogin>, <GitLogin>. To give the run the variables of <Run id="env">, name it in `envFrom` in place of `githubAuthId`.',
        ],
      ])
    })

    it("refuses a reference to no block, with the nearest id", () => {
      const [missing] = errors([
        '<Run id="set-up" command="make" />',
        '<Run id="deploy" command="ls" dependsOn={["setup"]} />',
      ])
      expect(missing).toMatchObject({
        code: "missingReference",
        message: '`dependsOn` on <Run id="deploy"> names "setup", and no block has that id.',
        suggestion: "set-up",
        location: { block: { tag: "Run", id: "deploy" }, prop: "dependsOn" },
      })
      expect(missing?.location.span.start.line).toBe(3)
    })

    it("refuses a block a prop names inside its value that no block has, as written, with the nearest id", () => {
      const [missing, ...rest] = errors([
        '<Run id="assume-role" command="assume" />',
        '<CloudLogin id="cloud" sources={["env", { block: "asume-role" }]} />',
      ])
      expect(rest).toEqual([])
      expect(missing).toMatchObject({
        code: "missingReference",
        message:
          '`sources` on <CloudLogin id="cloud"> names "asume-role", and no block has that id.',
        suggestion: "assume-role",
        location: { block: { tag: "CloudLogin", id: "cloud" }, prop: "sources" },
      })
      expect(missing?.location.span.start).toEqual({ line: 3, column: 24 })
    })

    it("refuses a block a prop names inside its value that lacks the capability", () => {
      expect(
        brief(errors([INPUTS, '<CloudLogin id="cloud" sources={[{ block: "config" }]} />'])),
      ).toEqual([
        [
          "missingCapability",
          8,
          '`sources` on <CloudLogin id="cloud"> names <Form id="config">, which doesn\'t run. Blocks that do: <Bash>, <Clone>, <Render>, <Run>, <Script>.',
        ],
      ])
    })

    it("refuses a template that reads a block that isn't there", () => {
      expect(
        brief(
          errors([
            '<Run id="build" command="make" outputs={["path"]} />',
            '<Run id="ship" command="cp {{ .outputs.biuld.path }} out" />',
          ]),
        ),
      ).toEqual([
        [
          "missingReference",
          3,
          '`command` on <Run id="ship"> reads {{ .outputs.biuld.path }}, and no block has the id "biuld".',
        ],
      ])
    })

    it("reads a chooser's block by the variant it is, and names the chooser among the blocks with a capability", () => {
      const reads = '<Run id="go" command="ls" inputsId={["shown", "asked"]} />'
      expect(
        brief(
          errors([
            '<Ask id="shown" question="Shown?" />',
            '<Ask id="asked" question="Region?" answers={["region"]} />',
            reads,
          ]),
        ),
      ).toEqual([
        [
          "missingCapability",
          5,
          '`inputsId` on <Run id="go"> names <Ask id="shown">, which doesn\'t give values. Blocks that do: <Ask>, <Embed>, <Form>, <Picker>, <Publisher>.',
        ],
      ])
    })

    it("refuses a reference to a block without the capability, and names the blocks with it", () => {
      expect(
        brief(
          errors([
            INPUTS,
            '<Run id="deploy" command="ls" dependsOn={["config"]} envFrom={["config"]} />',
            '<Clone id="c" url="https://example.com/r.git" gitAuthId="deploy" />',
          ]),
        ),
      ).toEqual([
        [
          "missingCapability",
          8,
          '`dependsOn` on <Run id="deploy"> names <Form id="config">, which doesn\'t run. Blocks that do: <Bash>, <Clone>, <Render>, <Run>, <Script>.',
        ],
        [
          "missingCapability",
          8,
          '`envFrom` on <Run id="deploy"> names <Form id="config">, which doesn\'t give environment variables. Blocks that do: <Bash>, <CloudLogin>, <GitHubLogin>, <GitLogin>, <Run>, <Script>.',
        ],
        [
          "missingCapability",
          10,
          '`gitAuthId` on <Clone id="c"> names <Run id="deploy">, which doesn\'t give a git credential. Blocks that do: <GitHubLogin>, <GitLogin>.',
        ],
      ])
    })

    it("refuses a template that reads an output the block doesn't declare", () => {
      const found = errors([
        '<Run id="build" command="make" outputs={["path"]} />',
        '<Note id="note" />',
        '<Run id="ship" command="cp {{ .outputs.build.pth }} {{ .outputs.note.text }}" />',
      ])
      expect(brief(found)).toEqual([
        [
          "undeclaredOutput",
          5,
          '`command` on <Run id="ship"> reads {{ .outputs.build.pth }}, and <Run id="build"> doesn\'t declare `pth`. It declares: `path`.',
        ],
        [
          "undeclaredOutput",
          5,
          '`command` on <Run id="ship"> reads {{ .outputs.note.text }}, and <Note id="note"> doesn\'t declare `text`. It declares no outputs.',
        ],
      ])
      expect(found[0]?.suggestion).toBe("path")
    })

    it("refuses a cycle once, at its first block, with the shortest loop", () => {
      expect(
        brief(
          errors([
            '<Run id="a" command="ls" outputs={["out"]} dependsOn={["b"]} />',
            '<Run id="b" command="echo {{ .outputs.c.out }}" outputs={["out"]} />',
            '<Run id="c" command="echo {{ .outputs.a.out }}" outputs={["out"]} dependsOn={["b"]} />',
          ]),
        ),
      ).toEqual([
        [
          "cycle",
          1,
          "These blocks wait for each other, so none of them can go first: a → b → c → a.",
        ],
      ])
    })

    it("lists the outputs a block declares, each as a message names a name: its first 60 characters", () => {
      const long = "o".repeat(100_000)
      const [found, ...rest] = errors([
        `<Run id="b" command="ls" outputs={["${long}", "ok"]} />`,
        '<Run id="a" command="echo {{ .outputs.b.other }}" />',
      ])
      expect(rest).toEqual([])
      expect(found?.message).toEndWith(`It declares: \`${"o".repeat(60)}…\`, \`ok\`.`)
    })

    it("delimits each output a block declares in the list, as the output it doesn't declare is", () => {
      const [found, ...rest] = errors([
        '<Run id="b" command="ls" outputs={["a, fake", "real"]} />',
        '<Run id="a" command="echo {{ .outputs.b.other }}" />',
      ])
      expect(rest).toEqual([])
      expect(found?.message).toEndWith("doesn't declare `other`. It declares: `a, fake`, `real`.")
    })

    it("shows a backtick in a declared output's name as its code point, so a name can't end its span and read as two", () => {
      const [found, ...rest] = errors([
        '<Run id="b" command="ls" outputs={["x`, `fake", "real"]} />',
        '<Run id="a" command="echo {{ .outputs.b.other }}" />',
      ])
      expect(rest).toEqual([])
      expect(found?.message).toEndWith("It declares: `x<U+0060>, <U+0060>fake`, `real`.")
      const [alone] = errors([
        '<Run id="b" command="ls" outputs={["`", "real"]} />',
        '<Run id="a" command="echo {{ .outputs.b.other }}" />',
      ])
      expect(alone?.message).toEndWith("It declares: `<U+0060>`, `real`.")
    })

    it("names each block of a cycle as a message names an id: its first 60 characters", () => {
      const long = (letter: string) => letter.repeat(100_000)
      const cut = (letter: string) => `${letter.repeat(60)}…`
      const [found, ...rest] = errors([
        `<Run id="${long("a")}" command="ls" dependsOn={["${long("b")}"]} />`,
        `<Run id="${long("b")}" command="ls" dependsOn={["${long("a")}"]} />`,
      ])
      expect(rest).toEqual([])
      expect(found?.message).toBe(
        `These blocks wait for each other, so none of them can go first: ${cut("a")} → ${cut("b")} → ${cut("a")}.`,
      )
    })

    it("refuses a block that waits for itself", () => {
      expect(brief(errors(['<Run id="a" command="ls" dependsOn={["a"]} />']))).toEqual([
        [
          "cycle",
          1,
          '`dependsOn` on <Run id="a"> names "a": that is this block. A block can\'t wait for itself.',
        ],
      ])
    })

    it("reports reference errors with the others, in one pass", () => {
      expect(
        brief(
          errors([
            '<Run command="ls" dependsOn={["nowhere"]} />',
            '<Runn id="x" />',
            '<Run id="y" command="ls" dependsOn={["x"]} />',
          ]),
        ).map(([code, line]) => [code, line]),
      ).toEqual([
        ["missingId", 1],
        ["missingReference", 1],
        ["unknownBlock", 3],
        ["missingReference", 5],
      ])
    })
  })

  describe("show conditions", () => {
    const WHEN_GITLAB =
      '<When of="pick-provider" key="PROVIDER" is={["gitlab"]} whenUnknown="hide">\n\nOn GitLab.\n\n</When>'

    it("keeps a task's showWhenBlock and a display block's showWhen on the block, and makes no edge", () => {
      const doc = parsed([
        '<Run id="pick-provider" command="pick" outputs={["PROVIDER"]} />',
        '<Run id="rerun" command="rerun" showWhenBlock={{ id: "pick-provider", status: "fail" }} />',
        '<Run id="apply" command="apply" showWhenBlock={{ id: "pick_provider", status: ["success", "warn"] }} />',
        WHEN_GITLAB,
      ])
      expect(edges(doc)).toEqual([])
      expect(doc.warnings).toEqual([])
      expect(doc.blocks.map((block) => block.showWhen)).toEqual([
        undefined,
        { _tag: "Result", block: id("pick_provider"), endings: ["fail"] },
        { _tag: "Result", block: id("pick_provider"), endings: ["success", "warn"] },
        {
          _tag: "Output",
          block: id("pick_provider"),
          key: "PROVIDER",
          values: ["gitlab"],
          negate: false,
          whenUnknown: "hide",
        },
      ])
    })

    it("refuses a block it names that isn't there, with the nearest id, at the prop that names it", () => {
      const found = errors([
        '<Run id="pick-provider" command="pick" outputs={["PROVIDER"]} />',
        '<Run id="rerun" command="rerun" showWhenBlock={{ id: "pick-providr", status: "fail" }} />',
        '<When\n  is={["gitlab"]}\n  of="pik-provider"\n  key="PROVIDER"\n/>',
      ])
      expect(brief(found)).toEqual([
        [
          "missingReference",
          3,
          '`showWhenBlock` on <Run id="rerun"> names "pick-providr", and no block has that id.',
        ],
        [
          "missingReference",
          7,
          '`of` on <When> reads pik-provider.PROVIDER, and no block has the id "pik-provider".',
        ],
      ])
      expect(found.map((e) => [e.location.prop, e.suggestion])).toEqual([
        ["showWhenBlock", "pick-provider"],
        ["of", "pick-provider"],
      ])
    })

    it("refuses a result of a block that doesn't run, and an output its block doesn't declare", () => {
      const found = errors([
        INPUTS,
        '<Run id="pick" command="pick" outputs={["PROVIDER"]} />',
        '<Run id="rerun" command="rerun" showWhenBlock={{ id: "config", status: "fail" }} />',
        '<When of="pick" key="REGION" is={["eu"]} />',
      ])
      expect(brief(found)).toEqual([
        [
          "missingCapability",
          10,
          '`showWhenBlock` on <Run id="rerun"> names <Form id="config">, which doesn\'t run. Blocks that do: <Bash>, <Clone>, <Render>, <Run>, <Script>.',
        ],
        [
          "undeclaredOutput",
          12,
          '`of` on <When> reads pick.REGION, and <Run id="pick"> doesn\'t declare `REGION`. It declares: `PROVIDER`.',
        ],
      ])
    })

    it("refuses a block that names itself", () => {
      const [itself, ...rest] = errors([
        '<Run id="re-run" command="rerun" outputs={["X"]} showWhenBlock={{ id: "re_run", status: "fail" }} />',
      ])
      expect(rest).toEqual([])
      expect(itself).toMatchObject({
        code: "badProp",
        message:
          '`showWhenBlock` on <Run id="re-run"> names "re_run": that is this block. A block can\'t show by its own result.',
        location: { block: { tag: "Run", id: "re-run" }, prop: "showWhenBlock" },
      })
      const [display, ...others] = errors(['<When id="w" of="w" key="K" is={["x"]} />'])
      expect(others).toEqual([])
      expect(display).toMatchObject({
        code: "badProp",
        message:
          '`of` on <When id="w"> reads w.K: that is this block. A block can\'t show by its own result.',
        location: { block: { tag: "When", id: "w" }, prop: "of" },
      })
    })

    it("refuses an output its block declares sensitive, so nothing secret decides what shows", () => {
      const found = errors([
        '<CloudLogin id="cloud" />',
        '<When of="cloud" key="token" is={["x"]} />',
        '<When of="cloud" key="account" is={["dev"]} />',
      ])
      expect(brief(found)).toEqual([
        [
          "badProp",
          3,
          '`of` on <When> reads cloud.token, which <CloudLogin id="cloud"> declares sensitive. A show condition can\'t read a sensitive output, so nothing secret decides what shows.',
        ],
      ])
      expect(
        edges(parsed(['<CloudLogin id="cloud" />', '<Note title="{{ .outputs.cloud.token }}" />'])),
      ).toEqual([])
    })
  })
})
