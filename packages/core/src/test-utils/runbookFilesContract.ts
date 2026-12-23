import { describe, expect, it } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { ONLY_MARKS_DONE, defineTask, PermissionBits } from "@runbooks/blocks-core/contract"
import { configErrors } from "./configErrors.ts"
import {
  readRunbookFolder,
  RUNBOOK_FILE_LIMITS,
  type RunbookFolderRead,
} from "../document/files.ts"
import { loadRunbook } from "../document/load.ts"
import { FileReadError } from "../errors/index.ts"
import { FileSystem, type FileSystemShape } from "../services/FileSystem.ts"
import { recordFileSystem, type ServiceCall } from "./ServiceCalls.ts"
import { TOY_REGISTRY } from "./toyRegistry.ts"

export type TreeEntry =
  | { readonly kind: "file"; readonly content: string | Uint8Array; readonly mode?: number }
  | { readonly kind: "link"; readonly to: string }
  | { readonly kind: "folder"; readonly mode?: number }
  /** Neither a file, a folder nor a link, as a FIFO is. */
  | { readonly kind: "special" }

export type Tree = Readonly<Record<string, string | TreeEntry>>

export interface RunbookFilesSubject {
  /** A mode given is set exactly, not through the umask. */
  readonly lay: (
    tree: Tree,
  ) => Promise<{ readonly folder: string; readonly fileSystem: FileSystemShape }>
}

export const treeEntries = (tree: Tree): ReadonlyArray<readonly [string, TreeEntry]> =>
  Object.entries(tree).map(([at, entry]) => [
    at,
    typeof entry === "string" ? { kind: "file", content: entry } : entry,
  ])

interface Loaded {
  readonly hash: string | undefined
  readonly texts: ReadonlyMap<string, string>
  readonly fileBytes: ReadonlyMap<string, { readonly bytes: Uint8Array; readonly mode: number }>
  readonly errors: ReadonlyArray<{
    readonly code: string
    readonly prop: string | undefined
    readonly message: string
  }>
  readonly calls: ReadonlyArray<ServiceCall>
  readonly folder: string
}

const manyFiles = (folder: string, count: number): Tree =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`${folder}/f${i}`, `f${i}`]))

const nested = (folder: string, depth: number): string =>
  [folder, ...Array.from({ length: depth }, (_, i) => `d${i + 1}`)].join("/")

const bytes = (...values: ReadonlyArray<number>) => Uint8Array.from(values)

const REGISTRY = {
  ...TOY_REGISTRY,
  Sh: defineTask({
    ...TOY_REGISTRY.Run,
    name: "Sh",
    scripts: {
      sources: (p) =>
        p.path !== undefined
          ? [{ _tag: "File", path: p.path }]
          : p.command === undefined
            ? ONLY_MARKS_DONE
            : [{ _tag: "Prop", prop: "command" }],
    },
  }),
}

/**
 * Stages each of `names` changed under a read of the folder: the listing calls it a file, and
 * with `measured` so does each stat of it until it is read. An unbounded read of one that is no
 * file by then dies, as a FIFO's would wait forever.
 */
const swappedUnder =
  (names: ReadonlyArray<string>, measured = false) =>
  (fs: FileSystemShape, folder: string): FileSystemShape => {
    const swapped = new Set(names.map((name) => path.join(folder, name)))
    const read = new Set<string>()
    return {
      ...fs,
      readdirWithTypes: (at) =>
        Effect.map(fs.readdirWithTypes(at), (entries) =>
          entries.map((entry) =>
            swapped.has(path.join(at, entry.name))
              ? { ...entry, isFile: true, isDirectory: false }
              : entry,
          ),
        ),
      stat: (at) =>
        measured && swapped.has(at) && !read.has(at)
          ? Effect.map(fs.stat(at), (stat) => ({ ...stat, isFile: true, isDirectory: false }))
          : fs.stat(at),
      readFileBuffer: (at, bounded) => {
        if (!swapped.has(at)) return fs.readFileBuffer(at, bounded)
        read.add(at)
        if (bounded !== undefined) return fs.readFileBuffer(at, bounded)
        return Effect.flatMap(fs.stat(at), (stat) =>
          stat.isFile
            ? fs.readFileBuffer(at)
            : Effect.die(new Error(`${at} was read to its end, which a FIFO never reaches`)),
        )
      },
    }
  }

