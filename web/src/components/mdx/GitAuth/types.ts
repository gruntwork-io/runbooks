// ---------------------------------------------------------------------------
// Provider-neutral Git auth types (canonical)
// ---------------------------------------------------------------------------

export type GitProvider = "github" | "gitlab"

export type GitAuthMethod = "pat" | "oauth"
export type GitAuthStatus = "pending" | "authenticating" | "authenticated" | "failed"
export type GitDetectionStatus = "pending" | "done"

// Token type as detected by prefix. 'pat' is the generic GitLab access-token
// classification; the remaining values are GitHub-specific.
export type GitTokenType =
  | "classic_pat"
  | "fine_grained_pat"
  | "oauth"
  | "github_app"
  | "pat"
  | "unknown"

// Credential detection source types
export type GitCredentialSource =
  | "env" // Check the provider's token env vars
  | { env: { prefix?: string } } // Check PREFIX_<TOKEN>, etc.
  | "cli" // Check the provider's CLI (gh / glab)
  | { block: string } // From block output

// Detection source for UI badges
export type GitDetectionSource = "env" | "cli" | "block" | null

// ---------------------------------------------------------------------------
// Tri-state validation outcomes
// ---------------------------------------------------------------------------

/** Tri-state outcome reported by the detection/validation channels. */
export type GitAuthOutcome = "valid" | "invalid" | "unreachable" | "absent"

/** Transport-failure classification — selects the TLS/server-cert/network card. */
export type GitErrorKind = "tls" | "server-cert" | "network"

/**
 * Everything the error card needs when a host is unreachable. An unreachable
 * outcome stops the credential chain WITHOUT consuming sources — it must never
 * render as "Invalid credentials detected".
 */
export interface GitUnreachableInfo {
  errorKind: GitErrorKind
  /** The host that could not be reached (github.com, gitlab.com, or a self-hosted instance). */
  host: string
  /**
   * For errorKind 'tls': false when the cold out-of-process trust-refresh
   * child failed, degrading the card copy to "…then restart Runbooks".
   */
  coldReadOk?: boolean | undefined
}

export interface GitUserInfo {
  login: string
  name?: string
  avatarUrl?: string
  email?: string
}

export interface GitAuthProps {
  id: string
  title?: string
  description?: string
  /** Whether the block folds into a bar with its title once it's done, which expands it again when clicked. */
  autoCollapse?: boolean
  /**
   * Initial selected provider (default: 'github'): 'github', 'gitlab', or a
   * template expression that resolves to one of them against `inputsId`.
   */
  provider?: string
  /** When true, the provider picker is hidden and the provider is locked. */
  hideProviderSelect?: boolean
  /**
   * Self-hosted GitLab instance URL (e.g. `https://gitlab.example.com`). GitLab
   * only. Seeds the editable "Instance URL" field in the PAT form and is used to
   * validate the token against that instance. Defaults to gitlab.com.
   */
  instanceUrl?: string
  /**
   * GitHub OAuth App client ID. GitHub only. A string applies to the block's
   * `host` when set, else to github.com only (where it defaults to Gruntwork's
   * app). A map is keyed by host (e.g. `{ "ghes.example.com": "Iv1..." }`).
   * An enterprise host without a client ID has no "Sign in with GitHub" tab.
   */
  oauthClientId?: string | Record<string, string>
  /** OAuth scopes to request (GitHub default: ['repo']). */
  oauthScopes?: string[]
  /** Credential detection configuration (default: ['env', 'cli']). */
  detectCredentials?: false | GitCredentialSource[]
  /**
   * Which authentication tab the block opens on: 'oauth' (Sign in with
   * GitHub) or 'pat' (Personal Access Token). Default: 'oauth' for GitHub,
   * 'pat' for GitLab, which has no OAuth flow. A value the selected provider
   * does not offer — or an unrecognized one — falls back to that default.
   */
  defaultTab?: GitAuthMethod
  /**
   * Pin the host to authenticate against: a GitLab instance (e.g.
   * "gitlab.gruntwork.io") or a GitHub Enterprise host (e.g.
   * "github.example.com" or "acme.ghe.com"). Applies to the block's authored
   * `provider`. When set, the host picker is hidden and detection targets this
   * host. When omitted, the block enumerates the hosts the user is logged into
   * via glab/gh and shows a picker if there is more than one.
   */
  host?: string
  /** Reference to one or more Inputs by ID for template expressions in props */
  inputsId?: string | string[]
}

