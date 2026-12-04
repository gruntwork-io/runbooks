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
