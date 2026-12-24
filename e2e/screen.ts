import { spawn } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"

const FIRST_DISPLAY = 100
const READY_WITHIN = 20_000
const MANAGING = "managing windows"

export interface Running {
  readonly stop: () => Promise<void>
}

/** Starts a program that prints `ready` to its output once it is, and fails with what it wrote if it ends first. */
async function running(
  program: string,
  args: ReadonlyArray<string>,
  ready: string,
): Promise<Running> {
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] })
  let said = ""
  let errors = ""
  child.stderr.on("data", (chunk: Buffer) => (errors += chunk.toString()))
  const says = new Promise<undefined>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
      said += chunk.toString()
      if (said.includes(ready)) resolve(undefined)
    })
  })
  const ended = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(error.message))
    child.once("close", (code, signal) => resolve(`it ended with ${signal ?? code}`))
  })
  const late = sleep(READY_WITHIN, `it wasn't ready in ${READY_WITHIN} ms`, { ref: false })
  const failure = await Promise.race([says, ended, late])
  if (failure !== undefined) {
    child.kill("SIGKILL")
    throw new Error(`${program} did not start: ${failure}. It wrote: ${said}${errors}`)
  }
  return {
    stop: async () => {
      child.kill()
      await ended
    },
  }
}

export async function startScreen(worker: number): Promise<Running & { readonly display: string }> {
  const number = String(FIRST_DISPLAY + worker)
  const display = `:${number}`
  const screen = ["-screen", "0", "1280x1024x24"]
  const server = await running(
    "Xvfb",
    [display, "-displayfd", "1", ...screen, "-noreset", "-nolisten", "tcp"],
    `${number}\n`,
  )
  return { ...server, display }
}

export const startWindowManager = (): Promise<Running> =>
  running("openbox", ["--sm-disable", "--startup", `echo ${MANAGING}`], `${MANAGING}\n`)
