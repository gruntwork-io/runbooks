/**
 * `parseRunbook`: a runbook's source to a typed document, or every
 * configuration error in it, each with its file, line and block. Nothing in
 * the runbook is evaluated. Every client calls it, so every client refuses the
 * same runbooks with the same messages.
 */
import { createHash } from "node:crypto"
import { posix } from "node:path"
import { Cause, Effect, Exit, Option, Result, Schema, SchemaAST, SchemaIssue } from "effect"
import { type Document, isMap, isScalar, type LineCounter } from "yaml"
import { PatternScope, withPatternScope } from "../domain/boilerplate/goRegex.ts"
import { nodeAt, parseYaml, yamlData } from "./yamlData.ts"
import {
  BlockId,
  type Capability,
  type NestedReference,
  type ReferenceValue,
  type RunbookFile,
  type RunbookPath,
  type RunbookTexts,
  roleKey,
  type ShowCondition,
} from "@runbooks/blocks-core/contract"
import {
  type AnyBlock,
  blocksOf,
  lookupOf,
  type Registry,
  type Resolved,
  resolveTag,
  rolesPropOf,
  shownPropsOf,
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
  type FrontMatter,
  type NodeFields,
  type WrittenInput,
  type ParseResult,
  SharedProps,
} from "./document.ts"
import { ContentHash } from "./contentHash.ts"
import { envNameProblem } from "./envName.ts"
import { type FoundError, FoundErrors } from "./foundErrors.ts"
import type { TreeNode } from "./tree.ts"
import {
  type FileFact,
  type FileText,
  type NotText,
  RUNBOOK_FILE_LIMITS,
  type RunbookFileLimit,
} from "./files.ts"
import {
  blockName,
  type GraphBlock,
  provides,
  referenceGraph,
  type WrittenReference,
} from "./graph.ts"
import { said } from "../domain/boilerplate/said.ts"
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
import { saidBlock, saidPath } from "../domain/boilerplate/said.ts"
import { nearest } from "./nearest.ts"
import { REQUIREMENT_KEY, versionProblem } from "./runbooksVersion.ts"
import {
  distinctOutputs,
  referencesIn,
  rootReads,
  type TemplateReference,
  templateReferences,
} from "./templateReferences.ts"

export interface ParseOptions {
  /** The runbook file, as every location names it. */
  readonly file: string
  /** This app's version, checked against the front matter's `runbooks:`. */
  readonly appVersion: string
}

/**
 * The document `source` parses to with `registry`'s blocks, or every
 * configuration error in it. `files` holds what is at each path a block
 * names, as `loadRunbook` reads it. A path missing from it is a `badFile`
 * error, so a document's hash never leaves out a file a block uses.
 *
 * A runbook whose front matter needs another version of Runbooks gets only
 * that error: its other problems are likely the blocks a later version added.
 */
export function parseRunbook(
  source: string,
  registry: Registry,
  options: ParseOptions,
  files: ReadonlyMap<RunbookPath, FileFact> = new Map(),
): ParseResult {
  return startParse(source, registry, options).finish(files)
}

/** A parse in steps, for a caller that reads the files the blocks name in between. */
export interface StartedParse {
  /** Each path a block names, once, relative to the runbook's folder. */
  readonly files: ReadonlyArray<RunbookPath>
  /**
   * The further paths the files read so far say their blocks read
   * (`runbookFilesFrom`), each once, that `files` doesn't hold yet: none
   * once the blocks name nothing new. The caller reads them and asks again.
   */
  readonly more: (files: ReadonlyMap<RunbookPath, FileFact>) => ReadonlyArray<RunbookPath>
  readonly finish: (files: ReadonlyMap<RunbookPath, FileFact>) => ParseResult
}

export function startParse(
  source: string,
  registry: Registry,
  options: ParseOptions,
): StartedParse {
  const parse = new Parse(source, registry, options)
  // The blocks read their forms as the parse decodes their props, names their
  // files and lists their ignored settings: each step reads patterns through
  // the document's scope.
  const { patterns } = parse
  const files = withPatternScope(patterns, () => parse.start())
  return {
    files,
    more: (facts) => withPatternScope(patterns, () => parse.more(facts).unread),
    finish: (facts) => withPatternScope(patterns, () => parse.finish(facts)),
  }
}

/** How many times the parser asks a block for further files (`runbookFilesFrom`), at most. */
const FURTHER_ROUNDS = 16

/**
 * The props named `<cloud>AuthId` that `envFrom` replaces, each with the
 * scope of the credential block it names (`CredentialBlock.scope`). On a
 * block that takes `envFrom` and has no prop of that name, each is read as
 * one more `envFrom` source, after `envFrom`'s own, with a warning. Today's
 * app gave a run only each one's own variables, from whatever block it named,
 * so one that names a block of another kind is a configuration error: as a
 * source, it would give the run all of that block's. `githubAuthId`, the old
 * name of `gitAuthId`, has its scope.
 */
const ENV_FROM_ALIASES: ReadonlyMap<string, string> = new Map([
  ["awsAuthId", "aws"],
  ["googleAuthId", "google"],
  ["azureAuthId", "azure"],
  ["githubAuthId", "git"],
  ["gitAuthId", "git"],
])

/**
 * The old name of `gitAuthId`, read as `gitAuthId` wherever that is read,
 * with a warning: as the block's own `git-credential` prop on a block that
 * has one, else as an `envFrom` source. A block that has both is a
 * configuration error.
 */
const GIT_AUTH_ID_ALIAS = "githubAuthId"
const GIT_AUTH_ID = "gitAuthId"

type SharedKey = keyof typeof SharedProps.fields
const SHARED_KEYS: ReadonlySet<string> = new Set(Object.keys(SharedProps.fields))
const isShared = (key: string): key is SharedKey => SHARED_KEYS.has(key)

/**
 * The shared props a block shows, not gives to its run. An empty value in
 * one is empty text, so an input it reads holds nothing.
 */
export const SHOWN_SHARED_PROPS: ReadonlySet<string> = new Set([
  "title",
  "description",
] satisfies ReadonlyArray<SharedKey>)

/**
 * Whether nothing waits for what `prop` of `block` reads, and a change to
 * it starts the block over for no one: it only shows it, one of its own or
 * a shared one (every prop of a display block, a `title` or `description`
 * of any block, and the props it shows, `ShownProps`), or the engine reads
 * it apart, as a credential block's roles (`rolesPropOf`), each waiting for
 * what its own id reads. What such a prop reads is checked all the same
 * (`Edge`).
 */
export const onlyShows = (block: AnyBlock, prop: string): boolean =>
  block.class === "display" ||
  SHOWN_SHARED_PROPS.has(prop) ||
  shownPropsOf(block).includes(prop) ||
  rolesPropOf(block) === prop

/** The shared props that name other blocks, each with the capability its targets must provide. */
const SHARED_REFERENCES = [
  ["inputsId", "values"],
  ["dependsOn", "run"],
  ["envFrom", "env"],
] as const satisfies ReadonlyArray<readonly [SharedKey, Capability]>

/**
 * Whether `block` takes the shared prop `key`: it depends on its class and
 * its effects. Every block's `title` names it to an agent (`BlockSummary`);
 * a `description` shows under a block's header, and a display block draws
 * itself with none, so it takes one only when it has its own.
 */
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
      return classTakes(block).run && block.effects.some((effect) => effect === "process")
  }
}

/**
 * What a block takes by its class: a header (`description`,
 * `autoCollapse`), which a display block, drawn as itself, has none of; a
 * run's (`dependsOn`, `showWhenBlock`, and `envFrom` and `env` once it runs
 * commands), which only a task has; and an `id`, which every block but a
 * display one needs, as nothing names a display block.
 */
