/**
 * The system package's palette commands that main runs, as today's
 * palette has them (web/src/components/layout/CommandPalette.tsx): Open
 * Runbook…, and installing and uninstalling the `runbooks` command. Each
 * sends its app command (`openRunbook`, `installCli`, `uninstallCli`), and
 * main runs its menu item's own action, which shows how it went in the
 * OS's dialogs. A command the engine didn't take goes to the console, as
 * today's does. Open from URL…, after Open Runbook…, opens the window's
 * dialog for a link (openFromUrl.tsx), as File > Open from URL… does: the
 * `openFromUrl` window command. And the app's version, "Runbooks v0.31.0",
 * which copies it: on Windows and Linux, with no About panel, the one place
 * it shows.
 */
import { Effect } from "effect"
import {
  FolderOpen,
  Info,
  Link as LinkIcon,
  type LucideIcon,
  SquareTerminal,
  Trash2,
} from "lucide-react"
import type { AppCommand, EngineClient } from "@runbooks/core/protocol"
import { copyToClipboard } from "@runbooks/ui/clipboard"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { Action, CommandGroup, CommandSource } from "../palette/commands.ts"
import { shortcutOf } from "../palette/shortcut.ts"

const NOT_SENT = failureLines(", so nothing was asked of Runbooks")

/** Asks main to run `command`, and logs why the engine didn't take it. */
export const sendAppCommand = (engine: EngineClient, command: AppCommand): void => {
  Effect.runFork(
    engine.SendAppCommand({ command }).pipe(
      Effect.catchTags({
        Forbidden: (error) => Effect.logWarning(NOT_SENT.refused(error.command)),
        RpcClientError: (error) => Effect.logWarning(NOT_SENT.unanswered(error)),
      }),
      catchUnlessInterrupted((cause) => Effect.logWarning(NOT_SENT.failed(cause))),
    ),
  )
}

/** Each, in today's palette's words. */
const SENT: ReadonlyArray<{
  readonly command: AppCommand
  readonly group: CommandGroup
  readonly label: string
  readonly icon: LucideIcon
  readonly keywords: ReadonlyArray<string>
  /** Its key with the platform's command key, which main's menu item holds. */
  readonly key?: string
}> = [
  {
    command: "openRunbook",
    group: "Runbook",
    label: "Open Runbook…",
    icon: FolderOpen,
    keywords: ["file", "folder"],
    key: "O",
  },
  {
    command: "installCli",
    group: "Command line",
    label: "Install 'runbooks' command in PATH",
    icon: SquareTerminal,
    keywords: ["cli", "terminal", "shell"],
  },
  {
    command: "uninstallCli",
    group: "Command line",
    label: "Uninstall 'runbooks' command from PATH",
    icon: Trash2,
    keywords: ["cli", "terminal", "shell", "remove"],
  },
]

/**
 * The version row, last under Help, for the app's `version`, which the
 * page is built with (main.tsx): Enter copies it, and the console says why
 * the clipboard took nothing.
 */
export const versionCommands =
  (version: string): CommandSource =>
  () => [
    {
      _tag: "Action",
      id: "copyVersion",
      group: "Help",
      label: `Runbooks v${version}`,
      icon: Info,
      keywords: ["version", "about", "copy"],
      hint: "Copy",
      run: () => {
        Effect.runFork(
          Effect.flatMap(
            Effect.promise(() => copyToClipboard(version)),
            (copied) =>
              copied._tag === "NotCopied"
                ? Effect.logWarning(`The version was not copied: ${copied.reason}`)
                : Effect.void,
          ),
        )
      },
    },
  ]

export const systemCommands: CommandSource = ({ engine, setOpenFromUrl }) => [
  ...SENT.map(({ command, group, label, icon, keywords, key }): Action => ({
    _tag: "Action",
    id: command,
    group,
    label,
    icon,
    keywords,
    ...(key === undefined ? {} : { shortcut: shortcutOf(key) }),
    run: () => sendAppCommand(engine, command),
  })),
  {
    _tag: "Action",
    id: "openFromUrl",
    group: "Runbook",
    label: "Open from URL…",
    icon: LinkIcon,
    keywords: ["remote", "github", "gitlab"],
    shortcut: shortcutOf("O", { shift: true }),
    run: () => setOpenFromUrl(true),
  },
]
