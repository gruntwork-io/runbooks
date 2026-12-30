import { ifClass } from "@runbooks/blocks-core/contract"
import { redactedUrl } from "../../domain/boilerplate/redactedUrl.ts"
import { said, saidPath } from "../../domain/boilerplate/said.ts"
import { type ConfigWarningCode, MAX_BUILT_PER_SOURCE, type Span } from "../configError.ts"
import { scriptProblem } from "../../domain/exec/script.ts"
import { envNameProblem } from "../envName.ts"
import {
  inRepository,
  LINE_ONE,
  namedFileLocation,
  onlyProvider,
  outsideRunbook,
  pointSpan,
  type ReadBlock,
  repositoryRead,
  type RunbookFacts,
  type ScriptTexts,
  type Where,
  whereOf,
} from "../facts.ts"
import { error, type ErrorDetail, type Finding, warning } from "../findings.ts"
import { folderWarnings } from "../folderWarnings.ts"
import { blockName, provides, referenceCapabilities } from "../graph.ts"
import { rootReads } from "../templateReferences.ts"

export function* unnamedRepositories(
  facts: RunbookFacts,
  errored: ReadonlySet<number>,
): Generator<Finding> {
  const reads = facts.blocks
  if (!reads.some(({ node }) => provides(node.block, "repository"))) return
  const naming = new Set(
    facts.edges.flatMap(({ from, source }) =>
      source._tag === "Prop" && source.capability === "repository" ? [from] : [],
    ),
  )
  for (const read of reads) {
    const reader = read.node
    const within = repoFilesIn(read, facts.scriptFiles)
    const prop = referenceCapabilities(reader.block).find(
      ([, gives]) => gives === "repository",
    )?.[0]
    if (within === undefined || prop === undefined || naming.has(reader.index)) continue
    if (errored.has(reader.index)) continue
    const add = onlyProvider(facts, "repository", reader.index, prop)
    yield warning(
      "unnamedRepository",
      `${blockName(reader)} reads $REPO_FILES${within}, which is set only in a block that names a repository. This one names none, so it is unset. Add ${
        add ?? `\`${prop}\`, with the id of the block that gives the repository`
      }: the script then starts in that repository's folder, which $REPO_FILES names.`,
      reader.span,
      whereOf(reader),
      prop,
    )
  }
}

export function* sourcesOutsideRunbook({ file, blocks, texts }: RunbookFacts): Generator<Finding> {
  for (const { node: walked } of blocks) {
    const { readable, index } = walked
    const task = ifClass(walked.block, "task")
    if (task?.sourceFolders === undefined || readable === undefined) continue
    for (const source of task.sourceFolders(readable.props, texts.get(index) ?? new Map())) {
      const from = repositoryRead(blocks, source.folder)
      const why =
        from === undefined
          ? source.elsewhere &&
            outsideRunbook(source.elsewhere.is, source.instead, source.elsewhere.where)
          : inRepository(from, source.instead)
      if (why === undefined) continue
      yield error(
        "badFile",
        `${source.of} comes from ${saidPath(redactedUrl(source.folder))}, ${why}`,
        pointSpan(source.line, source.column),
        {
          index,
          block: whereOf(walked),
          file: namedFileLocation(file, source.file),
        },
      )
    }
  }
}

export function* unrunnableScripts({
  file,
  blocks,
  scriptFiles,
}: RunbookFacts): Generator<Finding> {
  const refused = (
    where: Where,
    problem: string,
    span: Span,
    more: ErrorDetail & { readonly index: number },
  ) => error("badProp", `${nameOf(where)}'s script ${problem}`, span, { ...more, block: where })
  for (const { node, scriptProps } of blocks)
    for (const { prop, text, span } of scriptProps) {
      const problem = scriptProblem(text)
      if (problem !== undefined)
        yield refused(whereOf(node), problem, span, { index: node.index, prop })
    }
  for (const { named, texts } of scriptFiles)
    for (const [relative, text] of texts) {
      const problem = scriptProblem(text)
      if (problem === undefined) continue
      yield refused(named.where, problem, LINE_ONE, {
        index: named.index,
        ...(named.prop === undefined ? {} : { prop: named.prop }),
        file: namedFileLocation(file, relative),
      })
    }
}

export function* folderChecks({ blocks, folder }: RunbookFacts): Generator<Finding> {
  if (folder === undefined) return
  for (const message of folderWarnings(folder, blocks.some(readsCopy)))
    yield warning("notCopied", message, LINE_ONE, undefined, undefined)
}

function* builtFirst(
  code: ConfigWarningCode,
  { first, more }: Reads<ScriptReference>,
  warn: (reference: ScriptReference) => Finding,
): Generator<Finding> {
  for (const reference of first) yield warn(reference)
  if (more > 0) yield { _tag: "Unbuilt", code, count: more }
}

