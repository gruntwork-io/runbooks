import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import * as nodeFs from "node:fs"
import * as os from "node:os"
import * as nodePath from "node:path"
import { Effect } from "effect"
import { readGeneratedFiles } from "@runbooks/core/domain/files/generated"
import { NodeFileSystemLive } from "../../../layers/NodeFileSystem.ts"

let root = ""
const at = (...parts: string[]) => nodePath.join(root, ...parts)

beforeEach(() => {
  root = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "runbooks-generated-")))
  nodeFs.mkdirSync(at("outside", "deep"), { recursive: true })
  nodeFs.writeFileSync(at("outside", "secret.txt"), "secret")
  nodeFs.writeFileSync(at("outside", "deep", "key.pem"), "key")
  nodeFs.mkdirSync(at("generated", "vpc"), { recursive: true })
  nodeFs.mkdirSync(at("generated", "repo", ".git"), { recursive: true })
  nodeFs.writeFileSync(at("generated", "main.tf"), "resource {}\n")
  nodeFs.writeFileSync(at("generated", "vpc", "vpc.tf"), Buffer.from([0x76, 0x00, 0x70]))
  nodeFs.writeFileSync(at("generated", "repo", ".git", "config"), "[core]")
  nodeFs.symlinkSync(at("outside", "secret.txt"), at("generated", "leak.txt"))
  nodeFs.symlinkSync(at("outside"), at("generated", "linked"))
})

afterEach(() => {
  nodeFs.rmSync(root, { recursive: true, force: true })
})

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

const read = (folder: string) =>
  Effect.runPromise(readGeneratedFiles(folder).pipe(Effect.provide(NodeFileSystemLive)))

describe("reading the generated folder on disk", () => {
  it("lists its regular files with their bytes, and follows no link out of it", async () => {
    const generated = await read(at("generated"))
    expect(generated).toEqual({
      folder: at("generated"),
      files: [
        {
          path: "main.tf",
          size: 12,
          content: { _tag: "Text", text: "resource {}\n" },
          hash: sha256("resource {}\n"),
        },
        { path: "vpc/vpc.tf", size: 3, content: { _tag: "Binary" }, hash: sha256("v\0p") },
      ],
    })
    expect(JSON.stringify(generated)).not.toContain("secret")
    expect(JSON.stringify(generated)).not.toContain("key")
  })

  it("fails naming the folder when it, or a folder in it, can't be listed, and reads it once opened again", async () => {
    if (process.getuid?.() === 0) return
    for (const locked of [at("generated", "vpc"), at("generated")]) {
      nodeFs.chmodSync(locked, 0o000)
      try {
        expect(await read(at("generated")).catch((error: unknown) => error)).toMatchObject({
          _tag: "GeneratedFolderUnreadable",
          folder: at("generated"),
          message: expect.stringContaining("could not be listed"),
        })
      } finally {
        nodeFs.chmodSync(locked, 0o755)
      }
      const { files } = await read(at("generated"))
      expect(files.map((file) => file.path)).toEqual(["main.tf", "vpc/vpc.tf"])
    }
  })

  it("is empty while the folder is not there", async () => {
    expect(await read(at("not-yet"))).toEqual({ folder: at("not-yet"), files: [] })
  })
})
