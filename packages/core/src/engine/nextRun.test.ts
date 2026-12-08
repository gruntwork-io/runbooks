/**
 * A task's next run as the session drafts it (`./nextRun.ts`), without a
 * session: its scripts' invisible characters, its `env` read reference by
 * reference, what the view leaves out (`Skipped`, `Hidden`), the problems
 * that make a block misconfigured when it opens, and its version. Each
 * draft is checked against the protocol's `NextRun`, so what the session
 * sends is what the contract allows.
 */
import { describe, expect, it } from "bun:test"
import { Redacted, Schema } from "effect"
import { BlockId, RunbookPath } from "@runbooks/blocks-core/contract"
import { ContentHash } from "../document/contentHash.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"
import {
  draftNextRun,
  type NextRunDraft,
  nextRunProblems,
  nextRunScript,
  type NextRunScripts,
  newNextRunVersion,
  type ReferenceRead,
  versioned,
} from "./nextRun.ts"
import { LIMITS, NextRun, NextRunScript, NextRunVersion, type ReferenceSource } from "./protocol.ts"

const document = Schema.decodeSync(ContentHash)(`sha256:${"a".repeat(64)}`)
const toPath = Schema.decodeSync(RunbookPath)
const toBlockId = Schema.decodeSync(BlockId)
const asNextRun = Schema.decodeUnknownSync(NextRun)
const asScript = Schema.decodeUnknownSync(NextRunScript)
const asVersion = Schema.decodeUnknownSync(NextRunVersion)

const SCRIPT: NextRunScripts = [nextRunScript({ _tag: "Prop", prop: "command" }, "echo", "bash")]

/** A read of every reference from `values`, by `.inputs.<name>` or `block.key`; any other is Missing. */
const readFrom =
  (values: Readonly<Record<string, ReferenceRead>>) =>
  (source: ReferenceSource): ReferenceRead =>
    values[source._tag === "Input" ? source.path.join(".") : `${source.block}.${source.key}`] ?? {
      _tag: "Missing",
      sensitive: false,
    }

const value = (text: string, sensitive = false): ReferenceRead => ({
  _tag: "Value",
  value: text,
  sensitive,
})

/** `env` drafted with `values`, which must draft. */
const drafted = (
  env: Readonly<Record<string, string>>,
  values: Readonly<Record<string, ReferenceRead>> = {},
  scripts: NextRunScripts = SCRIPT,
): NextRunDraft => {
  const draft = draftNextRun(document, scripts, env, readFrom(values))
  if (draft === undefined) throw new Error("The next run did not draft.")
  return draft
}

/** The draft as the session sends it, with a version, decoded as the protocol decodes it. */
const sent = (draft: NextRunDraft): NextRun =>
  asNextRun({ version: "0123456789abcdef0123456789abcdef", ...draft.view })

/** Each part's state, or its text, of each variable: what a window draws. */
const statesOf = (draft: NextRunDraft) =>
  Object.fromEntries(
    draft.view.env.map(({ name, parts }) => [
      name,
      parts.map((part) => (part._tag === "Text" ? part.text : part.state)),
    ]),
  )

const input = (name: string) => `{{ .inputs.${name} }}`

/** A value a person entered in place of an output (`EnterOutputs`). */
const entered = (text: string, sensitive = false): ReferenceRead => ({
  _tag: "Entered",
  value: text,
  sensitive,
})

