/**
 * IPC handlers for a <TerragruntApply> block: its preflight, and the plan and
 * apply of one Terragrunt unit in a clone, streamed as they run.
 *
 * Nothing is applied that isn't pushed, so the preflight and the plan refuse
 * a clone with changes that aren't on its remote. The saved plan, which can
 * hold secrets, and what Terragrunt downloads stay in a folder outside the
 * clone, and the plan is deleted once it's applied. A plan is applied only
 * while the unit's files, and the .hcl files above it, are as they were.
 */
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Semaphore, type ManagedRuntime } from "effect"
import { ipcMain, type WebContents } from "electron"
import { runtime, sessionManager } from "./runtime.ts"
import { validateSessionPath } from "./path-guard.ts"
import { moduleDir } from "./tf-module-source.ts"
import { describeFailure } from "./ipc-error.ts"
import { TfModuleError } from "../../../src/errors/index.ts"
import { isRemoteSource } from "../../../src/remote-source.ts"
import { disallowedEnvVars } from "../../../src/domain/exec/authEnv.ts"
import { gitLines } from "../../../src/domain/tf-module/git.ts"
import { loadModule } from "../../../src/domain/tf-module/load.ts"
import { renderedUnit } from "../../../src/domain/terragrunt/render.ts"
import {
  runOpenTofu,
  runTerragrunt,
  TERRAGRUNT_INSTALL,
  type ToolRun,
} from "../../../src/domain/terragrunt/terragrunt.ts"
import {
  appliedResources,
  moduleOutputs,
  plannedOutputChanges,
  plannedResources,
  type ApplyResult,
  type PlanResult,
  type RunEvent,
} from "../../../src/domain/terragrunt/run.ts"
import type {
  StackUnit,
  StackUnits,
  TerragruntApplyRequest,
  TerragruntPreflight,
  TerragruntRunRequest,
  ToolStatus,
} from "../../shared/channels.ts"

const fail = (message: string) => new TfModuleError({ message })

/** A command's JSON output, or an error that names the command and what it printed first. */
const parseJson = (command: string, out: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(out),
    catch: () => {
      const first = out.trim().split("\n")[0]?.slice(0, 200) ?? ""
      return fail(
        `\`${command}\` didn't print JSON${first ? `; it printed: ${first}` : ", it printed nothing"}.`,
      )
    },
  })

const TOFU_INSTALL = "https://opentofu.org/docs/intro/install/"

/** The lock file a plan writes beside the unit, which is pushed with the next change. */
const LOCK_FILE = ".terraform.lock.hcl"

/** Folders in a unit that Terragrunt and OpenTofu write, which aren't the unit's code. */
const WORK_FOLDERS = new Set([".terragrunt-cache", ".terraform"])

/** The folder `terragrunt stack generate` writes a stack's units to, beside its terragrunt.stack.hcl. */
const STACK_FOLDER = ".terragrunt-stack"

/** The file that makes a folder a stack. */
const STACK_FILE = "terragrunt.stack.hcl"

/**
 * A unit's name in its stack: its generated path without the
 * `.terragrunt-stack` folders, such as `account/budget` for
 * `.terragrunt-stack/account/.terragrunt-stack/budget`.
 */
export function unitName(generated: string): string {
  return generated
    .split("/")
    .filter((part) => part !== "" && part !== "." && part !== STACK_FOLDER)
    .join("/")
}

/** A unit of a generated stack, with its folder relative to the stack's. */
export interface FoundUnit extends StackUnit {
  readonly generated: string
}

/**
 * The units `terragrunt find --json --dag --dependencies` lists in a stack's
 * folder, in the order they apply, each with the units of the stack it
 * depends on. A dependency outside the stack isn't one of its units, so it's
 * left out.
 */
