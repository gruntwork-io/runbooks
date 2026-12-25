import { Schema } from "effect"
import { GIT_PROVIDERS } from "@runbooks/core/domain/git/providers"

export const MAX_LISTED = 500

export const Forge = Schema.Literals(GIT_PROVIDERS)

export const Owner = Schema.Struct({
  id: Schema.Int,
  kind: Schema.Literals(["organization", "group", "user"]),
  path: Schema.String,
})
export type Owner = typeof Owner.Type

export const Repository = Schema.Struct({
  id: Schema.Int,
  path: Schema.String,
  url: Schema.String,
  private: Schema.Boolean,
  defaultBranch: Schema.optionalKey(Schema.String),
})
export type Repository = typeof Repository.Type

export const Ref = Schema.Struct({ name: Schema.String, type: Schema.Literals(["branch", "tag"]) })
export type Ref = typeof Ref.Type

const Search = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256)))

export const BrowseRequest = Schema.Union([
  Schema.TaggedStruct("Source", {}),
  Schema.TaggedStruct("Owners", { search: Search }),
  Schema.TaggedStruct("Repositories", { owner: Owner, search: Search }),
  Schema.TaggedStruct("Refs", {
    path: Schema.String.check(Schema.isMaxLength(512)),
    search: Search,
  }),
])
export type BrowseRequest = typeof BrowseRequest.Type

export const BrowseReply = Schema.Union([
  Schema.TaggedStruct("Forge", { forge: Forge, host: Schema.String }),
  Schema.TaggedStruct("NoForge", {}),
  Schema.TaggedStruct("Owners", { owners: Schema.Array(Owner), truncated: Schema.Boolean }),
  Schema.TaggedStruct("Repositories", {
    repositories: Schema.Array(Repository),
    truncated: Schema.Boolean,
  }),
  Schema.TaggedStruct("Refs", { refs: Schema.Array(Ref), truncated: Schema.Boolean }),
])
export type BrowseReply = typeof BrowseReply.Type
