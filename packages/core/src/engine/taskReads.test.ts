import { describe, expect, it } from "bun:test"
import { inspect } from "node:util"
import { Effect, Layer, Option, Redacted } from "effect"
import type { BlockOutputs, TaskValues } from "@runbooks/blocks-core/contract"
import type { BlockStatus } from "@runbooks/blocks-core/status"
import { type UseEnvSession, withEnvSession } from "../test-utils/envSessions.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeRecordingSpawner } from "../test-utils/TestSpawner.ts"
import { runbookFolderOf } from "./session.ts"

const RUNBOOK = "/rb/runbook.mdx"
const SCRIPT = "/rb/scripts/a.sh"
const done: BlockStatus = { _tag: "Done", outcome: "success" }

const withSession = <A>(files: Record<string, string>, use: UseEnvSession<A>): Promise<A> =>
  withEnvSession(
    {
      file: RUNBOOK,
      workingFolders: "/work",
      processEnvironment: { PATH: "/usr/bin" },
      fileSystem: Layer.succeed(FileSystem, testFileSystem(files, ["/rb"])),
      spawner: makeRecordingSpawner(() => ({ lines: [], exitCode: 0 })).layer,
    },
    use,
  )

const revealedOutputs = (outputs: BlockOutputs | undefined) =>
  Object.fromEntries(
    Array.from(outputs ?? [], ([block, keys]) => [
      block,
      Object.fromEntries(Array.from(keys, ([key, value]) => [key, Redacted.value(value)])),
    ]),
  )

const SECRET = "fake-secret-7f3a"

const READS_A_FORM = {
  [RUNBOOK]: [
    [
      '<Form id="config">',
      "```yaml",
      "- name: token",
      "  type: string",
      "  sensitive: true",
      `  default: ${SECRET}`,
      "- name: region",
      "  type: string",
      "  default: eu-west-1",
      "- name: zones",
      "  type: list",
      "  default: [a, b]",
      "```",
      "</Form>",
    ].join("\n"),
    '<Run id="r" command="r" inputsId={["config"]} />',
  ].join("\n\n"),
}

const givenToR = () =>
  withSession(READS_A_FORM, (rb) =>
    Effect.gen(function* () {
      expect(yield* rb.run("r")).toEqual(done)
      return { input: rb.inputOf("r"), paths: rb.pathsValuesOf("r") }
    }),
  )

const printed = (given: unknown): ReadonlyArray<string> => [
  JSON.stringify(given),
  inspect(given, { depth: null }),
]

const unwrapped = (values: TaskValues | undefined) =>
  Object.fromEntries(Array.from(values ?? [], ([name, value]) => [name, Redacted.value(value)]))

describe("a task's values", () => {
  it("print no sensitive value, in what its run or its paths are given", async () => {
    const given = await givenToR()
    expect(given.input).toBeDefined()
    expect(given.paths).toBeDefined()
    for (const text of [...printed(given.input), ...printed(given.paths)])
      expect(text).not.toContain(SECRET)
  })

  it("are each redacted, and unwrap to the field's value, a sensitive one or not", async () => {
    const given = await givenToR()
    for (const values of [given.input?.values, given.paths]) {
      expect(values?.size).toBe(3)
      for (const [, value] of values ?? []) expect(Redacted.isRedacted(value)).toBe(true)
      expect(unwrapped(values)).toEqual({ token: SECRET, region: "eu-west-1", zones: ["a", "b"] })
    }
  })
})