export function stackUnits(found: unknown): FoundUnit[] {
  const entries = Array.isArray(found) ? found : []
  const units = entries.flatMap((entry): { generated: string; dependencies: string[] }[] => {
    if (typeof entry !== "object" || entry === null) return []
    const { type, path: generated, dependencies } = entry as Record<string, unknown>
    if (type !== "unit" || typeof generated !== "string") return []
    const inStack = generated.split("/").includes(STACK_FOLDER)
    if (!inStack) return []
    return [
      {
        generated: generated.replace(/^\.\//, ""),
        dependencies: Array.isArray(dependencies)
          ? dependencies.filter((d): d is string => typeof d === "string")
          : [],
      },
    ]
  })
  const names = new Set(units.map((unit) => unitName(unit.generated)))
  return units.map((unit) => ({
    name: unitName(unit.generated),
    generated: unit.generated,
    dependencies: unit.dependencies.map(unitName).filter((name) => names.has(name)),
  }))
}

/** The unit of a stack a block names, or an error that lists the stack's units. */
export function resolveUnit(units: readonly FoundUnit[], name: string, stack: string) {
  const wanted = unitName(name)
  const unit = units.find((candidate) => candidate.name === wanted)
  if (unit) return Effect.succeed(unit)
  return Effect.fail(
    fail(
      units.length === 0
        ? `The stack in ${stack} generates no units.`
        : `The stack in ${stack} has no unit "${name}". Its units are ${units.map((u) => `"${u.name}"`).join(", ")}.`,
    ),
  )
}

const relativeIn = (given: string, prop: string) =>
  Effect.gen(function* () {
    const relative = given.replace(/^\/+|\/+$/g, "")
    if (!relative || path.isAbsolute(given) || relative.split("/").includes("..")) {
      return yield* fail(
        `The ${prop} "${given}" isn't a folder in the clone. It's relative to the clone's root, such as aws/prod/global/budget.`,
      )
    }
    return relative
  })

/** Where a block runs: a unit's folder, or a stack's folder with the unit it names, if any. */
export type Target =
  | {
      readonly kind: "unit"
      readonly worktree: string
      readonly unit: string
      readonly relative: string
    }
  | {
      readonly kind: "stack"
      readonly worktree: string
      readonly stack: string
      readonly relative: string
      readonly unitName?: string
    }

/**
 * The clone's checkout and what the block runs in it. A `path` is a unit's
 * folder; a `stack` is a folder that holds a terragrunt.stack.hcl.
 */
const locate = (request: TerragruntApplyRequest) =>
  Effect.gen(function* () {
    const worktree = yield* validateSessionPath(request.worktreePath)
    if (request.stack !== undefined) {
      const relative = yield* relativeIn(request.stack, "stack")
      const stack = yield* validateSessionPath(path.join(worktree, relative))
      if (!(yield* isFile(path.join(stack, STACK_FILE)))) {
        return yield* fail(
          `There's no ${STACK_FILE} in ${relative}. Set stack to the folder that holds it.`,
        )
      }
      return {
        kind: "stack",
        worktree,
        stack,
        relative,
        ...(request.unit ? { unitName: request.unit } : {}),
      } satisfies Target as Target
    }
    const relative = yield* relativeIn(request.path ?? "", "path")
    if (relative.split("/").includes(STACK_FOLDER)) {
      return yield* fail(
        `The path "${relative}" is inside a generated ${STACK_FOLDER} folder. Set stack to the folder with the ${STACK_FILE}, and unit to the unit's name in it.`,
      )
    }
    const unit = yield* validateSessionPath(path.join(worktree, relative))
    return {
      kind: "unit",
      worktree,
      unit,
      relative,
    } satisfies Target as Target
  })

const isFile = (file: string) =>
  Effect.promise(() =>
    fs.stat(file).then(
      (stat) => stat.isFile(),
      () => false,
    ),
  )

/**
 * A lock per stack folder, across blocks. Generating a stack replaces the
 * folders its units run in, so it runs alone; runs in units of the same stack
 * share the lock, so independent units plan and apply at the same time.
 */
const STACK_RUNS = 1024
const stackLocks = new Map<string, Semaphore.Semaphore>()
export const withStackLock = <A, E, R>(
  target: Target,
  effect: Effect.Effect<A, E, R>,
  use: "generate" | "run" = "generate",
) => {
  if (target.kind !== "stack") return effect
  let lock = stackLocks.get(target.stack)
  if (!lock) {
    lock = Semaphore.makeUnsafe(STACK_RUNS)
    stackLocks.set(target.stack, lock)
  }
  return lock.withPermits(use === "generate" ? STACK_RUNS : 1)(effect)
}

/** The stack's files each stack folder was last generated from, by stack folder. */
const generatedFrom = new Map<string, string>()

/** The units generated in a stack's folder now, by name. */
async function generatedUnits(stack: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string, relative: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    if (entries.some((entry) => entry.isFile() && entry.name === "terragrunt.hcl")) {
      found.push(unitName(relative))
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !WORK_FOLDERS.has(entry.name)) {
        await walk(path.join(dir, entry.name), `${relative}/${entry.name}`)
      }
    }
  }
  await walk(path.join(stack, STACK_FOLDER), STACK_FOLDER)
  return found
}

