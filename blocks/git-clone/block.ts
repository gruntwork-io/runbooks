/**
 * GitClone: brings a git repository into the runbook, by cloning it into the
 * session's working folder or by using a checkout already there. The blocks
 * that name it with `repository` start in the repository and get
 * `$REPO_FILES`, as a Command does.
 *
 * - Its parameters are its own form (`fields`): the source, and the URL,
 *   ref, repo path and local path of a clone, or the folder of a local
 *   checkout. The `prefilled*` props, `source` and
 *   `hideSourceSelect` are that form's defaults and locks, so a person or
 *   an agent changes a value as in any form, before the click.
 * - It runs nothing before the session is trusted and its Clone is
 *   clicked: no git looks at a folder when the runbook opens.
 * - A clone goes in a folder inside the working folder, and so does a local
 *   checkout: the engine refuses a path that leaves it, or is the working
 *   folder itself (`repository`), and a `prefilledLocalPath` or
 *   `prefilledRepoDir` that does is a configuration error, found when the
 *   runbook opens.
 * - A clone makes its folder anew. When the folder is already there, it
 *   asks (`question`) before the run starts: Delete & Clone, which only
 *   the person gives, deletes it and clones in its place; Use existing
 *   uses it as it is; the window's Cancel leaves both. A local checkout
 *   takes the folder that is there, and asks nothing.
 * - A clone may adopt a checkout anywhere on the person's machine
 *   (`adoptCheckout`): it clones the checkout's commits into its folder in
 *   the working folder, with no network, and points the clone's origin
 *   where the checkout's points. Only the person sets that path, in the
 *   window (`setBy: "person"`): no prop, and no agent.
 * - It names a git credential with `gitAuthId`; the token goes only to
 *   that credential's host, over https, and a clone of another host sends
 *   none. With none named, the GitHub or GitLab token among its variables
 *   goes only to the host it is for (`variablesTokens`, `run.ts`). No git
 *   it runs has a forge's token among its variables, which a credential
 *   helper would send anywhere.
 * - Its outputs: `clone_path`, `repo_owner` and `repo_name` are always
 *   given, the last two empty for a URL or remote they can't be read
 *   from. `org_id` and `repo_id`, GitHub's numeric ids, are given only when
 *   a run that holds a GitHub token for the repository's host asked GitHub
 *   for them (`githubIds`, `run.ts`): else they are absent, not empty, so
 *   a template that tests for them with `hasKey` skips them.
 * - Its repository is listed in the Files panel unless `showFileTree` is
 *   false (`listsRepository`); the blocks that name it work in it either way.
 * - A clone stops at the limits a remote runbook's clone stops at: the
 *   run at CLONE_DEADLINE_MS (`timeLimit`), and a clone from Git URL at
 *   the first measure of its folder past CLONE_MAX_BYTES or
 *   CLONE_MAX_FILES, or holding a path too long to measure under
 *   (`run.ts`), leaving nothing in the working folder. An adopted
 *   checkout's clone has only the time limit: the person picked the
 *   checkout and can see its size.
 * - A repository with no commits fails the run, with no output and no
 *   repository. A clone from Git URL keeps its empty clone, and the next
 *   run asks about it (`question`): Create default branch, which only the
 *   person gives, pushes one empty commit to the branch the repository
 *   names as its default and finishes the clone; Delete & Clone clones it
 *   again. Create default branch is the block's one choice that pushes
 *   (`effects`), so a test never gives it, and the trust prompt names it.
 * - A resumed session checks that a done block's repository is still a
 *   checkout there (`checkResumed`): one that is gone starts the block
 *   over, and the block says so, as today's does. One on another branch
 *   than the run checked out keeps the run, and the block says so.
 */
