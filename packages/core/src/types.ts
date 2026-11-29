import type { OptionsReference } from "./domain/boilerplate/options.ts"

// ---------------------------------------------------------------------------
// File types
// ---------------------------------------------------------------------------

export interface FileData {
  name: string
  path: string
  content: string
  language: string
  size: number
  isTruncated: boolean
}

export interface FileTreeNode {
  id: string
  name: string
  type: "file" | "folder"
  children: FileTreeNode[]
  file?: FileData
}

// ---------------------------------------------------------------------------
// Boilerplate types
// ---------------------------------------------------------------------------

export type BoilerplateVarType = "string" | "int" | "float" | "bool" | "list" | "map" | "enum"

export type BoilerplateValidationType =
  | "required"
  | "url"
  | "email"
  | "alpha"
  | "digit"
  | "alphanumeric"
  | "countrycode2"
  | "semver"
  | "length"
  | "regex"
  | "custom"

export interface ValidationRule {
  type: BoilerplateValidationType
  message: string
  args: unknown[]
}

export interface BoilerplateVariable {
  name: string
  description: string
  type: BoilerplateVarType
  default?: unknown
  required: boolean
  /** The values of an enum's options or a list's x-options */
  options?: string[]
  /** The text each option is shown as, by value, when any differs from its value */
  optionLabels?: Record<string, string>
  /** The block output the options come from, when they aren't written in the YAML */
  optionsFrom?: OptionsReference
  validations: ValidationRule[]
  sensitive: boolean
  schema?: Record<string, string>
  schemaInstanceLabel?: string
  sectionName?: string
  /** The form shows the field but nobody can change its value (x-locked, or x-hidden) */
  locked?: boolean
  /** The form doesn't show the field (x-hidden). A hidden field is locked too. */
  hidden?: boolean
  /**
   * The form shows the field only while each variable named here has one of
   * the values listed for it (x-show-when). Otherwise the field isn't asked
   * for: it isn't validated, and the block uses its default.
   */
  showWhen?: Record<string, string[]>
}

export interface Section {
  name: string
  description?: string
  variables: string[]
  /** The form shows the section folded until it's opened (x-sections) */
  collapsed?: boolean
}

export interface OutputDependency {
  blockId: string
  outputName: string
  fullPath: string
  /**
   * The template guards this output with `hasKey`, so the block must have
   * run but the output itself may be absent.
   */
  optional?: boolean
}

export interface SkipFileRule {
  /**
   * Relative path (from the template root) of the file to conditionally skip.
   * Exact-match only; globs and regex are not supported.
   */
  path: string
  /**
   * Optional Go-template expression (rendered against the same `variables`
   * object as the file contents) that decides whether the file is skipped.
   *
   * Truthy → skip. Falsy / empty / "false" / "0" → keep.
   *
   * When `if` is absent the file is always skipped.
   */
  if?: string
}

export interface BoilerplateConfig {
  variables: BoilerplateVariable[]
  sections: Section[]
  outputDependencies: OutputDependency[]
  skipFiles: SkipFileRule[]
  /** A hash of the template directory's files, when the config came from one (see hashTemplateDir) */
  contentHash?: string
}

// ---------------------------------------------------------------------------
// Remote source types
// ---------------------------------------------------------------------------

export interface ParsedRemoteSource {
  /** Lowercased, port kept. Keys credential lookup and error hints. */
  host: string
  /** Everything before the repo segment; a nested group path on GitLab. */
  owner: string
  repo: string
  /** What `git clone` fetches: https, or the transport a git source named. */
  cloneURL: string
  /** Branch, tag or commit. Undefined means the remote's default branch. */
  ref?: string | undefined
  /** Repo-relative path to a runbook directory or file. Undefined means the repo root. */
  path?: string | undefined
  /**
   * Browser URLs only: `<ref>/<path>` as the URL spells it. A ref can contain
   * slashes, so resolveRef splits it against the remote's refs.
   */
  refAndPath?: string
}

// ---------------------------------------------------------------------------
// Workspace types
// ---------------------------------------------------------------------------

export interface WorkspaceTreeNode {
  id: string
  name: string
  type: "file" | "folder"
  size: number
  language: string
  isBinary: boolean
  isIgnored: boolean
  isLazyLoad: boolean
  children: WorkspaceTreeNode[]
}

// ---------------------------------------------------------------------------
// File manifest types
// ---------------------------------------------------------------------------

export interface ManifestEntry {
  path: string
  contentHash: string
}

export interface TemplateManifest {
  templateId: string
  outputDir: string
  files: ManifestEntry[]
}

export interface ManifestDiffResult {
  orphaned: string[]
  created: string[]
  modified: string[]
  unchanged: string[]
}
