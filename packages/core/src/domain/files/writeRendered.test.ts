import { describe, expect, it } from "bun:test"
import { Effect, Layer, Option, Stream } from "effect"
import type { RenderedOutput, TaskEvent } from "@runbooks/blocks-core/contract"
import { FileWriteError } from "../../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { caseFoldingFileSystem } from "../../test-utils/CaseFoldingFileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { type Naming, writeRendered } from "./writeRendered.ts"

const RENDERED = "/state/s1/renders/r1"
const OUTPUT = "/work/s1/generated"

const NAMING: Naming = {
  root: "generated",
  noun: "template's file",
  renderer: "the template",
  shown: (path) => path.replaceAll("s3cret", "<redacted>"),
}

const allOf = (fs: FileSystemShape) =>
  Effect.runPromise(
    Stream.runCollect(fs.walk(RENDERED)).pipe(
      Effect.map((entries) => entries.filter((entry) => entry.isFile).map((e) => e.relativePath)),
      Effect.orElseSucceed(() => []),
    ),
  )

const write = async (
  fs: FileSystemShape,
  removed: ReadonlyArray<string> = [],
  files?: ReadonlyArray<string>,
) => {
  const rendered: RenderedOutput = { folder: RENDERED, files: files ?? (await allOf(fs)), removed }
  return Effect.runPromise(
    Effect.result(Stream.runCollect(writeRendered(rendered, OUTPUT, NAMING))).pipe(
      Effect.provide(Layer.succeed(FileSystem, fs)),
    ),
  )
}

const events = (got: Awaited<ReturnType<typeof write>>): ReadonlyArray<TaskEvent<never>> => {
  if (got._tag === "Failure") throw new Error(`It failed: ${JSON.stringify(got.failure)}`)
  return got.success
}

const under = (folder: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([at, text]) => [`${folder}/${at}`, text]))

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

