import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const ROOT = path.resolve(import.meta.dir, "..")

const RUN_FROM_RESOURCES = ["dev", "package-local", "package", "gate-fixtures"]

const FETCHES = ["fetch-boilerplate", "fetch-plugins"]

const INSTALL = "_bun-install"
const INSTALL_BODY = "@mise x bun -- bun scripts/bun-install.ts"

const NEEDS_NO_INSTALL: Readonly<Record<string, string>> = {
  default: "lists the recipes",
  clean: "removes build output",
  [INSTALL]: "is the install",
  "_no-nested-node-modules": "runs a script that imports only Node's modules",
  "check-packaged-cli": "runs the package's compiled CLI",
  "test-docs": "installs the docs site's own packages",
}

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

function dump(root: string): Dump {
  const dumped = Bun.spawnSync(
    ["just", "--justfile", path.join(root, "justfile"), "--dump", "--dump-format", "json"],
    { cwd: root },
  )
  if (dumped.exitCode !== 0) throw new Error(`just --dump failed: ${dumped.stderr.toString()}`)
  return JSON.parse(dumped.stdout.toString()) as Dump
}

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
      Object.keys(NEEDS_NO_INSTALL).filter((recipe) => !dependencies.has(recipe)),
      "NEEDS_NO_INSTALL names a recipe the justfile doesn't have",
    ).toEqual([])
    expect(
      [...dependencies.keys()].filter(
        (recipe) => !Object.hasOwn(NEEDS_NO_INSTALL, recipe) && !installs(recipe),
      ),
      `add ${INSTALL} to each of these recipes' dependencies, or, if it runs nothing from node_modules or the repo's packages, to NEEDS_NO_INSTALL with the reason`,
    ).toEqual([])
    expect(
      Object.keys(NEEDS_NO_INSTALL).filter((recipe) => installs(recipe)),
      "these recipes install, so take them out of NEEDS_NO_INSTALL",
    ).toEqual([])
    expect(
      Object.entries(NEEDS_NO_INSTALL)
        .filter(([, reason]) => reason.trim() === "")
        .map(([recipe]) => recipe),
      "NEEDS_NO_INSTALL gives each recipe its reason",
    ).toEqual([])
  })

  it("asks for the same cleanup of a nested node_modules in each entry point: _no-nested-node-modules, and package.json's typecheck and test", () => {
    const SCRIPT = "scripts/no-nested-node-modules.ts"
    const recipe = dump(ROOT).recipes["_no-nested-node-modules"]
    expect(JSON.stringify(recipe?.body)).toContain(SCRIPT)
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      readonly scripts: Readonly<Record<string, string>>
    }
    expect(
      ["typecheck", "test"].filter((name) => !scripts[name]?.startsWith(`bun ${SCRIPT} && `)),
    ).toEqual([])
    const dependencies = dependenciesOf(ROOT)
    expect(
      ["typecheck", "test-unit"].filter(
        (name) => !dependencies.get(name)?.includes("_no-nested-node-modules"),
      ),
    ).toEqual([])
  })

  it(`runs scripts/bun-install.ts as ${INSTALL}, which installs frozen and one at a time`, () => {
    const recipe = dump(ROOT).recipes[INSTALL]
    expect(recipe?.dependencies).toEqual([])
    expect(recipe?.body).toEqual([[INSTALL_BODY]])
  })
})

