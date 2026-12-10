/**
 * The MCP tools' contract. There is one tool per command of the engine
 * protocol that an agent may send and that answers once, and the same tools
 * whichever way an agent reaches the engine: `runbooks mcp` with the engine
 * in its own process, over stdio; `runbooks mcp --app`, which forwards each
 * call to the running app; and the app's own listener.
 *
 * - A tool's arguments are its command's payload, and its input schema is
 *   the payload's, as JSON Schema, refusing a key the payload does not have.
 *   A call whose arguments do not decode is refused before the engine sees
 *   it, with every problem at its path, and no value under `values` quoted.
 *   So is one that holds a mark such as `[U+00AD]` (`refusedMarks`): the
 *   text a tool gave in place of a character no reader sees.
 * - A result's `structuredContent` is `{ result }`, the command's success as
 *   the protocol encodes it, and its output schema is that, so a field or an
 *   event the protocol gains reaches the tools with no edit here. Its text
 *   is the same JSON.
 * - A command's error is a tool error, `isError` with `{ error }`: the
 *   protocol's tagged error as it encodes it, or an `McpFault`. An expected
 *   outcome, such as `Refused` or `AwaitingApproval`, is a result. An
 *   `InstructionModeOn` error also has a `message` (`instructionModeWords`):
 *   an agent can't turn the mode off, so it says who can.
 * - The transport, never the arguments, makes the caller an agent: each
 *   server's engine client is made with origin "agent".
 * - A command in `PERSON_ONLY`, and a stream, has no tool. `ReadEvents`
 *   reads what `Events` streams, and `GetSettings` what `WatchSettings` does.
 * - What a tool says of who answers what a call asks depends on where it
 *   is served (`ToolsServed`): its name, schemas and results do not.
 */
import { Schema } from "effect"
import type { Rpc, RpcSchema } from "effect/rpc"
import {
  APPROVED_CREDENTIAL_ACTIONS,
  DOCS_URL,
  type EngineCommand,
  LIMITS,
  type PersonOnly,
} from "@runbooks/core/protocol"

/** The tag of each command in `R` that answers once. */
type UnaryTag<R> =
  R extends Rpc.Rpc<infer Tag, infer _P, infer Success, infer _E, infer _M, infer _R>
    ? Success extends RpcSchema.Stream<infer _A, infer _X>
      ? never
      : Tag
    : never

/** The commands an agent's tools send. */
export type AgentCommand = Exclude<UnaryTag<EngineCommand>, PersonOnly>

/** MCP's tool annotations: hints a client may show the person or act on. */
interface ToolHints {
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

export interface ToolDescriptor {
  /** The tool's name: today's in-app server's for the ten baseline commands, the tag in snake case for the rest. */
  readonly name: string
  readonly title: string
  /** What an agent reads to choose the tool and its arguments. */
  readonly description: string
  readonly hints: ToolHints
}

/**
 * Where the tools are served, which says who answers what a call asks.
 * `window`: beside the app's window, as the app's listener and
 * `runbooks mcp --app` serve them, where the person trusts a runbook,
 * approves an agent's run, and answers a block's question. `headless`:
 * with no window, as `runbooks mcp` on its own serves them, with agent
 * access on and `confirmAgentRuns` off, so nothing awaits approval and
 * only the agent answers a question.
 */
export type ToolsServed = "window" | "headless"

const READ: ToolHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
}
const ENTER: ToolHints = { ...READ, readOnlyHint: false }
const RUNS: ToolHints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
}

/** What an agent chooses at a level the person may type a target at (`Level.typed`). */
const TYPED_TARGET =
  "At a ChoosingTarget `level` with `typed`, or a SignIn's `targets` at a level SignedOut's `choices` lists, an agent chooses only an `id` in `options`: only the person types one it does not list, such as a self-hosted instance's host, and an agent's SignIn `typed` is NotOffered."

/**
 * What ChangeTarget does to a Ready block, and when it is refused, and what
 * an agent reads of a call that waited for approval (`words.listingAfterApproval`).
 */