describe("a next run's script", () => {
  it("counts its lines, an empty script as one, and keeps where it is", () => {
    const file = toPath("scripts/a.sh")
    expect(nextRunScript({ _tag: "File", path: file }, "a\nb\n", "bash")).toEqual({
      source: { _tag: "File", path: file },
      language: "bash",
      lines: 3,
      invisible: [],
    })
    expect(nextRunScript({ _tag: "Prop", prop: "command" }, "", "python3")).toEqual({
      source: { _tag: "Prop", prop: "command" },
      language: "python3",
      lines: 1,
      invisible: [],
    })
  })

  it("lists each invisible character by line and column, in UTF-16 units, but U+FE0F", () => {
    const script = nextRunScript(
      { _tag: "Prop", prop: "command" },
      "echo x\u202Ey\n\n\u{1F600}\u200B \u26A0\uFE0F\n\u2060",
      "bash",
    )
    expect(script.invisible).toEqual([
      { line: 1, column: 7, codePoint: 0x202e },
      { line: 3, column: 3, codePoint: 0x200b },
      { line: 4, column: 1, codePoint: 0x2060 },
    ])
    expect(script.lines).toBe(4)
    expect(asScript(script)).toEqual(script)
  })

  it("lists the first 100 invisible characters, and counts the rest", () => {
    const at = (count: number) =>
      nextRunScript({ _tag: "Prop", prop: "command" }, "\u200B".repeat(count), "bash")
    const all = at(LIMITS.maxInvisibleCharacters)
    expect(all.invisible).toHaveLength(LIMITS.maxInvisibleCharacters)
    expect(all.invisibleCut).toBeUndefined()
    expect(all.invisible.at(-1)).toEqual({ line: 1, column: 100, codePoint: 0x200b })
    const over = at(LIMITS.maxInvisibleCharacters + 150)
    expect(over.invisible).toHaveLength(LIMITS.maxInvisibleCharacters)
    expect(over.invisibleCut).toBe(150)
    for (const script of [all, over]) expect(asScript(script)).toEqual(script)
  })
})

