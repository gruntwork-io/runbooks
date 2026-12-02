import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { type Context, EXIT, LIMITS, main, readLock } from "./lock.ts"

const TEST_LIMITS = { ...LIMITS, retryMillis: 0 }
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex")

const REPO = "/gruntwork-io/boilerplate"
const PLATFORMS = ["darwin-arm64", "darwin-amd64", "linux-arm64", "linux-amd64", "windows-amd64"]
const WASM = ["boilerplate-full.wasm.br", "wasm_exec.js"]

/** What a release names the CLI for a platform. */
const cliAsset = (platform: string) => {
  const [os, arch] = platform.split("-")
  return `boilerplate_${os}_${arch}${os === "windows" ? ".exe" : ""}`
}
/** Each asset's bytes, different for each asset and version. */
const bytes = (asset: string, version = "0.17.1") => `${asset} ${version}\n`
const ASSETS = [...PLATFORMS.map(cliAsset), ...WASM]

let root = ""
let routes = new Map<string, () => Response>()
let requests: Array<{ readonly path: string; readonly authorization: string | null }> = []
let server: ReturnType<typeof Bun.serve> | undefined
let out: Array<string> = []
let err: Array<string> = []

const lockFile = () => path.join(root, "resources", "boilerplate.lock")
const lockOf = (hash: (asset: string) => string = (asset) => sha256(bytes(asset))) => ({
  version: "0.17.1",
  cli: Object.fromEntries(PLATFORMS.map((platform) => [platform, hash(cliAsset(platform))])),
  wasm: Object.fromEntries(WASM.map((file) => [file, hash(file)])),
})
const writeLock = (lock: unknown) => writeFileSync(lockFile(), JSON.stringify(lock))

const serve = (pathname: string, body: string) => routes.set(pathname, () => new Response(body))
const serveAssets = (version = "0.17.1") => {
  for (const asset of ASSETS)
    serve(`${REPO}/releases/download/v${version}/${asset}`, bytes(asset, version))
}
/** The API's description of a release, with a digest for each asset `digest` gives one. */
const serveRelease = (
  version: string,
  digest: (asset: string) => string | null = (asset) => `sha256:${sha256(bytes(asset, version))}`,
) =>
  serve(
    `/repos${REPO}/releases/tags/v${version}`,
    JSON.stringify({
      tag_name: `v${version}`,
      assets: [...ASSETS, "boilerplate.wasm"].map((name) => ({ name, digest: digest(name) })),
    }),
  )

/** The API's answer for `asked` describing the release `answered`, with its own digests. */
const serveOtherRelease = (asked: string, answered: string) =>
  serve(
    `/repos${REPO}/releases/tags/v${asked}`,
    JSON.stringify({
      tag_name: `v${answered}`,
      assets: ASSETS.map((name) => ({ name, digest: `sha256:${sha256(bytes(name, answered))}` })),
    }),
  )

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "runbooks-boilerplate-recipes-"))
  mkdirSync(path.join(root, "resources"), { recursive: true })
  writeLock(lockOf())
  routes = new Map()
  requests = []
  out = []
  err = []
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      requests.push({ path: pathname, authorization: request.headers.get("authorization") })
      return routes.get(pathname)?.() ?? new Response("Not Found", { status: 404 })
    },
  })
})
afterEach(async () => {
  await server?.stop(true)
  rmSync(root, { recursive: true, force: true })
})

const run = (args: ReadonlyArray<string>, overrides: Partial<Context> = {}) => {
  const base = server?.url.origin ?? ""
  return main(args, {
    root,
    releases: { download: base, api: base },
    limits: TEST_LIMITS,
    host: { platform: "darwin", arch: "arm64" },
    githubToken: undefined,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...overrides,
  })
}

const at = (file: string) => path.join(root, file)
const listed = (dir: string) => (existsSync(at(dir)) ? readdirSync(at(dir)).sort() : [])
const staging = () =>
  readdirSync(at("resources")).filter((file) => file.startsWith(".boilerplate-download-"))
const stderr = () => err.join("\n")
const downloads = () => requests.map(({ path: pathname }) => pathname.split("/").at(-1))

