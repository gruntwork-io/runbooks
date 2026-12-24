import { type RunbookPath } from "@runbooks/blocks-core/contract"
import { type AnyBlock, type Registry } from "@runbooks/blocks-core/registry"
import { Order, Schema } from "effect"
import { createHash } from "node:crypto"
import { PatternScope, withPatternScope } from "../domain/boilerplate/goRegex.ts"
import { bugInRunbooksError } from "../errors/bug.ts"
import { runChecks } from "./checks.ts"
import { byPlace, type ConfigError } from "./configError.ts"
import { ContentHash } from "./contentHash.ts"
import {
  type BlockNode,
  type BoundBlock,
  type DocumentHash,
  type NodeName,
  type ParseResult,
} from "./document.ts"
import { formReader, placeOf, type RunbookRead, type Walked } from "./facts.ts"
import { type FileFact, type RunbookFolderRead } from "./files.ts"
import { error, Findings } from "./findings.ts"
import { referenceGraph } from "./graph.ts"
import { ignoredSettingsOf, readFiles, readFurther, toCheck } from "./readFiles.ts"
import { type ParseOptions, SourceWalk } from "./readSource.ts"
import { tickedTree } from "./ticks.ts"

export function parseRunbook(
  source: string,
  registry: Registry,
  options: ParseOptions,
  files: ReadonlyMap<RunbookPath, FileFact> = new Map(),
): ParseResult {
  return startParse(source, registry, options).finish(files)
}

export interface StartedParse {
  readonly files: ReadonlyArray<RunbookPath>
  readonly more: (files: ReadonlyMap<RunbookPath, FileFact>) => ReadonlyArray<RunbookPath>
  readonly readsFolder: boolean
  readonly finish: (
    files: ReadonlyMap<RunbookPath, FileFact>,
    folder?: RunbookFolderRead,
  ) => ParseResult
}

export function startParse(
  source: string,
  registry: Registry,
  options: ParseOptions,
): StartedParse {
  const walk = new SourceWalk(source, registry, options)
  const patterns = new PatternScope()
  const files = withPatternScope(patterns, () => walk.start())
  return {
    files,
    readsFolder: walk.scriptBlocks.size > 0,
    more: (facts) => withPatternScope(patterns, () => readFurther(walk, facts).unread),
    finish: (facts, folder) =>
      withPatternScope(patterns, () => finishParse(walk, patterns, facts, folder)),
  }
}

function finishParse(
  walk: SourceWalk,
  patterns: PatternScope,
  files: ReadonlyMap<RunbookPath, FileFact>,
  folder: RunbookFolderRead | undefined,
): ParseResult {
  const { findings, registry, source, taskProps } = walk
  const { file } = walk.options
  while (readFurther(walk, files).named > 0);
  const {
    blocks: filled,
    unread,
    templateFiles,
    scriptFiles,
    ...found
  } = readFiles(file, walk.blocks, walk.named, files, findings)
  const { hashes, texts, fileBytes } = found
  const fieldsOf = formReader(texts, unread)
  const read = walk.read(filled)
  const blocks = read.blocks.map((block) => block.node)
  const ignored = ignoredSettingsOf(read.blocks, texts)
  const refused = new Set<string>()
  const edges = referenceGraph(
    blocks,
    toCheck(file, walk.references, read.blocks, templateFiles, fieldsOf),
    registry,
    file,
    (code, message, span, more) => {
      if (more.prop !== undefined && taskProps.has(more.prop)) refused.add(placeOf(more.prop, span))
      findings.add(error(code, message, span, more))
    },
  )
  runChecks(
    {
      ...read,
      texts,
      scriptFiles,
      unread,
      folder,
      ignored,
      edges,
      refusedOlder: refused,
      fieldsOf,
    },
    findings,
  )
  if (findings.refuses()) return invalid(findings, read)
  const order = byPlace(file)
  const { errors, more } = findings.listedErrors(read)
  const errorsOf = (index: number) => [
    ...errors.filter((each) => each.index === index).map((each) => each.error),
    ...(more?.blocks.has(index) === true ? [more.error] : []),
  ]
  // A task whose own form has no id would run without its values, so it shares the id's error.
  const idErrorsFor = (task: number) => {
    const form = blocks.find((each) => each.nestedIn === task && each.id === undefined)
    if (form === undefined) return []
    const listed = errorsOf(form.index).filter(({ location }) => location.prop === "id")
    return listed.length > 0 || more === undefined ? listed : [more.error]
  }
  return {
    _tag: "Parsed",
    document: {
      file,
      frontMatter: walk.frontMatterRead,
      tree: tickedTree(walk.tree, {}, (index) => filled[index]?.node.id ?? filled[index]?.node.tag),
      blocks: blocks.map((walked) =>
        nodeOf(
          walked,
          walk.named.flatMap((named) => (named.index === walked.index ? [named.path] : [])),
          [...new Set([...errorsOf(walked.index), ...idErrorsFor(walked.index)])].sort(
            (a, b) => Number(a === more?.error) - Number(b === more?.error) || order(a, b),
          ),
          !unread.has(walked.index),
        ),
      ),
      edges,
      hash: documentHash(source, hashes),
      warnings: findings.listedWarnings(read),
    },
    texts,
    fileBytes,
    scriptBlocks: walk.scriptBlocks,
    source,
    files,
    runbookFolder: folder,
    patterns,
  }
}

