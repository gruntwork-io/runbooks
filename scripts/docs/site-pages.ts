/**
 * The docs site's block reference: each block's own page,
 * blocks/<folder>/docs.mdx, served where the site served the block's page
 * before, /authoring/blocks/<tag in lower case>/, and a redirect there from
 * each alias's.
 *
 * The site's build (docs/astro.config.mjs) copies the pages into its content
 * folder, `SITE_PAGES`, which git ignores. It reads the blocks and aliases
 * from the registry's lines, blocks/index.ts, as text: the build runs with
 * only docs/'s packages installed, so this file imports node: modules alone.
 * coverage.ts's `siteProblems` checks what it reads against the registry.
 */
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

/** A block's page, `page` under blocks/, and the slug the site serves it at. */
export interface SitePage {
  readonly tag: string
  readonly page: string
  readonly slug: string
}

/** An alias's slug, which redirects to its block's page. */
export interface SiteRedirect {
  readonly tag: string
  readonly from: string
  readonly to: string
}

/** What the site serves for the registry's blocks and aliases. */
export interface BlockSite {
  readonly pages: ReadonlyArray<SitePage>
  readonly redirects: ReadonlyArray<SiteRedirect>
}

/** The site's content folder for the copied pages, under the repository. */
export const SITE_PAGES = "docs/src/content/docs/authoring/blocks"

/** A registry line: `export { awsAuth as AwsAuth } from "./aws-auth/block.ts"`. */
const REGISTRY_LINE = /^export \{ \w+ as (\w+) \} from "\.\/([\w-]+)\/block\.ts"$/u

/** The folder a block's name names: AwsAuth's is aws-auth. */
const folderOf = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase()

/** The slug a tag's page is served at: AwsAuth's is authoring/blocks/awsauth. */
const slugOf = (tag: string): string => `authoring/blocks/${tag.toLowerCase()}`

/**
 * The pages and redirects for `registry`, blocks/index.ts's text. A line
 * whose tag names its folder is a block's; any other is an alias of the
 * block in its folder.
 */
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

/** The pages and redirects for the registry in `repoRoot`. */
export const readBlockSite = (repoRoot: string): BlockSite =>
  blockSite(readFileSync(path.join(repoRoot, "blocks", "index.ts"), "utf8"))

/**
 * Writes each of `site`'s pages into `SITE_PAGES`, with an edit link to its
 * file under blocks/ (`editBase` is the repository's edit URL), and removes
 * anything else there, such as a removed block's page. A page is written
 * only when it changed, so a second run changes nothing.
 */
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

/** `text`, blocks/`page`, as the site's copy: its frontmatter gains the page's edit link. */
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
