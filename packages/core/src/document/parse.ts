import { createHash } from "node:crypto"
import { posix } from "node:path"
import {
  Cause,
  Effect,
  Exit,
  Function,
  Option,
  Order,
  Predicate,
  Result,
  Schema,
  SchemaAST,
  SchemaIssue,
} from "effect"
import { type Document, isMap, isScalar, type LineCounter } from "yaml"
import {
  boilerplateFileIn,
  longFieldNames,
  longFieldNamesInFile,
  oneValueOf,
} from "../domain/boilerplate/formSpec.ts"
import { PatternScope, withPatternScope } from "../domain/boilerplate/goRegex.ts"
import { keepWholeNumbers } from "../domain/boilerplate/goYaml.ts"
import { nodeAt, parseYaml, writtenIn, yamlData } from "./yamlData.ts"
import {
  BlockId,
  type Capability,
  ifClass,
  MAX_REACH_ROLE_NAME,
  MAX_REACH_ROLES,
  type NestedReference,
  type Reach,
  type ReferenceValue,
  type RunbookFile,
  type RunbookPath,
  type RunbookTexts,
  roleKey,
  type ShowCondition,
  type Suggests,
} from "@runbooks/blocks-core/contract"
import { type Field, SUGGEST_PRINCIPAL, type Suggest, suggestOf } from "@runbooks/blocks-core/form"
import {
  type AnyBlock,
  blocksOf,
  effectsOf,
  lookupOf,
  outputDeclsOf,
  ownFieldsOf,
  type Registry,
  repositoryOutputOf,
  type Resolved,
  resolveTag,
  rolesPropOf,
  scriptSourcesOf,
  SHOWN_SHARED_PROPS,
  shownPropsOf,
  suggestsOf,
  templatedProps,
} from "@runbooks/blocks-core/registry"
import {
  type BlockErrorCode,
  byPlace,
  type ConfigError,
  ConfigWarning,
  type ConfigWarningCode,
  firstWarnings,
  MAX_BUILT_PER_SOURCE,
  type RunbookErrorCode,
  type Span,
} from "./configError.ts"
import {
  type BlockNode,
  type BoundBlock,
  type DocumentHash,
  type Edge,
  type EnvFromEntry,
  type FilledTemplate,
  type FrontMatter,
  type NodeName,
  type NodePlace,
  type WrittenInput,
  type ParseResult,
  type ReadableProps,
  SharedProps,
  valueSources,
} from "./document.ts"
import { ContentHash } from "./contentHash.ts"
import { envNameProblem } from "./envName.ts"
import { type FoundError, FoundErrors } from "./foundErrors.ts"
import { tickedTree } from "./ticks.ts"
import type { TreeNode } from "./tree.ts"
import {
  type FileFact,
  type FileText,
  type NotText,
  RUNBOOK_FILE_LIMITS,
  type RunbookFileLimit,
  type RunbookFolderRead,
} from "./files.ts"
import { folderWarnings } from "./folderWarnings.ts"
import {
  blockName,
  type GraphBlock,
  provides,
  referenceCapabilities,
  referenceGraph,
  type WrittenReference,
} from "./graph.ts"
import { said, saidInCode } from "../domain/boilerplate/said.ts"
import { namedWord } from "../domain/exec/blockEnv.ts"
import { bugInRunbooksError } from "../errors/bug.ts"
import { refusals } from "./literalOnly.ts"
import {
  attributeValue,
  expressionValue,
  MAX_NESTING,
  type MdxNode,
  parseMdx,
  type PropValue,
  spanOf,
  splitFrontMatter,
  type TooSlow,
} from "./mdx.ts"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS } from "./markdownWork.ts"
import { redactedUrl } from "../domain/boilerplate/redactedUrl.ts"
import { saidBlock, saidPath } from "../domain/boilerplate/said.ts"
import { markedOneLine, ONE_LINE_CHARACTER } from "./invisible.ts"
import { cutText, withFullStop } from "../cut-text.ts"
import { nearest } from "./nearest.ts"
import { noListOf, parentsIn, splitParents } from "./suggestParents.ts"
import { prefillOf } from "./suggestFrom.ts"
import { nameTooLong } from "./nameLimit.ts"
import { REQUIREMENT_KEY, versionProblem } from "./runbooksVersion.ts"
import { type FormAt, anyFieldSensitive, fieldSensitive, refusedName } from "./writtenNames.ts"
import {
  distinctOutputs,
  outputsRead,
  referencesIn,
  rootReads,
  type TemplateReference,
  templateReferences,
} from "./templateReferences.ts"
import { holdsAction, references as mentionsIn, SHOWN_POLICY, templateOf } from "./valueTemplate.ts"

export interface ParseOptions {
  readonly file: string
  readonly appVersion: string
}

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
  const parse = new Parse(source, registry, options)
  const { patterns } = parse
  const files = withPatternScope(patterns, () => parse.start())
  return {
    files,
    readsFolder: parse.readsFolder(),
    more: (facts) => withPatternScope(patterns, () => parse.more(facts).unread),
    finish: (facts, folder) => withPatternScope(patterns, () => parse.finish(facts, folder)),
  }
}

const FURTHER_ROUNDS = 16

interface TaskProp {
  readonly name: string
  readonly scope: string
  readonly gitCredential: boolean
  readonly newer?: string
}

function taskPropsOf(registry: Registry): ReadonlyMap<string, TaskProp> {
  const declared = Object.keys(registry)
    .flatMap((tag) => blocksOf(registry, tag))
    .flatMap((block): ReadonlyArray<TaskProp> => {
      const signIn = ifClass(block, "credential")
      if (signIn?.taskProp === undefined) return []
      const { name, older } = signIn.taskProp
      const gitCredential = provides(block, "git-credential")
      const prop = { name, scope: signIn.scope, gitCredential }
      return [...(older === undefined ? [] : [{ ...prop, name: older, newer: name }]), prop]
    })
  return new Map(declared.map((prop) => [prop.name, prop]))
}

interface TargetList {
  readonly tag: string
  readonly list: string
  readonly before: string | undefined
  /** The older prop that names the sign-in block with this list. */
  readonly signInProp: string | undefined
}

function targetListsOf(registry: Registry): ReadonlyArray<TargetList> {
  const blocks = new Set(Object.keys(registry).flatMap((tag) => blocksOf(registry, tag)))
  return [...blocks].flatMap((block) => {
    const reach = reachOf(block)
    return reach === undefined
      ? []
      : [
          {
            tag: block.name,
            list: reach.prop,
            before: reach.taskPropBefore,
            signInProp: ifClass(block, "credential")?.taskProp?.name,
          },
        ]
  })
}

/** The prop a block reads an older name as: its own git credential prop, or else the newer name among its `envFrom` sources. */
const readAsOf = (block: AnyBlock, prop: TaskProp): string | undefined =>
  prop.newer === undefined
    ? undefined
    : ((prop.gitCredential ? credentialPropOf(block) : undefined) ??
      (takes(block, "envFrom") ? prop.newer : undefined))

interface WrittenTaskProp {
  readonly prop: TaskProp
  readonly at: Written
}

type SharedKey = keyof typeof SharedProps.fields
const SHARED_KEYS: ReadonlySet<string> = new Set(Object.keys(SharedProps.fields))
const isShared = (key: string): key is SharedKey => SHARED_KEYS.has(key)

const SHOWN_SHARED: ReadonlySet<string> = new Set(
  SHOWN_SHARED_PROPS satisfies ReadonlyArray<SharedKey>,
)

export const isShownShared = (prop: string): boolean => SHOWN_SHARED.has(prop)

const drawsProp = (block: AnyBlock, prop: string): boolean =>
  isShownShared(prop) || shownPropsOf(block).includes(prop) || rolesPropOf(block) === prop

export function onlyShows(block: AnyBlock, prop: string): boolean {
  switch (block.class) {
    case "display":
      return true
    case "form":
    case "task":
    case "credential":
      return drawsProp(block, prop)
  }
}

function showConditionOf(
  block: AnyBlock,
  props: Result.Result<unknown, unknown>,
  named: SharedProps["showWhenBlock"],
): ShowCondition | undefined {
  switch (block.class) {
    case "task":
      return named === undefined
        ? undefined
        : { _tag: "Result", block: named.id, endings: named.status }
    case "display":
      return Result.isSuccess(props) ? block.showWhen?.(props.success) : undefined
    case "form":
    case "credential":
      return undefined
    default:
      return Function.absurd(block)
  }
}

function wantsPageRepository(block: AnyBlock): boolean {
  switch (block.class) {
    case "task":
      return true
    case "display":
    case "form":
    case "credential":
      return false
  }
}

function isSignIn(block: AnyBlock): boolean {
  switch (block.class) {
    case "credential":
      return true
    case "display":
    case "form":
    case "task":
      return false
  }
}

const SHARED_REFERENCES = [
  ["inputsId", "values"],
  ["dependsOn", "run"],
  ["envFrom", "env"],
] as const satisfies ReadonlyArray<readonly [SharedKey, Capability]>

function takes(block: AnyBlock, key: SharedKey): boolean {
  switch (key) {
    case "title":
    case "inputsId":
      return true
    case "description":
    case "autoCollapse":
      return classTakes(block).header
    case "dependsOn":
    case "showWhenBlock":
      return classTakes(block).run
    case "envFrom":
    case "env":
    case "exclusive":
      return classTakes(block).run && effectsOf(block).includes("process")
    case "suggestFrom":
      return classTakes(block).fields && block.ignoredSettings !== undefined
  }
}

function classTakes(block: AnyBlock): {
  readonly header: boolean
  readonly run: boolean
  readonly id: boolean
  readonly fields: boolean
  readonly fillsEachProp: boolean
} {
  switch (block.class) {
    case "display":
      return { header: false, run: false, id: false, fields: false, fillsEachProp: false }
    case "form":
      return { header: true, run: false, id: true, fields: true, fillsEachProp: false }
    case "credential":
      return { header: true, run: false, id: true, fields: false, fillsEachProp: true }
    case "task":
      return {
        header: true,
        run: true,
        id: true,
        fields: block.fields !== undefined,
        fillsEachProp: false,
      }
  }
}

const needsId = (block: AnyBlock): boolean => classTakes(block).id

const hasFields = (block: AnyBlock): boolean => classTakes(block).fields

const childrenPropOf = (block: AnyBlock): string | undefined =>
  block.children.kind === "yaml" || block.children.kind === "fence"
    ? block.children.prop
    : undefined

const credentialPropOf = (block: AnyBlock): string | undefined =>
  Object.entries(block.references).find(([, entry]) => entry === "git-credential")?.[0]

export type WrittenProp =
  | { readonly kind: "id"; readonly required: boolean }
  | { readonly kind: "own"; readonly name: string }
  | { readonly kind: "shared"; readonly name: SharedKey }
  | { readonly kind: "deprecated"; readonly name: string; readonly readAs: string }

export function writtenProps(registry: Registry, block: AnyBlock): ReadonlyArray<WrittenProp> {
  const own = propKeys(block.props) ?? new Set<string>()
  const childrenProp = childrenPropOf(block)
  const credentialProp = credentialPropOf(block)
  const deprecated: WrittenProp[] = []
  for (const prop of taskPropsOf(registry).values()) {
    const { name } = prop
    if (own.has(name)) continue
    if (prop.newer !== undefined && prop.gitCredential && credentialProp !== undefined)
      deprecated.push({ kind: "deprecated", name, readAs: credentialProp })
    else if (takes(block, "envFrom"))
      deprecated.push({ kind: "deprecated", name, readAs: "envFrom" })
  }
  return [
    { kind: "id", required: needsId(block) },
    ...[...own]
      .filter((name) => name !== childrenProp)
      .map((name) => ({ kind: "own" as const, name })),
    ...[...SHARED_KEYS]
      .filter(isShared)
      .filter((name) => !own.has(name) && takes(block, name))
      .map((name) => ({ kind: "shared" as const, name })),
    ...deprecated,
  ]
}

const blockIdOf = (written: unknown): Option.Option<BlockId> =>
  Schema.decodeUnknownOption(BlockId)(written)
const toHash = Schema.decodeSync(ContentHash)

const idSuggestion = (prop: string, id: string | undefined): string | undefined =>
  id === undefined || said(id) !== id ? undefined : `${prop}="${id}"`

const saidList = (names: ReadonlyArray<string>): string => namedWord(names.join(", "), 400)

const lineIn = (text: string, offset: number): number => text.slice(0, offset).split("\n").length

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

interface Written {
  readonly value: PropValue
  readonly span: Span
}

type Where = { readonly tag: string; readonly id?: string }

type ErrorDetail = Partial<Pick<ConfigError, "expected" | "received">> & {
  readonly suggestion?: NonNullable<FoundError["suggestion"]>
  readonly block?: Where
  readonly prop?: string
  readonly file?: string
}

interface NamedFile {
  readonly index: number
  readonly path: RunbookPath
  readonly where: Where
  readonly prop?: string
  readonly span: Span
  readonly noun?: string
  readonly holdsFields?: boolean
}

/** Finds, once the runbook is read, a warning's suggestion, or what to say in place of one. */
type Search = () => string | { readonly instead: string } | undefined

interface Further {
  readonly name: (texts: RunbookTexts) => ReadonlyArray<RunbookPath>
  readonly at: Omit<NamedFile, "path" | "prop">
  asked: number
  done: boolean
}

/** The first field of each name a form sees: its own, then those of its `inputsId`, the last first. `whole` says no name is missing from it. */
interface FieldsSeen {
  readonly byName: ReadonlyMap<string, Field>
  readonly whole: boolean
}

type Walked = Omit<NodePlace, "files"> & GraphBlock & { readonly readable?: ReadableProps }

interface Sensitivity {
  readonly formOf: (walked: Walked) => FormAt
  readonly outputSensitive: (block: BlockId, key: string) => boolean
  readonly anyOutputSensitive: () => boolean
  readonly namesUnsure: (walked: Walked) => boolean
}

