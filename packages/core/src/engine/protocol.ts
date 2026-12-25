import { Context, Schema, Struct } from "effect"
import { Rpc, type RpcClient, type RpcClientError, RpcGroup, RpcMiddleware } from "effect/rpc"
import {
  BlockClass,
  BlockId,
  ChoiceEffect,
  LookupFailed,
  MachineEffect,
  MAX_CHOICE_KEY_CHARS,
  RunbookPath,
  ShowCondition,
  TargetNoun,
  TaskLabels,
  TaskFold,
  TaskMessages,
} from "@runbooks/blocks-core/contract"
import {
  Browse,
  ElementTypes,
  FieldValue,
  IconName,
  LengthRule,
  PathKind,
  PlainRule,
  Section,
  Tabs,
} from "@runbooks/blocks-core/form"
import { Blocker, BlockStatus } from "@runbooks/blocks-core/status"
import { CredentialAction, CredentialState, MAX_ROW_NAME } from "../credential/lifecycle.ts"
import { ConfigError, ConfigWarning, Span } from "../document/configError.ts"
import {
  CliInstallError,
  MarkdownNotPreviewed,
  OpenFolderError,
  PickPathError,
  PreviewFailed,
  RemoteSourceError,
  RunbookFileGone,
} from "../errors/index.ts"
import { bugInRunbooksError } from "../errors/bug.ts"
import { ContentHash } from "../document/contentHash.ts"
import { envNameProblem } from "../document/envName.ts"
import { TickKey, TreeNode } from "../document/tree.ts"
import { INVISIBLE_CHARACTER } from "../document/invisible.ts"
import { PlanSummary } from "../domain/plan/summary.ts"
import { SessionName } from "../domain/sessions/names.ts"
import { PATH_MAX } from "../relative-path.ts"
import { RUN_ENV_LIMITS } from "./envLimits.ts"

export type { EngineBridge } from "./pageBridge.ts"

export { RemoteSourceError } from "../errors/index.ts"

export { CliInstallError } from "../errors/index.ts"

export { MarkdownPart, TickKey } from "../document/tree.ts"

export {
  hasChanges,
  PLAN_ACTIONS,
  PlanSummary,
  type PlanAction,
  type PlanAttributeChange,
  type PlanCounts,
  type PlanResourceChange,
  type PlanUnit,
} from "../domain/plan/summary.ts"

export { BlockId, ifClass, MachineEffect, TargetNoun } from "@runbooks/blocks-core/contract"
export { BlockStatus, foldedFindings } from "@runbooks/blocks-core/status"
export { emptyValueOf, PathKind } from "@runbooks/blocks-core/form"

export {
  approvalOf,
  credentialOf,
  drawsChildrenWithErrors,
  fieldsOf,
  holdsSections,
  instructionOf,
  logOf,
  outputsOf,
  pageOf,
  runNeedsInputOf,
  waitingLineOf,
  viewDataDoesOf,
} from "./byClass.ts"

export {
  type CountedStep,
  countSteps,
  framedBlocksIn,
  markedIn,
  statusOf,
  stepNameOf,
  type StepCount,
  stepsAmong,
} from "../stepCount.ts"

export { assetUrl } from "../document/assetUrl.ts"

export { describeShowCondition } from "../document/showCondition.ts"

export { fieldLabel } from "./label.ts"

export { labelInside } from "../relative-path.ts"

export { fullPathIn } from "../domain/files/folderInside.ts"

export type { IconName } from "@runbooks/blocks-core/form"

export {
  SESSION_NAME_MAX_LENGTH,
  SessionName,
  sessionNameProblem,
} from "../domain/sessions/names.ts"

export { MAX_TYPED_TARGET } from "../credential/provider.ts"

export { providerWords } from "../credential/lifecycle.ts"

export {
  machineLogin,
  MAX_UNMET_NAME,
  signInFixes,
  unmetName,
  whyUnreached,
} from "../credential/lifecycle.ts"

export { canSignInWith } from "../credential/lifecycle.ts"

export { MAX_FORM_TARGETS } from "../credential/lifecycle.ts"

export {
  charactersIn,
  holdsInvisibleCharacter,
  INVISIBLE_CHARACTER,
} from "../document/invisible.ts"

export { didYouMean } from "../document/configError.ts"

export { codePointName } from "../document/invisible.ts"

export { markedOneLine } from "../document/invisible.ts"
export { gitRemoteWebHost } from "../domain/git/remote-url.ts"

export { markedOneLineWithin } from "../document/invisible.ts"
export { fileIn, place } from "../document/place.ts"

export {
  eachOnce,
  groupIssues,
  type IssueGroup,
  issueSpots,
  issueWhere,
  tallyProblems,
} from "../document/issueGroups.ts"

export { markedInvisible } from "../document/invisible.ts"

export {
  MAX_SHELL_WORD,
  type ShellPlatform,
  shellPathFor,
  shellQuote,
} from "../domain/exec/blockEnv.ts"

export { recentSessionsOf, runbookNameOf } from "../domain/system/recentSessions.ts"

export { type ScriptCheck, scriptRunningIn, type StopCheck, stopAsk } from "./stopAsk.ts"

export { MAX_MARKS } from "../document/invisible.ts"

export const SessionId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, {
    expected: "a session id",
  }),
).pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const RunId = Schema.NonEmptyString.pipe(Schema.brand("RunId"))
export type RunId = typeof RunId.Type

export const ApprovalId = Schema.NonEmptyString.pipe(Schema.brand("ApprovalId"))
export type ApprovalId = typeof ApprovalId.Type

export const AbsolutePath = Schema.NonEmptyString.check(
  Schema.isPattern(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/, { expected: "an absolute path" }),
)

export const Sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const MAX_VALUES = 256
const MAX_RUN_FILES = 10_000
const MAX_PREVIEW_MARKDOWN_CHARS = 65_536
const MAX_LISTED_FILES = 500
const MAX_FILE_BYTES = 524_288
const MAX_FILES_CHARS = 4_194_304

export const LIMITS = {
  defaultLogLimit: 200,
  maxLogLimit: 5000,
  maxLogLineLength: 16_384,
  maxWaitMillis: 50_000,
  defaultWaitMillis: 30_000,
  maxRunLogLines: 10_000,
  maxRunLogChars: 2_097_152,
  maxRunFiles: MAX_RUN_FILES,
  maxFindingsChars: 65_536,
  maxPlanChars: 1_048_576,
  maxNotices: 4,
  maxNoticeChars: 4_096,
  maxQuestionChars: PATH_MAX,
  maxChoiceKeyChars: MAX_CHOICE_KEY_CHARS,
  keptEvents: 10_000,
  keptEventChars: 8_388_608,
  maxLogBatchChars: 65_536,
  defaultEventPage: 100,
  maxEventPage: 1_000,
  maxEventPageChars: 262_144,
  maxValues: MAX_VALUES,
  maxValuesChars: 1_048_576,
  maxDiffChars: 65_536,
  maxScriptChars: 1_048_576,
  maxViewDataChars: 524_288,
  maxSessionViewDataChars: 8_388_608,
  viewDataTimeLimitMillis: 10_000,
  viewDataEveryMillis: 250,
  maxLookupRequestChars: 4_096,
  maxLookupReplyChars: 524_288,
  lookupTimeLimitMillis: 60_000,
  maxLookupsInFlight: 4,
  maxSuggestQueryChars: 256,
  maxSuggestions: 50,
  suggestWaitMillis: 30_000,
  maxSuggestReadsInFlight: 4,
  /** GitHub's limit on a pull request's body; counted here in UTF-16 code units, as a string's length counts them. */
  maxPreviewMarkdownChars: MAX_PREVIEW_MARKDOWN_CHARS,
  maxPreviewTreeChars: 24 * MAX_PREVIEW_MARKDOWN_CHARS,
  previewTimeLimitMillis: 2_000,
  maxRenderWaitMillis: 4_000,
  maxFollowedSubmits: 100,
  maxNamedSubmits: 100,
  maxInvisibleCharacters: 100,
  maxNextRunScripts: 4,
  maxNextRunEnv: MAX_VALUES,
  maxEnvParts: MAX_VALUES,
  maxNextRunChars: 65_536,
  maxGeneratedFiles: 500,
  maxGeneratedFileBytes: MAX_FILE_BYTES,
  maxGeneratedChars: MAX_FILES_CHARS,
  maxRepositoryChanges: MAX_LISTED_FILES,
  maxRepositoryFileBytes: MAX_FILE_BYTES,
  maxRepositoryDiffChars: MAX_FILES_CHARS,
  maxRepositoryEntries: 1000,
  maxRenderedFiles: MAX_RUN_FILES,
  maxRenderedBytes: 67_108_864,
  maxRenderMemoryBytes: 1_073_741_824,
  maxNextFiles: MAX_LISTED_FILES,
  maxNextFileBytes: MAX_FILE_BYTES,
  maxNextFileLines: 5_000,
  maxNextFilesLines: 20_000,
  maxNextFilesChars: 1_048_576,
  maxSavedSessions: 200,
  maxListedTitleChars: 200,
  maxLaunchFolderLength: PATH_MAX,
  maxRemoteSourceLength: PATH_MAX,
  maxTrustChanges: 20,
  maxTrustChangePathChars: 1_024,
  maxPickedPathLength: PATH_MAX,
} as const

export const NextRunVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)).pipe(
  Schema.brand("NextRunVersion"),
)
export type NextRunVersion = typeof NextRunVersion.Type

export const SubmitName = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
).pipe(Schema.brand("SubmitName"))
export type SubmitName = typeof SubmitName.Type

export const NextFilesVersion = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)).pipe(
  Schema.brand("NextFilesVersion"),
)
export type NextFilesVersion = typeof NextFilesVersion.Type

const LogLimit = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(LIMITS.maxLogLimit),
)
const LogOffset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const Origin = Schema.Literals(["person", "agent"])
export type Origin = typeof Origin.Type

export class Caller extends Context.Service<Caller, { readonly origin: Origin }>()(
  "@runbooks/core/engine/Caller",
) {}

export class CallerMiddleware extends RpcMiddleware.Service<
  CallerMiddleware,
  { provides: Caller }
>()("@runbooks/core/engine/CallerMiddleware") {}

const Visible = <S extends Schema.Top>(value: S) =>
  Schema.Union([Schema.TaggedStruct("Shown", { value }), Schema.TaggedStruct("Hidden", {})])

export const OutputView = Visible(Schema.String).annotate({ identifier: "OutputView" })
export type OutputView = typeof OutputView.Type

export const PartState = Schema.Union([
  Schema.TaggedStruct("Ready", { value: Visible(Schema.String) }),
  Schema.TaggedStruct("Waiting", { block: BlockId, key: Schema.String }),
  Schema.TaggedStruct("Rendering", {}),
  Schema.TaggedStruct("Failed", {}),
  Schema.TaggedStruct("Entered", { value: Visible(Schema.String) }),
])
export type PartState = typeof PartState.Type

export const ValuePart = Schema.Union([
  Schema.TaggedStruct("Text", { text: Schema.String }),
  Schema.TaggedStruct("Part", {
    key: Schema.String,
    label: Schema.String,
    written: Schema.String,
    sensitive: Schema.Boolean,
    state: PartState,
  }),
]).annotate({ identifier: "ValuePart" })
export type ValuePart = typeof ValuePart.Type

export const ValueLine = Schema.Struct({
  key: Schema.optionalKey(Schema.Array(ValuePart)),
  value: Schema.Array(ValuePart),
}).annotate({ identifier: "ValueLine" })
export type ValueLine = typeof ValueLine.Type

export const ValidationView = Schema.Union([
  PlainRule,
  LengthRule,
  Schema.Struct({
    kind: Schema.Literal("regex"),
    pattern: Schema.String,
    message: Schema.optionalKey(Schema.String),
  }),
]).annotate({ identifier: "ValidationView" })
export type ValidationView = typeof ValidationView.Type

const FieldValueView = Visible(FieldValue).annotate({ identifier: "FieldValueView" })

const shownOptions = {
  options: Schema.optionalKey(Schema.Array(Schema.String)),
  optionLabels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
}

const fieldViewFields = {
  name: Schema.String,
  description: TreeNode,
  descriptionAsTip: Schema.optionalKey(Schema.Literal(true)),
  required: Schema.Boolean,
  sensitive: Schema.Boolean,
  section: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(FieldValueView),
  default: Schema.optionalKey(FieldValue),
  linkedDefault: Schema.Boolean,
  readOnly: Schema.optionalKey(Schema.Literals(["locked", "inherited", "view"])),
  setBy: Schema.optionalKey(Schema.Literal("person")),
  error: Schema.optionalKey(Schema.String),
  validations: Schema.Array(ValidationView),
  reviewed: Schema.Boolean,
  resolvedValue: Schema.optionalKey(FieldValueView),
  unresolved: Schema.Array(Schema.String),
  fromEarlierRun: Schema.optionalKey(Schema.NonEmptyArray(BlockId)),
  optionsWaitFor: Schema.optionalKey(Schema.NonEmptyArray(BlockId)),
  parts: Schema.optionalKey(Schema.Array(ValueLine)),
}

const suggestView = Schema.optionalKey(
  Schema.Struct({
    block: BlockId,
    list: Schema.String,
    value: Schema.Literals(["id", "name"]),
    prefill: Schema.optionalKey(Schema.Literal("current")),
  }),
)

const partCount = (lines: ReadonlyArray<ValueLine>): number =>
  lines.flatMap(({ key = [], value }) => [...key, ...value]).filter(({ _tag }) => _tag === "Part")
    .length

