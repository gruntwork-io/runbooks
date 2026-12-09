/**
 * GitPullRequest: a task that commits a repository's changes to a new
 * branch, pushes it, and opens a pull request (GitHub) or merge request
 * (GitLab) from it. GitHubPullRequest and GitLabMergeRequest are this block
 * with `provider` locked (at the end of this file).
 *
 * - The repository is the one `repository` names, a block that provides
 *   one, such as a GitClone. Every GitPullRequest names it.
 * - Its form holds the request's title, description and labels, and, in
 *   "Customize commit", the branch, the commit message, the base branch
 *   and whether to replace a local branch of the same name. The
 *   `prefilled*` props set their starting values.
 * - The token is the login's `gitAuthId` names, else the provider's from
 *   the run's variables (`envFrom`, `variablesTokens`), and goes only to
 *   the host it is for, which must be the host of the repository's origin
 *   (`run.ts`).
 * - It pushes (`push`), so it is external: a runbook test never runs it.
 * - Its outputs are `PR_ID` and `PR_URL`, as today's.
 * - Once a run opened a request, or pushed to the one open from its
 *   branch, its view draws a card in the form's place (`folds`, findings):
 *   the request, its link and branch, Git Push, which runs it again on that
 *   branch, and "or create another", which empties Branch Name and resets
 *   it (`View.tsx`).
 */
import { Effect, Schema } from "effect"
import {
  type Alias,
  BlockId,
  defineTask,
  inlineCode,
  type Instruction,
  type ReferencedBy,
  requiredTitle,
} from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { isTemplateString } from "@runbooks/core/domain/boilerplate/templateString"
import { namedWord, shellQuote, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import { branchProblem } from "./branch.ts"
import { fieldsFor, formNoun, PROVIDERS, unescapeNewlines } from "./fields.ts"
import { PullRequestFindings } from "./findings.ts"
import { pullRequestLookup } from "./lookup.ts"
import { DEFAULT_COMMIT_MESSAGE, OUTPUTS, runPullRequest } from "./run.ts"

/** The folded section the commit's settings are in, as today's form folds them. */
export const COMMIT_SECTION = "Customize commit"

/**
 * A branch prop: empty means unset, as today; otherwise a name git takes
 * for a new branch. One that reads other values (`add-{{ .inputs.Name }}`)
 * is not checked here: the form fills it from the forms the block reads,
 * and a run checks the name it comes to.
 */
const BranchName = Schema.String.check(
  Schema.makeFilter((written: string) =>
    written.trim() === "" || isTemplateString(written) ? undefined : branchProblem(written.trim()),
  ),
)

export const GitPullRequestProps = Schema.Struct({
  /** Today's default title, "Create Pull Request" or "Create Merge Request", is gone. */
  title: requiredTitle('name it, such as title="Open a pull request"'),
  /** The provider the request is opened on. The aliases lock it. Absent: the provider whose token the run has. */
  provider: Schema.optionalKey(
    Schema.Literals(PROVIDERS).annotate({
      description:
        'Where the request is opened: `"github"`, a pull request, or `"gitlab"`, a merge request. Without it, the provider of the login `gitAuthId` names, else the one whose token the block has: with both tokens, or neither, the run fails. GitHubPullRequest and GitLabMergeRequest lock it: setting it on one is a configuration error.',
    }),
  ),
  /**
   * The block that clones or makes the repository the request is opened
   * from (capability `repository`). Required, so the run always has the
   * repository: the parser refuses a block without it, in these words.
   */
  repository: BlockId.annotate({
    description:
      "ID of the block whose repository the request is opened from, such as a GitClone. A block without it is a configuration error. The block can't run until that block is done, and if that block is done but made no repository, the block fails before it commits anything.",
  }).pipe(
    Schema.annotateKey({
      messageMissingKey:
        'name the block that clones the repository in `repository`, such as repository="infra": the request is opened from that repository',
    }),
  ),
  /** The git credential block whose token the push and the API call use (capability `git-credential`). */
  gitAuthId: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a git credential block, such as a GitAuth, whose login's token the push and the API call use, in place of a token from the block's variables. A login of another provider than the request's, or for another host than `origin`'s, fails the run. The block can't run until that block is done.",
    }),
  ),
  /** The form's starting title. A `\n` in it is a line break. */
  prefilledPullRequestTitle: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting PR Title (MR Title on GitLab). A `\\n` in it starts a new line.",
    }),
  ),
  /** The form's starting description, in markdown. A `\n` in it is a line break. */
  prefilledPullRequestDescription: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting PR Description (MR Description on GitLab), in markdown. A `\\n` in it starts a new line.",
    }),
  ),
  /** The form's starting labels. They must already exist in the repository. */
  prefilledPullRequestLabels: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        'The form\'s starting Labels, the labels to apply to the request, such as `prefilledPullRequestLabels={["infra"]}`. They must already exist in the repository.',
    }),
  ),
  /** The form's starting branch. Empty: `runbook/<the time, in seconds>` when the run starts. */
  prefilledBranchName: Schema.optionalKey(
    BranchName.annotate({
      description:
        "The form's starting Branch Name: the new branch the changes are committed to and pushed. Empty: `runbook/<the time, in seconds>`, a new one each run. A name git wouldn't take for a new branch is a configuration error.",
    }),
  ),
  /** The form's starting commit message. Empty: "Changes from runbook". */
  prefilledCommitMessage: Schema.optionalKey(
    Schema.String.annotate({
      description: `The form's starting Commit Message. Empty: "${DEFAULT_COMMIT_MESSAGE}". A \`\\n\` in it starts a new line.`,
    }),
  ),
})
export type GitPullRequestProps = typeof GitPullRequestProps.Type