class Parse {
  private readonly found: FoundErrors
  private warnings: ConfigWarning[] = []
  private readonly unbuilt = new Map<ConfigWarningCode, number>()
  private readonly scanned = new Map<string, Reads<ScriptReference>>()
  private builtForFiles = 0
  private readonly searches = new Map<ConfigWarning, Search>()
  private readonly blocks: Array<Walked | undefined> = []
  private readonly references: WrittenReference[] = []
  private readonly templateFiles: Array<{
    readonly named: NamedFile
    readonly texts: ReadonlyArray<FileText>
  }> = []
  private readonly pastInputs = new Set<number>()
  private inputsRead = 0
  private readonly refused = new Set<MdxNode>()
  /** The names of each block's props whose values it couldn't take, so they aren't written. */
  private readonly leftOut = new Map<number, ReadonlySet<string>>()
  private topLevel: ReadonlySet<MdxNode> = new Set()
  private readonly named: NamedFile[] = []
  private readonly further = new Map<number, Further>()
  private readonly scriptFiles = new Map<number, ReadonlySet<string>>()
  private readonly scriptBlocks = new Set<number>()
  private scriptReadsCopy = false
  private readonly envFromAt = new Map<number, Span>()
  private readonly envAt = new Map<number, Span>()
  private readonly suggestAt = new Map<number, Written>()
  private readonly formsRead = new Map<number, ReadonlyArray<Field> | undefined>()
  private readonly writtenAt = new Map<number, ReadonlyMap<string, Written>>()
  private readonly repoFilesIn = new Map<number, string>()
  private readonly envFromIds = new Map<number, ReadonlyArray<BlockId>>()
  private readonly envFromSuggested = new Map<number, Set<BlockId>>()
  private readonly wrongShared = new Map<number, ReadonlySet<string>>()
  private readonly yamlRead = new Map<
    number,
    { readonly doc: Document.Parsed; readonly lines: LineCounter; readonly start: Span["start"] }
  >()
  readonly patterns = new PatternScope()
  private frontMatterRead: FrontMatter = {}
  private tree: TreeNode = { type: "root", children: [] }
  private stopped: ParseResult | undefined

  private readonly source: string
  private readonly registry: Registry
  private readonly options: ParseOptions
  private readonly taskProps: ReadonlyMap<string, TaskProp>
  private readonly targetLists: ReadonlyArray<TargetList>

  constructor(source: string, registry: Registry, options: ParseOptions) {
    this.source = source
    this.registry = registry
    this.taskProps = taskPropsOf(registry)
    this.targetLists = targetListsOf(registry)
    this.options = options
    this.found = new FoundErrors(options.file)
  }

  start(): ReadonlyArray<RunbookPath> {
    const { yaml, body } = splitFrontMatter(this.source)
    if (yaml !== undefined) this.frontMatterRead = this.frontMatter(yaml)
    if (this.found.find("versionRequired") !== undefined) {
      this.stopped = this.invalid()
      return []
    }

    const parsed = parseMdx(body)
    if ("problem" in parsed) {
      const { reason, at } = parsed.problem
      this.error("syntax", reason, { start: at, end: at })
      this.stopped = this.invalid()
      return []
    }

    if ("tooDeep" in parsed) {
      this.error(
        "tooDeep",
        `Flatten the runbook: it may nest at most ${MAX_NESTING} levels deep.`,
        parsed.tooDeep,
        {
          expected: `at most ${MAX_NESTING} levels of nesting: each block, element, quote, list, list item and part inside another is a level, and so is each \`[\`, \`{\` and \`(\` inside another in a \`{...}\``,
        },
      )
      this.stopped = this.invalid()
      return []
    }

    if ("tooSlow" in parsed) {
      const slow = tooSlow(parsed.tooSlow.of)
      this.error(
        "tooSlow",
        slow.message,
        { start: parsed.tooSlow.at, end: parsed.tooSlow.at },
        {
          expected: slow.expected,
        },
      )
      this.stopped = this.invalid()
      return []
    }

    for (const refusal of refusals(parsed.tree)) {
      this.refused.add(refusal.node)
      const { element } = refusal
      const tag = element !== undefined && /^[A-Z]/.test(element) ? element : undefined
      this.error("notAllowed", refusal.message, spanOf(refusal.node), {
        ...(tag !== undefined ? { block: { tag } } : {}),
        ...(refusal.prop !== undefined ? { prop: refusal.prop } : {}),
      })
    }

    this.topLevel = topLevelOf(parsed.tree)
    const [tree] = this.node(parsed.tree)
    if (tree !== undefined) this.tree = tree
    this.duplicateIds()
    return [...new Set(this.named.map((named) => named.path))]
  }