const fieldKeepsBack = Schema.makeFilter(
  (view: {
    readonly sensitive: boolean
    readonly readOnly?: string
    readonly default?: unknown
    readonly linkedDefault: boolean
    readonly parts?: ReadonlyArray<ValueLine>
  }) => {
    const kept = view.sensitive || view.readOnly === "inherited"
    if (kept && (view.default !== undefined || view.parts !== undefined))
      return "Expected no default and no parts of a sensitive or an inherited field."
    if (view.linkedDefault && view.default === undefined)
      return "Expected a linked default only with the default it is of."
    const count = partCount(view.parts ?? [])
    return count > LIMITS.maxValues
      ? `Expected at most ${LIMITS.maxValues} parts, got ${count}.`
      : undefined
  },
)

export const FieldView = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("string"),
    ...fieldViewFields,
    multiline: Schema.optionalKey(Schema.Literal(true)),
    markdown: Schema.optionalKey(Schema.Literal(true)),
    placeholder: Schema.optionalKey(Schema.String),
    browse: Browse,
    suggest: suggestView,
  }),
  Schema.Struct({ type: Schema.Literals(["int", "float", "bool"]), ...fieldViewFields }),
  Schema.Struct({
    type: Schema.Literal("enum"),
    ...fieldViewFields,
    ...shownOptions,
    tabs: Tabs,
  }),
  Schema.Struct({
    type: Schema.Literal("list"),
    ...fieldViewFields,
    items: Schema.optionalKey(
      Schema.Union([
        Schema.TaggedStruct("Choices", shownOptions),
        Schema.TaggedStruct("Tuple", { schema: ElementTypes }),
      ]),
    ),
    suggest: suggestView,
  }),
  Schema.Struct({
    type: Schema.Literal("map"),
    ...fieldViewFields,
    schema: Schema.optionalKey(ElementTypes),
    schemaInstanceLabel: Schema.optionalKey(Schema.String),
  }),
])
  .check(fieldKeepsBack)
  .annotate({ identifier: "FieldView" })
export type FieldView = typeof FieldView.Type

export const LogLine = Schema.Struct({
  stream: Schema.Literals(["stdout", "stderr"]),
  text: Schema.String.check(Schema.isMaxLength(LIMITS.maxLogLineLength)),
  at: Schema.DateTimeUtc,
})
export type LogLine = typeof LogLine.Type

export const LogPage = Schema.Struct({
  run: RunId,
  offset: LogOffset,
  total: LogOffset,
  lines: Schema.Array(LogLine),
})
export type LogPage = typeof LogPage.Type

export const APPROVED_CREDENTIAL_ACTIONS = [
  "Confirm",
  "SignIn",
  "ChooseTarget",
  "ChangeTarget",
  "Switch",
  "SignInTo",
  "SignOut",
] as const satisfies ReadonlyArray<CredentialAction["_tag"]>

export const NEVER_WAITING_CREDENTIAL_ACTIONS = [
  "Decline",
  "Cancel",
  "CheckAgain",
] as const satisfies ReadonlyArray<
  Exclude<CredentialAction["_tag"], (typeof APPROVED_CREDENTIAL_ACTIONS)[number]>
>

export const RunApproval = Schema.Struct({
  approval: ApprovalId,
  block: BlockId,
  action: Schema.Literal("run"),
  nextRunVersion: Schema.optionalKey(NextRunVersion),
  answer: Schema.optionalKey(Schema.Struct({ choice: Schema.String, does: Schema.String })),
  nextFilesVersion: Schema.optionalKey(NextFilesVersion),
})

const TargetText = Schema.String.check(Schema.isMaxLength(MAX_ROW_NAME))

export const ApprovalTarget = Schema.Struct({
  level: Schema.optionalKey(TargetText),
  role: Schema.optionalKey(TargetText),
  id: Schema.optionalKey(Schema.NullOr(TargetText)),
  name: Schema.optionalKey(TargetText),
})

export type ApprovalTarget = typeof ApprovalTarget.Type

export const CredentialApproval = Schema.Struct({
  approval: ApprovalId,
  block: BlockId,
  action: Schema.Literals(APPROVED_CREDENTIAL_ACTIONS),
  target: Schema.optionalKey(ApprovalTarget),
})

const stopApproval = <A extends "cancel" | "reset">(action: A) =>
  Schema.Struct({ approval: ApprovalId, block: BlockId, action: Schema.Literal(action) })

const CancelApproval = stopApproval("cancel")
const ResetApproval = stopApproval("reset")
const TaskApproval = Schema.Union([RunApproval, CancelApproval, ResetApproval])
export const isTaskApproval = Schema.is(TaskApproval)

export const Approval = Schema.Union([...TaskApproval.members, CredentialApproval])
export type Approval = typeof Approval.Type

export const BlockAction = Schema.Literals([
  "run",
  "cancel",
  "reset",
  "setValues",
  "confirmValues",
  "credential",
])
export type BlockAction = typeof BlockAction.Type

const QuestionText = Schema.String.check(Schema.isMaxLength(LIMITS.maxQuestionChars))

const Subject = QuestionText.check(Schema.isMinLength(1))

const NoticeText = Schema.String.check(Schema.isMaxLength(LIMITS.maxNoticeChars))

const NoticeView = Schema.Struct({ heading: NoticeText, message: NoticeText }).annotate({
  identifier: "NoticeView",
})

const ChoiceKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(LIMITS.maxChoiceKeyChars),
)

const ChoiceEffects = Schema.NonEmptyArray(ChoiceEffect)

export const ChoiceView = Schema.Union([
  Schema.Struct({
    key: ChoiceKey,
    label: Schema.String,
    personOnly: Schema.Literal(true),
    destructive: Schema.optionalKey(Schema.Literal(true)),
    effects: Schema.optionalKey(ChoiceEffects),
  }),
  Schema.Struct({
    key: ChoiceKey,
    label: Schema.String,
    does: Schema.String,
  }),
]).annotate({ identifier: "ChoiceView" })
export type ChoiceView = typeof ChoiceView.Type

export const QuestionView = Schema.Struct({
  subject: QuestionText,
  subjectLabel: Schema.optionalKey(QuestionText),
  heading: QuestionText,
  message: QuestionText,
  choices: Schema.NonEmptyArray(ChoiceView).check(
    Schema.makeFilter((choices: ReadonlyArray<ChoiceView>) =>
      new Set(choices.map(({ key }) => key)).size === choices.length
        ? undefined
        : "Expected each choice's key once.",
    ),
  ),
  origin: Origin,
})
export type QuestionView = typeof QuestionView.Type

const choice = ChoiceKey.annotate({
  description:
    "The key of one of the choices the block's question offers (get_block's question.choices). An agent's choice that is personOnly is Forbidden; one the block doesn't offer is Refused NotOffered.",
})

export const Answer = Schema.Union([
  Schema.Struct({
    choice,
    subject: Subject.annotate({
      description:
        "What the question the block asks is about (get_block's question.subject): the answer is to that question only. If the block no longer asks it, the block asks again about what the run meets, or, with nothing to ask, the run is Refused QuestionGone.",
    }),
  }),
  Schema.Struct({
    choice,
    ahead: Schema.Literal(true).annotate({
      description:
        "Answer ahead, with no question asked: for whatever the run meets, unseen. It skips the question and its checks, so send it only as your own explicit answer to any question the block may ask; to answer the question the block asks, send its subject instead.",
    }),
  }),
])
export type Answer = typeof Answer.Type

const everyClass = <S extends { readonly Type: { readonly class: BlockClass } }>(
  shown: S &
    ([Exclude<BlockClass, S["Type"]["class"]>] extends [never]
      ? unknown
      : { readonly "a block class with no member": Exclude<BlockClass, S["Type"]["class"]> }),
): S => shown

const summaryHead = <C extends BlockClass>(blockClass: C) => ({
  block: BlockId,
  tag: Schema.String,
  class: Schema.Literal(blockClass),
  title: Schema.optionalKey(Schema.String),
})

const summaryTail = {
  actions: Schema.Array(BlockAction).annotate({ identifier: "Actions" }),
  hidden: Schema.optionalKey(Schema.Literal(true)),
  markedDone: Schema.optionalKey(Schema.Literal(true)),
}

const lifecycle = { status: BlockStatus }

const DisplaySummary = Schema.Struct({ ...summaryHead("display"), ...summaryTail })

const needsInput = {
  runNeedsInput: Schema.optionalKey(
    Schema.Literal(true).annotate({
      identifier: "RunNeedsInput",
      description:
        "Present while the block's own fields, empty or invalid, are all that hold its run, or a form's submit. Its `actions` still lack `run`, and run_block is refused with NeedsInput, naming the fields, until they are filled.",
    }),
  ),
}

const FormSummary = Schema.Struct({
  ...summaryHead("form"),
  ...lifecycle,
  approval: Schema.optionalKey(ResetApproval),
  ...needsInput,
  ...summaryTail,
})

const TaskSummary = Schema.Struct({
  ...summaryHead("task"),
  ...lifecycle,
  approval: Schema.optionalKey(TaskApproval),
  question: Schema.optionalKey(QuestionView),
  ...needsInput,
  ...summaryTail,
})

const CredentialSummary = Schema.Struct({
  ...summaryHead("credential"),
  ...lifecycle,
  approval: Schema.optionalKey(CredentialApproval),
  ...summaryTail,
})

export const BlockSummary = everyClass(
  Schema.Union([DisplaySummary, FormSummary, TaskSummary, CredentialSummary]),
)
export type BlockSummary = typeof BlockSummary.Type

export const FileChange = Schema.Struct({
  path: AbsolutePath,
  change: Schema.Literals(["created", "modified", "deleted"]),
})
export type FileChange = typeof FileChange.Type

export const InstructionStep = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("text"),
    markdown: Schema.String,
    tree: Schema.optionalKey(TreeNode),
  }),
  Schema.Struct({ kind: Schema.Literal("code"), language: Schema.String, code: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("link"), label: Schema.String, url: Schema.String }),
])

export const Instruction = Schema.Array(InstructionStep).annotate({ identifier: "Instruction" })
export type Instruction = typeof Instruction.Type

export const DiffLine = Schema.Struct({
  kind: Schema.Literals(["context", "deletion", "addition"]),
  text: Schema.String,
})
export type DiffLine = typeof DiffLine.Type

const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const DiffHunk = Schema.Struct({
  heldLine: LineNumber,
  diskLine: LineNumber,
  lines: Schema.NonEmptyArray(DiffLine),
})
export type DiffHunk = typeof DiffHunk.Type

export const FileOnDisk = Schema.Union([
  Schema.TaggedStruct("Changed", {
    path: RunbookPath,
    change: FileChange.fields.change,
    hunks: Schema.Array(DiffHunk),
  }),
  Schema.TaggedStruct("Unreadable", { path: RunbookPath, reason: Schema.String }),
])
export type FileOnDisk = typeof FileOnDisk.Type

const diffChars = (files: ReadonlyArray<FileOnDisk>): number =>
  files.reduce(
    (total, file) =>
      file._tag === "Changed"
        ? file.hunks.reduce(
            (sum, hunk) => hunk.lines.reduce((chars, line) => chars + line.text.length + 1, sum),
            total + file.path.length,
          )
        : total + file.path.length + file.reason.length,
    0,
  )

export const FilesOnDisk = Schema.Struct({
  hash: ContentHash,
  files: Schema.NonEmptyArray(FileOnDisk),
  truncated: Schema.optionalKey(Schema.Literal(true)),
})
  .check(
    Schema.makeFilter((onDisk: { readonly files: ReadonlyArray<FileOnDisk> }) =>
      diffChars(onDisk.files) <= LIMITS.maxDiffChars
        ? undefined
        : `Expected at most ${LIMITS.maxDiffChars} characters of paths, reasons and lines.`,
    ),
  )
  .annotate({ identifier: "FilesOnDisk" })
export type FilesOnDisk = typeof FilesOnDisk.Type

type ViewDataKind = { readonly passed?: true }

const mostViewDataChars = ({ passed }: ViewDataKind): number =>
  passed === true ? LIMITS.maxValuesChars : LIMITS.maxViewDataChars

export const viewDataFits = (read: ViewDataKind & { readonly data: Schema.Json }): boolean =>
  JSON.stringify(read.data).length <= mostViewDataChars(read)

export const ViewDataRead = Schema.TaggedStruct("Read", {
  data: Schema.Json,
  passed: Schema.optionalKey(Schema.Literal(true)),
}).check(
  Schema.makeFilter((read) =>
    viewDataFits(read)
      ? undefined
      : `Expected view data of at most ${mostViewDataChars(read)} characters as JSON.`,
  ),
)

export const ViewDataView = Schema.Union([
  Schema.TaggedStruct("Waiting", { by: Schema.NonEmptyArray(Blocker) }),
  Schema.TaggedStruct("Reading", {}),
  ViewDataRead,
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("SessionFull", {}),
  Schema.TaggedStruct("Unencodable", {}),
  Schema.TaggedStruct("ReadFailed", {}),
  Schema.TaggedStruct("TookTooLong", {}),
]).annotate({ identifier: "ViewDataView" })
export type ViewDataView = typeof ViewDataView.Type

export type ViewDataDecoded<V> =
  | Exclude<ViewDataView, { readonly _tag: "Read" }>
  | { readonly _tag: "Read"; readonly data: V }

export const PlanView = Schema.Struct({
  summary: PlanSummary.check(
    Schema.makeFilter((summary: PlanSummary) =>
      JSON.stringify(summary).length <= LIMITS.maxPlanChars
        ? undefined
        : `Expected a plan of at most ${LIMITS.maxPlanChars} characters as JSON.`,
    ),
  ),
  fromEarlierRun: Schema.optionalKey(Schema.Literal(true)),
})
export type PlanView = typeof PlanView.Type

