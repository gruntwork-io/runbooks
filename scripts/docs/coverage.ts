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

const urlOf = (tag: string) => `authoring/blocks/${tag.toLowerCase()}`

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