/**
 * Generates a stack's units from its files as they are now, unless they were
 * generated from these files already, and lists them in the order they
 * apply. Generation starts clean, so a unit taken out of the stack is gone;
 * `removed` names those, since their resources still exist. Call it holding
 * the stack's lock.
 */
export const generate = (target: Extract<Target, { kind: "stack" }>, env: Record<string, string>) =>
  Effect.gen(function* () {
    const { worktree, stack } = target
    const fingerprint = yield* fingerprintOf(worktree, stack)
    let removed: string[] = []
    const present = yield* Effect.promise(() => generatedUnits(stack))
    if (generatedFrom.get(stack) !== fingerprint || present.length === 0) {
      generatedFrom.delete(stack)
      // --source-update regenerates from a clean folder, so units taken out of the stack go.
      yield* terragrunt(["stack", "generate", "--source-update"], {
        cwd: stack,
        env,
      })
      const now = new Set(yield* Effect.promise(() => generatedUnits(stack)))
      removed = present.filter((name) => !now.has(name))
      generatedFrom.set(stack, fingerprint)
    }
    return { units: yield* findUnits(stack, env), removed }
  })

/** The units generated in a stack's folder, in the order they apply. */
const findUnits = (stack: string, env: Record<string, string>) =>
  terragrunt(["find", "--json", "--dag", "--dependencies"], {
    cwd: stack,
    env,
  }).pipe(
    Effect.flatMap((out) => parseJson("terragrunt find", out)),
    Effect.map(stackUnits),
  )

/** A unit's folder, and the stack it's in, when it's in one. */
interface Resolved {
  readonly worktree: string
  readonly unit: string
  /** The stack's folder, for a unit of a stack. */
  readonly stack?: string
  /** Units the generation took out of the stack. */
  readonly removed: readonly string[]
}

/**
 * The unit a block runs, which must hold a terragrunt.hcl. A unit of a stack
 * is generated first, from the stack's code as it is now, when `regenerate`
 * says to; an apply doesn't, so it runs the unit its plan was made in. Call
 * it holding the stack's lock.
 */
const resolveTarget = (target: Target, env: Record<string, string>, regenerate: boolean) =>
  Effect.gen(function* () {
    if (target.kind === "unit") {
      if (!(yield* isFile(path.join(target.unit, "terragrunt.hcl")))) {
        return yield* fail(
          `There's no terragrunt.hcl in ${target.relative}. The block applies the Terragrunt unit in that folder of the clone.`,
        )
      }
      return {
        worktree: target.worktree,
        unit: target.unit,
        removed: [],
      } satisfies Resolved
    }
    if (target.unitName === undefined) {
      return yield* fail("Name the unit of the stack to run.")
    }
    const { units, removed } = regenerate
      ? yield* generate(target, env)
      : { units: yield* findUnits(target.stack, env), removed: [] }
    const found = yield* resolveUnit(units, target.unitName, target.relative)
    return {
      worktree: target.worktree,
      unit: path.join(target.stack, found.generated),
      stack: target.stack,
      removed,
    } satisfies Resolved
  })

/**
 * Each block's plan or apply while it runs, by block and unit. A block runs
 * one at a time in each unit, so a plan never starts in a unit that's being
 * applied, and an apply never starts while its plan is being replaced. A
 * whole-stack block runs its independent units at the same time. `done` settles once
 * Terragrunt has exited.
 */
interface BlockRun {
  readonly runId: string
  readonly kind: "plan" | "apply"
  readonly controller: AbortController
  readonly done: Promise<unknown>
}
const blockRuns = new Map<string, BlockRun>()

/** Whether a block is planning or applying a unit. */
export function isTerragruntRunning(): boolean {
  return blockRuns.size > 0
}

/**
 * Stops every plan and apply, and waits until Terragrunt has exited, or
 * been killed. Called on quit and before switching sessions: Terragrunt runs
 * in its own process group, so nothing else stops it.
 */