/**
 * The props that name another block: `repository`, the repository the
 * request is opened from, and `gitAuthId`, the git credential it sends.
 */
const references = { repository: "repository", gitAuthId: "git-credential" } as const

/** What GitPullRequest's run gets of the blocks its props name, as `defineTask` gives it. */
export type GitPullRequestReferenced = ReferencedBy<GitPullRequestProps, typeof references>

/** What each field has unless it says otherwise. */
const field = (name: string, description: string) => ({
  name,
  description,
  descriptionAsTip: true as const,
  required: false,
  validations: [],
  sensitive: false as const,
  locked: false,
  hidden: false,
})

/** `start` as a field's default, when it holds text. */
const startingWith = (start: string | undefined) =>
  start !== undefined && start.trim() !== "" ? { default: unescapeNewlines(start) } : {}

export const formOf = (p: GitPullRequestProps): FormSpec => {
  const noun = formNoun(p.provider)
  const names = fieldsFor(noun.abbrev)
  const labels = (p.prefilledPullRequestLabels ?? []).filter((label) => label.trim() !== "")
  return {
    fields: [
      {
        ...field(names.title, `The ${noun.lower}'s title.`),
        type: "string",
        required: true,
        ...startingWith(p.prefilledPullRequestTitle),
      },
      {
        ...field(names.description, `The ${noun.lower}'s description, in markdown.`),
        type: "string",
        multiline: true,
        markdown: true,
        // As today's box had it.
        placeholder: "Describe the changes...",
        ...startingWith(p.prefilledPullRequestDescription),
      },
      {
        ...field(
          names.labels,
          `Labels to apply to the ${noun.lower}. They must already exist in the repository.`,
        ),
        type: "list",
        ...(labels.length > 0 ? { default: labels } : {}),
      },
      {
        ...field(
          names.branchName,
          `The new branch the changes are committed to and pushed, before the ${noun.lower} is opened from it. Empty: \`runbook/<the time, in seconds>\`.`,
        ),
        type: "string",
        section: COMMIT_SECTION,
        ...startingWith(p.prefilledBranchName),
      },
      {
        ...field(
          names.commitMessage,
          `The message of the commit. Empty: "${DEFAULT_COMMIT_MESSAGE}".`,
        ),
        type: "string",
        section: COMMIT_SECTION,
        ...startingWith(p.prefilledCommitMessage),
      },
      {
        ...field(
          names.baseBranch,
          `The branch the ${noun.lower} asks to merge into. Empty: the branch the repository's block checked out.`,
        ),
        type: "string",
        section: COMMIT_SECTION,
      },
      {
        ...field(
          names.replaceExistingBranch,
          "Delete a local branch of the same name, if there is one and it is merged, before making the branch.",
        ),
        type: "bool",
        section: COMMIT_SECTION,
      },
    ],
    sections: [{ name: COMMIT_SECTION, collapsed: true }],
  }
}

