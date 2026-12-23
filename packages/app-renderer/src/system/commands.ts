import { Effect } from "effect"
import { FolderOpen, Globe, Info, type LucideIcon, SquareTerminal, Trash2 } from "lucide-react"
import type { AppCommand, EngineClient } from "@runbooks/core/protocol"
import { copyToClipboard } from "@runbooks/ui/clipboard"
import { catchUnlessInterrupted, failureLines } from "../defect.ts"
import type { Action, CommandGroup, CommandSource, HeaderMenuSection } from "../palette/commands.ts"
import { shortcutOf } from "../palette/shortcut.ts"

const NOT_SENT = failureLines(", so nothing was asked of Runbooks")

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

export const INSTALL_CLI_LABEL = "Install 'runbooks' Command in PATH"

const SENT: ReadonlyArray<{
  readonly command: AppCommand
  readonly group: CommandGroup
  readonly label: string
  readonly icon: LucideIcon
  readonly keywords: ReadonlyArray<string>
  readonly key?: string
  readonly headerMenu?: HeaderMenuSection
}> = [
  {
    command: "openRunbook",
    group: "Runbook",
    label: "Open Runbook…",
    icon: FolderOpen,
    keywords: ["file", "folder"],
    key: "O",
    headerMenu: "Runbook",
  },
  {
    command: "installCli",
    group: "Command line",
    label: INSTALL_CLI_LABEL,
    icon: SquareTerminal,
    keywords: ["cli", "terminal", "shell"],
  },
  {
    command: "uninstallCli",
    group: "Command line",
    label: "Uninstall 'runbooks' Command from PATH…",
    icon: Trash2,
    keywords: ["cli", "terminal", "shell", "remove"],
  },
]

export const versionCommands =
  (version: string): CommandSource =>
  () => [
    {
      _tag: "Action",
      id: "copyVersion",
      group: "Help",
      label: `Copy Version (v${version})`,
      icon: Info,
      keywords: ["version", "about", "copy", `Runbooks v${version}`],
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
  ...SENT.map(({ command, group, label, icon, keywords, key, headerMenu }): Action => ({
    _tag: "Action",
    id: command,
    group,
    label,
    icon,
    keywords,
    ...(key === undefined ? {} : { shortcut: shortcutOf(key) }),
    ...(headerMenu === undefined ? {} : { headerMenu }),
    run: () => sendAppCommand(engine, command),
  })),
  {
    _tag: "Action",
    id: "openFromUrl",
    group: "Runbook",
    label: "Open from URL…",
    icon: Globe,
    keywords: ["remote", "github", "gitlab"],
    shortcut: shortcutOf("O", { shift: true }),
    headerMenu: "Runbook",
    run: () => setOpenFromUrl(true),
  },
]
