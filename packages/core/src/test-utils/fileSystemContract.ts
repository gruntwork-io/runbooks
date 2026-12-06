/**
 * The contract FileSystemShape's doc states, that a method reads or writes
 * when its Effect or Stream runs, never when it is made. A caller may make
 * one once and run it at each event (engine/watcher.ts does). The suite runs
 * against the in-memory file system (`./TestFileSystem.test.ts`) and the
 * real one (`packages/platform-node/src/layers/NodeFileSystem.test.ts`), so
 * the fake can't drift from the OS.
 */
import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect, Option, Stream } from "effect"
import type { FileSystemShape, FolderUse } from "../services/FileSystem.ts"

/** A file system with an empty folder, `root`, by its real path. */
export interface FileSystemSubject {
  readonly fs: FileSystemShape
  readonly root: string
}

/**
 * Symbolic links for a subject to hold in `root` as it is made, as the
 * FileSystemShape makes none: each at its path from `root`, to the path
 * from `root` it maps to, written as an absolute path.
 */
type SubjectLinks = Readonly<Record<string, string>>

/** Bounds folderUse never passes. */
const NO_BOUND = { bytes: Infinity, entries: Infinity }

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
      // .git, .git/objects, .git/HEAD (21 bytes), main.tf (12 bytes) and empty.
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
      // main.tf (12 bytes), empty, and the link, whose bytes are those of the path it holds.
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
      // A link is followed, as stat follows it.
      expect(await identity("link")).toEqual(one)
      expect(await identity("two.txt")).not.toEqual(one)
      expect(await identity("folder")).not.toEqual(one)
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
