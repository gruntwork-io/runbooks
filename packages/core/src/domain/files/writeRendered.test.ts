import { describe, expect, it } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import type { RenderedOutput, TaskEvent } from "@runbooks/blocks-core/contract"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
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

/** The events a run that writes `rendered` gives, or its failure, over `fs`. */
const write = (fs: FileSystemShape, removed: ReadonlyArray<string> = []) => {
  const rendered: RenderedOutput = { folder: RENDERED, removed }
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
})
