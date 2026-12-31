import { describe, expect, it, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { Array as Arr, Effect, Schema, Stream } from "effect"
import { RE2JS } from "re2js"
import { ONLY_MARKS_DONE, defineTask, RunbookPath } from "@runbooks/blocks-core/contract"
import { goRegexRule } from "../domain/boilerplate/goRegex.ts"
import { FileNotFoundError, FileReadError } from "../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { errorsOf } from "../test-utils/blockNode.ts"
import { recordFileSystem, type ServiceCall } from "../test-utils/ServiceCalls.ts"
import { makeTestFileSystem, testFileSystem } from "../test-utils/TestFileSystem.ts"
import { TOY_REGISTRY } from "../test-utils/toyRegistry.ts"
import { configErrors } from "../test-utils/configErrors.ts"
import type { ParseResult, RunbookDocument } from "./document.ts"
import { type FileFact, fileHash } from "./files.ts"
import { loadRunbook } from "./load.ts"
import { parseRunbook } from "./parse.ts"

const RUNBOOK = "/rb/runbook.mdx"
const CAP = 256 * 1024

const load = (
  files: Record<string, string>,
  dirs: ReadonlyArray<string> = [],
  realpaths: Readonly<Record<string, string>> = {},
): Promise<ParseResult> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      for (const dir of ["/rb", ...dirs]) yield* fs.mkdir(dir)
      const linked = {
        ...fs,
        realpath: (path: string) =>
          realpaths[path] === undefined ? fs.realpath(path) : Effect.succeed(realpaths[path]),
      }
      return yield* loadRunbook(RUNBOOK, TOY_REGISTRY, { appVersion: "0.31.0" }).pipe(
        Effect.provideService(FileSystem, linked),
      )
    }).pipe(Effect.provide(makeTestFileSystem(files))),
  )

const loaded = async (...args: Parameters<typeof load>): Promise<RunbookDocument> => {
  const result = await load(...args)
  if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
  return result.document
}

