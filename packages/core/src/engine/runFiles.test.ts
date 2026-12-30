import { describe, expect, it } from "bun:test"
import { inspect } from "node:util"
import { Effect, Layer, Option, Redacted, Result, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { BlockId, defineTask } from "@runbooks/blocks-core/contract"
import { writeRendered } from "../domain/files/writeRendered.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { FileReadError, FileWriteError } from "../errors/index.ts"
import { settle } from "../test-utils/settle.ts"
import { testCredentialProviders } from "../test-utils/TestCredentialProviders.ts"
import { makeTestFileSystem, testFileSystem } from "../test-utils/TestFileSystem.ts"
import { makeTestBoilerplate, makeTestGitClient } from "../test-utils/TestLayer.ts"
import { testSessionStore } from "../test-utils/TestSessionStore.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { asTask } from "../test-utils/views.ts"
import { Engine } from "./engine.ts"
import { Caller, LIMITS } from "./protocol.ts"
import {
  copyGenerated,
  parseRunFile,
  RUN_FILE_LIMITS,
  type RunFile,
  type RunFiles,
  readRunFiles,
  runFilesFailed,
} from "./runFiles.ts"

const parse = (text: string, file: RunFile = "RUNBOOK_OUTPUT") => {
  const { written, problems } = parseRunFile(file, text)
  return {
    written: Object.fromEntries(
      Array.from(written, ([name, { value, marked }]) => [
        name,
        { value: Redacted.value(value), marked },
      ]),
    ),
    problems,
  }
}

const values = (text: string, file: RunFile = "RUNBOOK_OUTPUT") => {
  const { written, problems } = parse(text, file)
  expect(problems).toEqual([])
  return Object.fromEntries(Object.entries(written).map(([name, { value }]) => [name, value]))
}

const problemsIn = (text: string, file: RunFile = "RUNBOOK_OUTPUT") =>
  parse(text, file).problems.map(({ line, problem }) => [line, problem._tag])

const FILES: RunFiles = {
  RUNBOOK_OUTPUT: "/run/output",
  RUNBOOK_ENV: "/run/env",
  GENERATED_FILES: "/run/files",
  RUNBOOK_PLAN_DIR: "/run/plans",
}

const readFrom = (files: Record<string, string>) =>
  Effect.runPromise(
    Effect.result(
      readRunFiles(FILES).pipe(
        Effect.map(({ outputs, env }) => ({
          outputs: Object.fromEntries(
            Array.from(outputs, ([name, { value }]) => [name, Redacted.value(value)]),
          ),
          env: Object.fromEntries(
            Array.from(env, ([name, value]) => [name, Redacted.value(value)]),
          ),
        })),
        Effect.provide(makeTestFileSystem(files)),
      ),
    ),
  )

describe("parseBlockOutputs", () => {
  it("parses key=value pairs", async () => {
    expect(
      await readFrom({ [FILES.RUNBOOK_OUTPUT]: "CLUSTER_NAME=my-cluster\nREGION=us-east-1\n" }),
    ).toEqual(
      Result.succeed({ outputs: { CLUSTER_NAME: "my-cluster", REGION: "us-east-1" }, env: {} }),
    )
  })

  it("preserves leading whitespace in values (trailing stripped by line trim)", () => {
    expect(values("MSG= hello world \n")).toEqual({ MSG: " hello world" })
  })

  it("rejects invalid keys, naming each line", () => {
    expect(problemsIn("VALID=yes\n123INVALID=no\n-bad=no\n")).toEqual([
      [2, "NotAName"],
      [3, "NotAName"],
    ])
  })

  it("rejects lines without an equals sign, naming each line", () => {
    expect(problemsIn("GOOD=val\nno-equals-here\n")).toEqual([[2, "NotNameValue"]])
  })

  it("returns empty object for missing file", async () => {
    expect(await readFrom({})).toEqual(Result.succeed({ outputs: {}, env: {} }))
  })

  it("returns empty object for empty file", async () => {
    expect(await readFrom({ [FILES.RUNBOOK_OUTPUT]: "", [FILES.RUNBOOK_ENV]: "" })).toEqual(
      Result.succeed({ outputs: {}, env: {} }),
    )
  })

  it("handles values containing equals signs", () => {
    expect(values("CONFIG=key=value=extra\n")).toEqual({ CONFIG: "key=value=extra" })
    const shell = 'a"; echo $(touch b) `touch c`'
    expect(values(`TITLE=${shell}\n`)).toEqual({ TITLE: shell })
  })

  it("accepts underscore-prefixed keys", () => {
    expect(values("_PRIVATE=yes\n__DOUBLE=also\n")).toEqual({ _PRIVATE: "yes", __DOUBLE: "also" })
  })

  it("wraps a value the sensitive: prefix marks", () => {
    expect(
      parse("AWS_REGION=us-west-2\nsensitive:AWS_SECRET_ACCESS_KEY=abc/123\n").written,
    ).toEqual({
      AWS_REGION: { value: "us-west-2", marked: false },
      AWS_SECRET_ACCESS_KEY: { value: "abc/123", marked: true },
    })
  })
})

describe("parseBlockOutputsContent", () => {
  it("keeps value whitespace and rejects invalid or empty keys", () => {
    const { written, problems } = parse("MSG= hi\n=no-key\nbad-key=x\nOK=1\n")
    expect(Object.keys(written)).toEqual(["MSG", "OK"])
    expect(written["MSG"]?.value).toBe(" hi")
    expect(problems.map(({ line }) => line)).toEqual([2, 3])
  })

  describe("sensitive: prefix", () => {
    it("stores the value under the plain key, wrapped as sensitive", () => {
      const { written } = parseRunFile("RUNBOOK_OUTPUT", "sensitive:TOKEN=s3cr3t\nUSER=alice\n")
      expect(Array.from(written.keys())).toEqual(["TOKEN", "USER"])
      expect(written.get("TOKEN")?.marked).toBe(true)
      expect(Redacted.value(written.get("TOKEN")!.value)).toBe("s3cr3t")
      expect(written.get("USER")?.marked).toBe(false)
    })

    it("never shows the value when the parsed outputs are printed", () => {
      const parsed = parseRunFile("RUNBOOK_OUTPUT", "sensitive:TOKEN=s3cr3t\nUSER=alice\n")
      const printed = [
        inspect(parsed.written.get("TOKEN")?.value),
        JSON.stringify(Object.fromEntries(parsed.written)),
        inspect(parsed, { depth: 10 }),
      ]
      for (const text of printed) expect(text).not.toContain("s3cr3t")
    })

    it("trims whitespace between the prefix and the key", () => {
      expect(parse("sensitive: TOKEN =s3cr3t\n").written).toEqual({
        TOKEN: { value: "s3cr3t", marked: true },
      })
    })

    it("keeps the value's leading whitespace, as for a plain key", () => {
      expect(parse("sensitive:TOKEN= s3cr3t\n").written).toEqual({
        TOKEN: { value: " s3cr3t", marked: true },
      })
    })

    it("rejects an invalid or empty key after the prefix", () => {
      expect(problemsIn("sensitive:bad-key=x\nsensitive:=y\nsensitive:1ABC=z\n")).toEqual([
        [1, "NotAName"],
        [2, "NotAName"],
        [3, "NotAName"],
      ])
    })

    it("recognises only the exact lowercase prefix", () => {
      expect(problemsIn("SENSITIVE:K=v\nSensitive:J=w\n")).toEqual([
        [1, "NotAName"],
        [2, "NotAName"],
      ])
    })

    it("doesn't treat sensitive: inside a value as a marker", () => {
      expect(parse("NOTE=sensitive:TOKEN=x\n").written).toEqual({
        NOTE: { value: "sensitive:TOKEN=x", marked: false },
      })
    })

    it("keeps a key sensitive when a later plain line rewrites it", () => {
      expect(parse("sensitive:T=a\nT=b\n").written).toEqual({ T: { value: "b", marked: true } })
    })

    it("marks a key sensitive when a later line adds the prefix", () => {
      expect(parse("T=a\nsensitive:T=b\n").written).toEqual({ T: { value: "b", marked: true } })
    })
  })
})

describe("a value with newlines", () => {
  it("is NAME<<DELIMITER, its lines as written, then the delimiter on a line of its own", () => {
    const text = [
      "MULTILINE_KEY<<END_OF_VALUE",
      "-----BEGIN EXAMPLE KEY-----",
      "line1-of-key-content",
      "-----END EXAMPLE KEY-----",
      "END_OF_VALUE",
      "JSON_CONFIG<<END_OF_VALUE",
      "{",
      '  "database": "postgres"',
      "}",
      "END_OF_VALUE",
      "AFTER=1",
      "",
    ].join("\n")
    expect(values(text, "RUNBOOK_ENV")).toEqual({
      MULTILINE_KEY: "-----BEGIN EXAMPLE KEY-----\nline1-of-key-content\n-----END EXAMPLE KEY-----",
      JSON_CONFIG: '{\n  "database": "postgres"\n}',
      AFTER: "1",
    })
  })

  it("reads a line ending in \\r\\n as if it ended in \\n", () => {
    expect(values("A=1\r\nB<<EOF\r\nx\r\ny\r\nEOF\r\n")).toEqual({ A: "1", B: "x\ny" })
  })

  it("reads NAME=a<<b as a value, since = comes first", () => {
    expect(values("CMD=cat <<EOF\n")).toEqual({ CMD: "cat <<EOF" })
  })

  it("is rejected at the line it starts on when no line ends it, and so is the rest", () => {
    expect(problemsIn("A=1\nKEY<<EOF\nsecret\nB=2\n")).toEqual([[2, "Unterminated"]])
    expect(problemsIn("KEY<<\n")).toEqual([[1, "NoDelimiter"]])
  })
})

describe("$RUNBOOK_ENV", () => {
  it("refuses a name Runbooks sets for every run, naming it", () => {
    const { problems } = parse("RUNBOOK_OUTPUT=/elsewhere\nOK=1\nREPO_FILES=/x\n", "RUNBOOK_ENV")
    expect(problems.map(({ line, problem }) => [line, problem])).toEqual([
      [1, { _tag: "Reserved", name: "RUNBOOK_OUTPUT" }],
      [3, { _tag: "Reserved", name: "REPO_FILES" }],
    ])
    expect(values("RUNBOOK_OUTPUT=x\n")).toEqual({ RUNBOOK_OUTPUT: "x" })
  })

  it("refuses a NUL in a variable's value, which an output may hold", () => {
    expect(problemsIn("A=x\0y\n", "RUNBOOK_ENV")).toEqual([[1, "NulInValue"]])
    expect(values("A=x\0y\n")).toEqual({ A: "x\0y" })
  })

  it("may set PATH", () => {
    expect(values("PATH=/work/bin:/usr/bin\n", "RUNBOOK_ENV")).toEqual({
      PATH: "/work/bin:/usr/bin",
    })
  })
})

describe("the bounds", () => {
  it("reads none of a file larger than its byte limit", async () => {
    const big = `A=${"x".repeat(RUN_FILE_LIMITS.bytes)}\n`
    const result = await readFrom({ [FILES.RUNBOOK_ENV]: big })
    expect(Result.isFailure(result) && result.failure.message).toContain(
      `$RUNBOOK_ENV: it is larger than ${RUN_FILE_LIMITS.bytes} bytes, so none of it was read.`,
    )
  })

  it("reads none of a file with more lines than its limit, and all of one at it", () => {
    const lines = (count: number) => "A=1\n".repeat(count)
    expect(problemsIn(lines(RUN_FILE_LIMITS.lines))).toEqual([])
    expect(problemsIn(lines(RUN_FILE_LIMITS.lines + 1))).toEqual([[undefined, "TooManyLines"]])
    expect(parse(lines(RUN_FILE_LIMITS.lines + 1)).written).toEqual({})
  })

  // Linux's execve refuses an environment string past MAX_ARG_STRLEN: 131072 bytes of `NAME=value` and its NUL.
  const MAX_ARG_STRLEN = 128 * 1024

  it("refuses a variable a process cannot take, counting the bytes of NAME=value and its NUL", () => {
    const at = (name: string, value: string) => `${name}=${value}\n`
    // "A=" and the NUL are 3 bytes; "€" is 3 bytes in UTF-8, and one UTF-16 unit.
    const euros = "€".repeat((MAX_ARG_STRLEN - 3 - 2) / 3) + "xx"
    expect(problemsIn(at("A", euros), "RUNBOOK_ENV")).toEqual([])
    expect(problemsIn(at("A", `${euros}x`), "RUNBOOK_ENV")).toEqual([[1, "VariableTooLong"]])
    // "😀" is 4 bytes, and two UTF-16 units.
    const faces = "😀".repeat((MAX_ARG_STRLEN - 3 - 1) / 4) + "x"
    expect(problemsIn(at("A", faces), "RUNBOOK_ENV")).toEqual([])
    expect(problemsIn(at("A", `${faces}x`), "RUNBOOK_ENV")).toEqual([[1, "VariableTooLong"]])
    const name = "A_LONGER_NAME"
    const ascii = "v".repeat(MAX_ARG_STRLEN - name.length - 2)
    expect(problemsIn(at(name, ascii), "RUNBOOK_ENV")).toEqual([])
    expect(problemsIn(at(name, `${ascii}v`), "RUNBOOK_ENV")).toEqual([[1, "VariableTooLong"]])
  })

  it("refuses an output's value past 128 KiB, counting its bytes", () => {
    const value = "€".repeat((128 * 1024 - 2) / 3) + "xx"
    expect(problemsIn(`A=${value}\n`)).toEqual([])
    expect(problemsIn(`A=${value}x\n`)).toEqual([[1, "ValueTooLong"]])
  })

  it("refuses a name or a value past its length, and takes one at it", () => {
    const name = "N".repeat(RUN_FILE_LIMITS.nameLength)
    const value = "v".repeat(RUN_FILE_LIMITS.valueBytes)
    expect(problemsIn(`${name}=${value}\n`)).toEqual([])
    expect(problemsIn(`${name}N=v\nA=${value}v\n`)).toEqual([
      [1, "NameTooLong"],
      [2, "ValueTooLong"],
    ])
  })
})

describe("the run's error", () => {
  it("names each file and line, and never what a line held", async () => {
    const result = await readFrom({
      [FILES.RUNBOOK_OUTPUT]: "TOKEN=ok\nsecret-line-one\n",
      [FILES.RUNBOOK_ENV]: "bad-secret-name=secret-value\nK<<EOF\nsecret-in-heredoc\n",
    })
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message.split("\n")).toEqual([
      "The script wrote what Runbooks cannot read, so the run failed.",
      "$RUNBOOK_OUTPUT line 2: not NAME=value or NAME<<DELIMITER.",
      "$RUNBOOK_ENV line 1: the name is not a variable name. Use letters, digits and underscores, and don't start with a digit.",
      "$RUNBOOK_ENV line 2: a NAME<<DELIMITER value with no DELIMITER line to end it.",
    ])
    expect(message).not.toContain("secret")
  })

  it("names the first problems and counts the rest", () => {
    const { problems } = parse("x\n".repeat(RUN_FILE_LIMITS.problemsNamed + 3))
    const lines = runFilesFailed(problems).message.split("\n")
    expect(lines).toHaveLength(1 + RUN_FILE_LIMITS.problemsNamed + 1)
    expect(lines.at(-1)).toBe("And 3 more.")
  })

  it("names a variable too large for a process, its size and the limit in bytes, not its value", async () => {
    const result = await readFrom({ [FILES.RUNBOOK_ENV]: `OK=1\nBIG=${"€".repeat(50_000)}\n` })
    const message = Result.isFailure(result) ? result.failure.message : ""
    expect(message).toContain("$RUNBOOK_ENV line 2: BIG is 150005 bytes")
    expect(message).toContain("131072 bytes")
    expect(message).not.toContain("€")
  })
})