const ranRecipe = (recipe: string, env: Readonly<Record<string, string>>) => {
  const just = Bun.which("just")
  if (just === null) throw new Error("just is not on PATH")
  const stubs = mkdtempSync(path.join(tmpdir(), "just-test-stubs-"))
  const home = mkdtempSync(path.join(tmpdir(), "just-test-home-"))
  const called = path.join(stubs, "called")
  writeFileSync(path.join(stubs, "just"), `#!/bin/sh\necho "just $*" >> "${called}"\n`, {
    mode: 0o755,
  })
  writeFileSync(
    path.join(stubs, "mise"),
    '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
    { mode: 0o755 },
  )
  try {
    const ran = Bun.spawnSync(
      [
        just,
        "--justfile",
        path.join(ROOT, "justfile"),
        "--working-directory",
        ROOT,
        "--no-deps",
        recipe,
      ],
      {
        env: {
          PATH: [stubs, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
          HOME: home,
          TMPDIR: home,
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    )
    return {
      exitCode: ran.exitCode,
      stdout: ran.stdout.toString(),
      stderr: ran.stderr.toString(),
      calls: existsSync(called) ? readFileSync(called, "utf8") : "",
    }
  } finally {
    rmSync(stubs, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
}

const BY_HAND: ReadonlyArray<[string, Readonly<Record<string, string>>]> = [
  ["with no CI set", {}],
  ["with a CI set by hand", { CI: "true" }],
]

describe("just test", () => {
  const ranTest = (env: Readonly<Record<string, string>>) => {
    const { exitCode, stdout, calls } = ranRecipe("test", env)
    return { exitCode, stdout, calls }
  }

  it("runs the unit, e2e and docs tests first, and the baseline's fixtures only from its own body", () => {
    const dependencies = dependenciesOf(ROOT).get("test") ?? []
    expect(
      ["test-unit", "test-e2e", "test-docs"].filter((recipe) => !dependencies.includes(recipe)),
    ).toEqual([])
    expect(dependencies).not.toContain("test-runbooks")
  })

  it.each(BY_HAND)(
    "outside GitHub Actions, %s, says it skipped the baseline's fixtures and how to run them, and runs no test-runbooks",
    (_, env) => {
      const ran = ranTest(env)
      expect({ exitCode: ran.exitCode, calls: ran.calls }).toEqual({ exitCode: 0, calls: "" })
      expect(ran.stdout).toContain("RUNBOOKS_REAL_CREDENTIALS=1 just test-runbooks")
    },
  )

  it.each<[string, Readonly<Record<string, string>>]>([
    ["on GitHub Actions", { GITHUB_ACTIONS: "true" }],
    ["with RUNBOOKS_REAL_CREDENTIALS=1", { RUNBOOKS_REAL_CREDENTIALS: "1" }],
  ])("runs test-runbooks %s, and says nothing was skipped", (_, env) => {
    expect(ranTest(env)).toEqual({ exitCode: 0, stdout: "", calls: "just test-runbooks\n" })
  })
})

describe("just gate-fixtures", () => {
  const REFUSE = "_refuse-fixtures-outside-ci"

  it("refuses outside CI after it installs, before it fetches the boilerplate or the plugins", () => {
    const dependencies = dependenciesOf(ROOT).get("gate-fixtures") ?? []
    const at = (recipe: string) => dependencies.indexOf(recipe)
    expect([INSTALL, REFUSE, ...FETCHES].map((recipe) => [recipe, at(recipe) >= 0])).toEqual(
      [INSTALL, REFUSE, ...FETCHES].map((recipe) => [recipe, true]),
    )
    expect(at(INSTALL)).toBeLessThan(at(REFUSE))
    expect(FETCHES.filter((fetch) => at(fetch) < at(REFUSE))).toEqual([])
  })

  it("runs only the gate's --refuse-only", () => {
    expect(dump(ROOT).recipes[REFUSE]?.body).toEqual([
      ["mise x bun -- bun baseline/gate/fixtures.ts --refuse-only"],
    ])
  })

  it.each(BY_HAND)("stops with the gate's refusal outside GitHub Actions, %s", (_, env) => {
    const ran = ranRecipe(REFUSE, env)
    expect({ exitCode: ran.exitCode, stdout: ran.stdout, calls: ran.calls }).toEqual({
      exitCode: 1,
      stdout: "",
      calls: "",
    })
    expect(ran.stderr).toContain("RUNBOOKS_REAL_CREDENTIALS=1 just test-runbooks")
  })
})
