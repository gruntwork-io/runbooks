/** It imports only node: modules: the docs build has only docs/'s packages installed. */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"

export interface SitePage {
  readonly tag: string
  readonly page: string
  readonly slug: string
}

export interface SiteRedirect {
  readonly tag: string
  readonly from: string
  readonly to: string
}

export interface BlockSite {
  readonly pages: ReadonlyArray<SitePage>
  readonly redirects: ReadonlyArray<SiteRedirect>
}

export const SITE_PAGES = "docs/src/content/docs/authoring/blocks"

const REGISTRY_LINE = /^export \{ \w+ as (\w+) \} from "\.\/([\w-]+)\/block\.ts"$/u

const folderOf = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase()

const slugOf = (tag: string): string => `authoring/blocks/${tag.toLowerCase()}`

export function blockSite(registry: string): BlockSite {
  const lines = registry.split("\n").flatMap((line) => {
    const match = REGISTRY_LINE.exec(line)
    return match === null ? [] : [{ tag: match[1]!, folder: match[2]! }]
  })
  const pages = lines
    .filter(({ tag, folder }) => folderOf(tag) === folder)
    .map(({ tag, folder }) => ({ tag, page: `${folder}/docs.mdx`, slug: slugOf(tag) }))
  const redirects = lines.flatMap(({ tag, folder }) => {
    const block = pages.find((page) => page.page === `${folder}/docs.mdx`)
    return block === undefined || block.tag === tag
      ? []
      : [{ tag, from: slugOf(tag), to: block.slug }]
  })
  return { pages, redirects }
}

export const readBlockSite = (repoRoot: string): BlockSite =>
  blockSite(readFileSync(path.join(repoRoot, "blocks", "index.ts"), "utf8"))

export function writeSitePages(repoRoot: string, site: BlockSite, editBase: string): void {
  const out = path.join(repoRoot, SITE_PAGES)
  const wanted = new Map<string, SitePage>(
    site.pages.map((page) => [`${path.posix.basename(page.slug)}.mdx`, page]),
  )
  mkdirSync(out, { recursive: true })
  for (const file of readdirSync(out))
    if (!wanted.has(file)) rmSync(path.join(out, file), { recursive: true, force: true })
  for (const [file, { tag, page }] of wanted) {
    const source = path.join(repoRoot, "blocks", page)
    if (!existsSync(source)) throw new Error(`${tag}: no docs page at blocks/${page}.`)
    const text = sitePage(readFileSync(source, "utf8"), page, editBase)
    const target = path.join(out, file)
    if (existsSync(target) && readFileSync(target, "utf8") === text) continue
    writeFileSync(`${target}.tmp`, text)
    renameSync(`${target}.tmp`, target)
  }
}

function sitePage(text: string, page: string, editBase: string): string {
  if (!text.startsWith("---\n"))
    throw new Error(`blocks/${page}: no frontmatter. A docs page starts with "---" and its title.`)
  return [
    "---",
    `# Copied from blocks/${page} when the docs site builds. Edit that file.`,
    `editUrl: ${editBase}blocks/${page}`,
    text.slice("---\n".length),
  ].join("\n")
}
