/**
 * The baseline gate's fakes: "no block runs against the fake credential
 * provider" (the rebuild's finish line). CI's "Baseline Gate" job runs it:
 *
 *   bun baseline/gate/fakes.ts
 *
 * For each entry that runs blocks (`ENTRIES`: the `runbooks` CLI and the
 * app's main process), it follows what the entry loads at run time
 * (scripts/import-graph.ts) to each file that imports a fake (`fakesIn`)
 * itself. A file may, if it is a fake, or if GUARDED names it with the
 * guard that keeps the fake out of a shipped run and the test that proves
 * the guard. It exits 1, naming each entry and the chain of imports to the
 * file, while an entry loads a fake past no guard, or while GUARDED names a
 * file no entry loads a fake through, or a test that does not call its
 * guard.
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { importGraph } from "../../scripts/import-graph.ts"

const ROOT = path.resolve(import.meta.dir, "../..")

/** The entries that run blocks: the `runbooks` CLI's, and the app's main process. */
export const ENTRIES = ["packages/cli/src/main.ts", "packages/app-main/src/main.ts"] as const

/** The fake credential provider: its core, the blocks' scripts for it, and each block's script. */
export const fakesIn = (root: string): ReadonlyArray<string> => [
  "packages/core/src/credential/fake.ts",
  "blocks/fakes.ts",
  ...[...new Bun.Glob("blocks/*/fake.ts").scanSync({ cwd: root })].sort(),
]

/** A file that imports a fake and chooses it only behind `guard`, which `test` proves. */
export interface Guard {
  readonly guard: string
  readonly test: string
  readonly why: string
}

export const GUARDED: Readonly<Record<string, Guard>> = {
  "packages/app-main/src/engine.ts": {
    guard: "fakeCredentialsOn",
    test: "packages/app-main/src/engine.test.ts",
    why: "the dev mode (#733): only an app that is not packaged, with RUNBOOKS_FAKE_CREDENTIALS=1",
  },
  "packages/cli/src/credentialProviders.ts": {
    guard: "fakeCredentialsOn",
    test: "packages/cli/src/credentialProviders.test.ts",
    why: "as the app's dev mode: only a runbooks run from source by Bun, not compiled, with RUNBOOKS_FAKE_CREDENTIALS=1, for the tests whose runbooks sign in with the fakes' logins",
  },
}

/** A file an entry loads that imports a fake itself, and the imports from the entry to it. */
export interface Importer {
  readonly entry: string
  readonly importer: string
  readonly fakes: ReadonlyArray<string>
  readonly via: ReadonlyArray<string>
}

/**
 * The files `entry` loads at run time, but the fakes, that import one of
 * `fakes` themselves. A type-only import loads nothing, so is not one. Only
 * a file whose text says "fake" is followed: an import of a fake names it.
 */
export function importersOf(
  root: string,
  entry: string,
  fakes: ReadonlyArray<string>,
): ReadonlyArray<Importer> {
  return importGraph(root, entry)
    .files.filter(
      ({ name }) =>
        !fakes.includes(name) && /fake/iu.test(readFileSync(path.join(root, name), "utf8")),
    )
    .flatMap(({ name, via }) => {
      const direct = importGraph(root, name)
        .files.filter((file) => file.via.length === 1 && fakes.includes(file.name))
        .map((file) => file.name)
      return direct.length === 0 ? [] : [{ entry, importer: name, fakes: direct, via }]
    })
}

/** The importers past no guard, and the guards no importer or test bears out. */
export function verdictOf(
  importers: ReadonlyArray<Importer>,
  guarded: Readonly<Record<string, Guard>>,
  textOf: (file: string) => string,
): { readonly unguarded: ReadonlyArray<Importer>; readonly stale: ReadonlyArray<string> } {
  return {
    unguarded: importers.filter(({ importer }) => !Object.hasOwn(guarded, importer)),
    stale: Object.entries(guarded)
      .filter(
        ([file, { guard, test }]) =>
          !importers.some(({ importer }) => importer === file) ||
          !textOf(test).includes(`${guard}(`),
      )
      .map(([file]) => file),
  }
}

const chainOf = ({ via, importer }: Importer) => [...via, importer].join(" > ")

function main(): number {
  const fakes = fakesIn(ROOT)
  const importers = ENTRIES.flatMap((entry) => importersOf(ROOT, entry, fakes))
  const { unguarded, stale } = verdictOf(importers, GUARDED, (file) =>
    readFileSync(path.join(ROOT, file), "utf8"),
  )
  for (const importer of importers) {
    const guard = GUARDED[importer.importer]
    console.log(
      `${guard === undefined ? "UNGUARDED" : "GUARDED"} ${importer.entry} loads ${importer.fakes.join(", ")} through ${chainOf(importer)}${guard === undefined ? "" : `, behind ${guard.guard}: ${guard.why} (${guard.test})`}`,
    )
  }
  for (const file of stale)
    console.log(
      `STALE ${file}: GUARDED names it, but no entry loads a fake through it, or its test does not call its guard`,
    )
  const loading = new Set(unguarded.map(({ entry }) => entry))
  console.log(
    `${ENTRIES.length} entries that run blocks: ${loading.size} ${loading.size === 1 ? "loads" : "load"} a fake past no guard${loading.size === 0 ? "" : ` (${[...loading].join(", ")})`}.`,
  )
  return unguarded.length === 0 && stale.length === 0 ? 0 : 1
}

if (import.meta.main) process.exitCode = main()
