import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { spawn } from "node:child_process"
import * as nodeFs from "node:fs"
import { createServer } from "node:net"
import * as os from "node:os"
import * as nodePath from "node:path"

// GitAuth's testdata through the `runbooks test` entry point, as an author
// runs it: the real registry, GitAuth's provider at face value as the entry
// point serves it, a real bash, the real file system. Each folder's
// runbook_test.yml says which blocks sign in, which are skipped with
// nothing to find, and which show an error.
//
// It runs with only PATH from this process's environment, and a home and a
// temporary folder of its own, so no token or gh login of the person's
// reaches it. Ahead on PATH are a gh and a glab that only note that they
// ran, and every request goes to a proxy here that notes it and refuses
// it: `runbooks test` sends no token anywhere and runs neither CLI.

const MAIN = nodePath.resolve(import.meta.dirname, "../../packages/cli/src/main.ts")
const TESTDATA = nodePath.join(import.meta.dirname, "testdata")

/**
 * The first line of each request the proxy here was sent: a CONNECT names
 * its host. It refuses each one. The app engine's test and the runbooks mcp
 * test have the same: the core, which all three may import, does no I/O.
 */
const requests: string[] = []
const proxy = createServer((socket) => {
  socket.once("data", (data) => {
    requests.push(data.toString().split("\r\n")[0] ?? "")
    socket.destroy()
  })
})
let proxyUrl = ""

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    proxy.listen(0, "127.0.0.1", resolve)
  })
  const address = proxy.address()
  proxyUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`
})
afterAll(() => {
  proxy.close()
})

const runbooksTest = async (runbook: string) => {
  const folder = nodeFs.realpathSync(
    nodeFs.mkdtempSync(nodeFs.realpathSync(os.tmpdir()) + "/runbooks-git-auth-cli-"),
  )
  const bin = nodePath.join(folder, "bin")
  const ran = nodePath.join(folder, "cli-ran")
  nodeFs.mkdirSync(bin)
  for (const cli of ["gh", "glab"])
    nodeFs.writeFileSync(nodePath.join(bin, cli), `#!/bin/sh\necho ${cli} >> "${ran}"\nexit 1\n`, {
      mode: 0o755,
    })
  try {
    const child = spawn(
      "/bin/bash",
      [
        "-c",
        'exec env -i PATH="$1:$PATH" HOME="$2" TMPDIR="$2" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 HTTPS_PROXY="$3" HTTP_PROXY="$3" bun "$4" test "$5"',
        "-",
        bin,
        folder,
        proxyUrl,
        MAIN,
        runbook,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    )
    let out = ""
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString()))
    const code = await new Promise<number | null>((resolve) => {
      child.on("close", resolve)
    })
    return { code, out, cliRan: nodeFs.existsSync(ran) ? nodeFs.readFileSync(ran, "utf8") : "" }
  } finally {
    nodeFs.rmSync(folder, { recursive: true, force: true })
  }
}

describe("runbooks test, on GitAuth's testdata", () => {
  const RUNBOOKS = [
    "detect",
    "methods",
    "misconfigured",
    "other-instance",
    "prefixed",
    "provider-from-input",
    "values",
  ]

  it("finds its runbooks", () => {
    expect(nodeFs.readdirSync(TESTDATA).sort()).toEqual(RUNBOOKS)
  })

  for (const name of RUNBOOKS)
    it(`passes ${name}, sending nothing and running neither CLI`, async () => {
      const { code, out, cliRan } = await runbooksTest(nodePath.join(TESTDATA, name))
      expect(out).toMatch(/Results: \d passed, 0 failed, 0 skipped/)
      expect(code).toBe(0)
      expect(cliRan).toBe("")
      expect(requests).toEqual([])
    }, 60_000)
})