const changeTarget = (words: { readonly listingAfterApproval: string }) =>
  `ChangeTarget at a \`level\` after sign-in that the block does not pin takes a Ready block out of Ready: it lists the level's targets, marks the one it has as \`current\`, and waits for a ChooseTarget. Cancel gives the change up, back to the Ready block as it was. It is refused with \`InUse\` while a run that uses the block's login is running, as is a ChooseTarget on a Ready block, and with \`NotOffered\` at a level the block fixes for this login, such as an Azure service principal's tenant. Either answers \`ListingFailed\`, with the provider's words, when the call is answered at once and the level's targets can't be listed: the block stays as it was.${words.listingAfterApproval}`

/**
 * What Switch does to a Ready block, and when it is refused: a login is made
 * at one target of a level the sign-in form asks, as GitAuth's host, so
 * another is a new sign-in, which the block keeps its login for.
 */
const SWITCH =
  "Switch at the `level` of a Ready block's `switch` takes the block out of Ready to its sign-in form again: it is Switching, with the login it keeps (`identity`), the sign-in `methods`, and the targets listed at the level (`choices`), the one the login has marked `default`. SignIn then signs in at one of them (`targets`), and must name each level the form asks: a SignIn that names none is NotOffered. The block keeps its login until that sign-in is accepted: one that fails, one the block won't use (a token that expires within five minutes), and Cancel, leave it as it was, and nothing is signed out while it switches. An accepted sign-in replaces the login. It is refused with `InUse` while a run that uses the login is running, with `NotOffered` at a level the block doesn't offer, and with `ListingFailed` when the level's targets can't be listed, and the block stays Ready."

/** What CheckAgain with `targets` does: a signed-out form's lookup at the targets picked. */
const LOOK_AT =
  "CheckAgain with `targets`, on a SignedOut block whose `choices` list them (an `id` in a level's `options`, at each level it names), looks for a login at those targets alone, as picking a host in GitAuth's form does: the block is Detecting, then Found with what it found there, which Confirm takes into use and Decline gives up, or SignedOut with its form as it was. Elsewhere it is NotAllowed, and a target not listed NotOffered. An empty `targets` looks everywhere, as CheckAgain without it."

/** What a signed-in block's rows are, and the action that fixes one. */
const TENANT_ROWS =
  "A Ready block that lists roles (`reach`, as AzureAuth's `tenants`) has a row for each: its tenant, and whether the sign-in reaches it. SignInTo takes a role of a row that needs a sign-in or MFA, or that could not be checked: the block signs in to that tenant, the person finishes it in their browser, and every row is checked again. It is refused (InUse) while a run that uses the login is running. A ChoosingTarget with `needsSignIn` names the target the provider wants the person to sign in to before the choice can go on: SignInTo with that `level` and `id` signs in to it, and the choice goes on from there."

const RUNS_FOR_REAL =
  "It runs the block's scripts on the person's machine, with their environment and credentials: they can create, change or destroy real resources."

/**
 * What every tool whose command answers a union says of it, so that a
 * variant the protocol gains needs no edit here: the output schema lists
 * each.
 */
const TAGGED_RESULT = "The result's `_tag` says what happened; the output schema lists each."

/** What a block's `markedDone` tells an agent: what the person did is not in the block's status or outputs. */
const MARKED_DONE =
  "A block the person marked done in instruction mode has `markedDone: true`: they did its step by hand, outside Runbooks, so its status and outputs are as they were. Only the person sets or clears `markedDone`, and a reset of the block clears it."
/** What a run that meets its block's question answers, wherever the tools are served, for any block. */
const QUESTION =
  "Asked means the block asks a question before its run, and nothing ran: get_block's `question` says what it is about (`subject`), its heading and message, and its `choices`, each a `key` and `label` with what it `does`, or `personOnly` with any `effects` it has beyond the block's."