describe("fetch", () => {
  it("installs the host's CLI, mode 755, and the WASM build, mode 644, and prints each hash", async () => {
    serveAssets()
    expect(await run(["fetch"])).toBe(EXIT.ok)
    expect(readFileSync(at("resources/bin/boilerplate"), "utf8")).toBe(
      bytes("boilerplate_darwin_arm64"),
    )
    expect(statSync(at("resources/bin/boilerplate")).mode & 0o777).toBe(0o755)
    expect(listed("resources/wasm")).toEqual(WASM)
    for (const file of WASM) {
      expect(readFileSync(at(`resources/wasm/${file}`), "utf8")).toBe(bytes(file))
      expect(statSync(at(`resources/wasm/${file}`)).mode & 0o777).toBe(0o644)
    }
    expect(out).toEqual([
      `${sha256(bytes("boilerplate_darwin_arm64"))}  resources/bin/boilerplate`,
      ...WASM.map((file) => `${sha256(bytes(file))}  resources/wasm/${file}`),
    ])
    expect(staging()).toEqual([])
  })

  it("installs another platform's CLI with --os and --arch, as boilerplate.exe for Windows, removing the other name", async () => {
    serveAssets()
    mkdirSync(at("resources/bin"), { recursive: true })
    writeFileSync(at("resources/bin/boilerplate"), "a macOS CLI")
    expect(await run(["fetch", "--os", "windows", "--arch", "amd64"])).toBe(EXIT.ok)
    expect(listed("resources/bin")).toEqual(["boilerplate.exe"])
    expect(readFileSync(at("resources/bin/boilerplate.exe"), "utf8")).toBe(
      bytes("boilerplate_windows_amd64.exe"),
    )
    expect(await run(["fetch", "--os", "linux"])).toBe(EXIT.ok)
    expect(listed("resources/bin")).toEqual(["boilerplate"])
    expect(readFileSync(at("resources/bin/boilerplate"), "utf8")).toBe(
      bytes("boilerplate_linux_arm64"),
    )
  })

  it("on a mismatch, prints the file, the expected hash and the actual one, and moves nothing in", async () => {
    serveAssets()
    serve(`${REPO}/releases/download/v0.17.1/wasm_exec.js`, "not wasm_exec.js")
    mkdirSync(at("resources/bin"), { recursive: true })
    writeFileSync(at("resources/bin/boilerplate"), "the CLI from before")
    expect(await run(["fetch"])).toBe(EXIT.mismatch)
    expect(stderr()).toContain("wasm_exec.js: SHA-256 mismatch")
    expect(stderr()).toContain(`expected ${sha256(bytes("wasm_exec.js"))}`)
    expect(stderr()).toContain(`actual   ${sha256("not wasm_exec.js")}`)
    expect(readFileSync(at("resources/bin/boilerplate"), "utf8")).toBe("the CLI from before")
    expect(listed("resources/wasm")).toEqual([])
    expect(out).toEqual([])
    expect(staging()).toEqual([])
  })

  it("fails on a file the release doesn't have, naming it, and moves nothing in", async () => {
    serveAssets()
    routes.delete(`${REPO}/releases/download/v0.17.1/boilerplate-full.wasm.br`)
    expect(await run(["fetch"])).toBe(EXIT.mismatch)
    expect(stderr()).toContain("boilerplate-full.wasm.br: HTTP 404")
    expect(listed("resources/bin")).toEqual([])
    expect(staging()).toEqual([])
  })

  it("downloads no file already there with its pinned hash, and replaces one with another hash", async () => {
    serveAssets()
    expect(await run(["fetch"])).toBe(EXIT.ok)
    writeFileSync(at("resources/wasm/wasm_exec.js"), "changed by hand")
    requests = []
    expect(await run(["fetch"])).toBe(EXIT.ok)
    expect(downloads()).toEqual(["wasm_exec.js"])
    expect(readFileSync(at("resources/wasm/wasm_exec.js"), "utf8")).toBe(bytes("wasm_exec.js"))
  })

  it("takes the host's OS and architecture by Node's names: x64 is amd64, win32 is windows", async () => {
    serveAssets()
    expect(await run(["fetch"], { host: { platform: "linux", arch: "x64" } })).toBe(EXIT.ok)
    expect(readFileSync(at("resources/bin/boilerplate"), "utf8")).toBe(
      bytes("boilerplate_linux_amd64"),
    )
    expect(await run(["fetch"], { host: { platform: "win32", arch: "x64" } })).toBe(EXIT.ok)
    expect(listed("resources/bin")).toEqual(["boilerplate.exe"])
    expect(readFileSync(at("resources/bin/boilerplate.exe"), "utf8")).toBe(
      bytes("boilerplate_windows_amd64.exe"),
    )
  })

  it("gives a file already there with its pinned hash its mode again, without downloading it", async () => {
    serveAssets()
    expect(await run(["fetch"])).toBe(EXIT.ok)
    for (const file of [
      "resources/bin/boilerplate",
      ...WASM.map((name) => `resources/wasm/${name}`),
    ])
      chmodSync(at(file), 0o600)
    requests = []
    expect(await run(["fetch"])).toBe(EXIT.ok)
    expect(requests).toEqual([])
    expect(statSync(at("resources/bin/boilerplate")).mode & 0o777).toBe(0o755)
    for (const file of WASM) expect(statSync(at(`resources/wasm/${file}`)).mode & 0o777).toBe(0o644)
  })

  it("stages its downloads beside resources/bin, on its file system, so the move into it is a rename", async () => {
    serveAssets()
    const seen: Array<ReadonlyArray<string>> = []
    const cli = `${REPO}/releases/download/v0.17.1/boilerplate_darwin_arm64`
    routes.set(cli, () => {
      seen.push(staging())
      return new Response(bytes("boilerplate_darwin_arm64"))
    })
    expect(await run(["fetch"])).toBe(EXIT.ok)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toHaveLength(1)
    expect(staging()).toEqual([])
  })

  it("downloads from the release the lock names", async () => {
    serveAssets("0.18.0")
    writeLock({ ...lockOf((asset) => sha256(bytes(asset, "0.18.0"))), version: "0.18.0" })
    expect(await run(["fetch"])).toBe(EXIT.ok)
    expect(requests.map(({ path: pathname }) => pathname)).toContain(
      `${REPO}/releases/download/v0.18.0/boilerplate_darwin_arm64`,
    )
  })
})