const refused = async (...args: Parameters<typeof load>) => {
  const result = await load(...args)
  return configErrors(result).map((e) => ({
    code: e.code,
    file: e.location.file,
    line: e.location.span.start.line,
    prop: e.location.prop,
    message: e.message,
  }))
}

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`

const fileHashes = (doc: RunbookDocument) =>
  Object.entries(doc.hash.files).map(([path, hash]) => [path, String(hash)])

describe("loadRunbook", () => {
  it("hashes each file a block names, and the combined hash changes with it", async () => {
    const runbook = '<Run id="a" path="scripts/a.sh" />'
    const before = await loaded({ [RUNBOOK]: runbook, "/rb/scripts/a.sh": "echo hi\n" })
    expect(fileHashes(before)).toEqual([["scripts/a.sh", fileHash(Buffer.from("echo hi\n"))]])
    expect(String(before.hash.runbook)).toBe(sha256(runbook))

    const after = await loaded({ [RUNBOOK]: runbook, "/rb/scripts/a.sh": "echo bye\n" })
    expect(after.hash.runbook).toBe(before.hash.runbook)
    expect(after.hash.combined).not.toBe(before.hash.combined)
  })

  it("orders the files its hash covers by path, whatever order the blocks name them or the system lists a folder", async () => {
    const files = {
      [RUNBOOK]:
        '<Run id="b" path="scripts/b.sh" />\n\n<Run id="t" path="templates" />\n\n<Run id="a" path="scripts/a.sh" />',
      "/rb/scripts/a.sh": "a\n",
      "/rb/scripts/b.sh": "b\n",
      "/rb/templates/one.tf": "1\n",
      "/rb/templates/two.tf": "2\n",
    }
    const hashOf = (reverse: boolean) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem
          for (const dir of ["/rb", "/rb/scripts", "/rb/templates"]) yield* fs.mkdir(dir)
          const listing = {
            ...fs,
            readdirWithTypes: (dir: string) =>
              Effect.map(fs.readdirWithTypes(dir), (entries) =>
                reverse ? [...entries].reverse() : entries,
              ),
          }
          const result = yield* loadRunbook(RUNBOOK, TOY_REGISTRY, { appVersion: "0.31.0" }).pipe(
            Effect.provideService(FileSystem, listing),
          )
          if (result._tag === "Invalid") throw new Error("invalid")
          return result.document.hash
        }).pipe(Effect.provide(makeTestFileSystem(files))),
      )
    const listed = await hashOf(false)
    expect(Object.keys(listed.files)).toEqual(["scripts/a.sh", "scripts/b.sh", "templates"])
    expect(await hashOf(true)).toEqual(listed)
  })

  it("reads each file a block names once, so its hash and its text come from the same bytes", async () => {
    const reads = new Map<string, number>()
    const counted = (path: string) => reads.set(path, (reads.get(path) ?? 0) + 1)
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem
        for (const dir of ["/rb", "/rb/templates"]) yield* fs.mkdir(dir)
        const watching = {
          ...fs,
          readFile: (path: string) => (counted(path), fs.readFile(path)),
          readFileUpTo: (path: string, limit: number) => (
            counted(path),
            fs.readFileUpTo(path, limit)
          ),
          readFileBuffer: (path: string) => (counted(path), fs.readFileBuffer(path)),
          readFileRange: (path: string, start: number, end: number) => (
            counted(path),
            fs.readFileRange(path, start, end)
          ),
        }
        return yield* loadRunbook(RUNBOOK, TOY_REGISTRY, { appVersion: "0.31.0" }).pipe(
          Effect.provideService(FileSystem, watching),
        )
      }).pipe(
        Effect.provide(
          makeTestFileSystem({
            [RUNBOOK]: '<Run id="a" path="scripts/a.sh" />\n\n<Run id="t" path="templates" />',
            "/rb/scripts/a.sh": "echo hi\n",
            "/rb/templates/main.tf": "x\n",
          }),
        ),
      ),
    )
    expect([...reads.keys()].sort()).toEqual([RUNBOOK, "/rb/scripts/a.sh", "/rb/templates/main.tf"])
    expect([...reads.values()]).toEqual([1, 1, 1])
  })

  it("hashes a folder as one entry, and reads the template references in its files", async () => {
    const files = {
      [RUNBOOK]:
        '<Run id="setup" command="make" outputs={["region"]} />\n\n<Run id="plan" path="templates" />',
      "/rb/templates/main.tf": 'provider "aws" {}\nregion = "{{ .outputs.setup.region }}"\n',
      "/rb/templates/modules/vars.tf": "variable x {}\n",
    }
    const doc = await loaded(files, ["/rb/templates", "/rb/templates/modules"])
    expect(Object.keys(doc.hash.files)).toEqual(["templates"])
    expect(doc.edges).toEqual([
      {
        from: 1,
        to: 0,
        source: { _tag: "Output", key: "region", guarded: false },
        file: "/rb/templates/main.tf",
        span: { start: { line: 2, column: 14 }, end: { line: 2, column: 35 } },
      },
    ])
  })

  it("reads the template references in the names of a folder's files, at the start of the file they name", async () => {
    const files = {
      [RUNBOOK]:
        '<Run id="setup" command="make" outputs={["region"]} />\n\n<Run id="plan" path="templates" />',
      "/rb/templates/{{ .outputs.setup.region }}.tf": "plain\n",
    }
    const doc = await loaded(files, ["/rb/templates"])
    expect(doc.edges).toEqual([
      {
        from: 1,
        to: 0,
        source: { _tag: "Output", key: "region", guarded: false },
        file: "/rb/templates/{{ .outputs.setup.region }}.tf",
        span: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
      },
    ])
  })

  it("refuses a reference in a file's name to a block no runbook has, at the file", async () => {
    expect(
      await refused(
        {
          [RUNBOOK]: '<Run id="plan" path="templates" />',
          "/rb/templates/{{ .outputs.setpu.region }}.tf": "plain\n",
        },
        ["/rb/templates"],
      ),
    ).toEqual([
      {
        code: "missingReference",
        file: "/rb/templates/{{ .outputs.setpu.region }}.tf",
        line: 1,
        prop: "path",
        message:
          'templates/{{ .outputs.setpu.region }}.tf, a file <Run id="plan"> names, reads {{ .outputs.setpu.region }}, and no block has the id "setpu".',
      },
    ])
  })

  it("keeps the text of the files each block names, a folder's under its path, for its form", async () => {
    const files = {
      [RUNBOOK]:
        '<Run id="a" path="a.sh" />\n\n<Note>Hi</Note>\n\n<Run id="plan" path="templates" />',
      "/rb/a.sh": "echo hi\n",
      "/rb/templates/main.tf": 'provider "aws" {}\n',
      "/rb/templates/modules/vars.tf": "variable x {}\n",
    }
    const result = await load(files, ["/rb/templates", "/rb/templates/modules"])
    if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
    expect(result.texts).toEqual(
      new Map([
        [0, new Map([["a.sh", "echo hi\n"]])],
        [
          2,
          new Map([
            ["templates/main.tf", 'provider "aws" {}\n'],
            ["templates/modules/vars.tf", "variable x {}\n"],
          ]),
        ],
      ]),
    )
  })

  it("reports a template reference in a file at its line in that file, after the runbook's errors", async () => {
    expect(
      await refused({
        [RUNBOOK]:
          '<Run id="ship" path="scripts/ship.sh" />\n\n<Run id="other" command="ls" dependsOn={["nowhere"]} />',
        "/rb/scripts/ship.sh": "#!/bin/bash\ncp {{ .outputs.biuld.path }} out\n",
      }),
    ).toEqual([
      {
        code: "missingReference",
        file: RUNBOOK,
        line: 3,
        prop: "dependsOn",
        message: '`dependsOn` on <Run id="other"> names "nowhere", and no block has that id.',
      },
      {
        code: "missingReference",
        file: "/rb/scripts/ship.sh",
        line: 2,
        prop: "path",
        message:
          'scripts/ship.sh, a file <Run id="ship"> names, reads {{ .outputs.biuld.path }}, and no block has the id "biuld".',
      },
    ])
  })

  it("quotes the name of the file a template reference is in as a path is quoted: marked, and cut at 1,024 characters", async () => {
    const long = `scripts/${"n".repeat(2_000)}.sh`
    for (const [file, quoted] of [
      ["scripts/ship\u202E.sh", "scripts/ship<U+202E>.sh"],
      ["scripts/a\nb.sh", "scripts/a<U+000A>b.sh"],
      [long, `scripts/${"n".repeat(1_024 - "scripts/".length)}…`],
    ] as const) {
      const [error] = await refused({
        [RUNBOOK]: `<Run id="ship" path="${file}" />`,
        [`/rb/${file}`]: "#!/bin/bash\ncp {{ .outputs.biuld.path }} out\n",
      })
      const start = `${quoted}, a file <Run id="ship"> names, reads`
      expect(error?.message.slice(0, start.length)).toBe(start)
    }
  })

  it("stops only the block whose file doesn't exist; the runbook opens", async () => {
    const result = await load({
      [RUNBOOK]:
        '<Run id="missing" path="scripts/missing.sh" />\n\n<Run id="working" path="scripts/ok.sh" />',
      "/rb/scripts/ok.sh": "echo ok\n",
    })
    if (result._tag === "Invalid") throw new Error("refused")
    expect(
      result.document.blocks.map((b) => [b.idAsWritten, errorsOf(b).map((e) => e.code)]),
    ).toEqual([
      ["missing", ["badFile"]],
      ["working", []],
    ])
    expect(fileHashes(result.document)).toEqual([
      ["scripts/ok.sh", fileHash(Buffer.from("echo ok\n"))],
    ])
  })

  it("refuses a file that doesn't exist, at the prop that names it", async () => {
    expect(await refused({ [RUNBOOK]: '<Run id="a" path="scripts/missing.sh" />' })).toEqual([
      {
        code: "badFile",
        file: RUNBOOK,
        line: 1,
        prop: "path",
        message:
          "`path` on <Run id=\"a\"> names scripts/missing.sh, which doesn't exist. The path is relative to the runbook's folder.",
      },
    ])
  })

  it("quotes a path it can't find cut, each control or invisible character named", async () => {
    const odd = await refused({ [RUNBOOK]: '<Run id="a" path="scripts/mi\u202Ess\u200Bing.sh" />' })
    const long = await refused({ [RUNBOOK]: `<Run id="a" path="${"x".repeat(200_000)}" />` })
    expect([...odd, ...long].map(({ message }) => message)).toEqual([
      "`path` on <Run id=\"a\"> names scripts/mi<U+202E>ss<U+200B>ing.sh, which doesn't exist. The path is relative to the runbook's folder.",
      `\`path\` on <Run id="a"> names ${"x".repeat(1_024)}…, which doesn't exist. The path is relative to the runbook's folder.`,
    ])
  })

  it.each([
    ["a parent folder", "../secret.sh"],
    ["an absolute path", "/etc/passwd"],
    ["a symbolic link", "scripts/link.sh"],
  ])("refuses a file outside the runbook's folder, through %s", async (_, path) => {
    const found = await refused(
      {
        [RUNBOOK]: `<Run id="a" path="${path}" />`,
        "/secret.sh": "x",
        "/etc/passwd": "x",
        "/rb/scripts/link.sh": "x",
      },
      [],
      { "/rb/scripts/link.sh": "/elsewhere/link.sh" },
    )
    expect(found).toEqual([
      {
        code: "badFile",
        file: RUNBOOK,
        line: 1,
        prop: "path",
        message: `\`path\` on <Run id="a"> names ${path}, which is outside the runbook's folder. A block can only name files in its runbook's folder.`,
      },
    ])
  })

  it("refuses a script file in a folder git reads as a repository's own", async () => {
    const found = await refused({
      [RUNBOOK]: '<Run id="a" path=".git/hooks/pre-commit" />',
      "/rb/.git/hooks/pre-commit": "x",
    })
    expect(found.map(({ message }) => message)).toEqual([
      "`path` on <Run id=\"a\"> names .git/hooks/pre-commit, which is in a folder git reads as a repository's own (.git). A block can't name a file or folder there.",
    ])
  })

  it("refuses a runbook file over 256 KiB at its first line, naming its size and the cap, before reading a file its blocks name", async () => {
    const block = '<Run id="a" path="a.sh" />\n\n'
    const over = `${block}${"a".repeat(CAP + 1 - block.length)}`
    const result = await load({ [RUNBOOK]: over })
    expect(result).toMatchObject({ _tag: "Invalid", warnings: [] })
    expect(await refused({ [RUNBOOK]: over })).toEqual([
      expect.objectContaining({ code: "tooLarge", file: RUNBOOK, line: 1, prop: undefined }),
    ])
    const [error] = configErrors(result)
    expect(error?.message).toContain(`${CAP + 1} bytes`)
    expect(error?.message).toContain(`${CAP} bytes (256 KiB)`)
    expect(error?.expected).toBe(`at most ${CAP} bytes`)
  })

  it("counts the cap in bytes, not characters, and takes a runbook file of exactly 256 KiB", async () => {
    const wide = "é".repeat(CAP / 2 + 1)
    expect((await refused({ [RUNBOOK]: wide })).map((e) => e.code)).toEqual(["tooLarge"])
    expect((await refused({ [RUNBOOK]: wide })).map((e) => e.message)).toEqual([
      expect.stringContaining(`${CAP + 2} bytes`),
    ])
    const heading = "# Big\n\n"
    const full = await loaded({ [RUNBOOK]: `${heading}${"a".repeat(CAP - heading.length)}` })
    expect(String(full.hash.runbook)).toBe(sha256(`${heading}${"a".repeat(CAP - heading.length)}`))
  })

  const openedAs = async (file: string, text: string) => {
    const calls: ServiceCall[] = []
    const fs = recordFileSystem(testFileSystem({ [file]: text, "/rb/a.sh": "echo hi\n" }), calls)
    const result = await Effect.runPromise(
      loadRunbook(file, TOY_REGISTRY, { appVersion: "0.31.0" }).pipe(
        Effect.provideService(FileSystem, fs),
      ),
    )
    return { result, touched: new Set(calls.map(({ args: [path] }) => path)) }
  }

  it.each([
    "/rb/runbook.mdx",
    "/rb/notes.md",
    "/rb/UP.MD",
    "/rb/x.MdX",
    "/rb/notes.txt.mdx",
    "/rb/..md",
    "C:\\rb\\runbook.mdx",
  ])("opens %j, a .mdx or .md file", async (file) => {
    expect((await openedAs(file, "# Hi\n")).result._tag).toBe("Parsed")
  })

  it.each([
    "/rb/notes.txt",
    "/rb/runbook",
    "/rb/mdx",
    "/rb/.md",
    "/rb/.MDX",
    "/rb/a.mdx.txt",
    "/rb/a.mdxx",
    "/rb/a.mdx.",
    "/rb/a.mdx ",
    "/rb.mdx/notes",
    "C:\\rb.mdx\\notes",
    "C:\\rb\\.mdx",
  ])("refuses %j, which isn't a runbook, before parsing it", async (file) => {
    const { result } = await openedAs(file, "<Nope />\n")
    expect(result).toMatchObject({ _tag: "Invalid", warnings: [] })
    expect(configErrors(result)).toEqual([
      expect.objectContaining({
        code: "notARunbook",
        message:
          "This isn't a runbook. A runbook is a .mdx or .md file, or a folder that has a runbook.mdx.",
        location: { file, span: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } } },
      }),
    ])
  })

  it("reads no file that a file which isn't a runbook names", async () => {
    const text = '<Run id="a" path="a.sh" />\n'
    expect((await openedAs(RUNBOOK, text)).touched).toContain("/rb/a.sh")
    expect((await openedAs("/rb/notes.txt", text)).touched).toEqual(new Set(["/rb/notes.txt"]))
  })

  it("says that a file isn't a runbook, not that it is too large", async () => {
    const { result } = await openedAs("/rb/notes.txt", "a".repeat(CAP + 1))
    expect(configErrors(result).map(({ code }) => code)).toEqual(["notARunbook"])
  })

  it.each([RUNBOOK, "/rb/notes.txt", "/rb/docs"])(
    "fails when %j can't be read, whatever its name",
    async (file) => {
      const failureOn = (fs: FileSystemShape) =>
        Effect.runPromise(
          loadRunbook(file, TOY_REGISTRY, { appVersion: "0.31.0" }).pipe(
            Effect.flip,
            Effect.provideService(FileSystem, fs),
          ),
        )
      expect(await failureOn(testFileSystem())).toBeInstanceOf(FileNotFoundError)

      const isAFolder = new FileReadError({ path: file, cause: new Error("EISDIR") })
      const folder = { ...testFileSystem(), readFileUpTo: () => Effect.fail(isAFolder) }
      expect(await failureOn(folder)).toBe(isAFolder)
    },
  )
})

