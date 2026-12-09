import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

/**
 * What an installed app updates by, and what CI starts on, as 0.35.0
 * shipped them: package.json's electron-builder settings, the justfile's
 * packaging recipes and test.yml's triggers. No other check fails when one
 * changes.
 */
const ROOT = path.join(import.meta.dir, "..")

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The value `keys` reach from `value`, or undefined where one is missing. */
const at = (value: unknown, ...keys: ReadonlyArray<string>): unknown =>
  keys.reduce<unknown>((each, key) => (isRecord(each) ? each[key] : undefined), value)

const packageJson: unknown = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
const testWorkflow: unknown = Bun.YAML.parse(
  readFileSync(path.join(ROOT, ".github/workflows/test.yml"), "utf8"),
)

describe("package.json: what an installed app updates by", () => {
  // The app's id, its name and its artifacts' names are what an installed
  // copy and the release's update feed (latest*.yml) find each other by.
  // Changing one leaves every installed app on the version it has.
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

  // electron-builder's GitHub publisher writes the update files of the
  // channel `latest` whatever the app's version, unless the config names
  // another. So a beta (0.36.0-beta.1) writes latest*.yml, as a release
  // does: the only files electron-updater reads for a release, the ones it
  // falls back to for a beta whose own (beta*.yml) is missing, and the ones
  // the release workflow's macOS merge step reads.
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

  // macOS's auto-update downloads the zip, and release.yml's "Verify macOS
  // artifacts" step tests each out/*.zip, so a build with no zip fails the
  // release only once it runs.
  it("builds a dmg and a zip for macOS", () => {
    expect(at(packageJson, "build", "mac", "target")).toEqual(["dmg", "zip"])
  })

  // An app that isn't notarized is refused by Gatekeeper on the machines
  // that download it, and nothing in the build fails without it.
  it("notarizes the macOS app", () => {
    expect(at(packageJson, "build", "mac", "notarize")).toBe(true)
  })
})

describe("test.yml", () => {
  it("runs on pull requests", () => {
    const triggers = at(testWorkflow, "on")
    expect(isRecord(triggers) ? Object.keys(triggers) : []).toContain("pull_request")
  })
})

/** The text of each line of a justfile recipe's body, an interpolation left out. */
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
  // The release workflow is the only uploader: electron-builder's own
  // publish raced it with duplicate uploads of each artifact.
  it.each(["package", "package-local"])("%s never lets electron-builder publish", (recipe) => {
    const runs = bodyOf(recipe).filter(
      (line) => /\belectron-builder\b/u.test(line) && !line.trimStart().startsWith("#"),
    )
    expect(runs.length).toBeGreaterThan(0)
    expect(runs.filter((line) => !line.includes("--publish never"))).toEqual([])
  })
})