describe("usage", () => {
  it("refuses a platform the app isn't built for, and says which it is built for", async () => {
    expect(await run(["fetch", "--os", "windows", "--arch", "arm64"])).toBe(EXIT.usage)
    expect(stderr()).toContain("windows-arm64 is no platform the app is built for")
    expect(stderr()).toContain("platforms: darwin-arm64, darwin-amd64")
    expect(requests).toEqual([])
  })

  it("refuses a lock that pins no CLI for a platform, or has a key it doesn't know, naming where", async () => {
    const { "linux-arm64": _, ...cli } = lockOf().cli
    writeLock({ ...lockOf(), cli })
    expect(await run(["fetch"])).toBe(EXIT.usage)
    expect(stderr()).toContain("resources/boilerplate.lock")
    expect(stderr()).toContain('["cli"]["linux-arm64"]')
    err = []
    writeLock({ ...lockOf(), wasm: { ...lockOf().wasm, "boilerplate.wasm": sha256("x") } })
    expect(await run(["pins"])).toBe(EXIT.usage)
    expect(stderr()).toContain('["wasm"]["boilerplate.wasm"]')
    expect(requests).toEqual([])
  })

  it("says what is wrong with a lock as each entry and what it should be, without the usage", async () => {
    writeLock({ ...lockOf(), cli: { ...lockOf().cli, "darwin-arm64": "zz" } })
    expect(await run(["pins"])).toBe(EXIT.usage)
    expect(err).toHaveLength(1)
    const [said = ""] = err
    expect(said.startsWith("resources/boilerplate.lock is not a lock:\n  ")).toBe(true)
    expect(said).toContain("^[0-9a-f]{64}$")
    expect(said).toContain('at ["cli"]["darwin-arm64"]')
    expect(said).not.toContain("usage:")
    expect(said).not.toContain("Cause(")
    expect(said).not.toContain("SchemaError")
    expect(requests).toEqual([])
  })

  it("refuses a lock whose version is not one, such as a path", async () => {
    writeLock({ ...lockOf(), version: "../0.17.1" })
    expect(await run(["fetch"])).toBe(EXIT.usage)
    expect(stderr()).toContain('at ["version"]')
    expect(requests).toEqual([])
  })

  it("refuses arguments to fetch and pins", async () => {
    expect(await run(["fetch", "linux"])).toBe(EXIT.usage)
    expect(stderr()).toContain("fetch takes no arguments")
    err = []
    expect(await run(["pins", "0.17.1"])).toBe(EXIT.usage)
    expect(stderr()).toContain("pins takes no arguments")
    expect(requests).toEqual([])
  })

  it("refuses --os with any command but fetch, and bump without one version", async () => {
    expect(await run(["pins", "--os", "linux"])).toBe(EXIT.usage)
    expect(await run(["bump"])).toBe(EXIT.usage)
    expect(await run(["bump", "next"])).toBe(EXIT.usage)
    expect(requests).toEqual([])
  })
})