const viewKeys = {
  sequence: Schema.optionalKey(Sequence.annotate({ identifier: "Sequence" })),
  hiddenBy: Schema.optionalKey(Schema.String),
  heldInView: Schema.optionalKey(Schema.Literal(true)),
  instruction: Schema.optionalKey(Instruction),
  labels: Schema.optionalKey(TaskLabels),
  log: Schema.optionalKey(LogPage),
  outputs: Schema.Record(Schema.String, OutputView).annotate({ identifier: "Outputs" }),
  keptOutputs: Schema.optionalKey(Schema.Literal(true)),
  fromEarlierRun: Schema.optionalKey(Schema.Literal(true)),
  fields: Schema.optionalKey(Schema.Array(FieldView)),
  sections: Schema.optionalKey(Schema.Array(Section).annotate({ identifier: "Sections" })),
  credential: Schema.optionalKey(CredentialState),
  targetNoun: Schema.optionalKey(TargetNoun),
  /** The login saved with the session is checked again, or waits for the sign-ins it reads to be. The block isn't signed in yet, and what needs it still waits. */
  checkingSavedLogin: Schema.optionalKey(Schema.Literal(true)),
  signingOut: Schema.optionalKey(Schema.Literal(true)),
  credentialActions: Schema.optionalKey(
    Schema.NonEmptyArray(
      Schema.Literals([...APPROVED_CREDENTIAL_ACTIONS, ...NEVER_WAITING_CREDENTIAL_ACTIONS]),
    ),
  ),
  files: Schema.optionalKey(Schema.Array(FileChange).check(Schema.isMaxLength(LIMITS.maxRunFiles))),
  filesTruncated: Schema.optionalKey(Schema.Literal(true)),
  findings: Schema.optionalKey(
    Schema.Json.check(
      Schema.makeFilter((findings: Schema.Json) =>
        JSON.stringify(findings).length <= LIMITS.maxFindingsChars
          ? undefined
          : `Expected findings of at most ${LIMITS.maxFindingsChars} characters as JSON.`,
      ),
    ),
  ),
  plan: Schema.optionalKey(PlanView),
  checkingSignIns: Schema.optionalKey(Schema.NonEmptyArray(BlockId)),
  waitsForSubmit: Schema.optionalKey(Schema.NonEmptyArray(Blocker)),
  filesOnDisk: Schema.optionalKey(FilesOnDisk),
  viewData: Schema.optionalKey(ViewDataView),
  notices: Schema.optionalKey(
    Schema.NonEmptyArray(NoticeView).check(Schema.isMaxLength(LIMITS.maxNotices)),
  ),
}

export const BlockView = everyClass(
  Schema.Union([
    Schema.Struct({
      ...DisplaySummary.fields,
      ...Struct.pick(viewKeys, ["sequence", "hiddenBy", "filesOnDisk", "viewData"]),
    }),
    Schema.Struct({
      ...FormSummary.fields,
      ...Struct.pick(viewKeys, [
        "sequence",
        "hiddenBy",
        "outputs",
        "fields",
        "sections",
        "filesOnDisk",
        "viewData",
      ]),
    }),
    Schema.Struct({
      ...TaskSummary.fields,
      ...Struct.pick(viewKeys, [
        "sequence",
        "hiddenBy",
        "heldInView",
        "instruction",
        "labels",
        "log",
        "outputs",
        "keptOutputs",
        "fromEarlierRun",
        "fields",
        "sections",
        "files",
        "filesTruncated",
        "findings",
        "plan",
        "checkingSignIns",
        "waitsForSubmit",
        "filesOnDisk",
        "viewData",
        "notices",
      ]),
    }),
    Schema.Struct({
      ...CredentialSummary.fields,
      ...Struct.pick(viewKeys, [
        "sequence",
        "hiddenBy",
        "instruction",
        "outputs",
        "credential",
        "targetNoun",
        "checkingSavedLogin",
        "signingOut",
        "credentialActions",
        "filesOnDisk",
      ]),
    }),
  ]),
)
export type BlockView = typeof BlockView.Type

export const MarkdownTrees = Schema.Record(Schema.String, TreeNode)
export type MarkdownTrees = typeof MarkdownTrees.Type

export const InvisibleCharacter = Schema.Struct({
  line: LineNumber,
  column: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  codePoint: Schema.Int.check(
    Schema.makeFilter((codePoint: number) =>
      codePoint >= 0 &&
      codePoint <= 0x10ffff &&
      INVISIBLE_CHARACTER.test(String.fromCodePoint(codePoint))
        ? undefined
        : "Expected the code point of an invisible character (INVISIBLE_CHARACTER).",
    ),
  ),
})
export type InvisibleCharacter = typeof InvisibleCharacter.Type

export const NextRunScript = Schema.Struct({
  source: Schema.Union([
    Schema.TaggedStruct("Prop", { prop: Schema.String }),
    Schema.TaggedStruct("File", { path: RunbookPath }),
  ]),
  language: Schema.String,
  lines: LineNumber,
  invisible: Schema.Array(InvisibleCharacter).check(
    Schema.isMaxLength(LIMITS.maxInvisibleCharacters),
  ),
  invisibleCut: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
}).check(
  Schema.makeFilter(
    (script: {
      readonly lines: number
      readonly invisible: ReadonlyArray<InvisibleCharacter>
      readonly invisibleCut?: number
    }) => {
      const { lines, invisible, invisibleCut } = script
      if (invisibleCut !== undefined && invisible.length < LIMITS.maxInvisibleCharacters)
        return `Expected invisibleCut only after ${LIMITS.maxInvisibleCharacters} invisible characters.`
      let before: InvisibleCharacter | undefined
      for (const found of invisible) {
        const inOrder =
          before === undefined ||
          found.line > before.line ||
          (found.line === before.line && found.column > before.column)
        if (!inOrder || found.line > lines)
          return `Expected invisible characters in order, each on one of the script's ${lines} lines.`
        before = found
      }
      return undefined
    },
  ),
)
export type NextRunScript = typeof NextRunScript.Type

export const ReferenceSource = Schema.Union([
  Schema.TaggedStruct("Input", { path: Schema.NonEmptyArray(Schema.String) }),
  Schema.TaggedStruct("Output", { block: BlockId, key: Schema.String }),
])
export type ReferenceSource = typeof ReferenceSource.Type

export const EnteredValue = Schema.Union([
  Schema.TaggedStruct("Shown", { value: Schema.String }),
  Schema.TaggedStruct("Hidden", {}),
  Schema.TaggedStruct("Skipped", {}),
])
export type EnteredValue = typeof EnteredValue.Type

export const ReferenceState = Schema.Union([
  Schema.TaggedStruct("Shown", { value: Schema.String }),
  Schema.TaggedStruct("Hidden", {}),
  Schema.TaggedStruct("Waiting", {}),
  Schema.TaggedStruct("Missing", {}),
  Schema.TaggedStruct("Skipped", {}),
  Schema.TaggedStruct("Entered", { value: EnteredValue }),
])
export type ReferenceState = typeof ReferenceState.Type

export const EnvPart = Schema.Union([
  Schema.TaggedStruct("Text", { text: Schema.NonEmptyString }),
  Schema.TaggedStruct("Reference", { source: ReferenceSource, state: ReferenceState }).check(
    Schema.makeFilter(
      (reference: {
        readonly source: { readonly _tag: string }
        readonly state: { readonly _tag: string }
      }) =>
        reference.state._tag !== "Entered" || reference.source._tag === "Output"
          ? undefined
          : "Expected Entered only on an output's reference.",
    ),
  ),
])
export type EnvPart = typeof EnvPart.Type

export const isHidden = (state: ReferenceState): boolean =>
  state._tag === "Hidden" || (state._tag === "Entered" && state.value._tag === "Hidden")

export const EnvVariable = Schema.Struct({
  name: Schema.String.check(
    Schema.makeFilter((name: string) =>
      envNameProblem(name) === undefined
        ? undefined
        : "Expected a variable the block's env may set: letters, digits and _, not a reserved name.",
    ),
  ),
  parts: Schema.Array(EnvPart).check(Schema.isMaxLength(LIMITS.maxEnvParts)),
  tooLarge: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(RUN_ENV_LIMITS.variableBytes)),
  ),
}).check(
  Schema.makeFilter(
    (variable: { readonly parts: ReadonlyArray<EnvPart>; readonly tooLarge?: number }) =>
      variable.tooLarge === undefined ||
      variable.parts.every((part) => part._tag === "Text" || !isHidden(part.state))
        ? undefined
        : "Expected tooLarge only on a variable that reads no Hidden value.",
  ),
)
export type EnvVariable = typeof EnvVariable.Type