describe("the runbook's folder, read for its scripts' copy", () => {
  const loadIn = async (
    runbook: string,
    files: Record<string, string>,
    links: Readonly<Record<string, string>> = {},
    homeFolders: ReadonlyArray<string> = [],
  ) => {
    const calls: ServiceCall[] = []
    const fs = recordFileSystem(
      testFileSystem(
        { [RUNBOOK]: runbook, ...files },
        ["/", "/home", "/home/someone", "/rb"],
        links,
      ),
      calls,
    )
    const result = await Effect.runPromise(
      loadRunbook(RUNBOOK, TOY_REGISTRY, { appVersion: "0.31.0", homeFolders }).pipe(
        Effect.provideService(FileSystem, fs),
      ),
    )
    if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
    return {
      result,
      calls,
      warnings: result.document.warnings.map((w) => ({
        code: w.code,
        file: w.location.file,
        line: w.location.span.start.line,
        message: w.message,
      })),
    }
  }

  it("is read only when a block runs a script, a task that runs none not enough, and then holds each file", async () => {
    const plain = await loadIn('<Note title="hi" />\n\n<Run id="a" command="echo hi" />\n', {
      "/rb/lib.sh": "lib",
    })
    expect(plain.result.runbookFolder).toBeUndefined()
    expect(plain.calls.filter((call) => call.method === "readdirWithTypes")).toEqual([])
    const scripted = await loadIn('<Script id="a" command="echo hi" />\n', { "/rb/lib.sh": "lib" })
    expect(scripted.result.runbookFolder).toMatchObject({ _tag: "Read", leftOut: [] })
    const read = scripted.result.runbookFolder
    expect(read?._tag === "Read" ? [...read.files.keys()].sort() : []).toEqual([
      "lib.sh",
      "runbook.mdx",
    ])
    expect(scripted.warnings).toEqual([])
  })

  it("is not read for a block that could run a script but whose props give none, so a link in the folder warns of nothing", async () => {
    const { result, calls, warnings } = await loadIn(
      '<Script id="a" />\n',
      { "/rb/lib.sh": "lib" },
      { "/rb/link.sh": "/rb/lib.sh" },
    )
    expect(result.runbookFolder).toBeUndefined()
    expect(calls.filter((call) => call.method === "readdirWithTypes")).toEqual([])
    expect(warnings).toEqual([])
  })

  it("warns at the runbook's first line of each path it leaves out, and still opens the runbook", async () => {
    const { warnings } = await loadIn(
      '\n\n<Script id="a" command=\'cat "$RUNBOOK_SOURCE_FILES/lib.sh"\' />\n',
      { "/rb/lib.sh": "lib" },
      { "/rb/link.sh": "/rb/lib.sh" },
    )
    expect(warnings).toEqual([
      {
        code: "notCopied",
        file: RUNBOOK,
        line: 1,
        message: expect.stringContaining("link.sh"),
      },
    ])
  })

  it("warns of what the copy leaves out only for a script that names $RUNBOOK_SOURCE_FILES or a block's script file, and copies the folder the same either way", async () => {
    const warned = async (...blocks: ReadonlyArray<string>) => {
      const { result, warnings } = await loadIn(
        blocks.join("\n\n"),
        { "/rb/lib.sh": "lib", "/rb/run.sh": "echo hi\n" },
        { "/rb/link.sh": "/rb/lib.sh" },
      )
      expect(result.runbookFolder).toMatchObject({
        _tag: "Read",
        leftOut: [{ path: "link.sh", why: "link" }],
      })
      return warnings.map(({ code, message }) => ({ code, namesLink: message.includes("link.sh") }))
    }
    const LEFT_OUT = [{ code: "notCopied", namesLink: true } as const]
    expect(await warned('<Script id="a" command="echo hi" />')).toEqual([])
    expect(await warned('<Script id="a" command="cat lib.sh RUNBOOK_SOURCE" />')).toEqual([])
    expect(
      await warned('<Script id="a" command=\'cat "$RUNBOOK_SOURCE_FILES/lib.sh"\' />'),
    ).toEqual(LEFT_OUT)
    expect(await warned('<Script id="a" command="cat ${RUNBOOK_SOURCE_FILES}/lib.sh" />')).toEqual(
      LEFT_OUT,
    )
    expect(await warned('<Script id="a" path="run.sh" />')).toEqual(LEFT_OUT)
    expect(
      await warned('<Script id="a" command="echo hi" />', '<Script id="b" path="run.sh" />'),
    ).toEqual(LEFT_OUT)
  })

  it("warns that a folder over its limits gets no copy, for a script that names neither $RUNBOOK_SOURCE_FILES nor a file", async () => {
    const { result, warnings } = await loadIn(
      '<Script id="a" command="echo hi" />\n',
      Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`/rb/many/f${i}`, ""])),
    )
    expect(result.runbookFolder).toMatchObject({ _tag: "OverLimit", limit: "entries" })
    expect(warnings.map(({ code, message }) => [code, message.includes("2,000")])).toEqual([
      ["notCopied", true],
    ])
  })

  it("warns that a runbook in the home folder gets no copy, and holds none", async () => {
    const { result, warnings, calls } = await loadIn(
      '<Script id="a" command="echo hi" />\n',
      {},
      { "/home/someone": "/rb" },
      ["/home/someone"],
    )
    expect(result.runbookFolder).toEqual({ _tag: "NotWalked", why: "home" })
    expect(warnings.map(({ code, line }) => ({ code, line }))).toEqual([
      { code: "notCopied", line: 1 },
    ])
    expect(warnings[0]?.message).toContain("your home folder")
    expect(calls.filter((call) => call.method === "readdirWithTypes")).toEqual([])
  })
})