describe("writing a render into a task's output folder", () => {
  it("writes each file at its path, created or modified, then removes each it is told to, as File events", async () => {
    const fs = testFileSystem(
      {
        ...under(RENDERED, { "main.tf": "new\n", "sub/vars.tf": "v\n" }),
        ...under(OUTPUT, { "main.tf": "old\n", "old.tf": "gone\n" }),
      },
      [RENDERED, OUTPUT],
    )
    expect(events(await write(fs, ["old.tf", "already-gone.tf"]))).toEqual([
      { _tag: "File", path: `${OUTPUT}/main.tf`, change: "modified" },
      { _tag: "File", path: `${OUTPUT}/sub/vars.tf`, change: "created" },
      { _tag: "File", path: `${OUTPUT}/old.tf`, change: "deleted" },
    ])
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/main.tf`))).toBe("new\n")
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/sub/vars.tf`))).toBe("v\n")
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/old.tf`))).toBe(false)
  })

  it("writes no file and removes none when a later one has a name Windows reads as something else", async () => {
    const fs = testFileSystem(
      {
        ...under(RENDERED, { "main.tf": "new\n", "s3cret/a:b.tf": "v\n" }),
        ...under(OUTPUT, { "old.tf": "mine\n" }),
      },
      [RENDERED, OUTPUT],
    )
    const got = await write(fs, ["old.tf"], ["main.tf", "s3cret/a:b.tf"])
    expect(got._tag === "Failure" ? got.failure : got.success).toMatchObject({
      _tag: "TaskFailed",
      message: expect.stringContaining("<redacted>/a:b.tf has a colon"),
    })
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/main.tf`))).toBe(false)
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/old.tf`))).toBe(true)
  })

  it.skipIf(process.platform === "win32")(
    "removes a file whose name Windows would read as something else",
    async () => {
      const fs = testFileSystem(under(OUTPUT, { "a:b": "old\n" }), [RENDERED, OUTPUT])
      expect(events(await write(fs, ["a:b"], []))).toEqual([
        { _tag: "File", path: `${OUTPUT}/a:b`, change: "deleted" },
      ])
      expect(await Effect.runPromise(fs.exists(`${OUTPUT}/a:b`))).toBe(false)
    },
  )

  it("writes only the files it lists, and leaves each other file of the render as it is there", async () => {
    const fs = testFileSystem(
      {
        ...under(RENDERED, { "main.tf": "new\n", "held.tf": "render\n", "sub/vars.tf": "v\n" }),
        ...under(OUTPUT, { "main.tf": "old\n", "held.tf": "mine\n", "kept.tf": "edited\n" }),
      },
      [RENDERED, OUTPUT],
    )
    expect(events(await write(fs, [], ["main.tf", "sub/vars.tf"]))).toEqual([
      { _tag: "File", path: `${OUTPUT}/main.tf`, change: "modified" },
      { _tag: "File", path: `${OUTPUT}/sub/vars.tf`, change: "created" },
    ])
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/held.tf`))).toBe("mine\n")
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/kept.tf`))).toBe("edited\n")
    expect(events(await write(fs, [], []))).toEqual([])
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/held.tf`))).toBe("mine\n")
  })

  it("removes no file that is the one it just wrote under other letters, on a file system that ignores case, and removes the files no written name reaches", async () => {
    const fs = caseFoldingFileSystem(
      {
        ...under(RENDERED, { "README.txt": "new\n", "cafe\u0301.txt": "new\n" }),
        ...under(OUTPUT, { "readme.txt": "old\n", "caf\u00e9.txt": "old\n", "old.txt": "gone\n" }),
      },
      [RENDERED, OUTPUT],
    )
    expect(events(await write(fs, ["readme.txt", "caf\u00e9.txt", "old.txt"]))).toEqual([
      { _tag: "File", path: `${OUTPUT}/README.txt`, change: "modified" },
      { _tag: "File", path: `${OUTPUT}/cafe\u0301.txt`, change: "modified" },
      { _tag: "File", path: `${OUTPUT}/old.txt`, change: "deleted" },
    ])
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/README.txt`))).toBe("new\n")
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/caf\u00e9.txt`))).toBe("new\n")
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/old.txt`))).toBe(false)
  })

  it("removes a file whose name differs only by case where the file system tells two files apart", async () => {
    const fs = testFileSystem(
      {
        ...under(RENDERED, { "README.txt": "new\n" }),
        ...under(OUTPUT, { "readme.txt": "old\n" }),
      },
      [RENDERED, OUTPUT],
    )
    expect(events(await write(fs, ["readme.txt"]))).toEqual([
      { _tag: "File", path: `${OUTPUT}/README.txt`, change: "created" },
      { _tag: "File", path: `${OUTPUT}/readme.txt`, change: "deleted" },
    ])
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/README.txt`))).toBe(true)
  })

  it("writes over a file its owner may only read, as it keeps a template file's mode: it replaces the file", async () => {
    // The OS refuses to open a file with no write bit for writing, as copyFile does onto it.
    const inner = testFileSystem(
      {
        ...under(RENDERED, { "ro.txt": "new\n" }),
        ...under(OUTPUT, { "ro.txt": "old\n" }),
      },
      [RENDERED, OUTPUT],
    )
    const fs: FileSystemShape = {
      ...inner,
      copyFile: (from, to) =>
        to === `${OUTPUT}/ro.txt`
          ? Effect.flatMap(inner.exists(to), (there) =>
              there
                ? Effect.fail(
                    new FileWriteError({
                      path: to,
                      cause: Object.assign(new Error("EACCES: permission denied"), {
                        code: "EACCES",
                      }),
                    }),
                  )
                : inner.copyFile(from, to),
            )
          : inner.copyFile(from, to),
    }
    expect(events(await write(fs))).toEqual([
      { _tag: "File", path: `${OUTPUT}/ro.txt`, change: "modified" },
    ])
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/ro.txt`))).toBe("new\n")
  })

  it("writes no symbolic link the render gave, and says so in its log", async () => {
    const fs = testFileSystem(under(RENDERED, { "a.txt": "a" }), [RENDERED, OUTPUT], {
      [`${RENDERED}/link`]: "/etc/passwd",
    })
    expect(events(await write(fs))).toEqual([
      { _tag: "File", path: `${OUTPUT}/a.txt`, change: "created" },
      {
        _tag: "Log",
        stream: "stderr",
        line: "Runbooks did not write link: the template rendered a symbolic link.",
      },
    ])
  })

  it("refuses to remove a file whose place leads out of the output folder through a link, its name redacted, and removes nothing there", async () => {
    const base = testFileSystem(under(OUTPUT, { "s3cret.tf": "x" }), [RENDERED, OUTPUT])
    const fs: FileSystemShape = {
      ...base,
      isContainedInReal: (at, folder) =>
        at === `${OUTPUT}/s3cret.tf` ? Effect.succeed(false) : base.isContainedInReal(at, folder),
    }
    const got = await write(fs, ["s3cret.tf"])
    expect(got._tag === "Failure" && got.failure).toMatchObject({
      _tag: "PathOutsideRoot",
      root: "generated",
      path: "<redacted>.tf",
      message:
        "The template's file <redacted>.tf would be written outside the generated folder, through a symbolic link.",
    })
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/s3cret.tf`))).toBe(true)
  })

  it("refuses to write a file into a folder named .git, and writes nothing there", async () => {
    const fs = testFileSystem(under(RENDERED, { ".git/config": "[core]" }), [RENDERED, OUTPUT])
    const got = await write(fs)
    expect(got._tag === "Failure" && got.failure).toMatchObject({ _tag: "PathOutsideRoot" })
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/.git/config`))).toBe(false)
  })

  it.each([
    ["app", "app/main.tf"],
    ["a/b", "a/b/c/d.tf"],
  ])(
    "removes %s, which an earlier render wrote as a file, before it writes %s",
    async (was, is) => {
      const fs = asOnDisk(
        testFileSystem(
          { ...under(RENDERED, { [is]: "new\n" }), ...under(OUTPUT, { [was]: "old\n" }) },
          [RENDERED, OUTPUT],
        ),
      )
      expect(events(await write(fs, [was]))).toEqual([
        { _tag: "File", path: `${OUTPUT}/${was}`, change: "deleted" },
        { _tag: "File", path: `${OUTPUT}/${is}`, change: "created" },
      ])
      expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/${is}`))).toBe("new\n")
    },
  )

  it("names a file it was not told to remove that stands where a folder has to be, and writes and removes nothing", async () => {
    const fs = asOnDisk(
      testFileSystem(
        {
          ...under(RENDERED, { "first.tf": "new\n", "s3cret/main.tf": "new\n" }),
          ...under(OUTPUT, { s3cret: "mine\n", "old.tf": "old\n" }),
        },
        [RENDERED, OUTPUT],
      ),
    )
    const got = await write(fs, ["old.tf"], ["first.tf", "s3cret/main.tf"])
    expect(got._tag === "Failure" && got.failure).toMatchObject({
      _tag: "TaskFailed",
      message: "Runbooks could not write <redacted>/main.tf: <redacted> is a file.",
    })
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/s3cret`))).toBe("mine\n")
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/first.tf`))).toBe(false)
    expect(await Effect.runPromise(fs.exists(`${OUTPUT}/old.tf`))).toBe(true)
  })

  it.each<[string, Record<string, string>, ReadonlyArray<string>]>([
    ["a file of the person's", { "s3cret/mine.txt": "mine\n" }, []],
    ["a file of the person's further down", { "s3cret/sub/mine.txt": "mine\n" }, ["s3cret/sub"]],
    ["an empty folder of the person's", {}, ["s3cret/empty"]],
  ])(
    "keeps a folder in a file's place that holds %s, and writes and removes nothing",
    async (_, theirs, folders) => {
      const there = { "s3cret/main.tf": "old\n", "old.tf": "old\n", ...theirs }
      const fs = testFileSystem(
        {
          ...under(RENDERED, { "first.tf": "new\n", s3cret: "new\n" }),
          ...under(OUTPUT, there),
        },
        [RENDERED, OUTPUT, ...["s3cret", ...folders].map((folder) => `${OUTPUT}/${folder}`)],
      )
      const got = await write(fs, ["s3cret/main.tf", "old.tf"], ["first.tf", "s3cret"])
      expect(got._tag === "Failure" && got.failure).toMatchObject({
        _tag: "TaskFailed",
        message: "Runbooks could not write <redacted>: <redacted> is a folder.",
      })
      expect(await Effect.runPromise(fs.exists(`${OUTPUT}/first.tf`))).toBe(false)
      for (const at of Object.keys(there))
        expect(await Effect.runPromise(fs.exists(`${OUTPUT}/${at}`))).toBe(true)
      for (const at of folders)
        expect((await Effect.runPromise(fs.stat(`${OUTPUT}/${at}`))).isDirectory).toBe(true)
    },
  )

  it("removes no folder that has a file in it by the time its turn comes", async () => {
    const base = testFileSystem(
      { ...under(RENDERED, { app: "new\n" }), ...under(OUTPUT, { "app/main.tf": "old\n" }) },
      [RENDERED, OUTPUT, `${OUTPUT}/app`],
    )
    const fs: FileSystemShape = {
      ...base,
      rm: (at, options) =>
        Effect.andThen(
          base.rm(at, options),
          at === `${OUTPUT}/app/main.tf`
            ? base.writeFile(`${OUTPUT}/app/late.txt`, "late\n")
            : Effect.void,
        ),
    }
    const got = await write(fs, ["app/main.tf"])
    expect(got._tag === "Failure" && got.failure).toMatchObject({
      message: "Runbooks could not write app: app is a folder.",
    })
    expect(await Effect.runPromise(fs.readFile(`${OUTPUT}/app/late.txt`))).toBe("late\n")
  })

  it("removes no link that leads out of the output folder from where a folder has to be", async () => {
    const base = testFileSystem(
      { ...under(RENDERED, { "app/main.tf": "new\n" }), "/elsewhere/app": "theirs\n" },
      [RENDERED, OUTPUT],
      { [`${OUTPUT}/app`]: "/elsewhere/app" },
    )
    const fs = asOnDisk({
      ...base,
      isContainedInReal: (at, folder) =>
        at === `${OUTPUT}/app` ? Effect.succeed(false) : base.isContainedInReal(at, folder),
    })
    const got = await write(fs, ["app"])
    expect(got._tag === "Failure" && got.failure).toMatchObject({
      _tag: "PathOutsideRoot",
      path: "app",
    })
    expect(await Effect.runPromise(fs.isSymbolicLink(`${OUTPUT}/app`))).toBe(true)
    expect(await Effect.runPromise(fs.readFile("/elsewhere/app"))).toBe("theirs\n")
  })
})