// API response types
export interface GitCliCredentialsResponse {
  found?: boolean
  valid?: boolean
  user?: GitUserInfo
  scopes?: string[]
  /** When a valid token expires, as an ISO timestamp. */
  expiresAt?: string
  tokenType?: GitTokenType
  error?: string
  /** HTTP status when validation failed (e.g. 401/403). Informational only: found-but-invalid is decided by `outcome`. */
  status?: number
  /** The host this credential was detected/validated against. */
  host?: string
  /** Tri-state outcome. */
  outcome?: GitAuthOutcome
  /** Set when outcome is 'unreachable'. */
  errorKind?: GitErrorKind
  /** For errorKind 'tls': whether the cold trust-refresh child succeeded. */
  coldReadOk?: boolean
  /** The env var the token came from (drives exact chip copy). */
  envVar?: string
  /** Exact warning-chip copy from main, rendered verbatim. */
  warning?: string
  /** Manual-UI hint line (e.g. keyring-blocked copy) — informational, never a chip. */
  hint?: string
  /** Both-set-and-differ visibility hint. */
  divergenceHint?: string
  /** Which source produced the credential (cli-channel results may be 'config'). */
  source?: "env" | "cli" | "config"
  /** 'cli' marks probe-validated degraded auth. */
  validatedVia?: "direct" | "cli"
  /** Validation succeeded but main's session-env write failed (success-card warning). */
  sessionEnvWarning?: string
}

/** vcs:cli-status result (install/version state of gh/glab + git TLS backend). */
export interface VcsCliStatusResult {
  gh: { installed: boolean; version?: string; meetsFloor: boolean }
  glab: { installed: boolean; version?: string; meetsFloor: boolean }
  git?: { sslBackend?: string }
}

/** One entry of the merged host union (github:/gitlab:enumerate-hosts). */
export interface GitHostEntry {
  host: string
  /** Provenance badges: where this host is known from. */
  sources: Array<"gh" | "glab" | "env" | "session" | "recent">
  /** Offline-only check: credential FOUND (not yet validated). */
  hasCredential: boolean
}

/** Sentinel option value for the "Other instance…" dropdown row. */
export const OTHER_INSTANCE_SENTINEL = "__other__"

/** Provenance metadata for the success card's source/transport lines. */
export interface GitSuccessMeta {
  /** Which source produced the credential. */
  source?: "env" | "cli" | "config" | undefined
  /** The env var the token came from (source line: "Detected from GITHUB_TOKEN"). */
  envVar?: string | undefined
  /** 'cli' marks probe-validated degraded auth (transport line). */
  validatedVia?: "direct" | "cli" | undefined
}

// Helper functions for CLI credentials response
export const isCliAuthFound = (r: GitCliCredentialsResponse): boolean => r.user != null && !r.error

// ---------------------------------------------------------------------------
// Locked-provider wrapper props
//
// The <GitHubAuth>/<GitLabAuth> wrappers reuse GitAuthProps without the
// provider controls.
// ---------------------------------------------------------------------------

/** Props for the legacy <GitHubAuth> block (no provider/hideProviderSelect). */
export type GitHubAuthProps = Omit<GitAuthProps, "provider" | "hideProviderSelect">
/** Props for the <GitLabAuth> block (no provider/hideProviderSelect). */
export type GitLabAuthProps = Omit<GitAuthProps, "provider" | "hideProviderSelect">