describe("pins", () => {
  it("passes when every pin is the digest the API gives, and prints each", async () => {
    serveRelease("0.17.1")
    expect(await run(["pins"])).toBe(EXIT.ok)
    expect(out).toEqual(ASSETS.map((asset) => `${sha256(bytes(asset))}  ${asset}`))
  })

  it("names each pin that isn't the release's, with both hashes, and each file the release lacks", async () => {
    serveRelease("0.17.1", (asset) =>
      asset === "boilerplate_linux_amd64"
        ? `sha256:${sha256("another linux CLI")}`
        : asset === "wasm_exec.js"
          ? null
          : `sha256:${sha256(bytes(asset))}`,
    )
    expect(await run(["pins"])).toBe(EXIT.mismatch)
    expect(stderr()).toContain(
      "resources/boilerplate.lock's pin for boilerplate_linux_amd64, against gruntwork-io/boilerplate v0.17.1: SHA-256 mismatch",
    )
    expect(stderr()).toContain(`expected ${sha256("another linux CLI")}`)
    expect(stderr()).toContain(`actual   ${sha256(bytes("boilerplate_linux_amd64"))}`)
    expect(stderr()).toContain("wasm_exec.js: the API gives no SHA-256 digest for it")
    expect(out).toEqual([])
  })

  it("fails on an answer for another release than the lock's", async () => {
    serveOtherRelease("0.17.1", "0.1.0")
    expect(await run(["pins"])).toBe(EXIT.mismatch)
    expect(stderr()).toContain('gruntwork-io/boilerplate v0.17.1: the API answered with "v0.1.0"')
    expect(out).toEqual([])
  })

  it("sends GH_TOKEN as a bearer token when it is given, and none when it isn't", async () => {
    serveRelease("0.17.1")
    expect(await run(["pins"], { githubToken: "a-test-token" })).toBe(EXIT.ok)
    expect(await run(["pins"])).toBe(EXIT.ok)
    expect(requests.map(({ authorization }) => authorization)).toEqual([
      "Bearer a-test-token",
      null,
    ])
    expect(stderr()).not.toContain("a-test-token")
  })
})