import { Effect, Option, Result, Schema, type Stream } from "effect"
import {
  BlockId,
  defineTask,
  inlineCode,
  type Instruction,
  type ReferencedBy,
  type RootedPath,
  requiredTitle,
  type TaskFailed,
  type TaskValues,
} from "@runbooks/blocks-core/contract"
import { type FormSpec, regexRule, type TextField } from "@runbooks/blocks-core/form"
import { normalizeRepoPath } from "@runbooks/core/domain/git/cloneSteps"
import { folderIn, refusalClause } from "@runbooks/core/domain/files/folderInside"
import { stripUrlCredentials } from "@runbooks/core/domain/git/url"
import { isAbsoluteAnywhere, labelInside } from "@runbooks/core/relative-path"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { CLONE_DEADLINE_MS, type GitClient } from "@runbooks/core/services/GitClient"
import { shellPath, shellQuote, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import { cloneFolder } from "./cloneFolder.ts"
import { FIELD, SOURCES, type Source, sourceOf, textOf } from "./fields.ts"
import { CloneFindings } from "./findings.ts"
import { browseLookup, type LookupServices } from "./lookup.ts"
import { checkResumed, type CloneEvent, emptyClone, OUTPUTS, runGitClone } from "./run.ts"

/** The folded section a clone's optional settings are in, as today's form folds them. */
const SETTINGS = "Additional Settings"

/**
 * The working folders a prop's path must land in, as each system writes
 * one: a runbook opens on every system, so the path it writes does too. The
 * folder's own name is no part of the path's text (`folderIn`).
 */
const WORKING_FOLDERS = ["/working", "C:\\working"] as const

/**
 * What is wrong with `written` as a folder in the working folder, or
 * nothing: relative, never above the working folder, not the working
 * folder itself, since a clone may delete what is there, and no folder the
 * run refuses (`folderIn`: a name no file system takes, a part git reads as
 * `.git`), on any system.
 */
const notInWorkingFolder = (written: string): string | undefined => {
  const placed = WORKING_FOLDERS.map((working) => folderIn(working, written))
  const refusals = placed.flatMap((each) => (Result.isFailure(each) ? [each.failure] : []))
  for (const refusal of refusals)
    if (refusal._tag !== "Outside")
      return `it ${refusalClause(refusal)}: name another folder, such as infra-live`
  if (isAbsoluteAnywhere(written))
    return "it is an absolute path: name a folder in the session's working folder, relative to it, such as infra-live"
  if (refusals.length > 0)
    return "it leads above the session's working folder: name a folder inside it, such as infra-live"
  return placed.some((each) => Result.isSuccess(each) && each.success.length === 0)
    ? "it is the session's working folder itself: name a folder inside it, such as infra-live"
    : undefined
}

/** A folder prop: empty, as today, means unset; otherwise inside the working folder. */
const WorkingFolderPath = Schema.String.check(
  Schema.makeFilter((written: string) =>
    written.trim() === "" ? undefined : notInWorkingFolder(written),
  ),
)

/** Where a checkout outside the working folder goes instead: it is adopted. */
const ADOPT_INSTEAD =
  "A checkout anywhere else on this machine is adopted: choose Clone, and set Adopt Checkout, in Additional Settings, to its full path."

/** A local checkout's prop: a folder prop, and an absolute one is told to adopt the checkout. */
const CheckoutFolderPath = Schema.String.check(
  Schema.makeFilter((written: string) => {
    if (written.trim() === "") return undefined
    const wrong = notInWorkingFolder(written)
    return wrong !== undefined && isAbsoluteAnywhere(written) ? `${wrong}. ${ADOPT_INSTEAD}` : wrong
  }),
)

/**
 * Local Checkout's own check, as the person types it: an absolute path
 * fails here, in GitClone's words, which say to adopt the checkout, before
 * a run would fail on a path outside the working folder.
 */
const NOT_ABSOLUTE = Option.toArray(
  regexRule(
    "^(?![/\\\\]|[A-Za-z]:)",
    `Local Checkout is a folder in the session's working folder, relative to it, such as infra-live. ${ADOPT_INSTEAD}`,
  ),
)

const GitCloneProps = Schema.Struct({
  /** Today's default title, "Clone Repository", is gone: every GitClone names itself. */
  title: requiredTitle('name it, such as title="Clone the infrastructure repository"'),
  /** The git credential block whose token the clone sends to its host (capability `git-credential`). */
  gitAuthId: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a git credential block, such as a GitAuth, whose token the clone sends when it signed in to the URL's host: only to that host, and only over HTTPS. The block can't run until that block is done.",
    }),
  ),
  /** The repository's URL, the form's starting Git URL. */
  prefilledUrl: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting Git URL: the repository to clone, such as `https://github.com/acme/infra` or `git@github.com:acme/infra.git`.",
    }),
  ),
  /** The branch or tag to clone. Empty: the remote's default branch. */
  prefilledRef: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting Ref: the branch or tag to clone. Empty: the repository's default branch.",
    }),
  ),
  /** One folder of the repository to check out (sparse checkout). Empty or `.`: all of it. */
  prefilledRepoPath: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((written: string) =>
        normalizeRepoPath(written)._tag === "Failure"
          ? "use a folder inside the repository, relative to its root, such as modules/vpc: not an absolute path, and with no .. part"
          : undefined,
      ),
    ).annotate({
      description:
        "The form's starting Repo Path: the one folder of the repository to check out, such as `modules/vpc`, in a sparse clone. Empty or `.`: all of it. An absolute path, or one with a `..` part, is a configuration error.",
    }),
  ),
  /** Where the clone goes, in the working folder. Empty: a folder named for the repository. */
  prefilledLocalPath: Schema.optionalKey(
    WorkingFolderPath.annotate({
      description:
        "The form's starting Local Path: where the clone goes, relative to the session's working folder, such as `infra-live`. Empty: a folder named for the repository. An absolute path, one that leads out of the working folder or is the working folder itself, or one that names a `.git` folder is a configuration error.",
    }),
  ),
  /** A checkout already in the working folder. It starts the block on the local source. */
  prefilledRepoDir: Schema.optionalKey(
    CheckoutFolderPath.annotate({
      description:
        "The form's starting Local Checkout: the top folder of a checkout already in the session's working folder, relative to it, refused as `prefilledLocalPath` is. One that holds a folder starts the block on the local source. A checkout anywhere else is adopted: the person sets Adopt Checkout to its full path.",
    }),
  ),
  /** The source the block starts on. Absent: `local` with `prefilledRepoDir`, else `clone`. */
  source: Schema.optionalKey(
    Schema.Literals(SOURCES).annotate({
      description:
        'The source the block starts on: `"clone"`, to clone from the remote, or `"local"`, to use a checkout already in the working folder. Without it, `"local"` when `prefilledRepoDir` holds a folder, else `"clone"`.',
    }),
  ),
  /** Keep the block on its starting source: the source isn't shown, and nobody can change it. */
  hideSourceSelect: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the form hides its Source field, so the block stays on the source it starts on.",
      default: false,
    }),
  ),
  /**
   * Whether the Files panel lists the repository (`listsRepository`). The
   * engine registers the repository either way, for the blocks that name it.
   */
  showFileTree: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the Files panel lists the repository the block makes. `false` keeps it out, as for a helper repository the user has no need to browse; a block that names this one in `repository` still starts in it.",
      default: true,
    }),
  ),
})
export type GitCloneProps = typeof GitCloneProps.Type

