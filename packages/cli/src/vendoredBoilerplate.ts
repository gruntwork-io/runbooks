import path from "node:path"
import type { BoilerplateCli } from "@runbooks/platform-node/layers/WasmBoilerplate"

/**
 * The vendored boilerplate CLI for a `runbooks` run as `execPath`: beside a
 * compiled `runbooks`, as resources/bin holds both, or `repository`'s
 * resources/bin when Bun runs main.ts. Never a `boilerplate` on PATH. A
 * person with a compiled `runbooks` has no checkout to fetch it into.
 */
export function vendoredBoilerplate(
  execPath: string,
  platform: NodeJS.Platform,
  repository: string,
): BoilerplateCli {
  const name = platform === "win32" ? "boilerplate.exe" : "boilerplate"
  return path.basename(execPath, ".exe") === "bun"
    ? {
        path: path.join(repository, "resources", "bin", name),
        whenMissing: "Run `just fetch-boilerplate` in the repository, which puts it there.",
      }
    : {
        path: path.join(path.dirname(execPath), name),
        whenMissing:
          "Runbooks is installed with it beside runbooks: reinstall Runbooks, or put the boilerplate CLI there.",
      }
}
