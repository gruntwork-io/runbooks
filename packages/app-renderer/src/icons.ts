/**
 * The icons a block names for an option or a tab (`IconName`), as lucide
 * draws them. The set is closed: a name added to it fails the typecheck
 * here until the window draws it.
 */
import type { IconName } from "@runbooks/core/protocol"
import {
  Cloud,
  ExternalLink,
  FileKey,
  FolderGit2,
  KeyRound,
  type LucideIcon,
  Smartphone,
  Terminal,
  User,
} from "lucide-react"

export const ICONS = {
  cloud: Cloud,
  "external-link": ExternalLink,
  "file-key": FileKey,
  "folder-git-2": FolderGit2,
  "key-round": KeyRound,
  smartphone: Smartphone,
  terminal: Terminal,
  user: User,
} as const satisfies Record<IconName, LucideIcon>