/** The prop that names another block: `gitAuthId`, the git credential the clone sends. */
const references = { gitAuthId: "git-credential" } as const

/** What GitClone's run gets of the block its props name, as `defineTask` gives it. */
export type GitCloneReferenced = ReferencedBy<GitCloneProps, typeof references>

const startingSource = (p: GitCloneProps): Source =>
  p.source ??
  (p.prefilledRepoDir !== undefined && p.prefilledRepoDir.trim() !== "" ? "local" : "clone")

/** A text field with no default unless `start` holds text, its help behind an (i), as today's. */
const textField = (
  name: string,
  description: string,
  start: string | undefined,
  more: Partial<TextField>,
): TextField => ({
  name,
  type: "string",
  description,
  ...(start !== undefined && start !== "" ? { default: start } : {}),
  descriptionAsTip: true,
  required: false,
  validations: [],
  sensitive: false,
  locked: false,
  hidden: false,
  ...more,
})

const onlyFor = (source: Source) => ({ showWhen: { [FIELD.source]: [source] } })

const formOf = (p: GitCloneProps): FormSpec => ({
  fields: [
    {
      name: FIELD.source,
      type: "enum",
      description: "Clone a repository, or use a checkout already in the session's working folder.",
      descriptionAsTip: true,
      default: startingSource(p),
      options: {
        _tag: "Listed",
        values: SOURCES,
        labels: { clone: "Clone from remote", local: "Use local checkout" },
      },
      tabs: { icons: { clone: "cloud", local: "folder-git-2" }, label: "Repository source" },
      required: true,
      validations: [],
      sensitive: false,
      locked: false,
      hidden: p.hideSourceSelect === true,
    },
    textField(
      FIELD.gitUrl,
      "The repository to clone, such as `https://github.com/acme/infra` or `git@github.com:acme/infra.git`.",
      p.prefilledUrl,
      { required: true, placeholder: "https://github.com/org/repo.git", ...onlyFor("clone") },
    ),
    textField(
      FIELD.ref,
      "The branch or tag to clone. Empty: the repository's default branch.",
      p.prefilledRef,
      { section: SETTINGS, placeholder: "Defaults to default branch", ...onlyFor("clone") },
    ),
    textField(
      FIELD.repoPath,
      "Check out only this folder of the repository, such as `modules/vpc` (sparse checkout). Empty: all of it.",
      p.prefilledRepoPath,
      { section: SETTINGS, placeholder: "e.g., modules/vpc", ...onlyFor("clone") },
    ),
    textField(
      FIELD.localPath,
      "Where the clone goes, in the session's working folder. Empty: a folder named for the repository.",
      p.prefilledLocalPath,
      { section: SETTINGS, placeholder: "Defaults to repo name", ...onlyFor("clone") },
    ),
    textField(
      FIELD.adoptCheckout,
      "A checkout of this repository anywhere on this machine, by its full path, such as `/Users/you/src/infra`: the clone copies its commits, with no network, and pushes where it pushes. Changes not committed there stay there. Empty: clone from Git URL.",
      undefined,
      {
        section: SETTINGS,
        setBy: "person",
        placeholder: "/path/to/your/repo",
        // Today's Browse…: any folder on this machine, whole.
        browse: { kind: "folder" },
        ...onlyFor("clone"),
      },
    ),
    textField(
      FIELD.localCheckout,
      "The checkout's top folder, in the session's working folder, relative to it, such as `infra-live`. A checkout anywhere else: choose Clone, and set Adopt Checkout to its full path.",
      p.prefilledRepoDir,
      {
        required: true,
        placeholder: "path/to/your/repo",
        validations: NOT_ABSOLUTE,
        // Today's Browse…, from the working folder: a folder picked in it is entered relative to it.
        browse: { kind: "folder", relativeTo: "working" },
        ...onlyFor("local"),
      },
    ),
  ],
  // Open when a prefilled setting is in it, as today's, so the runbook's values show; its toggle
  // folds it either way, as today's.
  sections: [
    {
      name: SETTINGS,
      collapsed: [p.prefilledRef, p.prefilledRepoPath, p.prefilledLocalPath].every(
        (start) => start === undefined || start === "",
      ),
      foldable: true,
    },
  ],
})

