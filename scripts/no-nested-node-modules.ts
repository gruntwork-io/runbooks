// Fail fast if a folder at the repository's root holds packages in a
// node_modules of its own, though it has no package.json.
//
// Every dependency comes from the root package.json and node_modules. A
// folder with a package.json of its own, such as docs/, is a separate project
// and is left alone. In any other folder a node_modules is left from an old
// per-folder install, and it shadows the root tree for imports from that
// folder (Node, Bun, Vite and tsc all resolve the nearest node_modules first),
// silently giving stale versions or two copies of react/effect. Entries
// starting with "." (.vite, .vite-temp, .tmp) are tool caches, not packages,
// so they are allowed.
//
// Called from web/vitest.config.ts and web/playwright.config.ts, so a `bunx
// vitest` or `bunx playwright` on web/ is guarded. Run directly (`bun
// scripts/no-nested-node-modules.ts`) by the justfile's _no-nested-node-modules
// recipe and by package.json's typecheck and test, so every entry point asks
// for the same one-time cleanup.
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/** Whether `dir` holds an entry that is not a tool's cache; false when it isn't a folder. */
function holdsPackages(dir: string): boolean {
  try {
    return readdirSync(dir).some((name) => !name.startsWith("."))
  } catch {
    return false // absent (the normal case) or not a directory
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

// import.meta.url rather than Bun's import.meta.dir, so `node` can run it too.
if (import.meta.main) {
  try {
    assertNoNestedNodeModules(fileURLToPath(new URL("..", import.meta.url)))
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
