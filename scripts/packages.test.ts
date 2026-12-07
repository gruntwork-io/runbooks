import { describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { PACKAGES, packageOf, type PackageName } from "./packages.ts"

const ROOT = path.resolve(import.meta.dir, "..")
const BASE = "tsconfig.packages.json"
/** A cold `bun check` of the renderer's references took 4,318 ms on CI and 5,058 ms in a later run, against bun test's 5,000 ms default. */
const COLD_CHECK_TIMEOUT_MS = 60_000

interface TsConfig {
  readonly extends?: string
  readonly references?: ReadonlyArray<{ readonly path: string }>
  readonly compilerOptions?: { readonly paths?: Record<string, ReadonlyArray<string>> }
}

const read = async (file: string): Promise<TsConfig> =>
  Bun.JSONC.parse(await Bun.file(path.join(ROOT, file)).text()) as TsConfig

const names = Object.keys(PACKAGES) as PackageName[]
const existing = names.filter((name) =>
  existsSync(path.join(ROOT, PACKAGES[name].dir, "tsconfig.json")),
)

describe("the packages", () => {
  it("are the projects that extend tsconfig.packages.json", async () => {
    const glob = new Bun.Glob("{blocks,packages}/**/tsconfig.json")
    const found: string[] = []
    for await (const file of glob.scan({ cwd: ROOT })) {
      if (file.includes("node_modules")) continue
      const config = await read(file)
      if (
        config.extends &&
        path.resolve(ROOT, path.dirname(file), config.extends) === path.join(ROOT, BASE)
      ) {
        found.push(path.dirname(file))
      }
    }
    expect(found.sort((a, b) => a.localeCompare(b))).toEqual(
      existing.map((name) => PACKAGES[name].dir).sort((a, b) => a.localeCompare(b)),
    )
    expect(existing).toEqual(expect.arrayContaining(["blocks-core", "core", "cli"]))
  })

  it.each(existing)("%s references only packages it may import", async (name) => {
    const dir = PACKAGES[name].dir
    const { references = [] } = await read(path.join(dir, "tsconfig.json"))
    const referenced = references.map((ref) =>
      packageOf(`${path.join(dir, ref.path)}/tsconfig.json`),
    )
    expect(
      referenced.filter((ref) => ref === undefined || !PACKAGES[name].mayImport.includes(ref)),
    ).toEqual([])
  })

  it("export only their own files", async () => {
    const { compilerOptions } = await read(BASE)
    const misplaced = Object.entries(compilerOptions?.paths ?? {}).flatMap(([key, targets]) => {
      const owner = /^@runbooks\/([a-z-]+)(?:\/|$)/.exec(key)?.[1]
      return targets
        .filter((target) => owner === undefined || packageOf(path.normalize(target)) !== owner)
        .map((target) => `${key} -> ${target}`)
    })
    expect(misplaced).toEqual([])
  })
})

/**
 * The window reads the core's protocol only, the blocks' view map only, and
 * the UI kit.
 * Each line of a probe file imports one export; the probe compiles as part of
 * app-renderer, with its options and references, from a folder under
 * node_modules/.tmp, where `effect` and `react` resolve as they do for the
 * package.
 */
describe("app-renderer's imports", () => {
  const IMPORTS = [
    { line: 'export type { EventEnvelope } from "@runbooks/core/protocol"', allowed: true },
    { line: 'export type { ViewProps } from "@runbooks/blocks/viewMap"', allowed: true },
    { line: 'export type { Button } from "@runbooks/ui/button"', allowed: true },
    { line: 'export type { Effect } from "effect"', allowed: true },
    { line: 'export type { ReactNode } from "react"', allowed: true },
    { line: 'export type { EngineClient } from "@runbooks/core/inProcess"', allowed: false },
    { line: 'export type { Command } from "@runbooks/blocks"', allowed: false },
    {
      line: 'export type { NodeFileSystemLive } from "@runbooks/platform-node/layers/NodeFileSystem"',
      allowed: false,
    },
  ]

  it(
    "compile for the protocol, the views, the kit, effect and React, and for no other package export",
    async () => {
      const renderer = path.join(ROOT, PACKAGES["app-renderer"].dir)
      const { references = [] } = await read(
        path.join(PACKAGES["app-renderer"].dir, "tsconfig.json"),
      )
      mkdirSync(path.join(ROOT, "node_modules", ".tmp"), { recursive: true })
      const dir = mkdtempSync(path.join(ROOT, "node_modules", ".tmp", "app-renderer-imports-"))
      try {
        const probe = path.join(dir, "probe.ts")
        writeFileSync(probe, IMPORTS.map(({ line }) => `${line}\n`).join(""))
        const config = {
          extends: path.join(renderer, "tsconfig.json"),
          compilerOptions: { rootDir: "." },
          references: references.map((ref) => ({ path: path.resolve(renderer, ref.path) })),
          include: ["probe.ts"],
        }
        writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify(config))
        const run = Bun.spawnSync([process.execPath, "check", "-p", dir, "--no-pretty"], {
          cwd: ROOT,
        })
        const errors = run.stdout
          .toString()
          .split("\n")
          .flatMap((output) => {
            const found = /^(.+)\((\d+),\d+\): error (TS\d+):/.exec(output)
            if (found === null) return []
            const [, file = "", line, code] = found
            return path.resolve(ROOT, file) === probe ? [`${line} ${code}`] : []
          })
        expect(errors).toEqual(
          IMPORTS.flatMap(({ allowed }, index) => (allowed ? [] : [`${index + 1} TS2307`])),
        )
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
    COLD_CHECK_TIMEOUT_MS,
  )
})

/**
 * Interfaces written for programs that are not TypeScript, which knip takes
 * as entries: scripts and CI read the CLI's reports, and a plugin binary
 * speaks the transport.
 */
const CONTRACTS = ["packages/cli/src/contract.ts", "packages/core/src/plugin/transport.ts"]

/**
 * The other files a package declares that knip takes as entries: the fakes,
 * a map the app and the CLI pass on whole (`import * as`), which knip does
 * not follow to each export, and the UI kit, shadcn's components kept whole.
 */
const OTHER_ENTRIES = ["blocks/fakes.ts", "packages/ui/src/**"]

/** knip.json's entries, each a glob, with knip's `!` (a program's) dropped. */
const knipEntries = async (): Promise<ReadonlyArray<Bun.Glob>> => {
  const { entry } = (await Bun.file(path.join(ROOT, "knip.json")).json()) as {
    readonly entry: ReadonlyArray<string>
  }
  return entry.map((glob) => new Bun.Glob(glob.replace(/!$/u, "")))
}

describe("knip", () => {
  it("takes each contract as an entry", async () => {
    const entries = await knipEntries()
    expect(CONTRACTS.filter((file) => !entries.some((glob) => glob.match(file)))).toEqual([])
  })

  // knip reports no entry as unused, nor an unused export of one: a file a
  // package declares is an entry only when a program starts it, so `knip
  // --production` reports one that no program reaches.
  it("takes no other file a package declares as an entry, but the fakes and the UI kit", async () => {
    const entries = await knipEntries()
    const allowed = [...CONTRACTS, ...OTHER_ENTRIES].map((glob) => new Bun.Glob(glob))
    const { compilerOptions } = await read(BASE)
    // A `*` in a path mapping matches across folders, as `**` does in a glob.
    const declared = Object.values(compilerOptions?.paths ?? {})
      .flat()
      .map((target) => path.normalize(target).replace("*", "**/*"))
    const files: string[] = []
    for (const glob of declared)
      for await (const file of new Bun.Glob(glob).scan({ cwd: ROOT }))
        if (!/\.test\.tsx?$/u.test(file)) files.push(file)
    expect(files.length).toBeGreaterThan(declared.length)
    expect(
      files.filter(
        (file) =>
          entries.some((glob) => glob.match(file)) && !allowed.some((glob) => glob.match(file)),
      ),
    ).toEqual([])
  })
})

describe("packageOf", () => {
  it("names the deepest package holding a file", () => {
    expect(packageOf("blocks/core/contract.ts")).toBe("blocks-core")
    expect(packageOf("blocks/aws-auth/block.ts")).toBe("blocks")
    expect(packageOf("packages/core/src/engine/protocol.ts")).toBe("core")
    expect(packageOf("packages/corex/a.ts")).toBeUndefined()
    expect(packageOf("scripts/packages.ts")).toBeUndefined()
  })
})