describe("parseRunbook, given a path the loader could not use", () => {
  const toPath = Schema.decodeSync(RunbookPath)
  const deep = `templates/${Array.from({ length: 17 }, (_, i) => `d${i + 1}`).join("/")}`

  it.each<[string, string, FileFact, ReadonlyArray<string>]>([
    [
      "a symbolic link in the folder",
      "templates",
      { _tag: "NotAFile", path: "templates/link.tf" },
      ["names templates, and templates/link.tf in it is neither a file nor a folder"],
    ],
    [
      "a named pipe",
      "scripts/pipe",
      { _tag: "NotAFile", path: "scripts/pipe" },
      ["names scripts/pipe, which is neither a file nor a folder"],
    ],
    [
      "a file it can't read",
      "scripts/a.sh",
      { _tag: "Unreadable", path: "scripts/a.sh" },
      ["names scripts/a.sh, which can't be read"],
    ],
    [
      "a file in the folder it can't read",
      "templates",
      { _tag: "Unreadable", path: "templates/secret.tf" },
      ["templates/secret.tf in it can't be read"],
    ],
    [
      "a file over the byte limit",
      "scripts/big.sh",
      { _tag: "OverLimit", limit: "fileBytes", path: "scripts/big.sh" },
      ["names scripts/big.sh, which is over 1 MiB", "at most 1 MiB"],
    ],
    [
      "a file in the folder over the byte limit",
      "templates",
      { _tag: "OverLimit", limit: "fileBytes", path: "templates/big.bin" },
      ["templates/big.bin in it is over 1 MiB"],
    ],
    [
      "a folder over the byte limit",
      "templates",
      { _tag: "OverLimit", limit: "folderBytes", path: "templates" },
      ["names templates, which holds over 8 MiB of files", "at most 8 MiB"],
    ],
    [
      "a folder over the file limit",
      "templates",
      { _tag: "OverLimit", limit: "entries", path: "templates" },
      ["names templates, which holds over 2000 files and folders", "at most 2000"],
    ],
    [
      "a folder nested too deep",
      "templates",
      { _tag: "OverLimit", limit: "depth", path: deep },
      [`${deep} in it is over 16 folders deep`, "at most 16 deep"],
    ],
  ])("stops the block at the prop that names %s, hashing none of it", (_, path, fact, parts) => {
    const result = parseRunbook(
      `<Run id="a" path="${path}" />`,
      TOY_REGISTRY,
      { file: "runbook.mdx", appVersion: "0.31.0" },
      new Map([[toPath(path), fact]]),
    )
    if (result._tag === "Invalid") throw new Error("refused")
    const errors = errorsOf(result.document.blocks[0])
    expect(errors.map((e) => [e.code, e.location.prop])).toEqual([["badFile", "path"]])
    for (const part of parts) expect(errors[0]?.message).toContain(part)
    expect(fileHashes(result.document)).toEqual([])
    expect(result.texts).toEqual(new Map())
  })
})