function invalid(findings: Findings, read: RunbookRead): ParseResult {
  const { errors, more } = findings.listedErrors(read)
  const [first, ...rest] = [
    ...errors.map((each) => each.error).sort(byPlace(read.file)),
    ...(more === undefined ? [] : [more.error]),
  ]
  if (first === undefined) throw new Error("A runbook was refused with no error that refuses it.")
  return {
    _tag: "Invalid",
    errors: [first, ...rest],
    warnings: findings.listedWarnings(read),
  }
}

export { isShownShared, onlyShows, writtenProps, type WrittenProp } from "./blockProps.ts"
export { namedFileLocation, pointSpan } from "./facts.ts"
export { fileProblem } from "./readFiles.ts"
export { type ParseOptions } from "./readSource.ts"

const toHash = Schema.decodeSync(ContentHash)

function nodeOf(
  { block, props, readable, ...fields }: Walked,
  files: ReadonlyArray<RunbookPath>,
  [first, ...rest]: ReadonlyArray<ConfigError>,
  filesRead: boolean,
): BlockNode {
  const placed = { ...fields, files }
  if (first !== undefined)
    return {
      ...placed,
      ...bound(block),
      _tag: "Misconfigured",
      errors: [first, ...rest],
      ...(readable === undefined || !filesRead ? {} : { readable }),
    }
  const configured = { ...placed, _tag: "Configured" as const, props }
  switch (block.class) {
    case "display":
      return { ...configured, class: block.class, block }
    case "form":
    case "task":
    case "credential":
      return { ...configured, ...bound(block), ...nameOf(fields) }
  }
}

function nameOf({ tag, id, idAsWritten }: Pick<Walked, "tag" | "id" | "idAsWritten">): NodeName {
  if (id === undefined || idAsWritten === undefined)
    throw bugInRunbooksError(`<${tag}> has no id and no error that says so`)
  return { id, idAsWritten }
}

function bound(block: AnyBlock): BoundBlock {
  switch (block.class) {
    case "display":
      return { class: block.class, block }
    case "form":
      return { class: block.class, block }
    case "task":
      return { class: block.class, block }
    case "credential":
      return { class: block.class, block }
  }
}

export const runbookHash = (source: string): ContentHash => toHash(sha256(source))

function documentHash(source: string, files: ReadonlyMap<RunbookPath, ContentHash>): DocumentHash {
  const runbook = runbookHash(source)
  const entries = [...files].sort(Order.mapInput(Order.String, ([file]) => file))
  return {
    runbook,
    files: Object.fromEntries(entries),
    combined: toHash(sha256(JSON.stringify({ runbook, files: entries }))),
  }
}

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`