export async function stopTerragruntRuns(): Promise<void> {
  const runs = [...blockRuns.values()]
  for (const run of runs) run.controller.abort()
  await Promise.allSettled(runs.map((run) => run.done))
}

/** Removes every block's folder outside its clone: saved plans and downloads. Called on quit. */
export async function removeTerragruntWorkFolders(): Promise<void> {
  const folders = await Promise.allSettled(workFolders.values())
  workFolders.clear()
  savedPlans.clear()
  await Promise.allSettled(
    folders.flatMap((folder) =>
      folder.status === "fulfilled" ? [fs.rm(folder.value, { recursive: true, force: true })] : [],
    ),
  )
}

/**
 * Each block's folder outside the clone, by block id, for its saved plan and
 * what Terragrunt downloads. Created on first use, readable only by the user.
 */
const workFolders = new Map<string, Promise<string>>()
const workFolder = (blockId: string) => {
  let folder = workFolders.get(blockId)
  if (!folder) {
    folder = fs.mkdtemp(path.join(os.tmpdir(), "runbooks-terragrunt-apply-"))
    workFolders.set(blockId, folder)
  }
  return Effect.promise(() => folder)
}

/**
 * Each block's saved plan, by block id and, for a stack, unit name: the unit it's for, the unit's files
 * when it was made, and the credentials it was made with, so an apply never
 * applies a plan for other code or as someone else. A new plan replaces it,
 * and an apply uses it up.
 */
interface SavedPlan {
  readonly unit: string
  readonly planFile: string
  readonly fingerprint: string
  readonly identity: string
}

/** Who a run acts as: a hash of the env vars its auth blocks set, in any order. */
export function identityOf(env: Readonly<Record<string, string>>): string {
  const entries = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1))
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex")
}

const savedPlans = new Map<string, SavedPlan>()

/** Where a block's saved plan for the unit a request names is kept. */
const planKey = (request: TerragruntApplyRequest) => `${request.blockId}\0${request.unit ?? ""}`

const forgetPlan = (key: string) =>
  Effect.promise(async () => {
    const saved = savedPlans.get(key)
    savedPlans.delete(key)
    if (saved) await fs.rm(saved.planFile, { force: true })
  })

/** Where Terragrunt downloads a unit's module, in the block's folder outside the clone. */
const downloadDirOf = (blockId: string, unit: string) =>
  Effect.map(workFolder(blockId), (folder) =>
    path.join(folder, "download", createHash("sha256").update(unit).digest("hex").slice(0, 16)),
  )

/**
 * The folder under `downloadDir` where Terragrunt ran OpenTofu for `unit`, or
 * undefined when there's none. Terragrunt names it after a hash of the unit's
 * folder, then one of its module's source; a dependency's outputs are read in
 * a folder of its own beside it.
 */
export async function workingDirOf(downloadDir: string, unit: string): Promise<string | undefined> {
  const hash = (dir: string) => createHash("sha1").update(dir).digest("base64url")
  const real = await fs.realpath(unit).catch(() => unit)
  for (const dir of new Set([unit, real])) {
    const root = path.join(downloadDir, hash(dir))
    let newest: { dir: string; at: number } | undefined
    for (const candidate of await initializedDirs(root, 6)) {
      const stat = await fs.stat(path.join(candidate, ".terraform")).catch(() => undefined)
      if (stat && (!newest || stat.mtimeMs > newest.at))
        newest = { dir: candidate, at: stat.mtimeMs }
    }
    if (newest) return newest.dir
  }
  return undefined
}

/**
 * The folders under `root` that hold a `.terraform` folder, `depth` levels
 * down at most. Terragrunt copies the whole source into `root/<hash>/`, and
 * runs OpenTofu in the module's folder within it: `root/<hash>` itself, or,
 * for a source such as `git::…//modules/budget`, `root/<hash>/modules/budget`.
 */
async function initializedDirs(root: string, depth: number): Promise<string[]> {
  if (depth === 0) return []
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === ".terraform" || entry.name === ".git") continue
    const dir = path.join(root, entry.name)
    const initialized = await fs.stat(path.join(dir, ".terraform")).catch(() => undefined)
    if (initialized?.isDirectory()) found.push(dir)
    found.push(...(await initializedDirs(dir, depth - 1)))
  }
  return found
}