describe("parseRunbook without the files", () => {
  it("stops a block that names a file, so no block runs a file the hash leaves out", () => {
    const result = parseRunbook('<Run id="a" path="a.sh" />', TOY_REGISTRY, {
      file: "runbook.mdx",
      appVersion: "0.31.0",
    })
    if (result._tag === "Invalid") throw new Error("refused")
    expect(errorsOf(result.document.blocks[0]).map((e) => e.message)).toEqual([
      '`path` on <Run id="a"> names a.sh, which was not read. Load the runbook with loadRunbook, which reads the files its blocks name.',
    ])
    expect(fileHashes(result.document)).toEqual([])
  })
})

const asRunbookPath = Schema.decodeSync(RunbookPath)
const toyRun = TOY_REGISTRY.Run
if (toyRun === undefined || !("class" in toyRun) || toyRun.class !== "task")
  throw new Error("no toy Run")

const BUNDLE_REGISTRY = {
  ...TOY_REGISTRY,
  Bundle: {
    ...toyRun,
    name: "Bundle",
    runbookFilesFrom: (_p: unknown, texts: ReadonlyMap<string, string>) =>
      [...texts]
        .filter(([file]) => file === "list" || file.endsWith("/list"))
        .flatMap(([, text]) => text.split("\n").filter((line) => line !== ""))
        .map((line) => asRunbookPath(line)),
  },
}