describe("the generated files", () => {
  const copyFrom = (files: Record<string, string>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const copied = yield* copyGenerated("/run/files", "/gen")
        const fs = yield* FileSystem
        const gen = yield* fs.walk("/gen").pipe(
          Stream.mapEffect((entry) =>
            Effect.map(fs.readFile(entry.path), (text) => [entry.relativePath, text] as const),
          ),
          Stream.runCollect,
        )
        return { copied, gen: Object.fromEntries(gen) }
      }).pipe(Effect.provideService(FileSystem, testFileSystem(files, ["/run/files"]))),
    )

  it("copies each file, a nested one too, and says which it made and which it replaced", async () => {
    const { copied, gen } = await copyFrom({
      "/run/files/main.tf": "new main",
      "/run/files/modules/vpc/vpc.tf": "vpc",
      "/gen/main.tf": "old main",
      "/gen/kept.tf": "kept",
    })
    expect(copied.links).toEqual([])
    expect([...copied.changes].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "/gen/main.tf", change: "modified" },
      { path: "/gen/modules/vpc/vpc.tf", change: "created" },
    ])
    expect(gen).toEqual({
      "main.tf": "new main",
      "modules/vpc/vpc.tf": "vpc",
      "kept.tf": "kept",
    })
  })

  it("copies nothing and says nothing for a run that left nothing", async () => {
    const { copied, gen } = await copyFrom({ "/gen/kept.tf": "kept" })
    expect(copied).toEqual({ changes: [], truncated: false, links: [] })
    expect(gen).toEqual({ "kept.tf": "kept" })
  })

  it("copies every file and lists the first of them, up to the limit", async () => {
    const files = Object.fromEntries(
      Array.from({ length: LIMITS.maxRunFiles + 1 }, (_, i) => [`/run/files/${i}.txt`, `${i}`]),
    )
    const { copied, gen } = await copyFrom(files)
    expect(copied.changes).toHaveLength(LIMITS.maxRunFiles)
    expect(copied.truncated).toBe(true)
    expect(Object.keys(gen)).toHaveLength(LIMITS.maxRunFiles + 1)
  })

  // A link in a cloned repository could lead a copied file into its `.git`, as config or as a hook git runs.
  it("refuses a file that a link in the generated folder leads into a repository's .git, and one named into a .git, copying neither", async () => {
    for (const [written, links] of [
      ["repo/x/config", { "/gen/repo/x": "/gen/repo/.git" }],
      ["new/.git/hooks/post-commit", {}],
      // A link to a hook that isn't there yet: hooks don't exist by default.
      ["repo/main.tf", { "/gen/repo/main.tf": "/gen/repo/.git/hooks/pre-commit" }],
    ] as const) {
      const files: Record<string, string> = {
        [`/run/files/${written}`]: "planted",
        "/gen/repo/.git/config": "[core]",
      }
      const fs = Layer.succeed(FileSystem, testFileSystem(files, ["/gen/repo/.git"], links))
      const failed = await Effect.runPromise(
        Effect.flip(copyGenerated("/run/files", "/gen")).pipe(Effect.provide(fs)),
      )
      expect(failed.failure.message).toBe(
        `Runbooks did not copy ${written} from $GENERATED_FILES: it would be written into .git, which git reads as a repository's own folder.`,
      )
      expect(failed.copied.changes).toEqual([])
      expect(Object.keys(files).filter((at) => at.startsWith("/gen/"))).toEqual([
        "/gen/repo/.git/config",
      ])
      expect(files["/gen/repo/.git/config"]).toBe("[core]")
    }
  })

  it("names a file it did not copy as a path is quoted: marked, and cut at 1,024 characters", async () => {
    const folders: ReadonlyArray<readonly [string, (rest: string) => string]> = [
      ["new\u202E", (rest) => `new<U+202E>${rest}`],
      ["d".repeat(2_000), () => `${"d".repeat(1_024)}…`],
    ]
    for (const [folder, quoted] of folders) {
      const refused = async (written: string, patch: Partial<typeof FileSystem.Service> = {}) => {
        const files = { [`/run/files/${written}`]: "planted" }
        const fs = Layer.succeed(FileSystem, { ...testFileSystem(files), ...patch })
        const failed = await Effect.runPromise(
          Effect.flip(copyGenerated("/run/files", "/gen")).pipe(Effect.provide(fs)),
        )
        return failed.failure.message
      }
      expect(
        await refused(`${folder}/x.txt`, { isContainedInReal: () => Effect.succeed(false) }),
      ).toBe(
        `Runbooks did not copy ${quoted("/x.txt")} from $GENERATED_FILES: its place in the generated folder leads outside it.`,
      )
      expect(await refused(`${folder}/.git/hooks/post-commit`)).toBe(
        `Runbooks did not copy ${quoted("/.git/hooks/post-commit")} from $GENERATED_FILES: it would be written into .git, which git reads as a repository's own folder.`,
      )
      expect(
        await refused(`${folder}/x.txt`, {
          canonicalPath: (path: string) =>
            Effect.fail(new FileReadError({ path, cause: "too many symbolic links" })),
        }),
      ).toBe(
        `Runbooks did not copy ${quoted("/x.txt")} from $GENERATED_FILES: it could not follow the symbolic links in its place in the generated folder.`,
      )
      expect(
        await refused(`${folder}/x.txt`, {
          copyFile: (_from: string, to: string) =>
            Effect.fail(new FileWriteError({ path: to, cause: "no space left" })),
        }),
      ).toBe(
        `Runbooks could not copy ${quoted("/x.txt")} from $GENERATED_FILES into the generated folder.`,
      )
    }
  })

  it("refuses a folder named into a .git, making none", async () => {
    const base = testFileSystem({}, ["/run/files/new/.git/hooks"])
    const made: string[] = []
    const fs = Layer.succeed(FileSystem, {
      ...base,
      walk: () =>
        Stream.make({
          path: "/run/files/new/.git/hooks",
          relativePath: "new/.git/hooks",
          isFile: false,
          isDirectory: true,
          size: 0,
        }),
      mkdir: (at, options) => {
        made.push(at)
        return base.mkdir(at, options)
      },
    })
    const failed = await Effect.runPromise(
      Effect.flip(copyGenerated("/run/files", "/gen")).pipe(Effect.provide(fs)),
    )
    expect(failed.failure.message).toContain("it would be written into .git")
    expect(made.filter((at) => at.includes(".git"))).toEqual([])
  })

  it("fails a copy that stops part way with what it had copied, which stays copied", async () => {
    const files: Record<string, string> = { "/run/files/a.txt": "a", "/run/files/b.txt": "b" }
    const base = testFileSystem(files)
    const full = Layer.succeed(FileSystem, {
      ...base,
      copyFile: (src: string, dest: string) =>
        dest.endsWith("/b.txt")
          ? Effect.fail(new FileWriteError({ path: dest, cause: "no space left" }))
          : base.copyFile(src, dest),
    })
    const failed = await Effect.runPromise(
      Effect.flip(copyGenerated("/run/files", "/gen")).pipe(Effect.provide(full)),
    )
    expect(failed.failure.message).toBe(
      "Runbooks could not copy b.txt from $GENERATED_FILES into the generated folder.",
    )
    expect(failed.copied.changes).toEqual([{ path: "/gen/a.txt", change: "created" }])
    expect(files["/gen/a.txt"]).toBe("a")
  })
})

