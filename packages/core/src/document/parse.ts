import {
  BlockId,
  type Capability,
  ifClass,
  type IgnoredSetting,
  type NestedReference,
  type ReferenceValue,
  type RunbookFile,
  type RunbookPath,
  type RunbookTexts,
  type ShowCondition,
} from "@runbooks/blocks-core/contract"
import {
  type AnyBlock,
  outputDeclsOf,
  type Registry,
  type Resolved,
  resolveTag,
  scriptSourcesOf,
  templatedProps,
} from "@runbooks/blocks-core/registry"
import { Option, Order, Predicate, Result, Schema, SchemaIssue } from "effect"
import { createHash } from "node:crypto"
import { type Document, isMap, isScalar } from "yaml"
import {
  boilerplateFileIn,
  longFieldNames,
  longFieldNamesInFile,
} from "../domain/boilerplate/formSpec.ts"
import { PatternScope, withPatternScope } from "../domain/boilerplate/goRegex.ts"
import { keepWholeNumbers } from "../domain/boilerplate/goYaml.ts"
import { said, saidPath } from "../domain/boilerplate/said.ts"
import { bugInRunbooksError } from "../errors/bug.ts"
import {
  childrenPropOf,
  classTakes,
  credentialPropOf,
  formatIssue,
  hasFields,
  isShared,
  needsId,
  onlyShows,
  propKeys,
  reachOf,
  readAsOf,
  SHARED_REFERENCES,
  showConditionOf,
  takes,
  type TargetList,
  targetListsOf,
  type TaskProp,
  taskPropsOf,
  withoutCrossChecks,
  writtenProps,
  writtenSchema,
} from "./blockProps.ts"
import { runChecks } from "./checks.ts"
import { type BlockErrorCode, byPlace, type ConfigError, type Span } from "./configError.ts"
import { ContentHash } from "./contentHash.ts"
import {
  type BlockNode,
  type BoundBlock,
  type DocumentHash,
  type EnvFromEntry,
  type FilledTemplate,
  type FrontMatter,
  type NodeName,
  type ParseResult,
  type ReadableProps,
  SharedProps,
  type WrittenInput,
} from "./document.ts"
import {
  andList,
  blockIdOf,
  entryText,
  formReader,
  idsAsWritten,
  idTexts,
  inRepository,
  LINE_ONE,
  literalOf,
  type NamedFile,
  namedFileLocation,
  type OlderProp,
  onlyProvider,
  placeOf,
  pointSpan,
  type PropUse,
  type ReadBlock,
  repeatedIds,
  repositoryRead,
  type RunbookFacts,
  type RunbookRead,
  type ScriptProp,
  type ScriptTexts,
  strings,
  suggestFromOf,
  type Walked,
  type Where,
  type Written,
  type YamlRead,
} from "./facts.ts"
import {
  type FileFact,
  type FileText,
  type NotText,
  RUNBOOK_FILE_LIMITS,
  type RunbookFileLimit,
  type RunbookFolderRead,
} from "./files.ts"
import { error, Findings, warning } from "./findings.ts"
import {
  blockName,
  provides,
  referenceCapabilities,
  referenceGraph,
  type WrittenReference,
} from "./graph.ts"
import { markedOneLine } from "./invisible.ts"
import { refusals } from "./literalOnly.ts"
import { MAX_INLINE_MARKS, MAX_LIST_ITEMS } from "./markdownWork.ts"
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
import { nameTooLong } from "./nameLimit.ts"
import { nearest } from "./nearest.ts"
import { REQUIREMENT_KEY, versionProblem } from "./runbooksVersion.ts"
import { prefillOf } from "./suggestFrom.ts"
import { parentsIn, splitParents } from "./suggestParents.ts"
import {
  distinctOutputs,
  referencesIn,
  type TemplateReference,
  templateReferences,
} from "./templateReferences.ts"
import { tickedTree } from "./ticks.ts"
import { type TreeNode } from "./tree.ts"
import { holdsAction, references as mentionsIn, SHOWN_POLICY, templateOf } from "./valueTemplate.ts"
import { nodeAt, parseYaml, writtenIn, yamlData } from "./yamlData.ts"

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

