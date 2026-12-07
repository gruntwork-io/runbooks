/**
 * Docs coverage as a loop over the registry: each block's tag has a docs
 * page, blocks/<folder>/docs.mdx, holding the props table its schema gives
 * (`just props-tables`), and the page names each of the block's aliases.
 * The test in coverage.test.ts runs it over the registry, so a block added
 * without a page, or a prop changed without its table, fails CI.
 *
 * `siteProblems` holds the docs site to the same loop: it serves each
 * block's page at the URL the site gave the block's page before, and
 * redirects each alias's URL to its block's. site-pages.test.ts runs it.
 */
import { Result } from "effect"
import { isAlias, type Registry } from "@runbooks/blocks-core/registry"
import {
  folderOf,
  problemMessage,
  type PropsProblem,
  propRows,
  propsTable,
  tableRegion,
} from "./props-table.ts"
import type { BlockSite } from "./site-pages.ts"

/** What a tag's docs page lacks. `page` is its path under blocks/. */
export type DocsProblem =
  | { readonly kind: "noPage"; readonly tag: string; readonly page: string }
  | { readonly kind: "noTable"; readonly tag: string; readonly page: string }
  | { readonly kind: "malformedTable"; readonly tag: string; readonly page: string }
  | { readonly kind: "staleTable"; readonly tag: string; readonly page: string }
  | { readonly kind: "props"; readonly problem: PropsProblem }
  | { readonly kind: "aliasNotNamed"; readonly tag: string; readonly page: string }
  | {
      readonly kind: "notServed"
      readonly tag: string
      readonly page: string
      readonly slug: string
    }
  | {
      readonly kind: "notRedirected"
      readonly tag: string
      readonly slug: string
      readonly to: string
    }

/** What a problem says to the author, and what to change. */
export function docsMessage(problem: DocsProblem): string {
  switch (problem.kind) {
    case "noPage":
      return `${problem.tag}: no docs page. Write blocks/${problem.page}.`
    case "noTable":
      return `${problem.tag}: blocks/${problem.page} has no props table. Put the table markers under its Props heading and run \`just props-tables\`.`
    case "malformedTable":
      return `${problem.tag}: blocks/${problem.page} has its table markers out of order or twice.`
    case "staleTable":
      return `${problem.tag}: blocks/${problem.page}'s props table is not the one its schema gives. Run \`just props-tables\`.`
    case "props":
      return problemMessage(problem.problem)
    case "aliasNotNamed":
      return `${problem.tag}: blocks/${problem.page}, its block's page, doesn't name it.`
    case "notServed":
      return `${problem.tag}: the docs site doesn't serve blocks/${problem.page} at /${problem.slug}/. It reads the blocks from blocks/index.ts's lines (scripts/docs/site-pages.ts).`
    case "notRedirected":
      return `${problem.tag}: the docs site doesn't redirect /${problem.slug}/ to its block's page, /${problem.to}/. It reads the aliases from blocks/index.ts's lines (scripts/docs/site-pages.ts).`
  }
}

/**
 * Each problem with the docs pages of `registry`'s tags, `readPage` giving
 * a page's text by its path under blocks/, or undefined when there is none.
 */
export function docsProblems(
  registry: Registry,
  readPage: (page: string) => string | undefined,
): ReadonlyArray<DocsProblem> {
  const problems: DocsProblem[] = []
  for (const [tag, entry] of Object.entries(registry)) {
    if (isAlias(entry)) {
      const block = registry[entry.of]
      if (block === undefined || isAlias(block)) continue
      const page = `${folderOf(block.name)}/docs.mdx`
      const text = readPage(page)
      if (text !== undefined && !new RegExp(`\\b${tag}\\b`, "u").test(text))
        problems.push({ kind: "aliasNotNamed", tag, page })
      continue
    }
    const page = `${folderOf(entry.name)}/docs.mdx`
    const text = readPage(page)
    if (text === undefined) {
      problems.push({ kind: "noPage", tag, page })
      continue
    }
    const region = tableRegion(text)
    if (region.kind === "none") problems.push({ kind: "noTable", tag, page })
    if (region.kind === "malformed") problems.push({ kind: "malformedTable", tag, page })
    if (region.kind !== "found") continue
    const rows = propRows(registry, tag)
    if (Result.isFailure(rows))
      problems.push(...rows.failure.map((problem) => ({ kind: "props" as const, problem })))
    else if (region.table !== propsTable(rows.success))
      problems.push({ kind: "staleTable", tag, page })
  }
  return problems
}

/** Where the docs site serves a tag's page: AwsAuth's at authoring/blocks/awsauth. */
const urlOf = (tag: string) => `authoring/blocks/${tag.toLowerCase()}`

/**
 * Each block of `registry` whose page, blocks/<folder>/docs.mdx, `site`
 * doesn't serve at the URL the site gave it before, and each alias whose
 * URL `site` doesn't redirect to its block's.
 */
export function siteProblems(registry: Registry, site: BlockSite): ReadonlyArray<DocsProblem> {
  const problems: DocsProblem[] = []
  for (const [tag, entry] of Object.entries(registry)) {
    if (isAlias(entry)) {
      const [slug, to] = [urlOf(tag), urlOf(entry.of)]
      if (!site.redirects.some((redirect) => redirect.from === slug && redirect.to === to))
        problems.push({ kind: "notRedirected", tag, slug, to })
      continue
    }
    const [page, slug] = [`${folderOf(entry.name)}/docs.mdx`, urlOf(tag)]
    if (!site.pages.some((served) => served.page === page && served.slug === slug))
      problems.push({ kind: "notServed", tag, page, slug })
  }
  return problems
}