describe("a next run's env", () => {
  it("keeps the text written and reads each reference in order, as a run started now would", () => {
    const draft = drafted(
      {
        GREETING: `hello ${input("name")}!`,
        ZONE: `${input("tags.zone")}`,
        TOKEN: "{{ .outputs.mint.token }}",
        GONE: "{{ .outputs.mint.gone }}",
        EMPTY: "",
      },
      {
        name: value("world"),
        "tags.zone": { _tag: "Waiting", sensitive: false },
        "mint.token": value("t-1"),
      },
    )
    expect(statesOf(draft)).toEqual({
      GREETING: ["hello ", { _tag: "Shown", value: "world" }, "!"],
      ZONE: [{ _tag: "Waiting" }],
      TOKEN: [{ _tag: "Shown", value: "t-1" }],
      GONE: [{ _tag: "Missing" }],
      EMPTY: [],
    })
    expect(draft.view.env[1]?.parts).toEqual([
      {
        _tag: "Reference",
        source: { _tag: "Input", path: ["tags", "zone"] },
        state: { _tag: "Waiting" },
      },
    ])
    expect(draft.view.env[2]?.parts[0]).toEqual({
      _tag: "Reference",
      source: { _tag: "Output", block: toBlockId("mint"), key: "token" },
      state: { _tag: "Shown", value: "t-1" },
    })
    expect(sent(draft).env).toEqual(draft.view.env)
  })

  it("does not draft a template the parser refuses", () => {
    expect(draftNextRun(document, SCRIPT, { A: "{{ .inputs.a" }, readFrom({}))).toBeUndefined()
  })

  describe("a sensitive value is Hidden, whatever it reads", () => {
    it.each([
      ["empty, as an optional field holds none", value("", true)],
      ["a value", value("s3cr3t", true)],
      ["waiting", { _tag: "Waiting", sensitive: true } as const],
      ["missing", { _tag: "Missing", sensitive: true } as const],
    ])("%s", (_, read) => {
      const draft = drafted({ SECRET: `x${input("secret")}` }, { secret: read })
      expect(statesOf(draft)).toEqual({ SECRET: ["x", { _tag: "Hidden" }] })
      expect(sent(draft).env[0]?.tooLarge).toBeUndefined()
    })

    it("too large, with no tooLarge to tell its size", () => {
      const long = "s".repeat(RUN_ENV_LIMITS.variableBytes)
      const draft = drafted(
        { SECRET: `${input("secret")}${input("plain")}` },
        { secret: value(long, true), plain: value("p") },
      )
      expect(statesOf(draft)).toEqual({
        SECRET: [{ _tag: "Hidden" }, { _tag: "Shown", value: "p" }],
      })
      expect(draft.view.env[0]?.tooLarge).toBeUndefined()
      expect(JSON.stringify(draft.view)).not.toContain(long.slice(0, 64))
      // Too large without it, as its plain values alone are: still no tooLarge.
      const beside = drafted(
        { SECRET: `${input("secret")}${input("plain")}` },
        { secret: value("s", true), plain: value(long) },
      )
      expect(statesOf(beside)).toEqual({ SECRET: [{ _tag: "Hidden" }, { _tag: "Skipped" }] })
      expect(beside.view.env[0]?.tooLarge).toBeUndefined()
    })

    it("and is held for comparing, never in the view", () => {
      const draft = drafted(
        { A: input("a"), B: input("b"), C: input("c") },
        { a: value("s3cr3t", true), b: { _tag: "Waiting", sensitive: true }, c: value("open") },
      )
      expect(draft.hidden.map(Redacted.value)).toEqual(["=s3cr3t", "Waiting"])
      expect(JSON.stringify(draft.view)).not.toContain("s3cr3t")
      expect(draft.hidden.map(String).join()).not.toContain("s3cr3t")
    })
  })

  it("shows a value entered in place of an output as Entered: its value, Hidden while sensitive, Skipped past the limit", () => {
    const draft = drafted(
      {
        A: "at {{ .outputs.fetch.id }}",
        B: "{{ .outputs.fetch.token }}",
        C: "{{ .outputs.fetch.big }}",
      },
      {
        "fetch.id": entered("typed"),
        "fetch.token": entered("s3cr3t", true),
        "fetch.big": entered("b".repeat(LIMITS.maxNextRunChars)),
      },
    )
    expect(statesOf(draft)).toEqual({
      A: ["at ", { _tag: "Entered", value: { _tag: "Shown", value: "typed" } }],
      B: [{ _tag: "Entered", value: { _tag: "Hidden" } }],
      C: [{ _tag: "Entered", value: { _tag: "Skipped" } }],
    })
    expect(sent(draft).env).toEqual(draft.view.env)
    expect(JSON.stringify(draft.view)).not.toContain("s3cr3t")
    // A sensitive value entered is told apart from the output's own of the same text.
    const output = drafted(
      { B: "{{ .outputs.fetch.token }}" },
      { "fetch.token": value("s3cr3t", true) },
    )
    expect(draft.hidden.map(Redacted.value)).not.toEqual(output.hidden.map(Redacted.value))
  })

  it("marks a variable a run would refuse tooLarge, by its bytes as NAME=value with its NUL", () => {
    // "A=" and a NUL: three bytes beside the value. "é" is two bytes in UTF-8.
    const fits = "é".repeat((RUN_ENV_LIMITS.variableBytes - 4) / 2) + "x"
    expect(drafted({ A: input("a") }, { a: value(fits) }).view.env[0]?.tooLarge).toBeUndefined()
    const over = drafted({ A: `${input("a")}y` }, { a: value(fits) })
    expect(over.view.env[0]?.tooLarge).toBe(RUN_ENV_LIMITS.variableBytes + 1)
    // A value it waits for or misses counts as empty.
    const waiting = drafted(
      { A: `${input("big")}${input("a")}${input("b")}` },
      {
        big: value("w".repeat(RUN_ENV_LIMITS.variableBytes)),
        a: { _tag: "Waiting", sensitive: false },
      },
    )
    expect(waiting.view.env[0]?.tooLarge).toBe(RUN_ENV_LIMITS.variableBytes + 3)
    expect(sent(over).env[0]?.tooLarge).toBe(RUN_ENV_LIMITS.variableBytes + 1)
  })

  describe("within LIMITS.maxNextRunChars as JSON", () => {
    const skippedState = JSON.stringify({ _tag: "Skipped" }).length
    /** The next run of `env`, each reference Missing, which takes as many characters as Skipped, as JSON. */
    const skippedChars = (env: Readonly<Record<string, string>>) =>
      JSON.stringify(sent(drafted(env))).length
    /** What a value adds once Shown, but its text. */
    const shownMore = JSON.stringify({ _tag: "Shown", value: "" }).length - skippedState

    it("shows a value that takes it to the limit, and skips one past it", () => {
      const env = { A: input("a") }
      const room = LIMITS.maxNextRunChars - skippedChars(env) - shownMore
      const fits = drafted(env, { a: value("v".repeat(room)) })
      expect(statesOf(fits).A?.[0]).toEqual({ _tag: "Shown", value: "v".repeat(room) })
      expect(JSON.stringify(sent(fits)).length).toBe(LIMITS.maxNextRunChars)
      const past = drafted(env, { a: value("v".repeat(room + 1)) })
      expect(statesOf(past)).toEqual({ A: [{ _tag: "Skipped" }] })
      expect(sent(past).env).toEqual(past.view.env)
    })

    it("skips, in the order written, each value from the first that would pass it", () => {
      const big = value("b".repeat(LIMITS.maxNextRunChars))
      const small = value("s")
      const draft = drafted(
        {
          A: input("small"),
          B: `${input("small")}${input("big")}${input("small")}`,
          C: input("small"),
        },
        { small, big },
      )
      const shown = { _tag: "Shown", value: "s" } as const
      const skipped = { _tag: "Skipped" } as const
      expect(statesOf(draft)).toEqual({
        A: [shown],
        B: [shown, skipped, skipped],
        C: [skipped],
      })
      expect(sent(draft).env).toEqual(draft.view.env)
    })

    it("does not draft one past it with every value Skipped, which the runbook's open refuses", () => {
      const env = { A: "w".repeat(LIMITS.maxNextRunChars) }
      expect(draftNextRun(document, SCRIPT, env, readFrom({}))).toBeUndefined()
    })
  })
})