/** The OpenTofu or Terraform binary Terragrunt runs with `env`. */
async function tofuBinary(env: Record<string, string>): Promise<string> {
  const chosen = env.TG_TF_PATH ?? env.TERRAGRUNT_TFPATH
  if (chosen) return chosen
  return (await onPath("tofu", env)) ? "tofu" : "terraform"
}

/** The session's env with the bound auth blocks' credentials on top, refusing any other name. */
const runEnv = (request: TerragruntApplyRequest) =>
  Effect.gen(function* () {
    const refused = disallowedEnvVars(request.env)
    if (refused.length > 0) {
      return yield* fail(`An auth block can't set ${refused.join(", ")} for a run.`)
    }
    const { env } = yield* sessionManager.getExecContext()
    return { ...env, ...request.env }
  })

/** Whether `name` is an executable file in a folder on `env`'s PATH. */
async function onPath(name: string, env: Record<string, string>): Promise<boolean> {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue
    const ok = await fs.access(path.join(dir, name), fs.constants.X_OK).then(
      () => true,
      () => false,
    )
    if (ok) return true
  }
  return false
}

/** The first version number a command prints for `--version`, if it prints one. */
function versionOf(command: string, env: Record<string, string>): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(command, ["--version"], { env, timeout: 10_000 }, (_err, stdout, stderr) => {
      resolve(/\d+\.\d+(\.\d+)?/.exec(`${stdout}\n${stderr}`)?.[0])
    })
  })
}

async function toolStatus(
  candidates: readonly string[],
  install: string,
  env: Record<string, string>,
): Promise<ToolStatus> {
  for (const command of candidates) {
    if (await onPath(command, env)) {
      const version = await versionOf(command, env)
      return { command, found: true, install, ...(version ? { version } : {}) }
    }
  }
  return { command: candidates[0]!, found: false, install }
}

/** Terragrunt, and the OpenTofu or Terraform it runs. */
const toolsFor = (env: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all([
      toolStatus(["terragrunt"], TERRAGRUNT_INSTALL, env),
      toolStatus(["tofu", "terraform"], TOFU_INSTALL, env),
    ]),
  )

/** The path a `git status --porcelain` line names. */
const statusPath = (line: string) => line.slice(3).split(" -> ").pop() ?? ""

/**
 * Why the clone's changes aren't all on its remote, or nothing when they
 * are. The lock file a plan writes doesn't count: it's pushed with the next
 * change.
 */
export const unpushedChanges = (worktree: string) =>
  Effect.gen(function* () {
    const status = yield* gitLines(worktree, ["status", "--porcelain", "--untracked-files=all"])
    if (status === undefined) return "Couldn't read the clone's status with git."
    const changed = status.filter(
      (line) => line.trim() !== "" && path.basename(statusPath(line)) !== LOCK_FILE,
    )
    if (changed.length > 0) {
      return `The clone has ${changed.length === 1 ? "a change" : `${changed.length} changes`} that ${changed.length === 1 ? "isn't" : "aren't"} pushed, such as ${statusPath(changed[0]!)}. Push the changes with the pull request block, then plan: nothing is applied that isn't on the remote.`
    }
    const remote = yield* gitLines(worktree, ["branch", "-r", "--contains", "HEAD"])
    if (!remote?.some((line) => line.trim() !== "")) {
      return "The clone's commit isn't on any branch of its remote. Push it with the pull request block, then plan: nothing is applied that isn't on the remote."
    }
    return undefined
  })

/** Every file under `dir`, by path relative to `root`, leaving out what Terragrunt and OpenTofu write. */
async function unitFiles(root: string, dir: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!WORK_FOLDERS.has(entry.name) && entry.name !== STACK_FOLDER) {
        files.push(...(await unitFiles(root, full)))
      }
    } else if (entry.isFile()) {
      files.push(path.relative(root, full))
    }
  }
  return files
}

/**
 * The folders in the clone a stack's units and stacks come from, when their
 * source is a local path such as "${get_repo_root()}/units/group", and the
 * ones those stacks name in turn. A remote source is pinned in the stack's
 * own file.
 */
