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
import { Effect, Stream } from "effect"
import type { FileSystemShape } from "../services/FileSystem.ts"

/** A file system with an empty folder, `root`, by its real path. */
export interface FileSystemSubject {
  readonly fs: FileSystemShape
  readonly root: string
}

export function fileSystemContract(name: string, make: () => FileSystemSubject): void {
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
      ]
      expect(unrun).toHaveLength(5)
      expect(await Effect.runPromise(fs.readdir(root))).toEqual(["kept.sh"])
    })
  })
}