export const NextRun = Schema.Struct({
  version: NextRunVersion,
  document: ContentHash,
  scripts: Schema.NonEmptyArray(NextRunScript).check(Schema.isMaxLength(LIMITS.maxNextRunScripts)),
  env: Schema.Array(EnvVariable).check(Schema.isMaxLength(LIMITS.maxNextRunEnv)),
}).check(
  Schema.makeFilter((next: { readonly env: ReadonlyArray<{ readonly name: string }> }) => {
    if (new Set(next.env.map(({ name }) => name)).size !== next.env.length)
      return "Expected each env variable once."
    // Its size only: the error never quotes the next run, whose values may hold a secret.
    const chars = JSON.stringify(next).length
    return chars > LIMITS.maxNextRunChars
      ? `Expected a next run of at most ${LIMITS.maxNextRunChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)
export type NextRun = typeof NextRun.Type

export const NextFilesState = Schema.Union([
  Schema.TaggedStruct("Rendering", {}),
  Schema.TaggedStruct("Rendered", { version: NextFilesVersion }),
  Schema.TaggedStruct("Failed", { message: Schema.String }),
])
export type NextFilesState = typeof NextFilesState.Type

export const ShownView = Schema.Struct({
  index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  descriptionTree: Schema.optionalKey(TreeNode),
  props: Schema.optionalKey(Schema.Json),
  markdown: Schema.optionalKey(MarkdownTrees),
  hidden: Schema.optionalKey(Schema.Literal(true)),
  viewData: Schema.optionalKey(ViewDataView),
  nextRun: Schema.optionalKey(NextRun),
  nextFiles: Schema.optionalKey(NextFilesState),
}).check(
  Schema.makeFilter((shown: { readonly props?: unknown; readonly markdown?: unknown }) =>
    shown.markdown === undefined || shown.props !== undefined
      ? undefined
      : "Expected markdown trees only with the props they are of.",
  ),
)
export type ShownView = typeof ShownView.Type

export const TrustChange = Schema.Struct({
  path: Schema.NonEmptyString.check(Schema.isMaxLength(LIMITS.maxTrustChangePathChars)),
  change: Schema.Literals(["added", "changed", "removed"]),
}).annotate({ identifier: "TrustChange" })
export type TrustChange = typeof TrustChange.Type

export const TrustChanges = Schema.Union([
  Schema.TaggedStruct("Named", {
    files: Schema.NonEmptyArray(TrustChange).check(Schema.isMaxLength(LIMITS.maxTrustChanges)),
    more: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.TaggedStruct("Unnamed", {}),
])
export type TrustChanges = typeof TrustChanges.Type

export const TrustState = Schema.Union([
  Schema.Struct({
    trusted: Schema.Literal(true),
    hash: ContentHash,
    remembered: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    trusted: Schema.Literal(false),
    hash: ContentHash,
    changed: Schema.optionalKey(TrustChanges),
  }),
])
export type TrustState = typeof TrustState.Type

export const SessionSummary = Schema.Struct({
  session: SessionId,
  name: SessionName,
  path: Schema.String,
  title: Schema.optionalKey(Schema.String),
  blocks: Schema.Int,
  openedBy: Origin,
  remote: Schema.optionalKey(Schema.Literal(true)),
})
export type SessionSummary = typeof SessionSummary.Type

export const shownSession = (
  sessions: ReadonlyArray<SessionSummary>,
): SessionSummary | undefined => {
  for (let index = sessions.length - 1; index >= 0; index--) {
    const session = sessions[index]!
    if (session.openedBy === "person") return session
  }
  return undefined
}

export const ResumeProblem = Schema.Union([
  Schema.TaggedStruct("OlderVersion", { version: Schema.Int, blocks: Schema.Array(BlockId) }),
  Schema.TaggedStruct("NewerVersion", { version: Schema.Int, blocks: Schema.Array(BlockId) }),
  Schema.TaggedStruct("RunbookChanged", { blocks: Schema.Array(BlockId) }),
  Schema.TaggedStruct("Unreadable", { blocks: Schema.Array(BlockId) }),
])
export type ResumeProblem = typeof ResumeProblem.Type

export const Resumed = Schema.Struct({
  lastUsed: Schema.DateTimeUtc,
  problems: Schema.Array(ResumeProblem),
  finishedAt: Schema.optionalKey(Schema.DateTimeUtc),
  unsaved: Schema.optionalKey(Schema.Literal(true)),
})
export type Resumed = typeof Resumed.Type

export const Finished = Schema.Struct({
  at: Schema.DateTimeUtc,
  block: BlockId,
})
export type Finished = typeof Finished.Type

export const PreviousFinished = Schema.Struct({
  at: Schema.DateTimeUtc,
  name: SessionName,
})
export type PreviousFinished = typeof PreviousFinished.Type

export const ReloadHeld = Schema.Union([
  Schema.TaggedStruct("Running", { blocks: Schema.NonEmptyArray(BlockId) }),
  Schema.TaggedStruct("Invalid", {
    errors: Schema.NonEmptyArray(ConfigError),
    warnings: Schema.Array(ConfigWarning),
  }),
  Schema.TaggedStruct("Unreadable", { message: Schema.String }),
])
export type ReloadHeld = typeof ReloadHeld.Type

export const Unwatched = Schema.Struct({ message: Schema.String })
export type Unwatched = typeof Unwatched.Type

export const RunbookOnDisk = Schema.Union([
  Schema.TaggedStruct("Changed", { hash: ContentHash }),
  Schema.TaggedStruct("Gone", { path: Schema.String }),
])
export type RunbookOnDisk = typeof RunbookOnDisk.Type

export const NotSaved = Schema.Struct({
  message: Schema.String,
  unencrypted: Schema.optionalKey(Schema.Literal(true)),
})
export type NotSaved = typeof NotSaved.Type

export const SessionView = Schema.Struct({
  ...Struct.omit(SessionSummary.fields, ["openedBy", "remote"]),
  sequence: Schema.optionalKey(Sequence),
  trust: TrustState,
  blocks: Schema.Array(BlockSummary),
  shown: Schema.Array(ShownView),
  warnings: Schema.Array(ConfigWarning),
  resumed: Schema.optionalKey(Resumed),
  previousFinished: Schema.optionalKey(PreviousFinished),
  reloadHeld: Schema.optionalKey(ReloadHeld),
  reloadsOnSave: Schema.optionalKey(Schema.Literal(true)),
  runbookOnDisk: Schema.optionalKey(RunbookOnDisk),
  unwatched: Schema.optionalKey(Unwatched),
  notSaved: Schema.optionalKey(NotSaved),
  finished: Schema.optionalKey(Finished),
  ticks: Schema.optionalKey(Schema.Record(TickKey, Schema.Boolean)),
})
export type SessionView = typeof SessionView.Type

export const Page = Schema.Struct({ noun: Schema.String.check(Schema.isLowercased()) })
export type Page = typeof Page.Type

const Index = Schema.Int.annotate({ identifier: "Index" })

const placedBlock = {
  index: Index,
  tag: Schema.String,
  block: Schema.String,
  id: Schema.optionalKey(BlockId),
  idAsWritten: Schema.optionalKey(Schema.String),
  span: Span.annotate({ identifier: "Span" }),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  descriptionTree: Schema.optionalKey(TreeNode),
  autoCollapse: Schema.optionalKey(Schema.Boolean),
}

const pageKey = { page: Schema.optionalKey(Page.annotate({ identifier: "Page" })) }

const iconKey = { icon: Schema.optionalKey(IconName) }

const configuredKeys = {
  nestedIn: Index,
  finishesSession: Schema.optionalKey(Schema.Literal(true)),
  folds: Schema.optionalKey(Schema.NonEmptyArray(TaskFold)),
  messages: Schema.optionalKey(TaskMessages),
  choiceEffects: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.Struct({ label: Schema.String, effects: ChoiceEffects })),
  ),
  viewDataDoes: Schema.optionalKey(Schema.String),
  /** Whether it looks for sign-ins on this computer once trusted, not only in a block's outputs. */
  findsSignIns: Schema.optionalKey(Schema.Literal(true)),
  props: Schema.optionalKey(Schema.Json),
  markdown: Schema.optionalKey(MarkdownTrees.annotate({ identifier: "MarkdownTrees" })),
  scriptFiles: Schema.optionalKey(Schema.Array(RunbookPath)),
  showWhen: Schema.optionalKey(ShowCondition.annotate({ identifier: "ShowCondition" })),
}

const effectsKey = { effects: Schema.Array(MachineEffect).annotate({ identifier: "Effects" }) }
const noEffects = { effects: Schema.Tuple([]) }

const asWrittenProblem = (block: { readonly id?: BlockId; readonly idAsWritten?: string }) =>
  block.idAsWritten !== undefined && (block.id === undefined || block.idAsWritten === block.id)
    ? "Expected idAsWritten only beside an id it differs from."
    : undefined

const stepKey = <B extends boolean>(step: B) => ({ step: Schema.Literal(step) })

const errorsKey = {
  errors: Schema.NonEmptyArray(ConfigError).annotate({ identifier: "ConfigErrors" }),
}

const markdownWithProps = Schema.makeFilter(
  (block: { readonly props?: Schema.Json; readonly markdown?: MarkdownTrees }) =>
    block.markdown !== undefined && block.props === undefined
      ? "Expected markdown trees only with the props they are of."
      : undefined,
)

export const DocumentBlock = everyClass(
  Schema.Union([
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("display"),
      ...pageKey,
      ...stepKey(false),
      ...noEffects,
      ...Struct.pick(configuredKeys, ["viewDataDoes", "props", "markdown", "showWhen"]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("form"),
      ...stepKey(true),
      ...noEffects,
      ...Struct.pick(configuredKeys, ["viewDataDoes", "props", "markdown"]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("form"),
      ...stepKey(false),
      ...noEffects,
      ...Struct.pick(configuredKeys, ["nestedIn", "viewDataDoes", "props", "markdown"]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("task"),
      ...iconKey,
      ...stepKey(true),
      ...effectsKey,
      ...Struct.pick(configuredKeys, [
        "finishesSession",
        "folds",
        "messages",
        "choiceEffects",
        "viewDataDoes",
        "props",
        "markdown",
        "scriptFiles",
        "showWhen",
      ]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Configured", {
      ...placedBlock,
      class: Schema.Literal("credential"),
      ...stepKey(true),
      ...effectsKey,
      ...Struct.pick(configuredKeys, ["findsSignIns", "props", "markdown"]),
    }).check(markdownWithProps),
    Schema.TaggedStruct("Misconfigured", {
      ...placedBlock,
      class: Schema.Literal("display"),
      ...pageKey,
      ...stepKey(false),
      ...errorsKey,
    }),
    Schema.TaggedStruct("Misconfigured", {
      ...placedBlock,
      class: Schema.Literal("task"),
      ...iconKey,
      ...stepKey(true),
      ...errorsKey,
    }),
    Schema.TaggedStruct("Misconfigured", {
      ...placedBlock,
      class: Schema.Literals(["form", "credential"]),
      ...stepKey(true),
      ...errorsKey,
    }),
    Schema.TaggedStruct("Misconfigured", {
      ...placedBlock,
      class: Schema.Literal("form"),
      ...stepKey(false),
      ...Struct.pick(configuredKeys, ["nestedIn"]),
      ...errorsKey,
    }),
  ]).check(Schema.makeFilter(asWrittenProblem)),
)
export type DocumentBlock = typeof DocumentBlock.Type

type HeldByTrust =
  | { readonly class: Exclude<BlockClass, "display"> }
  | { readonly class: "display"; readonly viewDataDoes?: string | undefined }

export function waitsForTrust(block: HeldByTrust): boolean {
  switch (block.class) {
    case "form":
    case "task":
    case "credential":
      return true
    case "display":
      return block.viewDataDoes !== undefined
    default: {
      const unhandled: never = block
      throw bugInRunbooksError(`no reading of ${JSON.stringify(unhandled)} for the trust prompt`)
    }
  }
}

export const DocumentView = Schema.Struct({
  hash: ContentHash,
  title: Schema.optionalKey(Schema.String),
  tree: TreeNode,
  blocks: Schema.Array(DocumentBlock).check(
    Schema.makeFilter((blocks: ReadonlyArray<{ readonly index: number }>) => {
      const misplaced = blocks.findIndex((block, i) => block.index !== i)
      return misplaced === -1
        ? undefined
        : `Expected the index of blocks[${misplaced}] to be ${misplaced}.`
    }),
  ),
  warnings: Schema.Array(ConfigWarning),
})
export type DocumentView = typeof DocumentView.Type

export const Opened = Schema.TaggedStruct("Opened", { session: SessionView })

export const OpenResult = Schema.Union([
  Opened,
  Schema.TaggedStruct("Invalid", {
    errors: Schema.NonEmptyArray(ConfigError),
    warnings: Schema.Array(ConfigWarning),
  }),
])
export type OpenResult = typeof OpenResult.Type

export const TrustResult = Schema.Union([
  Schema.TaggedStruct("Trusted", {}),
  Schema.TaggedStruct("HashChanged", { current: ContentHash }),
])
export type TrustResult = typeof TrustResult.Type

const BlockedRefusal = Schema.TaggedStruct("Blocked", { by: Schema.NonEmptyArray(Blocker) })

const OpenedByAgent = Schema.TaggedStruct("OpenedByAgent", { message: Schema.String })
export type OpenedByAgent = typeof OpenedByAgent.Type

const StoppedRefusal = Schema.TaggedStruct("Stopped", {
  action: Schema.Literals(["cancel", "reset"]),
})

export const Refusal = Schema.Union([
  BlockedRefusal,
  StoppedRefusal,
  Schema.TaggedStruct("NeedsInput", { fields: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("NeedsReview", {
    form: BlockId,
    fields: Schema.Array(FieldView),
    unreviewed: Schema.NonEmptyArray(Schema.String),
  }),
  Schema.TaggedStruct("AlreadyRunning", {}),
  Schema.TaggedStruct("AlreadyDone", {}),
  Schema.TaggedStruct("Misconfigured", {}),
  Schema.TaggedStruct("Hidden", {}),
  Schema.TaggedStruct("NextRunChanged", {}),
  Schema.TaggedStruct("ValueChanged", {}),
  Schema.TaggedStruct("QuestionGone", {}),
  Schema.TaggedStruct("QuestionUnchecked", {}),
  Schema.TaggedStruct("NotOffered", { offered: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("ReplyOnly", {}),
  Schema.TaggedStruct("NextFilesChanged", {}),
  Schema.TaggedStruct("OutputChanged", {}),
  OpenedByAgent,
])
export type Refusal = typeof Refusal.Type

export const RunResult = Schema.Union([
  Schema.TaggedStruct("Started", { run: RunId }),
  Schema.TaggedStruct("Submitted", {}),
  Schema.TaggedStruct("AwaitingApproval", { approval: ApprovalId }),
  Schema.TaggedStruct("Refused", { reason: Refusal }),
  Schema.TaggedStruct("Asked", { subject: QuestionText }),
])
export type RunResult = typeof RunResult.Type

export const ResolveResult = Schema.UndefinedOr(Schema.TaggedStruct("Refused", { reason: Refusal }))
export type ResolveResult = typeof ResolveResult.Type

export const KeepResult = Schema.Union([
  Schema.TaggedStruct("Kept", {}),
  Schema.TaggedStruct("Refused", { reason: Refusal }),
])
export type KeepResult = typeof KeepResult.Type

const NotAllowedState = Schema.Literals([
  ...CredentialState.members.map((state) => state.fields._tag.schema.literal),
  "Blocked",
  "Misconfigured",
])

export const ActResult = Schema.Union([
  Schema.TaggedStruct("Accepted", {}),
  Schema.TaggedStruct("AwaitingApproval", { approval: ApprovalId }),
  Schema.TaggedStruct("NotAllowed", {
    state: NotAllowedState,
    signingOut: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("NotOffered", {
    field: Schema.Literals(["method", "level", "id", "role"]),
    value: Schema.NullOr(Schema.String),
    offered: Schema.Array(Schema.String),
    message: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("ListingFailed", { level: Schema.String, message: Schema.String }),
  Schema.TaggedStruct("InUse", { by: Schema.NonEmptyArray(BlockId) }),
  Schema.TaggedStruct("Refused", { reason: Schema.Union([BlockedRefusal, OpenedByAgent]) }),
])
export type ActResult = typeof ActResult.Type

export const SetValuesResult = Schema.Struct({
  errors: Schema.Record(Schema.String, Schema.String),
  rejected: Schema.Record(Schema.String, Schema.String),
  unreviewed: Schema.Array(Schema.String),
  rendering: Schema.optionalKey(Schema.Array(Schema.String)),
  sequence: Schema.optionalKey(Sequence),
})
export type SetValuesResult = typeof SetValuesResult.Type

export const EnterOutputsResult = Schema.Struct({
  rejected: Schema.Array(
    Schema.Struct({
      block: BlockId,
      key: Schema.String,
      reason: Schema.Literals(["notRead", "tooLarge"]),
    }),
  ),
})
export type EnterOutputsResult = typeof EnterOutputsResult.Type

const StopRefusal = Schema.Union([
  Schema.TaggedStruct("Hidden", {}),
  Schema.TaggedStruct("QuestionOpen", {}),
  OpenedByAgent,
])
export type StopRefusal = typeof StopRefusal.Type

const stopAsked = [
  Schema.TaggedStruct("AwaitingApproval", { approval: ApprovalId }),
  Schema.TaggedStruct("Refused", { reason: StopRefusal }),
] as const

export const CancelResult = Schema.Union([
  Schema.Literals(["cancelled", "notRunning", "notAsked"]),
  ...stopAsked,
])
export type CancelResult = typeof CancelResult.Type

export const ResetResult = Schema.Union([Schema.Literal("reset"), ...stopAsked])
export type ResetResult = typeof ResetResult.Type

const StepTally = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const StepProgress = Schema.Struct({
  done: StepTally,
  total: StepTally,
  cantRun: StepTally,
  /** The next step's title as the window shows it, or its id as written. */
  next: Schema.optionalKey(Schema.String),
})
export type StepProgress = typeof StepProgress.Type

export const SavedSessionSummary = Schema.Struct({
  session: SessionId,
  name: SessionName,
  path: Schema.String,
  createdAt: Schema.DateTimeUtc,
  usedAt: Schema.DateTimeUtc,
  finishedAt: Schema.optionalKey(Schema.DateTimeUtc),
  openedBy: Schema.optionalKey(Origin),
  runbookFound: Schema.Boolean,
  title: Schema.optionalKey(Schema.String),
  progress: Schema.optionalKey(StepProgress),
})
export type SavedSessionSummary = typeof SavedSessionSummary.Type

export const SavedSessions = Schema.Struct({
  sessions: Schema.Array(SavedSessionSummary).check(Schema.isMaxLength(LIMITS.maxSavedSessions)),
  more: Schema.Boolean,
})
export type SavedSessions = typeof SavedSessions.Type

export const ResumeResult = Schema.Union([
  ...OpenResult.members,
  Schema.TaggedStruct("SessionOpen", {}),
])
export type ResumeResult = typeof ResumeResult.Type

export const DeleteResult = Schema.Union([
  Schema.TaggedStruct("Deleted", {}),
  Schema.TaggedStruct("SessionOpen", {}),
  Schema.TaggedStruct("NotTrashed", { message: Schema.String }),
  Schema.TaggedStruct("FolderKept", { path: Schema.String, message: Schema.String }),
  Schema.TaggedStruct("RowKept", {}),
])
export type DeleteResult = typeof DeleteResult.Type

export const LaunchResult = Schema.Union([
  ...OpenResult.members,
  Schema.TaggedStruct("NothingToResume", {}),
])
export type LaunchResult = typeof LaunchResult.Type

export const RenameResult = Schema.Union([
  Schema.TaggedStruct("Renamed", { name: SessionName }),
  Schema.TaggedStruct("NameInvalid", { problem: Schema.String }),
  Schema.TaggedStruct("NameTaken", {}),
])
export type RenameResult = typeof RenameResult.Type

export const ReloadFilesResult = Schema.Union([
  Schema.TaggedStruct("Reloaded", {}),
  Schema.TaggedStruct("NotShown", {}),
  Schema.TaggedStruct("Running", { blocks: Schema.NonEmptyArray(BlockId) }),
  Schema.TaggedStruct("Invalid", { errors: Schema.NonEmptyArray(ConfigError) }),
])
export type ReloadFilesResult = typeof ReloadFilesResult.Type

export const HIDDEN_LIMITS = { runbooks: 16, keys: 16, keyLength: 64, runbookPath: 1024 } as const

export const HiddenKey = Schema.NonEmptyString.check(Schema.isMaxLength(HIDDEN_LIMITS.keyLength))

const HiddenInRunbooks = Schema.Array(
  Schema.Struct({
    runbook: AbsolutePath.check(Schema.isMaxLength(HIDDEN_LIMITS.runbookPath)),
    keys: Schema.NonEmptyArray(HiddenKey).check(Schema.isMaxLength(HIDDEN_LIMITS.keys)),
  }),
).check(Schema.isMaxLength(HIDDEN_LIMITS.runbooks))

const ProxyUrl = Schema.NonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((text: string) => {
    if (!URL.canParse(text)) return "Expected a URL, as http://proxy.example.com:3128."
    const url = new URL(text)
    if (url.protocol !== "http:" && url.protocol !== "https:")
      return "Expected an http:// or https:// proxy URL."
    if (url.username !== "" || url.password !== "")
      return "A proxy URL may not hold a user name or password."
    if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
      return "Expected a proxy URL with no path, query or fragment."
    return undefined
  }),
)

export const EditedFiles = Schema.Literals(["template", "mine", "ask"])
export type EditedFiles = typeof EditedFiles.Type

/** The engine holds the only copy: a client that keeps its own misses another's changes. */
export const Settings = Schema.Struct({
  theme: Schema.Literals(["light", "dark", "system"]),
  instructionMode: Schema.Boolean,
  runbookWidth: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  askAboutGeneratedFiles: Schema.Boolean,
  autoAccept: Schema.Boolean,
  editedFiles: EditedFiles,
  caBundleFile: Schema.NullOr(AbsolutePath.check(Schema.isMaxLength(PATH_MAX))),
  proxy: Schema.NullOr(ProxyUrl),
  agentAccess: Schema.Boolean,
  confirmAgentRuns: Schema.Boolean,
  hiddenInRunbooks: HiddenInRunbooks,
  zoom: Schema.Finite,
  contentsWithChapters: Schema.Boolean,
  contentsWithoutChapters: Schema.Boolean,
})
export type Settings = typeof Settings.Type

export const SettingsChange = Settings.mapFields(Struct.map(Schema.optionalKey))
export type SettingsChange = typeof SettingsChange.Type

const Unreadable = Schema.TaggedStruct("Unreadable", { reason: Schema.String })

const Newer = Schema.TaggedStruct("Newer", { version: Schema.Int })

export const SettingsProblem = Schema.Union([
  Unreadable,
  Newer,
  Schema.TaggedStruct("KeptAside", { reason: Schema.String, keptAt: Schema.String }),
  Schema.TaggedStruct("InvalidSetting", { setting: Schema.String, message: Schema.String }),
  Schema.TaggedStruct("UnknownSetting", { setting: Schema.String }),
])
export type SettingsProblem = typeof SettingsProblem.Type

export const SettingsView = Schema.Struct({
  settings: Settings,
  file: Schema.String,
  problems: Schema.Array(SettingsProblem),
})
export type SettingsView = typeof SettingsView.Type

export const ChangeSettingsResult = Schema.Union([
  Schema.TaggedStruct("Changed", { settings: SettingsView }),
  Schema.TaggedStruct("ReadOnly", { problem: Schema.Union([Unreadable, Newer]) }),
])
export type ChangeSettingsResult = typeof ChangeSettingsResult.Type

export const AgentListenerView = Schema.Union([
  Schema.TaggedStruct("NotListening", {}),
  Schema.TaggedStruct("Listening", { url: Schema.String, headersFile: Schema.String }),
  Schema.TaggedStruct("CannotListen", { reason: Schema.String }),
])
export type AgentListenerView = typeof AgentListenerView.Type

export const AGENT_ACTIONS = [
  "OpenSession",
  "CloseSession",
  "SetValues",
  "ConfirmValues",
  "RunBlock",
  "CancelBlock",
  "ResetBlock",
  "ActOnCredential",
] as const

export const AgentAction = Schema.Struct({
  command: Schema.Literals(AGENT_ACTIONS),
  block: Schema.NullOr(BlockId),
})
export type AgentAction = typeof AgentAction.Type

export const AgentAccessState = Schema.Struct({
  listener: AgentListenerView,
  agent: Schema.NullOr(Schema.Struct({ lastAction: Schema.NullOr(AgentAction) })),
})
export type AgentAccessState = typeof AgentAccessState.Type

export class UnknownSession extends Schema.TaggedError<UnknownSession>()("UnknownSession", {
  session: Schema.String,
}) {}

export class SessionBusy extends Schema.TaggedError<SessionBusy>()("SessionBusy", {
  session: SessionId,
}) {}

export class UnknownBlock extends Schema.TaggedError<UnknownBlock>()("UnknownBlock", {
  session: SessionId,
  block: Schema.String,
}) {}

export class UnknownSequence extends Schema.TaggedError<UnknownSequence>()("UnknownSequence", {
  session: SessionId,
  after: Sequence,
  next: Sequence,
}) {}

export class WrongClass extends Schema.TaggedError<WrongClass>()("WrongClass", {
  block: BlockId,
  class: BlockClass,
  expected: Schema.Array(BlockClass),
}) {}

export const ForbiddenReason = Schema.Literals([
  "agentAccessOff",
  "personOnly",
  "watchReloads",
  "openedByPerson",
  "personOnlyChoice",
])
export type ForbiddenReason = typeof ForbiddenReason.Type

export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {
  command: Schema.String,
  origin: Origin,
  reason: ForbiddenReason,
}) {}

export class PersonOnlyMiddleware extends RpcMiddleware.Service<
  PersonOnlyMiddleware,
  { requires: Caller }
>()("@runbooks/core/engine/PersonOnlyMiddleware", { error: Forbidden }) {}

export class InstructionModeOn extends Schema.TaggedError<InstructionModeOn>()(
  "InstructionModeOn",
  { command: Schema.String },
) {}

export class RunbookUnreadable extends Schema.TaggedError<RunbookUnreadable>()(
  "RunbookUnreadable",
  {
    path: Schema.String,
    message: Schema.String,
    missing: Schema.optionalKey(Schema.Literal(true)),
    /** The system's own words for why the file can't be read. */
    said: Schema.optionalKey(Schema.String),
  },
) {}

export class UnknownApproval extends Schema.TaggedError<UnknownApproval>()("UnknownApproval", {
  approval: Schema.String,
}) {}

export class SettingsNotSaved extends Schema.TaggedError<SettingsNotSaved>()("SettingsNotSaved", {
  file: Schema.String,
  message: Schema.String,
}) {}

const SessionError = UnknownSession
const BlockError = Schema.Union([UnknownSession, UnknownBlock])
const ClassError = Schema.Union([UnknownSession, UnknownBlock, WrongClass])
const StartError = Schema.Union([
  UnknownSession,
  UnknownBlock,
  WrongClass,
  Forbidden,
  InstructionModeOn,
])

export const ShownChanged = Schema.TaggedStruct("ShownChanged", { shown: ShownView })

export const EngineEvent = Schema.Union([
  Schema.TaggedStruct("TrustChanged", { trust: TrustState }),
  Schema.TaggedStruct("DocumentChanged", { hash: ContentHash }),
  Schema.TaggedStruct("ReloadHeldChanged", { held: Schema.optionalKey(ReloadHeld) }),
  Schema.TaggedStruct("Unwatched", { message: Schema.String }),
  Schema.TaggedStruct("RunbookOnDiskChanged", { runbookOnDisk: Schema.optionalKey(RunbookOnDisk) }),
  Schema.TaggedStruct("NotSavedChanged", { notSaved: Schema.optionalKey(NotSaved) }),
  Schema.TaggedStruct("BlockStatusChanged", { block: BlockId, status: BlockStatus }),
  Schema.TaggedStruct("BlockActionsChanged", {
    block: BlockId,
    actions: Schema.Array(BlockAction),
  }),
  Schema.TaggedStruct("LogLines", {
    block: BlockId,
    run: RunId,
    offset: LogOffset,
    lines: Schema.Array(LogLine),
  }),
  Schema.TaggedStruct("OutputsPublished", {
    block: BlockId,
    outputs: Schema.Record(Schema.String, OutputView),
  }),
  Schema.TaggedStruct("OutputsWithdrawn", { block: BlockId }),
  Schema.TaggedStruct("FieldsChanged", { block: BlockId, fields: Schema.Array(FieldView) }),
  ShownChanged,
  Schema.TaggedStruct("FilesChanged", { block: BlockId, files: Schema.Array(FileChange) }),
  Schema.TaggedStruct("FilesOnDiskChanged", { block: BlockId }),
  Schema.TaggedStruct("NoticesChanged", { block: BlockId }),
  Schema.TaggedStruct("CredentialChanged", { block: BlockId, state: CredentialState }),
  Schema.TaggedStruct("CredentialStartedOver", { block: BlockId }),
  /** `checkingSavedLogin` ends while the block goes on looking for another login. */
  Schema.TaggedStruct("SavedLoginRefused", { block: BlockId }),
  Schema.TaggedStruct("ApprovalRequested", { approval: Approval }),
  Schema.TaggedStruct("ApprovalResolved", { approval: ApprovalId, approved: Schema.Boolean }),
  Schema.TaggedStruct("QuestionChanged", {
    block: BlockId,
    question: Schema.optionalKey(QuestionView),
  }),
  Schema.TaggedStruct("Warning", { warning: ConfigWarning }),
  Schema.TaggedStruct("MarkedDoneChanged", {
    block: BlockId,
    markedDone: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("TickChanged", { tick: TickKey, ticked: Schema.Boolean }),
  Schema.TaggedStruct("SessionFinished", { block: BlockId }),
  Schema.TaggedStruct("SessionRenamed", { name: SessionName }),
  Schema.TaggedStruct("SessionClosed", {}),
])
export type EngineEvent = typeof EngineEvent.Type

export const EventEnvelope = Schema.Struct({
  session: SessionId,
  sequence: Sequence,
  at: Schema.DateTimeUtc,
  event: EngineEvent,
})
export type EventEnvelope = typeof EventEnvelope.Type

const session = { session: SessionId }
const block = { session: SessionId, block: BlockId }

export const WatchMode = Schema.Literals(["off", "notice", "runbook", "runbookAndFiles"])
export type WatchMode = typeof WatchMode.Type

export class OpenSession extends Rpc.make("OpenSession", {
  payload: { path: AbsolutePath, watch: Schema.optionalKey(WatchMode) },
  success: OpenResult,
  error: Schema.Union([RunbookUnreadable, Forbidden]),
}) {}

export class CloseSession extends Rpc.make("CloseSession", {
  payload: session,
  error: Schema.Union([UnknownSession, Forbidden]),
}) {}

export class ListSessions extends Rpc.make("ListSessions", {
  success: Schema.Array(SessionSummary),
}) {}

export class GetSession extends Rpc.make("GetSession", {
  payload: session,
  success: SessionView,
  error: SessionError,
}) {}

export class GetDocument extends Rpc.make("GetDocument", {
  payload: session,
  success: DocumentView,
  error: SessionError,
}) {}

export class TrustSession extends Rpc.make("TrustSession", {
  payload: { ...session, hash: ContentHash, remember: Schema.optionalKey(Schema.Boolean) },
  success: TrustResult,
  error: Schema.Union([UnknownSession, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class TrustNotForgotten extends Schema.TaggedError<TrustNotForgotten>()(
  "TrustNotForgotten",
  { message: Schema.String },
) {}

export class ForgetTrust extends Rpc.make("ForgetTrust", {
  payload: session,
  error: Schema.Union([UnknownSession, Forbidden, TrustNotForgotten]),
}).middleware(PersonOnlyMiddleware) {}

export class SessionsUnreadable extends Schema.TaggedError<SessionsUnreadable>()(
  "SessionsUnreadable",
  { message: Schema.String },
) {}

export class ListSavedSessions extends Rpc.make("ListSavedSessions", {
  /** Without `details`, only an open session has a title and progress, and nothing is decrypted. */
  payload: { details: Schema.optionalKey(Schema.Boolean) },
  success: SavedSessions,
  error: Schema.Union([Forbidden, SessionsUnreadable]),
}).middleware(PersonOnlyMiddleware) {}

export class ResumeSession extends Rpc.make("ResumeSession", {
  payload: { ...session, replacing: Schema.optionalKey(SessionId) },
  success: ResumeResult,
  error: Schema.Union([
    UnknownSession,
    SessionBusy,
    RunbookUnreadable,
    Forbidden,
    SessionsUnreadable,
  ]),
}).middleware(PersonOnlyMiddleware) {}

export class ResetSession extends Rpc.make("ResetSession", {
  payload: session,
  success: OpenResult,
  error: Schema.Union([UnknownSession, SessionBusy, RunbookUnreadable, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class DeleteSavedSession extends Rpc.make("DeleteSavedSession", {
  payload: session,
  success: DeleteResult,
  error: Schema.Union([UnknownSession, Forbidden, SessionsUnreadable]),
}).middleware(PersonOnlyMiddleware) {}

export class LaunchRunbook extends Rpc.make("LaunchRunbook", {
  payload: {
    path: Schema.optionalKey(AbsolutePath),
    remote: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(LIMITS.maxRemoteSourceLength)),
    ),
    launchedFrom: Schema.optionalKey(
      AbsolutePath.check(Schema.isMaxLength(LIMITS.maxLaunchFolderLength)),
    ),
    watch: Schema.optionalKey(WatchMode),
  },
  success: LaunchResult,
  error: Schema.Union([RunbookUnreadable, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export const SessionFolder = Schema.Struct({
  folder: AbsolutePath,
})
export type SessionFolder = typeof SessionFolder.Type

export class GetSessionFolder extends Rpc.make("GetSessionFolder", {
  payload: session,
  success: SessionFolder,
  error: Schema.Union([UnknownSession, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class OpenSessionFolder extends Rpc.make("OpenSessionFolder", {
  payload: session,
  error: Schema.Union([UnknownSession, Forbidden, OpenFolderError]),
}).middleware(PersonOnlyMiddleware) {}

export class ShowRunbookFile extends Rpc.make("ShowRunbookFile", {
  payload: session,
  error: Schema.Union([UnknownSession, Forbidden, OpenFolderError, RunbookFileGone]),
}).middleware(PersonOnlyMiddleware) {}

export class RenameSession extends Rpc.make("RenameSession", {
  payload: { ...session, name: Schema.String },
  success: RenameResult,
  error: Schema.Union([UnknownSession, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class Events extends Rpc.make("Events", {
  payload: { ...session, after: Schema.optionalKey(Sequence) },
  success: EventEnvelope,
  error: Schema.Union([UnknownSession, UnknownSequence]),
  stream: true,
}) {}

export const EventPage = Schema.Struct({
  events: Schema.Array(EventEnvelope).check(Schema.isMaxLength(LIMITS.maxEventPage)),
  next: Schema.optionalKey(Sequence),
})
export type EventPage = typeof EventPage.Type

export class ReadEvents extends Rpc.make("ReadEvents", {
  payload: {
    ...session,
    after: Schema.optionalKey(Sequence),
    limit: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(LIMITS.maxEventPage),
      ),
    ),
    timeoutMillis: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(LIMITS.maxWaitMillis),
      ),
    ),
  },
  success: EventPage,
  error: Schema.Union([UnknownSession, UnknownSequence]),
}) {}

export class GetBlock extends Rpc.make("GetBlock", {
  payload: {
    ...block,
    logOffset: Schema.optionalKey(LogOffset),
    logLimit: Schema.optionalKey(LogLimit),
  },
  success: BlockView,
  error: BlockError,
}) {}

export const ScriptFile = Schema.Struct({
  path: RunbookPath,
  language: Schema.String,
  text: Schema.String.check(Schema.isMaxLength(LIMITS.maxScriptChars)),
})
export type ScriptFile = typeof ScriptFile.Type

export const ScriptFiles = Schema.Struct({
  document: ContentHash,
  files: Schema.Array(ScriptFile),
})
export type ScriptFiles = typeof ScriptFiles.Type

export class GetScriptFiles extends Rpc.make("GetScriptFiles", {
  payload: block,
  success: ScriptFiles,
  error: BlockError,
}) {}

const PATH_PART = String.raw`(?!\.\.?(?:/|$))[^/]+`

export const GeneratedPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the generated folder, its parts joined with /",
  }),
)

export const GeneratedContent = Schema.Union([
  Schema.TaggedStruct("Text", {
    text: Schema.String.check(Schema.isMaxLength(LIMITS.maxGeneratedFileBytes)),
  }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Skipped", {}),
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type GeneratedContent = typeof GeneratedContent.Type

export const GeneratedHash = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/, { expected: "a SHA-256 hash in lowercase hex" }),
)
export type GeneratedHash = typeof GeneratedHash.Type

const lineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const lineCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const ReviewLines = Schema.Struct({
  additions: lineCount,
  deletions: lineCount,
  changed: Schema.Array(Schema.Struct({ from: lineNumber, to: lineNumber })),
  removedBefore: Schema.Array(lineNumber),
})
export type ReviewLines = typeof ReviewLines.Type

export const GeneratedReview = Schema.Union([
  Schema.TaggedStruct("Added", {}),
  Schema.TaggedStruct("Modified", { lines: Schema.optionalKey(ReviewLines) }),
])
export type GeneratedReview = typeof GeneratedReview.Type

export const GeneratedFile = Schema.Struct({
  path: GeneratedPath,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  content: GeneratedContent,
  hash: Schema.optionalKey(GeneratedHash),
  review: Schema.optionalKey(GeneratedReview),
})
export type GeneratedFile = typeof GeneratedFile.Type

const generatedChars = (files: ReadonlyArray<GeneratedFile>): number =>
  files.reduce(
    (total, { content }) => total + (content._tag === "Text" ? content.text.length : 0),
    0,
  )

export const GeneratedFiles = Schema.Struct({
  folder: AbsolutePath,
  files: Schema.Array(GeneratedFile).check(Schema.isMaxLength(LIMITS.maxGeneratedFiles)),
  truncated: Schema.optionalKey(Schema.Literal(true)),
}).check(
  Schema.makeFilter((generated: { readonly files: ReadonlyArray<GeneratedFile> }) =>
    generatedChars(generated.files) <= LIMITS.maxGeneratedChars
      ? undefined
      : `Expected at most ${LIMITS.maxGeneratedChars} characters of text.`,
  ),
)
export type GeneratedFiles = typeof GeneratedFiles.Type

export class GeneratedFolderUnreadable extends Schema.TaggedError<GeneratedFolderUnreadable>()(
  "GeneratedFolderUnreadable",
  { folder: Schema.String, message: Schema.String },
) {}

export class GetGeneratedFiles extends Rpc.make("GetGeneratedFiles", {
  payload: session,
  success: GeneratedFiles,
  error: Schema.Union([UnknownSession, Forbidden, GeneratedFolderUnreadable]),
}).middleware(PersonOnlyMiddleware) {}

export const ReviewedFile = Schema.Struct({
  path: GeneratedPath,
  hash: Schema.optionalKey(GeneratedHash),
})
export type ReviewedFile = typeof ReviewedFile.Type

export class ReviewGeneratedFiles extends Rpc.make("ReviewGeneratedFiles", {
  payload: {
    session: SessionId,
    files: Schema.Array(ReviewedFile).check(Schema.isMaxLength(LIMITS.maxGeneratedFiles)),
  },
  success: Schema.Void,
  error: Schema.Union([UnknownSession, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export const Repository = Schema.Struct({
  block: BlockId,
  folder: AbsolutePath,
})
export type Repository = typeof Repository.Type

export class GetRepositories extends Rpc.make("GetRepositories", {
  payload: session,
  success: Schema.Array(Repository),
  error: Schema.Union([UnknownSession, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export const RepositoryPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the repository, its parts joined with /",
  }),
)

export const RepositoryDiff = Schema.Union([
  Schema.TaggedStruct("Lines", { lines: Schema.Array(DiffLine) }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Skipped", {}),
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type RepositoryDiff = typeof RepositoryDiff.Type

const LineCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const RepositoryChange = Schema.Struct({
  path: RepositoryPath,
  change: FileChange.fields.change,
  additions: LineCount,
  deletions: LineCount,
  diff: RepositoryDiff,
})
export type RepositoryChange = typeof RepositoryChange.Type

const repositoryDiffChars = (files: ReadonlyArray<RepositoryChange>): number =>
  files.reduce(
    (total, { diff }) =>
      diff._tag === "Lines"
        ? diff.lines.reduce((chars, line) => chars + line.text.length + 1, total)
        : total,
    0,
  )

export const RepositoryChanges = Schema.Struct({
  folder: AbsolutePath,
  files: Schema.Array(RepositoryChange).check(Schema.isMaxLength(LIMITS.maxRepositoryChanges)),
  total: LineCount,
}).check(
  Schema.makeFilter(
    (changes: { readonly files: ReadonlyArray<RepositoryChange>; readonly total: number }) =>
      changes.total < changes.files.length
        ? `Expected a total of at least the ${changes.files.length} files listed.`
        : repositoryDiffChars(changes.files) <= LIMITS.maxRepositoryDiffChars
          ? undefined
          : `Expected at most ${LIMITS.maxRepositoryDiffChars} characters of diff lines.`,
  ),
)
export type RepositoryChanges = typeof RepositoryChanges.Type

export class NoRepository extends Schema.TaggedError<NoRepository>()("NoRepository", {
  session: SessionId,
  block: Schema.String,
}) {}

export class RepositoryUnreadable extends Schema.TaggedError<RepositoryUnreadable>()(
  "RepositoryUnreadable",
  { folder: Schema.String, message: Schema.String },
) {}

export class GetRepositoryChanges extends Rpc.make("GetRepositoryChanges", {
  payload: block,
  success: RepositoryChanges,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository, RepositoryUnreadable]),
}).middleware(PersonOnlyMiddleware) {}

export const OutputPath = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}(?:/${PATH_PART})*$`), {
    expected: "a path inside the output folder, its parts joined with /",
  }),
)

