import { afterEach, describe, expect, it } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema, Stream } from "effect"
import * as registry from "@runbooks/blocks"
import { defineTask } from "@runbooks/blocks-core/contract"
import { isAlias } from "@runbooks/blocks-core/registry"
import { type DocsProblem, docsMessage, siteProblems } from "./coverage.ts"
import {
  type BlockSite,
  blockSite,
  readBlockSite,
  SITE_PAGES,
  writeSitePages,
} from "./site-pages.ts"

const ROOT = path.join(import.meta.dir, "..", "..")
const EDIT = "https://example.com/edit/main/"

/** A task, as Command is, named in two words so its folder has a dash. */
const deployApp = defineTask({
  name: "DeployApp",
  since: "0.1.0",
  class: "task",
  props: Schema.Struct({ script: Schema.String }),
  children: { kind: "none" },
  references: {},
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process"],
  outputs: () => ({}),
  run: () => Stream.empty,
  instruction: () => [],
  plugins: [],
})
const shipApp = { name: "ShipApp", since: "0.1.0", of: "DeployApp", locked: { script: "ship.sh" } }

/** blocks/index.ts for DeployApp and its alias ShipApp. */
const REGISTRY = [
  "/** The registry. */",
  'export { deployApp as DeployApp } from "./deploy-app/block.ts"',
  'export { shipApp as ShipApp } from "./deploy-app/block.ts"',
  "",
].join("\n")

const DEPLOY_APP = {
  tag: "DeployApp",
  page: "deploy-app/docs.mdx",
  slug: "authoring/blocks/deployapp",
}
const SHIP_APP = {
  tag: "ShipApp",
  from: "authoring/blocks/shipapp",
  to: "authoring/blocks/deployapp",
}
const SITE: BlockSite = { pages: [DEPLOY_APP], redirects: [SHIP_APP] }

describe("blockSite", () => {
  it("serves a block's page at its tag in lower case, and redirects an alias's URL to its block's", () => {
    expect(blockSite(REGISTRY)).toEqual(SITE)
  })
})

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A repository holding blocks/deploy-app/docs.mdx with `page` in it. */
function repoWith(page: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "site-pages-"))
  temps.push(root)
  mkdirSync(path.join(root, "blocks", "deploy-app"), { recursive: true })
  writeFileSync(path.join(root, "blocks", "deploy-app", "docs.mdx"), page)
  return root
}

const PAGE = "---\ntitle: <DeployApp>\n---\n\nDeploys the app.\n"
const copyIn = (root: string) => path.join(root, SITE_PAGES, "deployapp.mdx")

