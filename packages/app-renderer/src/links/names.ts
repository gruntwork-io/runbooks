import { Option, Schema } from "effect"
import { BlockId, type DocumentView } from "@runbooks/core/protocol"
import { rootPages } from "../contents/rows.ts"
import type { Heading, Sections } from "../palette/sections.ts"

/** Where a link inside the runbook goes. */
export type LinkPlace =
  | { readonly _tag: "Heading"; readonly heading: Heading }
  | { readonly _tag: "Block"; readonly index: number }
  | { readonly _tag: "Page"; readonly page: number; readonly index: number }
  | { readonly _tag: "Footnote"; readonly id: string }
  | { readonly _tag: "Top" }

const TOP: LinkPlace = { _tag: "Top" }

/** The name a heading's text has on GitHub. */
export const nameOf = (text: string): string =>
  text
    .replaceAll("\uFE0F", "")
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{Mark}\p{Decimal_Number}\p{Connector_Punctuation}\- ]/gu, "")
    .replaceAll(" ", "-")

/** Names from the top: the first to get one keeps it, and a later one takes the next free number. */
function headingNames(headings: ReadonlyArray<Heading>): ReadonlyMap<string, Heading> {
  const names = new Map<string, Heading>()
  const numbers = new Map<string, number>()
  for (const heading of headings) {
    const base = nameOf(heading.text)
    if (base === "") continue
    let name = base
    let number = numbers.get(base) ?? 0
    while (names.has(name)) name = `${base}-${++number}`
    numbers.set(base, number)
    names.set(name, heading)
  }
  return names
}

const decodeId = Schema.decodeUnknownOption(BlockId)

const decoded = (written: string): string => {
  try {
    return decodeURIComponent(written)
  } catch {
    return written
  }
}

function firstOf<K, V>(entries: ReadonlyArray<readonly [K, V]>): ReadonlyMap<K, V> {
  return new Map([...entries].reverse())
}

/** Looks up what was written after a link's `#`. */
export function placesOf(
  document: Pick<DocumentView, "tree" | "blocks">,
  sections: Sections,
): (written: string) => LinkPlace | undefined {
  const headings = headingNames(sections.all)
  const byElement = new Map(sections.all.map((heading) => [heading.id, heading]))
  const roots = rootPages(document)
  const pages = new Map<number, LinkPlace>(
    roots.map(({ block }, page) => [block.index, { _tag: "Page", page, index: block.index }]),
  )
  const ids = firstOf(
    document.blocks.flatMap(({ id, index }) => (id === undefined ? [] : [[id, index] as const])),
  )
  const titles = firstOf(
    roots.flatMap(({ block }) => {
      const name = nameOf(block.title?.trim() ?? "")
      return name === "" ? [] : [[name, pages.get(block.index)!] as const]
    }),
  )
  const blockAt = (written: string): LinkPlace | undefined => {
    const id = Option.getOrUndefined(decodeId(written))
    const index = id === undefined ? undefined : ids.get(id)
    return index === undefined ? undefined : (pages.get(index) ?? { _tag: "Block", index })
  }
  const headingAt = (heading: Heading | undefined): LinkPlace | undefined =>
    heading && { _tag: "Heading", heading }
  // The ids the app itself gives elements.
  const element = (text: string): LinkPlace | undefined => {
    if (text.startsWith("runbook-block-")) return blockAt(text.slice("runbook-block-".length))
    if (text.startsWith("runbook-section-")) return headingAt(byElement.get(text))
    return sections.footnotes.has(text) ? { _tag: "Footnote", id: text } : undefined
  }
  return (written) => {
    if (written === "") return TOP
    const text = decoded(written)
    const name = nameOf(text)
    return (
      element(text) ??
      headingAt(headings.get(name)) ??
      blockAt(text) ??
      titles.get(name) ??
      (text.toLowerCase() === "top" ? TOP : undefined)
    )
  }
}

/** The blocks that hide a place when they are hidden: its own, and each one around it. */
export function blocksHiding(place: LinkPlace, sections: Sections): ReadonlyArray<number> {
  switch (place._tag) {
    case "Heading":
      return place.heading.around
    case "Block":
    case "Page":
      return [place.index, ...(sections.blocks.get(place.index)?.around ?? [])]
    case "Footnote":
      return sections.footnotes.get(place.id)?.around ?? []
    case "Top":
      return []
  }
}
