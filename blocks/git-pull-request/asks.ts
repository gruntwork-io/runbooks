/**
 * What GitPullRequest's form and its lookup say to each other, as JSON
 * (`TaskBlock.lookup`): the window encodes a request and decodes the reply
 * with these schemas, and the block does the same on its side. The replies
 * hold names and counts and the block's own words, never a token.
 */
import { Schema } from "effect"
import {
  MAX_FILES_LISTED,
  MAX_NESTED_LISTED,
  MAX_NESTED_PATH_CHARS,
} from "@runbooks/core/domain/files/changes"

/** The most label names a reply lists. A repository with more is `truncated`. */
export const MAX_LABELS = 1_000

/** The most characters of a label's name a reply lists: a longer name is left out. */
export const MAX_LABEL_CHARS = 255

/** The most characters of a Base Branch a request holds: a branch name that long is no branch's. */
export const MAX_BASE_CHARS = 255

/** What the form asks for. */
export const PullRequestAsk = Schema.Union([
  /** The names of the repository's labels, for the dropdown of Labels. */
  Schema.TaggedStruct("Labels", {}),
  /**
   * What the repository's changes come to, for the summary of what the
   * request would commit. `base` is the form's Base Branch as typed: empty
   * or none is the branch the repository's block checked out.
   */
  Schema.TaggedStruct("Changes", {
    base: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_BASE_CHARS))),
  }),
])
export type PullRequestAsk = typeof PullRequestAsk.Type

/**
 * Why there are no labels to list, none of which is a failure: the block
 * has nothing to ask the provider with, or nowhere it may send its token.
 * The form leaves the typed list, and the run says the same in its words
 * when it is clicked.
 *
 * - `noCredential`: the block names no git credential (`gitAuthId`). A
 *   token in the block's variables is the run's, never a lookup's.
 * - `otherProvider`: its credential is for another provider than the
 *   block's, or one the block has no way to ask.
 * - `otherHost`: origin is plain http, names no host the token is for, or
 *   is on another host than the credential's. `said` holds the run's words.
 * - `noRepository`: the block `repository` names has made none yet.
 * - `noOrigin`: the repository has no origin, or origin names no owner and
 *   repository on the provider.
 */
export const NoLabelsWhy = Schema.Literals([
  "noCredential",
  "otherProvider",
  "otherHost",
  "noRepository",
  "noOrigin",
])
export type NoLabelsWhy = typeof NoLabelsWhy.Type

/** What the lookup answers to a request for the labels. */
export const LabelsReply = Schema.Union([
  /**
   * The repository's label names, sorted by name without regard to case,
   * each name once (in any case), none over `MAX_LABEL_CHARS` characters,
   * blank or holding a control character. At most `MAX_LABELS`: more is
   * `truncated`.
   */
  Schema.TaggedStruct("Labels", {
    names: Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_LABEL_CHARS))).check(
      Schema.isMaxLength(MAX_LABELS),
    ),
    truncated: Schema.Boolean,
  }),
  Schema.TaggedStruct("NoLabels", { why: NoLabelsWhy, said: Schema.optionalKey(Schema.String) }),
])
export type LabelsReply = typeof LabelsReply.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** What the lookup answers to a request for the changes. */
export const ChangesReply = Schema.Union([
  /**
   * What the repository's changes come to (`RepositoryChangeSummary`):
   * `files` changed files, `counted` of them with their lines counted
   * (`additions`, `deletions`), the nested repositories the run leaves out
   * (`nested` names the first, `nestedCount` counts them all), the first
   * files the commit would carry with how each changed (`listed`), and the
   * commits `ahead` of the base.
   */
  Schema.TaggedStruct("Changes", {
    files: Count,
    counted: Count,
    additions: Count,
    deletions: Count,
    nested: Schema.Array(Schema.String.check(Schema.isMaxLength(MAX_NESTED_PATH_CHARS))).check(
      Schema.isMaxLength(MAX_NESTED_LISTED),
    ),
    nestedCount: Count,
    listed: Schema.Array(
      Schema.Struct({
        path: Schema.String.check(Schema.isMaxLength(MAX_NESTED_PATH_CHARS)),
        change: Schema.Literals(["created", "modified", "deleted"]),
      }),
    ).check(Schema.isMaxLength(MAX_FILES_LISTED)),
    ahead: Count,
  }),
  /** The block that makes the repository has made none yet. */
  Schema.TaggedStruct("NoRepository", {}),
])
export type ChangesReply = typeof ChangesReply.Type

/** What the lookup answers. */
export const PullRequestReply = Schema.Union([LabelsReply, ChangesReply])
export type PullRequestReply = typeof PullRequestReply.Type
