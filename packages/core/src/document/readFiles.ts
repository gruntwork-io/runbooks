import {
  type IgnoredSetting,
  type RunbookFile,
  type RunbookPath,
  type RunbookTexts,
} from "@runbooks/blocks-core/contract"
import { boilerplateFileIn, longFieldNamesInFile } from "../domain/boilerplate/formSpec.ts"
import { saidPath } from "../domain/boilerplate/said.ts"
import { takes } from "./blockProps.ts"
import { type Span } from "./configError.ts"
import { ContentHash } from "./contentHash.ts"
import {
  inRepository,
  LINE_ONE,
  type NamedFile,
  namedFileLocation,
  pointSpan,
  type ReadBlock,
  repositoryRead,
  type RunbookFacts,
  type ScriptTexts,
  suggestFromOf,
} from "./facts.ts"
import {
  type FileFact,
  type FileText,
  type NotText,
  RUNBOOK_FILE_LIMITS,
  type RunbookFileLimit,
} from "./files.ts"
import { error, Findings } from "./findings.ts"
import { blockName, type WrittenReference } from "./graph.ts"
import { prefillOf } from "./suggestFrom.ts"
import { parentsIn } from "./suggestParents.ts"
import { distinctOutputs, referencesIn, type TemplateReference } from "./templateReferences.ts"
import { holdsAction } from "./valueTemplate.ts"
import { writtenIn } from "./yamlData.ts"

const FURTHER_ROUNDS = 16

interface Named {
  readonly named: NamedFile[]
  readonly further: ReadonlyMap<number, Further>
}

export function readFurther(
  { further: asked, named: namedFiles }: Named,
  files: ReadonlyMap<RunbookPath, FileFact>,
): { readonly named: number; readonly unread: ReadonlyArray<RunbookPath> } {
  let named = 0
  const unread = new Set<RunbookPath>()
  for (const [index, further] of asked) {
    if (further.done || further.asked >= FURTHER_ROUNDS) continue
    const own = namedFiles.filter((file) => file.index === index)
    const texts = new Map<string, string>()
    for (const file of own) {
      const fact = files.get(file.path)
      if (fact?._tag === "Found") for (const read of fact.texts) texts.set(read.path, read.text)
    }
    further.asked += 1
    const known = new Set(own.map((file) => file.path))
    const added = further
      .name(texts)
      .filter((path, at, all) => !known.has(path) && all.indexOf(path) === at)
    further.done = added.length === 0
    for (const path of added) {
      namedFiles.push({ ...further.at, path })
      named += 1
      if (!files.has(path)) unread.add(path)
    }
  }
  return { named, unread: [...unread] }
}

export function* toCheck(
  runbook: string,
  written: ReadonlyArray<WrittenReference>,
  reads: ReadonlyArray<ReadBlock>,
  templateFiles: ReadonlyArray<TemplateFiles>,
  fieldsOf: RunbookFacts["fieldsOf"],
): Generator<WrittenReference> {
  yield* written
  for (const { named, texts } of templateFiles) {
    const own = textsByPath(texts)
    for (const { path: relative, text } of texts) {
      const inFile = {
        path: relative,
        location: namedFileLocation(runbook, relative),
      }
      const picks = parentsOf(reads, named, own, relative, text)
      const read = Array.from(fileReferences(named.path, relative, text))
      for (const shown of [false, true])
        for (const reference of distinctOutputs(read.filter(({ span }) => picks(span) === shown)))
          yield {
            from: named.index,
            ...(named.prop !== undefined ? { prop: named.prop } : {}),
            target: reference.block,
            targetAsWritten: reference.blockAsWritten,
            source: { _tag: "Output", key: reference.key, guarded: reference.guarded },
            span: reference.span,
            inFile,
            ...(shown ? { shown } : {}),
          }
    }
  }
  const blocks = reads.map((read) => read.node)
  for (const read of reads) {
    const reader = read.node
    const suggesting = suggestFromOf(read)
    if (suggesting === undefined) continue
    for (const field of fieldsOf(read) ?? []) {
      const current = prefillOf(blocks, reader.shared, field)
      if (current === undefined) continue
      yield {
        from: reader.index,
        prop: "suggestFrom",
        target: current.block,
        targetAsWritten: current.blockAsWritten,
        source: { _tag: "Output", key: current.key, guarded: false },
        span: suggesting.span,
        loopsOnly: true,
      }
    }
  }
}

export interface Further {
  readonly name: (texts: RunbookTexts) => ReadonlyArray<RunbookPath>
  readonly at: Omit<NamedFile, "path" | "prop">
  asked: number
  done: boolean
}

interface TemplateFiles {
  readonly named: NamedFile
  readonly texts: ReadonlyArray<FileText>
}

interface Reading {
  readonly runbook: string
  readonly findings: Findings
  readonly blocks: Array<ReadBlock | undefined>
  readonly unread: Set<number>
  readonly pastInputs: Set<number>
  inputsRead: number
  readonly fieldNameFiles: Set<string>
  readonly templateFiles: TemplateFiles[]
}