/** How an answer to that question is taken, wherever the tools are served. */
const QUESTION_ANSWER =
  "An answer whose `subject` is not what the block asks about now is not taken: the block asks again, or the run is Refused QuestionGone. `ahead: true` in place of `subject` answers ahead, for whatever the run meets, with no question: it skips the question and its checks, so send it only as your own explicit answer to any question the block may ask. Only the person gives a `personOnly` choice: yours is Forbidden. A choice the block, or in a reply the question, doesn't offer is Refused NotOffered."

/**
 * What an Update, a run of a block that renders its files once it ran (a
 * Template's), writes, and why one is refused, wherever the tools are
 * served. The person sees the files in the window; an agent sees only
 * where the engine is with them.
 */
const UPDATE =
  "A run of a block that renders files (`nextFiles` in get_session's `shown`) after its first is an Update: it writes the files rendered for the version shown. While `nextFiles` is `Rendering` or `Failed`, it is refused NextFilesChanged: run it again once `nextFiles` is `Rendered`, which a `Failed` one is only after something it reads changes. OutputChanged means nothing was written: a file it would write over or remove changed since the block last wrote it, or the block didn't write it."

/** What the tools say of who answers what a call asks, where they are served. */
const WORDS: {
  readonly [S in ToolsServed]: {
    /** Who trusts a session, after "Nothing in a session runs until the person trusts the runbook as it is now". */
    readonly trust: string
    /** Whether a credential action that uses or forgets a login may wait, after "use or forget a login". */
    readonly credentialWaits: string
    /** What AwaitingApproval means, or that none is asked. */
    readonly awaitingApproval: string
    /** Where an agent reads what came of a ChangeTarget the person approved, after "the block stays as it was"; empty where none is asked. */
    readonly listingAfterApproval: string
    /** Who answers a block's question, and how. */
    readonly question: string
    /** What wait_for_block waits for of that question, after its own words: nothing more, or that no one answers. */
    readonly heldQuestion: string
    /** Who writes over a change an Update was refused for (`OutputChanged`), after `UPDATE`. */
    readonly overChange: string
  }
} = {
  window: {
    trust:
      ", in the window: one you open is untrusted, unless they chose to trust this runbook until it changes and it hasn't (its `trust` says `remembered`), or trusted it, unchanged since, in a session saved before. When it changed since they chose, its `trust` names what `changed`.",
    credentialWaits: ", so an agent's may await the person's approval.",
    awaitingApproval:
      "AwaitingApproval means the person approves or denies it in the window: follow with wait_for_block, or read_events for its ApprovalResolved.",
    listingAfterApproval:
      " A call that waits for approval is answered `AwaitingApproval`, never `ListingFailed`: once the person approves it, read_events gives `ApprovalResolved` with `approved: true`, then a `CredentialChanged` when the block moves to `ChoosingTarget`. When the targets can't be listed, no `CredentialChanged` follows and get_block's `credential` stays `Ready`: nothing shows the provider's words.",
    question:
      "The person may answer in the window: follow with wait_for_block. Or answer it yourself: run it again with `answer: { choice, subject }`, the key of a choice that isn't personOnly and the subject the block asks about, or withdraw the question with cancel_block.",
    heldQuestion: "",
    overChange:
      "Only the person writes over a change, once they see it, and they can Update in the window.",
  },
  headless: {
    trust:
      ", and no window is open to trust one in: only the runbooks `runbooks mcp` was started with are trusted, and one you open stays untrusted.",
    credentialWaits: ".",
    awaitingApproval:
      "No window is open, so nothing awaits the person's approval: `confirmAgentRuns` is off, and what you ask starts at once.",
    listingAfterApproval: "",
    question:
      "No window is open to answer, so you do: run it again with `answer: { choice, subject }`, the key of a choice that isn't personOnly and the subject the block asks about, or change the values that led to it, or withdraw the question with cancel_block.",
    heldQuestion:
      " No window is open to answer a block's question, so don't wait for an answer: give one with run_block, or withdraw the question with cancel_block.",
    overChange:
      "No window is open for the person to Update in: put the files back as the block wrote them and run it again, or open the runbook in the app.",
  },
}