const loadBundle = (
  files: Record<string, string>,
  realpaths: Readonly<Record<string, string>> = {},
): Promise<ParseResult> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      for (const file of ["/rb/x", ...Object.keys(files)])
        yield* fs.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true })
      const linked = {
        ...fs,
        realpath: (path: string) =>
          realpaths[path] === undefined ? fs.realpath(path) : Effect.succeed(realpaths[path]),
      }
      return yield* loadRunbook(RUNBOOK, BUNDLE_REGISTRY, { appVersion: "0.31.0" }).pipe(
        Effect.provideService(FileSystem, linked),
      )
    }).pipe(
      Effect.provide(makeTestFileSystem({ [RUNBOOK]: '<Bundle id="b" path="main" />', ...files })),
    ),
  )

describe("a block whose files name further files", () => {
  it("reads, hashes and gives its run each further folder they name, round after round, each once", async () => {
    const result = await loadBundle({
      "/rb/main/list": "shared\n",
      "/rb/main/a.txt": "a",
      "/rb/shared/list": "main\ndeep\n",
      "/rb/shared/b.txt": "{{ .outputs.b.x }}",
      "/rb/deep/c.txt": "c",
      "/rb/unnamed/d.txt": "d",
    })
    if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
    const [node] = result.document.blocks
    expect(errorsOf(node).map((e) => e.message)).toEqual([
      '<Bundle id="b"> doesn\'t declare `x`, which other blocks read. It declares no outputs.',
    ])
    expect(node?.files.map(String)).toEqual(["main", "shared", "deep"])
    expect(Object.keys(result.document.hash.files)).toEqual(["deep", "main", "shared"])
    expect([...(result.texts.get(0)?.keys() ?? [])]).toEqual([
      "main/a.txt",
      "main/list",
      "shared/b.txt",
      "shared/list",
      "deep/c.txt",
    ])
  })

  it("is asked at most 16 times, so a chain of further folders stops", async () => {
    const chain = Object.fromEntries(
      Array.from({ length: 20 }, (_, n) => [`/rb/d${n + 1}/list`, `d${n + 2}\n`]),
    )
    const result = await loadBundle({ "/rb/main/list": "d1\n", ...chain })
    if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
    expect(result.document.blocks[0]?.files.map(String)).toEqual([
      "main",
      ...Array.from({ length: 16 }, (_, n) => `d${n + 1}`),
    ])
  })

  it("refuses a further path outside the runbook's folder, in .git as written or through a link, or missing, at the block", async () => {
    const result = await loadBundle(
      {
        "/rb/main/list": "../outside\n.git/hooks\nhooks\ngone\n",
        "/outside/x.txt": "x",
        "/rb/.git/hooks/pre-commit": "x",
        "/rb/hooks/pre-commit": "x",
      },
      { "/rb/hooks": "/rb/.git/hooks" },
    )
    if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
    expect(errorsOf(result.document.blocks[0]).map((e) => [e.code, e.message])).toEqual([
      [
        "badFile",
        "<Bundle id=\"b\"> names ../outside, which is outside the runbook's folder. A block can only name files in its runbook's folder.",
      ],
      [
        "badFile",
        "<Bundle id=\"b\"> names .git/hooks, which is in a folder git reads as a repository's own (.git). A block can't name a file or folder there.",
      ],
      [
        "badFile",
        "<Bundle id=\"b\"> names hooks, which is in a folder git reads as a repository's own (.git). A block can't name a file or folder there.",
      ],
      [
        "badFile",
        "<Bundle id=\"b\"> names gone, which doesn't exist. The path is relative to the runbook's folder.",
      ],
    ])
    expect(Object.keys(result.document.hash.files)).toEqual(["main"])
  })

  it("is asked again when a session parses with the files it holds, naming the same", async () => {
    const first = await loadBundle({ "/rb/main/list": "shared\n", "/rb/shared/b.txt": "b" })
    if (first._tag === "Invalid") throw new Error("refused")
    const again = parseRunbook(
      first.source,
      BUNDLE_REGISTRY,
      { file: RUNBOOK, appVersion: "0.31.0" },
      first.files,
    )
    if (again._tag === "Invalid") throw new Error("refused")
    expect(again.document.blocks[0]?.files.map(String)).toEqual(["main", "shared"])
    expect(again.document.hash).toEqual(first.document.hash)
  })
})