describe("why a next run cannot be shown", () => {
  const file = (at: number) =>
    nextRunScript({ _tag: "File", path: toPath(`scripts/${at}.sh`) }, "echo", "bash")
  const scripts = (count: number) => Array.from({ length: count }, (_, at) => file(at))
  const variables = (count: number, text = "x") =>
    Object.fromEntries(Array.from({ length: count }, (_, at) => [`V${at}`, text]))

  it("is more scripts than it holds", () => {
    expect(nextRunProblems(scripts(LIMITS.maxNextRunScripts), {})).toEqual([])
    expect(nextRunProblems(scripts(LIMITS.maxNextRunScripts + 1), {})).toEqual([
      { message: "It runs 5 scripts, more than the 4 Runbooks shows before a run." },
    ])
  })

  it("is more variables than it holds", () => {
    expect(nextRunProblems(SCRIPT, variables(LIMITS.maxNextRunEnv))).toEqual([])
    expect(nextRunProblems(SCRIPT, variables(LIMITS.maxNextRunEnv + 1))).toEqual([
      {
        message: "Its `env` sets 257 variables, more than the 256 Runbooks shows before a run.",
        prop: "env",
      },
    ])
  })

  it("is a variable of more parts than it holds", () => {
    const parts = (count: number) => ({
      A: Array.from({ length: count }, (_, at) => (at % 2 === 0 ? "x" : input("a"))).join(""),
    })
    expect(nextRunProblems(SCRIPT, parts(LIMITS.maxEnvParts))).toEqual([])
    expect(nextRunProblems(SCRIPT, parts(LIMITS.maxEnvParts + 1))).toEqual([
      {
        message:
          "Its `env` writes A in 257 parts, text and `{{ }}` values, more than the 256 Runbooks shows before a run.",
        prop: "env",
      },
    ])
  })

  it("is scripts and an env past the limit with every value left out and every variable at its largest", () => {
    // What a next run of `A` takes at its largest, but its text.
    const around = JSON.stringify({
      version: "0".repeat(32),
      document,
      scripts: SCRIPT,
      env: [{ name: "A", parts: [{ _tag: "Text", text: "" }], tooLarge: Number.MAX_SAFE_INTEGER }],
    }).length
    const text = (chars: number) => ({ A: "w".repeat(chars) })
    const at = LIMITS.maxNextRunChars - around
    expect(nextRunProblems(SCRIPT, text(at))).toEqual([])
    expect(nextRunProblems(SCRIPT, text(at + 1))).toEqual([
      {
        message:
          "What Runbooks shows before a run, its scripts' details and its `env` with every value left out, comes to 65537 characters, more than the 65536 it holds. Write `env` shorter.",
        prop: "env",
      },
    ])
    // A value the open measures as Skipped never takes a next run past it.
    const reference = {
      _tag: "Reference",
      source: { _tag: "Input", path: ["a"] },
      state: { _tag: "Skipped" },
    }
    const withReference = JSON.stringify({
      version: "0".repeat(32),
      document,
      scripts: SCRIPT,
      env: [
        {
          name: "A",
          parts: [{ _tag: "Text", text: "" }, reference],
          tooLarge: Number.MAX_SAFE_INTEGER,
        },
      ],
    }).length
    const reads = { A: `${"w".repeat(LIMITS.maxNextRunChars - withReference)}${input("a")}` }
    expect(nextRunProblems(SCRIPT, reads)).toEqual([])
    for (const read of [
      value("v".repeat(LIMITS.maxNextRunChars)),
      value("v".repeat(LIMITS.maxNextRunChars), true),
      { _tag: "Waiting", sensitive: false } as const,
      { _tag: "Missing", sensitive: true } as const,
    ])
      expect(() => sent(drafted(reads, { a: read }))).not.toThrow()
    // An output is measured as a value a person may enter in its place, Skipped: entering one never takes it past.
    const output = {
      _tag: "Reference",
      source: { _tag: "Output", block: "fetch", key: "id" },
      state: { _tag: "Entered", value: { _tag: "Skipped" } },
    }
    const withOutput = JSON.stringify({
      version: "0".repeat(32),
      document,
      scripts: SCRIPT,
      env: [
        {
          name: "A",
          parts: [{ _tag: "Text", text: "" }, output],
          tooLarge: Number.MAX_SAFE_INTEGER,
        },
      ],
    }).length
    const readsOutput = {
      A: `${"w".repeat(LIMITS.maxNextRunChars - withOutput)}{{ .outputs.fetch.id }}`,
    }
    expect(nextRunProblems(SCRIPT, readsOutput)).toEqual([])
    expect(nextRunProblems(SCRIPT, { A: `w${readsOutput.A}` })).toHaveLength(1)
    for (const read of [
      entered("v".repeat(LIMITS.maxNextRunChars)),
      entered("v".repeat(LIMITS.maxNextRunChars), true),
      value("v".repeat(LIMITS.maxNextRunChars)),
    ])
      expect(() => sent(drafted(readsOutput, { "fetch.id": read }))).not.toThrow()
  })

  it("is each count once, and not the size too, when a count is past", () => {
    // 257 long variables also pass the size limit: only the count is told.
    expect(
      nextRunProblems(SCRIPT, variables(LIMITS.maxNextRunEnv + 1, "w".repeat(300))).map(
        ({ message }) => message,
      ),
    ).toEqual(["Its `env` sets 257 variables, more than the 256 Runbooks shows before a run."])
  })

  it("is nothing for an env the parser refuses, which it reports itself", () => {
    expect(nextRunProblems(SCRIPT, { A: "{{ .inputs.a" })).toEqual([])
  })
})

