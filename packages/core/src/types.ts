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

export interface ParsedRemoteSource {
  /** Lowercased, its port kept. */
  host: string
  owner: string
  repo: string
  cloneURL: string
  ref?: string | undefined
  path?: string | undefined
  refAndPath?: string
}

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