const PathsProps = Schema.Struct({
  path: Schema.optionalKey(RunbookPath),
  script: Schema.optionalKey(RunbookPath),
})
type PathsProps = typeof PathsProps.Type

const pathsToy = (
  name: string,
  named: (p: PathsProps) => ReadonlyArray<RunbookPath>,
  runs: (p: PathsProps) => ReadonlyArray<RunbookPath>,
) =>
  defineTask({
    name,
    since: "0.1.0",
    class: "task",
    props: PathsProps,
    children: { kind: "none" },
    references: {},
    runbookFiles: named,
    scripts: {
      sources: (p) => {
        const files = runs(p).map((path) => ({ _tag: "File", path }) as const)
        return Arr.isReadonlyArrayNonEmpty(files) ? files : ONLY_MARKS_DONE
      },
    },
    effects: ["process"],
    outputs: () => ({}),
    run: () => Stream.empty,
    instruction: () => [],
  })

const pathOf = (p: PathsProps) => (p.path === undefined ? [] : [p.path])
const scriptOf = (p: PathsProps) => (p.script === undefined ? [] : [p.script])

const PATHS_REGISTRY = {
  ...TOY_REGISTRY,
  Both: pathsToy("Both", pathOf, pathOf),
  NamedTwice: pathsToy(
    "NamedTwice",
    (p) => [...pathOf(p), ...pathOf(p)],
    () => [],
  ),
  RunsTwice: pathsToy(
    "RunsTwice",
    () => [],
    (p) => [...pathOf(p), ...pathOf(p)],
  ),
  Apart: pathsToy("Apart", pathOf, scriptOf),
}