export function readFiles(
  runbook: string,
  walked: ReadonlyArray<ReadBlock | undefined>,
  named: ReadonlyArray<NamedFile>,
  files: ReadonlyMap<RunbookPath, FileFact>,
  findings: Findings,
) {
  const reading: Reading = {
    runbook,
    findings,
    blocks: [...walked],
    unread: new Set(),
    pastInputs: new Set(),
    inputsRead: 0,
    fieldNameFiles: new Set(),
    templateFiles: [],
  }
  const hashes = new Map<RunbookPath, ContentHash>()
  const texts = new Map<number, Map<string, string>>()
  const fileBytes = new Map<number, Map<string, RunbookFile>>()
  const scriptFiles: ScriptTexts[] = []
  for (const file of named) {
    const fact = files.get(file.path)
    if (fact?._tag !== "Found") {
      badFile(reading, file, fact)
      continue
    }
    const script = reading.blocks[file.index]?.scriptFiles.has(file.path) === true
    const notText = script ? notTextIn(fact.texts) : undefined
    if (notText !== undefined) {
      badFile(reading, file, notText)
      continue
    }
    hashes.set(file.path, fact.hash)
    const own = texts.get(file.index) ?? new Map<string, string>()
    const ownBytes = fileBytes.get(file.index) ?? new Map<string, RunbookFile>()
    for (const each of fact.texts) {
      own.set(each.path, each.text)
      ownBytes.set(each.path, { bytes: each.bytes, mode: each.mode })
    }
    texts.set(file.index, own)
    fileBytes.set(file.index, ownBytes)
    if (file.holdsFields === true) longFieldNamesAt(reading, file, textsByPath(fact.texts))
    if (script) scriptFiles.push({ named: file, texts: textsByPath(fact.texts) })
    else fileReads(reading, file, fact.texts)
  }
  const { blocks, unread, templateFiles } = reading
  return { blocks, unread, templateFiles, scriptFiles, hashes, texts, fileBytes }
}

function badFile(reading: Reading, named: NamedFile, fact: BadFileFact | undefined): void {
  reading.unread.add(named.index)
  const { where, prop } = named
  const block = blockName({
    tag: where.tag,
    ...(where.id === undefined ? {} : { idAsWritten: where.id }),
  })
  const subject = `${prop === undefined ? block : `\`${prop}\` on ${block}`} names ${saidPath(named.path)}`
  const from = fact?._tag === "Missing" ? repositoryRead(reading.blocks, named.path) : undefined
  const message =
    from !== undefined
      ? `${subject}, ${inRepository(from, `set \`${prop ?? "path"}\` to its path there`)}`
      : fact?._tag === "Missing" && holdsAction(named.path)
        ? `${subject}, which holds a \`{{ }}\`. Runbooks reads the files a block names when the runbook opens, before any value is known: name the file as it is.`
        : `${subject}${fileProblem(named.path, fact, named.noun)}`
  reading.findings.add(
    error("badFile", message, named.span, {
      index: named.index,
      block: where,
      ...(prop !== undefined ? { prop } : {}),
    }),
  )
}

function longFieldNamesAt(
  reading: Reading,
  { path, where, prop }: NamedFile,
  texts: RunbookTexts,
): void {
  const config = boilerplateFileIn(texts, path)
  if (config === undefined) return
  const file = namedFileLocation(reading.runbook, config.file)
  if (reading.fieldNameFiles.has(file)) return
  reading.fieldNameFiles.add(file)
  for (const { line, column, message } of longFieldNamesInFile(config.file, config.text))
    reading.findings.add(
      error("nameTooLong", message, pointSpan(line, column), {
        block: where,
        ...(prop === undefined ? {} : { prop }),
        file,
      }),
    )
}

function fileReads(reading: Reading, named: NamedFile, texts: ReadonlyArray<FileText>): void {
  const block = reading.blocks[named.index]
  const inputs = new Map((block?.node.inputs ?? []).map((input) => [input.path, input]))
  const files = textsByPath(texts)
  read: for (const { path: relative, text } of texts) {
    if (reading.pastInputs.has(named.index)) break
    const picks = parentsOf(reading.blocks, named, files, relative, text)
    for (const reference of fileReferences(named.path, relative, text)) {
      if (reference._tag !== "Input" || inputs.has(reference.path) || picks(reference.span))
        continue
      const over =
        inputs.size >= RUNBOOK_FILE_LIMITS.inputs
          ? "inputs"
          : reading.inputsRead >= RUNBOOK_FILE_LIMITS.runbookInputs
            ? "runbookInputs"
            : undefined
      if (over !== undefined) {
        reading.pastInputs.add(named.index)
        badFile(reading, named, { _tag: "OverLimit", limit: over, path: relative })
        break read
      }
      reading.inputsRead += 1
      inputs.set(reference.path, {
        path: reference.path,
        ...(named.prop !== undefined ? { prop: named.prop } : {}),
        span: reference.span,
        inFile: relative,
      })
    }
  }
  reading.templateFiles.push({ named, texts })
  if (block !== undefined)
    reading.blocks[named.index] = {
      ...block,
      node: { ...block.node, inputs: [...inputs.values()] },
    }
}

