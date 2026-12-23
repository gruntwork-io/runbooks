import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const ROOT = path.join(import.meta.dir, "..")

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>((each, key) => (isRecord(each) ? each[key] : undefined), value)

const packageJson: unknown = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
const testWorkflow: unknown = Bun.YAML.parse(
  readFileSync(path.join(ROOT, ".github/workflows/test.yml"), "utf8"),
)

describe("package.json: what an installed app updates by", () => {
  // The app's id, name and artifact names are what an installed copy and the update feed find each other by.
  it.each([
    ["build.appId", ["build", "appId"], "io.gruntwork.runbooks"],
    ["build.productName", ["build", "productName"], "Runbooks"],
    [
      "build.artifactName",
      ["build", "artifactName"],
      "${productName}-${version}-${os}-${arch}.${ext}",
    ],
    [
      "build.publish",
      ["build", "publish"],
      { provider: "github", owner: "gruntwork-io", repo: "runbooks" },
    ],
    ["main", ["main"], "app-out/main/index.js"],
  ] as const)("%s is what 0.35.0 shipped with", (_name, keys, expected) => {
    expect(at(packageJson, ...keys)).toEqual(expected)
  })

  it.each(["mac", "dmg", "linux", "deb", "win", "nsis"])(
    "build.%s names no artifact of its own",
    (section) => {
      expect(at(packageJson, "build", section, "artifactName")).toBeUndefined()
    },
  )

  // electron-builder's GitHub publisher writes the `latest` channel's update files whatever the app's version.
  it("names no update channel, so a beta's update files are latest*.yml like a release's", () => {
    expect(at(packageJson, "build", "publish", "channel")).toBeUndefined()
    for (const section of ["mac", "dmg", "linux", "deb", "win", "nsis"])
      expect(at(packageJson, "build", section, "publish")).toBeUndefined()
  })
})

describe("package.json: what a release build holds", () => {
  it("packs the build electron-vite writes, app-out", () => {
    expect(at(packageJson, "build", "files")).toEqual(["app-out/**/*"])
  })

  // macOS's auto-update downloads the zip, and release.yml's Verify step tests each out/*.zip.
  it("builds a dmg and a zip for macOS", () => {
    expect(at(packageJson, "build", "mac", "target")).toEqual(["dmg", "zip"])
  })

  // An app that isn't notarized is refused by Gatekeeper, and nothing in the build fails without it.
  it("notarizes the macOS app", () => {
    expect(at(packageJson, "build", "mac", "notarize")).toBe(true)
  })
})

describe("package.json: what the Linux .deb brings with it", () => {
  // A missing one is only seen on a bare system: a desktop, and CI's runner, have most already.
  it("depends on what the app is linked against and what it runs", () => {
    expect(at(packageJson, "build", "deb", "depends")).toEqual([
      "libgtk-3-0",
      "libnotify4",
      "libnss3",
      "libxss1",
      "libxtst6",
      "xdg-utils",
      "libatspi2.0-0",
      "libuuid1",
      "libsecret-1-0",
      "libgbm1",
      // In this order: Ubuntu 24.04's libasound2 is a name a package without the library provides too.
      "libasound2t64 | libasound2",
      // With no version: Ubuntu 22.04's git is older than the app asks for, and the app says so.
      "git",
    ])
  })

  // Saving sessions needs a secret service. Recommended, so a desktop that has one gets no other.
  it("recommends a secret service, and nothing for a tray icon", () => {
    expect(at(packageJson, "build", "deb", "recommends")).toEqual([
      "gnome-keyring | kwalletmanager | org.freedesktop.secrets",
    ])
  })
})

describe("test.yml", () => {
  it("runs on pull requests", () => {
    const triggers = at(testWorkflow, "on")
    expect(isRecord(triggers) ? Object.keys(triggers) : []).toContain("pull_request")
  })
})

function bodyOf(recipe: string): ReadonlyArray<string> {
  const dumped = Bun.spawnSync(
    ["just", "--justfile", path.join(ROOT, "justfile"), "--dump", "--dump-format", "json"],
    { cwd: ROOT },
  )
  if (dumped.exitCode !== 0) throw new Error(`just --dump failed: ${dumped.stderr.toString()}`)
  const body = at(JSON.parse(dumped.stdout.toString()), "recipes", recipe, "body")
  if (!Array.isArray(body)) throw new Error(`the justfile has no recipe ${recipe}`)
  return body.map((line: unknown) =>
    Array.isArray(line) ? line.filter((part) => typeof part === "string").join("") : "",
  )
}

describe("the justfile's packaging recipes", () => {
  it.each(["package", "package-local"])("%s never lets electron-builder publish", (recipe) => {
    const runs = bodyOf(recipe).filter(
      (line) => /\belectron-builder\b/u.test(line) && !line.trimStart().startsWith("#"),
    )
    expect(runs.length).toBeGreaterThan(0)
    expect(runs.filter((line) => !line.includes("--publish never"))).toEqual([])
  })
})
