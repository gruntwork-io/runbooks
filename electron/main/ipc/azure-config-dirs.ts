/**
 * The Azure CLI config dirs of AzureAuth blocks: one per sign-in, so a block's
 * `az login` and `az account set` never touch the user's own ~/.azure or
 * another block's sign-in.
 *
 * A block's dir is kept in the current session's credential directory
 * (setAzureSessionConfigRoot), so a resumed session finds its sign-ins,
 * including a tenant the user signed in to with MFA, after Runbooks restarts.
 * It is deleted with the session. Dirs nothing keeps (a copy read to detect
 * the user's az login, a sign-in that failed or was replaced) are deleted as
 * soon as they are done with, and at quit. Without a session, dirs go in the
 * OS temp dir and end with Runbooks.
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { makeLogger } from "../logger.ts"

const log = makeLogger("ipc:azure")

const createdDirs = new Set<string>()
/** Created dirs in a session's credential directory. */
const sessionDirs = new Set<string>()
/** Session dirs a block committed or resumed: kept when Runbooks quits. */
const keptDirs = new Set<string>()
const dirsByBlock = new Map<string, string[]>()
const committedByBlock = new Map<string, string>()

let sessionConfigRoot: () => string | undefined = () => undefined

/**
 * Where blocks' dirs go from now on: the current session's credential
 * directory, or undefined while there is no session.
 */
export function setAzureSessionConfigRoot(root: () => string | undefined): void {
  sessionConfigRoot = root
}

const DIR_PREFIX = "azure-"

/** `dir` is a block's dir in the current session's credential directory. */
function inCurrentSession(dir: string): boolean {
  const root = sessionConfigRoot()
  if (root === undefined) return false
  const resolved = path.resolve(dir)
  return (
    path.dirname(resolved) === path.resolve(root) && path.basename(resolved).startsWith(DIR_PREFIX)
  )
}

function isRealDirectory(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return false
  }
}

const SIGN_IN_FILES = [
  "azureProfile.json",
  "msal_token_cache.json",
  "msal_token_cache.bin",
  "msal_http_cache.bin",
  "service_principal_entries.json",
  "service_principal_entries.bin",
  "clouds.config",
  "config",
] as const

const userAzureConfigDir = (env: NodeJS.ProcessEnv = process.env) =>
  env.AZURE_CONFIG_DIR || path.join(os.homedir(), ".azure")

export function userAzureExtensionDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.AZURE_EXTENSION_DIR || path.join(userAzureConfigDir(env), "cliextensions")
  return fs.existsSync(dir) ? dir : undefined
}

export function hasUserAzureSignIn(): boolean {
  return fs.existsSync(path.join(userAzureConfigDir(), "azureProfile.json"))
}

/** A new dir in the current session's credential directory, or in the OS temp dir. */
function makeDir(throwaway: boolean): { dir: string; inSession: boolean } {
  const root = throwaway ? undefined : sessionConfigRoot()
  if (root !== undefined) {
    try {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 })
      return { dir: fs.mkdtempSync(path.join(root, DIR_PREFIX)), inSession: true }
    } catch (err) {
      log.warn(
        `Can't create an Azure config dir in ${root}; this sign-in will end when Runbooks quits:`,
        err,
      )
    }
  }
  return { dir: fs.mkdtempSync(path.join(os.tmpdir(), `runbooks-${DIR_PREFIX}`)), inSession: false }
}

/**
 * A new, empty config dir for a sign-in of block `blockId`, private to the
 * user. A `throwaway` one is for reading only, and always goes in the OS
 * temp dir.
 */
export function createConfigDir(blockId: string, options: { throwaway?: boolean } = {}): string {
  const { dir, inSession } = makeDir(options.throwaway ?? false)
  try {
    fs.chmodSync(dir, 0o700)
  } catch {}
  createdDirs.add(dir)
  if (inSession) sessionDirs.add(dir)
  dirsByBlock.set(blockId, [...(dirsByBlock.get(blockId) ?? []), dir])
  return dir
}

/**
 * A new config dir with a copy of the user's own az login in it: how a block
 * starts from "Use your existing sign-in".
 */
export function copyUserConfigDir(
  blockId: string,
  options: { throwaway?: boolean; sourceDir?: string } = {},
): string {
  const sourceDir = options.sourceDir ?? userAzureConfigDir()
  if (!fs.existsSync(path.join(sourceDir, "azureProfile.json"))) {
    throw new Error(`No Azure CLI sign-in in ${sourceDir}. Run az login, or sign in here.`)
  }
  const dir = createConfigDir(blockId, { throwaway: options.throwaway ?? false })
  for (const name of SIGN_IN_FILES) {
    const from = path.join(sourceDir, name)
    if (!fs.existsSync(from)) continue
    const to = path.join(dir, name)
    fs.copyFileSync(from, to)
    try {
      fs.chmodSync(to, 0o600)
    } catch {}
  }
  return dir
}

/**
 * Give block `blockId` back the dir of a sign-in it had: one created in this
 * run, before a runbook switch forgot it, or one kept in the current
 * session's credential directory by an earlier run. False when `dir` is gone,
 * or is neither (another session's dir, or any other path).
 */
export function adoptConfigDir(blockId: string, dir: string): boolean {
  const fromCurrentSession = inCurrentSession(dir)
  const known = fromCurrentSession || (createdDirs.has(dir) && !sessionDirs.has(dir))
  if (!known || !isRealDirectory(dir)) return false
  createdDirs.add(dir)
  if (fromCurrentSession) {
    sessionDirs.add(dir)
    keptDirs.add(dir)
  }
  const dirs = dirsByBlock.get(blockId) ?? []
  if (!dirs.includes(dir)) dirsByBlock.set(blockId, [...dirs, dir])
  return true
}

function releaseDir(dir: string): void {
  if (!createdDirs.has(dir)) return
  try {
    fs.rmSync(dir, { recursive: true, force: true })
    createdDirs.delete(dir)
    sessionDirs.delete(dir)
    keptDirs.delete(dir)
  } catch {}
}

export function commitConfigDir(blockId: string, dir: string): void {
  committedByBlock.set(blockId, dir)
  if (sessionDirs.has(dir)) keptDirs.add(dir)
  const committedElsewhere = new Set(
    [...committedByBlock].filter(([other]) => other !== blockId).map(([, d]) => d),
  )
  for (const other of dirsByBlock.get(blockId) ?? []) {
    if (other !== dir && !committedElsewhere.has(other)) releaseDir(other)
  }
  dirsByBlock.set(blockId, [dir])
}

export function abandonConfigDir(blockId: string, dir: string): void {
  if (committedByBlock.get(blockId) === dir) return
  releaseDir(dir)
  dirsByBlock.set(
    blockId,
    (dirsByBlock.get(blockId) ?? []).filter((d) => d !== dir),
  )
}

export function resetAzureConfigDirRegistry(): void {
  dirsByBlock.clear()
  committedByBlock.clear()
}

/**
 * At quit: delete every dir this run created except the ones kept with their
 * session, which the session's next run resumes.
 */
export function cleanupAzureConfigDirs(): void {
  for (const dir of createdDirs) {
    if (keptDirs.has(dir)) continue
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
  createdDirs.clear()
  sessionDirs.clear()
  keptDirs.clear()
  resetAzureConfigDirRegistry()
}
