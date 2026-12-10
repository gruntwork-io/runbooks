import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect, Fiber, Option, Stream } from "effect"
import type { FileSystemShape, FolderUse, WatchEvent } from "../services/FileSystem.ts"
import { eventually } from "./eventually.ts"

export interface FileSystemSubject {
  readonly fs: FileSystemShape
  readonly root: string
  readonly ignoresModes?: boolean
}

type SubjectLinks = Readonly<Record<string, string>>

const NO_BOUND = { bytes: Infinity, entries: Infinity }

const WATCH_POLLS = 10_000

const WATCH_TEST_MILLIS = 20_000

export function fileSystemContract(
  name: string,
  make: (links?: SubjectLinks) => FileSystemSubject,
): void {
  describe(`${name}: the file system`, () => {
    it("reads what is there as each read runs, not as it is made", async () => {
      const { fs, root } = make()
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(fs.writeFile(at("old.sh"), "old"))
      const made = {
        readFile: fs.readFile(at("new.sh")),
        readFileUpTo: fs.readFileUpTo(at("new.sh"), 10),
        readFileBuffer: Effect.map(fs.readFileBuffer(at("new.sh")), String),
        readFileRange: Effect.map(
          Stream.runCollect(fs.readFileRange(at("new.sh"), 0, 1)),
          (chunks) => Buffer.concat(chunks).toString(),
        ),
        exists: fs.exists(at("new.sh")),
        readdir: fs.readdir(root),
        readdirWithTypes: fs.readdirWithTypes(root),
        size: Effect.map(fs.stat(at("new.sh")), (stat) => stat.size),
        isSymbolicLink: fs.isSymbolicLink(at("new.sh")),
        realpath: fs.realpath(at("new.sh")),
        walk: Effect.map(Stream.runCollect(fs.walk(root)), (entries) => entries.map((e) => e.path)),
        folderUse: fs.folderUse(root, NO_BOUND),
        copyFile: fs.copyFile(at("new.sh"), at("copy.sh")),
      }
      const ran = await Effect.runPromise(
        Effect.andThen(
          Effect.andThen(fs.writeFile(at("new.sh"), "new"), fs.rm(at("old.sh"))),
          Effect.all(made),
        ),
      )
      expect(ran).toEqual({
        readFile: "new",
        readFileUpTo: { text: "new", truncated: false },
        readFileBuffer: "new",
        readFileRange: "ne",
        exists: true,
        readdir: ["new.sh"],
        readdirWithTypes: [{ name: "new.sh", isFile: true, isDirectory: false }],
        size: 3,
        isSymbolicLink: false,
        realpath: at("new.sh"),
        walk: [at("new.sh")],
        folderUse: { bytes: 3, entries: 1, tooLong: Option.none() },
        copyFile: undefined,
      })
      expect(await Effect.runPromise(fs.readFile(at("copy.sh")))).toBe("new")
    })

    it("writes nothing for a write that is made and never run", async () => {
      const { fs, root } = make()
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(fs.writeFile(at("kept.sh"), "kept"))
      const unrun = [
        fs.writeFile(at("written.sh"), "x"),
        fs.appendFile(at("appended.sh"), "x"),
        fs.mkdir(at("folder")),
        fs.copyFile(at("kept.sh"), at("copied.sh")),
        fs.rm(at("kept.sh")),
        fs.rename(at("kept.sh"), at("moved.sh")),
      ]
      expect(unrun).toHaveLength(6)
      expect(await Effect.runPromise(fs.readdir(root))).toEqual(["kept.sh"])
    })

    it("moves a folder with what is in it in one rename, and fails one with nothing to move or onto a folder with files", async () => {
      const { fs, root } = make()
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(
        Effect.all([
          fs.mkdir(at("repo/.git/objects"), { recursive: true }),
          fs.writeFile(at("repo/.git/HEAD"), "ref: refs/heads/main\n"),
          fs.mkdir(at("full"), { recursive: true }),
          fs.writeFile(at("full/kept.txt"), "kept"),
        ]),
      )
      await Effect.runPromise(fs.rename(at("repo/.git"), at("repo/aside")))
      expect(
        await Effect.runPromise(
          Effect.all([
            fs.exists(at("repo/.git")),
            fs.exists(at("repo/.git/HEAD")),
            fs.readFile(at("repo/aside/HEAD")),
            fs.exists(at("repo/aside/objects")),
          ]),
        ),
      ).toEqual([false, false, "ref: refs/heads/main\n", true])
      const failed = (from: string, to: string) =>
        Effect.runPromise(Effect.flip(fs.rename(at(from), at(to))))
      expect((await failed("repo/.git", "repo/again"))._tag).toBe("FileNotFoundError")
      expect((await failed("repo/aside", "full"))._tag).toBe("FileWriteError")
      expect(await Effect.runPromise(fs.readFile(at("full/kept.txt")))).toBe("kept")
    })

    it("makes a folder that is already there only with recursive: else it fails, as EEXIST", async () => {
      const { fs, root } = make()
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(fs.mkdir(at("made")))
      await Effect.runPromise(fs.mkdir(at("made"), { recursive: true }))
      const again = await Effect.runPromise(Effect.flip(fs.mkdir(at("made"))))
      expect(again._tag).toBe("FileWriteError")
      expect((again.cause as { readonly code?: string }).code).toBe("EEXIST")
    })

    it("measures a folder all the way down, its folders too, and stops once past a bound", async () => {
      const { fs, root } = make()
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(
        Effect.all([
          fs.mkdir(at("repo/.git/objects"), { recursive: true }),
          fs.writeFile(at("repo/.git/HEAD"), "ref: refs/heads/main\n"),
          fs.writeFile(at("repo/main.tf"), "resource {}\n"),
          fs.mkdir(at("repo/empty")),
        ]),
      )
      const use = (bounds: FolderUse) => Effect.runPromise(fs.folderUse(at("repo"), bounds))
      const whole = { bytes: 33, entries: 5, tooLong: Option.none() }
      expect(await use(NO_BOUND)).toEqual(whole)
      expect(await use({ bytes: 33, entries: 5 })).toEqual(whole)
      expect((await use({ bytes: 32, entries: Infinity })).bytes).toBeGreaterThan(32)
      expect((await use({ bytes: Infinity, entries: 4 })).entries).toBeGreaterThan(4)
      expect(await Effect.runPromise(fs.folderUse(at("missing"), NO_BOUND))).toEqual({
        bytes: 0,
        entries: 0,
        tooLong: Option.none(),
      })
    })

    it("measures a link as lstat sizes it, the length of the path it holds, and a folder named through a link or with a trailing slash as the folder", async () => {
      const { fs, root } = make({ "repo/link": "repo/main.tf", alias: "repo" })
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(
        Effect.all([
          fs.mkdir(at("repo/empty"), { recursive: true }),
          fs.writeFile(at("repo/main.tf"), "resource {}\n"),
        ]),
      )
      const use = (dir: string) => Effect.runPromise(fs.folderUse(dir, NO_BOUND))
      const whole = {
        bytes: 12 + Buffer.byteLength(at("repo/main.tf")),
        entries: 3,
        tooLong: Option.none(),
      }
      expect([await use(at("repo")), await use(at("alias")), await use(`${at("repo")}/`)]).toEqual([
        whole,
        whole,
        whole,
      ])
    })

    it("gives a file the same identity by each path that leads to it, and two files, or a file and a folder, different ones", async () => {
      const { fs, root } = make({ link: "one.txt" })
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(
        Effect.all([
          fs.writeFile(at("one.txt"), "x"),
          fs.writeFile(at("two.txt"), "x"),
          fs.mkdir(at("folder")),
        ]),
      )
      const identity = (file: string) =>
        Effect.runPromise(Effect.map(fs.stat(at(file)), (stat) => stat.identity))
      const one = await identity("one.txt")
      expect(Option.isSome(one)).toBe(true)
      expect(await identity("one.txt")).toEqual(one)
      expect(await identity("link")).toEqual(one)
      expect(await identity("two.txt")).not.toEqual(one)
      expect(await identity("folder")).not.toEqual(one)
    })

    it("fails to stat, realpath or read a link that leads back to itself, with a read error, and says it does not exist", async () => {
      const { fs, root } = make({ loop: "loop" })
      const loop = path.join(root, "loop")
      const failed = (call: Effect.Effect<unknown, { readonly _tag: string }>) =>
        Effect.runPromise(Effect.map(Effect.flip(call), (error) => error._tag))
      expect([
        await failed(fs.stat(loop)),
        await failed(fs.realpath(loop)),
        await failed(fs.readFile(loop)),
      ]).toEqual(["FileReadError", "FileReadError", "FileReadError"])
      expect(await Effect.runPromise(fs.exists(loop))).toBe(false)
    })

    it("copies the file a link leads to", async () => {
      const { fs, root } = make({ link: "one.txt" })
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(fs.writeFile(at("one.txt"), "one"))
      await Effect.runPromise(fs.copyFile(at("link"), at("copy.txt")))
      expect(await Effect.runPromise(fs.readFile(at("copy.txt")))).toBe("one")
    })

    it("cannot read a file made without the owner's read bit", async () => {
      const subject = make()
      if (subject.ignoresModes === true) return
      const { fs, root } = subject
      await Effect.runPromise(fs.writeFile(path.join(root, "write-only.txt"), "x", { mode: 0o200 }))
      const error = await Effect.runPromise(
        Effect.flip(fs.readFile(path.join(root, "write-only.txt"))),
      )
      expect(error._tag).toBe("FileReadError")
    })

    describe("watch", () => {
      const watching = async (
        fs: FileSystemShape,
        paths: Array<string>,
        options: { readonly depth?: number },
        steps: ReadonlyArray<
          readonly [change: Effect.Effect<unknown, unknown>, reported: WatchEvent]
        >,
      ) => {
        const seen: Array<WatchEvent> = []
        const fiber = Effect.runFork(
          Stream.runForEach(fs.watch(paths, options), (event) =>
            Effect.sync(() => seen.push(event)),
          ),
        )
        const reported = (event: WatchEvent) =>
          Effect.runPromise(
            eventually(
              Effect.sync(() => ({
                found: seen.some((got) => JSON.stringify(got) === JSON.stringify(event)),
                seen: [...seen],
              })),
              (got) => got.found,
              WATCH_POLLS,
            ),
          )
        try {
          await reported({ type: "ready" })
          for (const [change, event] of steps) {
            await Effect.runPromise(change)
            await reported(event)
          }
          return seen
        } finally {
          await Effect.runPromise(Fiber.interrupt(fiber))
        }
      }

      const reportedPaths = (events: ReadonlyArray<WatchEvent>) =>
        events.flatMap((event) => (event.type === "ready" ? [] : [event.path]))

      it(
        "says it is ready, then reports a file written, appended to and removed directly in a folder watched at depth 0, and none deeper",
        async () => {
          const { fs, root } = make()
          const at = (file: string) => path.join(root, file)
          await Effect.runPromise(
            Effect.all([fs.mkdir(at("lib")), fs.writeFile(at("deploy.sh"), "echo hi\n")]),
          )
          const events = await watching(fs, [root], { depth: 0 }, [
            [
              Effect.andThen(
                fs.writeFile(at("lib/deep.sh"), "deep"),
                fs.writeFile(at("new.sh"), "new"),
              ),
              { type: "add", path: at("new.sh") },
            ],
            [
              fs.appendFile(at("deploy.sh"), "echo again\n"),
              { type: "change", path: at("deploy.sh") },
            ],
            [fs.rm(at("new.sh")), { type: "unlink", path: at("new.sh") }],
          ])
          expect(reportedPaths(events)).not.toContain(at("lib/deep.sh"))
        },
        WATCH_TEST_MILLIS,
      )

      it(
        "says it is ready, then reports a file at any depth in a folder watched with no depth, a file copied to it, and no folder",
        async () => {
          const { fs, root } = make()
          const at = (file: string) => path.join(root, file)
          await Effect.runPromise(fs.mkdir(at("lib"), { recursive: true }))
          await Effect.runPromise(fs.writeFile(at("lib/a.sh"), "a"))
          const events = await watching(fs, [at("lib")], {}, [
            [
              Effect.andThen(
                fs.writeFile(at("other.sh"), "not watched"),
                Effect.andThen(fs.mkdir(at("lib/deep")), fs.writeFile(at("lib/deep/b.sh"), "b")),
              ),
              { type: "add", path: at("lib/deep/b.sh") },
            ],
            [fs.copyFile(at("lib/a.sh"), at("lib/c.sh")), { type: "add", path: at("lib/c.sh") }],
          ])
          expect(reportedPaths(events)).not.toContain(at("other.sh"))
          expect(reportedPaths(events)).not.toContain(at("lib/deep"))
        },
        WATCH_TEST_MILLIS,
      )
    })

    it("deletes a folder with the folders in it", async () => {
      const { fs, root } = make()
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(fs.mkdir(at("gone/inner/deeper"), { recursive: true }))
      await Effect.runPromise(fs.rm(at("gone"), { recursive: true, force: true }))
      expect(await Effect.runPromise(fs.exists(at("gone/inner/deeper")))).toBe(false)
    })
  })
}

