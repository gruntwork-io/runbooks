// The justfile's _no-nested-node-modules recipe and package.json's typecheck and test run this.
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

function holdsPackages(dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => !name.startsWith("."))
  } catch {
    return false
  }
}

export function assertNoNestedNodeModules(repoRoot: string): void {
  const found = readdirSync(repoRoot, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith(".") &&
        entry.name !== "node_modules" &&
        !existsSync(path.join(repoRoot, entry.name, "package.json")),
    )
    .map((entry) => `${entry.name}/node_modules`)
    .filter((nested) => holdsPackages(path.join(repoRoot, nested)))
    .sort()
  if (found.length === 0) return

  throw new Error(
    found.map((dir) => `${dir} contains packages from an old per-directory install.`).join("\n") +
      `\nAll dependencies now come from the root node_modules. Remove ${found.length > 1 ? "them" : "it"}: rm -rf ${found.join(" ")}`,
  )
}

if (import.meta.main) {
  try {
    assertNoNestedNodeModules(fileURLToPath(new URL("..", import.meta.url)))
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
