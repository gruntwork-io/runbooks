import { describe, expect, it } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { FileReadError } from "../../errors/index.ts"
import { type GeneratedFile, GeneratedFiles, LIMITS } from "../../engine/protocol.ts"
import { FileSystem, type FileSystemShape } from "../../services/FileSystem.ts"
import { testFileSystem } from "../../test-utils/TestFileSystem.ts"
import { GENERATED_WALK_LIMIT, hashOf, readGeneratedFiles } from "./generated.ts"

const FOLDER = "/work/s1/generated"

/** The folder holding `files`, by their paths in it, on `change`d filesystem. */
const read = (
  files: Record<string, string | Uint8Array>,
  change: (fs: FileSystemShape) => Partial<FileSystemShape> = () => ({}),
) => {
  const base = testFileSystem(
    Object.fromEntries(
      Object.entries(files).map(([path, content]) => [`${FOLDER}/${path}`, content]),
    ),
    [FOLDER],
  )
  return Effect.runPromise(
    readGeneratedFiles(FOLDER).pipe(
      Effect.provide(Layer.succeed(FileSystem, { ...base, ...change(base) })),
    ),
  )
}

/** Each file's path and its content's tag. */
const tags = (generated: GeneratedFiles) =>
  generated.files.map(({ path, content }) => [path, content._tag])