export function runbookFilesContract(name: string, subject: RunbookFilesSubject): void {
  const load = async (
    tree: Tree,
    named = "templates",
    change: (fs: FileSystemShape, folder: string) => FileSystemShape = (fs) => fs,
    tag: "Run" | "Sh" = "Run",
  ): Promise<Loaded> => {
    const { folder, fileSystem } = await subject.lay({
      ...tree,
      "runbook.mdx": `<${tag} id="a" path="${named}" />\n`,
    })
    const calls: ServiceCall[] = []
    const recorded = recordFileSystem(change(fileSystem, folder), calls)
    const result = await Effect.runPromise(
      loadRunbook(path.join(folder, "runbook.mdx"), REGISTRY, { appVersion: "0.31.0" }).pipe(
        Effect.provide(Layer.succeed(FileSystem, recorded)),
      ),
    )
    if (result._tag === "Invalid") throw new Error(result.errors.map((e) => e.message).join("\n"))
    return {
      hash: Object.entries(result.document.hash.files).find(([at]) => at === named)?.[1],
      texts: result.texts.get(0) ?? new Map(),
      fileBytes: result.fileBytes.get(0) ?? new Map(),
      errors: configErrors(result).map((e) => ({
        code: e.code,
        prop: e.location.prop,
        message: e.message,
      })),
      calls,
      folder,
    }
  }

  const found = (loaded: Loaded) => {
    expect(loaded.errors).toEqual([])
    expect(loaded.hash).toMatch(/^sha256:[0-9a-f]{64}$/)
    return { hash: loaded.hash, texts: loaded.texts, fileBytes: loaded.fileBytes }
  }

  const refused = (loaded: Loaded, ...parts: ReadonlyArray<string>) => {
    expect(loaded.errors.map((e) => [e.code, e.prop])).toEqual([["badFile", "path"]])
    for (const part of parts) expect(loaded.errors[0]?.message).toContain(part)
    expect(loaded.hash).toBeUndefined()
    expect(loaded.texts).toEqual(new Map())
    expect(loaded.fileBytes).toEqual(new Map())
  }

  const readsOf = (loaded: Loaded, relative: string) =>
    loaded.calls.filter(
      (call) =>
        call.method.startsWith("readFile") && call.args[0] === path.join(loaded.folder, relative),
    )

  describe(`a runbook's trust hash, ${name}`, () => {
    describe("covers what a run gets", () => {
      it("a byte changed inside invalid UTF-8 changes the hash", async () => {
        const before = found(
          await load({ "templates/data.bin": { kind: "file", content: bytes(0x41, 0xff, 0x42) } }),
        )
        const after = found(
          await load({ "templates/data.bin": { kind: "file", content: bytes(0x41, 0xfe, 0x42) } }),
        )

        expect(after.hash).not.toBe(before.hash)
      })

      it("chmod +x on a file in the folder changes the hash", async () => {
        const plain = found(
          await load({ "templates/run.sh": { kind: "file", content: "echo hi\n", mode: 0o644 } }),
        )
        const executable = found(
          await load({ "templates/run.sh": { kind: "file", content: "echo hi\n", mode: 0o755 } }),
        )

        expect(executable.hash).not.toBe(plain.hash)
      })

      it("a mode change other than the executable bit keeps the hash, as a clone's umask may make one", async () => {
        const plain = found(
          await load({ "templates/main.tf": { kind: "file", content: "x\n", mode: 0o644 } }),
        )
        const groupWritable = found(
          await load({ "templates/main.tf": { kind: "file", content: "x\n", mode: 0o664 } }),
        )

        expect(groupWritable.hash).toBe(plain.hash)
      })

      it("a file that changes between reads: the run gets the bytes that were hashed", async () => {
        const tree = { "templates/main.tf": "v1\n", "templates/vars.tf": "x\n" }
        const v1 = found(await load(tree))
        const v2 = found(await load({ ...tree, "templates/main.tf": "v2, after the first read\n" }))
        const changing = (fs: FileSystemShape, folder: string): FileSystemShape => {
          const file = path.join(folder, "templates/main.tf")
          let reads = 0
          const thenChange = <A, E>(at: string, read: Effect.Effect<A, E>) =>
            at !== file
              ? read
              : read.pipe(
                  Effect.tap(() =>
                    reads++ === 0
                      ? Effect.orDie(fs.writeFile(file, "v2, after the first read\n"))
                      : Effect.void,
                  ),
                )
          return {
            ...fs,
            readFile: (at) => thenChange(at, fs.readFile(at)),
            readFileBuffer: (at) => thenChange(at, fs.readFileBuffer(at)),
            readFileUpTo: (at, max) => thenChange(at, fs.readFileUpTo(at, max)),
          }
        }

        const got = found(await load(tree, "templates", changing))

        expect([v1, v2]).toContainEqual(got)
      })

      it("is the same for the same files, whatever order they were written in", async () => {
        const one = found(
          await load({ "templates/a.tf": "1", "templates/b/c.tf": "2", "templates/b.tf": "3" }),
        )
        const other = found(
          await load({ "templates/b.tf": "3", "templates/b/c.tf": "2", "templates/a.tf": "1" }),
        )

        expect(other).toEqual(one)
      })

      it("keeps each path apart from the bytes and the paths around it", async () => {
        const hashes = await Promise.all(
          [
            { "templates/a": "bc" },
            { "templates/ab": "c" },
            { "templates/a": "", "templates/b": "" },
            { "templates/a-0:b": "" },
          ].map(async (tree) => found(await load(tree)).hash),
        )

        expect(new Set(hashes).size).toBe(hashes.length)
      })

      it("hashes a file apart from a folder whose whole hash input is that file's bytes", async () => {
        const folder = found(await load({ "templates/a": "bc" }))
        const file = found(await load({ "scripts/framing": "folder\n1:a-2:bc" }, "scripts/framing"))

        expect(file.hash).not.toBe(folder.hash)
      })

      it("gives a run each file's text under its path, dotfiles too, and leaves out each version control folder", async () => {
        const kept = {
          "templates/.config/lint.yml": "rules: []\n",
          "templates/.terraform-version": "1.9.0\n",
          "templates/main.tf": 'provider "aws" {}\n',
          "templates/modules/vars.tf": "variable x {}\n",
        }
        const loaded = found(
          await load({
            ...kept,
            "templates/.git/HEAD": "ref: refs/heads/main\n",
            "templates/.svn/entries": "12\n",
            "templates/modules/.hg/requires": "store\n",
          }),
        )
        const edited = found(await load({ ...kept, "templates/.terraform-version": "1.10.0\n" }))

        expect(loaded.texts).toEqual(new Map(Object.entries(kept)))
        expect(loaded.hash).toBe(found(await load(kept)).hash)
        expect(edited.hash).not.toBe(loaded.hash)
      })

      it("gives a run each file's bytes as read, and its permission bits, in a folder or named", async () => {
        const logo = bytes(0x89, 0x50, 0x00, 0xff, 0x0a)
        const loaded = found(
          await load({
            "templates/logo.png": { kind: "file", content: logo, mode: 0o644 },
            "templates/run.sh": { kind: "file", content: "echo hi\n", mode: 0o755 },
            "templates/owner.sh": { kind: "file", content: "x\n", mode: 0o744 },
            "templates/others.sh": { kind: "file", content: "y\n", mode: 0o655 },
            "templates/secret.key": { kind: "file", content: "k\n", mode: 0o600 },
            "templates/read-only.txt": { kind: "file", content: "r\n", mode: 0o444 },
          }),
        )
        const plain = (text: string) => ({ bytes: new TextEncoder().encode(text) })
        expect(loaded.fileBytes).toEqual(
          new Map([
            ["templates/logo.png", { bytes: logo, mode: 0o644 }],
            ["templates/others.sh", { ...plain("y\n"), mode: 0o655 }],
            ["templates/owner.sh", { ...plain("x\n"), mode: 0o744 }],
            ["templates/run.sh", { ...plain("echo hi\n"), mode: 0o755 }],
            ["templates/secret.key", { ...plain("k\n"), mode: 0o600 }],
            ["templates/read-only.txt", { ...plain("r\n"), mode: 0o444 }],
          ]),
        )
        const named = found(
          await load(
            { "scripts/a.sh": { kind: "file", content: "echo a\n", mode: 0o755 } },
            "scripts/a.sh",
          ),
        )
        expect(named.fileBytes).toEqual(
          new Map([["scripts/a.sh", { ...plain("echo a\n"), mode: 0o755 }]]),
        )
      })
    })

    describe("refuses a folder it can't take whole, at the prop", () => {
      it("a file 17 folders down is refused, naming the depth limit", async () => {
        const deep = nested("templates", RUNBOOK_FILE_LIMITS.depth + 1)

        refused(
          await load({ "templates/main.tf": "x", [`${deep}/f.tf`]: "edit me" }),
          `${deep} in it is over 16 folders deep`,
        )
      })

      it("a file 16 folders down is hashed", async () => {
        const deep = nested("templates", RUNBOOK_FILE_LIMITS.depth)
        const before = found(await load({ [`${deep}/f.tf`]: "1" }))
        const after = found(await load({ [`${deep}/f.tf`]: "2" }))

        expect(after.hash).not.toBe(before.hash)
      })

      it("a 2001st file is refused, naming the file limit", async () => {
        refused(
          await load(manyFiles("templates", RUNBOOK_FILE_LIMITS.entries + 1)),
          "names templates, which holds over 2000 files and folders",
        )
      })

      it("2000 files and folders are hashed, the last edited too", async () => {
        const tree = {
          ...manyFiles("templates", RUNBOOK_FILE_LIMITS.entries - 2),
          "templates/sub/z": "1",
        }
        const before = found(await load(tree))
        const after = found(await load({ ...tree, "templates/sub/z": "2" }))

        expect(before.texts.size).toBe(RUNBOOK_FILE_LIMITS.entries - 1)
        expect(after.hash).not.toBe(before.hash)
      })

      it("a file over 1 MiB is refused, named or in a folder, naming the limit", async () => {
        const big = "x".repeat(RUNBOOK_FILE_LIMITS.fileBytes + 1)

        const named = await load({ "scripts/big.sh": big }, "scripts/big.sh")
        const inFolder = await load({ "templates/big.txt": big })

        refused(named, "names scripts/big.sh, which is over 1 MiB")
        refused(inFolder, "templates/big.txt in it is over 1 MiB")
        expect([
          ...readsOf(named, "scripts/big.sh"),
          ...readsOf(inFolder, "templates/big.txt"),
        ]).toEqual([])
      })

      it("a file of 1 MiB is hashed", async () => {
        found(
          await load(
            { "scripts/full.sh": "x".repeat(RUNBOOK_FILE_LIMITS.fileBytes) },
            "scripts/full.sh",
          ),
        )
      })

      it("a folder over 8 MiB is refused, naming the limit; one of 8 MiB is hashed", async () => {
        const files = RUNBOOK_FILE_LIMITS.folderBytes / RUNBOOK_FILE_LIMITS.fileBytes
        const full: Tree = Object.fromEntries(
          Array.from({ length: files }, (_, i) => [
            `templates/f${i}`,
            "x".repeat(RUNBOOK_FILE_LIMITS.fileBytes),
          ]),
        )

        found(await load(full))
        const over = await load({ ...full, "templates/one-more": "x" })
        refused(over, "names templates, which holds over 8 MiB of files")
        expect(readsOf(over, "templates/one-more")).toEqual([])
      })

      it("a file that grows after it is measured is refused, not kept: past 1 MiB, or past 8 MiB in its folder", async () => {
        const growing =
          (relative: string, content: string) =>
          (fs: FileSystemShape, folder: string): FileSystemShape => {
            const file = path.join(folder, relative)
            let measured = false
            return {
              ...fs,
              stat: (at) =>
                fs.stat(at).pipe(
                  Effect.tap(() => {
                    if (at !== file || measured) return Effect.void
                    measured = true
                    return Effect.orDie(fs.writeFile(file, content))
                  }),
                ),
            }
          }
        const mib = RUNBOOK_FILE_LIMITS.fileBytes
        const nearlyFull: Tree = {
          ...Object.fromEntries(
            Array.from({ length: 7 }, (_, i) => [`templates/f${i}`, "x".repeat(mib)]),
          ),
          "templates/y": "x".repeat(mib - 1),
        }

        refused(
          await load(
            { "templates/z": "x" },
            "templates",
            growing("templates/z", "x".repeat(mib + 1)),
          ),
          "templates/z in it is over 1 MiB",
        )
        refused(
          await load(
            { ...nearlyFull, "templates/z": "x" },
            "templates",
            growing("templates/z", "xx"),
          ),
          "names templates, which holds over 8 MiB of files",
        )
      })

      it("a symbolic link in the folder is refused, so rewriting its target can't keep trust", async () => {
        const tree = {
          "templates/main.tf": "x",
          "templates/shared.tf": { kind: "link", to: "common/shared.tf" },
        } as const

        for (const shared of ["v1", "v2"]) {
          refused(
            await load({ ...tree, "common/shared.tf": shared }),
            "templates/shared.tf in it is neither a file nor a folder",
          )
        }
      })

      it("a symbolic link to a file outside the runbook's folder is refused, and the file is never read", async () => {
        const loaded = await load({
          "templates/main.tf": "x",
          "templates/secret.tf": { kind: "link", to: "../outside/secret.txt" },
          "../outside/secret.txt": "s3cr3t",
        })

        refused(loaded, "templates/secret.tf in it is neither a file nor a folder")
        const outside = path.resolve(loaded.folder, "../outside")
        const touched = loaded.calls.filter((call) =>
          call.args.some((arg) => typeof arg === "string" && path.resolve(arg).startsWith(outside)),
        )
        expect(touched).toEqual([])
      })

      it("a FIFO in the folder is refused, and never read", async () => {
        const loaded = await load({
          "templates/main.tf": "x",
          "templates/pipe": { kind: "special" },
        })
        refused(loaded, "templates/pipe in it is neither a file nor a folder")
        expect(readsOf(loaded, "templates/pipe")).toEqual([])
      })

      it("a file that is a symbolic link by the time it is read is refused, and what it points to is never read", async () => {
        const loaded = await load(
          {
            "templates/main.tf": "x",
            "templates/secret.tf": { kind: "link", to: "../outside/secret.txt" },
            "../outside/secret.txt": "s3cr3t",
          },
          "templates",
          swappedUnder(["templates/secret.tf"]),
        )
        refused(loaded, "templates/secret.tf")
      })

      it("a file that is a FIFO by the time it is measured or read is refused, and never waited on", async () => {
        for (const measured of [false, true]) {
          const loaded = await load(
            { "templates/main.tf": "x", "templates/pipe": { kind: "special" } },
            "templates",
            swappedUnder(["templates/pipe"], measured),
          )
          refused(loaded, "templates/pipe")
        }
      })

      it("a path in .git is refused, as written or through a link, and nothing in it is read", async () => {
        const tree = {
          ".git/hooks/pre-commit": "x",
          hooks: { kind: "link", to: ".git/hooks" },
        } as const
        for (const named of [".git/hooks", "hooks"]) {
          const loaded = await load(tree, named)
          refused(
            loaded,
            `names ${named}, which is in a folder git reads as a repository's own (.git)`,
          )
          expect(readsOf(loaded, ".git/hooks/pre-commit")).toEqual([])
        }
        refused(
          await load({ "store/hooks/x": "x", ".git": { kind: "link", to: "store" } }, ".git/hooks"),
          "names .git/hooks, which is in a folder git reads as a repository's own (.git)",
        )
      })

      it("a file that can't be read is refused, never counted as empty", async () => {
        refused(
          await load({
            "templates/main.tf": "x",
            "templates/secret.tf": { kind: "file", content: "hidden", mode: 0o000 },
          }),
          "templates/secret.tf in it can't be read",
        )
        refused(
          await load(
            { "scripts/a.sh": { kind: "file", content: "echo hi\n", mode: 0o000 } },
            "scripts/a.sh",
          ),
          "names scripts/a.sh, which can't be read",
        )
      })

      it("a path that can't be followed is refused as unreadable, never as missing", async () => {
        refused(
          await load(
            { "scripts/loop.sh": { kind: "link", to: "scripts/loop.sh" } },
            "scripts/loop.sh",
          ),
          "names scripts/loop.sh, which can't be read",
        )
      })

      it("a path in a runbook folder that can't be resolved is refused as unreadable, never as missing", async () => {
        refused(
          await load({ "scripts/a.sh": "echo hi\n" }, "scripts/a.sh", (fs, folder) => ({
            ...fs,
            realpath: (at) =>
              at === folder
                ? Effect.fail(new FileReadError({ path: at, cause: "permission denied" }))
                : fs.realpath(at),
          })),
          "names scripts/a.sh, which can't be read",
        )
      })

      it("a folder that can't be listed is refused", async () => {
        refused(
          await load({
            "templates/main.tf": "x",
            "templates/sub/inner.tf": "y",
            "templates/sub": { kind: "folder", mode: 0o000 },
          }),
          "templates/sub in it can't be read",
        )
      })
    })

    describe("refuses a script file that is not text, at the prop", () => {
      const script = (content: string | Uint8Array) =>
        load({ "scripts/a.sh": { kind: "file", content } }, "scripts/a.sh", undefined, "Sh")

      it("a script file that is not UTF-8 is refused, naming UTF-8, and never given to a run", async () => {
        refused(
          await script(bytes(0x65, 0x63, 0x68, 0x6f, 0x20, 0xff, 0x0a)),
          "names scripts/a.sh, which is not UTF-8 text",
          "must be UTF-8 text",
        )
        refused(await script(bytes(0x65, 0x63, 0x68, 0x6f, 0x20, 0xc3)), "is not UTF-8 text")
      })

      it("a script file holding a NUL is refused, naming the NUL, told before its UTF-8", async () => {
        refused(
          await script(bytes(0x65, 0x63, 0x68, 0x6f, 0x00, 0x0a)),
          "names scripts/a.sh, which holds a NUL byte",
          "with no NUL",
        )
        refused(await script(bytes(0xff, 0x00)), "which holds a NUL byte")
      })

      it("a script file of UTF-8 text is hashed and given whole: a literal replacement character, other scripts, emoji", async () => {
        const text = "echo caf\u00e9 \ufffd \u{1F600}\n"
        const loaded = found(await script(new TextEncoder().encode(text)))
        expect(loaded.texts).toEqual(new Map([["scripts/a.sh", text]]))
      })

      it("a template folder, or a file a block does not run as its script, may hold any bytes", async () => {
        found(
          await load({ "templates/logo.png": { kind: "file", content: bytes(0x89, 0x00, 0xff) } }),
        )
        const plain = found(
          await load(
            { "scripts/a.sh": { kind: "file", content: bytes(0x00, 0xff) } },
            "scripts/a.sh",
          ),
        )
        expect(plain.texts.get("scripts/a.sh")).toBe("\u0000\ufffd")
      })
    })
  })

  describe(`a runbook's folder, read for its scripts' copy, ${name}`, () => {
    const read = async (
      tree: Tree,
      homes: (folder: string) => ReadonlyArray<string> = () => [],
      at: (folder: string) => string = (folder) => folder,
      change: (fs: FileSystemShape, folder: string) => FileSystemShape = (fs) => fs,
    ) => {
      const { folder, fileSystem } = await subject.lay(tree)
      const calls: ServiceCall[] = []
      const result = await Effect.runPromise(
        readRunbookFolder(at(folder), { homeFolders: homes(folder) }).pipe(
          Effect.provide(
            Layer.succeed(FileSystem, recordFileSystem(change(fileSystem, folder), calls)),
          ),
        ),
      )
      return { result, calls, folder }
    }

    const copied = (result: RunbookFolderRead) => {
      if (result._tag !== "Read") throw new Error(`expected a copy, got ${JSON.stringify(result)}`)
      return {
        files: Object.fromEntries(
          [...result.files].map(([at, file]) => [
            at,
            { text: new TextDecoder().decode(file.bytes), mode: file.mode },
          ]),
        ),
        leftOut: result.leftOut,
      }
    }

    const readsUnder = (
      calls: ReadonlyArray<ServiceCall>,
      folder: string,
      names: ReadonlyArray<string>,
    ) =>
      calls.filter((call) => {
        const at = call.args[0]
        return (
          typeof at === "string" &&
          path
            .relative(folder, at)
            .split(path.sep)
            .some((part) => names.includes(part))
        )
      })

    const bytesRead = (calls: ReadonlyArray<ServiceCall>) =>
      calls.filter((call) => call.method.startsWith("readFile"))

    it("copies each file with its bytes and permission bits, an owner's execute bit among them", async () => {
      const { result } = await read({
        "runbook.mdx": "# Deploy\n",
        "scripts/run.sh": { kind: "file", content: "echo hi\n", mode: 0o755 },
        "scripts/lib.sh": { kind: "file", content: "lib\n", mode: 0o644 },
        "keys/key.pem": { kind: "file", content: "fake-key\n", mode: 0o600 },
        "empty.txt": "",
      })
      expect(copied(result)).toEqual({
        files: {
          "empty.txt": { text: "", mode: PermissionBits.make(0o644) },
          "keys/key.pem": { text: "fake-key\n", mode: PermissionBits.make(0o600) },
          "runbook.mdx": { text: "# Deploy\n", mode: PermissionBits.make(0o644) },
          "scripts/lib.sh": { text: "lib\n", mode: PermissionBits.make(0o644) },
          "scripts/run.sh": { text: "echo hi\n", mode: PermissionBits.make(0o755) },
        },
        leftOut: [],
      })
    })

    it("skips each folder a tool or version control makes, at any depth, uncounted, unlisted and unread", async () => {
      const SKIPPED = [
        ".git",
        ".svn",
        ".hg",
        "node_modules",
        ".terraform",
        ".terragrunt-cache",
        ".venv",
        "__pycache__",
        ".direnv",
      ]
      const { result, calls, folder } = await read({
        "runbook.mdx": "# Deploy\n",
        ...manyFiles("node_modules/pkg", RUNBOOK_FILE_LIMITS.entries + 1),
        ...Object.fromEntries(SKIPPED.map((skipped) => [`${skipped}/x`, "x"])),
        ...Object.fromEntries(SKIPPED.map((skipped) => [`modules/vpc/${skipped}/y`, "y"])),
        "modules/vpc/main.tf": "module\n",
      })
      expect(Object.keys(copied(result).files).sort()).toEqual([
        "modules/vpc/main.tf",
        "runbook.mdx",
      ])
      expect(copied(result).leftOut).toEqual([])
      expect(readsUnder(calls, folder, SKIPPED)).toEqual([])
    })

    it("skips the .DS_Store file Finder writes, at any depth, unlisted and unread", async () => {
      const { result, calls, folder } = await read({
        "runbook.mdx": "# Deploy\n",
        ".DS_Store": "finder\n",
        "scripts/.DS_Store": "finder\n",
        "scripts/lib.sh": "lib\n",
      })
      expect(Object.keys(copied(result).files).sort()).toEqual(["runbook.mdx", "scripts/lib.sh"])
      expect(copied(result).leftOut).toEqual([])
      expect(readsUnder(calls, folder, [".DS_Store"])).toEqual([])
    })

    it("leaves out each link, to a file or folder inside or a file outside, naming it, and follows none", async () => {
      const { result, calls, folder } = await read({
        "runbook.mdx": "# Deploy\n",
        "scripts/lib.sh": "lib\n",
        "lib.sh": { kind: "link", to: "scripts/lib.sh" },
        more: { kind: "link", to: "scripts" },
        "../outside.txt": "fake-outside-secret\n",
        outside: { kind: "link", to: "../outside.txt" },
      })
      expect(copied(result)).toEqual({
        files: {
          "runbook.mdx": { text: "# Deploy\n", mode: PermissionBits.make(0o644) },
          "scripts/lib.sh": { text: "lib\n", mode: PermissionBits.make(0o644) },
        },
        leftOut: [
          { path: "lib.sh", why: "link" },
          { path: "more", why: "link" },
          { path: "outside", why: "link" },
        ],
      })
      expect(
        calls.filter(
          (call) =>
            call.args[0] === path.join(folder, "..", "outside.txt") ||
            (call.method !== "isSymbolicLink" &&
              ["lib.sh", "more", "outside"].some(
                (link) => call.args[0] === path.join(folder, link),
              )),
        ),
      ).toEqual([])
    })

    it("leaves out a FIFO, naming it as neither a file nor a folder, and never reads it", async () => {
      const { result, calls, folder } = await read({
        "runbook.mdx": "# Deploy\n",
        pipe: { kind: "special" },
      })
      expect(copied(result)).toEqual({
        files: { "runbook.mdx": { text: "# Deploy\n", mode: PermissionBits.make(0o644) } },
        leftOut: [{ path: "pipe", why: "special" }],
      })
      expect(bytesRead(calls).filter((call) => call.args[0] === path.join(folder, "pipe"))).toEqual(
        [],
      )
    })

    it("leaves out a file that is a symbolic link by the time it is read, naming it a link, and follows it nowhere", async () => {
      const { result } = await read(
        {
          "runbook.mdx": "# Deploy\n",
          "../outside.txt": "fake-outside-secret\n",
          "lib.sh": { kind: "link", to: "../outside.txt" },
        },
        undefined,
        undefined,
        swappedUnder(["lib.sh"]),
      )
      expect(copied(result)).toEqual({
        files: { "runbook.mdx": { text: "# Deploy\n", mode: PermissionBits.make(0o644) } },
        leftOut: [{ path: "lib.sh", why: "link" }],
      })
    })

    it("leaves out a file that is a FIFO by the time it is measured or read, naming it as neither a file nor a folder, and never waits on it", async () => {
      for (const measured of [false, true]) {
        const { result } = await read(
          { "runbook.mdx": "# Deploy\n", pipe: { kind: "special" } },
          undefined,
          undefined,
          swappedUnder(["pipe"], measured),
        )
        expect(copied(result)).toEqual({
          files: { "runbook.mdx": { text: "# Deploy\n", mode: PermissionBits.make(0o644) } },
          leftOut: [{ path: "pipe", why: "special" }],
        })
      }
    })

    it("leaves out a file or folder it can't read, naming it, and copies the rest", async () => {
      const { result } = await read({
        "runbook.mdx": "# Deploy\n",
        "secret.txt": { kind: "file", content: "hidden", mode: 0o000 },
        "locked/inside.txt": "inside\n",
        locked: { kind: "folder", mode: 0o000 },
      })
      expect(copied(result)).toEqual({
        files: { "runbook.mdx": { text: "# Deploy\n", mode: PermissionBits.make(0o644) } },
        leftOut: [
          { path: "locked", why: "unreadable" },
          { path: "secret.txt", why: "unreadable" },
        ],
      })
    })

    it("leaves out a file over 1 MiB unread, naming it, and copies one of 1 MiB", async () => {
      const { result, calls, folder } = await read({
        "runbook.mdx": "# Deploy\n",
        "big.bin": { kind: "file", content: new Uint8Array(RUNBOOK_FILE_LIMITS.fileBytes + 1) },
        "fits.bin": { kind: "file", content: new Uint8Array(RUNBOOK_FILE_LIMITS.fileBytes) },
      })
      const { files, leftOut } = copied(result)
      expect(Object.keys(files).sort()).toEqual(["fits.bin", "runbook.mdx"])
      expect(leftOut).toEqual([{ path: "big.bin", why: "fileBytes" }])
      expect(
        bytesRead(calls).filter((call) => call.args[0] === path.join(folder, "big.bin")),
      ).toEqual([])
    })

    it.each([
      [
        "over 2,000 files and folders",
        "entries",
        manyFiles("many", RUNBOOK_FILE_LIMITS.entries + 1),
      ],
      [
        "over 8 MiB",
        "folderBytes",
        Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [
            `data/d${i}.bin`,
            { kind: "file", content: new Uint8Array(RUNBOOK_FILE_LIMITS.fileBytes) } as const,
          ]),
        ),
      ],
      [
        "over 16 folders deep",
        "depth",
        { [`${nested("deep", RUNBOOK_FILE_LIMITS.depth)}/f`]: "f" },
      ],
    ] as const)("gives no copy of a folder %s, having read no file", async (_, limit, tree) => {
      const { result, calls } = await read({ "runbook.mdx": "# Deploy\n", ...tree })
      expect(result).toMatchObject({ _tag: "OverLimit", limit })
      expect(bytesRead(calls)).toEqual([])
    })

    it("counts only the files it copies toward 8 MiB: not a skipped folder's, and not a file over 1 MiB", async () => {
      const mib = (n: number) => ({ kind: "file", content: new Uint8Array(n) }) as const
      const { result } = await read({
        "runbook.mdx": "# Deploy\n",
        ...Object.fromEntries(
          Array.from({ length: 7 }, (_, i) => [
            `data/d${i}.bin`,
            mib(RUNBOOK_FILE_LIMITS.fileBytes),
          ]),
        ),
        ...Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [
            `node_modules/m${i}.bin`,
            mib(RUNBOOK_FILE_LIMITS.fileBytes),
          ]),
        ),
        ...Object.fromEntries(
          Array.from({ length: 8 }, (_, i) => [
            `big/b${i}.bin`,
            mib(RUNBOOK_FILE_LIMITS.fileBytes + 1),
          ]),
        ),
      })
      const { files, leftOut } = copied(result)
      expect(Object.keys(files)).toHaveLength(8)
      expect(leftOut).toHaveLength(8)
      expect(leftOut.every(({ why }) => why === "fileBytes")).toBe(true)
    })

    it("copies a folder 16 deep, and one of exactly 2,000 files and folders", async () => {
      const deep = await read({ [`${nested("deep", RUNBOOK_FILE_LIMITS.depth - 1)}/f`]: "f" })
      expect(Object.keys(copied(deep.result).files)).toHaveLength(1)
      const many = await read(manyFiles("many", RUNBOOK_FILE_LIMITS.entries - 1))
      expect(Object.keys(copied(many.result).files)).toHaveLength(RUNBOOK_FILE_LIMITS.entries - 1)
    })

    it("copies a folder of exactly 8 MiB, and gives no copy of one that grows past it while it is read", async () => {
      const full = (last: string): Tree =>
        Object.fromEntries(
          Array.from({ length: 8 }, (_, i) => [
            `f${i}`,
            i === 7 ? last : "x".repeat(RUNBOOK_FILE_LIMITS.fileBytes),
          ]),
        )
      const exact = await read(full("x".repeat(RUNBOOK_FILE_LIMITS.fileBytes)))
      expect(Object.keys(copied(exact.result).files)).toHaveLength(8)
      const grown = await read(
        { ...full("x".repeat(RUNBOOK_FILE_LIMITS.fileBytes - 1)), z: "x" },
        undefined,
        undefined,
        (fs, folder) => ({
          ...fs,
          readFileBuffer: (at, bounded) =>
            at === path.join(folder, "f0")
              ? Effect.andThen(
                  Effect.orDie(fs.writeFile(path.join(folder, "z"), "xx")),
                  fs.readFileBuffer(at, bounded),
                )
              : fs.readFileBuffer(at, bounded),
        }),
      )
      expect(grown.result).toMatchObject({ _tag: "OverLimit", limit: "folderBytes" })
    })

    it("names what it leaves out in the order of the paths, whenever it found each", async () => {
      const { result } = await read({
        "runbook.mdx": "# Deploy\n",
        "a.txt": { kind: "file", content: "hidden", mode: 0o000 },
        "b/link": { kind: "link", to: "../runbook.mdx" },
        "b.link": { kind: "link", to: "runbook.mdx" },
      })
      expect(copied(result).leftOut.map((left) => left.path)).toEqual(["a.txt", "b.link", "b/link"])
    })

    it("walks neither the home folder, named through a link too, nor a root, listing nothing", async () => {
      const home = await read({ "runbook.mdx": "# Deploy\n" }, (folder) => [folder])
      expect(home.result).toEqual({ _tag: "NotWalked", why: "home" })
      expect(home.calls.filter((call) => call.method === "readdirWithTypes")).toEqual([])
      const linked = await read(
        { "runbook.mdx": "# Deploy\n", "../home": { kind: "link", to: "." } },
        (folder) => [path.join(folder, "..", "home")],
      )
      expect(linked.result).toEqual({ _tag: "NotWalked", why: "home" })
      const root = await read(
        { "runbook.mdx": "# Deploy\n" },
        () => [],
        () => "/",
      )
      expect(root.result).toEqual({ _tag: "NotWalked", why: "root" })
      expect(root.calls.filter((call) => call.method === "readdirWithTypes")).toEqual([])
    })

    it("walks no folder that is either of two home folders, such as HOME's and USERPROFILE's when they differ, and walks one that is neither", async () => {
      const tree = { "runbook.mdx": "# Deploy\n", "../elsewhere/x": "x" }
      const elsewhere = (folder: string) => path.join(folder, "..", "elsewhere")
      for (const homes of [
        (folder: string) => [elsewhere(folder), folder],
        (folder: string) => [folder, elsewhere(folder)],
        (folder: string) => [path.join(folder, "..", "missing"), folder],
      ]) {
        const { result, calls } = await read(tree, homes)
        expect(result).toEqual({ _tag: "NotWalked", why: "home" })
        expect(calls.filter((call) => call.method === "readdirWithTypes")).toEqual([])
      }
      const neither = await read(tree, (folder) => [elsewhere(folder), path.join(folder, "..")])
      expect(neither.result).toMatchObject({ _tag: "Read", leftOut: [] })
    })
  })
}
