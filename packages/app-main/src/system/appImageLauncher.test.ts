import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { renderAppImageLauncher } from "./cliInstall.ts"

/** Past any wait on a busy machine; the stand-ins stay for longer, so one that is left is seen. */
const LONGEST = 15_000

const script = (...lines: string[]) => ["#!/bin/sh", ...lines, ""].join("\n")

// Answers --appimage-mount as an AppImage's runtime does: prints the mount's folder and stays.
const IMAGE = script(
  'here=$(cd "$(dirname "$0")" && pwd)',
  `[ "$1" = --appimage-mount ] || { printf '[%s]\\n' "$@" > "$here/app.tmp"; mv "$here/app.tmp" "$here/app.log"; exit 0; }`,
  '[ -z "${APPIMAGE_EXTRACT_AND_RUN-}" ] || { echo extracted > "$here/app.log"; exit 0; }',
  'echo $$ > "$here/mounter.pid"',
  'case "${MODE-}" in',
  '  nofuse) echo "dlopen(): error loading libfuse.so.2" >&2; exit 127 ;;',
  '  broken) echo; echo "Cannot mount AppImage, please check your FUSE setup."; mkdir "$here/empty"; echo "$here/empty" ;;',
  '  slow) sleep 1; echo "$here/inside" ;;',
  '  *) echo "$here/inside" ;;',
  "esac",
  "exec sleep 60",
)

const PROGRAM = script(
  ': > "$HERE/ran"',
  'image=$(cat "$HERE/mounter.pid")',
  `printf 'pid %s\\n' "$$"`,
  `for a in "$@"; do printf '[%s]\\n' "$a"; done`,
  'if [ "${2-}" = names ]; then',
  `  printf '%s\\n' "$app" "$program" "$mount" "$session" "$pipes" "$line"`,
  "  exit 0",
  "fi",
  'case "${2-}" in',
  "  die) echo ready; exec sleep 60 ;;",
  "  cleanup)",
  `    trap 'sleep 0.5; ps -o stat= -p "$image" > "$HERE/during"; exit 9' TERM HUP`,
  "    ;;",
  "esac",
  'if [ -n "${2-}" ]; then',
  "  echo ready",
  "  i=0",
  '  while [ ! -e "$HERE/go" ] && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i + 1)); done',
  "  exit 0",
  "fi",
  "cat",
  "echo err-noise >&2",
  "exit 7",
)