const blockId = Schema.decodeSync(BlockId)

const templating = defineTask({
  name: "Templating",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({}),
  children: { kind: "none" },
  references: {},
  effects: ["files"],
  outputs: () => ({}),
  paths: () => ({ output: { root: "generated" as const, path: "." } }),
  renderOutput: (_p, reads, into) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem
      const main = Option.fromUndefinedOr(reads.values.get("main"))
      const file = JSON.stringify(Redacted.value(Option.getOrThrow(main))).slice(1, -1)
      yield* Effect.orDie(fs.writeFile(`${into}/${file}`, `rendered ${file}\n`))
    }),
  run: (_p, { rendered, paths }) =>
    rendered === undefined
      ? Stream.empty
      : writeRendered(rendered, paths.output, {
          root: "generated",
          noun: "file",
          renderer: "the template",
          shown: (path) => path,
        }),
  instruction: () => [],
})

const TEMPLATE_RUNBOOK = [
  '<Form id="cfg">\n```yaml\n- name: main\n  type: string\n  default: app\n```\n</Form>',
  '<Templating id="gen" inputsId={["cfg"]} />',
].join("\n\n")

const asOnDisk = (inner: FileSystemShape): FileSystemShape => ({
  ...inner,
  mkdir: (at, options) =>
    Effect.forEach(
      at.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/")),
      (part) =>
        inner.stat(part).pipe(
          Effect.option,
          Effect.flatMap((found) =>
            Option.isSome(found) && found.value.isFile
              ? Effect.fail(new FileWriteError({ path: at, cause: "a file is in the way" }))
              : Effect.void,
          ),
        ),
    ).pipe(Effect.andThen(inner.mkdir(at, options))),
})

