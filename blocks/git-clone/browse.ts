/**
 * What GitClone's repository browsers and its lookup say to each other, as
 * JSON (`TaskBlock.lookup`): the window encodes a request and decodes the
 * reply with these schemas, and the block does the same on its side. They
 * hold no forge's own types, so the one browser draws both: an owner is a
 * GitHub organization, or a GitLab group or personal namespace; a
 * repository is a GitHub repository or a GitLab project.
 */
import { Schema } from "effect"

/** The most an owner's repositories, the owners, or a repository's branches, and its tags, a reply lists. More is `truncated`, and a search narrows it. */
export const MAX_LISTED = 500

/** The forges GitClone browses, by the provider a git credential names. */
export const Forge = Schema.Literals(["github", "gitlab"])
export type Forge = typeof Forge.Type

/** Whose repositories are listed: a GitHub organization, a GitLab group, or a GitLab user's own. */
export const Owner = Schema.Struct({
  /** The forge's own id: a GitLab namespace's is how its projects are listed. */
  id: Schema.Int,
  kind: Schema.Literals(["organization", "group", "user"]),
  /** The organization's login, or the group's or user's full path (`group/subgroup`). */
  path: Schema.String,
})
export type Owner = typeof Owner.Type

export const Repository = Schema.Struct({
  id: Schema.Int,
  /** `acme/infra`, or a GitLab project's `group/subgroup/project`. */
  path: Schema.String,
  /** The HTTPS URL to clone it from. */
  url: Schema.String,
  private: Schema.Boolean,
  /** Absent when the forge says none, as for a repository with no commits. */
  defaultBranch: Schema.optionalKey(Schema.String),
})
export type Repository = typeof Repository.Type

export const Ref = Schema.Struct({ name: Schema.String, type: Schema.Literals(["branch", "tag"]) })
export type Ref = typeof Ref.Type

/** A search the forge, or the lookup, narrows a list by. */
const Search = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256)))

export const BrowseRequest = Schema.Union([
  /** Which forge and host the block's credential is for. */
  Schema.TaggedStruct("Source", {}),
  Schema.TaggedStruct("Owners", { search: Search }),
  Schema.TaggedStruct("Repositories", { owner: Owner, search: Search }),
  /** The refs of the repository at `path`, `owner/repo`: the owner is everything before its last `/`. */
  Schema.TaggedStruct("Refs", {
    path: Schema.String.check(Schema.isMaxLength(512)),
    search: Search,
  }),
])
export type BrowseRequest = typeof BrowseRequest.Type

export const BrowseReply = Schema.Union([
  /** The forge and the host its API is at, as `host[:port]`. */
  Schema.TaggedStruct("Forge", { forge: Forge, host: Schema.String }),
  /** The block names no git credential, or one for a provider GitClone has no browser for. */
  Schema.TaggedStruct("NoForge", {}),
  Schema.TaggedStruct("Owners", { owners: Schema.Array(Owner), truncated: Schema.Boolean }),
  Schema.TaggedStruct("Repositories", {
    repositories: Schema.Array(Repository),
    truncated: Schema.Boolean,
  }),
  Schema.TaggedStruct("Refs", { refs: Schema.Array(Ref), truncated: Schema.Boolean }),
])
export type BrowseReply = typeof BrowseReply.Type