/**
 * Every agent's tool, its words for where it is `served`. A command the
 * protocol gains fails the build here until it has one.
 */
export const toolsFor = (served: ToolsServed): { readonly [C in AgentCommand]: ToolDescriptor } => {
  const words = WORDS[served]
  return {
    ListSessions: {
      name: "list_sessions",
      title: "List sessions",
      description:
        "The sessions open in the engine, in the order they were opened: each one's id, name, runbook path, title, number of blocks, and who opened it (`openedBy`: person or agent; an agent closes only its own). Pass a session's id as `session` to the other tools.",
      hints: READ,
    },
    OpenSession: {
      name: "open_session",
      title: "Open a runbook",
      description: `Opens the runbook at an absolute \`path\` in a session, or resumes its saved session, unless a run or the person's mark finished that one: then the session is new, and its \`previousFinished\` says when the last one finished. Nothing in a session runs until the person trusts the runbook as it is now${words.trust} \`watch\` is \`off\` (the default) or \`notice\`: a mode that reloads the runbook keeps its trust, so only the person chooses one. It gives the session as get_session does.`,
      hints: ENTER,
    },
    CloseSession: {
      name: "close_session",
      title: "Close a session",
      description:
        "Closes a session you opened with open_session: it denies the approvals it holds, stops its runs, each with its grace, and ends its events. A session the person opened, in the window or for you, is theirs to close: yours is Forbidden, `openedByPerson`.",
      hints: { ...ENTER, destructiveHint: true },
    },
    GetSession: {
      name: "get_session",
      title: "Show a session",
      description:
        "A session: whether it is trusted, its `sequence` (the `after` for read_events), each block in order with its class and the `actions` you may take on it now, and, once a run or the person's mark finished the session, which block's and when (`finished`). A form, task or credential block has its `status`, and a display block none; a task or credential block has the `approval` its run or action awaits. " +
        MARKED_DONE +
        " Present only while it holds: why the session is not being saved (`notSaved`), why it holds back a reload of its runbook (`reloadHeld`), and why it watches nothing (`unwatched`). A task's `question` is the question it asks before its run, which run_block answers and cancel_block withdraws; the warnings under its description, its `notices`, show in get_block. A block that reads data for its view has its `viewData` state here: a `Read` without its `data`, which get_block gives, or why its latest read kept none, such as `TooLarge`, `SessionFull` or `ReadFailed`.",
      hints: READ,
    },
    GetDocument: {
      name: "get_document",
      title: "Show a session's runbook",
      description:
        "The session's runbook as written, as the window draws it: its hash, its markdown as a tree, and each block in document order, with its index, tag, id (and `idAsWritten`, the id as the author wrote it, where that differs), class and where it is written. It changes only with a DocumentChanged event, which renews every index.",
      hints: READ,
    },
    GetBlock: {
      name: "get_block",
      title: "Show a block",
      description:
        "One block, with what its class has. A form, task or credential block has its status and its outputs, and a display block neither; a task or credential block, the approval its run or action awaits; a task, a page of its latest run's log (from `logOffset`, at most `logLimit` lines; `total` counts them) and the files its run touched; a form, or a task with a form of its own, the fields with their values, defaults, validations and whether you reviewed them; and a credential block, its state, and the actions its state takes (`credentialActions`), absent while it takes none: an action not listed is refused NotAllowed, and a listed one can still be refused, such as NotOffered when the block offers no such level, method or target. " +
        MARKED_DONE +
        " Present only while it holds: a task's `question`, the question it asks before its run, which run_block answers and cancel_block withdraws; and its `notices`, the warnings under its description, each a heading and a message, such as that its run used the PATH from before, until its next run starts or it is reset. A task's `fromEarlierRun` is true while its outputs are those of a run from an earlier session and the task read something that may have changed since, such as an Azure sign-in or a repository, so the outputs may describe it as it no longer is, until it runs again; a field whose options or default read such outputs lists their blocks in its own `fromEarlierRun`. A field whose options are the output of a block that has not given it (it has not run, or its run failed or was reset) lists that block in its `optionsWaitFor` until it does, and has no `options` until then. Nothing waits for `fromEarlierRun`: the outputs are still published and the blocks that read them still run. Sensitive values are Hidden, except in the log: it is the script's output as printed, so it holds any secret the script printed. " +
        `A task whose script wrote OpenTofu or Terraform plans as JSON to \`$RUNBOOK_PLAN_DIR\` has its \`plan\` once the run ends, whatever its exit code: each unit's resources and outputs that change, most destructive first, with each resource's changed attributes, the unit's result from a Terragrunt run report, and the \`totals\`. Past ${LIMITS.maxPlanChars.toLocaleString("en-US")} characters as JSON it lists less from the last unit back, and counts what it left out (\`omittedAttributes\`, \`omittedResources\`, \`omittedOutputs\`, \`omittedUnits\`); \`unread\` says the folder held more than Runbooks reads. A value the plan marks sensitive, or one that holds such a value, is never in it: \`sensitive\` is true in its place. The plan's own \`fromEarlierRun\` marks one a resumed session took back, which describes the infrastructure as it was. Each character a reader doesn't see in a string of the plan, such as U+202E, is written as its code point, \`[U+202E]\`, as in \`data\` below, and the marks count toward that limit. ` +
        "A block that reads data for its view, such as the folders a form lists to pick from or a file a block shows rendered, has `viewData` once the session is trusted: its latest read's state, and once `Read`, the read's `data`, JSON whose shape is the block's own, given under View data on its page: " +
        `${DOCS_URL}authoring/blocks/ and the block's tag in lower case, such as ${DOCS_URL}authoring/blocks/templateinline/. ` +
        `Each character a reader doesn't see in a string of \`data\`, such as U+202E, is written as its code point, \`[U+202E]\`, so a folder whose name holds one can't be named by it in a path. A read that kept no data says why, such as \`TooLarge\`, data that marks take past ${LIMITS.maxViewDataChars.toLocaleString("en-US")} characters as JSON; \`SessionFull\`, when the session's blocks already hold all the data it keeps; or \`ReadFailed\`, when the read failed.`,
      hints: READ,
    },
    GetScriptFiles: {
      name: "get_script_files",
      title: "Show a block's scripts",
      description:
        "The text of the files a task runs as scripts, as the session holds them: what a run would run.",
      hints: READ,
    },
    SetValues: {
      name: "set_inputs",
      title: "Fill in a form",
      description:
        "Enters `values` in a form, or a task's own form, by field name, as if typed. Each value you enter counts as reviewed. A value or name holding a mark such as `[U+00AD]` is refused: send U+00AD itself, not the text. A field get_block shows with `setBy: \"person\"` is the person's to set: your value for it, or for one of its `parts`, is not entered, and `rejected` says so. A value with `{{ }}` in it renders as a template, as a linked default does: boilerplate's functions, `shell` off; get_block shows what it comes to (`resolvedValue`), and one that can't render stays as typed. A field holding a template, a linked default or one typed, shows it in `parts`: `parts` here enters a value in place of one of them, by field and the part's `key`, as text (each part with that key stands for it), and `null` puts the part back; a value for a field takes out its parts' values. Returns once the renders of the fields you entered, and of the fields that read them, end, or after " +
        LIMITS.maxRenderWaitMillis / 1000 +
        " seconds at most, with each field's error, the fields still rendering (`rendering`: get_block shows what they come to, and any error, once they end), the values not entered and why, and the fields you have still not reviewed. Runs nothing: a form's values reach the blocks that read it once you run_block it, as its Submit button does.",
      hints: ENTER,
    },
    ConfirmValues: {
      name: "confirm_inputs",
      title: "Confirm a form",
      description:
        "Accepts a form's values as shown, defaults included, as reviewed. Read each field's description first: a default can have consequences it explains. Runs nothing.",
      hints: ENTER,
    },
    RunBlock: {
      name: "run_block",
      title: "Run a block",
      description: `Runs a task, or submits a form: the block's main button. ${TAGGED_RESULT} A Refused result's \`reason\` says why, and what to do first. ${words.awaitingApproval} ${QUESTION} ${words.question} ${QUESTION_ANSWER} ${UPDATE} ${words.overChange} ${RUNS_FOR_REAL}`,
      hints: RUNS,
    },
    CancelBlock: {
      name: "cancel_block",
      title: "Stop a block",
      description:
        "Stops a task's run, and answers once it has ended, or withdraws a run that awaits approval, or the question the block asks before its run (`question`), leaving the block as it was. With `subject`, what that question is about, it withdraws that question only, and nothing else: `notAsked` when the block no longer asks it, as once the person answered it.",
      hints: ENTER,
    },
    ResetBlock: {
      name: "reset_block",
      title: "Reset a block",
      description:
        "Puts a block back to idle: withdraws its outputs, a run that awaits approval, and the question it asks before its run. A block that renders files keeps what it wrote there, so its next run is an Update: checked against those files, and refused OutputChanged over one a person changed.",
      hints: ENTER,
    },
    WaitForBlock: {
      name: "wait_for_block",
      title: "Wait for a block",
      description:
        "Waits until a block is neither running, awaiting approval, waiting for an answer to its question, nor rendering its next files, or `timeoutMillis` pass (at most 120000, 30000 if not given), then returns it as get_block does, with `timedOut`. Call it again while `timedOut` is true, with `logOffset` past the lines you have." +
        words.heldQuestion,
      hints: READ,
    },
    GetOutputs: {
      name: "get_outputs",
      title: "Show outputs",
      description:
        "Every block's outputs so far, by block id. Sensitive outputs are Hidden. A resumed session's outputs may be from an earlier run: get_block's `fromEarlierRun` says which.",
      hints: READ,
    },
    ActOnCredential: {
      name: "act_on_block",
      title: "Act on a sign-in block",
      description: `Takes an \`action\` on a credential block, one whose get_session \`actions\` hold \`credential\`: the input schema lists each action, get_block's \`credential\` the block's state, and its \`credentialActions\` the actions its state takes: any other is refused NotAllowed, such as CheckAgain on a block that looks in no source (detectCredentials off), but when it is Ready or Unavailable. A listed action can still be refused, such as NotOffered when the block offers no such level, method or target. ${APPROVED_CREDENTIAL_ACTIONS.join(", ")} (ChooseTarget once signed in) use or forget a login${words.credentialWaits} ${changeTarget(words)} ${SWITCH} ${LOOK_AT} ${TYPED_TARGET} ${TENANT_ROWS} ${TAGGED_RESULT} ${words.awaitingApproval} ${RUNS_FOR_REAL}`,
      hints: RUNS,
    },
    ReadEvents: {
      name: "read_events",
      title: "Read a session's events",
      description:
        "The session's events after `after` (get_session's `sequence`, or a page's `next`), at most `limit`. With none yet, waits up to `timeoutMillis` for the next. An event names its block by id, or, for a block that may have none, by its index in get_document's `blocks`. ApprovalResolved says whether what you asked for was approved; `approved: false` means it did not start, whether the person denied it or it was withdrawn. NotSavedChanged, ReloadHeldChanged and Unwatched say what get_session's `notSaved`, `reloadHeld` and `unwatched` are now. QuestionChanged gives a task's `question` as it is now, or none once it went, and NoticesChanged says its `notices` changed: get_block reads them. MarkedDoneChanged gives a block's `markedDone` as it is now, or none once it is cleared. ShownChanged gives a block's `viewData` state as get_session does, without a `Read`'s `data`. The output schema lists every event.",
      hints: READ,
    },
    GetSettings: {
      name: "get_settings",
      title: "Show settings",
      description:
        "The app's settings, among them `confirmAgentRuns` (whether your runs await the person's approval) and `instructionMode`. While `instructionMode` is on, blocks show instructions and the app runs nothing: run_block, cancel_block, reset_block and act_on_block are refused with `InstructionModeOn` at once, with no approval asked, and only the person can turn it off. A run already going goes on, and a block already signed in stays signed in. set_inputs, confirm_inputs and the reads still work. A sign-in block not yet detected, role checks and next files wait until it is off. `hiddenInRunbooks` is always an empty list to you: its paths name the runbooks the person opened.",
      hints: READ,
    },
  }
}

