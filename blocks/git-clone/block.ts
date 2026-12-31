import { Effect, Option, Result, Schema, type Stream } from "effect"
import {
  BlockId,
  defineTask,
  inlineCode,
  type Instruction,
  type NameRead,
  type ReferencedBy,
  type RootedPath,
  requiredTitle,
  type TaskFailed,
  type TaskValues,
  type WrittenName,
} from "@runbooks/blocks-core/contract"
import { type FormSpec, regexRule, type TextField } from "@runbooks/blocks-core/form"
import { namesRead, outputsReadBy } from "@runbooks/core/document/valueReads"
import { actionSpans, maskActions } from "@runbooks/core/document/valueTemplate"
import { normalizeRepoPath } from "@runbooks/core/domain/git/cloneSteps"
import { folderIn, refusalClause } from "@runbooks/core/domain/files/folderInside"
import { stripUrlCredentials } from "@runbooks/core/domain/git/url"
import {
  isAbsoluteAnywhere,
  labelInside,
  pathParts,
  windowsNameProblem,
} from "@runbooks/core/relative-path"
import { FileSystem } from "@runbooks/core/services/FileSystem"
import { CLONE_DEADLINE_MS, type GitClient } from "@runbooks/core/services/GitClient"
import {
  isSafeShellWord,
  type SafeShellWord,
  shellPath,
  shellQuote,
  unsafeShellWord,
} from "@runbooks/core/domain/exec/blockEnv"
import { cloneFolder } from "./cloneFolder.ts"
import { FIELD, SOURCES, type Source, sourceOf, textOf } from "./fields.ts"
import { CloneFindings } from "./findings.ts"
import { browseLookup, type LookupServices } from "./lookup.ts"
import { checkResumed, type CloneEvent, emptyClone, OUTPUTS, runGitClone } from "./run.ts"

const SETTINGS = "Additional Settings"

const WORKING_FOLDERS = ["/working", "C:\\working"] as const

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
  if (placed.some((each) => Result.isSuccess(each) && each.success.length === 0))
    return "it is the session's working folder itself: name a folder inside it, such as infra-live"
  for (const part of pathParts(written)) {
    const why = windowsNameProblem(part)
    if (why !== undefined)
      return `Windows can't use it as written, as its part ${inlineCode(part)} ${why}: name another folder, such as infra-live`
  }
  return undefined
}

const WorkingFolderPath = Schema.String.check(
  Schema.makeFilter((written: string) =>
    written.trim() === "" ? undefined : notInWorkingFolder(written),
  ),
)

const ADOPT_INSTEAD =
  "A checkout anywhere else on this machine is adopted: choose Clone, and set Adopt Checkout, in Additional Settings, to its full path."

const CheckoutFolderPath = Schema.String.check(
  Schema.makeFilter((written: string) => {
    if (written.trim() === "") return undefined
    const wrong = notInWorkingFolder(written)
    return wrong !== undefined && isAbsoluteAnywhere(written) ? `${wrong}. ${ADOPT_INSTEAD}` : wrong
  }),
)

const NOT_ABSOLUTE = Option.toArray(
  regexRule(
    "^(?![/\\\\]|[A-Za-z]:)",
    `Local Checkout is a folder in the session's working folder, relative to it, such as infra-live. ${ADOPT_INSTEAD}`,
  ),
)

const GitCloneProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Clone the infrastructure repository"'),
  gitAuthId: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a git credential block, such as a GitAuth, whose token the clone sends when it signed in to the URL's host: only to that host, and only over HTTPS. The block can't run until that block is done.",
    }),
  ),
  prefilledUrl: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting Git URL: the repository to clone, such as `https://github.com/acme/infra` or `git@github.com:acme/infra.git`.",
    }),
  ),
  prefilledRef: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting Ref: the branch or tag to clone. Empty: the repository's default branch.",
    }),
  ),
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
  prefilledLocalPath: Schema.optionalKey(
    WorkingFolderPath.annotate({
      description:
        "The form's starting Local Path: where the clone goes, relative to the session's working folder, such as `infra-live`. Empty: a folder named for the repository. An absolute path, one that leads out of the working folder or is the working folder itself, or one that names a `.git` folder is a configuration error.",
    }),
  ),
  prefilledRepoDir: Schema.optionalKey(
    CheckoutFolderPath.annotate({
      description:
        "The form's starting Local Checkout: the top folder of a checkout already in the session's working folder, relative to it, refused as `prefilledLocalPath` is. One that holds a folder starts the block on the local source. A checkout anywhere else is adopted: the person sets Adopt Checkout to its full path.",
    }),
  ),
  source: Schema.optionalKey(
    Schema.Literals(SOURCES).annotate({
      description:
        'The source the block starts on: `"clone"`, to clone from the remote, or `"local"`, to use a checkout already in the working folder. Without it, `"local"` when `prefilledRepoDir` holds a folder, else `"clone"`.',
    }),
  ),
  hideSourceSelect: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the form hides its Source field, so the block stays on the source it starts on.",
      default: false,
    }),
  ),
  showFileTree: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Whether the Files panel lists the repository the block makes. `false` keeps it out, as for a helper repository the user has no need to browse; a block that names this one in `repository` still starts in it.",
      default: true,
    }),
  ),
})
export type GitCloneProps = typeof GitCloneProps.Type