/** The reasons a next file's diff is `Unreadable`, each a fixed phrase the window words itself. */
export const NEXT_FILE_UNREADABLE = {
  permissionDenied: "Permission denied.",
  notAFile: "It is not a file.",
  outsideItsFolder: "It leads outside its folder.",
  notRead: "It could not be read.",
} as const

export const NextFileDiff = Schema.Union([
  Schema.TaggedStruct("Lines", {
    lines: Schema.Array(DiffLine).check(Schema.isMaxLength(LIMITS.maxNextFileLines)),
    more: Schema.optionalKey(LineCount),
  }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Skipped", {}),
  Schema.TaggedStruct("Unreadable", {
    reason: Schema.Literals(Object.values(NEXT_FILE_UNREADABLE)),
  }),
])
export type NextFileDiff = typeof NextFileDiff.Type

export const NextFile = Schema.Struct({
  path: OutputPath,
  change: FileChange.fields.change,
  additions: LineCount,
  deletions: LineCount,
  diff: NextFileDiff,
  edited: Schema.optionalKey(Schema.Literals(["changed", "wasThere", "untracked", "deleted"])),
  state: Schema.optionalKey(Schema.Literals(["held", "kept"])),
})
export type NextFile = typeof NextFile.Type

const nextFilesChars = (files: ReadonlyArray<NextFile>): number =>
  files.reduce(
    (total, { diff }) =>
      diff._tag === "Lines"
        ? diff.lines.reduce((chars, line) => chars + line.text.length + 1, total)
        : total,
    0,
  )

const nextFilesLines = (files: ReadonlyArray<NextFile>): number =>
  files.reduce((total, { diff }) => (diff._tag === "Lines" ? total + diff.lines.length : total), 0)

interface NextFilesCounts {
  readonly files: ReadonlyArray<NextFile>
  readonly total: number
  readonly edited?: number
  readonly held?: number
  readonly kept?: number
}

const COUNTED = [
  { name: "edited", listed: (file: NextFile) => file.edited !== undefined },
  { name: "held", listed: (file: NextFile) => file.state === "held" },
  { name: "kept", listed: (file: NextFile) => file.state === "kept" },
] as const

const nextFilesCountProblem = (next: NextFilesCounts): string | undefined => {
  for (const { name, listed } of COUNTED) {
    const count = next[name] ?? 0
    if (count > next.total)
      return `Expected at most the ${next.total} files it would change ${name}.`
    if (count < next.files.filter(listed).length)
      return `Expected a count of ${name} files of at least those listed ${name}.`
  }
  return (next.held ?? 0) + (next.kept ?? 0) > (next.edited ?? 0)
    ? "Expected the held and kept files to be among the edited."
    : undefined
}

export const NextFiles = Schema.Struct({
  version: NextFilesVersion,
  folder: AbsolutePath,
  files: Schema.Array(NextFile).check(Schema.isMaxLength(LIMITS.maxNextFiles)),
  total: LineCount,
  edited: Schema.optionalKey(LineCount),
  held: Schema.optionalKey(LineCount),
  kept: Schema.optionalKey(LineCount),
  waits: Schema.optionalKey(
    Schema.Literals([
      "instructionMode",
      "agentChange",
      "blockReset",
      "autoAcceptOff",
      "noPersonChange",
      "lastRunFailed",
    ]),
  ),
  wroteNothing: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "Present when a person's change since the block's last run wrote nothing, each file it would write being held or kept: the held and kept counts are then not the last run's.",
    }),
  ),
}).check(
  Schema.makeFilter((next: NextFilesCounts) =>
    next.total < next.files.length
      ? `Expected a total of at least the ${next.files.length} files listed.`
      : (nextFilesCountProblem(next) ??
        (nextFilesLines(next.files) > LIMITS.maxNextFilesLines
          ? `Expected at most ${LIMITS.maxNextFilesLines} diff lines.`
          : nextFilesChars(next.files) > LIMITS.maxNextFilesChars
            ? `Expected at most ${LIMITS.maxNextFilesChars} characters of diff lines.`
            : undefined)),
  ),
)
export type NextFiles = typeof NextFiles.Type

