import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  abandonConfigDir,
  adoptConfigDir,
  cleanupAzureConfigDirs,
  commitConfigDir,
  copyUserConfigDir,
  createConfigDir,
  setAzureSessionConfigRoot,
} from "./azure-config-dirs.ts"

const mode = (file: string) => fs.statSync(file).mode & 0o777

let root: string
/** The current session's credential directory, or undefined for no session. */
let sessionDir: string | undefined

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-azure-dirs-test-")))
  sessionDir = path.join(root, "credentials", "session-a")
  setAzureSessionConfigRoot(() => sessionDir)
})

afterEach(() => {
  cleanupAzureConfigDirs()
  setAzureSessionConfigRoot(() => undefined)
  fs.rmSync(root, { recursive: true, force: true })
})

/** A user's own az login, as `az login` leaves it. */
function userLogin(): string {
  const dir = path.join(root, "user-azure")
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, "azureProfile.json"), '{"user":"alice"}')
  fs.writeFileSync(path.join(dir, "msal_token_cache.json"), "tokens")
  return dir
}

describe("a block's config dir", () => {
  it("goes in the session's credential directory, private to the user", () => {
    const dir = createConfigDir("azure")

    expect(path.dirname(dir)).toBe(sessionDir!)
    expect(mode(sessionDir!)).toBe(0o700)
    expect(mode(dir)).toBe(0o700)
  })

  it("copies the user's sign-in files there, readable by the user only", () => {
    const dir = copyUserConfigDir("azure", { sourceDir: userLogin() })

    expect(path.dirname(dir)).toBe(sessionDir!)
    expect(fs.readFileSync(path.join(dir, "msal_token_cache.json"), "utf8")).toBe("tokens")
    expect(mode(path.join(dir, "msal_token_cache.json"))).toBe(0o600)
    expect(mode(path.join(dir, "azureProfile.json"))).toBe(0o600)
  })

  it("is kept when Runbooks quits once a block committed it, and resumed by the next run", () => {
    const dir = createConfigDir("azure")
    fs.writeFileSync(path.join(dir, "msal_token_cache.json"), "mfa tokens")
    commitConfigDir("azure", dir)

    cleanupAzureConfigDirs()

    // The next run knows nothing of the dir but where the session keeps it.
    expect(fs.readFileSync(path.join(dir, "msal_token_cache.json"), "utf8")).toBe("mfa tokens")
    expect(adoptConfigDir("azure", dir)).toBe(true)
    // Still kept after the second run quits.
    cleanupAzureConfigDirs()
    expect(fs.existsSync(dir)).toBe(true)
  })

  it("is deleted at quit when no block committed it", () => {
    const dir = createConfigDir("azure")

    cleanupAzureConfigDirs()

    expect(fs.existsSync(dir)).toBe(false)
  })

  it("is deleted when the block's sign-in fails, or when the block signs in again", () => {
    const failed = createConfigDir("azure")
    abandonConfigDir("azure", failed)
    expect(fs.existsSync(failed)).toBe(false)

    const first = createConfigDir("azure")
    commitConfigDir("azure", first)
    const second = createConfigDir("azure")
    commitConfigDir("azure", second)
    expect(fs.existsSync(first)).toBe(false)
    expect(fs.existsSync(second)).toBe(true)
  })

  it("replaces a resumed dir when the block signs in again after a restart", () => {
    const old = createConfigDir("azure")
    commitConfigDir("azure", old)
    cleanupAzureConfigDirs()

    expect(adoptConfigDir("azure", old)).toBe(true)
    const fresh = createConfigDir("azure")
    commitConfigDir("azure", fresh)

    expect(fs.existsSync(old)).toBe(false)
  })

  it("goes in the OS temp dir, and ends at quit, when there is no session", () => {
    sessionDir = undefined
    const dir = createConfigDir("azure")
    commitConfigDir("azure", dir)

    expect(path.dirname(dir)).toBe(os.tmpdir())
    cleanupAzureConfigDirs()
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe("a throwaway copy", () => {
  it("goes in the OS temp dir, never in the session", () => {
    const dir = copyUserConfigDir(" detect", { throwaway: true, sourceDir: userLogin() })

    expect(path.dirname(dir)).toBe(os.tmpdir())
    expect(fs.existsSync(sessionDir!)).toBe(false)
    abandonConfigDir(" detect", dir)
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe("adopting a dir after a restart", () => {
  it("refuses another session's dir", () => {
    const dir = createConfigDir("azure")
    commitConfigDir("azure", dir)
    cleanupAzureConfigDirs()

    sessionDir = path.join(root, "credentials", "session-b")
    expect(adoptConfigDir("azure", dir)).toBe(false)
  })

  it("refuses another session's dir created in this run", () => {
    const dir = createConfigDir("azure")
    commitConfigDir("azure", dir)

    sessionDir = path.join(root, "credentials", "session-b")
    expect(adoptConfigDir("azure", dir)).toBe(false)
  })

  it("refuses a dir that is gone, and a path that is not a block's dir", () => {
    fs.mkdirSync(sessionDir!, { recursive: true })
    const other = path.join(sessionDir!, "not-azure")
    fs.mkdirSync(other)
    const link = path.join(sessionDir!, "azure-link")
    fs.symlinkSync(userLogin(), link)

    expect(adoptConfigDir("azure", path.join(sessionDir!, "azure-gone"))).toBe(false)
    expect(adoptConfigDir("azure", other)).toBe(false)
    expect(adoptConfigDir("azure", link)).toBe(false)
    expect(adoptConfigDir("azure", path.join(root, "user-azure"))).toBe(false)
  })
})