export async function localStackSources(
  worktree: string,
  stack: string,
  seen = new Set<string>(),
): Promise<string[]> {
  const text = await fs.readFile(path.join(stack, "terragrunt.stack.hcl"), "utf8").catch(() => "")
  const found: string[] = []
  for (const [, source] of text.matchAll(/\bsource\s*=\s*"([^"]+)"/g)) {
    const local = source!
      .replace(/\$\{\s*get_repo_root\(\)\s*\}/g, worktree)
      .replace(/\$\{\s*get_terragrunt_dir\(\)\s*\}/g, stack)
    if (local.includes("${") || local.includes("::") || /^[a-z0-9.+-]+:\/\//i.test(local)) continue
    const dir = path.resolve(stack, local)
    if (seen.has(dir) || !(dir === worktree || dir.startsWith(worktree + path.sep))) continue
    const stat = await fs.stat(dir).catch(() => undefined)
    if (!stat?.isDirectory()) continue
    seen.add(dir)
    found.push(dir, ...(await localStackSources(worktree, dir, seen)))
  }
  return found
}

/**
 * What the unit's code is: a hash of its files, and the .hcl files in each
 * folder above it up to the clone's root, which it may include. For a unit of
 * a stack, pass the stack's folder: its units are generated from it, and from
 * the local folders its sources name, which count too.
 */
export const fingerprintOf = (worktree: string, unit: string) =>
  Effect.promise(async () => {
    const files = await unitFiles(worktree, unit)
    for (const source of await localStackSources(worktree, unit)) {
      files.push(...(await unitFiles(worktree, source)))
    }
    for (let dir = path.dirname(unit); dir.startsWith(worktree); dir = path.dirname(dir)) {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".hcl")) {
          files.push(path.relative(worktree, path.join(dir, entry.name)))
        }
      }
      if (dir === worktree) break
    }
    const hash = createHash("sha256")
    for (const file of [...new Set(files)].sort()) {
      hash.update(`${file}\0`)
      hash.update(await fs.readFile(path.join(worktree, file)))
      hash.update("\0")
    }
    return hash.digest("hex")
  })

/**
 * The module the unit's source names, with its checks, or why its checks
 * can't run. A local source is relative to the unit and must stay in the
 * clone.
 */