  more(files: ReadonlyMap<RunbookPath, FileFact>): {
    readonly named: number
    readonly unread: ReadonlyArray<RunbookPath>
  } {
    if (this.stopped !== undefined) return { named: 0, unread: [] }
    let named = 0
    const unread = new Set<RunbookPath>()
    for (const [index, further] of this.further) {
      if (further.done || further.asked >= FURTHER_ROUNDS) continue
      const own = this.named.filter((file) => file.index === index)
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
        this.named.push({ ...further.at, path })
        named += 1
        if (!files.has(path)) unread.add(path)
      }
    }
    return { named, unread: [...unread] }
  }

  readsFolder(): boolean {
    return this.scriptBlocks.size > 0
  }

  finish(files: ReadonlyMap<RunbookPath, FileFact>, folder?: RunbookFolderRead): ParseResult {
    if (this.stopped !== undefined) return this.stopped
    while (this.more(files).named > 0);
    const hashes = new Map<RunbookPath, ContentHash>()
    const texts = new Map<number, Map<string, string>>()
    const fileBytes = new Map<number, Map<string, RunbookFile>>()
    for (const named of this.named) {
      const fact = files.get(named.path)
      if (fact?._tag !== "Found") {
        this.badFile(named, fact)
        continue
      }
      const script = this.scriptFiles.get(named.index)?.has(named.path) === true
      const notText = script ? notTextIn(fact.texts) : undefined
      if (notText !== undefined) {
        this.badFile(named, notText)
        continue
      }
      hashes.set(named.path, fact.hash)
      const own = texts.get(named.index) ?? new Map<string, string>()
      const ownBytes = fileBytes.get(named.index) ?? new Map<string, RunbookFile>()
      for (const file of fact.texts) {
        own.set(file.path, file.text)
        ownBytes.set(file.path, { bytes: file.bytes, mode: file.mode })
      }
      texts.set(named.index, own)
      fileBytes.set(named.index, ownBytes)
      if (named.holdsFields === true) this.longFieldNamesAt(named, textsByPath(fact.texts))
      if (script) this.scriptFileReferences(named, fact.texts)
      else this.fileReads(named, fact.texts)
    }
    const blocks = this.blocks.filter((block) => block !== undefined)
    for (const walked of blocks) this.ignoredSettings(walked, texts.get(walked.index))
    const refused = new Set<string>()
    const edges = referenceGraph(
      blocks,
      this.toCheck(blocks, texts),
      this.registry,
      this.options.file,
      (code, message, span, more) => {
        if (more.prop !== undefined && this.taskProps.has(more.prop))
          refused.add(placeOf(more.prop, span))
        this.error(code, message, span, more)
      },
    )
    this.warnings = this.warnings.filter(
      (warning) =>
        warning.code !== "deprecatedProp" ||
        warning.location.prop === undefined ||
        !refused.has(placeOf(warning.location.prop, warning.location.span)),
    )
    if (this.found.refuses()) return this.invalid()
    this.envNameConflicts(blocks, edges)
    this.unnamedGitCredentials(blocks, edges)
    this.unnamedRepositories(blocks, edges)
    this.sourcesOutsideRunbook(blocks, texts)
    this.unlistedTargets(blocks, edges)
    this.unknownFields(blocks, texts)
    const sensitivity = this.sensitivity(blocks, texts)
    this.sensitiveNames(blocks, texts, sensitivity)
    this.suggestions(blocks, texts, sensitivity)
    this.unusedSignIns(blocks)
    if (folder !== undefined)
      for (const message of folderWarnings(folder, this.scriptReadsCopy))
        this.warn("notCopied", message, LINE_ONE, undefined, undefined)
    const order = byPlace(this.options.file)
    const { errors, more } = this.found.list()
    const errorsOf = (index: number) => [
      ...errors.filter((each) => each.index === index).map(({ error }) => error),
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
        file: this.options.file,
        frontMatter: this.frontMatterRead,
        tree: tickedTree(
          this.tree,
          {},
          (index) => this.blocks[index]?.id ?? this.blocks[index]?.tag,
        ),
        blocks: blocks.map((walked) =>
          nodeOf(
            walked,
            this.named.flatMap((named) => (named.index === walked.index ? [named.path] : [])),
            [...new Set([...errorsOf(walked.index), ...idErrorsFor(walked.index)])].sort(
              (a, b) => Number(a === more?.error) - Number(b === more?.error) || order(a, b),
            ),
            !this.unreadFiles.has(walked.index),
          ),
        ),
        edges,
        hash: documentHash(this.source, hashes),
        warnings: this.listed(),
      },
      texts,
      fileBytes,
      scriptBlocks: this.scriptBlocks,
      source: this.source,
      files,
      runbookFolder: folder,
      patterns: this.patterns,
    }
  }

  private envNameConflicts(blocks: ReadonlyArray<Walked>, edges: ReadonlyArray<Edge>): void {
    const byIndex = new Map(blocks.map((node) => [node.index, node]))
    const envNamesOf = ({ block }: Walked) => ifClass(block, "credential")?.envNames ?? []
    for (const reader of blocks) {
      const sources = edges.flatMap((edge) => {
        const target = byIndex.get(edge.to)
        return edge.from === reader.index &&
          edge.source._tag === "Prop" &&
          edge.source.capability === "env" &&
          target !== undefined
          ? [{ target, names: envNamesOf(target), span: edge.span }]
          : []
      })
      for (const [position, later] of sources.entries()) {
        for (const earlier of sources.slice(0, position)) {
          const shared = later.names.filter((name) => earlier.names.includes(name))
          if (shared.length === 0) continue
          this.warn(
            "envConflict",
            `\`envFrom\` on ${blockName(reader)} names ${blockName(earlier.target)} and ${blockName(later.target)}, which both declare ${shared.join(", ")}. A run gets ${shared.length === 1 ? "it" : "them"} from ${blockName(later.target)}, the later one.`,
            later.span,
            {
              tag: reader.tag,
              ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
            },
            "envFrom",
          )
        }
      }
    }
  }

  private sourcesOutsideRunbook(
    blocks: ReadonlyArray<Walked>,
    texts: ReadonlyMap<number, RunbookTexts>,
  ): void {
    for (const walked of blocks) {
      const { readable, index } = walked
      const task = ifClass(walked.block, "task")
      if (task?.sourceFolders === undefined || readable === undefined) continue
      for (const source of task.sourceFolders(readable.props, texts.get(index) ?? new Map())) {
        const from = this.repositoryRead(source.folder)
        const why =
          from === undefined
            ? source.elsewhere &&
              outsideRunbook(source.elsewhere.is, source.instead, source.elsewhere.where)
            : inRepository(from, source.instead)
        if (why === undefined) continue
        this.error(
          "badFile",
          `${source.of} comes from ${saidPath(redactedUrl(source.folder))}, ${why}`,
          pointSpan(source.line, source.column),
          {
            index,
            block: whereOf(walked),
            file: namedFileLocation(this.options.file, source.file),
          },
        )
      }
    }
  }

  private repositoryRead(path: string): Walked | undefined {
    for (const { block, key } of outputsRead(path)) {
      const from = this.blocks.find((walked) => walked?.id === block)
      if (from !== undefined && repositoryOutputOf(from.block) === key) return from
    }
    return undefined
  }

  private unusedSignIns(blocks: ReadonlyArray<Walked>): void {
    const suggesting = [...this.suggestAt.values()].flatMap((at) => [...idsAsWritten(at).keys()])
    const named = new Set([...[...this.envFromIds.values()].flat(), ...suggesting])
    const others = new Set(
      blocks.flatMap(({ block, id }) => (!isSignIn(block) && id !== undefined ? [id] : [])),
    )
    const scripts = blocks.filter(
      ({ block, props, index }) =>
        !this.found.hasErrorIn(index) &&
        props !== undefined &&
        scriptSourcesOf(block, props).length > 0 &&
        (this.envFromIds.get(index) ?? []).every((id) => others.has(id)),
    )
    for (const signIn of blocks) {
      if (
        !isSignIn(signIn.block) ||
        (signIn.id !== undefined && named.has(signIn.id)) ||
        this.found.hasErrorIn(signIn.index)
      )
        continue
      const [first, ...more] = scripts.filter(
        ({ index }) =>
          index > signIn.index &&
          (signIn.id === undefined || this.envFromSuggested.get(index)?.has(signIn.id) !== true),
      )
      if (first === undefined) continue
      const after =
        more.length === 0
          ? `${blockName(first)} runs`
          : `${blockName(first)} and ${more.length} more after it run`
      this.warn(
        "unusedSignIn",
        `No block names ${blockName(signIn)}, so its credentials reach no script: ${after} with your machine's logins, without this sign-in's variables. To run a script with these credentials, add envFrom={["${said(signIn.idAsWritten ?? "")}"]} to its block.`,
        signIn.span,
        whereOf(signIn),
        undefined,
      )
    }
  }

  private unnamedRepositories(blocks: ReadonlyArray<Walked>, edges: ReadonlyArray<Edge>): void {
    if (!blocks.some(({ block }) => provides(block, "repository"))) return
    const naming = new Set(
      edges.flatMap(({ from, source }) =>
        source._tag === "Prop" && source.capability === "repository" ? [from] : [],
      ),
    )
    for (const reader of blocks) {
      const within = this.repoFilesIn.get(reader.index)
      const prop = referenceCapabilities(reader.block).find(
        ([, gives]) => gives === "repository",
      )?.[0]
      if (within === undefined || prop === undefined || naming.has(reader.index)) continue
      if (this.found.hasErrorIn(reader.index)) continue
      const add = this.onlyProvider("repository", reader.index, prop)
      this.warn(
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

  private unnamedGitCredentials(blocks: ReadonlyArray<Walked>, edges: ReadonlyArray<Edge>): void {
    const [signIn, ...others] = blocks.filter(({ block }) => provides(block, "git-credential"))
    if (signIn?.idAsWritten === undefined || others.length > 0) return
    const id = said(signIn.idAsWritten)
    const named = new Set(
      edges.flatMap(({ from, source }) =>
        source._tag === "Prop" && source.capability === "git-credential" ? [from] : [],
      ),
    )
    for (const reader of blocks) {
      const prop = credentialPropOf(reader.block)
      if (prop === undefined || named.has(reader.index) || this.found.hasErrorIn(reader.index))
        continue
      const loses = `${lookupOf(reader.block) === undefined ? "" : "the block's form lists nothing from the git host, and "}its run uses a token only from its variables`
      this.warn(
        "unnamedGitCredential",
        `${blockName(reader)} names no git credential, and the runbook has one, ${blockName(signIn)}. Without \`${prop}\`, ${loses}. Add ${prop}="${id}" to name it; the block then waits for it to sign in.`,
        reader.span,
        {
          tag: reader.tag,
          ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
        },
        prop,
      )
    }
  }

  private unlistedTargets(blocks: ReadonlyArray<Walked>, edges: ReadonlyArray<Edge>): void {
    const byId = new Map(blocks.map((walked) => [walked.id, walked]))
    for (const reader of blocks) {
      const where = { index: reader.index, block: whereOf(reader), prop: "envFrom" }
      const span = this.envFromAt.get(reader.index) ?? reader.span
      for (const { id, needs } of reader.shared.envFrom ?? []) {
        const source = byId.get(id)
        if (needs === undefined || source === undefined) continue
        const read = edges.some(
          (edge) =>
            edge.from === reader.index &&
            edge.to === source.index &&
            edge.source._tag === "Prop" &&
            edge.source.capability === "env",
        )
        if (!read) continue
        const names = `\`envFrom\` on ${blockName(reader)} names`
        const reach = reachOf(source.block)
        if (reach === undefined) {
          const kinds = this.targetLists.map(({ tag, list }) => `<${tag}>'s \`${list}\``)
          this.error(
            "badProp",
            `${names} \`${saidInCode(needs.list)}\` for ${blockName(source)}, which has no list of its own to name from. Only a sign-in block with one has: ${kinds.join(", ")}. Name ${blockName(source)} by its id alone.`,
            span,
            where,
          )
          continue
        }
        if (reach.prop !== needs.list) {
          this.error(
            "badProp",
            `${names} \`${saidInCode(needs.list)}\` for ${blockName(source)}, whose list is \`${reach.prop}\`.`,
            span,
            { ...where, suggestion: reach.prop },
          )
          continue
        }
        if (source.readable === undefined || source.readable.without.has(reach.prop)) continue
        const listed = reach.roles(source.readable.props).map(({ role }) => role)
        for (const name of needs.names) {
          if (listed.some((role) => roleKey(role) === roleKey(name))) continue
          const suggestion = nearest(name, listed)
          this.error(
            "unknownRole",
            `${names} "${said(name)}" in \`${reach.prop}\`, ${
              listed.length === 0
                ? `but ${blockName(source)} has no \`${reach.prop}\`. List it there first.`
                : `which ${blockName(source)} doesn't list. It lists: ${saidList(listed)}.`
            }`,
            span,
            { ...where, ...(suggestion === undefined ? {} : { suggestion }) },
          )
        }
      }
    }
  }

  private movedTargets(
    index: number,
    key: string,
    written: ReadonlyMap<string, Written>,
    aliases: ReadonlyArray<WrittenTaskProp>,
  ): string {
    const names = strings(written.get(key)?.value)
    const moved = this.targetLists.find(({ before }) => before === key)
    if (names.length === 0 || moved === undefined)
      return `\`${key}\` is part of \`envFrom\` now, and this one names nothing. Remove it.`
    const at = (id: BlockId) => this.blocks.find((walked) => walked?.id === id)
    const lists = (walked: Walked | undefined): boolean =>
      walked !== undefined && reachOf(walked.block)?.taskPropBefore === key
    const entries = this.blocks[index]?.shared.envFrom
    const replaced = [...written.keys()].filter(
      (prop) =>
        prop === "envFrom" || prop === key || aliases.some((alias) => alias.prop.name === prop),
    )
    const named = (entries ?? []).flatMap(({ id }) => (lists(at(id)) ? [id] : []))
    const page = this.blocks.flatMap((walked) =>
      lists(walked) && walked?.id !== undefined ? [walked.id] : [],
    )
    const [only, ...others] = named.length > 0 ? named : page
    const ids = idTexts(written.get("envFrom")?.value).map((id) =>
      Option.getOrUndefined(blockIdOf(id)),
    )
    // A replacement for a prop that wasn't read whole would lose what it names.
    const unread =
      this.wrongShared.get(index)?.has("envFrom") === true ||
      new Set(ids).size < ids.length ||
      [...(this.leftOut.get(index) ?? [])].some(
        (prop) => prop === "envFrom" || this.taskProps.has(prop),
      ) ||
      aliases.some(
        ({ at: { value } }) => typeof value !== "string" || Option.isNone(blockIdOf(value)),
      )
    const moving = `\`${key}\` is part of \`envFrom\` now.`
    const nameIt = (wanted: ReadonlyArray<string>): string =>
      `${moving} Name the <${moved.tag}> block that lists them in an entry of \`envFrom\`, with the names beside its id: ${entryText('"<its id>"', { list: moved.list, names: wanted })}.`
    const inGeneral = (): string => {
      const message = nameIt(names)
      return message.length < MAX_MOVED_MESSAGE ? message : nameIt(["<name>"])
    }
    if (only === undefined || others.length > 0 || unread) return inGeneral()
    const kept = new Set(
      [
        written.get("envFrom"),
        ...aliases.filter(({ prop }) => prop.name !== moved.signInProp).map((alias) => alias.at),
      ].flatMap((from) => [...idsAsWritten(from).keys()]),
    )
    // An id the sign-in's older prop names that is no block's would sit beside the real one.
    const sources = (entries ?? []).filter(({ id }) => kept.has(id) || at(id) !== undefined)
    const all = named.length > 0 ? sources : [...sources, { id: only }]
    // A list `said` would cut or mark can't be printed to be pasted.
    if (all.some(({ needs }) => needs !== undefined && said(needs.list) !== needs.list))
      return inGeneral()
    const asWritten = new Map(
      [written.get("envFrom"), ...aliases.map((alias) => alias.at)].flatMap((from) => [
        ...idsAsWritten(from),
      ]),
    )
    const texts = all.map(({ id, needs }: EnvFromEntry) =>
      entryText(
        literalOf(asWritten.get(id) ?? at(id)?.idAsWritten ?? id),
        id === only
          ? { list: moved.list, names: [...new Set([...(needs?.names ?? []), ...names])] }
          : needs,
      ),
    )
    const message = `${moving} In place of ${andList(replaced.map((prop) => `\`${prop}\``))}, write envFrom={[${texts.join(", ")}]}.`
    return message.length < MAX_MOVED_MESSAGE ? message : inGeneral()
  }

  private unknownFields(
    blocks: ReadonlyArray<Walked>,
    texts: ReadonlyMap<number, RunbookTexts>,
  ): void {
    const byId = new Map<BlockId, Walked>()
    for (const walked of blocks)
      if (walked.id !== undefined && !byId.has(walked.id)) byId.set(walked.id, walked)
    const known = new Map<number, ReadonlySet<string> | undefined>()
    const fieldsOf = (walked: Walked | undefined): ReadonlySet<string> | undefined => {
      if (walked === undefined) return undefined
      if (!known.has(walked.index)) known.set(walked.index, this.fieldNames(walked, texts))
      return known.get(walked.index)
    }
    for (const reader of blocks) {
      const at = this.envAt.get(reader.index)
      const reads = Object.entries(reader.shared.env ?? {}).flatMap(([variable, value]) =>
        mentionsIn(templateOf(value, SHOWN_POLICY)).flatMap(({ reference }) =>
          reference._tag === "Input" ? [{ variable, path: reference.path.join(".") }] : [],
        ),
      )
      if (at === undefined || reads.length === 0) continue
      const fields = valueSources(reader, reader, (id) => byId.get(id)).map(fieldsOf)
      if (fields.includes(undefined)) continue
      const forms = [...new Set(fields)].filter((names) => names !== undefined)
      const where = {
        tag: reader.tag,
        ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
      }
      const warned = new Set<string>()
      for (const { variable, path } of reads) {
        const [field = path] = path.split(".")
        if (forms.some((names) => names.has(field)) || warned.has(`${variable}.${field}`)) continue
        warned.add(`${variable}.${field}`)
        this.warn(
          "unknownField",
          `\`${said(variable)}\` in \`env\` reads \`{{ .inputs.${said(path)} }}\`, but no form ${blockName(reader)} reads has a field \`${said(field)}\`, so its run fails before it starts. Name the form that has it in \`inputsId\`, or write the field's name as that form does.`,
          at,
          where,
          "env",
          () =>
            nearest(
              field,
              forms.flatMap((names) => [...names]),
            ),
        )
      }
    }
  }

  private sensitivity(
    blocks: ReadonlyArray<Walked>,
    texts: ReadonlyMap<number, RunbookTexts>,
  ): Sensitivity {
    const byId = new Map<BlockId, Walked>()
    for (const walked of blocks)
      if (walked.id !== undefined && !byId.has(walked.id)) byId.set(walked.id, walked)
    const forms = new Map<number, FormAt>()
    const formOf = (walked: Walked): FormAt => {
      const known = forms.get(walked.index)
      if (known !== undefined) return known
      const form: FormAt = {
        index: walked.index,
        fields: this.formFields(walked, texts) ?? [],
        inherits: ifClass(walked.block, "task")?.inheritsFields === true,
        reads: () =>
          (walked.shared.inputsId ?? []).flatMap((id) => {
            const named = byId.get(id)
            return named === undefined ? [] : [formOf(named)]
          }),
      }
      forms.set(walked.index, form)
      return form
    }
    const outputSensitive = (block: BlockId, key: string): boolean => {
      const target = byId.get(block)
      if (target?.props === undefined) return false
      const decl = Object.entries(outputDeclsOf(target.block, target.props)).find(
        ([name]) => name === key,
      )?.[1]
      if (decl === undefined) return false
      return "sensitive" in decl
        ? decl.sensitive
        : fieldSensitive(formOf(target), decl.field, outputSensitive)
    }
    const anyOutputSensitive = (): boolean =>
      [...byId].some(
        ([id, { block, props }]) =>
          props !== undefined &&
          Object.keys(outputDeclsOf(block, props)).some((key) => outputSensitive(id, key)),
      )
    // Whether a file left unread, or a form `inputsId` names that can't be read, leaves open what a
    // name reads.
    const namesUnsure = ({ index, shared }: Walked): boolean =>
      this.unreadFiles.has(index) ||
      this.wrongShared.get(index)?.has("inputsId") === true ||
      (shared.inputsId ?? []).some((id) => {
        const named = byId.get(id)
        return (
          named === undefined ||
          !provides(named.block, "values") ||
          this.formFields(named, texts) === undefined
        )
      })
    return { formOf, outputSensitive, anyOutputSensitive, namesUnsure }
  }

  private sensitiveNames(
    blocks: ReadonlyArray<Walked>,
    texts: ReadonlyMap<number, RunbookTexts>,
    { formOf, outputSensitive, anyOutputSensitive, namesUnsure }: Sensitivity,
  ): void {
    const found = blocks.flatMap((reader) => {
      const { props } = reader
      const task = ifClass(reader.block, "task")
      if (
        task?.writtenNames === undefined ||
        props === undefined ||
        (this.found.hasErrorIn(reader.index) && namesUnsure(reader))
      )
        return []
      const form = formOf(reader)
      const refused = refusedName(
        task.writtenNames(props, texts.get(reader.index) ?? new Map()),
        (source) =>
          source._tag === "Input"
            ? fieldSensitive(form, source.name, outputSensitive)
            : outputSensitive(source.block, source.key),
        () => anyFieldSensitive(form, outputSensitive) || anyOutputSensitive(),
      )
      return refused === undefined ? [] : [{ reader, ...refused }]
    })
    for (const { reader, prop, message } of found) {
      this.error(
        "badProp",
        message,
        this.writtenAt.get(reader.index)?.get(prop)?.span ?? reader.span,
        {
          index: reader.index,
          block: {
            tag: reader.tag,
            ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
          },
          prop,
        },
      )
    }
  }

  private suggestions(
    blocks: ReadonlyArray<Walked>,
    texts: ReadonlyMap<number, RunbookTexts>,
    { formOf, outputSensitive }: Sensitivity,
  ): void {
    const byId = new Map<BlockId, Walked>()
    for (const walked of blocks)
      if (walked.id !== undefined && !byId.has(walked.id)) byId.set(walked.id, walked)
    const ids = blocks.flatMap((walked) =>
      walked.idAsWritten === undefined ? [] : [walked.idAsWritten],
    )
    const errored = new Set(
      blocks.flatMap(({ index }) => (this.found.hasErrorIn(index) ? [index] : [])),
    )
    for (const reader of blocks) {
      const written = this.suggestAt.get(reader.index)
      const listed = reader.shared.suggestFrom ?? []
      const named = [...new Set(listed)]
      const sound = !errored.has(reader.index)
      const fields = this.formFields(reader, texts)
      const suggesting = (fields ?? []).flatMap((field) => {
        const suggest = suggestOf(field)
        return suggest === undefined ? [] : [{ field, suggest }]
      })
      const where = {
        tag: reader.tag,
        ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
      }
      const span = written?.span ?? reader.span
      const detail = {
        block: where,
        index: reader.index,
        ...(written === undefined ? {} : { prop: "suggestFrom" }),
      }
      const asWritten = idsAsWritten(written)
      const providers = new Map<string, Walked>()
      const suggestsOfProvider = new Map<string, Suggests>()
      const signsIn = new Set<string>()
      const repeated = named.filter((id) => listed.indexOf(id) !== listed.lastIndexOf(id))
      if (repeated.length > 0)
        this.error(
          "badProp",
          `\`suggestFrom\` on ${blockName(reader)} names ${repeatedIds(repeated, asWritten)} more than once. Name each block once.`,
          span,
          detail,
        )
      for (const id of named) {
        const target = byId.get(id)
        const shown = said(asWritten.get(id) ?? id)
        if (target === undefined) {
          this.error(
            "missingReference",
            `\`suggestFrom\` on ${blockName(reader)} names "${shown}", and no block has that id.`,
            span,
            { ...detail, suggestion: () => nearest(asWritten.get(id) ?? id, ids) },
          )
          continue
        }
        const signIn = ifClass(target.block, "credential")
        if (signIn !== undefined) signsIn.add(signIn.provider)
        if (signIn?.suggests === undefined) {
          this.error(
            "badProp",
            `\`suggestFrom\` on ${blockName(reader)} names ${blockName(target)}, which ${signIn === undefined ? "is not a sign-in block" : "offers nothing for a form to suggest"}. A form can suggest from: ${this.suggestingKinds()}.`,
            span,
            detail,
          )
          continue
        }
        const { provider } = signIn
        const earlier = providers.get(provider)
        if (earlier !== undefined) {
          this.error(
            "badProp",
            `\`suggestFrom\` on ${blockName(reader)} names ${blockName(earlier)} and ${blockName(target)}, which both sign in to ${said(provider)}. Name one block for each provider.`,
            span,
            detail,
          )
          continue
        }
        providers.set(provider, target)
        const suggests = target.props === undefined ? undefined : suggestsOf(signIn, target.props)
        if (suggests !== undefined) suggestsOfProvider.set(provider, suggests)
      }
      // A block with an error may have fields that weren't read.
      if (sound && fields !== undefined && named.length > 0 && suggesting.length === 0)
        this.warn(
          "ignoredSetting",
          `\`suggestFrom\` on ${blockName(reader)} does nothing: none of the block's fields has an \`x-suggest\`. Remove it, or add an \`x-suggest\` to a field.`,
          span,
          where,
          "suggestFrom",
        )
      let seen: FieldsSeen | undefined
      for (const { field, suggest } of suggesting) {
        const list = `${said(suggest.provider)}/${said(suggest.list)}`
        const subject = `the field "${said(field.name)}" suggests from "${list}" in its \`x-suggest\``
        const parent = suggest.parent === undefined ? undefined : oneValueOf(suggest.parent)
        const name = parent?._tag === "Input" ? parent.path[0] : undefined
        let above: Field | undefined
        if (name !== undefined) {
          const { byName, whole } = (seen ??= this.fieldsSeen(reader, byId, texts, errored))
          above = byName.get(name)
          if (above === undefined && whole) {
            this.error(
              "badProp",
              `${subject}, with a \`parent\` that reads "${said(name)}", but no field of this form, or of the forms it reads, has that name.`,
              span,
              { ...detail, suggestion: () => nearest(name, [...byName.keys()]) },
            )
            continue
          }
        }
        if (!signsIn.has(suggest.provider)) {
          if (!sound) continue
          this.warn(
            "ignoredSetting",
            `${subject}, but ${written === undefined ? "the block has no `suggestFrom`" : `\`suggestFrom\` names no ${said(suggest.provider)} sign-in block`}, so the field has no suggestions.`,
            span,
            where,
            written === undefined ? undefined : "suggestFrom",
          )
          continue
        }
        const suggests = suggestsOfProvider.get(suggest.provider)
        if (suggests === undefined) continue
        const problem = this.suggestProblem(subject, suggest, suggests, () => {
          if (parent === undefined) return undefined
          const sensitive =
            parent._tag === "Input"
              ? fieldSensitive(formOf(reader), parent.path[0] ?? "", outputSensitive)
              : outputSensitive(parent.block, parent.key)
          return sensitive ? suggest.parent : undefined
        })
        if (problem !== undefined)
          this.error("badProp", problem.message, span, {
            ...detail,
            ...(problem.suggestion === undefined ? {} : { suggestion: problem.suggestion }),
          })
        const noList = problem === undefined ? noListOf(suggest, suggests, above) : undefined
        if (noList !== undefined)
          this.warn("ignoredSetting", `${subject}, ${noList}.`, span, where, "suggestFrom")
      }
    }
  }

  private fieldsSeen(
    reader: Walked,
    byId: ReadonlyMap<BlockId, Walked>,
    texts: ReadonlyMap<number, RunbookTexts>,
    errored: ReadonlySet<number>,
  ): FieldsSeen {
    const byName = new Map<string, Field>()
    const later = [...new Set(reader.shared.inputsId)].reverse().map((id) => byId.get(id))
    for (const form of [reader, ...later]) {
      const fields = form === undefined ? undefined : this.formFields(form, texts)
      for (const field of fields ?? []) if (!byName.has(field.name)) byName.set(field.name, field)
      // A field that wasn't read may hide one of a form further on, so the search ends here.
      if (form === undefined || fields === undefined || errored.has(form.index))
        return { byName, whole: false }
    }
    return { byName, whole: true }
  }

  private suggestProblem(
    subject: string,
    suggest: Suggest,
    suggests: Suggests,
    sensitiveParent: () => string | undefined,
  ): { readonly message: string; readonly suggestion?: string } | undefined {
    const { provider, list: named } = suggest
    const list = said(`${provider}/${named}`)
    const principal = named === SUGGEST_PRINCIPAL
    const declared = Object.hasOwn(suggests.lists, named) ? suggests.lists[named] : undefined
    if (principal ? suggests.principal === undefined : declared === undefined) {
      const offered = [
        ...Object.keys(suggests.lists),
        ...(suggests.principal === undefined ? [] : [SUGGEST_PRINCIPAL]),
      ]
      const near = nearest(named, offered)
      return {
        message: `${subject}, but the ${said(provider)} sign-in block offers no such list. It offers: ${offered.map((offer) => `"${said(provider)}/${offer}"`).join(", ")}.`,
        ...(near === undefined ? {} : { suggestion: `${provider}/${near}` }),
      }
    }
    if (suggest.parent !== undefined && declared !== undefined) {
      const above = declared.under === undefined ? undefined : suggests.lists[declared.under]
      if (declared.under === undefined)
        return {
          message: `${subject}, with a \`parent\`, but "${list}" is a top-level list, which takes none. Remove \`parent\`.`,
        }
      if (declared.from === "choices" && above?.from === "targets")
        return {
          message: `${subject}, with a \`parent\`, but "${list}" is read under the sign-in's current ${said(declared.under)}, so it takes none. Remove \`parent\`.`,
        }
    }
    const sensitive = sensitiveParent()
    if (sensitive !== undefined)
      return {
        message: `${subject}, with a \`parent\` that reads \`${saidInCode(sensitive)}\`, which is sensitive: a sensitive value can't pick what a list suggests.`,
      }
    if (suggest.prefill === "current" && declared !== undefined) {
      if (declared.current === undefined)
        return {
          message: `${subject}, with \`prefill: current\`, but the sign-in has no current item of "${list}" to start the field with. Remove \`prefill\`.`,
        }
      if (suggest.value === "name" && declared.current.name === undefined)
        return {
          message: `${subject}, with \`prefill: current\` and \`value: name\`, but the sign-in has the current id of "${list}" and no name. Write \`value: id\`.`,
        }
    }
    return undefined
  }

  private suggestingKinds(): string {
    return [
      ...new Set(
        Object.keys(this.registry)
          .flatMap((tag) => blocksOf(this.registry, tag))
          .flatMap((candidate) =>
            ifClass(candidate, "credential")?.suggests !== undefined ? [`<${candidate.name}>`] : [],
          ),
      ),
    ].join(", ")
  }

  private fieldNames(
    walked: Walked,
    texts: ReadonlyMap<number, RunbookTexts>,
  ): ReadonlySet<string> | undefined {
    if (this.found.hasErrorIn(walked.index)) return undefined
    const fields = this.formFields(walked, texts)
    return fields === undefined ? undefined : new Set(fields.map(({ name }) => name))
  }

  private formFields(
    walked: Walked,
    texts: ReadonlyMap<number, RunbookTexts>,
  ): ReadonlyArray<Field> | undefined {
    if (!this.formsRead.has(walked.index))
      this.formsRead.set(walked.index, this.readFormFields(walked, texts))
    return this.formsRead.get(walked.index)
  }

  private readFormFields(
    walked: Walked,
    texts: ReadonlyMap<number, RunbookTexts>,
  ): ReadonlyArray<Field> | undefined {
    const { block, readable, index } = walked
    if (readable === undefined || this.unreadFiles.has(index)) return undefined
    const fields = ownFieldsOf(block)
    if (fields === undefined) return []
    const read = Effect.runSyncExit(
      Effect.suspend(() => fields(readable.props, texts.get(index) ?? new Map())),
    )
    if (Exit.isSuccess(read)) return read.value.fields
    // runSyncExit leaves a fiber that waits running, and nothing reads it later: interrupt it.
    const defect = Cause.findDefect(read.cause)
    if (Result.isSuccess(defect) && Cause.isAsyncFiberError(defect.success))
      defect.success.fiber.interruptUnsafe()
    return undefined
  }

  private ignoredSettings(walked: Walked, texts: RunbookTexts | undefined): void {
    const settingsOf = walked.block.ignoredSettings
    const { readable } = walked
    if (settingsOf === undefined || readable === undefined) return
    const where = {
      tag: walked.tag,
      ...(walked.idAsWritten === undefined ? {} : { id: walked.idAsWritten }),
    }
    const children = walked.block.children
    const childrenProp = children.kind === "yaml" ? children.prop : undefined
    const yaml = this.yamlRead.get(walked.index)
    const written = yaml === undefined ? () => undefined : writtenIn(yaml.doc)
    for (const setting of settingsOf(readable.props, texts ?? new Map(), written)) {
      if (setting._tag === "InFile") {
        this.warn(
          setting.code ?? "ignoredSetting",
          setting.message,
          pointSpan(setting.at.line, setting.at.column),
          where,
          setting.prop,
          undefined,
          namedFileLocation(this.options.file, setting.at.file),
        )
        continue
      }
      const offset =
        yaml === undefined ? undefined : nodeAt(yaml.doc.contents, setting.path)?.range?.[0]
      const at = yaml === undefined || offset === undefined ? undefined : yaml.lines.linePos(offset)
      const has = setting.code === undefined ? "a setting that does nothing" : "a number to check"
      this.warn(
        setting.code ?? "ignoredSetting",
        `The YAML in <${walked.tag}> has ${has}: ${setting.message}.`,
        yaml === undefined || at === undefined
          ? walked.span
          : pointSpan(yaml.start.line + at.line, yaml.start.column - 1 + at.col),
        where,
        childrenProp ?? "",
      )
    }
  }

  private readonly unreadFiles = new Set<number>()

  private badFile(named: NamedFile, fact: BadFileFact | undefined): void {
    this.unreadFiles.add(named.index)
    const { where, prop } = named
    const block = blockName({
      tag: where.tag,
      ...(where.id === undefined ? {} : { idAsWritten: where.id }),
    })
    const subject = `${prop === undefined ? block : `\`${prop}\` on ${block}`} names ${saidPath(named.path)}`
    const from = fact?._tag === "Missing" ? this.repositoryRead(named.path) : undefined
    const message =
      from !== undefined
        ? `${subject}, ${inRepository(from, `set \`${prop ?? "path"}\` to its path there`)}`
        : fact?._tag === "Missing" && holdsAction(named.path)
          ? `${subject}, which holds a \`{{ }}\`. Runbooks reads the files a block names when the runbook opens, before any value is known: name the file as it is.`
          : `${subject}${fileProblem(named.path, fact, named.noun)}`
    this.error("badFile", message, named.span, {
      index: named.index,
      block: where,
      ...(prop !== undefined ? { prop } : {}),
    })
  }

  private readonly fieldNameFiles = new Set<string>()

  private longFieldNamesAt({ path, where, prop }: NamedFile, texts: RunbookTexts): void {
    const config = boilerplateFileIn(texts, path)
    if (config === undefined) return
    const file = namedFileLocation(this.options.file, config.file)
    if (this.fieldNameFiles.has(file)) return
    this.fieldNameFiles.add(file)
    for (const { line, column, message } of longFieldNamesInFile(config.file, config.text))
      this.error("nameTooLong", message, pointSpan(line, column), {
        block: where,
        ...(prop === undefined ? {} : { prop }),
        file,
      })
  }

  private fileReads(named: NamedFile, texts: ReadonlyArray<FileText>): void {
    const walked = this.blocks[named.index]
    const inputs = new Map((walked?.inputs ?? []).map((input) => [input.path, input]))
    const files = textsByPath(texts)
    read: for (const { path: relative, text } of texts) {
      if (this.pastInputs.has(named.index)) break
      const picks = this.parentsOf(named, files, relative, text)
      for (const reference of fileReferences(named.path, relative, text)) {
        if (reference._tag !== "Input" || inputs.has(reference.path) || picks(reference.span))
          continue
        const over =
          inputs.size >= RUNBOOK_FILE_LIMITS.inputs
            ? "inputs"
            : this.inputsRead >= RUNBOOK_FILE_LIMITS.runbookInputs
              ? "runbookInputs"
              : undefined
        if (over !== undefined) {
          this.pastInputs.add(named.index)
          this.badFile(named, { _tag: "OverLimit", limit: over, path: relative })
          break read
        }
        this.inputsRead += 1
        inputs.set(reference.path, {
          path: reference.path,
          ...(named.prop !== undefined ? { prop: named.prop } : {}),
          span: reference.span,
          inFile: relative,
        })
      }
    }
    this.templateFiles.push({ named, texts })
    if (walked !== undefined) this.blocks[named.index] = { ...walked, inputs: [...inputs.values()] }
  }

  private *toCheck(
    blocks: ReadonlyArray<Walked>,
    files: ReadonlyMap<number, RunbookTexts>,
  ): Generator<WrittenReference> {
    yield* this.references
    for (const { named, texts } of this.templateFiles) {
      const own = textsByPath(texts)
      for (const { path: relative, text } of texts) {
        const inFile = {
          path: relative,
          location: namedFileLocation(this.options.file, relative),
        }
        const picks = this.parentsOf(named, own, relative, text)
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
    for (const reader of blocks) {
      const written = this.suggestAt.get(reader.index)
      if (written === undefined) continue
      for (const field of this.formFields(reader, files) ?? []) {
        const current = prefillOf(blocks, reader.shared, field)
        if (current === undefined) continue
        yield {
          from: reader.index,
          prop: "suggestFrom",
          target: current.block,
          targetAsWritten: current.blockAsWritten,
          source: { _tag: "Output", key: current.key, guarded: false },
          span: written.span,
          loopsOnly: true,
        }
      }
    }
  }

  private parentsOf(
    named: NamedFile,
    texts: RunbookTexts,
    relative: string,
    text: string,
  ): (at: Span) => boolean {
    const block = this.blocks[named.index]?.block
    const isConfig = boilerplateFileIn(texts, named.path)?.file === relative
    return block !== undefined && takes(block, "suggestFrom") && isConfig
      ? parentsIn(text)
      : () => false
  }

  private scriptFileReferences(named: NamedFile, texts: ReadonlyArray<FileText>): void {
    for (const { path: relative, text } of texts) {
      if (readsRepoFiles(text) && !this.repoFilesIn.has(named.index))
        this.repoFilesIn.set(named.index, ` in ${saidPath(relative)}`)
      const reads = this.scanned.get(relative) ?? firstReads(scriptReferences(text))
      const own = this.withinFilesLimit(reads)
      this.scanned.set(
        relative,
        this.builtForFiles < MAX_BUILT_PER_SOURCE
          ? reads
          : { first: [], more: reads.more + reads.first.length },
      )
      this.warnEach("referenceInScript", own, (reference) =>
        this.warn(
          "referenceInScript",
          referenceInScript(named.where, reference),
          reference.span,
          named.where,
          named.prop,
          undefined,
          namedFileLocation(this.options.file, relative),
        ),
      )
    }
  }

  private withinFilesLimit(reads: Reads<ScriptReference>): Reads<ScriptReference> {
    const first = reads.first.slice(0, Math.max(0, MAX_BUILT_PER_SOURCE - this.builtForFiles))
    this.builtForFiles += first.length
    return { first, more: reads.more + reads.first.length - first.length }
  }

  private warnEach<Read>(
    code: ConfigWarningCode,
    { first, more }: Reads<Read>,
    warnAt: (read: Read) => void,
  ): void {
    for (const read of first) warnAt(read)
    if (more > 0) this.unbuilt.set(code, (this.unbuilt.get(code) ?? 0) + more)
  }

  private invalid(): ParseResult {
    const { errors, more } = this.found.list()
    const [first, ...rest] = [
      ...errors.map(({ error }) => error).sort(byPlace(this.options.file)),
      ...(more === undefined ? [] : [more.error]),
    ]
    if (first === undefined) throw new Error("A runbook was refused with no error that refuses it.")
    return {
      _tag: "Invalid",
      errors: [first, ...rest],
      warnings: this.listed(),
    }
  }

  private listed(): ReadonlyArray<ConfigWarning> {
    return firstWarnings([...this.warnings].sort(byPlace(this.options.file)), this.unbuilt).map(
      (warning) => {
        const found = this.searches.get(warning)?.()
        return found === undefined
          ? warning
          : new ConfigWarning({
              code: warning.code,
              location: warning.location,
              ...(typeof found === "string"
                ? { message: warning.message, suggestion: found }
                : { message: `${warning.message} ${found.instead}` }),
            })
      },
    )
  }

  private error(
    code: RunbookErrorCode,
    message: string | (() => string),
    span: Span,
    more?: ErrorDetail,
  ): void
  private error(
    code: BlockErrorCode,
    message: string | (() => string),
    span: Span,
    more: ErrorDetail & { readonly index: number },
  ): void
  private error(
    code: RunbookErrorCode | BlockErrorCode,
    message: string | (() => string),
    span: Span,
    more: ErrorDetail & { readonly index?: number } = {},
  ): void {
    const { block, prop, file, ...detail } = more
    this.found.add({
      code,
      message,
      location: {
        file: file ?? this.options.file,
        span,
        ...(block ? { block } : {}),
        ...(prop !== undefined ? { prop } : {}),
      },
      ...detail,
    })
  }

  private warn(
    code: ConfigWarning["code"],
    message: string,
    span: Span,
    block: { readonly tag: string; readonly id?: string } | undefined,
    prop: string | undefined,
    suggestion?: string | Search,
    file?: string,
  ): void {
    const warning = new ConfigWarning({
      code,
      message,
      location: {
        file: file ?? this.options.file,
        span,
        ...(block === undefined ? {} : { block: saidBlock(block) }),
        ...(prop === undefined ? {} : { prop: said(prop) }),
      },
      ...(typeof suggestion === "string" ? { suggestion } : {}),
    })
    this.warnings.push(warning)
    if (typeof suggestion === "function") this.searches.set(warning, suggestion)
  }

  private frontMatter(yaml: string): FrontMatter {
    const {
      doc,
      problems: [problem],
    } = parseYaml(yaml)
    if (problem) {
      this.error(
        "syntax",
        `The front matter isn't valid YAML: ${problem.reason}.`,
        pointSpan(1 + problem.line, problem.column),
      )
      return {}
    }
    const data = yamlData(doc)
    if (Result.isFailure(data)) {
      const line = 1 + lineIn(yaml, data.failure.offset)
      this.error(
        "syntax",
        `The front matter isn't valid YAML: ${data.failure.message}`,
        lineSpan(line),
      )
      return {}
    }
    const fields = data.success
    if (!Predicate.isObjectOrArray(fields)) return {}
    const record = fields as Record<string, unknown>

    const frontMatter: { runbooks?: string; title?: string } = {}
    if (typeof record.title === "string") frontMatter.title = record.title
    else if ("title" in record)
      this.warn(
        "ignoredSetting",
        `The front matter's \`title\` is ${kindOf(record.title)}, not text, so it is ignored. Quote it, as in title: "2024".`,
        lineSpan(1 + lineIn(yaml, keyOffset(doc, "title"))),
        undefined,
        undefined,
      )
    if (REQUIREMENT_KEY in record) {
      const requirement = record[REQUIREMENT_KEY]
      const unmet = versionProblem(requirement, this.options.appVersion)
      if (unmet !== undefined) {
        const line = 1 + lineIn(yaml, keyOffset(doc, REQUIREMENT_KEY))
        this.error("versionRequired", unmet, lineSpan(line), {
          expected: `a version range such as ${REQUIREMENT_KEY}: ">= 0.28"`,
        })
      } else if (typeof requirement === "string") {
        frontMatter.runbooks = requirement
      }
    }
    return frontMatter
  }

  private node(node: MdxNode): TreeNode[] {
    switch (node.type) {
      case "mdxjsEsm":
        return []
      case "mdxFlowExpression":
      case "mdxTextExpression": {
        const value = expressionValue(node)
        return typeof value === "string" || typeof value === "number"
          ? [{ type: "text", value: String(value) }]
          : []
      }
      case "mdxJsxFlowElement":
      case "mdxJsxTextElement": {
        const name = node.name
        if (!name) return this.children(node)
        if (/^[a-z]/.test(name) && !/[.:-]/.test(name)) return [this.element(node, name)]
        if (isBlockTag(name)) return this.block(node, name)
        return []
      }
      default: {
        const { position: _position, data: _data, children, ...fields } = node
        return [{ ...fields, ...(children ? { children: this.children(node) } : {}) }]
      }
    }
  }

  private children(node: MdxNode): TreeNode[] {
    return (node.children ?? []).flatMap((child) => this.node(child))
  }

  private element(node: MdxNode, name: string): TreeNode {
    const props: Record<string, PropValue> = {}
    for (const attribute of node.attributes ?? []) {
      if (attribute.type !== "mdxJsxAttribute" || !attribute.name) continue
      const value = attributeValue(attribute.value)
      if (value !== undefined) props[attribute.name] = value
    }
    const children =
      name === "details" ? this.detailsChildrenUnwrappingSummary(node) : this.children(node)
    const [only, ...more] = children
    return {
      type: node.type,
      name,
      props,
      children:
        name === "summary" && only?.type === "paragraph" && more.length === 0
          ? (only.children ?? [])
          : children,
    }
  }

  private detailsChildrenUnwrappingSummary(node: MdxNode): TreeNode[] {
    const [first, ...rest] = node.children ?? []
    const [summary, ...after] = first?.type === "paragraph" ? (first.children ?? []) : []
    if (first === undefined || summary?.type !== "mdxJsxTextElement" || summary.name !== "summary")
      return this.children(node)
    const [text, ...others] = after
    const body =
      text?.type === "text" && typeof text.value === "string"
        ? [{ ...text, value: text.value.replace(/^\s+/, "") }, ...others]
        : after
    const kept = body.filter((part) => part.type !== "text" || part.value !== "")
    return [
      ...this.node({ ...summary, type: "mdxJsxFlowElement" }),
      ...(kept.length === 0 ? [] : this.node({ ...first, children: kept })),
      ...rest.flatMap((child) => this.node(child)),
    ]
  }

  private block(node: MdxNode, tag: string): TreeNode[] {
    const span = spanOf(node)
    const resolved = resolveTag(this.registry, tag, this.asWritten(node))
    if (resolved === undefined) {
      this.error(
        "unknownBlock",
        `This runbook uses <${said(tag)}>, a block that Runbooks ${this.options.appVersion} doesn't have. If a later version of Runbooks added it, update Runbooks to use this runbook. Otherwise, check its name.`,
        span,
        {
          block: { tag },
          suggestion: () => {
            const near = nearest(tag, Object.keys(this.registry))
            return near === undefined ? undefined : `<${near}>`
          },
        },
      )
      return []
    }
    const { block, locked } = resolved
    const index = this.blocks.push(undefined) - 1

    const written = this.written(node, tag, index)
    const id = this.id(written, tag, block, span, index)
    const where = { tag, ...(id ? { id: id.asWritten } : {}) }
    const page = ifClass(block, "display")?.page
    if (page !== undefined && !this.topLevel.has(node)) {
      this.error(
        "nestedPage",
        `A <${tag}> must be at the top level of the runbook, not inside another block or ${page.noun}.`,
        span,
        { block: where, index },
      )
    }
    const own = propKeys(block.props)
    const childrenProp = childrenPropOf(block)
    const credentialProp = credentialPropOf(block)

    const shared: Record<string, PropValue> = {}
    const aliases: WrittenTaskProp[] = []
    const input: Record<string, unknown> = {}
    let credentialAlias: WrittenTaskProp | undefined
    let moved = false
    for (const [key, prop] of written) {
      if (key === "id") continue
      const taskProp = this.taskProps.get(key)
      const readAs = taskProp === undefined ? undefined : readAsOf(block, taskProp)
      if (key === "envFrom" || key === credentialProp || taskProp !== undefined)
        this.envFromIds.set(index, [
          ...(this.envFromIds.get(index) ?? []),
          ...idsAsWritten(prop).keys(),
        ])
      const ownsKey = key !== childrenProp && (own === undefined ? !isShared(key) : own.has(key))
      if (isShared(key) && (ownsKey || takes(block, key))) shared[key] = prop.value
      else if (!ownsKey && readAs !== undefined && written.has(readAs)) {
        this.error(
          "badProp",
          `\`${key}\` is the old name of \`${readAs}\`, and the block has both. Write only \`${readAs}\`.`,
          prop.span,
          { block: where, prop: key, index, expected: `only \`${readAs}\`` },
        )
      } else if (
        taskProp !== undefined &&
        !ownsKey &&
        readAs === credentialProp &&
        readAs !== undefined
      ) {
        credentialAlias = { prop: taskProp, at: prop }
      } else if (taskProp !== undefined && !ownsKey && takes(block, "envFrom")) {
        aliases.push({ prop: taskProp, at: prop })
      } else if (key === childrenProp) {
        const from =
          block.children.kind === "yaml"
            ? "its YAML only in a ```yaml code fence"
            : `its \`${key}\` only from a code fence`
        this.warn(
          "unknownProp",
          `<${tag}> takes ${from} inside it, so the \`${key}\` prop is ignored.`,
          prop.span,
          where,
          key,
        )
      } else if (
        !ownsKey &&
        takes(block, "envFrom") &&
        this.targetLists.some(({ before }) => before === key)
      ) {
        moved = strings(prop.value).length > 0
        this.error("badProp", () => this.movedTargets(index, key, written, aliases), prop.span, {
          block: where,
          prop: key,
          index,
        })
      } else if (!ownsKey) {
        const known = new Map(
          writtenProps(this.registry, block).flatMap((p): Array<[string, string]> => {
            if (p.kind === "id") return []
            return [[p.name, p.kind === "deprecated" ? p.readAs : p.name]]
          }),
        )
        const closest = nearest(key, known.keys())
        const near = closest === undefined ? undefined : known.get(closest)
        this.warn(
          "unknownProp",
          `<${tag}> has no \`${said(key)}\` prop, so it is ignored.`,
          prop.span,
          where,
          key,
          () => {
            const naming = this.propNaming(block, written, prop.value, index)
            if (naming === undefined) return near
            const [name, suggestion] = naming
            const objections = refusalsOfAdding(asWritten, input, name, prop.value)
            if (objections === undefined) return near
            return objections.length === 0
              ? suggestion
              : {
                  instead: withFullStop(
                    `With \`${suggestion}\` in its place, <${tag}> has this error: ${objections.join("; ")}`,
                  ),
                }
          },
        )
        if (near === "envFrom" && !written.has("envFrom")) {
          const names = this.envFromSuggested.get(index) ?? new Set<BlockId>()
          for (const each of idsAsWritten(prop).keys()) names.add(each)
          this.envFromSuggested.set(index, names)
        }
      }
      if (ownsKey) input[key] = prop.value
    }
    if (credentialAlias !== undefined && credentialProp !== undefined) {
      this.credentialAlias(credentialAlias, credentialProp, input, where, index)
    }

    for (const key of Object.keys(locked)) {
      const prop = written.get(key)
      if (prop) {
        this.error(
          "lockedProp",
          `<${tag}> sets \`${key}\` itself. Remove the prop, or use <${block.name}>.`,
          prop.span,
          { block: where, prop: key, index },
        )
      }
    }
    Object.assign(input, locked)

    let children: TreeNode[] = []
    if (block.children.kind === "markdown") children = this.children(node)
    else this.unshownBlocks(node, block.children.kind, where, index)
    const yamlRead =
      block.children.kind !== "yaml" ||
      this.yamlChildren(node, block, block.children.prop, input, where, index)
    const fence = block.children.kind === "fence" ? lastFence(node) : undefined
    if (fence !== undefined && childrenProp !== undefined) input[childrenProp] = fence.value

    const decodedShared = this.withNestedForm(
      index,
      block,
      children,
      this.decodeShared(index, shared, aliases, written, span, where, own, moved),
    )
    const checks = block.writtenChecks
    const asWritten = checks === undefined ? block.props : block.props.check(...checks)
    const props = Schema.decodeUnknownResult(asWritten)(input, { errors: "all" })
    if (Result.isFailure(props)) {
      const skip =
        yamlRead || childrenProp === undefined ? new Set<string>() : new Set([childrenProp])
      this.badProps(
        index,
        props.failure.issue,
        written,
        span,
        where,
        block.children,
        fence,
        skip,
        resolved,
      )
    }
    const readable: ReadableProps | undefined = Result.isSuccess(props)
      ? { props: props.success, without: new Set() }
      : withoutWrongProps(block, input, props.failure.issue)
    if (readable !== undefined) {
      this.longOutputs(block, readable.props, written, span, where)
      const known = readable.props as Readonly<Record<string, unknown>>
      const noun = block.runbookFileNoun === undefined ? {} : { noun: block.runbookFileNoun }
      const scriptPaths = scriptPathsOf(block, readable.props)
      for (const file of blockFiles(block, readable.props)) {
        const prop = propNamingFile(block, readable.props, written, file)
        const at = prop === undefined ? undefined : written.get(prop)
        this.named.push({
          index,
          path: file,
          where,
          span: at?.span ?? span,
          ...(prop ? { prop } : {}),
          ...(scriptPaths.includes(file) ? { noun: "script file" } : noun),
          holdsFields: hasFields(block),
        })
      }
      const furtherOf = block.runbookFilesFrom
      if (furtherOf !== undefined)
        this.further.set(index, {
          name: (texts) => furtherOf(readable.props, texts),
          at: { index, where, span, ...noun },
          asked: 0,
          done: false,
        })
      for (const [prop, entry] of Object.entries(block.references)) {
        const named = entry === undefined ? undefined : namedBy(entry, known[prop])
        if (named === undefined) continue
        const alias = prop === credentialProp && !written.has(prop) ? credentialAlias : undefined
        const as = alias?.prop.name ?? prop
        const needsOneOf =
          typeof entry === "string" ? undefined : entry?.needsOneOf?.(readable.props)
        this.refer(index, as, named.capability, alias?.at ?? written.get(prop), named.ids, span, {
          needsOneOf,
        })
      }
    }
    const showWhen = this.showWhen(index, block, props, decodedShared, written, span)
    const scripts = readable === undefined ? [] : scriptSourcesOf(block, readable.props)
    if (scripts.length > 0) this.scriptBlocks.add(index)
    if (scripts.some((s) => s._tag === "File")) this.scriptReadsCopy = true
    const scriptProps = new Set(scripts.flatMap((s) => (s._tag === "Prop" ? [s.prop] : [])))
    this.scriptFiles.set(
      index,
      new Set(scripts.flatMap((s) => (s._tag === "File" ? [s.path] : []))),
    )
    const envAt = written.get("env")?.span
    if (envAt !== undefined) this.envAt.set(index, envAt)
    const suggestAt = written.get("suggestFrom")
    if (suggestAt !== undefined && takes(block, "suggestFrom")) this.suggestAt.set(index, suggestAt)
    if (ifClass(block, "task")?.writtenNames !== undefined) this.writtenAt.set(index, written)
    const ownRead =
      ifClass(block, "task")?.scripts !== undefined
        ? readable === undefined
          ? {}
          : withoutWrongScripts(block, readable, input)
        : input
    const unfilled = templatedProps(block, "boilerplate")
    const filled = templatedProps(block, "runbooks")
    const inputs = new Map<string, WrittenInput>()
    const templates: FilledTemplate[] = []
    const read = new Set<string>()
    for (const [prop, value] of [...Object.entries(ownRead), ...Object.entries(shared)]) {
      if (read.has(prop)) continue
      read.add(prop)
      const at = written.get(prop)?.span ?? (prop === childrenProp ? fence?.span : undefined)
      if (scriptProps.has(prop)) {
        if (typeof value === "string" && readsRepoFiles(value)) this.repoFilesIn.set(index, "")
        if (typeof value === "string" && value.includes("RUNBOOK_SOURCE_FILES"))
          this.scriptReadsCopy = true
        this.warnEach(
          "referenceInScript",
          firstReads(typeof value === "string" ? distinctReferences(scriptReferences(value)) : []),
          (reference) =>
            this.warn(
              "referenceInScript",
              referenceInScript(where, reference),
              at ?? span,
              where,
              prop,
            ),
        )
        continue
      }
      const shown = onlyShows(block, prop)
      const evaluated =
        prop === "env" ||
        classTakes(block).fillsEachProp ||
        filled.includes(prop) ||
        (shown && !unfilled.includes(prop))
      const { rest, parents } =
        prop === childrenProp && block.children.kind === "yaml"
          ? splitParents(value)
          : { rest: value, parents: [] }
      this.templateReads(index, prop, parents, at ?? span, true, evaluated)
      const reads = this.templateReads(index, prop, rest, at ?? span, shown, evaluated)
      if (!shown) {
        for (const path of reads) {
          const held = inputs.get(path)
          if (held === undefined || (held.filledIn === true && !evaluated))
            inputs.set(path, {
              path,
              prop,
              span: at ?? span,
              ...(evaluated ? { filledIn: true } : {}),
            })
        }
        if (evaluated)
          templates.push(
            ...strings(value).map((text) => ({
              text,
              mode: prop === "env" ? ("use" as const) : ("show" as const),
            })),
          )
      }
    }

    const envFromAt = written.get("envFrom")?.span
    if (envFromAt !== undefined) this.envFromAt.set(index, envFromAt)
    this.blocks[index] = {
      index,
      tag,
      block,
      ...(id ? { id: id.id, idAsWritten: id.asWritten } : {}),
      props: Result.isSuccess(props) ? props.success : undefined,
      ...(readable === undefined ? {} : { readable }),
      shared: decodedShared,
      inputs: [...inputs.values()],
      templates,
      ...(showWhen !== undefined ? { showWhen } : {}),
      span,
    }
    return [{ type: "block", index, children }]
  }

  private showWhen(
    from: number,
    block: AnyBlock,
    props: Result.Result<unknown, unknown>,
    shared: SharedProps,
    written: ReadonlyMap<string, Written>,
    fallback: Span,
  ): ShowCondition | undefined {
    const condition = showConditionOf(block, props, shared.showWhenBlock)
    if (condition === undefined) return undefined
    const [prop, at, asWritten] =
      condition._tag === "Result"
        ? [
            "showWhenBlock",
            written.get("showWhenBlock"),
            idsAsWritten(written.get("showWhenBlock")).get(condition.block),
          ]
        : namingProp(condition, written)
    this.references.push({
      from,
      ...(prop !== undefined ? { prop } : {}),
      target: condition.block,
      targetAsWritten: asWritten ?? condition.block,
      source:
        condition._tag === "Result"
          ? { _tag: "Prop", prop: "showWhenBlock", capability: "run" }
          : { _tag: "Output", key: condition.key, guarded: false },
      span: at?.span ?? fallback,
      shown: true,
      condition: true,
    })
    return condition
  }

  private unshownBlocks(
    node: MdxNode,
    kind: Exclude<AnyBlock["children"]["kind"], "markdown">,
    where: Where,
    index: number,
  ): void {
    const reads =
      kind === "yaml"
        ? "reads only the YAML inside it"
        : kind === "fence"
          ? "reads only the code fence inside it"
          : "shows nothing written inside it"
    for (const inner of blocksIn(node)) {
      const id = inner.attributes?.find((a) => a.type === "mdxJsxAttribute" && a.name === "id")
      const idValue = id === undefined ? undefined : attributeValue(id.value)
      const name =
        typeof idValue === "string" && Option.isSome(blockIdOf(idValue))
          ? `<${said(inner.name ?? "")} id="${said(idValue)}">`
          : `<${said(inner.name ?? "")}>`
      this.error(
        "badChildren",
        `<${where.tag}> ${reads}, so ${name} in it never appears or runs. Move it out of <${where.tag}>.`,
        spanOf(inner),
        { block: where, index },
      )
    }
  }

  private asWritten(node: MdxNode): Readonly<Record<string, unknown>> {
    const props: Record<string, unknown> = {}
    for (const attribute of node.attributes ?? []) {
      if (attribute.type !== "mdxJsxAttribute" || !attribute.name) continue
      if (this.refused.has(attribute)) continue
      const value = attributeValue(attribute.value)
      if (value !== undefined) props[attribute.name] = value
    }
    return props
  }

  private written(node: MdxNode, tag: string, index: number): Map<string, Written> {
    const written = new Map<string, Written>()
    for (const attribute of node.attributes ?? []) {
      if (attribute.type !== "mdxJsxAttribute" || !attribute.name) continue
      const value = attributeValue(attribute.value)
      const span = spanOf(attribute)
      if (this.refused.has(attribute) || value === undefined) {
        this.leftOut.set(index, new Set([...(this.leftOut.get(index) ?? []), attribute.name]))
      }
      if (this.refused.has(attribute)) continue
      if (value === undefined) {
        this.error(
          "badProp",
          `the \`${said(attribute.name)}\` prop of <${tag}> holds a regular expression or a bigint, which no block takes.`,
          span,
          { block: { tag }, prop: attribute.name, index },
        )
        continue
      }
      written.delete(attribute.name)
      written.set(attribute.name, { value, span })
    }
    return written
  }

  private id(
    written: ReadonlyMap<string, Written>,
    tag: string,
    block: AnyBlock,
    span: Span,
    index: number,
  ): { readonly id: BlockId; readonly asWritten: string } | undefined {
    const prop = written.get("id")
    if (prop !== undefined) {
      const id = blockIdOf(prop.value)
      if (Option.isSome(id) && typeof prop.value === "string") {
        const tooLong = nameTooLong(prop.value)
        if (tooLong !== undefined)
          this.error(
            "nameTooLong",
            `the id "${said(prop.value)}" of <${tag}> ${tooLong}.`,
            prop.span,
            { block: { tag, id: prop.value }, prop: "id" },
          )
        return { id: id.value, asWritten: prop.value }
      }
      this.error(
        "badProp",
        `the \`id\` of <${tag}> must be letters, digits, \`-\` and \`_\`, such as id="deploy".`,
        prop.span,
        {
          block: { tag },
          prop: "id",
          index,
          expected: "a block id",
          received: kindOf(prop.value),
        },
      )
      return undefined
    }
    if (needsId(block)) {
      this.error(
        "missingId",
        `<${tag}> needs an id, such as id="deploy", so other blocks and the runbook's tests can name it.`,
        span,
        { block: { tag }, prop: "id", index, expected: "a block id" },
      )
    }
    return undefined
  }

  private longOutputs(
    block: AnyBlock,
    props: unknown,
    written: ReadonlyMap<string, Written>,
    span: Span,
    where: Where,
  ): void {
    const prop = block.outputsProp?.(props)
    for (const name of Object.keys(outputDeclsOf(block, props))) {
      const tooLong = nameTooLong(name)
      if (tooLong === undefined) continue
      this.error(
        "nameTooLong",
        `the name of the output "${said(name)}" of <${where.tag}> ${tooLong}.`,
        (prop === undefined ? undefined : written.get(prop)?.span) ?? span,
        { block: where, ...(prop === undefined ? {} : { prop }) },
      )
    }
  }

  private yamlChildren(
    node: MdxNode,
    block: AnyBlock,
    prop: string,
    input: Record<string, unknown>,
    where: Where,
    index: number,
  ): boolean {
    const fence = (node.children ?? []).find(
      (child) => child.type === "code" && (child.lang === "yaml" || child.lang === "yml"),
    )
    if (fence === undefined || typeof fence.value !== "string") return true
    const {
      doc,
      lines,
      problems: [problem],
    } = parseYaml(fence.value)
    if (problem) {
      const { start } = spanOf(fence)
      this.error(
        "badChildren",
        `The YAML in <${where.tag}> isn't valid: ${problem.reason}.`,
        pointSpan(start.line + problem.line, start.column - 1 + problem.column),
        {
          block: where,
          prop,
          index,
        },
      )
      return false
    }
    const data = Result.flatMap(keepWholeNumbers(doc), () => yamlData(doc))
    if (Result.isFailure(data)) {
      this.error(
        "badChildren",
        `The YAML in <${where.tag}> isn't valid: ${data.failure.message}`,
        lineSpan(spanOf(fence).start.line + lineIn(fence.value, data.failure.offset)),
        { block: where, prop, index },
      )
      return false
    }
    input[prop] = data.success
    const start = spanOf(fence).start
    this.yamlRead.set(index, { doc, lines, start })
    if (hasFields(block))
      for (const { path, message } of longFieldNames(data.success)) {
        const { line, col } = lines.linePos(nodeAt(doc.contents, path)?.range?.[0] ?? 0)
        this.error(
          "nameTooLong",
          `The YAML in <${where.tag}> isn't valid: ${message} (at ${path.map(String).join(".")}).`,
          pointSpan(start.line + line, start.column - 1 + col),
          { block: where, prop },
        )
      }
    return true
  }

  private credentialAlias(
    { prop: { name, scope }, at: alias }: WrittenTaskProp,
    prop: string,
    input: Record<string, unknown>,
    where: Where,
    index: number,
  ): void {
    if (typeof alias.value !== "string" || Option.isNone(blockIdOf(alias.value))) {
      this.error(
        "badProp",
        `\`${name}\` must be a block id, such as ${prop}="${scope}".`,
        alias.span,
        {
          block: where,
          prop: name,
          index,
          expected: "a block id",
          received: kindOf(alias.value),
        },
      )
      return
    }
    input[prop] = alias.value
    const shown = said(alias.value)
    this.warn(
      "deprecatedProp",
      `\`${name}\` still works as \`${prop}\`, its generic name: ${prop}="${shown}" names the same block.`,
      alias.span,
      where,
      name,
    )
  }

  private refer(
    from: number,
    prop: string,
    capability: Capability,
    at: Written | undefined,
    value: ReferenceValue,
    fallback: Span,
    more: Pick<WrittenReference, "scope" | "shown" | "needsOneOf"> = {},
  ): void {
    const targets = typeof value === "string" ? [value] : value
    const asWritten = idsAsWritten(at)
    for (const target of targets) {
      this.references.push({
        from,
        prop,
        target,
        targetAsWritten: asWritten.get(target) ?? target,
        source: { _tag: "Prop", prop, capability },
        span: at?.span ?? fallback,
        ...more,
      })
    }
  }

  private templateReads(
    from: number,
    prop: string,
    value: unknown,
    span: Span,
    shown: boolean,
    evaluated: boolean,
  ): ReadonlyArray<string> {
    const texts = strings(value)
    const found: ReadonlyArray<TemplateReference> = evaluated
      ? texts.flatMap((text) =>
          mentionsIn(templateOf(text, SHOWN_POLICY)).map(({ reference }) =>
            reference._tag === "Input"
              ? { _tag: "Input", path: reference.path.join("."), span }
              : {
                  _tag: "Output",
                  block: reference.block,
                  blockAsWritten: reference.blockAsWritten,
                  key: reference.key,
                  guarded: false,
                  span,
                },
          ),
        )
      : texts.flatMap((text) => templateReferences(text))
    for (const reference of distinctOutputs(found)) {
      this.references.push({
        from,
        prop,
        target: reference.block,
        targetAsWritten: reference.blockAsWritten,
        source: { _tag: "Output", key: reference.key, guarded: reference.guarded },
        span,
        ...(shown ? { shown } : {}),
        ...(evaluated && !shown ? { filledIn: true as const } : {}),
      })
    }
    return found.flatMap((reference) => (reference._tag === "Input" ? [reference.path] : []))
  }

  private withNestedForm(
    index: number,
    block: AnyBlock,
    children: ReadonlyArray<TreeNode>,
    shared: SharedProps,
  ): SharedProps {
    if (ifClass(block, "task") === undefined) return shared
    if (block.children.kind === "markdown" && block.children.ownForm === false) return shared
    const form = this.firstForm(children)
    if (form === undefined) return shared
    this.blocks[form.index] = { ...form, nestedIn: index }
    if (form.id === undefined) return shared
    const named = shared.inputsId ?? []
    if (!named.includes(form.id))
      this.references.push({
        from: index,
        prop: "inputsId",
        target: form.id,
        targetAsWritten: form.idAsWritten ?? form.id,
        source: { _tag: "Prop", prop: "inputsId", capability: "values" },
        span: form.span,
      })
    return { ...shared, inputsId: [...named.filter((id) => id !== form.id), form.id] }
  }

  private firstForm(nodes: ReadonlyArray<TreeNode>): Walked | undefined {
    for (const node of nodes) {
      if (node.type !== "block") {
        const found = this.firstForm(node.children ?? [])
        if (found !== undefined) return found
        continue
      }
      const nested = typeof node["index"] === "number" ? this.blocks[node["index"]] : undefined
      if (nested !== undefined && provides(nested.block, "values")) return nested
    }
    return undefined
  }

  private decodeShared(
    index: number,
    shared: Record<string, PropValue>,
    aliases: ReadonlyArray<WrittenTaskProp>,
    written: ReadonlyMap<string, Written>,
    span: Span,
    where: { readonly tag: string; readonly id?: string },
    own: ReadonlySet<string> | undefined,
    moved: boolean,
  ): SharedProps {
    // Each by itself, so one wrong prop leaves the others to be read and checked.
    let decoded: SharedProps = {}
    const wrong = new Set<string>()
    for (const [key, value] of Object.entries(shared)) {
      const alone = Schema.decodeUnknownResult(SharedProps)({ [key]: value })
      if (Result.isSuccess(alone)) decoded = { ...decoded, ...alone.success }
      else {
        wrong.add(key)
        this.badProps(index, alone.failure.issue, written, span, where, NO_CHILDREN, undefined, own)
      }
    }
    this.wrongShared.set(index, wrong)
    const listed = decoded.envFrom ?? []
    const ids = {
      inputsId: decoded.inputsId,
      dependsOn: decoded.dependsOn,
      envFrom: decoded.envFrom?.map((entry) => entry.id),
    }
    for (const [key, capability] of SHARED_REFERENCES) {
      const value = ids[key]
      if (value !== undefined) this.refer(index, key, capability, written.get(key), value, span)
    }
    const first = new Map(listed.map((entry) => [entry.id, entry] as const).reverse())
    const envFrom = listed.filter((entry) => first.get(entry.id) === entry)
    const repeated = [
      ...new Set(listed.filter((entry) => first.get(entry.id) !== entry).map(({ id }) => id)),
    ]
    const asWritten = new Map(idsAsWritten(written.get("envFrom")))
    if (repeated.length > 0) {
      this.error(
        "badProp",
        `\`envFrom\` names ${repeatedIds(repeated, asWritten)} more than once. Name each block once, in the order the run reads them: a later one's variables override an earlier one's.`,
        written.get("envFrom")?.span ?? span,
        { block: where, prop: "envFrom", index, expected: "each block id once" },
      )
    }
    const read: WrittenTaskProp[] = []
    for (const alias of aliases) {
      const { name: key, newer, scope } = alias.prop
      const prop = alias.at
      const named = prop.value
      const id = typeof named === "string" ? blockIdOf(named) : Option.none<BlockId>()
      if (typeof named !== "string" || Option.isNone(id)) {
        const example = `${newer ?? key}="${scope}"`
        this.error("badProp", `\`${key}\` must be a block id, such as ${example}.`, prop.span, {
          block: where,
          prop: key,
          index,
          expected: "a block id",
          received: kindOf(prop.value),
        })
        continue
      }
      read.push(alias)
      if (!asWritten.has(id.value)) asWritten.set(id.value, named)
      const already = envFrom.some((entry) => entry.id === id.value)
      if (!already) envFrom.push({ id: id.value })
      this.refer(index, key, "env", prop, id.value, span, {
        scope,
        ...(already ? { shown: true } : {}),
      })
    }
    if (moved) return envFrom.length > 0 ? { ...decoded, envFrom } : decoded
    const replacement = `envFrom={[${envFrom.map(({ id, needs }) => entryText(`"${said(asWritten.get(id) ?? id)}"`, cutNames(needs))).join(", ")}]}`
    const replaced = [
      ...(decoded.envFrom === undefined ? [] : ["envFrom"]),
      ...read.map(({ prop }) => prop.name),
    ].map((key) => `\`${key}\``)
    const inPlaceOf = replaced.length > 1 ? `, in place of ${andList(replaced)},` : ""
    for (const {
      prop: { name: key, newer },
      at: prop,
    } of wrong.has("envFrom") ? [] : read) {
      const works =
        newer !== undefined
          ? `\`${key}\` still works as \`${newer}\`, its generic name, and \`envFrom\` replaces both`
          : `\`${key}\` still works, and \`envFrom\` replaces it`
      this.warn(
        "deprecatedProp",
        `${works}: ${replacement}${inPlaceOf} passes the same variables.`,
        prop.span,
        where,
        key,
      )
    }
    return envFrom.length > 0 ? { ...decoded, envFrom } : decoded
  }

  private badProps(
    index: number,
    issue: SchemaIssue.Issue,
    written: ReadonlyMap<string, Written>,
    fallback: Span,
    where: { readonly tag: string; readonly id?: string },
    children: AnyBlock["children"],
    fence: { readonly span: Span } | undefined,
    skip: ReadonlySet<string> = new Set(),
    resolved?: Resolved,
  ): void {
    const childrenProp =
      children.kind === "yaml" || children.kind === "fence" ? children.prop : undefined
    const byProp = new Map<string, string[]>()
    const yaml = this.yamlRead.get(index)
    for (const { message: words, path = [] } of formatIssue(issue).issues) {
      const message = markedOneLine(words)
      const keys = path.map((segment) =>
        Predicate.hasProperty(segment, "key") ? segment.key : segment,
      )
      const [head, ...rest] = keys.map(String)
      const prop = head ?? ""
      const at = rest.length > 0 ? ` (at ${rest.map(said).join(".")})` : ""
      if (prop === childrenProp && yaml !== undefined && !skip.has(prop)) {
        const offset = nodeAt(yaml.doc.contents, keys.slice(1))?.range?.[0] ?? 0
        const { line, col } = yaml.lines.linePos(offset)
        this.error(
          "badChildren",
          `The YAML in <${where.tag}> isn't valid: ${message}${at}.`,
          pointSpan(yaml.start.line + line, yaml.start.column - 1 + col),
          { block: where, index, prop },
        )
        continue
      }
      byProp.set(prop, [...(byProp.get(prop) ?? []), `${message}${at}`])
    }
    for (const [prop, messages] of byProp) {
      if (skip.has(prop)) continue
      if (resolved !== undefined && Object.hasOwn(resolved.locked, prop)) {
        const of = resolved.block.name
        this.error(
          "badProp",
          `<${where.tag}> sets \`${prop}\` itself, to a value <${of}> refuses: ${messages.join("; ")}. The fault is in how Runbooks defines <${where.tag}>, not in this runbook: use <${of}> and set \`${prop}\` yourself.`,
          fallback,
          { block: where, index, prop, ...receivedOf(resolved.locked[prop]) },
        )
        continue
      }
      const value = prop === childrenProp ? undefined : written.get(prop)
      const missing = value === undefined && messages.every((m) => m === "Missing key")
      const code: BlockErrorCode = prop === childrenProp ? "badChildren" : "badProp"
      const message =
        prop !== childrenProp
          ? missing
            ? `<${where.tag}> needs the \`${prop}\` prop.`
            : `the \`${prop}\` prop of <${where.tag}>: ${messages.join("; ")}`
          : children.kind === "fence"
            ? fence === undefined
              ? `<${where.tag}> needs its \`${prop}\`, in a code fence inside it.`
              : `The code fence in <${where.tag}> isn't valid: ${messages.join("; ")}.`
            : missing
              ? `<${where.tag}> needs its YAML, in a \`\`\`yaml code fence inside it.`
              : `<${where.tag}> has no YAML inside it: ${messages.join("; ")}.`
      const at = prop === childrenProp && fence !== undefined ? fence.span : value?.span
      const capability =
        value === undefined && resolved !== undefined
          ? referenceCapabilities(resolved.block).find(([name]) => name === prop)?.[1]
          : undefined
      this.error(code, message, at ?? fallback, {
        block: where,
        index,
        ...(prop !== "" ? { prop } : {}),
        ...(value !== undefined ? receivedOf(value.value) : {}),
        ...(capability === undefined
          ? {}
          : { suggestion: () => this.onlyProvider(capability, index, prop) }),
      })
    }
  }

  private onlyProvider(capability: Capability, except: number, prop: string): string | undefined {
    const [only, ...more] = this.suggested(capability, except)
    return more.length === 0 ? idSuggestion(prop, only?.idAsWritten) : undefined
  }

  private suggested(capability: Capability, except: number): ReadonlyArray<Walked> {
    const providers = this.blocks.flatMap((walked) =>
      walked !== undefined && walked.index !== except && provides(walked.block, capability)
        ? [walked]
        : [],
    )
    if (capability !== "repository") return providers
    const listed = providers.filter(
      ({ block, readable }) =>
        readable === undefined ||
        ifClass(block, "task")?.repository?.listed?.(readable.props) !== false,
    )
    return listed.length > 0 ? listed : providers
  }

  private propNaming(
    block: AnyBlock,
    written: ReadonlyMap<string, Written>,
    value: PropValue,
    except: number,
  ): readonly [prop: string, suggestion: string] | undefined {
    const id = typeof value === "string" ? blockIdOf(value) : Option.none<BlockId>()
    const named = Option.isSome(id)
      ? this.blocks.find((walked) => walked?.id === id.value && walked.index !== except)
      : undefined
    if (named === undefined) return undefined
    const props = referenceCapabilities(block).filter(([prop, capability]) => {
      if (written.has(prop) || !provides(named.block, capability)) return false
      if (capability !== "repository" || !wantsPageRepository(block)) return true
      const [first, ...others] = this.suggested(capability, except)
      return first === named && others.length === 0
    })
    const [only, ...more] = props
    if (only === undefined || more.length > 0) return undefined
    const suggestion = idSuggestion(only[0], named.idAsWritten)
    return suggestion === undefined ? undefined : [only[0], suggestion]
  }

  private duplicateIds(): void {
    const first = new Map<BlockId, Walked>()
    for (const node of this.blocks) {
      if (node?.id === undefined) continue
      const earlier = first.get(node.id)
      if (earlier === undefined) {
        first.set(node.id, node)
        continue
      }
      const line = earlier.span.start.line
      const same = earlier.idAsWritten === node.idAsWritten
      this.error(
        "duplicateId",
        same
          ? `<${earlier.tag}> on line ${line} already has the id "${said(node.idAsWritten ?? "")}". Each block needs its own id.`
          : `"${said(node.idAsWritten ?? "")}" is the same id as "${said(earlier.idAsWritten ?? "")}" on line ${line}: a hyphen and an underscore are the same in an id. Each block needs its own id.`,
        node.span,
        {
          block: { tag: node.tag, ...(node.idAsWritten ? { id: node.idAsWritten } : {}) },
          prop: "id",
          index: node.index,
        },
      )
    }
  }
}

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

function withoutWrongProps(
  block: AnyBlock,
  input: Readonly<Record<string, unknown>>,
  issue: SchemaIssue.Issue,
): ReadableProps | undefined {
  const wrong = new Set(
    formatIssue(issue).issues.map(({ path: [head] = [] }) =>
      String(Predicate.hasProperty(head, "key") ? head.key : (head ?? "")),
    ),
  )
  const kept = Object.fromEntries(Object.entries(input).filter(([prop]) => !wrong.has(prop)))
  const read = Schema.decodeUnknownResult(withoutCrossChecks(block.props))(kept)
  return Result.isSuccess(read) ? { props: read.success, without: wrong } : undefined
}

function withoutWrongScripts(
  block: AnyBlock,
  { props, without }: ReadableProps,
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const known = props as Readonly<Record<string, unknown>>
  // A left-out prop is a script if the block names it one once it holds a string.
  const isScript = (prop: string): boolean =>
    scriptSourcesOf(block, { ...known, [prop]: "" }).some(
      (s) => s._tag === "Prop" && s.prop === prop,
    )
  return Object.fromEntries(
    Object.entries(input).filter(([prop]) => !without.has(prop) || !isScript(prop)),
  )
}

/**
 * What a block's checks say of its props with one added that they don't say without it.
 * Undefined where its cross checks can't run.
 */
function refusalsOfAdding(
  props: AnyBlock["props"],
  input: Readonly<Record<string, unknown>>,
  name: string,
  value: unknown,
): ReadonlyArray<string> | undefined {
  const added = { ...input, [name]: value }
  const fields = withoutCrossChecks(props)
  if (fields !== props && Result.isFailure(Schema.decodeUnknownResult(fields)(added)))
    return undefined
  const problems = (candidate: unknown): ReadonlyArray<string> => {
    const read = Schema.decodeUnknownResult(props)(candidate, { errors: "all" })
    return Result.isFailure(read)
      ? formatIssue(read.failure.issue).issues.map(({ message }) => message)
      : []
  }
  const before = new Set(problems(input))
  return problems(added).filter((problem) => !before.has(problem))
}

const withoutCrossChecks = (props: AnyBlock["props"]): AnyBlock["props"] => {
  const { ast } = props
  return SchemaAST.isObjects(ast) && ast.checks !== undefined
    ? Schema.make(
        new SchemaAST.Objects(
          ast.propertySignatures,
          ast.indexSignatures,
          ast.annotations,
          undefined,
          ast.encoding,
          ast.context,
          ast.encodingChecks,
        ),
      )
    : props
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

const textsByPath = (files: ReadonlyArray<FileText>): RunbookTexts =>
  new Map(files.map((file) => [file.path, file.text]))

const isBlockTag = (name: string): boolean => /^[A-Z]/.test(name) && !/[.:-]/.test(name)

function blocksIn(node: MdxNode): MdxNode[] {
  return (node.children ?? []).flatMap((child) =>
    isBlockElement(child) ? [child] : blocksIn(child),
  )
}

const NO_CHILDREN: AnyBlock["children"] = { kind: "none" }

const isBlockElement = (node: MdxNode): boolean =>
  (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") &&
  typeof node.name === "string" &&
  isBlockTag(node.name)

const scriptPathsOf = (block: AnyBlock, props: unknown): ReadonlyArray<RunbookPath> =>
  scriptSourcesOf(block, props).flatMap((source) => (source._tag === "File" ? [source.path] : []))

const blockFiles = (block: AnyBlock, props: unknown): ReadonlyArray<RunbookPath> => [
  ...new Set([...(block.runbookFiles?.(props) ?? []), ...scriptPathsOf(block, props)]),
]

/** Of the props written with a file's path, the one the block takes it from: another text there changes the files it names. */
function propNamingFile(
  block: AnyBlock,
  props: unknown,
  written: ReadonlyMap<string, Written>,
  file: RunbookPath,
): string | undefined {
  const holding = [...written].flatMap(([name, { value }]) => (value === file ? [name] : []))
  if (holding.length < 2) return holding[0]
  const files = JSON.stringify(blockFiles(block, props))
  const changes = (name: string): boolean =>
    JSON.stringify(blockFiles(block, { ...(props as object), [name]: `${file}_` })) !== files
  return holding.find(changes) ?? holding[0]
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

const referenceInScript = (where: Where, { shown, whole, entry }: ScriptReference): string =>
  `${blockName({ tag: where.tag, ...(where.id === undefined ? {} : { idAsWritten: where.id }) })}'s script ${whole ? `reads \`${shown}\` in a \`{{ }}\`` : `holds \`${shown}\``}, which reaches it as that text: Runbooks fills in no \`{{ }}\` in a script. Pass ${whole ? "each value it reads" : "the value"} in \`env\`${
    entry === undefined
      ? ", and read its variable in the script. A name in it is too long to show the entry."
      : `, as env={{ ${entry.variable}: "${entry.value}" }}, and read the variable ${entry.variable} in the script.`
  }`

function lastFence(node: MdxNode): { readonly value: string; readonly span: Span } | undefined {
  let last: { readonly value: string; readonly span: Span } | undefined
  for (const child of node.children ?? []) {
    if (child.type === "code" && typeof child.value === "string")
      last = { value: child.value, span: spanOf(child) }
    else if (!isBlockElement(child)) last = lastFence(child) ?? last
  }
  return last
}

const isReferenceValue = (value: unknown): value is ReferenceValue =>
  typeof value === "string" ||
  (Array.isArray(value) && value.every((entry) => typeof entry === "string"))

function namedBy(
  entry: Capability | NestedReference<unknown>,
  value: unknown,
): { readonly capability: Capability; readonly ids: ReferenceValue } | undefined {
  if (value === undefined) return undefined
  if (typeof entry !== "string") return { capability: entry.capability, ids: entry.ids(value) }
  return isReferenceValue(value) ? { capability: entry, ids: value } : undefined
}

const placeOf = (prop: string, span: Span): string =>
  `${prop} ${span.start.line}:${span.start.column}`

const reachOf = (block: AnyBlock): Reach<any> | undefined => ifClass(block, "credential")?.reach

/** A replacement that would take a message this far isn't printed: a cut one can't be pasted. */
const MAX_MOVED_MESSAGE = 2_000

const UNSEEN = new RegExp(ONE_LINE_CHARACTER.source, "gu")

const escaped = (character: string): string =>
  character
    .split("")
    .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("")

/** A JavaScript string that reads back as the text, with each character a reader doesn't see as its escape. */
const literalOf = (text: string): string => JSON.stringify(text).replace(UNSEEN, escaped)

/** An entry of an `envFrom` to write, from its id as it is quoted there. */
const entryText = (id: string, needs: EnvFromEntry["needs"]): string =>
  needs === undefined
    ? id
    : `{ id: ${id}, ${said(needs.list)}: [${needs.names.map(literalOf).join(", ")}] }`

/** The names a warning quotes, cut as a message cuts the author's words. */
const cutNames = (needs: EnvFromEntry["needs"]): EnvFromEntry["needs"] => {
  if (needs === undefined) return undefined
  const names = needs.names
    .slice(0, MAX_REACH_ROLES)
    .map((name) =>
      name.length <= MAX_REACH_ROLE_NAME ? name : `${cutText(name, MAX_REACH_ROLE_NAME)}…`,
    )
  return { list: needs.list, names: needs.names.length > names.length ? [...names, "…"] : names }
}

const andList = (items: ReadonlyArray<string>): string =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "")

function idTexts(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) return value.flatMap(idTexts)
  return Predicate.hasProperty(value, "id") && typeof value.id === "string"
    ? [value.id]
    : strings(value)
}

const MAX_LISTED_IDS = 10

function repeatedIds(ids: ReadonlyArray<BlockId>, asWritten: ReadonlyMap<BlockId, string>): string {
  const shown = ids.slice(0, MAX_LISTED_IDS).map((id) => `"${said(asWritten.get(id) ?? id)}"`)
  const others = ids.length - shown.length
  return andList(others > 0 ? [...shown, `${others} others`] : shown)
}

function idsAsWritten(at: Written | undefined): ReadonlyMap<BlockId, string> {
  const asWritten = new Map<BlockId, string>()
  for (const text of at === undefined ? [] : idTexts(at.value)) {
    const id = Option.getOrUndefined(blockIdOf(text))
    if (id !== undefined && !asWritten.has(id)) asWritten.set(id, text)
  }
  return asWritten
}

function namingProp(
  condition: Extract<ShowCondition, { readonly _tag: "Output" }>,
  written: ReadonlyMap<string, Written>,
): readonly [string | undefined, Written | undefined, string | undefined] {
  const props = [...written].filter(([prop]) => prop !== "id")
  const naming = (pattern: RegExp, holds: (match: RegExpMatchArray) => boolean) => {
    for (const [prop, at] of props)
      for (const text of strings(at.value))
        for (const match of text.matchAll(pattern))
          if (Option.getOrUndefined(blockIdOf(match[1]!)) === condition.block && holds(match))
            return [prop, at, match[1]] as const
    return undefined
  }
  // A pattern that needs the `.` would retry each start in a long word, in props read before trust.
  return (
    naming(/([A-Za-z0-9_-]+)(?:\.(\w+))?/g, (match) => match[2] === condition.key) ??
    naming(/([A-Za-z0-9_-]+)/g, () => true) ?? [undefined, undefined, undefined]
  )
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (Predicate.isObjectOrArray(value)) return Object.values(value).flatMap(strings)
  return []
}

function keyOffset(doc: Document, name: string): number {
  if (!isMap(doc.contents)) return 0
  const pair = doc.contents.items.find(({ key }) => isScalar(key) && key.value === name)
  return isScalar(pair?.key) ? (pair.key.range?.[0] ?? 0) : 0
}

function tooSlow(of: TooSlow["of"]): { readonly message: string; readonly expected: string } {
  const most = (limit: number) => limit.toLocaleString("en-US")
  switch (of) {
    case "expressions":
      return {
        message: "Move the values of the `{...}` expressions up to here into a file a block names.",
        expected: "expressions that take under half a second to read, between them",
      }
    case "listItems":
      return {
        message: `Split the runbook: it may hold at most ${most(MAX_LIST_ITEMS)} list items.`,
        expected: `at most ${most(MAX_LIST_ITEMS)} list items, as more take too long to read`,
      }
    case "marks":
      return {
        message: `Split the runbook: it may hold at most ${most(MAX_INLINE_MARKS)} link, emphasis and table characters.`,
        expected: `at most ${most(MAX_INLINE_MARKS)} of the characters \`[\`, \`*\`, \`~\`, \`|\` and \`_\` (an \`_\` inside a word and fenced code are not counted), as more take too long to read`,
      }
    default: {
      const unhandled: never = of
      throw bugInRunbooksError(`no tooSlow message for ${String(unhandled)}`)
    }
  }
}

const LINE_ONE: Span = { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } }

