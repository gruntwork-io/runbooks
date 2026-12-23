import { afterAll, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const HARNESS = path.resolve(import.meta.dir, "../../test-utils/wasmLoadUnderNode.ts")
const VENDORED = path.resolve(import.meta.dir, "../../../../../resources/wasm")

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "runbooks-wasm-path-"))
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("the boilerplate WASM loaded under Node, which reads a path it imports as a URL", () => {
  it("loads from a folder whose name holds `%20` and `#`, not the file `a b ` beside it", async () => {
    const folder = path.join(root, "a%20b #1")
    fs.mkdirSync(folder)
    for (const file of ["wasm_exec.js", "boilerplate-full.wasm.br"])
      fs.copyFileSync(path.join(VENDORED, file), path.join(folder, file))
    fs.writeFileSync(path.join(root, "a b "), 'throw new Error("the decoy loaded")\n')
    const built = await Bun.build({
      entrypoints: [HARNESS],
      outdir: path.join(root, "built"),
      target: "node",
      naming: "[name].mjs",
    })
    if (!built.success) throw new AggregateError(built.logs, "The harness did not build.")
    const node = Bun.which("node")
    if (node === null) throw new Error("node is not on PATH, which the test needs.")

    const child = Bun.spawn([node, path.join(root, "built", "wasmLoadUnderNode.mjs"), folder], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    expect({ stdout, stderr, code }).toEqual({ stdout: "rendered\n", stderr: "", code: 0 })
  }, 90_000)
})