describe("writeSitePages", () => {
  it("copies each page under its slug, its frontmatter given the edit link to its file under blocks/", () => {
    const root = repoWith(PAGE)
    writeSitePages(root, SITE, EDIT)
    expect(readdirSync(path.join(root, SITE_PAGES))).toEqual(["deployapp.mdx"])
    const copy = /^---\n(?<frontmatter>.*?)\n---\n(?<body>.*)$/su.exec(
      readFileSync(copyIn(root), "utf8"),
    )?.groups
    expect(copy?.frontmatter?.split("\n")).toContain(
      "editUrl: https://example.com/edit/main/blocks/deploy-app/docs.mdx",
    )
    expect(copy?.frontmatter?.split("\n")).toContain("title: <DeployApp>")
    expect(copy?.body).toBe("\nDeploys the app.\n")
  })

  it("leaves a page that didn't change, and copies one that did", () => {
    const root = repoWith(PAGE)
    writeSitePages(root, SITE, EDIT)
    utimesSync(copyIn(root), 0, 0)
    writeSitePages(root, SITE, EDIT)
    expect(statSync(copyIn(root)).mtimeMs).toBe(0)
    writeFileSync(path.join(root, "blocks", "deploy-app", "docs.mdx"), `${PAGE}More.\n`)
    writeSitePages(root, SITE, EDIT)
    expect(readFileSync(copyIn(root), "utf8")).toEndWith("Deploys the app.\nMore.\n")
  })

  it("removes a page no block has", () => {
    const root = repoWith(PAGE)
    mkdirSync(path.join(root, SITE_PAGES), { recursive: true })
    writeFileSync(path.join(root, SITE_PAGES, "removedblock.mdx"), PAGE)
    writeSitePages(root, SITE, EDIT)
    expect(readdirSync(path.join(root, SITE_PAGES))).toEqual(["deployapp.mdx"])
  })

  it("names a block with no page, and a page with no frontmatter", () => {
    const root = repoWith(PAGE)
    rmSync(path.join(root, "blocks", "deploy-app", "docs.mdx"))
    expect(() => writeSitePages(root, SITE, EDIT)).toThrow(
      "DeployApp: no docs page at blocks/deploy-app/docs.mdx",
    )
    expect(() => writeSitePages(repoWith("# DeployApp\n"), SITE, EDIT)).toThrow(
      "blocks/deploy-app/docs.mdx: no frontmatter",
    )
  })

  it("copies every block's page in the repository", () => {
    const root = mkdtempSync(path.join(tmpdir(), "site-pages-"))
    temps.push(root)
    symlinkSync(path.join(ROOT, "blocks"), path.join(root, "blocks"))
    const site = readBlockSite(ROOT)
    writeSitePages(root, site, EDIT)
    expect(readdirSync(path.join(root, SITE_PAGES)).sort()).toEqual(
      site.pages.map((page) => `${path.posix.basename(page.slug)}.mdx`).sort(),
    )
  })
})

describe("siteProblems", () => {
  const blocks = { DeployApp: deployApp, ShipApp: shipApp }

  it("finds none when the site serves each block's page and redirects each alias", () => {
    expect(siteProblems(blocks, SITE)).toEqual([])
  })

  it("names a block whose page the site doesn't serve, or serves at another URL", () => {
    const notServed: DocsProblem = {
      kind: "notServed",
      tag: "DeployApp",
      page: "deploy-app/docs.mdx",
      slug: "authoring/blocks/deployapp",
    }
    expect(siteProblems(blocks, { ...SITE, pages: [] })).toEqual([notServed])
    const moved = [{ ...DEPLOY_APP, slug: "authoring/blocks/deploy-app" }]
    expect(siteProblems(blocks, { ...SITE, pages: moved })).toEqual([notServed])
  })

  it("names an alias whose URL doesn't redirect to its block's page", () => {
    const notRedirected: DocsProblem = {
      kind: "notRedirected",
      tag: "ShipApp",
      slug: "authoring/blocks/shipapp",
      to: "authoring/blocks/deployapp",
    }
    expect(siteProblems(blocks, { ...SITE, redirects: [] })).toEqual([notRedirected])
    const elsewhere = [{ ...SHIP_APP, to: "authoring/blocks/shipapp" }]
    expect(siteProblems(blocks, { ...SITE, redirects: elsewhere })).toEqual([notRedirected])
  })
})

describe("the docs site, for every block in the registry", () => {
  const site = readBlockSite(ROOT)

  it("serves each block's page at the URL its old page had, and redirects each alias's URL", () => {
    expect(siteProblems(registry, site).map(docsMessage)).toEqual([])
  })

  // The loop reaches every block and alias: without its page or its
  // redirect, each one fails.
  it("finds each block unserved, and each alias unredirected", () => {
    for (const [tag, entry] of Object.entries(registry)) {
      const without = {
        pages: site.pages.filter((page) => page.tag !== tag),
        redirects: site.redirects.filter((redirect) => redirect.tag !== tag),
      }
      expect(siteProblems(registry, without).map((problem) => problem.kind)).toEqual([
        isAlias(entry) ? "notRedirected" : "notServed",
      ])
    }
  })
})