describe("bump", () => {
  it("rewrites the lock with the release's digests, as two-space JSON and a newline, and prints each pin it changed, old and new", async () => {
    serveRelease("0.18.0")
    expect(await run(["bump", "v0.18.0"])).toBe(EXIT.ok)
    const lock = { ...lockOf((asset) => sha256(bytes(asset, "0.18.0"))), version: "0.18.0" }
    expect(readFileSync(lockFile(), "utf8")).toBe(`${JSON.stringify(lock, null, 2)}\n`)
    expect(err).toEqual([
      "wrote resources/boilerplate.lock: gruntwork-io/boilerplate v0.18.0, from 0.17.1",
      ...ASSETS.map(
        (asset) =>
          `${asset}\n  was ${sha256(bytes(asset))}\n  now ${sha256(bytes(asset, "0.18.0"))}`,
      ),
    ])
  })

  it("says when the release is older than the lock's", async () => {
    serveRelease("0.1.0")
    expect(await run(["bump", "0.1.0"])).toBe(EXIT.ok)
    expect(err[0]).toBe(
      "wrote resources/boilerplate.lock: gruntwork-io/boilerplate v0.1.0, from 0.17.1: a downgrade",
    )
  })

  it("refuses to change a pin of the version the lock names, naming each one's old and new hash, and leaves the lock", async () => {
    const before = readFileSync(lockFile(), "utf8")
    const swapped = new Set(["boilerplate_linux_amd64", "wasm_exec.js"])
    serveRelease("0.17.1", (asset) =>
      swapped.has(asset)
        ? `sha256:${sha256(`swapped ${asset}`)}`
        : `sha256:${sha256(bytes(asset))}`,
    )
    expect(await run(["bump", "0.17.1"])).toBe(EXIT.mismatch)
    expect(err.slice(0, 2)).toEqual(
      [...swapped].map(
        (asset) =>
          `${asset}: the API's digest is not the one resources/boilerplate.lock pins for gruntwork-io/boilerplate v0.17.1\n  pinned ${sha256(bytes(asset))}\n  API    ${sha256(`swapped ${asset}`)}`,
      ),
    )
    expect(err).toHaveLength(4)
    expect(stderr()).toContain(
      "resources/boilerplate.lock already pins gruntwork-io/boilerplate v0.17.1",
    )
    expect(err.at(-1)).toBe("resources/boilerplate.lock is unchanged.")
    expect(readFileSync(lockFile(), "utf8")).toBe(before)
  })

  it.each([
    ["0.10.0", "0.9.0", ": a downgrade"],
    ["0.9.0", "0.10.0", ""],
    ["0.17.1", "0.17.0", ": a downgrade"],
    ["1.0.0", "0.17.1", ": a downgrade"],
    ["0.17.1", "0.17.1-rc.1", ": a downgrade"],
    ["0.17.1-rc.1", "0.17.1", ""],
    ["0.17.1-rc.10", "0.17.1-rc.2", ""],
    ["0.17.1-rc.2", "0.17.1-rc.10", ""],
  ])(
    "from %s to %s ends its first line with %p: by number, then a pre-release before its release",
    async (from, to, note) => {
      writeLock({ ...lockOf(), version: from })
      serveRelease(to)
      expect(await run(["bump", to])).toBe(EXIT.ok)
      expect(err[0]).toBe(
        `wrote resources/boilerplate.lock: gruntwork-io/boilerplate v${to}, from ${from}${note}`,
      )
    },
  )

  it("refuses a lock that is not one before it asks the API, and leaves it", async () => {
    writeLock({ ...lockOf(), version: "not a version" })
    const before = readFileSync(lockFile(), "utf8")
    serveRelease("0.18.0")
    expect(await run(["bump", "0.18.0"])).toBe(EXIT.usage)
    expect(stderr()).toContain("resources/boilerplate.lock is not a lock:")
    expect(stderr()).toContain('at ["version"]')
    expect(requests).toEqual([])
    expect(readFileSync(lockFile(), "utf8")).toBe(before)
  })

  it("passes over the version the lock names when no digest changed", async () => {
    serveRelease("0.17.1")
    expect(await run(["bump", "0.17.1"])).toBe(EXIT.ok)
    expect(err).toEqual([
      "wrote resources/boilerplate.lock: gruntwork-io/boilerplate v0.17.1, which it pinned already",
      "No pin changed.",
    ])
  })

  it("refuses an answer for another release, and leaves the lock", async () => {
    const before = readFileSync(lockFile(), "utf8")
    serveOtherRelease("0.18.0", "0.1.0")
    expect(await run(["bump", "0.18.0"])).toBe(EXIT.mismatch)
    expect(stderr()).toContain('gruntwork-io/boilerplate v0.18.0: the API answered with "v0.1.0"')
    expect(readFileSync(lockFile(), "utf8")).toBe(before)
  })

  it("leaves the lock as it was when the API gives no digest for a file it pins", async () => {
    const before = readFileSync(lockFile(), "utf8")
    serveRelease("0.18.0", (asset) =>
      asset === "boilerplate_windows_amd64.exe" ? null : `sha256:${sha256(bytes(asset, "0.18.0"))}`,
    )
    expect(await run(["bump", "0.18.0"])).toBe(EXIT.mismatch)
    expect(stderr()).toContain("boilerplate_windows_amd64.exe: the API gives no SHA-256 digest")
    expect(stderr()).toContain("resources/boilerplate.lock is unchanged.")
    expect(readFileSync(lockFile(), "utf8")).toBe(before)
  })
})

describe("the checked-in lock", () => {
  it("is a lock: the CLI for every platform the app is built for, and the WASM build", async () => {
    const lock = await readLock({ root: path.resolve(import.meta.dirname, "../..") })
    expect(Object.keys(lock.cli).sort()).toEqual([...PLATFORMS].sort())
    expect(Object.keys(lock.wasm).sort()).toEqual([...WASM].sort())
  })
})
