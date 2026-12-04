/**
 * The icons a block names (`IconName`): a task's picture, a sign-in
 * method's tab and an option's tab, each lucide's icon of that name. The
 * set is closed: a name added to it fails the typecheck here until the
 * window draws it.
 */
import type { IconName } from "@runbooks/core/protocol"
import {
  CircleQuestionMark,
  Cloud,
  ExternalLink,
  FileKey,
  Flag,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  KeyRound,
  type LucideIcon,
  PackageCheck,
  Smartphone,
  SquareTerminal,
  Terminal,
  User,
} from "lucide-react"

export const ICONS = {
  "circle-question-mark": CircleQuestionMark,
  cloud: Cloud,
  "external-link": ExternalLink,
  "file-key": FileKey,
  flag: Flag,
  "folder-git-2": FolderGit2,
  "git-branch": GitBranch,
  "git-pull-request": GitPullRequest,
  "key-round": KeyRound,
  "package-check": PackageCheck,
  smartphone: Smartphone,
  "square-terminal": SquareTerminal,
  terminal: Terminal,
  user: User,
} as const satisfies Record<IconName, LucideIcon>
