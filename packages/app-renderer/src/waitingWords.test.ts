import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { type BlockId, DocumentView, whyUnreached } from "@runbooks/core/protocol"
import { type Asker, waitedFor, waitWords } from "./waitingWords.ts"

const INVISIBLE = String.fromCodePoint(0x200b)

const blockId = (id: string) => id as BlockId

const DOCUMENT = Schema.decodeUnknownSync(DocumentView)({
  hash: `sha256:${"1".repeat(64)}`,
  tree: { type: "root", children: [] },
  blocks: [
    { id: "deploy", title: "Deploy the app" },
    { id: "inner", nestedIn: 0 },
    { id: "test", title: "Run the tests" },
  ].map((block, index) => ({
    ...block,
    _tag: "Configured",
    index,
    tag: "Example",
    block: "Example",
    class: block.nestedIn === undefined ? "task" : "form",
    span: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
    step: block.nestedIn === undefined,
    effects: [],
  })),
  warnings: [],
})

const asker = (of: string): Asker => ({ document: DOCUMENT, of })

type Wait = Parameters<typeof waitWords>[0]

const DEPLOY = blockId("deploy")
const WAITS: ReadonlyArray<readonly [wait: Wait, words: string, line: string]> = [
  ...(["run", "env", "git-credential", "repository"] as const).map(
    (capability) =>
      [
        { _tag: "WaitingFor", block: DEPLOY, capability },
        " to be done",
        "it was waiting for Deploy the app to be done.",
      ] as const,
  ),
  [
    { _tag: "Exclusive", block: DEPLOY, runsAlone: "running" },
    " to finish",
    "it was waiting for Deploy the app to finish.",
  ],
  [
    { _tag: "TargetUnreachable", block: DEPLOY, role: "prod" },
    " to reach the prod target",
    "it was waiting for Deploy the app to reach the prod target.",
  ],
  [
    {
      _tag: "TargetUnreachable",
      block: DEPLOY,
      role: "prod",
      label: `Produc${INVISIBLE}tion`,
      noun: "account",
      why: "the login can't see it",
    },
    " to reach the Produc[U+200B]tion account, the login can't see it",
    "it was waiting for Deploy the app to reach the Produc[U+200B]tion account, the login can't see it.",
  ],
]

describe("what a refused request waited for", () => {
  // The protocol takes no such id, so it is cast to one.
  it("marks an invisible character in a block's id", () => {
    const block = blockId(`con${INVISIBLE}fig`)
    const by = { of: "other" }
    expect(waitedFor([{ _tag: "WaitingFor", block, capability: "values" }], by)).toBe(
      "it was waiting for values in con[U+200B]fig.",
    )
    expect(waitedFor([{ _tag: "Unsubmitted", block }], by)).toBe(
      "con[U+200B]fig has changes that aren't submitted.",
    )
  })

  it("says for each blocker what the strip says, by the step's name", () => {
    for (const [wait, words, line] of WAITS) {
      expect(waitWords(wait)).toBe(words)
      expect(waitedFor([wait], asker("test"))).toBe(line)
    }
  })

  it("leaves out the name for the step's own form", () => {
    const inner = blockId("inner")
    const values = { _tag: "WaitingFor", block: inner, capability: "values" } as const
    const empty = { _tag: "EmptyInput", block: inner, input: "Region" } as const
    expect(waitedFor([values], asker("deploy"))).toBe("it was waiting for values.")
    expect(waitedFor([empty], asker("deploy"))).toBe("it was waiting for Region.")
    expect(waitedFor([values], asker("test"))).toBe("it was waiting for values in Deploy the app.")
    expect(waitedFor([empty], asker("test"))).toBe("it was waiting for Region in Deploy the app.")
  })

  it("ends with one full stop whatever keeps a target out of reach", () => {
    const out: ReadonlyArray<Parameters<typeof whyUnreached>[0]> = [
      "needsMfa",
      "needsSignIn",
      "noAccess",
      "unknown",
      "invalid",
    ]
    for (const status of out) {
      const why = whyUnreached(status)!
      const wait = { _tag: "TargetUnreachable", block: DEPLOY, role: "prod", why } as const
      expect(waitedFor([wait], asker("test"))).toEndWith(`, ${why}.`)
      expect(waitedFor([wait], asker("test"))).not.toContain("..")
    }
  })
})