export class NoNextFiles extends Schema.TaggedError<NoNextFiles>()("NoNextFiles", {
  block: BlockId,
}) {}

export class GetNextFiles extends Rpc.make("GetNextFiles", {
  payload: block,
  success: NextFiles,
  error: Schema.Union([UnknownSession, UnknownBlock, Forbidden, NoNextFiles]),
}).middleware(PersonOnlyMiddleware) {}

export const RepositoryInfo = Schema.Struct({
  folder: AbsolutePath,
  ref: Schema.String,
  refType: Schema.Literals(["branch", "tag", "detached"]),
  commit: Schema.optionalKey(Schema.String),
  remoteUrl: Schema.optionalKey(Schema.String),
})
export type RepositoryInfo = typeof RepositoryInfo.Type

export class GetRepositoryInfo extends Rpc.make("GetRepositoryInfo", {
  payload: block,
  success: RepositoryInfo,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository, RepositoryUnreadable]),
}).middleware(PersonOnlyMiddleware) {}

const RepositoryName = Schema.NonEmptyString.check(
  Schema.isPattern(new RegExp(`^${PATH_PART}$`), { expected: "a name, with no / in it" }),
)

export const RepositoryEntry = Schema.Struct({
  name: RepositoryName,
  kind: Schema.Literals(["file", "folder"]),
  ignored: Schema.optionalKey(Schema.Literal(true)),
})
export type RepositoryEntry = typeof RepositoryEntry.Type