const references = { gitAuthId: "git-credential" } as const

export type GitCloneReferenced = ReferencedBy<GitCloneProps, typeof references>

const startingSource = (p: GitCloneProps): Source =>
  p.source ??
  (p.prefilledRepoDir !== undefined && p.prefilledRepoDir.trim() !== "" ? "local" : "clone")

const textField = (
  name: string,
  description: string,
  start: string | undefined,
  more: Partial<Extract<TextField, { readonly markdown?: never }>>,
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
        browse: { kind: "folder", relativeTo: "working" },
        ...onlyFor("local"),
      },
    ),
  ],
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

const folderOf = (values: TaskValues): RootedPath => ({
  root: "working",
  path:
    sourceOf(values) === "local"
      ? textOf(values, FIELD.localCheckout)
      : cloneFolder(textOf(values, FIELD.localPath), textOf(values, FIELD.gitUrl)),
})

const NAMED_BY = [
  [FIELD.localPath, "prefilledLocalPath"],
  [FIELD.repoPath, "prefilledRepoPath"],
  [FIELD.localCheckout, "prefilledRepoDir"],
  [FIELD.gitUrl, "prefilledUrl"],
] as const

const LOGIN = /^(\s*https?:\/\/)[^@/\\?#]*@/i
const VALUE_ALONE = /^\s*\.[\w.|\s-]*$/

/** The clone's messages leave a web address's login out, but show the user of `user@host:path`. */
const withoutLogin = (url: string): string => {
  const [login = "", scheme = ""] = LOGIN.exec(maskActions(url, "x")) ?? []
  const told = Array.from(actionSpans(url.slice(0, login.length))).every(
    (span) => span._tag === "Action" && VALUE_ALONE.test(url.slice(span.codeStart, span.codeEnd)),
  )
  return told ? scheme + url.slice(login.length) : url
}

const readsOf = (text: string): ReadonlyArray<NameRead> => [
  ...namesRead(text).map((name): NameRead => ({
    written: `.inputs.${name}`,
    source: { _tag: "Input", name },
  })),
  ...Array.from(outputsReadBy(text)).flatMap(([block, keys]) =>
    Array.from(keys, (key): NameRead => ({
      written: `.outputs.${block}.${key}`,
      source: { _tag: "Output", block, key },
    })),
  ),
]

const namesOf = (
  fieldTexts: ReadonlyMap<string, string>,
): ReadonlyArray<WrittenName<GitCloneProps>> =>
  NAMED_BY.flatMap(([field, prop]) => {
    const held = fieldTexts.get(field) ?? ""
    const text = field === FIELD.gitUrl ? withoutLogin(held) : held
    const reads = readsOf(text)
    return reads.length === 0 ? [] : [{ text, prop, reads }]
  })

const instructionOf = (p: GitCloneProps): Instruction => {
  const refused: Array<string> = []
  const pasted = (prop: string, value: string | undefined): SafeShellWord | undefined => {
    const word = value?.trim()
    if (!word) return undefined
    if (isSafeShellWord(word)) return word
    refused.push(`The command leaves out ${prop}, as it can't be pasted: ${unsafeShellWord(word)}.`)
    return undefined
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
  folds: ["form", "outputs"],
  since: "0.5.0",
  class: "task",
  props: GitCloneProps,
  children: { kind: "none" },
  references,
  effects: ["process", "network", "repository"],
  icon: "git-branch",
  outputs: () => OUTPUTS,
  fields: (p) => Effect.succeed(formOf(p)),
  paths: (_p, values) => ({ clone: folderOf(values) }),
  writtenNames: (_p, _files, fieldTexts) => Result.succeed(namesOf(fieldTexts)),
  repository: {
    path: "clone",
    output: "clone_path",
    listed: (p) => p.showFileTree !== false,
  },
  outsideState: true,
  question: {
    choices: [
      { key: "seed", label: "Create default branch", personOnly: true, effects: ["push"] },
      {
        key: "delete",
        label: "Delete & Clone",
        personOnly: true,
        destructive: true,
        effects: ["files"],
      },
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
  findings: CloneFindings,
  lookup: browseLookup,
  timeLimit: () => CLONE_DEADLINE_MS,
  checkResumed: (_p, resumed) => checkResumed(resumed),
  instruction: instructionOf,
  labels: (_p, values) =>
    sourceOf(values) === "local"
      ? { run: "Use This Repo", running: "Selecting", reset: "Stop using this repo" }
      : { run: "Clone", running: "Cloning", reset: "Clone again" },
})