describe("reading the generated folder", () => {
  it("gives each file by its path in the folder, in path order, with its size and text", async () => {
    const generated = await read({
      "vpc/main.tf": 'resource "aws_vpc" "main" {}\n',
      "README.md": "# VPC\n",
      "vpc/variables.tf": "",
      "Zeta.txt": "z",
    })
    const text = (path: string, size: number, of: string): GeneratedFile => ({
      path,
      size,
      content: { _tag: "Text", text: of },
      hash: hashOf(of),
    })
    expect(generated).toEqual({
      folder: FOLDER,
      files: [
        text("README.md", 6, "# VPC\n"),
        text("Zeta.txt", 1, "z"),
        text("vpc/main.tf", 29, 'resource "aws_vpc" "main" {}\n'),
        text("vpc/variables.tf", 0, ""),
      ],
    })
    // The SHA-256 of the text, in lowercase hex.
    expect(hashOf("z")).toBe("594e519ae499312b29433b7dd8a97ff068defcba9755b6d5d00e84c524d67b06")
    // What the engine gives, the protocol takes.
    expect(Schema.decodeUnknownSync(GeneratedFiles)(generated)).toEqual(generated)
  })

  it("is empty while the folder is not there, and lists no file outside it", async () => {
    const files = testFileSystem({ "/work/s1/other.txt": "x", "/work/s1/generatedX/a": "y" })
    const generated = await Effect.runPromise(
      readGeneratedFiles(FOLDER).pipe(Effect.provide(Layer.succeed(FileSystem, files))),
    )
    expect(generated).toEqual({ folder: FOLDER, files: [] })
  })

  it("gives a file with a NUL byte as binary, and one over the bound as too large, without its text", async () => {
    const large = "x".repeat(LIMITS.maxGeneratedFileBytes + 1)
    const largest = "y".repeat(LIMITS.maxGeneratedFileBytes)
    const generated = await read({
      "logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x1a]),
      "big.log": large,
      "max.log": largest,
    })
    // A file read has its hash, binary or not; one too large to read has none.
    expect(generated.files).toEqual([
      { path: "big.log", size: large.length, content: { _tag: "TooLarge" } },
      {
        path: "logo.png",
        size: 6,
        content: { _tag: "Binary" },
        hash: hashOf(
          new TextDecoder().decode(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x1a])),
        ),
      },
      {
        path: "max.log",
        size: largest.length,
        content: { _tag: "Text", text: largest },
        hash: hashOf(largest),
      },
    ])
  })

  it("gives a file that grew past the bound after it was listed as too large, without its text", async () => {
    const grown = "x".repeat(LIMITS.maxGeneratedFileBytes + 1)
    const generated = await read({ "grown.log": grown }, (fs) => ({
      walk: (dir) => fs.walk(dir).pipe(Stream.map((entry) => ({ ...entry, size: 1 }))),
    }))
    expect(generated.files).toEqual([{ path: "grown.log", size: 1, content: { _tag: "TooLarge" } }])
  })

  it("lists nothing in a folder git reads as .git, in any case or spelling", async () => {
    const generated = await read({
      "repo/.git/config": "[core]",
      "repo/.GIT/HEAD": "ref",
      "repo/git~1/index": "i",
      ".git": "gitdir: elsewhere",
      "repo/main.tf": "m",
      "repo/.github/ci.yml": "c",
    })
    expect(tags(generated)).toEqual([
      ["repo/.github/ci.yml", "Text"],
      ["repo/main.tf", "Text"],
    ])
  })

  it("lists the first files it finds up to the bound, and says there are more", async () => {
    const many = Object.fromEntries(
      Array.from({ length: LIMITS.maxGeneratedFiles + 2 }, (_, i) => [
        `f${String(i).padStart(4, "0")}`,
        "x",
      ]),
    )
    const generated = await read(many)
    expect(generated.files).toHaveLength(LIMITS.maxGeneratedFiles)
    expect(generated.files.at(-1)?.path).toBe(
      `f${String(LIMITS.maxGeneratedFiles - 1).padStart(4, "0")}`,
    )
    expect(generated.truncated).toBe(true)

    const all = await read(
      Object.fromEntries(Object.entries(many).slice(0, LIMITS.maxGeneratedFiles)),
    )
    expect(all.files).toHaveLength(LIMITS.maxGeneratedFiles)
    expect(all.truncated).toBeUndefined()
  })

  it("stops walking after its bound of entries, files in .git counted too, and says there may be more", async () => {
    const git = Object.fromEntries(
      Array.from({ length: GENERATED_WALK_LIMIT }, (_, i) => [`repo/.git/objects/${i}`, "o"]),
    )
    const generated = await read({ ...git, "zz-after.txt": "late" })
    expect(generated.files).toEqual([])
    expect(generated.truncated).toBe(true)

    const within = await read({ ...git, "zz-after.txt": "late" }, (fs) => ({
      walk: (dir) => fs.walk(dir).pipe(Stream.drop(1)),
    }))
    expect(tags(within)).toEqual([["zz-after.txt", "Text"]])
    expect(within.truncated).toBeUndefined()
  })

  it("leaves out a text that would take the answer past its bound of characters, and gives a later one that fits", async () => {
    const largest = "x".repeat(LIMITS.maxGeneratedFileBytes)
    const filling = LIMITS.maxGeneratedChars / LIMITS.maxGeneratedFileBytes
    const files = Object.fromEntries(
      Array.from({ length: filling - 1 }, (_, i) => [`a${i}.txt`, largest]),
    )
    const generated = await read({
      ...files,
      "b-almost.txt": "y".repeat(LIMITS.maxGeneratedFileBytes - 1),
      "c-over.txt": "zz",
      "d-fits.txt": "w",
    })
    expect(tags(generated).slice(filling - 1)).toEqual([
      ["b-almost.txt", "Text"],
      ["c-over.txt", "Skipped"],
      ["d-fits.txt", "Text"],
    ])
    // Left out of the answer, but read: it has its hash.
    expect(generated.files[filling]?.hash).toBe(hashOf("zz"))
    expect(Schema.decodeUnknownSync(GeneratedFiles)(generated).files).toHaveLength(filling + 2)
  })

  it("gives a file it can't read, or that went after it was listed, as unreadable, and reads the rest", async () => {
    const generated = await read({ "a.txt": "a", "gone.txt": "g", "locked.txt": "l" }, (fs) => ({
      readFileUpTo: (path, maxBytes) =>
        path.endsWith("/locked.txt")
          ? Effect.fail(new FileReadError({ path, cause: "permission denied" }))
          : fs.readFileUpTo(path.endsWith("/gone.txt") ? `${path}.removed` : path, maxBytes),
    }))
    // One not read has no hash.
    expect(generated.files.map(({ path, content, hash }) => [path, content, hash])).toEqual([
      ["a.txt", { _tag: "Text", text: "a" }, hashOf("a")],
      ["gone.txt", { _tag: "Unreadable", reason: "It is no longer there." }, undefined],
      ["locked.txt", { _tag: "Unreadable", reason: "It could not be read." }, undefined],
    ])
  })

  it("does not read a file that leads outside the folder by the time it reads it", async () => {
    const generated = await read({ "a.txt": "a", "swapped.txt": "s" }, (fs) => ({
      isContainedInReal: (path, container) =>
        path.endsWith("/swapped.txt")
          ? Effect.succeed(false)
          : fs.isContainedInReal(path, container),
      readFileUpTo: (path, maxBytes) =>
        path.endsWith("/swapped.txt")
          ? Effect.die("read a file outside")
          : fs.readFileUpTo(path, maxBytes),
    }))
    expect(generated.files.map(({ content, hash }) => [content, hash])).toEqual([
      [{ _tag: "Text", text: "a" }, hashOf("a")],
      [{ _tag: "Unreadable", reason: "It leads outside the generated folder." }, undefined],
    ])
  })

  it("fails with the folder when it can't be listed", async () => {
    const failed = await Effect.runPromise(
      Effect.flip(
        readGeneratedFiles(FOLDER).pipe(
          Effect.provide(
            Layer.succeed(FileSystem, {
              ...testFileSystem({}, [FOLDER]),
              walk: (dir) => Stream.fail(new FileReadError({ path: dir, cause: "EACCES" })),
            }),
          ),
        ),
      ),
    )
    expect(failed).toMatchObject({
      _tag: "GeneratedFolderUnreadable",
      folder: FOLDER,
      message: `The generated folder ${FOLDER}, or a folder in it, could not be listed.`,
    })
  })
})