const onlyBlock = async (runbook: string, files: Record<string, string> = {}) => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem
      yield* fs.mkdir("/rb")
      return yield* loadRunbook(RUNBOOK, PATHS_REGISTRY, { appVersion: "0.31.0" })
    }).pipe(Effect.provide(makeTestFileSystem({ [RUNBOOK]: runbook, ...files }))),
  )
  if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
  const [block] = result.document.blocks
  return { files: block?.files.map(String), errors: errorsOf(block).map((e) => e.code) }
}

describe("a block's files", () => {
  it("hold a path once that it names both in `runbookFiles` and as a script, and one that is missing is one error", async () => {
    expect(await onlyBlock('<Both id="b" path="a.sh" />', { "/rb/a.sh": "echo a\n" })).toEqual({
      files: ["a.sh"],
      errors: [],
    })
    expect(await onlyBlock('<Both id="b" path="a.sh" />')).toEqual({
      files: ["a.sh"],
      errors: ["badFile"],
    })
  })

  it("hold a path once that `runbookFiles` names twice", async () => {
    expect(
      await onlyBlock('<NamedTwice id="b" path="a.sh" />', { "/rb/a.sh": "echo a\n" }),
    ).toEqual({ files: ["a.sh"], errors: [] })
  })

  it("hold a script file once that the block runs twice", async () => {
    expect(await onlyBlock('<RunsTwice id="b" path="a.sh" />', { "/rb/a.sh": "echo a\n" })).toEqual(
      { files: ["a.sh"], errors: [] },
    )
  })

  it("hold each path as written: ./a.sh and a.sh are two", async () => {
    expect(
      await onlyBlock('<Apart id="b" path="./a.sh" script="a.sh" />', { "/rb/a.sh": "echo a\n" }),
    ).toEqual({ files: ["./a.sh", "a.sh"], errors: [] })
  })
})

describe("a block that compiles a pattern in each of the parser's steps", () => {
  it("gets the document's one compile of it, whether it asks for further files or for its ignored settings", async () => {
    const reads = { further: 0, ignored: 0 }
    const compiling = {
      ...TOY_REGISTRY,
      Compiler: {
        ...toyRun,
        name: "Compiler",
        runbookFilesFrom: () => {
          reads.further++
          goRegexRule("^[a-z]+$")
          return []
        },
        ignoredSettings: () => {
          reads.ignored++
          goRegexRule("^[a-z]+$")
          return []
        },
      },
    }
    const compile = spyOn(RE2JS, "compile")
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem
          yield* fs.mkdir("/rb/main", { recursive: true })
          return yield* loadRunbook(RUNBOOK, compiling, { appVersion: "0.31.0" })
        }).pipe(
          Effect.provide(
            makeTestFileSystem({
              [RUNBOOK]: '<Compiler id="c" path="main" />',
              "/rb/main/a.txt": "a",
            }),
          ),
        ),
      )
      expect(reads.further).toBeGreaterThan(0)
      expect(reads.ignored).toBeGreaterThan(0)
      expect(compile.mock.calls.length).toBe(1)
    } finally {
      compile.mockRestore()
    }
  })
})