function classTakes(block: AnyBlock): {
  readonly header: boolean
  readonly run: boolean
  readonly id: boolean
} {
  switch (block.class) {
    case "display":
      return { header: false, run: false, id: false }
    case "form":
    case "credential":
      return { header: true, run: false, id: true }
    case "task":
      return { header: true, run: true, id: true }
  }
}

/** Whether `block` must have an `id` (`classTakes`). */
const needsId = (block: AnyBlock): boolean => classTakes(block).id

/** The prop `block`'s YAML or fenced children fill, which is read only from them. */
const childrenPropOf = (block: AnyBlock): string | undefined =>
  block.children.kind === "yaml" || block.children.kind === "fence"
    ? block.children.prop
    : undefined

/** The prop of `block`'s own that names the block whose git credential it uses. */
const credentialPropOf = (block: AnyBlock): string | undefined =>
  Object.entries(block.references).find(([, entry]) => entry === "git-credential")?.[0]

/** A prop a block takes as written in a runbook (`writtenProps`). */
export type WrittenProp =
  | { readonly kind: "id"; readonly required: boolean }
  /** One of its props schema's: the props schema says whether it is required. */
  | { readonly kind: "own"; readonly name: string }
  /** A shared prop it takes and has no own prop of that name (`SharedProps`). */
  | { readonly kind: "shared"; readonly name: SharedKey }
  /** A name read as the prop `readAs`, with a `deprecatedProp` warning. */
  | { readonly kind: "deprecated"; readonly name: string; readonly readAs: string }

/**
 * Each prop `block` takes as written, as the parser reads it: its `id`, its
 * own props but the one its children fill, the shared props it takes, then
 * the deprecated names it still reads. Any other prop is an `unknownProp`.
 * Own props come from the props schema's encoded side, so none are listed
 * for a schema that takes any key.
 */