/** The folder the repository is in, relative to the working folder. */
const folderOf = (values: TaskValues): RootedPath => ({
  root: "working",
  path:
    sourceOf(values) === "local"
      ? textOf(values, FIELD.localCheckout)
      : cloneFolder(textOf(values, FIELD.localPath), textOf(values, FIELD.gitUrl)),
})

/**
 * What instruction mode shows: the clone, or the `cd` into the checkout,
 * from the props as written. A prop's value that can't be pasted
 * (`unsafeShellWord`) is left out of the command, and a step says why.
 */
const instructionOf = (p: GitCloneProps): Instruction => {
  const refused: Array<string> = []
  /** `value`, trimmed, if it is given and can be pasted; else undefined, noting why when it can't. */
  const pasted = (prop: string, value: string | undefined): string | undefined => {
    const word = value?.trim()
    if (!word) return undefined
    const why = unsafeShellWord(word)
    if (why !== undefined)
      refused.push(`The command leaves out ${prop}, as it can't be pasted: ${why}.`)
    return why === undefined ? word : undefined
  }
  const notes = (): Instruction =>
    refused.length === 0 ? [] : [{ kind: "text", markdown: refused.join(" ") }]
  if (startingSource(p) === "local") {
    const dir = pasted("prefilledRepoDir", p.prefilledRepoDir)
    return [
      { kind: "text", markdown: "Switch to your local checkout of this repository:" },
      {
        kind: "code",
        language: "bash",
        code: `cd ${dir === undefined ? "<path-to-your-checkout>" : shellPath(dir)}`,
      },
      ...notes(),
    ]
  }
  const ref = pasted("prefilledRef", p.prefilledRef)
  const url = pasted("prefilledUrl", p.prefilledUrl)
  const into = pasted("prefilledLocalPath", p.prefilledLocalPath)
  const clone = [
    "git clone",
    ...(ref ? [`--branch ${shellQuote(ref)}`] : []),
    // Quotes don't stop git reading a word that starts with `-` as an option, such as
    // `--upload-pack=<command>`, which it runs: `--` ends the options.
    "--",
    url ? shellQuote(url) : "<repository-url>",
    ...(into ? [shellQuote(into)] : []),
  ].join(" ")
  const sparse =
    p.prefilledRepoPath === undefined ? undefined : normalizeRepoPath(p.prefilledRepoPath)
  const only = sparse?._tag === "Success" ? sparse.success : undefined
  return [
    { kind: "text", markdown: "Clone this repository:" },
    { kind: "code", language: "bash", code: clone },
    ...notes(),
    ...(only === undefined
      ? []
      : [
          {
            kind: "text" as const,
            markdown: `Only the folder ${inlineCode(only)} is needed: use a [sparse checkout](https://git-scm.com/docs/git-sparse-checkout) to check out that folder instead of the whole repository.`,
          },
        ]),
  ]
}

