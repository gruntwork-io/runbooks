import { readFileSync } from "node:fs"
import path from "node:path"
import { Predicate } from "effect"

export function appVersion(): string {
  const manifest: unknown = JSON.parse(
    readFileSync(path.resolve(import.meta.dir, "../../../package.json"), "utf8"),
  )
  const version =
    Predicate.isObjectOrArray(manifest) && "version" in manifest ? manifest.version : undefined
  if (typeof version !== "string") throw new Error("package.json has no version.")
  return version
}
