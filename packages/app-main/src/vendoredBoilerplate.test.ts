import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { appBoilerplate } from "./vendoredBoilerplate.ts"

/** electron-builder's config, in package.json: what it copies beside app.asar. */
const Config = Schema.Struct({
  build: Schema.Struct({
    extraResources: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  }),
})
const REPOSITORY = path.resolve(import.meta.dirname, "../../..")
const WORKER = "/app/main/wasmWorker.js"
const { build } = Schema.decodeUnknownSync(Config)(
  JSON.parse(readFileSync(path.join(REPOSITORY, "package.json"), "utf8")),
)

/** Where electron-builder puts `file`, a path in the repository, under a packaged app's resources: none if it ships none. */
const packagedAt = (file: string) => {
  const relative = path.relative(REPOSITORY, file)
  const shipped = build.extraResources.find(
    ({ from }) => relative === from || relative.startsWith(`${from}/`),
  )
  return shipped && path.join(shipped.to, path.relative(shipped.from, relative))
}

describe("the boilerplate the app renders with", () => {
  it("is the repository's resources/bin and resources/wasm, unpackaged, and if they are missing the developer fetches them", () => {
    const { cli, wasm } = appBoilerplate(
      path.join(REPOSITORY, "resources"),
      "darwin",
      false,
      WORKER,
    )
    expect(path.relative(REPOSITORY, cli.path)).toBe("resources/bin/boilerplate")
    expect(path.relative(REPOSITORY, wasm.folder)).toBe("resources/wasm")
    for (const { whenMissing } of [cli, wasm])
      expect(whenMissing).toContain("just fetch-boilerplate")
  })

  // A packaged app looks in its resources where electron-builder put the
  // repository's: the installed 0.31.0 has Contents/Resources/wasm beside
  // Contents/Resources/bin/boilerplate.
  it("is where electron-builder ships them in a packaged app, and if they are missing the person reinstalls Runbooks", () => {
    const unpackaged = appBoilerplate(path.join(REPOSITORY, "resources"), "darwin", false, WORKER)
    const packaged = appBoilerplate(
      "/Applications/Runbooks.app/Contents/Resources",
      "darwin",
      true,
      WORKER,
    )
    expect(
      path.join(
        "/Applications/Runbooks.app/Contents/Resources",
        packagedAt(unpackaged.cli.path) ?? "nowhere",
      ),
    ).toBe(packaged.cli.path)
    expect(
      path.join(
        "/Applications/Runbooks.app/Contents/Resources",
        packagedAt(unpackaged.wasm.folder) ?? "nowhere",
      ),
    ).toBe(packaged.wasm.folder)
    for (const { whenMissing } of [packaged.cli, packaged.wasm]) {
      expect(whenMissing).toContain("reinstall Runbooks")
      expect(whenMissing).not.toContain("just")
    }
  })

  it("is boilerplate.exe on Windows", () => {
    expect(
      path.basename(appBoilerplate("C:/Runbooks/resources", "win32", true, WORKER).cli.path),
    ).toBe("boilerplate.exe")
  })
})
