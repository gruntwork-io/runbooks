import {
  type BlockView,
  type CountedStep,
  type DocumentBlock,
  type DocumentView,
  ifClass,
  pageOf,
  type ShownView,
  statusOf,
  stepNameOf,
} from "@runbooks/core/protocol"
import { lookOf } from "../look.ts"
import type { Section, Sections } from "../palette/sections.ts"

export type Sign =
  | "notDone"
  | "waiting"
  | "running"
  | "done"
  | "changesWait"
  | "warnings"
  | "failed"
  | "stopped"
  | "cantRun"

export interface ChapterRow {
  readonly kind: "chapter"
  readonly key: string
  readonly page: number
  readonly noun: string
  readonly name: string
  readonly done: number
  readonly total: number
  readonly failed: number
  readonly cantRun: number
  readonly current: boolean
}

export interface SectionRow {
  readonly kind: "section"
  readonly key: string
  readonly section: Section
  readonly deep: boolean
  readonly outside: boolean
}

export interface StepRow {
  readonly kind: "step"
  readonly key: string
  readonly index: number
  readonly name: string
  readonly sign: Sign
  readonly why: string | undefined
  readonly next: boolean
  readonly outside: boolean
  /** A heading with the step's own words, which this row stands for too. */
  readonly heading: string | undefined
}

export type ContentsRow = ChapterRow | SectionRow | StepRow

export interface Contents {
  readonly rows: ReadonlyArray<ContentsRow>
  /** The key of the row the reader is at. Reads the page, so not for a render. */
  readonly here: () => string | undefined
  readonly onMoved: (moved: () => void) => () => void
}

export const capitalized = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1)

export function pageNameOf(
  block: { readonly title?: string | undefined; readonly noun: string },
  shown: ShownView | undefined,
  number: number,
): { readonly name: string; readonly titled: boolean } {
  const title = (shown?.title ?? block.title)?.trim()
  const titled = title !== undefined && title !== ""
  return { name: titled ? title : `${capitalized(block.noun)} ${number + 1}`, titled }
}

export interface RowsSource {
  readonly document: Pick<DocumentView, "tree" | "blocks">
  readonly sections: Sections
  /** The headings whose part shows. */
  readonly listed: ReadonlyArray<Section>
  readonly steps: ReadonlyArray<CountedStep>
  readonly views: ReadonlyMap<string, BlockView>
  readonly shownViews: ReadonlyMap<number, ShownView> | undefined
  readonly chapter: number
  readonly next: number | undefined
  readonly instructionMode: boolean
  readonly waiting: Pick<ReadonlySet<string>, "has">
}

const viewOf = (views: RowsSource["views"], block: DocumentBlock) =>
  block.id === undefined ? undefined : views.get(block.id)

function signOf(
  { state, running, failed, block }: CountedStep,
  { views, instructionMode, waiting }: RowsSource,
): Sign {
  if (state === "cantRun") return "cantRun"
  if (running) return "running"
  const look = lookOf(instructionMode ? undefined : statusOf(viewOf(views, block)))
  if (state === "done") {
    const finishes = block._tag === "Configured" && ifClass(block, "task")?.finishesSession === true
    if (look === "warning" && !finishes) return "warnings"
    const waits = !instructionMode && block.id !== undefined && waiting.has(block.id)
    return waits ? "changesWait" : "done"
  }
  if (failed) return "failed"
  if (look === "stopped") return "stopped"
  return state === "waiting" ? "waiting" : "notDone"
}

function whyOf(step: CountedStep, source: RowsSource): string | undefined {
  const status = statusOf(viewOf(source.views, step.block))
  if (status?._tag !== "Blocked") return undefined
  if (status.by.some((blocker) => blocker._tag === "Untrusted"))
    return "Waits until you trust this runbook"
  const named = new Set<number>()
  for (const blocker of status.by) {
    if (!("block" in blocker)) continue
    const found = source.document.blocks.find(({ id }) => id === blocker.block)
    if (found === undefined) continue
    named.add("nestedIn" in found ? found.nestedIn : found.index)
  }
  named.delete(step.index)
  const [first] = named
  const block = first === undefined ? undefined : source.document.blocks[first]
  if (block === undefined) return undefined
  const title = stepNameOf(block, source.shownViews?.get(block.index))
  return named.size === 1 ? `Waits for ${title}` : `Waits for ${title} and ${named.size - 1} more`
}