const unitModule = (source: string, unit: string) =>
  Effect.gen(function* () {
    const dir = isRemoteSource(source)
      ? yield* moduleDir(source)
      : /^(\.\.?\/|\/)/.test(source)
        ? yield* validateSessionPath(path.resolve(unit, source.replace(/\/\//g, "/")))
        : undefined
    if (!dir)
      return {
        moduleNote: `Runbooks can't fetch ${source} to read its checks.`,
      }
    return { module: yield* loadModule(dir) }
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed({
        moduleNote: `Couldn't read the module's checks: ${describeFailure(err)}`,
      }),
    ),
  )

const terragrunt = (subcommand: readonly string[], run: ToolRun) => runTerragrunt(subcommand, run)

/**
 * Runs a block's plan or apply, streaming its events to the block, unless
 * the block is already running one. Settles once Terragrunt has exited, so
 * a stopped run reports Stopped only when nothing is left running.
 */
async function blockRun<T, E>(
  sender: WebContents,
  request: TerragruntRunRequest,
  kind: BlockRun["kind"],
  program: (
    send: (event: RunEvent) => void,
  ) => Effect.Effect<T, E, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>,
): Promise<T> {
  const busy = blockRuns.get(planKey(request))
  if (busy) {
    throw fail(
      busy.kind === "apply"
        ? "The unit is being applied. Wait for the apply to finish, or stop it."
        : "The unit is being planned. Wait for the plan to finish, or stop it.",
    )
  }
  const controller = new AbortController()
  const send = (event: RunEvent) => {
    if (!sender.isDestroyed()) {
      sender.send("terragrunt-apply:event", {
        runId: request.runId,
        event,
        at: new Date().toISOString(),
      })
    }
  }
  const done = runtime.runPromise(program(send), { signal: controller.signal })
  blockRuns.set(planKey(request), {
    runId: request.runId,
    kind,
    controller,
    done,
  })
  try {
    return await done
  } catch (err) {
    throw controller.signal.aborted ? fail("Stopped.") : err
  } finally {
    blockRuns.delete(planKey(request))
  }
}

const preflight = (request: TerragruntApplyRequest) =>
  Effect.gen(function* () {
    const env = yield* runEnv(request)
    const tools = yield* toolsFor(env)
    if (tools.some((tool) => !tool.found)) {
      return { kind: "missing-tools", tools } satisfies TerragruntPreflight
    }
    const target = yield* locate(request)
    const unpushed = yield* unpushedChanges(target.worktree)
    if (unpushed)
      return {
        kind: "unpushed",
        tools,
        message: unpushed,
      } satisfies TerragruntPreflight
    const { removed } = yield* withStackLock(target, resolveTarget(target, env, true))
    return yield* withStackLock(
      target,
      Effect.gen(function* () {
        const { unit } = yield* resolveTarget(target, env, false)
        const downloadDir = yield* downloadDirOf(request.blockId, unit)
        // Rendering evaluates the unit as a plan does, run_cmd and dependencies included.
        const renderedJson = yield* terragrunt(["render", "--format=json"], {
          cwd: unit,
          downloadDir,
          env,
        }).pipe(
          Effect.timeoutOrElse({
            duration: "5 minutes",
            orElse: () =>
              Effect.fail(fail("Terragrunt took more than 5 minutes to render the unit.")),
          }),
        )
        const rendered = renderedUnit(yield* parseJson("terragrunt render", renderedJson))
        const found = rendered.source ? yield* unitModule(rendered.source, unit) : {}
        return {
          kind: "ready",
          tools,
          ...(rendered.source ? { source: rendered.source } : {}),
          inputs: { ...rendered.inputs },
          ...(removed.length > 0 ? { removed: [...removed] } : {}),
          ...found,
        } satisfies TerragruntPreflight
      }),
      "run",
    )
  })

/** A stack's units, generated from its files as they are now, in the order they apply. */
const unitsOf = (request: TerragruntApplyRequest) =>
  Effect.gen(function* () {
    const env = yield* runEnv(request)
    const target = yield* locate(request)
    if (target.kind !== "stack") return yield* fail("Only a stack has units to list.")
    const { units, removed } = yield* withStackLock(target, generate(target, env))
    return {
      units: units.map(({ name, dependencies }) => ({ name, dependencies })),
      removed,
    } satisfies StackUnits
  })

export function registerTerragruntApplyHandlers(): void {
  ipcMain.handle("terragrunt-apply:preflight", (_event, params: TerragruntApplyRequest) =>
    runtime.runPromise(preflight(params)),
  )

  ipcMain.handle("terragrunt-apply:units", (_event, params: TerragruntApplyRequest) =>
    runtime.runPromise(unitsOf(params)),
  )

  ipcMain.handle("terragrunt-apply:plan", (event, params: TerragruntRunRequest) =>
    blockRun(event.sender, params, "plan", (send) =>
      Effect.gen(function* () {
        const key = planKey(params)
        // Until this plan finishes, there's no plan to apply.
        yield* forgetPlan(key)
        const env = yield* runEnv(params)
        const target = yield* locate(params)
        const unpushed = yield* unpushedChanges(target.worktree)
        if (unpushed) return yield* fail(unpushed)
        yield* withStackLock(target, resolveTarget(target, env, true))
        return yield* withStackLock(
          target,
          Effect.gen(function* () {
            const { worktree, unit, stack } = yield* resolveTarget(target, env, false)
            const folder = yield* workFolder(params.blockId)
            const planFile = path.join(folder, `plan-${randomUUID()}.tfplan`)
            const where = {
              cwd: unit,
              downloadDir: yield* downloadDirOf(params.blockId, unit),
              env,
            }
            send({ kind: "step", step: "init" })
            let planning = false
            const onEvent = (e: RunEvent) => {
              if (!planning) {
                planning = true
                send({ kind: "step", step: "plan" })
              }
              send(e)
            }
            return yield* Effect.gen(function* () {
              yield* terragrunt(["plan", `-out=${planFile}`, "-json"], {
                ...where,
                onEvent,
                onLog: send,
              })
              // OpenTofu itself reads the plan, in the folder Terragrunt planned in:
              // Terragrunt would resolve the unit's dependencies again first, and
              // fail for one whose dependencies aren't applied yet.
              const workingDir = yield* Effect.promise(() => workingDirOf(where.downloadDir, unit))
              const binary = yield* Effect.promise(() => tofuBinary(env))
              // Through Terragrunt, its errors in the run's log, since they're why the plan can't be read
              const readThroughTerragrunt = (subcommand: readonly string[]) =>
                terragrunt(subcommand, { ...where, onLog: send })
              // OpenTofu directly is faster. The binary is a guess, though: when the unit's
              // terraform_binary names another one, that read fails, and Terragrunt reads it.
              const read = (subcommand: readonly string[]) =>
                workingDir
                  ? runOpenTofu(binary, subcommand, { cwd: workingDir, env }).pipe(
                      Effect.catch(() => readThroughTerragrunt(subcommand)),
                    )
                  : readThroughTerragrunt(subcommand)
              const shown = yield* read(["show", "-json", planFile])
              // After the plan, so the lock file it writes is part of the unit it's for.
              const fingerprint = yield* fingerprintOf(worktree, stack ?? unit)
              savedPlans.set(key, {
                unit,
                planFile,
                fingerprint,
                identity: identityOf(params.env),
              })
              const parsed = yield* parseJson("show -json", shown)
              const resources = plannedResources(parsed)
              const outputChanges = plannedOutputChanges(parsed)
              // The state's outputs are stale when the plan changes any, so only an apply has them.
              if (resources.length > 0 || outputChanges.length > 0)
                return { resources, outputChanges } satisfies PlanResult
              const outputs = yield* read(["output", "-json"])
              return {
                resources,
                outputs: moduleOutputs(yield* parseJson("output -json", outputs), []),
              } satisfies PlanResult
            }).pipe(
              // A plan that isn't saved for an apply mustn't stay on disk, since it can hold secrets.
              Effect.onExit((exit) =>
                exit._tag === "Success"
                  ? Effect.void
                  : Effect.promise(() => fs.rm(planFile, { force: true })),
              ),
            )
          }),
          "run",
        )
      }),
    ),
  )

  ipcMain.handle("terragrunt-apply:apply", (event, params: TerragruntRunRequest) =>
    blockRun(event.sender, params, "apply", (send) =>
      Effect.gen(function* () {
        const key = planKey(params)
        const env = yield* runEnv(params)
        const target = yield* locate(params)
        return yield* withStackLock(
          target,
          Effect.gen(function* () {
            const saved = savedPlans.get(key)
            if (!saved) return yield* fail("Plan first, so there's a plan to apply.")
            // The unit the plan was made in: an apply never generates the stack again.
            const { worktree, unit, stack } = yield* resolveTarget(target, env, false)
            if (saved.unit !== unit) return yield* fail("Plan first, so there's a plan to apply.")
            if ((yield* fingerprintOf(worktree, stack ?? unit)) !== saved.fingerprint) {
              yield* forgetPlan(key)
              return yield* fail(
                stack
                  ? "The stack's files changed since the plan. Plan again to apply them."
                  : "The unit's files changed since the plan. Plan again to apply them.",
              )
            }
            if (identityOf(params.env) !== saved.identity) {
              yield* forgetPlan(key)
              return yield* fail(
                "The sign-in changed since the plan. Plan again, so the plan you review is made as who applies it.",
              )
            }
            const quiet = {
              cwd: unit,
              downloadDir: yield* downloadDirOf(params.blockId, unit),
              env,
            }
            send({ kind: "step", step: "apply" })
            // A plan is used up once it's applied, or once an apply of it fails or stops.
            yield* terragrunt(["apply", "-json", saved.planFile], {
              ...quiet,
              onEvent: send,
              onLog: send,
            }).pipe(Effect.ensuring(forgetPlan(key)))
            send({ kind: "step", step: "read" })
            // The apply is done, so a failure here is only the read's: say so, with its log.
            return yield* Effect.gen(function* () {
              const read = { ...quiet, onLog: send }
              const state = yield* terragrunt(["show", "-json"], read)
              const outputs = yield* terragrunt(["output", "-json"], read)
              return {
                resources: appliedResources(yield* parseJson("show -json", state)),
                outputs: moduleOutputs(yield* parseJson("output -json", outputs), []),
              } satisfies ApplyResult
            }).pipe(
              Effect.catch((err) =>
                Effect.fail(
                  fail(
                    `OpenTofu applied the plan, but reading the unit's state afterward failed, so its outputs aren't published. Plan again to read them. ${err instanceof Error ? err.message : String(err)}`,
                  ),
                ),
              ),
            )
          }),
          "run",
        )
      }),
    ),
  )

  ipcMain.handle("terragrunt-apply:cancel", (_event, params: { runId: string }) => {
    for (const run of blockRuns.values()) {
      if (run.runId === params.runId) run.controller.abort()
    }
    return { ok: true as const }
  })
}