export const RepositoryFolder = Schema.Struct({
  folder: AbsolutePath,
  path: Schema.optionalKey(RepositoryPath),
  entries: Schema.Array(RepositoryEntry).check(Schema.isMaxLength(LIMITS.maxRepositoryEntries)),
  truncated: Schema.optionalKey(Schema.Literal(true)),
})
export type RepositoryFolder = typeof RepositoryFolder.Type

export class GetRepositoryFolder extends Rpc.make("GetRepositoryFolder", {
  payload: { ...block, path: Schema.optionalKey(RepositoryPath) },
  success: RepositoryFolder,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository, RepositoryUnreadable]),
}).middleware(PersonOnlyMiddleware) {}

export const RepositoryFileContent = Schema.Union([
  Schema.TaggedStruct("Text", {
    text: Schema.String.check(Schema.isMaxLength(LIMITS.maxRepositoryFileBytes)),
  }),
  Schema.TaggedStruct("Binary", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("Unreadable", { reason: Schema.String }),
])
export type RepositoryFileContent = typeof RepositoryFileContent.Type

export const RepositoryFile = Schema.Struct({
  path: RepositoryPath,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  content: RepositoryFileContent,
})
export type RepositoryFile = typeof RepositoryFile.Type

export class GetRepositoryFile extends Rpc.make("GetRepositoryFile", {
  payload: { ...block, path: RepositoryPath },
  success: RepositoryFile,
  error: Schema.Union([UnknownSession, Forbidden, NoRepository]),
}).middleware(PersonOnlyMiddleware) {}

export const LookupRefusal = Schema.Literals([
  "notTrusted",
  "noLookup",
  "notConfigured",
  "notSignedIn",
  "busy",
  "badRequest",
  "tooLarge",
  "tookTooLong",
])
export type LookupRefusal = typeof LookupRefusal.Type

export class LookupRefused extends Schema.TaggedError<LookupRefused>()("LookupRefused", {
  block: BlockId,
  reason: LookupRefusal,
  message: Schema.String,
}) {}

const LookupRequestJson = Schema.Json.check(
  Schema.makeFilter((request: Schema.Json) =>
    JSON.stringify(request).length <= LIMITS.maxLookupRequestChars
      ? undefined
      : `Expected a request of at most ${LIMITS.maxLookupRequestChars} characters as JSON.`,
  ),
)

const LookupReplyJson = Schema.Json.check(
  Schema.makeFilter((reply: Schema.Json) =>
    JSON.stringify(reply).length <= LIMITS.maxLookupReplyChars
      ? undefined
      : `Expected a reply of at most ${LIMITS.maxLookupReplyChars} characters as JSON.`,
  ),
)

export class Lookup extends Rpc.make("Lookup", {
  payload: { ...block, request: LookupRequestJson },
  success: LookupReplyJson,
  error: Schema.Union([
    UnknownSession,
    UnknownBlock,
    Forbidden,
    InstructionModeOn,
    LookupRefused,
    LookupFailed,
  ]),
}).middleware(PersonOnlyMiddleware) {}

export const Suggestion = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  detail: Schema.optionalKey(Schema.String),
})
export type Suggestion = typeof Suggestion.Type