describe("a run", () => {
  it("gets the files it names as they were hashed when the runbook opened", async () => {
    const files = {
      [RUNBOOK]: '<Run id="r" command="r" path="scripts/a.sh" />',
      [SCRIPT]: "echo trusted",
    }
    const read = await withSession(files, (rb) =>
      Effect.gen(function* () {
        files[SCRIPT] = "echo changed after trust"
        expect(yield* rb.run("r")).toEqual(done)
        return rb.inputOf("r")?.files
      }),
    )
    expect(read).toEqual(new Map([["scripts/a.sh", "echo trusted"]]))
  })

  it("gets each output its templates name, redacted, and no other block's or key's", async () => {
    const files = {
      [RUNBOOK]: [
        '<Script id="s" label="s" writesOutput={["k=v", "secret=hidden", "unread=u"]} declares={["k", "secret", "unread"]} />',
        '<Script id="other" label="other" writesOutput={["o=1"]} declares={["o"]} />',
        '<Run id="r" command="r" path="scripts/a.sh" />',
      ].join("\n\n"),
      [SCRIPT]: "echo {{ .outputs.s.k }} {{ .outputs.s.secret }}",
    }
    const outputs = await withSession(files, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("s")
        yield* rb.run("other")
        expect(yield* rb.run("r")).toEqual(done)
        return rb.inputOf("r")?.outputs
      }),
    )
    for (const [, keys] of outputs ?? [])
      for (const [, value] of keys) expect(Redacted.isRedacted(value)).toBe(true)
    expect(revealedOutputs(outputs)).toEqual({ s: { k: "v", secret: "hidden" } })
  })

  it("is told which values and outputs it reads are sensitive: a field marked so or derived from one, an output declared or marked so by its script, and a value entered in place of a sensitive output or one still waiting, and no plain one", async () => {
    const files = {
      [RUNBOOK]: [
        [
          '<Form id="config">',
          "```yaml",
          "- name: token",
          "  type: string",
          "  sensitive: true",
          `  default: ${SECRET}`,
          "- name: derived",
          "  type: string",
          '  default: "{{ .token }}-x"',
          "- name: region",
          "  type: string",
          "  default: eu-west-1",
          "- name: zone",
          "  type: string",
          '  default: "{{ .region }}a"',
          "```",
          "</Form>",
        ].join("\n"),
        '<Script id="s" label="s" writesOutput={["sensitive:marked=m", "secret_key=k", "plain=p", "typed=t"]} declares={["marked", "secret_key", "plain", "typed"]} />',
        '<Script id="later" label="later" declares={["waiting", "secret_later"]} />',
        '<Run id="r" command="r" path="scripts/a.sh" inputsId={["config"]} env={{ T: "{{ .outputs.s.typed }}", W: "{{ .outputs.later.waiting }}", L: "{{ .outputs.later.secret_later }}" }} />',
      ].join("\n\n"),
      [SCRIPT]: "echo {{ .outputs.s.marked }} {{ .outputs.s.secret_key }} {{ .outputs.s.plain }}",
    }
    const input = await withSession(files, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("s")
        expect(
          yield* rb.enter("r", [
            ["s", "typed", "typed-plain"],
            ["later", "waiting", "typed-waiting"],
            ["later", "secret_later", "typed-secret"],
          ]),
        ).toEqual({ rejected: [] })
        expect(yield* rb.run("r")).toEqual(done)
        return rb.inputOf("r")
      }),
    )
    const sorted = (names: Iterable<string>) => [...names].sort()
    expect({
      values: sorted(input?.values.keys() ?? []),
      outputs: revealedOutputs(input?.outputs),
    }).toEqual({
      values: ["derived", "region", "token", "zone"],
      outputs: {
        s: { marked: "m", secret_key: "k", plain: "p", typed: "typed-plain" },
        later: { waiting: "typed-waiting", secret_later: "typed-secret" },
      },
    })
    expect({
      values: sorted(input?.sensitive.values ?? []),
      outputs: Object.fromEntries(
        Array.from(input?.sensitive.outputs ?? [], ([block, keys]) => [block, sorted(keys)]),
      ),
    }).toEqual({
      values: ["derived", "token"],
      outputs: { s: ["marked", "secret_key"], later: ["secret_later", "waiting"] },
    })
  })

  it("gets no outputs when its templates name none", async () => {
    const files = {
      [RUNBOOK]: [
        '<Script id="s" label="s" writesOutput={["k=v"]} declares={["k"]} />',
        '<Run id="r" command="r" dependsOn={["s"]} />',
      ].join("\n\n"),
    }
    const outputs = await withSession(files, (rb) =>
      Effect.gen(function* () {
        yield* rb.run("s")
        expect(yield* rb.run("r")).toEqual(done)
        return rb.inputOf("r")?.outputs
      }),
    )
    expect(outputs).toEqual(new Map())
  })
})

describe("a file's place in the runbook's folder", () => {
  const { placeOf } = runbookFolderOf(undefined, "/d/outer/rb")

  it("is given to a task in a runbook whose folder isn't read, as no block runs a script", async () => {
    const files = {
      [RUNBOOK]: '<Run id="r" command="r" path="scripts/a.sh" />',
      [SCRIPT]: "echo a",
      "/rb/other.txt": "no block names it",
    }
    const folder = await withSession(files, (rb) =>
      Effect.map(rb.run("r"), () => rb.inputOf("r")?.runbookFolder),
    )
    expect([folder?.path, folder?.files]).toEqual(["/rb", Option.none()])
    expect(folder?.placeOf("../rb/scripts/a.sh")).toBe("scripts/a.sh")
  })

  it.each([
    ["scripts/run.sh", "scripts/run.sh"],
    ["./scripts/../scripts/run.sh", "scripts/run.sh"],
    ["../rb/scripts/run.sh", "scripts/run.sh"],
    ["../../outer/rb/scripts/run.sh", "scripts/run.sh"],
    [`${"../".repeat(30)}d/outer/rb/scripts/run.sh`, "scripts/run.sh"],
    ["/d/outer/rb/scripts/run.sh", "scripts/run.sh"],
    ["..hidden/run.sh", "..hidden/run.sh"],
    ["a\\b.sh", "a\\b.sh"],
  ])("resolves %s to %s", (path, place) => {
    expect(placeOf(path)).toBe(place)
  })

  it.each([".", "", "../rb", "..", "../run.sh", "../rb2/run.sh", "/d/outer/run.sh", "/run.sh"])(
    "is none for %p, which isn't strictly inside it",
    (path) => {
      expect(placeOf(path)).toBeUndefined()
    },
  )
})