function lineSpan(line: number): Span {
  return { start: { line, column: 1 }, end: { line: line + 1, column: 1 } }
}

function* fileReferences(
  named: string,
  relative: string,
  text: string,
): Generator<TemplateReference> {
  const name = relative === named ? "" : relative.slice(named.length + 1)
  for (const reference of referencesIn(name)) yield { ...reference, span: LINE_ONE }
  yield* referencesIn(text)
}

export function namedFileLocation(runbook: string, relative: string): string {
  return posix.join(posix.dirname(runbook), relative)
}

export function pointSpan(line: number, column: number): Span {
  return { start: { line, column }, end: { line: line + 1, column: 1 } }
}

function topLevelOf(root: MdxNode): ReadonlySet<MdxNode> {
  const top = new Set<MdxNode>()
  const add = (nodes: ReadonlyArray<MdxNode>): void => {
    for (const node of nodes) {
      if (node.type === "mdxJsxFlowElement" && !node.name) add(node.children ?? [])
      else top.add(node)
    }
  }
  add(root.children ?? [])
  return top
}

function propKeys(schema: Schema.Top): ReadonlySet<string> | undefined {
  const keys = new Set<string>()
  const collect = (ast: SchemaAST.AST): boolean => {
    if (ast._tag === "Objects") {
      for (const signature of ast.propertySignatures) keys.add(String(signature.name))
      return ast.indexSignatures.length === 0
    }
    if (ast._tag === "Union") return ast.types.every(collect)
    return false
  }
  return collect(SchemaAST.toEncoded(schema.ast)) ? keys : undefined
}

