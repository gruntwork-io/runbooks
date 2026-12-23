export interface ParsedRemoteSource {
  host: Lowercase<string>
  owner: string
  repo: string
  cloneURL: string
  ref?: string | undefined
  path?: string | undefined
  refAndPath?: string
}
