import { markedOneLine } from "@runbooks/core/protocol"
import { capitalized, type ContentsRow } from "../contents/rows.ts"

/** A chapter, section or step, as the palette lists it. */
export interface Place {
  readonly row: ContentsRow
  /** The runbook's own words. */
  readonly text: string
  /** The title as it reads on one line, which is what typing looks in. */
  readonly title: string
  /** 1, or which one of the same title in one chapter this is. */
  readonly again: number
  /** The title, and the number where it isn't the first. */
  readonly label: string
  /** At the right: the chapter's title, or a chapter's own number. */
  readonly where: string | undefined
  readonly keywords: ReadonlyArray<string>
}

export function placesOf(rows: ReadonlyArray<ContentsRow>): ReadonlyArray<Place> {
  const seen = new Map<string, number>()
  let chapter: Extract<ContentsRow, { kind: "chapter" }> | undefined
  return rows.map((row) => {
    const text = row.kind === "section" ? row.section.text : row.name
    const title = markedOneLine(text)
    if (row.kind === "chapter") {
      chapter = row
      const number = `${capitalized(row.noun)} ${row.page + 1}`
      return { row, text, title, again: 1, label: title, where: number, keywords: [number] }
    }
    const around = row.outside ? undefined : chapter
    const said = `${around?.page ?? ""} ${title}`
    const again = (seen.get(said) ?? 0) + 1
    seen.set(said, again)
    const label = again === 1 ? title : `${title} (${again})`
    return { row, text, title, again, label, where: around?.name, keywords: [] }
  })
}
