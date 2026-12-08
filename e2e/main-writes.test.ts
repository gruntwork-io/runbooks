import { describe, expect, it } from "bun:test"
import path from "node:path"

const KEEP_WRITES = path.join(import.meta.dirname, "main-writes.mjs")

/** Where the child says what `keepWrites` kept, after everything it wrote. */
const KEPT = "\nkept:"

/**
 * A process that writes two lines to its standard error, with another
 * process writing a third to the same descriptor between them, as
 * Chromium's GPU process does to Electron's main, then a chunk of bytes to
 * its standard output. Each write waits for its callback, so the lines land
 * in this order.
 */
const SCRIPT = `
import { spawnSync } from "node:child_process"
import { keepWrites } from ${JSON.stringify(KEEP_WRITES)}
const kept = keepWrites([process.stdout, process.stderr])
const wrote = (stream, chunk) => new Promise((resolve) => stream.write(chunk, resolve))
await wrote(process.stderr, "main: first\\n")
spawnSync("sh", ["-c", "echo chromium: between >&2"], { stdio: "inherit" })
await wrote(process.stderr, "main: second\\n")
await wrote(process.stdout, Buffer.from("main: bytes\\n"))
process.stdout.write(${JSON.stringify(KEPT)} + JSON.stringify(kept()))
`

async function run() {
  const child = Bun.spawn([process.execPath, "--eval", SCRIPT], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await child.exited
  const at = stdout.indexOf(KEPT)
  if (at === -1)
    throw new Error(
      `The child ended (${child.exitCode}) without saying what it kept.\nstdout: ${stdout}\nstderr: ${stderr}`,
    )
  return {
    stdout: stdout.slice(0, at),
    stderr,
    kept: JSON.parse(stdout.slice(at + KEPT.length)) as string,
  }
}

describe("keepWrites", () => {
  it("keeps main's lines whole and in order, without the line another process wrote between them", async () => {
    const { stderr, kept } = await run()
    // The stream a parent reads has the other process's line in the middle,
    // so a multi-line message of main's is not in it as one string.
    expect(stderr).toBe("main: first\nchromium: between\nmain: second\n")
    expect(stderr).not.toContain("main: first\nmain: second\n")
    expect(kept).toBe("main: first\nmain: second\nmain: bytes\n")
  })

  it("passes each write on, with its callback", async () => {
    const { stdout, stderr } = await run()
    expect(stdout).toBe("main: bytes\n")
    expect(stderr).toContain("main: second\n")
  })
})