/** The tools as the app serves them, beside its window: their names are the same wherever served. */
export const TOOLS = toolsFor("window")

/**
 * What a tool error says beside an `InstructionModeOn` error: which tool the
 * mode refused, and that only the person can turn it off, which an agent
 * can't.
 */
export const instructionModeWords = (command: string): string => {
  const tool = Object.entries(TOOLS).find(([tag]) => tag === command)?.[1].name ?? command
  return `Instruction mode is on, so Runbooks runs nothing and refused ${tool}. Only the person can turn instruction mode off, in the app: ask them to, then send it again.`
}

/** A fault of the MCP layer, not of the command. */
export const McpFault = Schema.Union([
  /** The result's JSON is longer than `MCP_LIMITS.maxResultChars`. Ask for less: a smaller `logLimit` or `limit`, one block. */
  Schema.TaggedStruct("ResultTooLarge", { chars: Schema.Int, limit: Schema.Int }),
  /** `runbooks mcp --app` found no app serving agents: it is not running, or agent access is off. */
  Schema.TaggedStruct("AppUnavailable", { message: Schema.String }),
])
export type McpFault = typeof McpFault.Type

export const MCP_LIMITS = {
  /** The characters of a result's JSON. The message carries it twice, as structured content and as text. */
  maxResultChars: 2_097_152,
  /**
   * The bytes of a request: an HTTP body, or on stdin what is held unread
   * at once (a message not yet ended and the chunk read after it). Today's
   * server's and the SDK's default.
   */
  maxRequestBytes: 4_194_304,
  /** The values, keys and items of one call's arguments, as the SDK counts them. */
  maxArgumentElements: 10_000,
} as const

