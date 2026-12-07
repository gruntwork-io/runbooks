import { describe, expect, it } from "bun:test"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")

/**
 * The recipes that start or package Runbooks from this repo, where it runs
 * what resources/bin and resources/wasm hold: the boilerplate CLI and its
 * WASM build, and the credential plugins resources/plugins.lock pins.
 */
const RUN_FROM_RESOURCES = ["dev", "package-local", "package", "gate-fixtures"]

/** What each of those fetches first, so a fresh checkout runs as a release does. */
const FETCHES = ["fetch-boilerplate", "fetch-plugins"]

/** Each recipe's dependencies, by name, as just dumps them. */
function dependenciesOf(root: string): ReadonlyMap<string, ReadonlyArray<string>> {
  const dumped = Bun.spawnSync(
    ["just", "--justfile", path.join(root, "justfile"), "--dump", "--dump-format", "json"],
    { cwd: root },
  )
  if (dumped.exitCode !== 0) throw new Error(`just --dump failed: ${dumped.stderr.toString()}`)
  const { recipes } = JSON.parse(dumped.stdout.toString()) as {
    readonly recipes: Readonly<
      Record<string, { readonly dependencies: ReadonlyArray<{ readonly recipe: string }> }>
    >
  }
  return new Map(
    Object.entries(recipes).map(([name, recipe]) => [
      name,
      recipe.dependencies.map((each) => each.recipe),
    ]),
  )
}

describe("the justfile", () => {
  it.each(RUN_FROM_RESOURCES)(
    "%s fetches the boilerplate and the plugins before it runs Runbooks",
    (recipe) => {
      const dependencies = dependenciesOf(ROOT).get(recipe)
      expect(dependencies).toBeDefined()
      expect(FETCHES.filter((fetch) => !dependencies?.includes(fetch))).toEqual([])
    },
  )
})
