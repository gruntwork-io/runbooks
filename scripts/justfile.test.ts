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

/** The recipe that installs the dependencies bun.lock pins, and what it runs. */
const INSTALL = "_bun-install"
const INSTALL_BODY = "@mise x bun -- bun scripts/bun-install.ts"

/**
 * The recipes that run nothing from node_modules or the repo's packages, so
 * need no install. Every other recipe reaches INSTALL through its
 * dependencies, so a checkout just cloned or pulled needs no `bun install`.
 */
const NEEDS_NO_INSTALL = [
  // Lists the recipes.
  "default",
  // Removes what the build and the fetches wrote.
  "clean",
  INSTALL,
  // Reads folders with Node's own modules, and runs before an install.
  "_no-nested-node-modules",
  // Runs the CLI a package holds, which needs no node_modules.
  "check-packaged-cli",
  // Installs docs/'s own dependencies, from docs/bun.lock.
  "test-docs",
]

interface Dump {
  readonly modules: Readonly<Record<string, unknown>>
  readonly recipes: Readonly<
    Record<
      string,
      {
        readonly dependencies: ReadonlyArray<{ readonly recipe: string }>
        readonly body: ReadonlyArray<ReadonlyArray<unknown>>
      }
    >
  >
}

/** The justfile, as just dumps it. */
function dump(root: string): Dump {
  const dumped = Bun.spawnSync(
    ["just", "--justfile", path.join(root, "justfile"), "--dump", "--dump-format", "json"],
    { cwd: root },
  )
  if (dumped.exitCode !== 0) throw new Error(`just --dump failed: ${dumped.stderr.toString()}`)
  return JSON.parse(dumped.stdout.toString()) as Dump
}

/** Each recipe's dependencies, by name. */
function dependenciesOf(root: string): ReadonlyMap<string, ReadonlyArray<string>> {
  return new Map(
    Object.entries(dump(root).recipes).map(([name, recipe]) => [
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

  it("installs the dependencies before each recipe that runs the repo's code", () => {
    const { modules } = dump(ROOT)
    expect(
      Object.keys(modules),
      "this test reads only the root justfile's recipes: check a module's too",
    ).toEqual([])

    const dependencies = dependenciesOf(ROOT)
    const installs = (recipe: string, seen = new Set<string>()): boolean => {
      if (seen.has(recipe)) return false
      seen.add(recipe)
      return (dependencies.get(recipe) ?? []).some(
        (dependency) => dependency === INSTALL || installs(dependency, seen),
      )
    }
    expect(
      NEEDS_NO_INSTALL.filter((recipe) => !dependencies.has(recipe)),
      "NEEDS_NO_INSTALL names a recipe the justfile doesn't have",
    ).toEqual([])
    expect(
      [...dependencies.keys()].filter(
        (recipe) => !NEEDS_NO_INSTALL.includes(recipe) && !installs(recipe),
      ),
      `add ${INSTALL} to each of these recipes' dependencies, or, if it runs nothing from node_modules or the repo's packages, to NEEDS_NO_INSTALL with the reason`,
    ).toEqual([])
    expect(
      NEEDS_NO_INSTALL.filter((recipe) => installs(recipe)),
      "these recipes install, so take them out of NEEDS_NO_INSTALL",
    ).toEqual([])
  })

  it(`runs scripts/bun-install.ts as ${INSTALL}, which installs frozen and one at a time`, () => {
    const recipe = dump(ROOT).recipes[INSTALL]
    expect(recipe?.dependencies).toEqual([])
    expect(recipe?.body).toEqual([[INSTALL_BODY]])
  })
})