/**
 * What instruction mode shows: `gh pr create` or `glab mr create`, from the
 * props as written. A value that can't be pasted (`unsafeShellWord`; the
 * title and body may hold line breaks) gives way to a placeholder, or its
 * label is left out, and a step says why, naming the label in code
 * (`namedWord`): it is the author's text, which would draw as markdown.
 */
export const instructionOf = (p: GitPullRequestProps): Instruction => {
  const noun = formNoun(p.provider)
  const refused: Array<string> = []
  /** `value` if it can be pasted, else undefined, noting why. */
  const pasted = (prop: string, value: string, lines = false): string | undefined => {
    const why = unsafeShellWord(value, { lines })
    if (why !== undefined)
      refused.push(`The command leaves out ${prop}, as it can't be pasted: ${why}.`)
    return why === undefined ? value : undefined
  }
  const written = p.prefilledPullRequestTitle?.trim()
  const title = written
    ? pasted("prefilledPullRequestTitle", unescapeNewlines(written), true)
    : undefined
  const body = pasted(
    "prefilledPullRequestDescription",
    unescapeNewlines(p.prefilledPullRequestDescription ?? ""),
    true,
  )
  const command = [
    p.provider === "gitlab" ? "glab mr create" : "gh pr create",
    `--title ${shellQuote(title ?? `<${noun.lower} title>`)}`,
    `${p.provider === "gitlab" ? "--description" : "--body"} ${shellQuote(body ?? `<${noun.lower} description>`)}`,
    ...(p.prefilledPullRequestLabels ?? [])
      .filter((label) => label.trim() !== "")
      .flatMap((label) => {
        const kept = pasted(`the label ${inlineCode(namedWord(label, 40))}`, label)
        return kept === undefined ? [] : [`--label ${shellQuote(kept)}`]
      }),
  ].join(" \\\n  ")
  const branch = p.prefilledBranchName?.trim()
  return [
    { kind: "text", markdown: `Open a ${noun.lower}:` },
    { kind: "code", language: "bash", code: command },
    ...(refused.length === 0 ? [] : [{ kind: "text" as const, markdown: refused.join(" ") }]),
    {
      kind: "text",
      markdown: `Commit and push your branch first${branch ? ` (${inlineCode(branch)})` : ""}, then run the command above from the repository's folder.${p.provider === undefined ? " On GitLab, use `glab mr create --description` in place of `gh pr create --body`." : ""}`,
    },
  ]
}

export const gitPullRequest = defineTask({
  name: "GitPullRequest",
  // It first shipped in v0.17.0 (3c834a0e), with GitLabMergeRequest.
  since: "0.17.0",
  class: "task",
  props: GitPullRequestProps,
  children: { kind: "none" },
  references,
  runbookFiles: () => [],
  provides: ["run"],
  effects: ["process", "network", "repository", "push"],
  icon: "git-pull-request",
  outputs: () => OUTPUTS,
  fields: (p) => Effect.succeed(formOf(p)),
  run: runPullRequest,
  // The request a run opened or pushed to, for the card its view draws in the form's place.
  findings: PullRequestFindings,
  folds: ["form"],
  // What the form asks while it is open: the repository's labels and changes.
  lookup: pullRequestLookup,
  instruction: instructionOf,
  // Today's button: `Create ${noun.singular}`, and `Creating ${noun.singular}...` while it runs.
  labels: (p) => {
    const { title } = formNoun(p.provider)
    return { run: `Create ${title}`, running: `Creating ${title}...` }
  },
  // The view says "pull request" or "merge request" in what it draws.
  shown: { props: ["provider"] },
  cosmetic: ["title"],
})

/*
 * GitPullRequest's two other tags, as today's, each with `provider` locked:
 * an author who sets `provider` on one gets a configuration error. Each
 * needs `title` and `repository`, as GitPullRequest does, and its form,
 * words and instruction are the provider's, from the locked prop.
 */

export const gitHubPullRequest: Alias<typeof GitPullRequestProps> = {
  name: "GitHubPullRequest",
  // It first shipped in v0.11.0 (643473eb), as a block of its own.
  since: "0.11.0",
  of: "GitPullRequest",
  locked: { provider: "github" },
}

export const gitLabMergeRequest: Alias<typeof GitPullRequestProps> = {
  name: "GitLabMergeRequest",
  // It first shipped in v0.17.0 (3c834a0e), with GitPullRequest.
  since: "0.17.0",
  of: "GitPullRequest",
  locked: { provider: "gitlab" },
}
