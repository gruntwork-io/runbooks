import { describe, expect, it } from "bun:test"
import path from "node:path"

const KEEP_WRITES = path.join(import.meta.dirname, "main-writes.mjs")

/** The cap on what `keepWrites` keeps, as its callers are promised it. */
const CAP = 1024 * 1024

/** Where the child says what its script returned, after everything it wrote. */
const REPORT = "\nreport:"

/**
 * A process that runs `body`, an expression for an async function's result,
 * and says what it gave. Each write the body makes waits for its callback,
 * so what it writes lands in order.
 */
const program = (body: string) => `
import { spawnSync } from "node:child_process"
import { keepWrites } from ${JSON.stringify(KEEP_WRITES)}
const wrote = (stream, chunk) => new Promise((resolve) => stream.write(chunk, resolve))
const report = await (async () => {${body}})()
process.stdout.write(${JSON.stringify(REPORT)} + JSON.stringify(report))
`

async function run<Report>(body: string) {
  const child = Bun.spawn([process.execPath, "--eval", program(body)], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  await child.exited
  const at = stdout.indexOf(REPORT)
  if (at === -1)
    throw new Error(
      `The child ended (${child.exitCode}) without a report.\nstdout: ${stdout}\nstderr: ${stderr}`,
    )
  return {
    stdout: stdout.slice(0, at),
    stderr,
    report: JSON.parse(stdout.slice(at + REPORT.length)) as Report,
  }
}

/**
 * Two lines written to standard error with another process's line between
 * them, as Chromium's GPU process does to Electron's main, then bytes to
 * standard output. Gives what `keepWrites` kept.
 */
const INTERLEAVED = `
  const kept = keepWrites([process.stdout, process.stderr])
  await wrote(process.stderr, "main: first\\n")
  spawnSync("sh", ["-c", "echo chromium: between >&2"], { stdio: "inherit" })
  await wrote(process.stderr, "main: second\\n")
  await wrote(process.stdout, Buffer.from("main: bytes\\n"))
  return kept()
`

describe("keepWrites", () => {
  it("keeps main's lines whole and in order, without the line another process wrote between them", async () => {
    const { stderr, report } = await run<string>(INTERLEAVED)
    // The stream a parent reads has the other process's line in the middle,
    // so a multi-line message of main's is not in it as one string.
    expect(stderr).toBe("main: first\nchromium: between\nmain: second\n")
    expect(stderr).not.toContain("main: first\nmain: second\n")
    expect(report).toBe("main: first\nmain: second\nmain: bytes\n")
  })

  it("passes each write on to its stream, with its callback", async () => {
    const { stdout, stderr } = await run<string>(INTERLEAVED)
    expect(stdout).toBe("main: bytes\n")
    expect(stderr).toContain("main: second\n")
  })

  it("answers a write as its stream did, and keeps nothing of one the stream refuses", async () => {
    const { report } = await run<{
      readonly accepted: boolean
      readonly backedUp: boolean
      readonly refusal: string
      readonly kept: string
    }>(`
      const accepting = { write: () => true }
      const backedUp = { write: () => false }
      const refusing = {
        write() {
          throw new Error("refused")
        },
      }
      const kept = keepWrites([accepting, backedUp, refusing])
      let refusal = ""
      try {
        refusing.write("never written\\n")
      } catch (error) {
        refusal = error.message
      }
      return {
        accepted: accepting.write("accepted\\n"),
        backedUp: backedUp.write("backed up\\n"),
        refusal,
        kept: kept(),
      }
    `)
    expect(report).toEqual({
      accepted: true,
      backedUp: false,
      refusal: "refused",
      kept: "accepted\nbacked up\n",
    })
  })

  it("keeps only the last 1 MiB of a longer session, from the start of a line", async () => {
    const { report } = await run<string>(`
      const kept = keepWrites([process.stderr])
      for (let n = 0; n < 2000; n++)
        await wrote(process.stderr, "line " + n + " " + "x".repeat(1000) + "\\n")
      return kept()
    `)
    const lines = report.split("\n")
    expect(lines.pop()).toBe("")
    const numbers = lines.map((line) => line.match(/^line (\d+) x{1000}$/)?.[1])
    // Each line whole, in order, up to the last written, and the cap used to within a line.
    const first = 1999 - numbers.length + 1
    expect(numbers).toEqual(numbers.map((_, i) => String(first + i)))
    expect(first).toBeGreaterThan(0)
    expect(report.length).toBeLessThanOrEqual(CAP)
    expect(report.length).toBeGreaterThan(CAP - 1100)
  })

  it("keeps the last 1 MiB of one line longer than that, cut inside it", async () => {
    const { report } = await run<string>(`
      const kept = keepWrites([process.stderr])
      await wrote(process.stderr, "a".repeat(${CAP}) + "z".repeat(10))
      return kept()
    `)
    expect(report.length).toBe(CAP)
    expect(report.endsWith("a" + "z".repeat(10))).toBe(true)
  })
})