function parentsOf(
  blocks: ReadonlyArray<ReadBlock | undefined>,
  named: NamedFile,
  texts: RunbookTexts,
  relative: string,
  text: string,
): (at: Span) => boolean {
  const block = blocks[named.index]?.node.block
  const isConfig = boilerplateFileIn(texts, named.path)?.file === relative
  return block !== undefined && takes(block, "suggestFrom") && isConfig
    ? parentsIn(text)
    : () => false
}

export function ignoredSettingsOf(
  blocks: ReadonlyArray<ReadBlock>,
  texts: ReadonlyMap<number, RunbookTexts>,
): ReadonlyMap<number, ReadonlyArray<IgnoredSetting>> {
  return new Map(
    blocks.flatMap(({ node, yaml }) => {
      const { block, readable, index } = node
      if (block.ignoredSettings === undefined || readable === undefined) return []
      const written = yaml === undefined ? () => undefined : writtenIn(yaml.doc)
      const settings = block.ignoredSettings(readable.props, texts.get(index) ?? new Map(), written)
      return [[index, settings] as const]
    }),
  )
}

const textsByPath = (files: ReadonlyArray<FileText>): RunbookTexts =>
  new Map(files.map((file) => [file.path, file.text]))

function* fileReferences(
  named: string,
  relative: string,
  text: string,
): Generator<TemplateReference> {
  const name = relative === named ? "" : relative.slice(named.length + 1)
  for (const reference of referencesIn(name)) yield { ...reference, span: LINE_ONE }
  yield* referencesIn(text)
}

type BadFileFact =
  | Exclude<FileFact, { readonly _tag: "Found" }>
  | { readonly _tag: "NotText"; readonly notText: NotText; readonly path: string }
  | {
      readonly _tag: "OverLimit"
      readonly limit: "inputs" | "runbookInputs"
      readonly path: string
    }

function notTextIn(texts: ReadonlyArray<FileText>): BadFileFact | undefined {
  for (const { path, notText } of texts)
    if (notText !== undefined) return { _tag: "NotText", notText, path }
  return undefined
}

const MIB = 1024 * 1024

export function fileProblem(
  named: RunbookPath,
  fact: BadFileFact | undefined,
  noun?: string,
): string {
  if (fact === undefined)
    return ", which was not read. Load the runbook with loadRunbook, which reads the files its blocks name."
  const at = (path: string) => (path === named ? ", which" : `, and ${saidPath(path)} in it`)
  switch (fact._tag) {
    case "Missing":
      return `${noun === undefined ? ", which doesn't exist" : `: ${noun} not found`}. The path is relative to the runbook's folder.`
    case "Outside":
      return ", which is outside the runbook's folder. A block can only name files in its runbook's folder."
    case "GitFolder":
      return ", which is in a folder git reads as a repository's own (.git). A block can't name a file or folder there."
    case "NotAFile":
      return fact.path === named
        ? ", which is neither a file nor a folder. A block can only name a file or a folder."
        : `, and ${saidPath(fact.path)} in it is neither a file nor a folder: a symbolic link, say. A folder a block names may hold only files and folders.`
    case "Unreadable":
      return `${at(fact.path)} can't be read. Check its permissions.`
    case "OverLimit":
      return `${at(fact.path)} ${overLimit(fact.limit)}`
    case "NotText":
      return `${at(fact.path)} ${notTextProblem(fact.notText)}`
  }
}

function notTextProblem(notText: NotText): string {
  switch (notText) {
    case "nul":
      return "holds a NUL byte. A script file must be text, with no NUL, so a run runs what Runbooks shows."
    case "notUtf8":
      return "is not UTF-8 text. A script file must be UTF-8 text, so a run runs what Runbooks shows."
  }
}

function overLimit(limit: RunbookFileLimit): string {
  const most = RUNBOOK_FILE_LIMITS[limit]
  switch (limit) {
    case "fileBytes":
      return `is over ${most / MIB} MiB. A file a block names may hold at most ${most / MIB} MiB.`
    case "folderBytes":
      return `holds over ${most / MIB} MiB of files. A folder a block names may hold at most ${most / MIB} MiB.`
    case "entries":
      return `holds over ${most} files and folders. A folder a block names may hold at most ${most}.`
    case "depth":
      return `is over ${most} folders deep. A folder a block names may nest folders at most ${most} deep.`
    case "inputs": {
      const count = most.toLocaleString("en-US")
      return `is where the files a block names pass ${count} distinct inputs, each read as \`{{ .inputs.<name> }}\`. A block may read at most ${count}.`
    }
    case "runbookInputs": {
      const count = most.toLocaleString("en-US")
      return `is where the files the runbook's blocks name pass ${count} inputs between them, each block counting the distinct inputs its own files read as \`{{ .inputs.<name> }}\`. A runbook may read at most ${count}.`
    }
  }
}