export function writtenProps(block: AnyBlock): ReadonlyArray<WrittenProp> {
  const own = propKeys(block.props) ?? new Set<string>()
  const childrenProp = childrenPropOf(block)
  const credentialProp = credentialPropOf(block)
  const deprecated: WrittenProp[] = []
  for (const name of ENV_FROM_ALIASES.keys()) {
    if (own.has(name)) continue
    if (name === GIT_AUTH_ID_ALIAS && credentialProp !== undefined)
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

/** The id `written` names, if it is one: letters, digits, `-` and `_`. */
const blockIdOf = (written: unknown): Option.Option<BlockId> =>
  Schema.decodeUnknownOption(BlockId)(written)
const toHash = Schema.decodeSync(ContentHash)

/** The 1-based line of `offset` in `text`. */
const lineIn = (text: string, offset: number): number => text.slice(0, offset).split("\n").length

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

/** One prop as written: its value, where it is, and its attribute node. */
interface Written {
  readonly value: PropValue
  readonly span: Span
}

type Where = { readonly tag: string; readonly id?: string }

/** The rest of an error: its details, and the block, prop and file it is in. */
type ErrorDetail = Partial<Pick<ConfigError, "expected" | "received">> & {
  /** The likely fix, or how to search for it if the document lists the error (`FoundErrors`). */
  readonly suggestion?: NonNullable<FoundError["suggestion"]>
  readonly block?: Where
  readonly prop?: string
  /** A file the runbook's blocks name, when the error is in it. */
  readonly file?: string
}

/** A path a block names, with the prop that names it when one holds it as written. */
interface NamedFile {
  readonly index: number
  readonly path: RunbookPath
  readonly where: Where
  readonly prop?: string
  readonly span: Span
  /** What the block calls it (`runbookFileNoun`), for the error that says it doesn't exist. */
  readonly noun?: string
}

/** A block that may name further files (`runbookFilesFrom`), and how far it has. */
interface Further {
  readonly name: (texts: RunbookTexts) => ReadonlyArray<RunbookPath>
  /** Where its paths are named, as its own `runbookFiles` without a prop. */
  readonly at: Omit<NamedFile, "path" | "prop">
  /** How many times it was asked. */
  asked: number
  /** Whether it named nothing new the last time it was asked. */
  done: boolean
}

/**
 * A block as the walk reads it, its registry block and props as the graph
 * reads them (`GraphBlock`). `finish` gives it its files and its errors,
 * and with them its node.
 */
type Walked = Omit<NodeFields, "files"> & GraphBlock

class Parse {
  /** Every error, the runbook's and the blocks': it lists the first `MAX_ERRORS`. */
  private readonly found: FoundErrors
  private warnings: ConfigWarning[] = []
  /** The warnings a source did not build, by code (`warnEach`). */
  private readonly unbuilt = new Map<ConfigWarningCode, number>()
  /**
   * The references of each script file, by its path: the file is the same
   * text for every block that names it. Once the files' warnings are all
   * built (`builtForFiles`), only how many references a file holds.
   */
  private readonly scanned = new Map<string, Reads<ScriptReference>>()
  /** How many warnings the references in script files have built so far, for every file and every block that names one. */
  private builtForFiles = 0
  /**
   * How to find a warning's suggestion, for one whose search is costly: it
   * runs only if the document lists the warning (`listed`), so a warning
   * past those costs none.
   */
  private readonly searches = new Map<ConfigWarning, () => string | undefined>()
  private readonly blocks: Array<Walked | undefined> = []
  /** Every reference a block makes, in file order, checked once every block is known. */
  private readonly references: WrittenReference[] = []
  /**
   * Each file a block names that is read as a template, in the order named,
   * with the block it is read for: its outputs are references the graph
   * checks (`toCheck`).
   */
  private readonly templateFiles: Array<{
    readonly named: NamedFile
    readonly texts: ReadonlyArray<FileText>
  }> = []
  /**
   * The blocks whose files read more distinct inputs than a block may
   * (`RUNBOOK_FILE_LIMITS.inputs`), or than the runbook's blocks may between
   * them (`runbookInputs`), by index.
   */
  private readonly pastInputs = new Set<number>()
  /** The inputs the blocks' files added so far, which count toward `RUNBOOK_FILE_LIMITS.runbookInputs`. */
  private inputsRead = 0
  /** Attribute and expression nodes the literal check refused, which have no value to read. */
  private readonly refused = new Set<MdxNode>()
  /** The nodes at the top of the runbook, where a page is written. */
  private topLevel: ReadonlySet<MdxNode> = new Set()
  /** Every path a block names, in file order, then each further one as it is named. */
  private readonly named: NamedFile[] = []
  /** Each block that may name further files, by its index. */
  private readonly further = new Map<number, Further>()
  /**
   * The files each task names that are its scripts, by its index: they make
   * no edges, and one that is not text stops the block (`badFile`).
   */
  private readonly scriptFiles = new Map<number, ReadonlySet<string>>()
  /** Where each task that names roles (`TaskBlock.reaches`) writes them, by its index. */
  private readonly rolesAt = new Map<number, Span>()
  /** Where each block's `env` is written, by its index, for the warnings about what it reads. */
  private readonly envAt = new Map<number, Span>()
  /** Each block's YAML children, parsed, by its index, and where the YAML starts in the file. */
  private readonly yamlRead = new Map<
    number,
    { readonly doc: Document.Parsed; readonly lines: LineCounter; readonly start: Span["start"] }
  >()
  /** The regex patterns the blocks' forms compile, within the document's budget. */
  readonly patterns = new PatternScope()
  private frontMatterRead: FrontMatter = {}
  private tree: TreeNode = { type: "root", children: [] }
  /** The result when the parse stopped early, at the front matter's version or a syntax error. */
  private stopped: ParseResult | undefined

  private readonly source: string
  private readonly registry: Registry
  private readonly options: ParseOptions

  constructor(source: string, registry: Registry, options: ParseOptions) {
    this.source = source
    this.registry = registry
    this.options = options
    this.found = new FoundErrors(options.file)
  }

  /** Reads the runbook. Returns each path its blocks name, once, for `finish`. */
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

    // A tree too deep is refused before any walk that recurses: the
    // refusals, the tree's conversion, the engine's encoding and the window's walk.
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

  /**
   * Asks each block that may name further files, once all it names so far
   * is in `files`, with their texts: each path it names that it hadn't is
   * named, at the block, as `runbookFiles`' are. `unread` holds those that
   * `files` doesn't. A block is asked until it names nothing new, at most
   * `FURTHER_ROUNDS` times.
   */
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

  /** The result, given what is at each path `start` and `more` returned. */
  finish(files: ReadonlyMap<RunbookPath, FileFact>): ParseResult {
    if (this.stopped !== undefined) return this.stopped
    // A caller that holds every file, as a session reloading, asks no `more` of its own.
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
      // A script runs as written, so a `{{ }}` in it is no reference.
      if (script) this.scriptFileReferences(named, fact.texts)
      else this.fileReads(named, fact.texts)
    }
    const blocks = this.blocks.filter((block) => block !== undefined)
    for (const walked of blocks) this.ignoredSettings(walked, texts.get(walked.index))
    /** Where each *AuthId the graph refused is written: its warning would say it still works. */
    const refused = new Set<string>()
    const edges = referenceGraph(
      blocks,
      this.toCheck(),
      this.registry,
      this.options.file,
      (code, message, span, more) => {
        if (more.prop !== undefined && ENV_FROM_ALIASES.has(more.prop))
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
    this.roleSources(blocks, edges)
    this.unknownFields(blocks, texts)
    const order = byPlace(this.options.file)
    const { errors, more } = this.found.list()
    return {
      _tag: "Parsed",
      document: {
        file: this.options.file,
        frontMatter: this.frontMatterRead,
        tree: this.tree,
        blocks: blocks.map((walked) =>
          nodeOf(
            walked,
            this.named.flatMap((named) => (named.index === walked.index ? [named.path] : [])),
            [
              ...errors
                .filter(({ index }) => index === walked.index)
                .map(({ error }) => error)
                .sort(order),
              ...(more?.blocks.has(walked.index) === true ? [more.error] : []),
            ],
          ),
        ),
        edges,
        hash: documentHash(this.source, hashes),
        warnings: this.listed(),
      },
      texts,
      fileBytes,
      source: this.source,
      files,
      patterns: this.patterns,
    }
  }

  /**
   * A warning for each two credential blocks in one block's `envFrom` that
   * declare a name in common: the later one sets or unsets each, so the
   * earlier one's never reach a run. A task's exports are known only when
   * it has run, so the engine warns about those when a run starts.
   */
  private envNameConflicts(blocks: ReadonlyArray<Walked>, edges: ReadonlyArray<Edge>): void {
    const byIndex = new Map(blocks.map((node) => [node.index, node]))
    const envNamesOf = ({ block }: Walked) => (block.class === "credential" ? block.envNames : [])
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

  /**
   * A warning for each block that takes a `git-credential` prop and doesn't
   * write it, in a runbook with exactly one block that gives a git
   * credential. Only that prop gives the block's lookup or its run a git
   * credential (`LookupInput.gitCredential`, `TaskInput.gitCredential`), so
   * without it the block's form lists nothing from the host, if it has a
   * lookup, and its run uses a token only from its variables: a block that
   * names the sign-in in `envFrom` warns too, which no lookup reads. A
   * block with configuration errors gets none. The message says that
   * naming it makes the block wait for it, as every reference does: in
   * `runbooks test`, a sign-in the test skips leaves the block blocked.
   */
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

  /**
   * An error for each task that names roles (`TaskBlock.reaches`) where its
   * `envFrom` names no credential block of the scope that lists them, or
   * two, and for each role the one it names does not list, with the
   * nearest it does. Roles are the same however they are spelled
   * (`roleKey`).
   */
  private roleSources(blocks: ReadonlyArray<Walked>, edges: ReadonlyArray<Edge>): void {
    const byIndex = new Map(blocks.map((node) => [node.index, node]))
    for (const reader of blocks) {
      const { block, props } = reader
      if (block.class !== "task" || block.reaches === undefined || props === undefined) continue
      const needs = block.reaches
      const wanted = needs.roles(props)
      if (wanted.length === 0) continue
      const span = this.rolesAt.get(reader.index) ?? reader.span
      const where = {
        index: reader.index,
        block: {
          tag: reader.tag,
          ...(reader.idAsWritten === undefined ? {} : { id: reader.idAsWritten }),
        },
        prop: needs.prop,
      }
      const sources = edges.flatMap((edge) => {
        const target = byIndex.get(edge.to)
        if (
          edge.from !== reader.index ||
          edge.source._tag !== "Prop" ||
          edge.source.capability !== "env" ||
          target === undefined
        )
          return []
        const { block: candidate } = target
        return candidate.class === "credential" &&
          candidate.scope === needs.scope &&
          candidate.reach !== undefined
          ? [{ node: target, reach: candidate.reach }]
          : []
      })
      const [source, ...more] = sources
      if (source === undefined || more.length > 0) {
        const kinds = [
          ...new Set(
            Object.keys(this.registry)
              .flatMap((tag) => blocksOf(this.registry, tag))
              .flatMap((candidate) =>
                candidate.class === "credential" &&
                candidate.scope === needs.scope &&
                candidate.reach !== undefined
                  ? [`<${candidate.name}>`]
                  : [],
              ),
          ),
        ].join(" or ")
        this.error(
          "noRoleSource",
          source === undefined
            ? `${blockName(reader)} names roles in \`${needs.prop}\` (${wanted.join(", ")}), but its \`envFrom\` names no ${kinds} block to list them. Name one in \`envFrom\`.`
            : `${blockName(reader)} names roles in \`${needs.prop}\`, which belong to one block, but its \`envFrom\` names ${sources.map(({ node }) => blockName(node)).join(" and ")}. Name one of them in \`envFrom\`.`,
          span,
          where,
        )
        continue
      }
      const { node, reach } = source
      if (node.props === undefined) continue
      const listed = reach.roles(node.props).map(({ role }) => role)
      for (const role of wanted) {
        if (listed.some((name) => roleKey(name) === roleKey(role))) continue
        const suggestion = nearest(role, listed)
        this.error(
          "unknownRole",
          `${blockName(reader)} names the role "${role}" in \`${needs.prop}\`, which ${blockName(node)} ${
            listed.length === 0
              ? `lists no ${reach.prop}. Add the role to its \`${reach.prop}\`.`
              : `does not list. It lists: ${listed.join(", ")}.`
          }`,
          span,
          { ...where, ...(suggestion === undefined ? {} : { suggestion }) },
        )
      }
    }
  }

  /**
   * A warning for each field a block's `env` reads (`{{ .inputs.X }}`)
   * that none of the forms it reads has, as a run reads them
   * (`valueSourcesOf` in the engine): each form its `inputsId` names, a
   * form nested in it among them, then its own. Its run fails before it
   * starts, naming the variable. A block with configuration errors gets
   * none, nor does one that reads a form whose fields can't be read here.
   */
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
        templateReferences(value).flatMap((reference) =>
          reference._tag === "Input" ? [{ variable, path: reference.path }] : [],
        ),
      )
      if (at === undefined || reads.length === 0) continue
      const sources = [...(reader.shared.inputsId ?? []).map((id) => byId.get(id)), reader]
      const fields = sources.map(fieldsOf)
      if (fields.includes(undefined)) continue
      // Each form once, though `inputsId` may name it twice.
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

  /**
   * The names of `walked`'s form's fields, read as the engine reads them
   * when a session opens (`fields`): none for a block that has no form.
   * Undefined when they can't be known: the block has configuration
   * errors, or its form can't be read here, as when its `fields` throws or
   * waits on something.
   */
  private fieldNames(
    walked: Walked,
    texts: ReadonlyMap<number, RunbookTexts>,
  ): ReadonlySet<string> | undefined {
    const { block, props, index } = walked
    if (props === undefined || this.found.hasErrorIn(index)) return undefined
    const fields = block.class === "form" || block.class === "task" ? block.fields : undefined
    if (fields === undefined) return new Set()
    // `fields` gets no services and does no I/O, so it runs here as it does when a session opens.
    const read = Effect.runSyncExit(
      Effect.suspend(() => fields(props, texts.get(index) ?? new Map())),
    )
    if (Exit.isSuccess(read)) return new Set(read.value.fields.map(({ name }) => name))
    // One that waits is still running: the parse returns now, and nothing reads it later.
    const defect = Cause.findDefect(read.cause)
    if (Result.isSuccess(defect) && Cause.isAsyncFiberError(defect.success))
      defect.success.fiber.interruptUnsafe()
    return undefined
  }

  /**
   * A warning for each setting a block whose props decode ignores
   * (`ignoredSettings`): in the YAML inside it, at its line there, worded
   * as an error there is; or in a file it names, at its place there.
   */
  private ignoredSettings(walked: Walked, texts: RunbookTexts | undefined): void {
    const settingsOf = walked.block.ignoredSettings
    if (settingsOf === undefined || walked.props === undefined) return
    const where = {
      tag: walked.tag,
      ...(walked.idAsWritten === undefined ? {} : { id: walked.idAsWritten }),
    }
    const children = walked.block.children
    const childrenProp = children.kind === "yaml" ? children.prop : undefined
    const yaml = this.yamlRead.get(walked.index)
    for (const setting of settingsOf(walked.props, texts ?? new Map())) {
      if (setting._tag === "InFile") {
        this.warn(
          "ignoredSetting",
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
      this.warn(
        "ignoredSetting",
        `The YAML in <${walked.tag}> has a setting that does nothing: ${setting.message}.`,
        yaml === undefined || at === undefined
          ? walked.span
          : pointSpan(yaml.start.line + at.line, yaml.start.column - 1 + at.col),
        where,
        childrenProp ?? "",
      )
    }
  }

  /** A path the loader did not find, read, or keep whole inside the runbook's folder. */
  private badFile(named: NamedFile, fact: BadFileFact | undefined): void {
    const { where, prop } = named
    const block = blockName({
      tag: where.tag,
      ...(where.id === undefined ? {} : { idAsWritten: where.id }),
    })
    const subject = `${prop === undefined ? block : `\`${prop}\` on ${block}`} names ${saidPath(named.path)}`
    const message = `${subject}${fileProblem(named.path, fact, named.noun)}`
    this.error("badFile", message, named.span, {
      index: named.index,
      block: where,
      ...(prop !== undefined ? { prop } : {}),
    })
  }

  /**
   * Each `{{ .inputs.<path> }}` in the files a block names, which joins the
   * inputs its run is given (`NodeFields.inputs`) after its props', and
   * the files themselves, whose outputs `toCheck` reads when the graph asks
   * for them. The block keeps at most `RUNBOOK_FILE_LIMITS.inputs` of the
   * inputs: the file where it would keep one more is a `badFile`, once for
   * the block, and its files are read no further for inputs. The blocks
   * share `RUNBOOK_FILE_LIMITS.runbookInputs` between them, in the order
   * they are written: each block where the runbook's blocks have read that
   * many, and would keep one more, is a `badFile` in the same way.
   */
  private fileReads(named: NamedFile, texts: ReadonlyArray<FileText>): void {
    const walked = this.blocks[named.index]
    const inputs = new Map((walked?.inputs ?? []).map((input) => [input.path, input]))
    read: for (const { path: relative, text } of texts) {
      if (this.pastInputs.has(named.index)) break
      for (const reference of fileReferences(named.path, relative, text)) {
        if (reference._tag !== "Input" || inputs.has(reference.path)) continue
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

  /**
   * Every reference the graph checks: those the blocks make in their
   * props, then each `{{ .outputs.<id>.<key> }}` in the files they name,
   * once for each file, at its first line in it (`distinctOutputs`). A
   * file's are made one file at a time, as the graph takes them, and held
   * no longer unless they make an edge: a folder's MiBs hold hundreds of
   * thousands of reads, and any number of blocks may name it.
   */
  private *toCheck(): Generator<WrittenReference> {
    yield* this.references
    for (const { named, texts } of this.templateFiles) {
      for (const { path: relative, text } of texts) {
        const inFile = {
          path: relative,
          location: namedFileLocation(this.options.file, relative),
        }
        for (const reference of distinctOutputs(fileReferences(named.path, relative, text))) {
          yield {
            from: named.index,
            ...(named.prop !== undefined ? { prop: named.prop } : {}),
            target: reference.block,
            targetAsWritten: reference.blockAsWritten,
            source: { _tag: "Output", key: reference.key, guarded: reference.guarded },
            span: reference.span,
            inFile,
          }
        }
      }
    }
  }

  /** A warning at each reference in a script file (`scriptReferences`), at its line in the file. */
  private scriptFileReferences(named: NamedFile, texts: ReadonlyArray<FileText>): void {
    for (const { path: relative, text } of texts) {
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

  /**
   * The part of a script file's `reads` that its warnings may still be
   * built for. All the script files of a runbook are one source, whatever
   * their number and the number of blocks that name them: they share its
   * `MAX_BUILT_PER_SOURCE` warnings, the first blocks in the document
   * building them, and the references of the rest count as not built.
   */
  private withinFilesLimit(reads: Reads<ScriptReference>): Reads<ScriptReference> {
    const first = reads.first.slice(0, Math.max(0, MAX_BUILT_PER_SOURCE - this.builtForFiles))
    this.builtForFiles += first.length
    return { first, more: reads.more + reads.first.length - first.length }
  }

  /**
   * Calls `warnAt` for each of one source's `reads`, in file order, and
   * counts the others as `code` (`unbuilt`): the document lists no more
   * than `MAX_BUILT_PER_SOURCE` of a source's warnings (`firstWarnings`),
   * whatever the source holds.
   */
  private warnEach<Read>(
    code: ConfigWarningCode,
    { first, more }: Reads<Read>,
    warnAt: (read: Read) => void,
  ): void {
    for (const read of first) warnAt(read)
    if (more > 0) this.unbuilt.set(code, (this.unbuilt.get(code) ?? 0) + more)
  }

  /**
   * The errors the document lists, in file order, then the one that counts
   * the rest. An error that refuses the runbook was found, and ranks first
   * (`FoundErrors`), so there is at least one.
   */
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

  /**
   * The warnings the document lists (`firstWarnings`), in file order, each
   * with its suggestion, searched for now (`searches`).
   */
  private listed(): ReadonlyArray<ConfigWarning> {
    return firstWarnings([...this.warnings].sort(byPlace(this.options.file)), this.unbuilt).map(
      (warning) => {
        const suggestion = this.searches.get(warning)?.()
        return suggestion === undefined
          ? warning
          : new ConfigWarning({
              code: warning.code,
              message: warning.message,
              location: warning.location,
              suggestion,
            })
      },
    )
  }

  /** An error that refuses the runbook, or one in the block at `index`, which stops only it. */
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
    /** The block the warning is in, and its prop; neither for the front matter. */
    block: { readonly tag: string; readonly id?: string } | undefined,
    prop: string | undefined,
    /** The likely fix, or how to search for it if the document lists the warning (`searches`). */
    suggestion?: string | (() => string | undefined),
    /** A file the runbook's blocks name, when the warning is in it. */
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

  // -------------------------------------------------------------------------
  // Front matter
  // -------------------------------------------------------------------------

  private frontMatter(yaml: string): FrontMatter {
    const {
      doc,
      problems: [problem],
    } = parseYaml(yaml)
    if (problem) {
      // The YAML starts on the file's second line, after `---`.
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
    if (typeof fields !== "object" || fields === null) return {}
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

  // -------------------------------------------------------------------------
  // The tree
  // -------------------------------------------------------------------------

  /** `node` as the document's tree holds it: none, one, or a fragment's children. */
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

  /** An HTML element: its literal props and its children. */
  private element(node: MdxNode, name: string): TreeNode {
    const props: Record<string, PropValue> = {}
    for (const attribute of node.attributes ?? []) {
      if (attribute.type !== "mdxJsxAttribute" || !attribute.name) continue
      const value = attributeValue(attribute.value)
      if (value !== undefined) props[attribute.name] = value
    }
    return { type: node.type, name, props, children: this.children(node) }
  }

  // -------------------------------------------------------------------------
  // Blocks
  // -------------------------------------------------------------------------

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
    if (block.class === "display" && block.page !== undefined && !this.topLevel.has(node)) {
      this.error(
        "nestedPage",
        `A <${tag}> must be at the top level of the runbook, not inside another block or ${block.page.noun}.`,
        span,
        { block: where, index },
      )
    }
    const own = propKeys(block.props)
    const childrenProp = childrenPropOf(block)
    const credentialProp = credentialPropOf(block)
    // The name `githubAuthId` is read as on this block, if any.
    const gitAuthName = credentialProp ?? (takes(block, "envFrom") ? GIT_AUTH_ID : undefined)

    const shared: Record<string, PropValue> = {}
    const aliases: Array<[string, Written]> = []
    const input: Record<string, unknown> = {}
    let credentialAlias: Written | undefined
    for (const [key, prop] of written) {
      if (key === "id") continue
      // The prop a block's YAML children fill is read only from them.
      const ownsKey = key !== childrenProp && (own === undefined ? !isShared(key) : own.has(key))
      // A shared prop the block has its own of is a shared one too, as Admonition's `description`.
      if (isShared(key) && (ownsKey || takes(block, key))) shared[key] = prop.value
      else if (
        key === GIT_AUTH_ID_ALIAS &&
        !ownsKey &&
        gitAuthName !== undefined &&
        written.has(gitAuthName)
      ) {
        // As for an envFrom that names a block twice, which of the two counts would be unsaid.
        this.error(
          "badProp",
          `\`${key}\` is the old name of \`${gitAuthName}\`, and the block has both. Write only \`${gitAuthName}\`.`,
          prop.span,
          { block: where, prop: key, index, expected: `only \`${gitAuthName}\`` },
        )
      } else if (key === GIT_AUTH_ID_ALIAS && !ownsKey && credentialProp !== undefined) {
        credentialAlias = prop
      } else if (ENV_FROM_ALIASES.has(key) && !ownsKey && takes(block, "envFrom")) {
        aliases.push([key, prop])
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
      } else if (!ownsKey) {
        const known = writtenProps(block).flatMap((p) =>
          p.kind === "own" || p.kind === "shared" ? [p.name] : [],
        )
        const suggestion = nearest(key, known)
        this.warn(
          "unknownProp",
          `<${tag}> has no \`${said(key)}\` prop, so it is ignored.`,
          prop.span,
          where,
          key,
          suggestion,
        )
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
      this.yamlChildren(node, block.children.prop, input, where, index)
    const fence = block.children.kind === "fence" ? lastFence(node) : undefined
    if (fence !== undefined && childrenProp !== undefined) input[childrenProp] = fence.value

    const decodedShared = this.withNestedForm(
      index,
      block,
      children,
      this.decodeShared(index, shared, aliases, written, span, where, own),
    )
    // Every problem, so an author fixes them all at once: the checks of the
    // props as written too, which the fill never runs (`writtenChecks`).
    const checks = block.writtenChecks
    const asWritten = checks === undefined ? block.props : block.props.check(...checks)
    const props = Schema.decodeUnknownResult(asWritten)(input, { errors: "all" })
    if (Result.isFailure(props)) {
      // YAML that did not parse is already reported; its prop's absence is not news.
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
    } else {
      const noun = block.runbookFileNoun === undefined ? {} : { noun: block.runbookFileNoun }
      for (const file of blockFiles(block, props.success)) {
        const prop = [...written].find(([, value]) => value.value === file)?.[0]
        const at = prop === undefined ? undefined : written.get(prop)
        this.named.push({
          index,
          path: file,
          where,
          span: at?.span ?? span,
          ...(prop ? { prop } : {}),
          ...noun,
        })
      }
      const furtherOf = block.runbookFilesFrom
      if (furtherOf !== undefined)
        this.further.set(index, {
          name: (texts) => furtherOf(props.success, texts),
          at: { index, where, span, ...noun },
          asked: 0,
          done: false,
        })
      for (const [prop, entry] of Object.entries(block.references)) {
        const named = entry === undefined ? undefined : namedBy(entry, props.success[prop])
        if (named === undefined) continue
        // Read from `githubAuthId`: the edge names the prop the author wrote.
        const alias = prop === credentialProp && !written.has(prop) ? credentialAlias : undefined
        const as = alias === undefined ? prop : GIT_AUTH_ID_ALIAS
        this.refer(index, as, named.capability, alias ?? written.get(prop), named.ids, span)
      }
    }
    const showWhen = this.showWhen(index, block, props, decodedShared, written, span)
    // A script runs as written and reads values only from its environment, so a `{{ }}` in it is no reference.
    const scripts =
      block.class === "task" && Result.isSuccess(props)
        ? (block.scripts?.(props.success) ?? [])
        : []
    const scriptProps = new Set(scripts.flatMap((s) => (s._tag === "Prop" ? [s.prop] : [])))
    this.scriptFiles.set(
      index,
      new Set(scripts.flatMap((s) => (s._tag === "File" ? [s.path] : []))),
    )
    const envAt = written.get("env")?.span
    if (envAt !== undefined) this.envAt.set(index, envAt)
    // A task whose props were refused cannot say which are its scripts, so none of its own props is read.
    const ownRead =
      block.class === "task" && block.scripts !== undefined && Result.isFailure(props) ? {} : input
    // The inputs the block's run or request is given, by path: from the props it doesn't only show.
    const inputs = new Map<string, WrittenInput>()
    // A block may own a shared prop, as a display block its title: each prop is read once.
    const read = new Set<string>()
    for (const [prop, value] of [...Object.entries(ownRead), ...Object.entries(shared)]) {
      if (read.has(prop)) continue
      read.add(prop)
      const at = written.get(prop)?.span ?? (prop === childrenProp ? fence?.span : undefined)
      if (scriptProps.has(prop)) {
        // Each once: one place, the prop, holds them all.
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
      const reads = this.templateReads(index, prop, value, at ?? span, shown)
      if (!shown)
        for (const path of reads)
          if (!inputs.has(path)) inputs.set(path, { path, prop, span: at ?? span })
    }

    if (block.class === "task" && block.reaches !== undefined && Result.isSuccess(props))
      this.rolesAt.set(index, written.get(block.reaches.prop)?.span ?? span)
    this.blocks[index] = {
      index,
      tag,
      block,
      ...(id ? { id: id.id, idAsWritten: id.asWritten } : {}),
      props: Result.isSuccess(props) ? props.success : undefined,
      shared: decodedShared,
      inputs: [...inputs.values()],
      ...(showWhen !== undefined ? { showWhen } : {}),
      span,
    }
    return [{ type: "block", index, children }]
  }

  /**
   * The block's show condition (`BlockNode.showWhen`): a display block's
   * `showWhen` of its props, or a task's `showWhenBlock`. The block it names
   * is a `shown` reference, checked but making no edge, at the prop that
   * names it: `showWhenBlock`, or the display block's prop that names it
   * (`namingProp`).
   */
  private showWhen(
    from: number,
    block: AnyBlock,
    props: Result.Result<unknown, unknown>,
    shared: SharedProps,
    written: ReadonlyMap<string, Written>,
    fallback: Span,
  ): ShowCondition | undefined {
    const named = shared.showWhenBlock
    const condition: ShowCondition | undefined =
      block.class === "task" && named !== undefined
        ? { _tag: "Result", block: named.id, endings: named.status }
        : block.class === "display" && block.showWhen !== undefined && Result.isSuccess(props)
          ? block.showWhen(props.success)
          : undefined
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

  /**
   * An error for each block written inside a block that shows no markdown,
   * at the inner block: it would never appear or run.
   */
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

  /** The props as written, in order. A later duplicate wins, as in JSX. */
  /**
   * Each prop as written, by name, for a chooser to pick a variant by
   * (`Chooser.choose`): the value `written` reads, without its checks,
   * which report against the chosen block.
   */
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
      if (this.refused.has(attribute)) continue
      const value = attributeValue(attribute.value)
      const span = spanOf(attribute)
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

  /**
   * The fenced YAML among a block's children, parsed into the prop that takes
   * it. False when the YAML does not parse, which it reports.
   */
  private yamlChildren(
    node: MdxNode,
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
      // The YAML starts on the line after the fence's opening line, indented as the fence is.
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
    const data = yamlData(doc)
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
    this.yamlRead.set(index, { doc, lines, start: spanOf(fence).start })
    return true
  }

  /** `githubAuthId` read as the block's `git-credential` prop, which is not written. */
  private credentialAlias(
    alias: Written,
    prop: string,
    input: Record<string, unknown>,
    where: Where,
    index: number,
  ): void {
    if (typeof alias.value !== "string" || Option.isNone(blockIdOf(alias.value))) {
      this.error(
        "badProp",
        `\`${GIT_AUTH_ID_ALIAS}\` must be a block id, such as ${prop}="git-auth".`,
        alias.span,
        {
          block: where,
          prop: GIT_AUTH_ID_ALIAS,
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
      `\`${GIT_AUTH_ID_ALIAS}\` still works as \`${prop}\`, its generic name: ${prop}="${shown}" names the same block.`,
      alias.span,
      where,
      GIT_AUTH_ID_ALIAS,
    )
  }

  /**
   * Each block a reference prop names, in order, with its id as the prop
   * writes it: the first string in the prop that is that id.
   */
  private refer(
    from: number,
    prop: string,
    capability: Capability,
    at: Written | undefined,
    value: ReferenceValue,
    fallback: Span,
    more: Pick<WrittenReference, "scope" | "shown"> = {},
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

  /**
   * Each `{{ .outputs.<id>.<key> }}` in the strings of one prop, once, as a
   * reference, `shown` when the block only shows the prop. Returns the
   * path of each `{{ .inputs.<path> }}` in them.
   */
  private templateReads(
    from: number,
    prop: string,
    value: unknown,
    span: Span,
    shown: boolean,
  ): ReadonlyArray<string> {
    const references = strings(value).flatMap((text) => templateReferences(text))
    for (const reference of distinctOutputs(references)) {
      this.references.push({
        from,
        prop,
        target: reference.block,
        targetAsWritten: reference.blockAsWritten,
        source: { _tag: "Output", key: reference.key, guarded: reference.guarded },
        span,
        ...(shown ? { shown } : {}),
      })
    }
    return references.flatMap((reference) => (reference._tag === "Input" ? [reference.path] : []))
  }

  /**
   * A task reads the first form in its own markdown children, as today's
   * Command and Check do, after the forms its `inputsId` names: its values
   * win. A form inside another block nested in the task is that block's.
   * The form is the task's own (`nestedIn`). A task whose children take no
   * form (`ChildrenSpec`'s `ownForm: false`) leaves it a block of its own.
   */
  private withNestedForm(
    index: number,
    block: AnyBlock,
    children: ReadonlyArray<TreeNode>,
    shared: SharedProps,
  ): SharedProps {
    if (block.class !== "task") return shared
    if (block.children.kind === "markdown" && block.children.ownForm === false) return shared
    const form = this.firstForm(children)
    if (form?.id === undefined) return shared
    this.blocks[form.index] = { ...form, nestedIn: index }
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

  /** The first block in `nodes` that gives values, not looking inside other blocks. */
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
    aliases: ReadonlyArray<[string, Written]>,
    written: ReadonlyMap<string, Written>,
    span: Span,
    where: { readonly tag: string; readonly id?: string },
    own: ReadonlySet<string> | undefined,
  ): SharedProps {
    const decoded = Schema.decodeUnknownResult(SharedProps)(shared)
    if (Result.isFailure(decoded)) {
      // A shared prop the block has its own of is reported with the block's own props, once.
      this.badProps(index, decoded.failure.issue, written, span, where, NO_CHILDREN, undefined, own)
      return {}
    }
    for (const [key, capability] of SHARED_REFERENCES) {
      const value = decoded.success[key]
      if (value !== undefined) this.refer(index, key, capability, written.get(key), value, span)
    }
    const listed = decoded.success.envFrom ?? []
    const envFrom = [...new Set(listed)]
    const asWritten = new Map(idsAsWritten(written.get("envFrom")))
    // A later source overrides an earlier one, so a repeat leaves which of its places counts unsaid.
    const repeated = envFrom.filter((id) => listed.indexOf(id) !== listed.lastIndexOf(id))
    if (repeated.length > 0) {
      this.error(
        "badProp",
        `\`envFrom\` names ${andList(repeated.map((id) => `"${said(asWritten.get(id) ?? id)}"`))} more than once. Name each block once, in the order the run reads them: a later one's variables override an earlier one's.`,
        written.get("envFrom")?.span ?? span,
        { block: where, prop: "envFrom", index, expected: "each block id once" },
      )
    }
    const read: Array<[string, Written]> = []
    for (const [key, prop] of aliases) {
      const named = prop.value
      const id = typeof named === "string" ? blockIdOf(named) : Option.none<BlockId>()
      if (typeof named !== "string" || Option.isNone(id)) {
        const example = key === GIT_AUTH_ID_ALIAS ? `${GIT_AUTH_ID}="git-auth"` : `${key}="aws"`
        this.error("badProp", `\`${key}\` must be a block id, such as ${example}.`, prop.span, {
          block: where,
          prop: key,
          index,
          expected: "a block id",
          received: kindOf(prop.value),
        })
        continue
      }
      read.push([key, prop])
      if (!asWritten.has(id.value)) asWritten.set(id.value, named)
      // A block already named keeps its place, and is only checked: a second edge would make it conflict with itself.
      const already = envFrom.includes(id.value)
      if (!already) envFrom.push(id.value)
      const scope = ENV_FROM_ALIASES.get(key)
      this.refer(index, key, "env", prop, id.value, span, {
        ...(scope === undefined ? {} : { scope }),
        ...(already ? { shown: true } : {}),
      })
    }
    // Each warning names the one envFrom that replaces every *AuthId of the block and its own envFrom,
    // each id quoted as a message quotes a name. The message holds it, so the warning has no suggestion:
    // a window would say it again after the message.
    const replacement = `envFrom={[${envFrom.map((id) => `"${said(asWritten.get(id) ?? id)}"`).join(", ")}]}`
    const replaced = [
      ...(decoded.success.envFrom === undefined ? [] : ["envFrom"]),
      ...read.map(([key]) => key),
    ].map((key) => `\`${key}\``)
    const inPlaceOf = replaced.length > 1 ? `, in place of ${andList(replaced)},` : ""
    for (const [key, prop] of read) {
      const works =
        key === GIT_AUTH_ID_ALIAS
          ? `\`${key}\` still works as \`${GIT_AUTH_ID}\`, its generic name, and \`envFrom\` replaces both`
          : `\`${key}\` still works, and \`envFrom\` replaces it`
      this.warn(
        "deprecatedProp",
        `${works}: ${replacement}${inPlaceOf} passes the same variables.`,
        prop.span,
        where,
        key,
      )
    }
    return envFrom.length > 0 ? { ...decoded.success, envFrom } : decoded.success
  }

  /**
   * One error per prop the schema refused. A prop an alias locks held the
   * alias's value, not the author's: its error names the alias, at the
   * element.
   */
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
    for (const { message, path = [] } of formatIssue(issue).issues) {
      const keys = path.map((segment) => (typeof segment === "object" ? segment.key : segment))
      const [head, ...rest] = keys.map(String)
      const prop = head ?? ""
      // Each key is the author's: an env name, a key under a field.
      const at = rest.length > 0 ? ` (at ${rest.map(said).join(".")})` : ""
      // In YAML children, each problem is an error of its own, at its own line.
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
          { block: where, index, prop, received: kindOf(resolved.locked[prop]) },
        )
        continue
      }
      // The children's prop written as an attribute is ignored, so it is not written.
      const value = prop === childrenProp ? undefined : written.get(prop)
      const missing = value === undefined && messages.every((m) => m === "Missing key")
      const code: BlockErrorCode = prop === childrenProp ? "badChildren" : "badProp"
      // A problem with YAML children that were read is at its own line, above: here, there are none.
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
      this.error(code, message, at ?? fallback, {
        block: where,
        index,
        ...(prop !== "" ? { prop } : {}),
        ...(value !== undefined ? { received: kindOf(value.value) } : {}),
      })
    }
  }

  /** An error for every block whose id another block before it already has. */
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

/**
 * The node of a block the walk read, given its files and its errors: one
 * with any error is misconfigured, and has no props.
 */
function nodeOf(
  { block, props, ...fields }: Walked,
  files: ReadonlyArray<RunbookPath>,
  [first, ...rest]: ReadonlyArray<ConfigError>,
): BlockNode {
  const placed = { ...fields, ...bound(block), files }
  return first === undefined
    ? { ...placed, _tag: "Configured", props }
    : { ...placed, _tag: "Misconfigured", errors: [first, ...rest] }
}

/** `block` with its class beside it (`BoundBlock`). */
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

/** Whether an element named `name` is a block: capitalized, and no member or namespace name. */
const isBlockTag = (name: string): boolean => /^[A-Z]/.test(name) && !/[.:-]/.test(name)

/** The blocks written among `node`'s descendants, not looking inside them. */
function blocksIn(node: MdxNode): MdxNode[] {
  return (node.children ?? []).flatMap((child) =>
    isBlockElement(child) ? [child] : blocksIn(child),
  )
}

/** The children of the shared props, which take none. */
const NO_CHILDREN: AnyBlock["children"] = { kind: "none" }

/** Whether `node` is a block written as a JSX element. */
const isBlockElement = (node: MdxNode): boolean =>
  (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") &&
  typeof node.name === "string" &&
  isBlockTag(node.name)

/**
 * The files `block` names with these props: those `runbookFiles` names,
 * then each of its scripts' files (`TaskBlock.scripts`) not among them, so
 * a script file is read, hashed and watched as one of its files whether or
 * not `runbookFiles` names it.
 */
function blockFiles(block: AnyBlock, props: unknown): ReadonlyArray<RunbookPath> {
  const named = block.runbookFiles(props)
  const scripts = block.class === "task" ? (block.scripts?.(props) ?? []) : []
  const files = scripts.flatMap((source) => (source._tag === "File" ? [source.path] : []))
  return [...new Set([...named, ...files])]
}

/** A reference an earlier version filled in a script, as `scriptReferences` finds it. */
interface ScriptReference {
  /**
   * As a template writes it, such as `{{ .inputs.bucket }}`, or the root a
   * template reads whole, `.inputs`: what makes two references one.
   */
  readonly written: string
  /** As a message quotes it, each name in it cut (`said`). */
  readonly shown: string
  /** Whether it reads the values whole, so the `env` entry can only show the form of one. */
  readonly whole: boolean
  /**
   * The `env` entry that passes its value: a variable, and its template.
   * Undefined when a name in the reference is cut in `shown`, and the entry
   * would not paste.
   */
  readonly entry: { readonly variable: string; readonly value: string } | undefined
  /** Where it is in the script. */
  readonly span: Span
}

/**
 * Each `.inputs` and `.outputs` in `script` that starts a chain
 * (`rootReads`), which earlier versions filled in before the script ran.
 * One that goes on from another name belongs to another tool's template,
 * so it is left out: `.inputs` in GitHub's `${{ github.event.inputs.env }}`,
 * or in `{{ .Values.inputs.env }}` in a Helm chart a script writes.
 */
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

/** What a source holds that a warning is built for, and how many more it holds (`firstReads`). */
interface Reads<Read> {
  readonly first: ReadonlyArray<Read>
  readonly more: number
}

/**
 * The first `MAX_BUILT_PER_SOURCE` of `reads`, and the number of the rest,
 * which are read and dropped: a MiB of references in one script costs the
 * time to read it, and a hundred warnings' memory.
 */
function firstReads<Read>(reads: Iterable<Read>): Reads<Read> {
  const first: Read[] = []
  let more = 0
  for (const read of reads) {
    if (first.length < MAX_BUILT_PER_SOURCE) first.push(read)
    else more += 1
  }
  return { first, more }
}

/** `references`, each as first written. */
function* distinctReferences(references: Iterable<ScriptReference>): Generator<ScriptReference> {
  const seen = new Set<string>()
  for (const reference of references) {
    if (seen.has(reference.written)) continue
    seen.add(reference.written)
    yield reference
  }
}

/** A variable named for a value's last name, if a variable may take it. */
const variableFor = (name: string): string => (envNameProblem(name) === undefined ? name : "VALUE")

/** What a `referenceInScript` warning says: the reference, and the `env` entry to pass its value in, if it can be shown. */
const referenceInScript = (where: Where, { shown, whole, entry }: ScriptReference): string =>
  `${blockName({ tag: where.tag, ...(where.id === undefined ? {} : { idAsWritten: where.id }) })}'s script ${whole ? `reads \`${shown}\` in a \`{{ }}\`` : `holds \`${shown}\``}, which reaches it as that text: Runbooks fills in no \`{{ }}\` in a script. Pass ${whole ? "each value it reads" : "the value"} in \`env\`${
    entry === undefined
      ? ", and read its variable in the script. A name in it is too long to show the entry."
      : `, as env={{ ${entry.variable}: "${entry.value}" }}, and read the variable ${entry.variable} in the script.`
  }`

/**
 * The last fenced code block among `node`'s children, at any depth but not
 * inside a block written in it, as today's TemplateInline takes its
 * template: its text as written, and where it is.
 */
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

/**
 * What a `references` entry's prop needs of each block it names, and those
 * blocks, from the prop's decoded value; nothing for a prop not given. A
 * capability alone takes the value as the blocks; a `NestedReference`
 * finds them in it.
 */
function namedBy(
  entry: Capability | NestedReference<unknown>,
  value: unknown,
): { readonly capability: Capability; readonly ids: ReferenceValue } | undefined {
  if (value === undefined) return undefined
  if (typeof entry !== "string") return { capability: entry.capability, ids: entry.ids(value) }
  return isReferenceValue(value) ? { capability: entry, ids: value } : undefined
}

/** A prop and where it is written, as one key. */
const placeOf = (prop: string, span: Span): string =>
  `${prop} ${span.start.line}:${span.start.column}`

/** "a", "a and b", "a, b and c". */
const andList = (items: ReadonlyArray<string>): string =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "")

/** Each id a prop's strings are, by the id, as first written. */
function idsAsWritten(at: Written | undefined): ReadonlyMap<BlockId, string> {
  const asWritten = new Map<BlockId, string>()
  for (const text of at === undefined ? [] : strings(at.value)) {
    const id = Option.getOrUndefined(blockIdOf(text))
    if (id !== undefined && !asWritten.has(id)) asWritten.set(id, text)
  }
  return asWritten
}

/**
 * The prop of a display block that names the block its output condition
 * reads, with the id as written: the first whose text holds `<id>.<key>`,
 * as ShowWhen's `output="git-auth.GIT_PROVIDER"` does, so a value such as
 * `equals="git-auth"` is never taken for it; else the first whose text
 * holds the id as a word of its own, for a block that writes the id and
 * the key apart. Never the block's own `id`: a block naming itself is
 * reported at the prop that names it.
 */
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
  // Each match is a whole word and the `.<key>` after it, if any: a pattern
  // that needs the `.` would try every start inside a long word, and a
  // runbook's props are read before it is trusted.
  return (
    naming(/([A-Za-z0-9_-]+)(?:\.(\w+))?/g, (match) => match[2] === condition.key) ??
    naming(/([A-Za-z0-9_-]+)/g, () => true) ?? [undefined, undefined, undefined]
  )
}

/** Every string in a prop's value, at any depth. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(strings)
  return []
}

/** Where the top-level key `name` starts in `doc`'s YAML, quoted, flow or plain; else its start. */
function keyOffset(doc: Document, name: string): number {
  if (!isMap(doc.contents)) return 0
  const pair = doc.contents.items.find(({ key }) => isScalar(key) && key.value === name)
  return isScalar(pair?.key) ? (pair.key.range?.[0] ?? 0) : 0
}

/**
 * The message and `expected` of the `tooSlow` error for what the runbook
 * holds too much of. The window cuts a line of its notice at 300 characters
 * and the line starts with a path, so the message is short, begins with what
 * to do, and the detail is in `expected`.
 */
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

/**
 * Each reference a file a block names makes, in the order written: those in
 * its name, then those in its text. A name is the path below the path the
 * block names, folders included, as boilerplate renders them. A reference in
 * a name has no place in the file, so it is at the file's start.
 */
function* fileReferences(
  named: string,
  relative: string,
  text: string,
): Generator<TemplateReference> {
  const name = relative === named ? "" : relative.slice(named.length + 1)
  if (name.includes("{{"))
    for (const reference of referencesIn(name)) yield { ...reference, span: LINE_ONE }
  yield* referencesIn(text)
}

/** A file a block names, `relative` to the folder of `runbook`, as a location names it. */
export function namedFileLocation(runbook: string, relative: string): string {
  return posix.join(posix.dirname(runbook), relative)
}

/** From `column` of `line` to the line's end. */
export function pointSpan(line: number, column: number): Span {
  return { start: { line, column }, end: { line: line + 1, column: 1 } }
}

/** The nodes at the top of `root`: its children, a fragment's in its place, as the tree holds them. */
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

/**
 * The keys a props schema reads, from its encoded side. Undefined when the
 * schema takes any key (a record) or its shape cannot be read, so no prop is
 * reported unknown.
 */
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

/**
 * What kind of value a prop holds, as `received` says it: never the text,
 * which may be a secret. An alias's lock may hold any of its schema's
 * encoded values, not only what MDX can write.
 */
function kindOf(value: unknown): string {
  if (typeof value === "string") return "text"
  if (typeof value === "number") return "a number"
  if (typeof value === "boolean" || value === null) return String(value)
  if (Array.isArray(value)) return "a list"
  return typeof value === "object" ? "an object" : typeof value
}

/**
 * What a path a block names is, when the loader didn't find it whole inside
 * the runbook's folder, or found a script file whose bytes are not text
 * (`FileText.notText`) at `path`, or the parse found the files the block
 * names pass the inputs it may read (`RUNBOOK_FILE_LIMITS.inputs`), or the
 * files of the runbook's blocks pass the inputs they may read between them
 * (`runbookInputs`), at `path`.
 */
type BadFileFact =
  | Exclude<FileFact, { readonly _tag: "Found" }>
  | { readonly _tag: "NotText"; readonly notText: NotText; readonly path: string }
  | {
      readonly _tag: "OverLimit"
      readonly limit: "inputs" | "runbookInputs"
      readonly path: string
    }

/** The first of `texts` whose bytes are not text, as a `badFile` fact. */
function notTextIn(texts: ReadonlyArray<FileText>): BadFileFact | undefined {
  for (const { path, notText } of texts)
    if (notText !== undefined) return { _tag: "NotText", notText, path }
  return undefined
}

const MIB = 1024 * 1024

/**
 * The rest of a `badFile` message, after "names <path>": what is wrong, and
 * what a block may name. `fact` is undefined when the path was not read.
 * `noun` is what the block calls the path (`runbookFileNoun`): a missing one
 * is "not found" in those words, as today's app said.
 */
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

/** Why a script file is no text, and what one must be. */
function notTextProblem(notText: NotText): string {
  switch (notText) {
    case "nul":
      return "holds a NUL byte. A script file must be text, with no NUL, so a run runs what Runbooks shows."
    case "notUtf8":
      return "is not UTF-8 text. A script file must be UTF-8 text, so a run runs what Runbooks shows."
  }
}

/** Which limit a path is over, and the most it may be. */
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

/** The runbook's hash, each file's, and one over both, the files in path order. */
function documentHash(source: string, files: ReadonlyMap<RunbookPath, ContentHash>): DocumentHash {
  const runbook = toHash(sha256(source))
  const entries = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const record: Record<RunbookPath, ContentHash> = {}
  for (const [file, hash] of entries) record[file] = hash
  return {
    runbook,
    files: record,
    combined: toHash(sha256(JSON.stringify({ runbook, files: entries }))),
  }
}

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`
