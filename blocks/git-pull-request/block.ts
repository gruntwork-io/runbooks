import { GIT_PROVIDER_FACTS } from "@runbooks/core/domain/git/providers"
import { Effect, Result, Schema } from "effect"
import {
  type Alias,
  BlockId,
  defineTask,
  inlineCode,
  type Instruction,
  type ReferencedBy,
  requiredTitle,
  type WrittenName,
} from "@runbooks/blocks-core/contract"
import type { FormSpec } from "@runbooks/blocks-core/form"
import { nameReadsOf } from "@runbooks/core/document/valueReads"
import { isTemplateString } from "@runbooks/core/domain/boilerplate/templateString"
import { namedWord, shellQuote, unsafeShellWord } from "@runbooks/core/domain/exec/blockEnv"
import { fieldLabel } from "@runbooks/core/protocol"
import { branchProblem } from "./branch.ts"
import { COMMIT_SECTION, fieldsFor, formNoun, unescapeNewlines } from "./fields.ts"
import { PullRequestFindings } from "./findings.ts"
import { pullRequestLookup } from "./lookup.ts"
import { askAboutEarlierChanges } from "./question.ts"
import { checkResumed } from "./resumed.ts"
import { DEFAULT_COMMIT_MESSAGE, OUTPUTS, runPullRequest } from "./run.ts"
import { gitPullRequestShape } from "./shape.ts"

const BranchName = Schema.String.check(
  Schema.makeFilter((written: string) =>
    written.trim() === "" || isTemplateString(written) ? undefined : branchProblem(written.trim()),
  ),
)

export const GitPullRequestProps = Schema.Struct({
  title: requiredTitle('name it, such as title="Open a pull request"'),
  ...gitPullRequestShape.props.fields,
  repository: BlockId.annotate({
    description:
      "ID of the block whose repository the request is opened from, such as a GitClone. A block without it is a configuration error. The block can't run until that block is done, and if that block is done but made no repository, the block fails before it commits anything.",
  }).pipe(
    Schema.annotateKey({
      messageMissingKey:
        'name the block that clones the repository in `repository`, such as repository="infra": the request is opened from that repository',
    }),
  ),
  gitAuthId: Schema.optionalKey(
    BlockId.annotate({
      description:
        "ID of a git credential block, such as a GitAuth, whose login's token the push and the API call use, in place of a token from the block's variables. A login of another provider than the request's, or for another host than `origin`'s, fails the run. The block can't run until that block is done.",
    }),
  ),
  prefilledPullRequestTitle: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting PR Title (MR Title on GitLab). A `\\n` in it starts a new line.",
    }),
  ),
  prefilledPullRequestDescription: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "The form's starting PR Description (MR Description on GitLab), in markdown. A `\\n` in it starts a new line.",
    }),
  ),
  prefilledPullRequestLabels: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        'The form\'s starting Labels, the labels to apply to the request, such as `prefilledPullRequestLabels={["infra"]}`. They must already exist in the repository.',
    }),
  ),
  prefilledBranchName: Schema.optionalKey(
    BranchName.annotate({
      description:
        "The form's starting Branch Name: the new branch the changes are committed to and pushed. Empty: `runbook/<the time, in seconds>`, a new one each run. A name git wouldn't take for a new branch is a configuration error.",
    }),
  ),
  prefilledCommitMessage: Schema.optionalKey(
    Schema.String.annotate({
      description: `The form's starting Commit Message. Empty: "${DEFAULT_COMMIT_MESSAGE}". A \`\\n\` in it starts a new line.`,
    }),
  ),
})
export type GitPullRequestProps = typeof GitPullRequestProps.Type

const references = { repository: "repository", gitAuthId: "git-credential" } as const

export type GitPullRequestReferenced = ReferencedBy<GitPullRequestProps, typeof references>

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

const branchesOf = (
  p: GitPullRequestProps,
  fieldTexts: ReadonlyMap<string, string>,
): ReadonlyArray<WrittenName<GitPullRequestProps>> => {
  const names = fieldsFor(formNoun(p.provider).abbrev)
  const branches = [
    { name: names.branchName, prop: "prefilledBranchName" },
    { name: names.baseBranch },
  ] as const
  return branches.map(({ name, ...written }) => {
    const text = fieldTexts.get(name) ?? ""
    return { ...written, text, field: fieldLabel(name), kind: "branch", reads: nameReadsOf(text) }
  })
}

export const instructionOf = (p: GitPullRequestProps): Instruction => {
  const noun = formNoun(p.provider)
  const refused: Array<string> = []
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
  const { createRequest } = GIT_PROVIDER_FACTS[p.provider ?? "github"]
  const command = [
    createRequest.command,
    `--title ${shellQuote(title ?? `<${noun.lower} title>`)}`,
    `${createRequest.bodyFlag} ${shellQuote(body ?? `<${noun.lower} description>`)}`,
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
  since: "0.17.0",
  class: "task",
  props: GitPullRequestProps,
  children: { kind: "none" },
  references,
  effects: ["process", "network", "repository", "push"],
  icon: "git-pull-request",
  outputs: () => OUTPUTS,
  fields: (p) => Effect.succeed(formOf(p)),
  writtenNames: (p, _files, fieldTexts) => Result.succeed(branchesOf(p, fieldTexts)),
  question: {
    choices: [{ key: "include", label: "Include earlier changes", personOnly: true }],
    ask: askAboutEarlierChanges,
  },
  run: runPullRequest,
  findings: PullRequestFindings,
  folds: ["form"],
  checkResumed: (_p, resumed) => checkResumed(resumed),
  lookup: pullRequestLookup,
  instruction: instructionOf,
  labels: (p) => {
    const { title } = formNoun(p.provider)
    return { run: `Create ${title}`, running: `Creating ${title}` }
  },
  shown: { props: ["provider"] },
})

export const gitHubPullRequest: Alias<typeof GitPullRequestProps> = {
  name: "GitHubPullRequest",
  since: "0.11.0",
  of: gitPullRequest,
  locked: { provider: "github" },
}

export const gitLabMergeRequest: Alias<typeof GitPullRequestProps> = {
  name: "GitLabMergeRequest",
  since: "0.17.0",
  of: gitPullRequest,
  locked: { provider: "gitlab" },
}