const receivedOf = (value: unknown): { readonly received?: string } =>
  Predicate.isObject(value) ? {} : { received: kindOf(value) }

function kindOf(value: unknown): string {
  if (typeof value === "string") return "text"
  if (typeof value === "number") return "a number"
  if (typeof value === "boolean" || value === null) return String(value)
  if (Array.isArray(value)) return "a list"
  return Predicate.isObject(value) ? "an object" : typeof value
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

const whereOf = (walked: Walked): Where => ({
  tag: walked.tag,
  ...(walked.idAsWritten === undefined ? {} : { id: walked.idAsWritten }),
})

const outsideRunbook = (why: string, instead: string, where = ""): string =>
  `${why}. A block may use only the files that are in the runbook's folder when it opens, the ones a person trusts. Copy it into the runbook's folder, and ${instead}${where}.`

const inRepository = (from: Walked, instead: string): string =>
  outsideRunbook(`which is in the repository ${blockName(from)} makes`, instead)

// These run before trust on any script, so each takes linear time: no run of spaces or lines is
// read again from each place in it.
const COMMENT_LINES = /^[ \t]*#.*$/gm
const REPO_FILES_READ = /\$(?:REPO_FILES\b|\{#?REPO_FILES\b)/
const REPO_FILES_HANDLED = /\$(?<!-z[ \t]+"?\$)\{REPO_FILES:?[-=+]|(?:^|[\s;&|(])REPO_FILES=/m

function readsRepoFiles(script: string): boolean {
  const code = script.replace(COMMENT_LINES, "")
  return REPO_FILES_READ.test(code) && !REPO_FILES_HANDLED.test(code)
}