describe("a next run's version", () => {
  it("is 128 random bits as 32 lowercase hex digits, a new one each time", () => {
    const drawn = Array.from({ length: 2000 }, () => newNextRunVersion())
    for (const version of drawn) expect(asVersion(version)).toBe(version)
    expect(new Set(drawn).size).toBe(drawn.length)
    // Every digit at every place: no place is fixed, and none is cut.
    for (let place = 0; place < 32; place++)
      expect(new Set(drawn.map((version) => version[place])).size).toBe(16)
  })

  describe("renews", () => {
    const first = drafted({ A: input("a"), B: input("b") }, { a: value("1"), b: value("s", true) })
    const before = versioned(undefined, first, false)

    it("never for a draft that drafts the same with nothing moved", () => {
      const again = drafted(
        { A: input("a"), B: input("b") },
        { a: value("1"), b: value("s", true) },
      )
      expect(versioned(before, again, false)).toEqual(before)
      expect(versioned(versioned(before, again, false), again, false).version).toBe(before.version)
    })

    it.each([
      ["its first draft", undefined, first, false],
      ["once a place it reads moved, the same draft or not", before, first, true],
      [
        "for a value shown otherwise",
        before,
        drafted({ A: input("a"), B: input("b") }, { a: value("2"), b: value("s", true) }),
        false,
      ],
      [
        "for a Hidden value that reads otherwise",
        before,
        drafted({ A: input("a"), B: input("b") }, { a: value("1"), b: value("t", true) }),
        false,
      ],
      [
        "for a Hidden value that now waits",
        before,
        drafted(
          { A: input("a"), B: input("b") },
          { a: value("1"), b: { _tag: "Waiting", sensitive: true } },
        ),
        false,
      ],
    ] as const)("%s", (_, was, draft, moved) => {
      const next = versioned(was, draft, moved)
      expect(next.version).not.toBe(before.version)
      expect(asVersion(next.version)).toBe(next.version)
      expect(next.key).toBe(JSON.stringify(draft.view))
      expect(next.hidden).toBe(draft.hidden)
    })
  })
})