export function* referencesInScripts({
  file,
  blocks,
  scriptFiles,
}: RunbookFacts): Generator<Finding> {
  for (const { node, scriptProps } of blocks) {
    const where = whereOf(node)
    for (const { prop, text, span } of scriptProps)
      yield* builtFirst(
        "referenceInScript",
        firstReads(distinctReferences(scriptReferences(text))),
        (reference) =>
          warning("referenceInScript", referenceInScript(where, reference), span, where, prop),
      )
  }
  const scanned = new Map<string, Reads<ScriptReference>>()
  let built = 0
  for (const { named, texts } of scriptFiles)
    for (const [relative, text] of texts) {
      const reads = scanned.get(relative) ?? firstReads(scriptReferences(text))
      const first = reads.first.slice(0, Math.max(0, MAX_BUILT_PER_SOURCE - built))
      built += first.length
      scanned.set(
        relative,
        built < MAX_BUILT_PER_SOURCE ? reads : { first: [], more: reads.more + reads.first.length },
      )
      const own = { first, more: reads.more + reads.first.length - first.length }
      yield* builtFirst("referenceInScript", own, (reference) =>
        warning(
          "referenceInScript",
          referenceInScript(named.where, reference),
          reference.span,
          named.where,
          named.prop,
          undefined,
          namedFileLocation(file, relative),
        ),
      )
    }
}

interface ScriptReference {
  readonly written: string
  readonly shown: string
  readonly whole: boolean
  readonly entry: { readonly variable: string; readonly value: string } | undefined
  readonly span: Span
}

function* scriptReferences(script: string): Generator<ScriptReference> {
  for (const read of rootReads(script)) {
    const { span } = read
    switch (read._tag) {
      case "Input": {
        const written = `{{ .inputs.${read.path} }}`
        const shown = `{{ .inputs.${said(read.path)} }}`
        const variable = variableFor(read.path.split(".").at(-1) ?? read.path)
        const entry = shown === written ? { variable, value: written } : undefined
        yield { written, shown, whole: false, entry, span }
        break
      }
      case "Output": {
        const written = `{{ .outputs.${read.blockAsWritten}.${read.key} }}`
        const shown = `{{ .outputs.${said(read.blockAsWritten)}.${said(read.key)} }}`
        const entry =
          shown === written ? { variable: variableFor(read.key), value: written } : undefined
        yield { written, shown, whole: false, entry, span }
        break
      }
      case "Whole": {
        const written = `.${read.root}`
        const value = read.root === "inputs" ? "{{ .inputs.NAME }}" : "{{ .outputs.BLOCK.NAME }}"
        yield { written, shown: written, whole: true, entry: { variable: "NAME", value }, span }
        break
      }
    }
  }
}

interface Reads<Read> {
  readonly first: ReadonlyArray<Read>
  readonly more: number
}

function firstReads<Read>(reads: Iterable<Read>): Reads<Read> {
  const first: Read[] = []
  let more = 0
  for (const read of reads) {
    if (first.length < MAX_BUILT_PER_SOURCE) first.push(read)
    else more += 1
  }
  return { first, more }
}

function* distinctReferences(references: Iterable<ScriptReference>): Generator<ScriptReference> {
  const seen = new Set<string>()
  for (const reference of references) {
    if (seen.has(reference.written)) continue
    seen.add(reference.written)
    yield reference
  }
}

const variableFor = (name: string): string => (envNameProblem(name) === undefined ? name : "VALUE")

const nameOf = ({ tag, id }: Where): string =>
  blockName({ tag, ...(id === undefined ? {} : { idAsWritten: id }) })

const referenceInScript = (where: Where, { shown, whole, entry }: ScriptReference): string =>
  `${nameOf(where)}'s script ${whole ? `reads \`${shown}\` in a \`{{ }}\`` : `holds \`${shown}\``}, which reaches it as that text: Runbooks fills in no \`{{ }}\` in a script. Pass ${whole ? "each value it reads" : "the value"} in \`env\`${
    entry === undefined
      ? ", and read its variable in the script. A name in it is too long to show the entry."
      : `, as env={{ ${entry.variable}: "${entry.value}" }}, and read the variable ${entry.variable} in the script.`
  }`

// These run before trust on any script, so each takes linear time: no run of spaces or lines is
// read again from each place in it.
const COMMENT_LINES = /^[ \t]*#.*$/gm

const REPO_FILES_READ = /\$(?:REPO_FILES\b|\{#?REPO_FILES\b)/

const REPO_FILES_HANDLED = /\$(?<!-z[ \t]+"?\$)\{REPO_FILES:?[-=+]|(?:^|[\s;&|(])REPO_FILES=/m

function repoFilesIn(
  { node, scriptProps }: ReadBlock,
  scriptTexts: ReadonlyArray<ScriptTexts>,
): string | undefined {
  if (scriptProps.some(({ text }) => readsRepoFiles(text))) return ""
  for (const { named, texts } of scriptTexts) {
    if (named.index !== node.index) continue
    for (const [path, text] of texts) if (readsRepoFiles(text)) return ` in ${saidPath(path)}`
  }
  return undefined
}

const readsCopy = ({ scriptFiles, scriptProps }: ReadBlock): boolean =>
  scriptFiles.size > 0 || scriptProps.some(({ text }) => text.includes("RUNBOOK_SOURCE_FILES"))

function readsRepoFiles(script: string): boolean {
  const code = script.replace(COMMENT_LINES, "")
  return REPO_FILES_READ.test(code) && !REPO_FILES_HANDLED.test(code)
}