/**
 * Where the app listens while agent access is on: loopback only, as today.
 * An app that is not packaged listens on `TEST_PORT_VARIABLE`'s port instead,
 * 0 for any free one, so tests on one machine do not collide.
 */
export const DEFAULT_PORT = 47821
export const MCP_PATH = "/mcp"
export const TEST_PORT_VARIABLE = "RUNBOOKS_TEST_AGENT_PORT"

/**
 * The files the app writes in its user data folder while it listens, each
 * readable by its owner only from the moment it is created, and removes when
 * it stops listening and when it starts. `HEADERS_FILE` is today's, which a
 * client's `headersHelper` reads; `ENDPOINT_FILE` is what `runbooks mcp
 * --app` reads.
 */
export const HEADERS_FILE = "agent-mcp-headers.json"
export const ENDPOINT_FILE = "agent-mcp.json"

/**
 * The app's user data folder, in the OS's app data folder, unless it was
 * started with `--user-data-dir`: where `runbooks mcp --app` looks for
 * `ENDPOINT_FILE`. It is today's app's folder, so a user who updates keeps
 * today's settings; release.yml's validate refuses a release where it is
 * not (.github/scripts/release/enforce-app-user-data.sh).
 */
export const APP_USER_DATA = "runbooks"

/**
 * `ENDPOINT_FILE`: the URL the app listens on, and the headers a request
 * carries. The URL is the loopback address and `MCP_PATH`, as the app
 * writes it, so a file planted in a user data folder others can write
 * can't send the token, and every call, to another host.
 */
export const AgentEndpoint = Schema.Struct({
  url: Schema.String.check(
    Schema.isPattern(new RegExp(`^http://127\\.0\\.0\\.1:[0-9]{1,5}${MCP_PATH}$`), {
      expected: `http://127.0.0.1:<port>${MCP_PATH}`,
    }),
  ),
  headers: Schema.Struct({ Authorization: Schema.String }),
})
export type AgentEndpoint = typeof AgentEndpoint.Type