function sectionsShown({ sections, listed }: RowsSource, everyLevel: boolean) {
  const [first] = sections.list
  const title = first?.level === 1 ? first : undefined
  const levels = [
    ...new Set(sections.list.filter((each) => each !== title).map(({ level }) => level)),
  ].sort((a, b) => a - b)
  const deepest = everyLevel ? Number.POSITIVE_INFINITY : (levels[1] ?? levels[0] ?? 0)
  return {
    byId: new Map(
      listed
        .filter((each) => each.id !== title?.id && each.level <= deepest)
        .map((each) => [each.id, each]),
    ),
    second: levels[1],
  }
}

export function rootPages({ tree, blocks }: RowsSource["document"]) {
  return (tree.children ?? []).flatMap((node) => {
    const index = node.type === "block" ? node["index"] : undefined
    const block = typeof index === "number" ? blocks[index] : undefined
    const page = block === undefined ? undefined : pageOf(block)
    return block === undefined || page === undefined ? [] : [{ block, noun: page.noun }]
  })
}

type Counting = { -readonly [K in keyof ChapterRow]: ChapterRow[K] }

function merged(rows: ReadonlyArray<ContentsRow>): ReadonlyArray<ContentsRow> {
  const found: ContentsRow[] = []
  for (const row of rows) {
    const before = found.at(-1)
    if (
      row.kind === "step" &&
      before?.kind === "section" &&
      before.outside === row.outside &&
      before.section.text === row.name.trim()
    )
      found[found.length - 1] = { ...row, heading: before.section.id }
    else found.push(row)
  }
  return found
}

export function contentsRowsOf(source: RowsSource): ReadonlyArray<ContentsRow> | undefined {
  const found = rowsOf(source, false)
  return source.steps.length === 0 && found.length < 2 ? undefined : found
}

export const allRowsOf = (source: RowsSource): ReadonlyArray<ContentsRow> => rowsOf(source, true)

function rowsOf(source: RowsSource, everyLevel: boolean): ReadonlyArray<ContentsRow> {
  const { document, sections, shownViews } = source
  const roots = rootPages(document)
  const pages = roots.length > 1 ? roots : []
  const { byId, second } = sectionsShown(source, everyLevel)
  const steps = new Map(source.steps.map((step) => [step.index, step]))
  const rows: ContentsRow[] = []
  const visit = (node: DocumentView["tree"], chapter: Counting | undefined) => {
    let inside = chapter
    if (node.type === "block") {
      const index = node["index"]
      if (typeof index !== "number") return
      const number = pages.findIndex(({ block }) => block.index === index)
      const page = pages[number]
      if (page !== undefined) {
        inside = {
          kind: "chapter",
          key: `chapter-${index}`,
          page: number,
          noun: page.noun,
          name: pageNameOf(
            { title: page.block.title, noun: page.noun },
            shownViews?.get(index),
            number,
          ).name,
          done: 0,
          total: 0,
          failed: 0,
          cantRun: 0,
          current: number === source.chapter,
        }
        rows.push(inside)
      }
      const step = steps.get(index)
      if (step !== undefined) {
        const sign = signOf(step, source)
        rows.push({
          kind: "step",
          key: `step-${index}`,
          index,
          name: stepNameOf(step.block, shownViews?.get(index)),
          sign,
          why: sign === "waiting" ? whyOf(step, source) : undefined,
          next: index === source.next,
          outside: inside === undefined,
          heading: undefined,
        })
        if (inside !== undefined) {
          inside.total += 1
          inside.done += step.state === "done" ? 1 : 0
          inside.failed += step.failed ? 1 : 0
          inside.cantRun += step.state === "cantRun" ? 1 : 0
        }
      }
    } else {
      const section = byId.get(sections.ids.get(node) ?? "")
      if (section !== undefined)
        rows.push({
          kind: "section",
          key: section.id,
          section,
          deep: section.level === second,
          outside: inside === undefined,
        })
    }
    for (const child of node.children ?? []) visit(child, inside)
  }
  visit(document.tree, undefined)
  return merged(rows)
}