export const SuggestReply = Schema.Union([
  Schema.TaggedStruct("Items", {
    items: Schema.Array(Suggestion).check(Schema.isMaxLength(LIMITS.maxSuggestions)),
    /** The list holds items that these leave out. */
    more: Schema.Boolean,
    note: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("SignIn", { block: BlockId }),
  Schema.TaggedStruct("Waiting", { on: Schema.NonEmptyArray(Schema.String) }),
  Schema.TaggedStruct("Unavailable", { message: Schema.String }),
  Schema.TaggedStruct("NotOffered", {}),
])
export type SuggestReply = typeof SuggestReply.Type

export const SuggestRefusal = Schema.Literals(["notTrusted", "noSuggest", "busy", "tookTooLong"])
export type SuggestRefusal = typeof SuggestRefusal.Type

export class SuggestRefused extends Schema.TaggedError<SuggestRefused>()("SuggestRefused", {
  block: BlockId,
  reason: SuggestRefusal,
  message: Schema.String,
}) {}

export class Suggest extends Rpc.make("Suggest", {
  payload: {
    ...block,
    field: Schema.String,
    query: Schema.String.check(Schema.isMaxLength(LIMITS.maxSuggestQueryChars)),
    refresh: Schema.optionalKey(Schema.Literal(true)),
  },
  success: SuggestReply,
  error: Schema.Union([UnknownSession, UnknownBlock, Forbidden, InstructionModeOn, SuggestRefused]),
}).middleware(PersonOnlyMiddleware) {}

export class PreviewMarkdown extends Rpc.make("PreviewMarkdown", {
  payload: { text: Schema.String.check(Schema.isMaxLength(LIMITS.maxPreviewMarkdownChars)) },
  success: TreeNode,
  error: Schema.Union([Forbidden, MarkdownNotPreviewed, PreviewFailed]),
}).middleware(PersonOnlyMiddleware) {}

const Values = Schema.Record(Schema.String, FieldValue).check(
  Schema.makeFilter((values: Readonly<Record<string, unknown>>) => {
    const count = Object.keys(values).length
    if (count > LIMITS.maxValues)
      return `Expected at most ${LIMITS.maxValues} values, got ${count}.`
    const chars = JSON.stringify(values).length
    return chars > LIMITS.maxValuesChars
      ? `Expected values of at most ${LIMITS.maxValuesChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)

const PartValues = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.NullOr(Schema.String) })),
).check(
  Schema.makeFilter((parts: Readonly<Record<string, ReadonlyArray<unknown>>>) => {
    const count = Object.values(parts).reduce((sum, entered) => sum + entered.length, 0)
    if (count > LIMITS.maxValues) return `Expected at most ${LIMITS.maxValues} parts, got ${count}.`
    const chars = JSON.stringify(parts).length
    return chars > LIMITS.maxValuesChars
      ? `Expected parts of at most ${LIMITS.maxValuesChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)

export class SetValues extends Rpc.make("SetValues", {
  payload: { ...block, values: Values, parts: Schema.optionalKey(PartValues) },
  success: SetValuesResult,
  error: ClassError,
}) {}

const OutputValues = Schema.Array(
  Schema.Struct({ block: BlockId, key: Schema.String, value: Schema.NullOr(Schema.String) }),
).check(
  Schema.makeFilter((outputs: ReadonlyArray<unknown>) => {
    if (outputs.length > LIMITS.maxValues)
      return `Expected at most ${LIMITS.maxValues} outputs, got ${outputs.length}.`
    const chars = JSON.stringify(outputs).length
    return chars > LIMITS.maxValuesChars
      ? `Expected outputs of at most ${LIMITS.maxValuesChars} characters as JSON, got ${chars}.`
      : undefined
  }),
)

export class EnterOutputs extends Rpc.make("EnterOutputs", {
  payload: { ...block, outputs: OutputValues },
  success: EnterOutputsResult,
  error: Schema.Union([UnknownSession, UnknownBlock, WrongClass, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class MarkDone extends Rpc.make("MarkDone", {
  payload: { ...block, done: Schema.Boolean },
  error: Schema.Union([UnknownSession, UnknownBlock, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class TickItem extends Rpc.make("TickItem", {
  payload: { ...session, tick: TickKey, ticked: Schema.Boolean },
  error: Schema.Union([UnknownSession, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class ConfirmValues extends Rpc.make("ConfirmValues", {
  payload: block,
  success: Schema.Array(FieldView),
  error: ClassError,
}) {}

const Follows = Schema.Array(Schema.Struct({ form: BlockId, submit: SubmitName })).check(
  Schema.isMaxLength(LIMITS.maxFollowedSubmits),
)
export type Follows = typeof Follows.Type

export class RunBlock extends Rpc.make("RunBlock", {
  payload: {
    ...block,
    nextRunVersion: Schema.optionalKey(NextRunVersion),
    answer: Schema.optionalKey(
      Answer.annotate({
        description:
          "An answer to the question the block asks before its run (get_block's question): a reply naming its subject, or one sent ahead.",
      }),
    ),
    nextFilesVersion: Schema.optionalKey(NextFilesVersion),
    submit: Schema.optionalKey(SubmitName),
    follows: Schema.optionalKey(Follows),
  },
  success: RunResult,
  error: StartError,
}) {}

const nextFilesNamed = {
  ...block,
  nextFilesVersion: NextFilesVersion,
  files: Schema.NonEmptyArray(OutputPath).check(Schema.isMaxLength(LIMITS.maxRenderedFiles)),
}

export class AcceptNextFiles extends Rpc.make("AcceptNextFiles", {
  payload: { ...nextFilesNamed, follows: Schema.optionalKey(Follows) },
  success: RunResult,
  error: StartError,
}).middleware(PersonOnlyMiddleware) {}

export class KeepNextFiles extends Rpc.make("KeepNextFiles", {
  payload: nextFilesNamed,
  success: KeepResult,
  error: Schema.Union([UnknownSession, UnknownBlock, WrongClass, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class CancelBlock extends Rpc.make("CancelBlock", {
  payload: {
    ...block,
    subject: Schema.optionalKey(
      Subject.annotate({
        description:
          "Withdraw only the block's question about this subject (get_block's question.subject), and nothing else: notAsked if the block no longer asks it.",
      }),
    ),
  },
  success: CancelResult,
  error: StartError,
}) {}

export class ResetBlock extends Rpc.make("ResetBlock", {
  payload: block,
  success: ResetResult,
  error: StartError,
}) {}

export class ReloadFiles extends Rpc.make("ReloadFiles", {
  payload: { ...block, hash: ContentHash },
  success: ReloadFilesResult,
  error: Schema.Union([UnknownSession, UnknownBlock, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class WaitForBlock extends Rpc.make("WaitForBlock", {
  payload: {
    ...block,
    timeoutMillis: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(LIMITS.maxWaitMillis),
      ),
    ),
    logOffset: Schema.optionalKey(LogOffset),
    logLimit: Schema.optionalKey(LogLimit),
  },
  success: Schema.Struct({ block: BlockView, timedOut: Schema.Boolean }),
  error: BlockError,
}) {}

export class GetOutputs extends Rpc.make("GetOutputs", {
  payload: session,
  success: Schema.Record(Schema.String, Schema.Record(Schema.String, OutputView)),
  error: SessionError,
}) {}

export class ActOnCredential extends Rpc.make("ActOnCredential", {
  payload: { ...block, action: CredentialAction },
  success: ActResult,
  error: StartError,
}) {}

export class ResolveApproval extends Rpc.make("ResolveApproval", {
  payload: {
    ...session,
    approval: ApprovalId,
    approve: Schema.Boolean,
    follows: Schema.optionalKey(Follows),
  },
  success: ResolveResult,
  error: Schema.Union([UnknownSession, UnknownApproval, Forbidden, InstructionModeOn]),
}).middleware(PersonOnlyMiddleware) {}

export class GetSettings extends Rpc.make("GetSettings", {
  success: SettingsView,
}) {}

export class ChangeSettings extends Rpc.make("ChangeSettings", {
  payload: { changes: SettingsChange },
  success: ChangeSettingsResult,
  error: Schema.Union([Forbidden, SettingsNotSaved]),
})
  .annotate(Rpc.ParseOptions, { onExcessProperty: "error", errors: "all" })
  .middleware(PersonOnlyMiddleware) {}

export class HideInRunbook extends Rpc.make("HideInRunbook", {
  payload: { session: SessionId, key: HiddenKey },
  success: ChangeSettingsResult,
  error: Schema.Union([Forbidden, UnknownSession, SettingsNotSaved]),
}).middleware(PersonOnlyMiddleware) {}

export class WatchSettings extends Rpc.make("WatchSettings", {
  success: SettingsView,
  stream: true,
}) {}

export const CaCertificateSummary = Schema.Struct({
  subject: Schema.String,
  issuer: Schema.String,
  validFrom: Schema.String,
  validTo: Schema.String,
  fingerprint256: Schema.String,
  isCa: Schema.Boolean,
})
export type CaCertificateSummary = typeof CaCertificateSummary.Type

export const CustomCaView = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  certificates: Schema.Array(CaCertificateSummary),
  error: Schema.optionalKey(Schema.String),
})
export type CustomCaView = typeof CustomCaView.Type

export class GetCustomCa extends Rpc.make("GetCustomCa", {
  success: CustomCaView,
  error: Forbidden,
}).middleware(PersonOnlyMiddleware) {}

export class WatchAgentListener extends Rpc.make("WatchAgentListener", {
  success: AgentAccessState,
  error: Forbidden,
  stream: true,
}).middleware(PersonOnlyMiddleware) {}

export const LoginPathState = Schema.Union([
  Schema.TaggedStruct("Read", {}),
  Schema.TaggedStruct("NotRead", {
    failure: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    message: Schema.String,
  }),
])
export type LoginPathState = typeof LoginPathState.Type

export class WatchLoginPath extends Rpc.make("WatchLoginPath", {
  success: LoginPathState,
  error: Forbidden,
  stream: true,
}).middleware(PersonOnlyMiddleware) {}

export const DOCS_URL = "https://runbooks.gruntwork.io/"
export const ISSUES_URL = "https://github.com/gruntwork-io/runbooks/issues"

export const WINDOW_COMMANDS = [
  "find",
  "findNext",
  "findPrevious",
  "commandPalette",
  "openFromUrl",
  "switchSession",
  "renameSession",
  "resetSession",
  "preferences",
  "customCa",
  "launchNotice",
] as const
export const WindowCommand = Schema.Literals(WINDOW_COMMANDS)
export type WindowCommand = typeof WindowCommand.Type

export const WindowCommandSent = Schema.Struct({ command: WindowCommand })
export type WindowCommandSent = typeof WindowCommandSent.Type

export class SendWindowCommand extends Rpc.make("SendWindowCommand", {
  payload: { command: WindowCommand },
  error: Forbidden,
}).middleware(PersonOnlyMiddleware) {}

export class WatchWindowCommands extends Rpc.make("WatchWindowCommands", {
  success: WindowCommandSent,
  error: Forbidden,
  stream: true,
}).middleware(PersonOnlyMiddleware) {}

export const WINDOW_COMMANDS_HELD = 16

export const APP_COMMANDS = [
  "openRunbook",
  "installCli",
  "uninstallCli",
  "chooseCustomCa",
  "closeRunbook",
  "reloadRunbook",
  "zoomIn",
  "zoomOut",
  "actualSize",
  "closeLaunchNotice",
  "retryLaunch",
] as const
export const AppCommand = Schema.Literals(APP_COMMANDS)
export type AppCommand = typeof AppCommand.Type

export const AppCommandSent = Schema.Struct({ command: AppCommand })
export type AppCommandSent = typeof AppCommandSent.Type

export class SendAppCommand extends Rpc.make("SendAppCommand", {
  payload: { command: AppCommand },
  error: Forbidden,
}).middleware(PersonOnlyMiddleware) {}

export class WatchAppCommands extends Rpc.make("WatchAppCommands", {
  success: AppCommandSent,
  error: Forbidden,
  stream: true,
}).middleware(PersonOnlyMiddleware) {}

export const APP_COMMANDS_HELD = 16

export class OpenFromUrl extends Rpc.make("OpenFromUrl", {
  payload: { source: Schema.String.check(Schema.isMaxLength(LIMITS.maxRemoteSourceLength)) },
  error: Schema.Union([RemoteSourceError, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export class InstallCli extends Rpc.make("InstallCli", {
  error: Schema.Union([CliInstallError, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

const PickedPathText = AbsolutePath.check(Schema.isMaxLength(LIMITS.maxPickedPathLength))

export const PickedPath = Schema.Union([
  Schema.TaggedStruct("Picked", {
    path: PickedPathText.check(
      Schema.isPattern(/^\P{Cc}*$/u, { expected: "a path with no control character" }),
    ),
  }),
  Schema.TaggedStruct("Cancelled", {}),
]).annotate({ identifier: "PickedPath" })
export type PickedPath = typeof PickedPath.Type

export class PickPath extends Rpc.make("PickPath", {
  payload: { kind: PathKind, startIn: Schema.optionalKey(PickedPathText) },
  success: PickedPath,
  error: Schema.Union([PickPathError, Forbidden]),
}).middleware(PersonOnlyMiddleware) {}

export const NotOpenedReason = Schema.Union([
  Schema.TaggedStruct("Invalid", {
    /** At most MAX_ERRORS, in the file's order, then the one that counts the rest. */
    errors: Schema.NonEmptyArray(ConfigError),
    /** Every error, also those the list leaves out. */
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  Schema.TaggedStruct("Missing", {}),
  Schema.TaggedStruct("NoRunbookInFolder", {}),
  Schema.TaggedStruct("NotARunbook", {}),
  Schema.TaggedStruct("Unreadable", { message: Schema.String }),
  Schema.TaggedStruct("UnknownFolder", {}),
  Schema.TaggedStruct("AgentHasIt", {}),
  Schema.TaggedStruct("NotSaved", {}),
  Schema.TaggedStruct("Busy", {}),
  Schema.TaggedStruct("SessionsUnreadable", { message: Schema.String }),
  Schema.TaggedStruct("Remote", { message: Schema.String }),
  Schema.TaggedStruct("Failed", { message: Schema.String }),
])
export type NotOpenedReason = typeof NotOpenedReason.Type

export const unreadableReason = ({
  message,
  missing,
  said,
}: RunbookUnreadable): Exclude<NotOpenedReason, { readonly _tag: "Invalid" }> => {
  if (missing === true) return { _tag: "Missing" }
  return said === undefined ? { _tag: "Failed", message } : { _tag: "Unreadable", message: said }
}

export const LaunchNotice = Schema.Union([
  Schema.TaggedStruct("NotOpened", {
    /** What the title calls it. None for a session that is no longer saved. */
    name: Schema.optionalKey(Schema.String),
    /** The path, or the URL without its secrets. */
    from: Schema.optionalKey(Schema.String),
    /** The file that was read, which an error's place is told against. */
    runbook: Schema.optionalKey(Schema.String),
    remote: Schema.optionalKey(Schema.Literal(true)),
    reason: NotOpenedReason,
    /** How many files were dropped, when it was more than one. */
    dropped: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))),
    retry: Schema.Literals(["none", "offered", "running"]),
  }),
  Schema.TaggedStruct("OthersNotOpened", {
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  Schema.TaggedStruct("OpenedFirst", {
    files: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
    runbook: Schema.String,
  }),
])
export type LaunchNotice = typeof LaunchNotice.Type

export class GetLaunchNotice extends Rpc.make("GetLaunchNotice", {
  success: Schema.NullOr(LaunchNotice),
  error: Forbidden,
}).middleware(PersonOnlyMiddleware) {}

export class AgentAccessMiddleware extends RpcMiddleware.Service<
  AgentAccessMiddleware,
  { requires: Caller }
>()("@runbooks/core/engine/AgentAccessMiddleware", { error: Forbidden }) {}

export const EngineProtocol = RpcGroup.make(
  OpenSession,
  CloseSession,
  ListSessions,
  GetSession,
  GetDocument,
  TrustSession,
  ForgetTrust,
  RenameSession,
  ListSavedSessions,
  ResumeSession,
  ResetSession,
  DeleteSavedSession,
  LaunchRunbook,
  GetSessionFolder,
  OpenSessionFolder,
  ShowRunbookFile,
  Events,
  ReadEvents,
  GetBlock,
  GetScriptFiles,
  GetGeneratedFiles,
  ReviewGeneratedFiles,
  GetRepositories,
  GetRepositoryChanges,
  GetRepositoryInfo,
  GetRepositoryFolder,
  GetRepositoryFile,
  GetNextFiles,
  Lookup,
  Suggest,
  PreviewMarkdown,
  SetValues,
  EnterOutputs,
  MarkDone,
  TickItem,
  ConfirmValues,
  RunBlock,
  AcceptNextFiles,
  KeepNextFiles,
  CancelBlock,
  ResetBlock,
  ReloadFiles,
  WaitForBlock,
  GetOutputs,
  ActOnCredential,
  ResolveApproval,
  GetSettings,
  ChangeSettings,
  HideInRunbook,
  WatchSettings,
  WatchAgentListener,
  WatchLoginPath,
  SendWindowCommand,
  WatchWindowCommands,
  SendAppCommand,
  WatchAppCommands,
  OpenFromUrl,
  InstallCli,
  PickPath,
  GetCustomCa,
  GetLaunchNotice,
)
  .middleware(AgentAccessMiddleware)
  .middleware(CallerMiddleware)
export type EngineCommand = RpcGroup.Rpcs<typeof EngineProtocol>

export type EngineServed =
  | Rpc.ToHandler<EngineCommand>
  | AgentAccessMiddleware
  | PersonOnlyMiddleware

export type EngineClient = RpcClient.RpcClient<EngineCommand, RpcClientError.RpcClientError>

type PersonOnlyTag<R> =
  R extends Rpc.Rpc<infer Tag, infer _P, infer _S, infer _E, infer M, infer _R>
    ? typeof PersonOnlyMiddleware extends M
      ? Tag
      : never
    : never
export type PersonOnly = PersonOnlyTag<EngineCommand>

const isPersonOnly = (
  rpc: EngineCommand,
): rpc is Extract<EngineCommand, { readonly _tag: PersonOnly }> => {
  const middlewares: ReadonlySet<unknown> = rpc.middlewares
  return middlewares.has(PersonOnlyMiddleware)
}
export const PERSON_ONLY: ReadonlyArray<PersonOnly> = Array.from(EngineProtocol.requests.values())
  .filter(isPersonOnly)
  .map((rpc) => rpc._tag)

export type InstructionModeRequest =
  | { readonly _tag: Exclude<EngineCommand["_tag"], "ResolveApproval"> }
  | { readonly _tag: "ResolveApproval"; readonly approve: boolean }

/** Instruction mode runs nothing, so nothing it starts may reach a machine, a login or a git host. */
export function takenInInstructionMode(request: InstructionModeRequest): boolean {
  switch (request._tag) {
    case "RunBlock":
    case "AcceptNextFiles":
    case "CancelBlock":
    case "ResetBlock":
    case "ActOnCredential":
    case "Lookup":
    case "Suggest":
      return false
    case "ResolveApproval":
      return !request.approve
    case "OpenSession":
    case "CloseSession":
    case "ListSessions":
    case "GetSession":
    case "GetDocument":
    case "TrustSession":
    case "ForgetTrust":
    case "RenameSession":
    case "ListSavedSessions":
    case "ResumeSession":
    case "ResetSession":
    case "DeleteSavedSession":
    case "LaunchRunbook":
    case "GetSessionFolder":
    case "OpenSessionFolder":
    case "ShowRunbookFile":
    case "Events":
    case "ReadEvents":
    case "GetBlock":
    case "GetScriptFiles":
    case "GetGeneratedFiles":
    case "ReviewGeneratedFiles":
    case "GetRepositories":
    case "GetRepositoryChanges":
    case "GetRepositoryInfo":
    case "GetRepositoryFolder":
    case "GetRepositoryFile":
    case "GetNextFiles":
    case "KeepNextFiles":
    case "PreviewMarkdown":
    case "SetValues":
    case "EnterOutputs":
    case "MarkDone":
    case "TickItem":
    case "ConfirmValues":
    case "ReloadFiles":
    case "WaitForBlock":
    case "GetOutputs":
    case "GetSettings":
    case "ChangeSettings":
    case "HideInRunbook":
    case "WatchSettings":
    case "WatchAgentListener":
    case "WatchLoginPath":
    case "SendWindowCommand":
    case "WatchWindowCommands":
    case "SendAppCommand":
    case "WatchAppCommands":
    case "OpenFromUrl":
    case "InstallCli":
    case "PickPath":
    case "GetCustomCa":
    case "GetLaunchNotice":
      return true
  }
}

export const BASELINE_MCP_TOOLS = {
  list_sessions: "ListSessions",
  get_session: "GetSession",
  get_block: "GetBlock",
  set_inputs: "SetValues",
  confirm_inputs: "ConfirmValues",
  run_block: "RunBlock",
  act_on_block: "ActOnCredential",
  wait_for_block: "WaitForBlock",
  cancel_block: "CancelBlock",
  get_outputs: "GetOutputs",
} as const satisfies Record<string, EngineCommand["_tag"]>