export interface VolumeFolds {
  readonly case: boolean
  readonly unicode: boolean
}

export function caseFoldingContract(
  name: string,
  make: () => FileSystemSubject,
  folds: VolumeFolds,
): void {
  describe(`${name}: names that fold`, () => {
    const oneFile = async ({ fs, root }: FileSystemSubject, made: string, asked: string) => {
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(fs.writeFile(at(made), "first"))
      await Effect.runPromise(fs.writeFile(at(asked), "second"))
      const identity = (file: string) =>
        Effect.runPromise(Effect.map(fs.stat(at(file)), (stat) => stat.identity))
      expect(await Effect.runPromise(fs.readFile(at(made)))).toBe("second")
      expect(await Effect.runPromise(fs.readFile(at(asked)))).toBe("second")
      expect(Option.isSome(await identity(made))).toBe(true)
      expect(await identity(asked)).toEqual(await identity(made))
      expect(await Effect.runPromise(fs.readdir(root))).toEqual([made])
    }

    const appendedFile = async ({ fs, root }: FileSystemSubject, made: string, asked: string) => {
      const at = (file: string) => path.join(root, file)
      await Effect.runPromise(fs.writeFile(at(made), "a"))
      await Effect.runPromise(fs.appendFile(at(asked), "b"))
      expect(await Effect.runPromise(fs.readFile(at(made)))).toBe("ab")
      expect(await Effect.runPromise(fs.readFile(at(asked)))).toBe("ab")
      expect(await Effect.runPromise(fs.readdir(root))).toEqual([made])
      expect(await Effect.runPromise(fs.readdirWithTypes(root))).toEqual([
        { name: made, isFile: true, isDirectory: false },
      ])
      expect(await Effect.runPromise(fs.realpath(at(asked)))).toBe(at(made))
      expect(await Effect.runPromise(fs.isSymbolicLink(at(asked)))).toBe(false)
    }

    const oneFolder = async (
      { fs, root }: FileSystemSubject,
      made: string,
      sub: string,
      asking: (name: string) => string,
    ) => {
      const at = (file: string) => path.join(root, file)
      const asked = asking(made)
      const askedSub = asking(sub)
      const byName = <A extends { readonly name: string }>(entries: ReadonlyArray<A>) =>
        [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))
      const refusal = async (file: string) => {
        const result = await Effect.runPromise(Effect.result(fs.mkdir(at(file))))
        return result._tag === "Failure" ? result.failure._tag : "made"
      }
      await Effect.runPromise(fs.mkdir(at(made)))
      expect(await refusal(asked)).toBe("FileWriteError")
      await Effect.runPromise(fs.mkdir(at(`${made}/${sub}/Deep`), { recursive: true }))
      expect(await refusal(`${asked}/${askedSub}`)).toBe("FileWriteError")
      await Effect.runPromise(fs.mkdir(at(`${asked}/${askedSub}`), { recursive: true }))
      expect(await Effect.runPromise(fs.exists(at(`${made}/${sub}/Deep`)))).toBe(true)
      await Effect.runPromise(fs.writeFile(at(`${made}/a.txt`), "a"))
      await Effect.runPromise(fs.writeFile(at(`${asked}/${askedSub}/b.txt`), "b"))
      expect(await Effect.runPromise(fs.readdir(root))).toEqual([made])
      expect([...(await Effect.runPromise(fs.readdir(at(asked))))].sort()).toEqual(
        [sub, "a.txt"].sort(),
      )
      expect(byName(await Effect.runPromise(fs.readdirWithTypes(at(asked))))).toEqual(
        byName([
          { name: sub, isFile: false, isDirectory: true },
          { name: "a.txt", isFile: true, isDirectory: false },
        ]),
      )
      const walked = await Effect.runPromise(Stream.runCollect(fs.walk(at(asked))))
      expect(
        walked
          .filter((entry) => entry.isFile)
          .map((entry) => entry.path)
          .sort(),
      ).toEqual([at(`${asked}/${sub}/b.txt`), at(`${asked}/a.txt`)].sort())
      expect(await Effect.runPromise(fs.isContainedInReal(at(`${asked}/a.txt`), at(made)))).toBe(
        true,
      )
      expect(await Effect.runPromise(fs.isContainedInReal(at(`${made}/a.txt`), at(asked)))).toBe(
        true,
      )
      await Effect.runPromise(fs.rm(at(asked), { recursive: true, force: true }))
      expect(await Effect.runPromise(fs.exists(at(made)))).toBe(false)
      await Effect.runPromise(fs.mkdir(at(asked)))
      await Effect.runPromise(fs.writeFile(at(`${asked}/c.txt`), "c"))
      expect(await Effect.runPromise(fs.readdir(root))).toEqual([asked])
    }

    const composed = "caf\u00e9.txt"
    const decomposed = "cafe\u0301.txt"

    it.skipIf(!folds.case)(
      "reads and writes one file, with one identity and the name it was made with, by names that differ in case",
      async () => {
        await oneFile(make(), "README.txt", "readme.txt")
      },
    )

    it.skipIf(!folds.unicode)(
      "reads and writes one file, with one identity and the name it was made with, by names that differ in Unicode normalization",
      async () => {
        await oneFile(make(), composed, decomposed)
      },
    )

    it.skipIf(!folds.case)(
      "appends to one file, lists it once and resolves it to the name it was made with, by names that differ in case",
      async () => {
        await appendedFile(make(), "README.txt", "readme.txt")
      },
    )

    it.skipIf(!folds.unicode)(
      "appends to one file, lists it once and resolves it to the name it was made with, by names that differ in Unicode normalization",
      async () => {
        await appendedFile(make(), composed, decomposed)
      },
    )

    it.skipIf(!folds.case)(
      "makes, lists and walks one folder, and holds the files in it, by names that differ in case",
      async () => {
        await oneFolder(make(), "Docs", "Sub", (part) => part.toLowerCase())
      },
    )

    it.skipIf(!folds.unicode)(
      "makes, lists and walks one folder, and holds the files in it, by names that differ in Unicode normalization",
      async () => {
        await oneFolder(make(), "d\u00e9", "s\u00fcb", (part) => part.normalize("NFD"))
      },
    )
  })
}