/**
 * The question a clone asks when its folder is already there, about that
 * folder, in today's words: "Local path already exists", offering Delete &
 * Clone and Use existing. When the folder holds the empty clone of Git
 * URL's repository an earlier run kept (`emptyClone`), it asks instead
 * about that, in today's words: "This repository has no commits yet",
 * offering Create default branch and Delete & Clone. Its message says
 * Create default branch pushes to the repository, and names it: the
 * window marks only a destructive choice, and a runbook trusted until it
 * changes shows no trust prompt that names the push. The window shows the
 * folder above the message, as `session/<folder>` in the working folder
 * (`labelInside`), the whole path on hover, or the whole path where its
 * text gives no label.
 */
const folderThere = (folder: string, url: string, working: string) =>
  Effect.gen(function* () {
    if (!(yield* (yield* FileSystem).exists(folder))) return Option.none()
    const label = labelInside(working, folder)
    const subject = {
      subject: folder,
      ...(label === undefined ? {} : { subjectLabel: `session/${label}` }),
    }
    const empty = yield* emptyClone(folder, url)
    if (Option.isSome(empty))
      return Option.some({
        ...subject,
        heading: "This repository has no commits yet",
        message: `An empty repository has no branch, so there is nothing to check out, nor for a pull request to target. Create default branch pushes a single empty commit to the repository at ${stripUrlCredentials(url)}, on ${empty.value}, the branch it names as its default, and finishes the clone. Delete & Clone deletes the empty clone and clones again.`,
        choices: ["seed", "delete"] as const,
      })
    return Option.some({
      ...subject,
      heading: "Local path already exists",
      message:
        "The local path is not empty. Delete it and clone? Any changes you've made to files in this directory will be lost. Use existing keeps it as it is.",
      choices: ["delete", "use"] as const,
    })
  })

export const gitClone = defineTask({
  name: "GitClone",
  // Today's: a done clone's summary takes the form's place, and View Outputs starts closed.
  folds: ["form", "outputs"],
  // It first shipped in v0.5.0 (9a47e6f4).
  since: "0.5.0",
  class: "task",
  props: GitCloneProps,
  children: { kind: "none" },
  references,
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process", "network", "repository"],
  icon: "git-branch",
  outputs: () => OUTPUTS,
  fields: (p) => Effect.succeed(formOf(p)),
  paths: (_p, values) => ({ clone: folderOf(values) }),
  repository: "clone",
  listsRepository: (p) => p.showFileTree !== false,
  // The repository's files and branch change on disk between sessions.
  outsideState: true,
  question: {
    choices: [
      // It pushes to the repository, which a test can't undo: only the person gives it, in reply.
      { key: "seed", label: "Create default branch", personOnly: true, effects: ["push"] },
      { key: "delete", label: "Delete & Clone", personOnly: true, destructive: true },
      {
        key: "use",
        label: "Use existing",
        does: "If the folder it makes is already there, it uses that folder as it is, and doesn't make it again.",
      },
    ],
    ask: (_p, { values, paths, roots }) =>
      sourceOf(values) === "clone"
        ? folderThere(paths.clone, textOf(values, FIELD.gitUrl), roots.working)
        : Effect.succeedNone,
  },
  run: (
    _p,
    input,
  ): Stream.Stream<CloneEvent, TaskFailed, FileSystem | GitClient | LookupServices> =>
    runGitClone(input),
  // What a run found, for the view's done summary: its files and its folder, and a local checkout's remote.
  findings: CloneFindings,
  // What the repository browsers list, asked by the person's click.
  lookup: browseLookup,
  // The whole run, a sparse clone's steps and an adoption's clone included. A local checkout's
  // run asks git a few questions, each stopped at 30 seconds, so it ends long before.
  timeLimit: () => CLONE_DEADLINE_MS,
  // A resumed session's: is its repository still there, as today's checks a restored one.
  checkResumed: (_p, resumed) => checkResumed(resumed),
  instruction: instructionOf,
  // Today's words on each source: Clone and Cloning, or Use This Repo and Selecting. The frame's
  // status line has no ellipsis, as Check's "Checking" has none. Once it is done, its reset button
  // takes the run's place with today's Clone again, or Stop using this repo for a checkout.
  labels: (_p, values) =>
    sourceOf(values) === "local"
      ? { run: "Use This Repo", running: "Selecting", reset: "Stop using this repo" }
      : { run: "Clone", running: "Cloning", reset: "Clone again" },
  cosmetic: ["title"],
})
