import { GIT_PROVIDER_FACTS } from "@runbooks/core/domain/git/providers"
import { Effect, Option, Redacted, Schema } from "effect"
import type { ResumedCheck, ResumedRun } from "@runbooks/blocks-core/contract"
import { namedWord } from "@runbooks/core/domain/exec/blockEnv"
import { variablesTokens } from "@runbooks/core/domain/git/token-host"
import type { FileSystem } from "@runbooks/core/services/FileSystem"
import { GitClient } from "@runbooks/core/services/GitClient"
import type { GitHubClient } from "@runbooks/core/services/GitHubClient"
import type { GitLabClient } from "@runbooks/core/services/GitLabClient"
import type { PullRequestState } from "@runbooks/core/services/ForgeClient"
import { MAX_BRANCH_CHARS } from "./fields.ts"
import { PullRequestFindings } from "./findings.ts"
import { locateIn, requestState } from "./lookup.ts"
import { variableTokenFor } from "./origin.ts"

const stateOf = (resumed: ResumedRun, opened: PullRequestFindings, folder: string) =>
  Effect.gen(function* () {
    const remoteUrl = yield* (yield* GitClient).getRemoteUrl(folder)
    const found = variableTokenFor(
      opened.provider,
      variablesTokens(resumed.env, new Map()),
      remoteUrl,
    )
    if (found === undefined) return Option.none<PullRequestState>()
    const located = yield* locateIn(folder, opened.provider, {
      token: Redacted.value(found.token),
      host: found.host,
      from: found.variable,
      isFor: found.isFor,
      block: undefined,
      source: found.source,
    })
    return Option.some(yield* requestState(located, opened.number))
  }).pipe(Effect.orElseSucceed(() => Option.none<PullRequestState>()))

export const checkResumed = (
  resumed: ResumedRun,
): Effect.Effect<
  Option.Option<ResumedCheck>,
  never,
  FileSystem | GitClient | GitHubClient | GitLabClient
> =>
  Effect.gen(function* () {
    const found = Option.fromUndefinedOr(resumed.findings).pipe(
      Option.flatMap((saved) => Schema.decodeUnknownOption(PullRequestFindings)(saved)),
    )
    const { namedRepository } = resumed
    if (Option.isNone(found) || namedRepository === undefined) return Option.none()
    const opened = found.value
    const folder = namedRepository.path
    const branchLocal = yield* (yield* GitClient)
      .hasLocalBranch(folder, opened.branch)
      .pipe(Effect.orElseSucceed(() => true))
    const state = yield* stateOf(resumed, opened, folder)
    const noun = GIT_PROVIDER_FACTS[opened.provider].request
    const number = `${noun.abbrev} ${GIT_PROVIDER_FACTS[opened.provider].sign}${opened.number}`
    const branch = namedWord(opened.branch, MAX_BRANCH_CHARS)
    const another = `Create another ${noun.abbrev} to open a new ${noun.lower}.`
    const goneBranch = branchLocal ? "" : ` ${branch} isn't a branch of this repository either.`
    if (Option.isSome(state) && state.value !== "open")
      return Option.some<ResumedCheck>({
        _tag: "Changed",
        notice: {
          heading: `${number} was ${state.value}`,
          message: `${number}, from ${branch}, was ${state.value === "merged" ? "merged" : "closed without being merged"}, so Git Push can't add to it.${goneBranch} ${another}`,
        },
      })
    if (branchLocal) return Option.none()
    return Option.some<ResumedCheck>({
      _tag: "Changed",
      notice: {
        heading: `The branch of ${number} isn't in this repository`,
        message: `${branch} isn't a branch of this repository, so Git Push can't add to ${number}. Fetch it from origin and check it out, or create another ${noun.abbrev} to open a new ${noun.lower}.`,
      },
    })
  })
