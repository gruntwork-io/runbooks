import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { appPlugins } from "./vendoredPlugins.ts"

/** electron-builder's config, in package.json: what it copies beside app.asar. */
const Config = Schema.Struct({
  build: Schema.Struct({
    extraResources: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  }),
})
const REPOSITORY = path.resolve(import.meta.dirname, "../../..")
const RESOURCES = "/Applications/Runbooks.app/Contents/Resources"
const { build } = Schema.decodeUnknownSync(Config)(
  JSON.parse(readFileSync(path.join(REPOSITORY, "package.json"), "utf8")),
)

/** Where electron-builder puts `file`, a path in the repository, under a packaged app's resources: none if it ships none. */
const packagedAt = (file: string) => {
  const relative = path.relative(REPOSITORY, file)
  const shipped = build.extraResources.find(
    ({ from }) => relative === from || relative.startsWith(`${from}/`),
  )
  return shipped && path.join(RESOURCES, shipped.to, path.relative(shipped.from, relative))
}

describe("the credential plugins the app signs in with", () => {
  it("are the repository's resources/bin and resources/plugins.lock, unpackaged, and if one is missing the developer fetches it", () => {
    const plugins = appPlugins(path.join(REPOSITORY, "resources"), false)
    expect(path.relative(REPOSITORY, plugins.binDir)).toBe("resources/bin")
    expect(path.relative(REPOSITORY, plugins.lockFile)).toBe("resources/plugins.lock")
    expect(plugins.whenMissing).toContain("just fetch-plugins")
  })

  it("are where electron-builder ships them in a packaged app, and if one is missing the person reinstalls Runbooks", () => {
    const unpackaged = appPlugins(path.join(REPOSITORY, "resources"), false)
    const packaged = appPlugins(RESOURCES, true)
    expect(packagedAt(unpackaged.binDir)).toBe(packaged.binDir)
    expect(packagedAt(unpackaged.lockFile)).toBe(packaged.lockFile)
    expect(packaged.whenMissing).toContain("reinstall Runbooks")
    expect(packaged.whenMissing).not.toContain("just")
  })
})
