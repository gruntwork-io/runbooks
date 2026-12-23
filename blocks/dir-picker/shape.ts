import { Schema } from "effect"

export const MAX_LEVELS = 32

export const MAX_FOLDERS_PER_LEVEL = 1_000

const FolderLevel = Schema.Union([
  Schema.TaggedStruct("Listed", {
    folders: Schema.Array(Schema.String).check(Schema.isMaxLength(MAX_FOLDERS_PER_LEVEL)),
    truncated: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("Unreadable", { message: Schema.String }),
  Schema.TaggedStruct("Outside", { message: Schema.String }),
])
export type FolderLevel = typeof FolderLevel.Type

export const DirPickerFolders = Schema.Union([
  Schema.TaggedStruct("Folders", {
    path: Schema.String,
    levels: Schema.NonEmptyArray(FolderLevel).check(Schema.isMaxLength(MAX_LEVELS)),
  }),
  Schema.TaggedStruct("NoRepository", {}),
])
export type DirPickerFolders = typeof DirPickerFolders.Type

export const dirPickerShape = {
  class: "form",
  props: Schema.Struct({
    dirLabels: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description:
          'A label for each dropdown, in order, the root\'s first, such as `dirLabels={["Environment", "Region"]}`. A dropdown with no label is "Level 1", "Level 2" and so on. There is one dropdown per label, unless `dirLabelsExtra`.',
      }),
    ),
    dirLabelsExtra: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Whether more dropdowns follow the labelled ones, each "Level N", as deep as the folders go. Without labels, the dropdowns always go as deep as the folders go.',
        default: false,
      }),
    ),
    pathLabel: Schema.optionalKey(
      Schema.String.annotate({
        description: "A caption over the Path box, such as `Target Path`.",
      }),
    ),
    pathLabelDescription: Schema.optionalKey(
      Schema.String.annotate({ description: "Text under the caption, in markdown." }),
    ),
  }),
  viewData: DirPickerFolders,
} as const