/** Runs the template as `first`, lets `meanwhile` at that file, then runs it as `then`. */
const templatedTwice = (
  first: "app" | "app/main.tf",
  then: "app" | "app/main.tf",
  meanwhile: (file: string) => Effect.Effect<unknown, unknown, FileSystem>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const engine = yield* Engine
      const fs = yield* FileSystem
      const opened = yield* engine.openSession({ path: "/rb/runbook.mdx" })
      if (opened._tag !== "Opened") return yield* Effect.die(opened.errors)
      const { session, trust } = opened.session
      yield* engine.trustSession({ session, hash: trust.hash })
      const target = (block: string) => ({ session, block: blockId(block) })
      const run = (block: string) => Effect.andThen(engine.runBlock(target(block)), settle)
      const generated = `/work/${session}/generated`
      yield* settle
      yield* run("cfg")
      const give = (main: string) =>
        Effect.gen(function* () {
          yield* engine.setValues({ ...target("cfg"), values: { main } })
          yield* settle
          yield* run("gen")
        })
      yield* give(first)
      yield* meanwhile(`${generated}/${first}`)
      yield* give(then)
      const read = (file: string) => Effect.option(fs.readFile(`${generated}/${file}`))
      return {
        status: asTask(yield* engine.getBlock(target("gen"))).status,
        app: Option.getOrUndefined(yield* read("app")),
        main: Option.getOrUndefined(yield* read("app/main.tf")),
      }
    }).pipe(
      Effect.provide(
        Engine.layer({
          registry: { ...TOY_REGISTRY, Templating: templating },
          appVersion: "0.31.0",
          workingFolders: "/work",
          stateFolders: "/state",
          processEnvironment: {},
        }),
      ),
      Effect.provide(testCredentialProviders({}, [])),
      Effect.provide(testSettingsStore()),
      Effect.provide(makeTestBoilerplate()),
      Effect.provide(makeTestGitClient()),
      Effect.provide(testSessionStore()),
      Effect.provide(
        Layer.succeed(
          FileSystem,
          asOnDisk(testFileSystem({ "/rb/runbook.mdx": TEMPLATE_RUNBOOK }, ["/rb"])),
        ),
      ),
      Effect.provideService(Caller, { origin: "person" }),
      Effect.provide(TestClock.layer()),
    ),
  )

