import { Schema } from "effect"
import {
  MAX_FILES_LISTED,
  MAX_NESTED_LISTED,
  MAX_NESTED_PATH_CHARS,
} from "@runbooks/core/domain/files/changes"

export const MAX_LABELS = 1_000

export const MAX_LABEL_CHARS = 255

export const MAX_BASE_CHARS = 255

export const PullRequestAsk = Schema.Union([
  Schema.TaggedStruct("Labels", {}),
  Schema.TaggedStruct("State", {
    number: Schema.Int.check(Schema.isGreaterThan(0)),
    branch: Schema.String.check(Schema.isMaxLength(MAX_BASE_CHARS)),
  }),
  Schema.TaggedStruct("Changes", {
    base: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_BASE_CHARS))),
  }),
])
export type PullRequestAsk = typeof PullRequestAsk.Type

export const NoLabelsWhy = Schema.Literals([
  "noCredential",
  "otherProvider",
  "otherHost",
  "noRepository",
  "noOrigin",
])
export type NoLabelsWhy = typeof NoLabelsWhy.Type

export const LabelsReply = Schema.Union([
  /** Sorted by name without regard to case, each name once in any case, none blank or holding a control character. */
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

export const ChangesReply = Schema.Union([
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
  Schema.TaggedStruct("NoRepository", {}),
])
export type ChangesReply = typeof ChangesReply.Type

export const PullRequestStates = ["open", "merged", "closed"] as const

export const StateReply = Schema.TaggedStruct("State", {
  state: Schema.optionalKey(Schema.Literals(PullRequestStates)),
  branchLocal: Schema.Boolean,
})
export type StateReply = typeof StateReply.Type

export const PullRequestReply = Schema.Union([LabelsReply, ChangesReply, StateReply])
export type PullRequestReply = typeof PullRequestReply.Type
