import { describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { menuEntries } from "@runbooks/app-main/menuEntries"
import { pageSources } from "@runbooks/app-renderer/pageSources"
import { type CommandWindow, commandsOf } from "@runbooks/app-renderer/paletteCommands"
import * as registry from "@runbooks/blocks"
import { makeCli } from "@runbooks/cli/contract"
import { EngineProtocol } from "@runbooks/core/protocol"
import { TOOLS } from "@runbooks/platform-node/mcp/contract"
import { type Feature, FEATURES } from "./features.ts"

const ROOT = path.resolve(import.meta.dir, "../..")
const DOCS = "docs/src/content/docs"

const rows: ReadonlyArray<readonly [string, Feature]> = Object.values(FEATURES).flatMap((area) =>
  Object.entries(area),
)

const waysAfter = (head: string) =>
  rows.flatMap(([, { ways }]) =>
    ways.flatMap((way: string) => (way.startsWith(head) ? [way.slice(head.length)] : [])),
  )

const pagesIn = (folder: string, glob: string) => [
  ...new Bun.Glob(glob).scanSync({ cwd: path.join(ROOT, folder) }),
]

/** Pages that tell the reader about the others, or about Runbooks as a whole. */
const NO_FEATURE = [
  "index.mdx",
  "authoring/overview.md",
  "development/workflow.md",
  "intro/overview.mdx",
  "intro/runbooks_vs_other.md",
  "intro/use_cases.mdx",
  "intro/write_your_first_runbook.mdx",
  "pro/overview.md",
]

const nothing = () => {}

/** One of everything the palette's sources look for, so that each gives all its commands. */
const WINDOW: { readonly [K in keyof Required<CommandWindow>]: unknown } = {
  navigation: {
    pages: { noun: "chapter", names: ["One"], current: 0, goTo: nothing },
    showHidden: nothing,
  },
  places: [{ row: { kind: "step", key: "step" }, label: "Step" }],
  logs: undefined,
  files: { shown: false, press: nothing },
  trust: { live: { get: () => ({ trust: { trusted: true, remembered: true } }) }, forget: nothing },
  nextStep: { run: nothing },
  sessionFolder: "/session",
  contents: {},
  contentsPanel: undefined,
  allRows: undefined,
  engine: {},
  settings: { theme: "light" },
  zoomPercent: 100,
  changeSettings: nothing,
  setPalette: nothing,
  togglePalette: nothing,
  openMenu: nothing,
  toggleContents: nothing,
  setOpenFromUrl: nothing,
  openInBrowser: nothing,
  sessions: {},
}

const palette = () =>
  commandsOf(
    WINDOW as CommandWindow,
    pageSources({
      customCa: {} as Parameters<typeof pageSources>[0]["customCa"],
      agentAccess: {} as Parameters<typeof pageSources>[0]["agentAccess"],
      version: "1.0.0",
    }),
  ).map(({ id }) => id)

const menus = () =>
  (["darwin", "linux", "win32"] as const).flatMap((platform) =>
    menuEntries(platform, {} as Parameters<typeof menuEntries>[1]).map(
      ({ item }) => item.label ?? ("role" in item ? (item.role ?? "") : ""),
    ),
  )

const cli = () => {
  const handler = () => {
    throw new Error("The feature list's test runs no command.")
  }
  return makeCli({ test: handler, validate: handler, mcp: handler }).subcommands.flatMap(
    ({ commands }) => commands.map(({ name }) => name),
  )
}

const SETS: Readonly<
  Record<
    string,
    { readonly code: () => ReadonlyArray<string>; readonly rows: ReadonlyArray<string> }
  >
> = {
  "protocol command": {
    code: () => [...EngineProtocol.requests.keys()],
    rows: rows.flatMap(([, { commands = [] }]) => commands),
  },
  "block tag": {
    code: () => Object.keys(registry),
    rows: rows.flatMap(([, { tags = [] }]) => tags),
  },
  "docs page": {
    code: () => [
      ...pagesIn(DOCS, "**/*.{md,mdx}").filter((page) => !page.startsWith("authoring/blocks/")),
      ...pagesIn(".", "blocks/*/docs.mdx"),
    ],
    rows: [...rows.flatMap(([, { docs = [] }]) => docs), ...NO_FEATURE],
  },
  "palette command": { code: palette, rows: waysAfter("palette: ") },
  "menu item": { code: menus, rows: waysAfter("menu: ") },
  "MCP tool": {
    code: () => Object.values(TOOLS).map(({ name }) => name),
    rows: waysAfter("tool: "),
  },
  "CLI command": { code: () => ["open", ...cli()], rows: waysAfter("runbooks ") },
}

describe("the feature list", () => {
  for (const [kind, { code, rows: named }] of Object.entries(SETS))
    it(`names each ${kind} the app has, and none it doesn't have`, () => {
      const has = new Set(code())
      expect(has.size).toBeGreaterThan(0)
      expect({
        inNoRow: [...has].filter((name) => !named.includes(name)).sort(),
        gone: [...new Set(named)].filter((name) => !has.has(name)).sort(),
      }).toEqual({ inNoRow: [], gone: [] })
    })

  it("has at most 140 rows, no id twice, and a way in for each", () => {
    const ids = rows.map(([id]) => id)
    expect(ids.length).toBeLessThanOrEqual(140)
    expect(ids.filter((id, at) => ids.indexOf(id) !== at)).toEqual([])
    expect(rows.filter(([, { ways }]) => ways.length === 0).map(([id]) => id)).toEqual([])
  })

  it("names as a page with no feature only one that is in no row", () => {
    const inRows = rows.flatMap(([, { docs = [] }]) => docs)
    expect(NO_FEATURE.filter((page) => inRows.includes(page))).toEqual([])
    expect(NO_FEATURE.filter((page) => !existsSync(path.join(ROOT, DOCS, page)))).toEqual([])
  })
})