describe.skipIf(process.platform === "win32")("the AppImage's launcher", () => {
  let tmp = ""
  let here = ""
  let launcher = ""
  let env: NodeJS.ProcessEnv = {}
  const started: ChildProcess[] = []

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-appimage-")))
    here = path.join(tmp, "im age's $HOME")
    const image = path.join(here, "Runbooks.AppImage")
    const program = path.join(here, "inside/resources/bin/runbooks-test")
    fs.mkdirSync(path.dirname(program), { recursive: true })
    fs.writeFileSync(image, IMAGE, { mode: 0o755 })
    fs.writeFileSync(program, PROGRAM, { mode: 0o755 })
    launcher = path.join(tmp, "runbooks")
    fs.writeFileSync(launcher, renderAppImageLauncher(image), { mode: 0o755 })
    fs.mkdirSync(path.join(tmp, "tmp"))
    const bin = path.join(tmp, "bin")
    fs.mkdirSync(bin)
    if (process.platform === "darwin") {
      fs.writeFileSync(
        path.join(bin, "setsid"),
        script(`exec perl -MPOSIX -e 'POSIX::setsid(); exec { $ARGV[0] } @ARGV' -- "$@"`),
        { mode: 0o755 },
      )
    }
    env = { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, TMPDIR: path.join(tmp, "tmp"), HERE: here }
  })

  afterEach(() => {
    for (const child of started.splice(0)) child.kill("SIGKILL")
    const image = imagePid()
    if (image !== undefined && running(image)) process.kill(image, "SIGKILL")
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  function imagePid(): number | undefined {
    const file = path.join(here, "mounter.pid")
    return fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : undefined
  }

  const ps = (...args: string[]) =>
    spawnSync("ps", args, { encoding: "utf8", timeout: 5_000 }).stdout.trim()

  function running(pid: number): boolean {
    const state = ps("-o", "stat=", "-p", String(pid))
    return state !== "" && !state.startsWith("Z")
  }

  async function within<T>(promise: Promise<T>, what: string): Promise<T> {
    const limit = Bun.sleep(LONGEST).then(() => {
      throw new Error(`${what} did not happen.`)
    })
    return Promise.race([promise, limit])
  }

  async function until(done: () => boolean): Promise<boolean> {
    const deadline = Date.now() + LONGEST
    while (!done() && Date.now() < deadline) await Bun.sleep(20)
    return done()
  }

  /** The image, the watcher and the FIFOs' folder: none may stay. */
  async function expectNothingLeft() {
    const image = imagePid()
    expect(image).toBeDefined()
    expect(await until(() => !running(image!))).toBe(true)
    expect(await until(() => !ps("-axww", "-o", "args=").includes(tmp))).toBe(true)
    expect(fs.readdirSync(path.join(tmp, "tmp"))).toEqual([])
  }

  function start(args: string[], extra: NodeJS.ProcessEnv = {}) {
    const child = spawn(launcher, args, { env: { ...env, ...extra }, detached: true })
    started.push(child)
    let out = ""
    let err = ""
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()))
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.on("close", (code, signal) => resolve({ code, signal }))
      },
    )
    const end = async () => ({ ...(await within(closed, "The launcher's end")), out, err })
    const ready = () => until(() => out.includes("ready"))
    return { child, end, ready, out: () => out }
  }

  const words = ["a b", "it's", "*", "$HOME", "", `"q"`]

  it.each(["mcp", "test", "validate"])(
    "%s runs the program in the mounted image with the input, output, errors and exit code",
    async (word) => {
      const run = start([word, "", ...words])
      run.child.stdin.end("one\ntwo\n")
      const result = await run.end()
      const given = [word, "", ...words].map((a) => `[${a}]\n`).join("")
      expect(result.out).toBe(`pid ${run.child.pid}\n${given}one\ntwo\n`)
      expect(result.err).toBe("err-noise\n")
      expect(result.code).toBe(7)
      expect(fs.existsSync(path.join(here, "app.log"))).toBe(false)
      await expectNothingLeft()
    },
    20_000,
  )

  it("leaves the program the caller's own variables, whatever their names", async () => {
    const names = ["app", "program", "mount", "session", "pipes", "line"]
    const callers = Object.fromEntries(names.map((name) => [name, `the caller's ${name}`]))
    const result = await start(["test", "names"], callers).end()
    expect(result.out.split("\n").slice(3, -1)).toEqual(Object.values(callers))
    await expectNothingLeft()
  }, 20_000)

  it("leaves nothing when it is ended while the image is still mounting", async () => {
    const run = start(["mcp"], { MODE: "slow" })
    expect(await until(() => imagePid() !== undefined)).toBe(true)
    run.child.kill("SIGTERM")
    expect((await run.end()).signal).toBe("SIGTERM")
    await expectNothingLeft()
    expect(fs.existsSync(path.join(here, "ran"))).toBe(false)
  }, 20_000)

  it("ends the mount after a program whose input was closed", async () => {
    const run = start(["mcp"])
    run.child.stdin.end()
    expect((await run.end()).code).toBe(7)
    await expectNothingLeft()
  }, 20_000)

  it.each([[[]], [["./test"]], [["x", "mcp"]], [["MCP"]]])(
    "opens the image itself for %j",
    async (args) => {
      expect((await start(args).end()).code).toBe(0)
      const log = path.join(here, "app.log")
      expect(await until(() => fs.existsSync(log))).toBe(true)
      expect(imagePid()).toBeUndefined()
    },
    20_000,
  )

  it.each(["SIGTERM", "SIGINT", "SIGHUP", "SIGKILL"] as const)(
    "is the program, so %s ends it, and the mount goes too",
    async (signal) => {
      const run = start(["mcp", "die"])
      expect(await run.ready()).toBe(true)
      expect(run.out()).toStartWith(`pid ${run.child.pid}\n`)
      expect(running(imagePid()!)).toBe(true)
      run.child.kill(signal)
      expect((await run.end()).signal).toBe(signal)
      await expectNothingLeft()
    },
    20_000,
  )

  it("leaves a second command its mount when the first one ends", async () => {
    const first = start(["mcp", "wait"])
    expect(await first.ready()).toBe(true)
    const firstImage = imagePid()!
    fs.rmSync(path.join(here, "mounter.pid"))
    const second = start(["mcp", "wait"])
    expect(await second.ready()).toBe(true)
    const secondImage = imagePid()!

    first.child.kill("SIGTERM")
    expect((await first.end()).signal).toBe("SIGTERM")
    expect(await until(() => !running(firstImage))).toBe(true)
    expect([running(secondImage), second.child.exitCode]).toEqual([true, null])

    fs.writeFileSync(path.join(here, "go"), "")
    expect((await second.end()).code).toBe(0)
    await expectNothingLeft()
  }, 20_000)

  it("runs the program even when APPIMAGE_EXTRACT_AND_RUN is set", async () => {
    const run = start(["validate"], { APPIMAGE_EXTRACT_AND_RUN: "1" })
    run.child.stdin.end()
    const result = await run.end()
    expect(result.out).toContain("[validate]\n")
    expect(result.code).toBe(7)
    expect(fs.existsSync(path.join(here, "app.log"))).toBe(false)
    await expectNothingLeft()
  }, 20_000)

  it.each([
    ["nofuse", "dlopen(): error loading libfuse.so.2"],
    ["broken", "Cannot mount AppImage, please check your FUSE setup."],
  ])(
    "says the image could not be mounted (%s)",
    async (mode, reason) => {
      const result = await start(["test", "x"], { MODE: mode }).end()
      expect(result.out).toBe("")
      expect(result.err).toContain(`${reason}\n`)
      expect(result.err).toContain(
        `runbooks: ${path.join(here, "Runbooks.AppImage")} could not be mounted, so 'runbooks test' can't run. Check that FUSE is installed.\n`,
      )
      expect(result.code).toBe(127)
      await expectNothingLeft()
    },
    20_000,
  )

  it.each(["SIGTERM", "SIGHUP"] as const)(
    "keeps the mount while the program cleans up after %s to the whole process group",
    async (signal) => {
      const run = start(["mcp", "cleanup"])
      expect(await run.ready()).toBe(true)
      process.kill(-run.child.pid!, signal)
      expect((await run.end()).code).toBe(9)
      const during = fs.readFileSync(path.join(here, "during"), "utf8").trim()
      expect(during).toMatch(/^[^Z]/)
      await expectNothingLeft()
    },
    20_000,
  )

  it.each(["SIGTERM", "SIGHUP"] as const)(
    "keeps the mount when %s reaches the watcher, until the program ends",
    async (signal) => {
      const run = start(["mcp", "wait"])
      expect(await run.ready()).toBe(true)
      const image = imagePid()!
      const watcher = Number(ps("-o", "ppid=", "-p", String(image)))
      expect(watcher).toBeGreaterThan(1)
      process.kill(watcher, signal)
      await Bun.sleep(200)
      expect([running(watcher), running(image), run.child.exitCode]).toEqual([true, true, null])
      fs.writeFileSync(path.join(here, "go"), "")
      expect((await run.end()).code).toBe(0)
      await expectNothingLeft()
    },
    20_000,
  )
})