const mine = (file: string) => Effect.flatMap(FileSystem, (fs) => fs.writeFile(file, "mine\n"))

describe("a template that turns a file into a folder", () => {
  it("removes the file the earlier run wrote and writes the file in the folder", async () => {
    const got = await templatedTwice("app", "app/main.tf", () => Effect.void)
    expect(got.status).toMatchObject({ _tag: "Done", outcome: "success" })
    expect(got.main).toBe("rendered app/main.tf\n")
  })

  it("keeps the file a person changed since, writes nothing and fails the run naming it", async () => {
    const got = await templatedTwice("app", "app/main.tf", mine)
    expect(got.app).toBe("mine\n")
    expect(got.main).toBeUndefined()
    expect(inspect(got.status, { depth: 9 })).toContain(
      "Runbooks could not write app/main.tf: app is a file.",
    )
  })
})

describe("a template that turns a folder into a file", () => {
  it("keeps a file in the folder that a person changed since, writes nothing and fails the run naming the folder", async () => {
    const got = await templatedTwice("app/main.tf", "app", mine)
    expect(got.main).toBe("mine\n")
    expect(got.app).toBeUndefined()
    expect(inspect(got.status, { depth: 9 })).toContain(
      "Runbooks could not write app: app is a folder.",
    )
  })
})