export { isShownShared, onlyShows, writtenProps, type WrittenProp } from "./blockProps.ts"
export { namedFileLocation, pointSpan } from "./facts.ts"

const toHash = Schema.decodeSync(ContentHash)

const lineIn = (text: string, offset: number): number => text.slice(0, offset).split("\n").length

interface Further {
  readonly name: (texts: RunbookTexts) => ReadonlyArray<RunbookPath>
  readonly at: Omit<NamedFile, "path" | "prop">
  asked: number
  done: boolean
}

class Parse {
  private readonly findings: Findings
  private readonly blocks: Array<ReadBlock | undefined> = []
  private readonly references: WrittenReference[] = []
  private readonly refused = new Set<MdxNode>()
  private topLevel: ReadonlySet<MdxNode> = new Set()
  private readonly named: NamedFile[] = []
  private readonly further = new Map<number, Further>()
  private readonly scriptBlocks = new Set<number>()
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
    this.findings = new Findings(options.file)
  }

  start(): ReadonlyArray<RunbookPath> {
    const { yaml, body } = splitFrontMatter(this.source)
    if (yaml !== undefined) this.frontMatterRead = this.frontMatter(yaml)
    if (this.findings.has("versionRequired")) {
      this.stopped = this.invalid()
      return []
    }

    const parsed = parseMdx(body)
    if ("problem" in parsed) {
      const { reason, at } = parsed.problem
      this.findings.add(error("syntax", reason, { start: at, end: at }))
      this.stopped = this.invalid()
      return []
    }

    if ("tooDeep" in parsed) {
      this.findings.add(
        error(
          "tooDeep",
          `Flatten the runbook: it may nest at most ${MAX_NESTING} levels deep.`,
          parsed.tooDeep,
          {
            expected: `at most ${MAX_NESTING} levels of nesting: each block, element, quote, list, list item and part inside another is a level, and so is each \`[\`, \`{\` and \`(\` inside another in a \`{...}\``,
          },
        ),
      )
      this.stopped = this.invalid()
      return []
    }

    if ("tooSlow" in parsed) {
      const slow = tooSlow(parsed.tooSlow.of)
      this.findings.add(
        error(
          "tooSlow",
          slow.message,
          { start: parsed.tooSlow.at, end: parsed.tooSlow.at },
          {
            expected: slow.expected,
          },
        ),
      )
      this.stopped = this.invalid()
      return []
    }

    for (const refusal of refusals(parsed.tree)) {
      this.refused.add(refusal.node)
      const { element } = refusal
      const tag = element !== undefined && /^[A-Z]/.test(element) ? element : undefined
      this.findings.add(
        error("notAllowed", refusal.message, spanOf(refusal.node), {
          ...(tag !== undefined ? { block: { tag } } : {}),
          ...(refusal.prop !== undefined ? { prop: refusal.prop } : {}),
        }),
      )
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

  private read(walked: ReadonlyArray<ReadBlock | undefined> = this.blocks): RunbookRead {
    const blocks = walked.filter((block) => block !== undefined)
    const byId = new Map<BlockId, ReadBlock>()
    for (const block of blocks) {
      const { id } = block.node
      if (id !== undefined && !byId.has(id)) byId.set(id, block)
    }
    return {
      file: this.options.file,
      registry: this.registry,
      taskProps: this.taskProps,
      targetLists: this.targetLists,
      blocks,
      byId,
    }
  }

  readsFolder(): boolean {
    return this.scriptBlocks.size > 0
  }

  finish(files: ReadonlyMap<RunbookPath, FileFact>, folder?: RunbookFolderRead): ParseResult {
    if (this.stopped !== undefined) return this.stopped
    while (this.more(files).named > 0);
    const {
      blocks: filled,
      unread,
      templateFiles,
      scriptFiles,
      ...found
    } = readFiles(this.options.file, this.blocks, this.named, files, this.findings)
    const { hashes, texts, fileBytes } = found
    const fieldsOf = formReader(texts, unread)
    const read = this.read(filled)
    const blocks = read.blocks.map((block) => block.node)
    const ignored = ignoredSettingsOf(read.blocks, texts)
    const refused = new Set<string>()
    const edges = referenceGraph(
      blocks,
      this.toCheck(read.blocks, templateFiles, fieldsOf),
      this.registry,
      this.options.file,
      (code, message, span, more) => {
        if (more.prop !== undefined && this.taskProps.has(more.prop))
          refused.add(placeOf(more.prop, span))
        this.findings.add(error(code, message, span, more))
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
      this.findings,
    )
    if (this.findings.refuses()) return this.invalid(read)
    const order = byPlace(this.options.file)
    const { errors, more } = this.findings.listedErrors(read)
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
        file: this.options.file,
        frontMatter: this.frontMatterRead,
        tree: tickedTree(
          this.tree,
          {},
          (index) => filled[index]?.node.id ?? filled[index]?.node.tag,
        ),
        blocks: blocks.map((walked) =>
          nodeOf(
            walked,
            this.named.flatMap((named) => (named.index === walked.index ? [named.path] : [])),
            [...new Set([...errorsOf(walked.index), ...idErrorsFor(walked.index)])].sort(
              (a, b) => Number(a === more?.error) - Number(b === more?.error) || order(a, b),
            ),
            !unread.has(walked.index),
          ),
        ),
        edges,
        hash: documentHash(this.source, hashes),
        warnings: this.findings.listedWarnings(read),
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

  private movedTargets(
    { blocks, targetLists, taskProps }: RunbookRead,
    index: number,
    key: string,
    written: ReadonlyMap<string, Written>,
    aliases: ReadonlyArray<OlderProp>,
  ): string {
    const names = strings(written.get(key)?.value)
    const moved = targetLists.find(({ before }) => before === key)
    if (names.length === 0 || moved === undefined)
      return `\`${key}\` is part of \`envFrom\` now, and this one names nothing. Remove it.`
    const at = (id: BlockId) => blocks.find((each) => each.node.id === id)?.node
    const lists = (walked: Walked | undefined): boolean =>
      walked !== undefined && reachOf(walked.block)?.taskPropBefore === key
    const own = blocks[index]
    const entries = own?.node.shared.envFrom
    const replaced = [...written.keys()].filter(
      (prop) =>
        prop === "envFrom" || prop === key || aliases.some((alias) => alias.prop.name === prop),
    )
    const named = (entries ?? []).flatMap(({ id }) => (lists(at(id)) ? [id] : []))
    const page = blocks.flatMap(({ node }) =>
      lists(node) && node.id !== undefined ? [node.id] : [],
    )
    const [only, ...others] = named.length > 0 ? named : page
    const ids = idTexts(written.get("envFrom")?.value).map((id) =>
      Option.getOrUndefined(blockIdOf(id)),
    )
    // A replacement for a prop that wasn't read whole would lose what it names.
    const unread =
      own?.wrongShared.has("envFrom") === true ||
      new Set(ids).size < ids.length ||
      [...(own?.leftOut ?? [])].some((prop) => prop === "envFrom" || taskProps.has(prop)) ||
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

  private *toCheck(
    reads: ReadonlyArray<ReadBlock>,
    templateFiles: ReadonlyArray<TemplateFiles>,
    fieldsOf: RunbookFacts["fieldsOf"],
  ): Generator<WrittenReference> {
    yield* this.references
    for (const { named, texts } of templateFiles) {
      const own = textsByPath(texts)
      for (const { path: relative, text } of texts) {
        const inFile = {
          path: relative,
          location: namedFileLocation(this.options.file, relative),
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
      const written = suggestFromOf(read)
      if (written === undefined) continue
      for (const field of fieldsOf(read) ?? []) {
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

  private invalid(read: RunbookRead = this.read()): ParseResult {
    const { errors, more } = this.findings.listedErrors(read)
    const [first, ...rest] = [
      ...errors.map((each) => each.error).sort(byPlace(this.options.file)),
      ...(more === undefined ? [] : [more.error]),
    ]
    if (first === undefined) throw new Error("A runbook was refused with no error that refuses it.")
    return {
      _tag: "Invalid",
      errors: [first, ...rest],
      warnings: this.findings.listedWarnings(read),
    }
  }

  private frontMatter(yaml: string): FrontMatter {
    const {
      doc,
      problems: [problem],
    } = parseYaml(yaml)
    if (problem) {
      this.findings.add(
        error(
          "syntax",
          `The front matter isn't valid YAML: ${problem.reason}.`,
          pointSpan(1 + problem.line, problem.column),
        ),
      )
      return {}
    }
    const data = yamlData(doc)
    if (Result.isFailure(data)) {
      const line = 1 + lineIn(yaml, data.failure.offset)
      this.findings.add(
        error(
          "syntax",
          `The front matter isn't valid YAML: ${data.failure.message}`,
          lineSpan(line),
        ),
      )
      return {}
    }
    const fields = data.success
    if (!Predicate.isObjectOrArray(fields)) return {}
    const record = fields as Record<string, unknown>

    const frontMatter: { runbooks?: string; title?: string } = {}
    if (typeof record.title === "string") frontMatter.title = record.title
    else if ("title" in record)
      this.findings.add(
        warning(
          "ignoredSetting",
          `The front matter's \`title\` is ${kindOf(record.title)}, not text, so it is ignored. Quote it, as in title: "2024".`,
          lineSpan(1 + lineIn(yaml, keyOffset(doc, "title"))),
          undefined,
          undefined,
        ),
      )
    if (REQUIREMENT_KEY in record) {
      const requirement = record[REQUIREMENT_KEY]
      const unmet = versionProblem(requirement, this.options.appVersion)
      if (unmet !== undefined) {
        const line = 1 + lineIn(yaml, keyOffset(doc, REQUIREMENT_KEY))
        this.findings.add(
          error("versionRequired", unmet, lineSpan(line), {
            expected: `a version range such as ${REQUIREMENT_KEY}: ">= 0.28"`,
          }),
        )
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
      this.findings.add(
        error(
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
        ),
      )
      return []
    }
    const { block, locked } = resolved
    const index = this.blocks.push(undefined) - 1

    const { written, leftOut } = this.written(node, tag, index)
    const id = this.id(written, tag, block, span, index)
    const where = { tag, ...(id ? { id: id.asWritten } : {}) }
    const page = ifClass(block, "display")?.page
    if (page !== undefined && !this.topLevel.has(node)) {
      this.findings.add(
        error(
          "nestedPage",
          `A <${tag}> must be at the top level of the runbook, not inside another block or ${page.noun}.`,
          span,
          { block: where, index },
        ),
      )
    }
    const own = propKeys(block.props)
    const childrenProp = childrenPropOf(block)
    const credentialProp = credentialPropOf(block)
    const asWritten = writtenSchema(block)
    const { shared, aliases, input, credentialAlias, uses } = this.sortProps(
      block,
      written,
      index,
      where,
    )
    for (const key of Object.keys(locked)) {
      const prop = written.get(key)
      if (prop) {
        this.findings.add(
          error(
            "lockedProp",
            `<${tag}> sets \`${key}\` itself. Remove the prop, or use <${block.name}>.`,
            prop.span,
            { block: where, prop: key, index },
          ),
        )
      }
    }
    Object.assign(input, locked)

    let children: TreeNode[] = []
    if (block.children.kind === "markdown") children = this.children(node)
    else this.unshownBlocks(node, block.children.kind, where, index)
    const { ok: yamlRead, yaml } =
      block.children.kind === "yaml"
        ? this.yamlChildren(node, block, block.children.prop, input, where, index)
        : { ok: true, yaml: undefined }
    const fence = block.children.kind === "fence" ? lastFence(node) : undefined
    if (fence !== undefined && childrenProp !== undefined) input[childrenProp] = fence.value

    const decoded = this.decodeShared(index, shared, aliases, written, span, where, own)
    const decodedShared = this.withNestedForm(index, block, children, decoded.shared)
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
        yaml,
      )
    }
    const readable: ReadableProps | undefined = Result.isSuccess(props)
      ? { props: props.success, without: new Set() }
      : withoutWrongProps(block, input, props.failure.issue)
    if (readable !== undefined) {
      this.longOutputs(block, readable.props, written, span, where)
      this.nameFiles(index, block, readable.props, written, span, where)
      const known = readable.props as Readonly<Record<string, unknown>>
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
    const scriptFiles = new Set(scripts.flatMap((s) => (s._tag === "File" ? [s.path] : [])))
    const { inputs, templates, scriptProps } = this.readTemplates(
      index,
      block,
      new Set(scripts.flatMap((s) => (s._tag === "Prop" ? [s.prop] : []))),
      input,
      readable,
      shared,
      written,
      fence,
      span,
    )

    this.blocks[index] = {
      node: {
        index,
        tag,
        block,
        ...(id ? { id: id.id, idAsWritten: id.asWritten } : {}),
        props: Result.isSuccess(props) ? props.success : undefined,
        ...(readable === undefined ? {} : { readable }),
        shared: decodedShared,
        inputs,
        templates,
        ...(showWhen !== undefined ? { showWhen } : {}),
        span,
      },
      written,
      uses,
      leftOut,
      wrongShared: decoded.wrong,
      input,
      scriptProps,
      scriptFiles,
      ...(yaml === undefined ? {} : { yaml }),
    }
    return [{ type: "block", index, children }]
  }

  private sortProps(
    block: AnyBlock,
    written: ReadonlyMap<string, Written>,
    index: number,
    where: Where,
  ) {
    const childrenProp = childrenPropOf(block)
    const credentialProp = credentialPropOf(block)
    const own = propKeys(block.props)
    const uses = new Map<string, PropUse>()
    const shared: Record<string, PropValue> = {}
    const aliases: OlderProp[] = []
    const input: Record<string, unknown> = {}
    let credentialAlias: OlderProp | undefined
    for (const [key, prop] of written) {
      if (key === "id") continue
      const taskProp = this.taskProps.get(key)
      const readAs = taskProp === undefined ? undefined : readAsOf(block, taskProp)
      const ownsKey = key !== childrenProp && (own === undefined ? !isShared(key) : own.has(key))
      if (ownsKey) uses.set(key, { _tag: "Own" })
      if (isShared(key) && (ownsKey || takes(block, key))) {
        shared[key] = prop.value
        uses.set(key, { _tag: "Shared", own: ownsKey })
      } else if (!ownsKey && readAs !== undefined && written.has(readAs)) {
        uses.set(key, { _tag: "BothNames", readAs })
        this.findings.add(
          error(
            "badProp",
            `\`${key}\` is the old name of \`${readAs}\`, and the block has both. Write only \`${readAs}\`.`,
            prop.span,
            { block: where, prop: key, index, expected: `only \`${readAs}\`` },
          ),
        )
      } else if (
        taskProp !== undefined &&
        !ownsKey &&
        readAs === credentialProp &&
        readAs !== undefined
      ) {
        uses.set(key, { _tag: "OlderCredential", prop: taskProp })
        credentialAlias = { prop: taskProp, at: prop }
      } else if (taskProp !== undefined && !ownsKey && takes(block, "envFrom")) {
        uses.set(key, { _tag: "OlderSource", prop: taskProp })
        aliases.push({ prop: taskProp, at: prop })
      } else if (key === childrenProp) {
        uses.set(key, { _tag: "OfChildren" })
      } else if (
        !ownsKey &&
        takes(block, "envFrom") &&
        this.targetLists.some(({ before }) => before === key)
      ) {
        uses.set(key, { _tag: "MovedList" })
        this.findings.add(
          error(
            "badProp",
            (read) => this.movedTargets(read, index, key, written, aliases),
            prop.span,
            {
              block: where,
              prop: key,
              index,
            },
          ),
        )
      } else if (!ownsKey) {
        const known = new Map(
          writtenProps(this.registry, block).flatMap((p): Array<[string, string]> => {
            if (p.kind === "id") return []
            return [[p.name, p.kind === "deprecated" ? p.readAs : p.name]]
          }),
        )
        const closest = nearest(key, known.keys())
        const near = closest === undefined ? undefined : known.get(closest)
        uses.set(key, { _tag: "Unknown", near })
      }
      if (ownsKey) input[key] = prop.value
    }
    if (credentialAlias !== undefined && credentialProp !== undefined) {
      this.credentialAlias(credentialAlias, credentialProp, input, where, index)
    }

    return { shared, aliases, input, credentialAlias, uses }
  }

  private nameFiles(
    index: number,
    block: AnyBlock,
    props: unknown,
    written: ReadonlyMap<string, Written>,
    span: Span,
    where: Where,
  ): void {
    const noun = block.runbookFileNoun === undefined ? {} : { noun: block.runbookFileNoun }
    const scriptPaths = scriptPathsOf(block, props)
    for (const file of blockFiles(block, props)) {
      const prop = propNamingFile(block, props, written, file)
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
        name: (texts) => furtherOf(props, texts),
        at: { index, where, span, ...noun },
        asked: 0,
        done: false,
      })
  }

  private readTemplates(
    index: number,
    block: AnyBlock,
    scriptProps: ReadonlySet<string>,
    input: Readonly<Record<string, unknown>>,
    readable: ReadableProps | undefined,
    shared: Readonly<Record<string, PropValue>>,
    written: ReadonlyMap<string, Written>,
    fence: { readonly span: Span } | undefined,
    span: Span,
  ) {
    const childrenProp = childrenPropOf(block)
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
    const scripted: ScriptProp[] = []
    const read = new Set<string>()
    for (const [prop, value] of [...Object.entries(ownRead), ...Object.entries(shared)]) {
      if (read.has(prop)) continue
      read.add(prop)
      const at = written.get(prop)?.span ?? (prop === childrenProp ? fence?.span : undefined)
      if (scriptProps.has(prop)) {
        if (typeof value === "string") scripted.push({ prop, text: value, span: at ?? span })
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
    return { inputs: [...inputs.values()], templates, scriptProps: scripted }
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
      this.findings.add(
        error(
          "badChildren",
          `<${where.tag}> ${reads}, so ${name} in it never appears or runs. Move it out of <${where.tag}>.`,
          spanOf(inner),
          { block: where, index },
        ),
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

  private written(node: MdxNode, tag: string, index: number) {
    const written = new Map<string, Written>()
    const leftOut = new Set<string>()
    for (const attribute of node.attributes ?? []) {
      if (attribute.type !== "mdxJsxAttribute" || !attribute.name) continue
      const value = attributeValue(attribute.value)
      const span = spanOf(attribute)
      if (this.refused.has(attribute) || value === undefined) {
        leftOut.add(attribute.name)
      }
      if (this.refused.has(attribute)) continue
      if (value === undefined) {
        this.findings.add(
          error(
            "badProp",
            `the \`${said(attribute.name)}\` prop of <${tag}> holds a regular expression or a bigint, which no block takes.`,
            span,
            { block: { tag }, prop: attribute.name, index },
          ),
        )
        continue
      }
      written.delete(attribute.name)
      written.set(attribute.name, { value, span })
    }
    return { written, leftOut }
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
          this.findings.add(
            error(
              "nameTooLong",
              `the id "${said(prop.value)}" of <${tag}> ${tooLong}.`,
              prop.span,
              { block: { tag, id: prop.value }, prop: "id" },
            ),
          )
        return { id: id.value, asWritten: prop.value }
      }
      this.findings.add(
        error(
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
        ),
      )
      return undefined
    }
    if (needsId(block)) {
      this.findings.add(
        error(
          "missingId",
          `<${tag}> needs an id, such as id="deploy", so other blocks and the runbook's tests can name it.`,
          span,
          { block: { tag }, prop: "id", index, expected: "a block id" },
        ),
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
      this.findings.add(
        error(
          "nameTooLong",
          `the name of the output "${said(name)}" of <${where.tag}> ${tooLong}.`,
          (prop === undefined ? undefined : written.get(prop)?.span) ?? span,
          { block: where, ...(prop === undefined ? {} : { prop }) },
        ),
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
  ): { readonly ok: boolean; readonly yaml?: YamlRead | undefined } {
    const fence = (node.children ?? []).find(
      (child) => child.type === "code" && (child.lang === "yaml" || child.lang === "yml"),
    )
    if (fence === undefined || typeof fence.value !== "string") return { ok: true }
    const {
      doc,
      lines,
      problems: [problem],
    } = parseYaml(fence.value)
    if (problem) {
      const { start } = spanOf(fence)
      this.findings.add(
        error(
          "badChildren",
          `The YAML in <${where.tag}> isn't valid: ${problem.reason}.`,
          pointSpan(start.line + problem.line, start.column - 1 + problem.column),
          {
            block: where,
            prop,
            index,
          },
        ),
      )
      return { ok: false }
    }
    const data = Result.flatMap(keepWholeNumbers(doc), () => yamlData(doc))
    if (Result.isFailure(data)) {
      this.findings.add(
        error(
          "badChildren",
          `The YAML in <${where.tag}> isn't valid: ${data.failure.message}`,
          lineSpan(spanOf(fence).start.line + lineIn(fence.value, data.failure.offset)),
          { block: where, prop, index },
        ),
      )
      return { ok: false }
    }
    input[prop] = data.success
    const start = spanOf(fence).start
    if (hasFields(block))
      for (const { path, message } of longFieldNames(data.success)) {
        const { line, col } = lines.linePos(nodeAt(doc.contents, path)?.range?.[0] ?? 0)
        this.findings.add(
          error(
            "nameTooLong",
            `The YAML in <${where.tag}> isn't valid: ${message} (at ${path.map(String).join(".")}).`,
            pointSpan(start.line + line, start.column - 1 + col),
            { block: where, prop },
          ),
        )
      }
    return { ok: true, yaml: { doc, lines, start } }
  }

  private credentialAlias(
    { prop: { name, scope }, at: alias }: OlderProp,
    prop: string,
    input: Record<string, unknown>,
    where: Where,
    index: number,
  ): void {
    if (typeof alias.value !== "string" || Option.isNone(blockIdOf(alias.value))) {
      this.findings.add(
        error(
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
        ),
      )
      return
    }
    input[prop] = alias.value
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
    this.blocks[form.node.index] = { ...form, node: { ...form.node, nestedIn: index } }
    const { id, idAsWritten, span } = form.node
    if (id === undefined) return shared
    const named = shared.inputsId ?? []
    if (!named.includes(id))
      this.references.push({
        from: index,
        prop: "inputsId",
        target: id,
        targetAsWritten: idAsWritten ?? id,
        source: { _tag: "Prop", prop: "inputsId", capability: "values" },
        span,
      })
    return { ...shared, inputsId: [...named.filter((other) => other !== id), id] }
  }

  private firstForm(nodes: ReadonlyArray<TreeNode>): ReadBlock | undefined {
    for (const node of nodes) {
      if (node.type !== "block") {
        const found = this.firstForm(node.children ?? [])
        if (found !== undefined) return found
        continue
      }
      const nested = typeof node["index"] === "number" ? this.blocks[node["index"]] : undefined
      if (nested !== undefined && provides(nested.node.block, "values")) return nested
    }
    return undefined
  }

  private decodeShared(
    index: number,
    shared: Record<string, PropValue>,
    aliases: ReadonlyArray<OlderProp>,
    written: ReadonlyMap<string, Written>,
    span: Span,
    where: { readonly tag: string; readonly id?: string },
    own: ReadonlySet<string> | undefined,
  ): { readonly shared: SharedProps; readonly wrong: ReadonlySet<string> } {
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
      this.findings.add(
        error(
          "badProp",
          `\`envFrom\` names ${repeatedIds(repeated, asWritten)} more than once. Name each block once, in the order the run reads them: a later one's variables override an earlier one's.`,
          written.get("envFrom")?.span ?? span,
          { block: where, prop: "envFrom", index, expected: "each block id once" },
        ),
      )
    }
    const read: OlderProp[] = []
    for (const alias of aliases) {
      const { name: key, newer, scope } = alias.prop
      const prop = alias.at
      const named = prop.value
      const id = typeof named === "string" ? blockIdOf(named) : Option.none<BlockId>()
      if (typeof named !== "string" || Option.isNone(id)) {
        const example = `${newer ?? key}="${scope}"`
        this.findings.add(
          error("badProp", `\`${key}\` must be a block id, such as ${example}.`, prop.span, {
            block: where,
            prop: key,
            index,
            expected: "a block id",
            received: kindOf(prop.value),
          }),
        )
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
    return { shared: envFrom.length > 0 ? { ...decoded, envFrom } : decoded, wrong }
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
    yaml?: YamlRead,
  ): void {
    const childrenProp =
      children.kind === "yaml" || children.kind === "fence" ? children.prop : undefined
    const byProp = new Map<string, string[]>()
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
        this.findings.add(
          error(
            "badChildren",
            `The YAML in <${where.tag}> isn't valid: ${message}${at}.`,
            pointSpan(yaml.start.line + line, yaml.start.column - 1 + col),
            { block: where, index, prop },
          ),
        )
        continue
      }
      byProp.set(prop, [...(byProp.get(prop) ?? []), `${message}${at}`])
    }
    for (const [prop, messages] of byProp) {
      if (skip.has(prop)) continue
      if (resolved !== undefined && Object.hasOwn(resolved.locked, prop)) {
        const of = resolved.block.name
        this.findings.add(
          error(
            "badProp",
            `<${where.tag}> sets \`${prop}\` itself, to a value <${of}> refuses: ${messages.join("; ")}. The fault is in how Runbooks defines <${where.tag}>, not in this runbook: use <${of}> and set \`${prop}\` yourself.`,
            fallback,
            { block: where, index, prop, ...receivedOf(resolved.locked[prop]) },
          ),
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
      this.findings.add(
        error(code, message, at ?? fallback, {
          block: where,
          index,
          ...(prop !== "" ? { prop } : {}),
          ...(value !== undefined ? receivedOf(value.value) : {}),
          ...(capability === undefined
            ? {}
            : { suggestion: (read: RunbookRead) => onlyProvider(read, capability, index, prop) }),
        }),
      )
    }
  }

  private duplicateIds(): void {
    const first = new Map<BlockId, Walked>()
    for (const block of this.blocks) {
      const node = block?.node
      if (node?.id === undefined) continue
      const earlier = first.get(node.id)
      if (earlier === undefined) {
        first.set(node.id, node)
        continue
      }
      const line = earlier.span.start.line
      const same = earlier.idAsWritten === node.idAsWritten
      this.findings.add(
        error(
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
        ),
      )
    }
  }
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

function readFiles(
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

function ignoredSettingsOf(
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

/** A replacement that would take a message this far isn't printed: a cut one can't be pasted. */
const MAX_MOVED_MESSAGE = 2_000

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
