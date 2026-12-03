import { useState, useEffect, useRef } from "react"
import { Bot, ChevronDown, Copy, Download, ShieldCheck, SquareTerminal, X } from "lucide-react"
import logoDarkAlpha from "@/assets/runbooks-logo-dark-alpha.svg"
import logoLightAlpha from "@/assets/runbooks-logo-light-alpha.svg"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu"
import { CopyIconButton } from "./CopyIconButton"
import { SessionMenu } from "./SessionMenu"
import { ThemeToggle } from "./ThemeToggle"
import { InstructionModeToggle } from "./InstructionModeToggle"
import { RunbookProgressBar } from "./RunbookProgress"
import { useDownloadLogs } from "@/hooks/useDownloadLogs"
import { useApi } from "@/contexts/ApiContext"
import { useRunbookProgress } from "@/contexts/useRunbookProgress"
import { useTheme } from "@/contexts/useTheme"
import { formatShortcut, isMac } from "@/lib/platform"

interface HeaderProps {
  /** The open runbook's name, e.g. `setup-vpc`. Undefined while no runbook is open. */
  runbookName?: string | undefined
  /** The path of the open runbook's file */
  runbookFilePath?: string | undefined
  /** The URL the open runbook was opened from, if it is remote */
  remoteSource?: string | undefined
  /** The open runbook's session name, e.g. `elegant-elephant`. Undefined while no runbook is open. */
  sessionName?: string | undefined
  /** The absolute path of that session's own directory */
  sessionDir?: string | undefined
  /** Called with the session's new name after the user renames it */
  onSessionRenamed: (name: string) => void
  onOpenCommandPalette: () => void
  /** Called by the Session menu's Switch Session… item, once the menu has closed */
  onOpenSessions: () => void
  /** Called by the menu's Custom CA Certificate… item, once the menu has closed */
  onOpenCustomCa: () => void
  /** Called by the menu's AI Agent Access… item, once the menu has closed */
  onOpenAgentAccess: () => void
  onCloseRunbook: () => void
}

/**
 * A fixed header component that displays the branding, the open runbook's
 * name with a button before it that copies its path (its URL when it is
 * remote), and, on the right, the Session menu and the app's Menu. It is the
 * app's title bar: the window has no native one.
 *
 * @param props - The component props
 * @param props.runbookName - The runbook's name
 * @param props.runbookFilePath - The path of the runbook's file
 * @param props.remoteSource - The URL of a remote runbook
 * @param props.sessionName - The session name
 * @param props.sessionDir - The session's directory
 * @param props.onSessionRenamed - Called with the new name after a rename
 * @param props.onOpenCommandPalette - Called by the menu's Command Palette… item
 * @param props.onOpenSessions - Called by the Session menu's Switch Session… item
 * @param props.onOpenCustomCa - Called by the menu's Custom CA Certificate… item
 * @param props.onOpenAgentAccess - Called by the menu's AI Agent Access… item
 * @param props.onCloseRunbook - Called by the menu's Close Runbook item
 */
export function Header({
  runbookName,
  runbookFilePath,
  remoteSource,
  sessionName,
  sessionDir,
  onSessionRenamed,
  onOpenCommandPalette,
  onOpenSessions,
  onOpenCustomCa,
  onOpenAgentAccess,
  onCloseRunbook,
}: HeaderProps) {
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  // Set by the menu's Custom CA Certificate and AI Agent Access items. What
  // they open opens once the menu has closed, so the closing menu doesn't take
  // its focus.
  const afterMenuClose = useRef<"custom-ca" | "agent-access" | null>(null)
  const { hasLogs, downloadRaw, downloadJson } = useDownloadLogs()
  const api = useApi()
  const { resolvedTheme } = useTheme()
  const isDark = resolvedTheme === "dark"

  // The native "Preferences…" menu item (Cmd+,) opens the Header menu, which
  // is where the theme picker lives.
  useEffect(() => {
    const cleanup = api.on("menu:preferences", () => setIsMenuOpen(true))
    return cleanup
  }, [api])

  const hasRunbookOpen = sessionName !== undefined

  // A remote runbook's file is in a temporary clone: its URL is where it is.
  const runbookLocation = remoteSource ?? runbookFilePath

  // The open runbook's steps: the blocks that show whether they are done
  const progress = useRunbookProgress()
  const hasSteps = progress.total > 0

  // On Windows/Linux, Electron draws min/max/close controls via titleBarOverlay
  // in the top-right (~140px wide). Keep the menus clear of the overlay on
  // those platforms. macOS keeps them near the edge since its traffic lights
  // live top-left.
  const menusRightClass = isMac ? "mr-1" : "mr-36"

  return (
    <>
      {/* data-find-ignore: find in page skips the header's always-visible
          session name, which would otherwise be the first match of every
          search for one of its words. */}
      {/* Three columns: the logo's, the runbook name's, and the menus'. The
          outer two share what the name leaves, so the name sits in the
          middle of the window until the menus need more room than the
          logo. */}
      <header
        className="w-full border-b border-border px-4 text-muted-foreground font-semibold grid grid-cols-[minmax(15rem,1fr)_auto_minmax(max-content,1fr)] items-center gap-4 fixed top-0 left-0 right-0 z-10 bg-bg-default min-h-16 select-none"
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
        data-find-ignore=""
      >
        <div className="absolute left-20 top-1/2 transform -translate-y-1/2">
          <img
            src={isDark ? logoLightAlpha : logoDarkAlpha}
            alt="Gruntwork Runbooks"
            className="h-8"
            draggable={false}
          />
        </div>
        <div className="col-start-2 flex items-center gap-0.5 min-w-0">
          {runbookName !== undefined && (
            <>
              {runbookLocation !== undefined && (
                <CopyIconButton
                  value={runbookLocation}
                  icon={Copy}
                  label={remoteSource !== undefined ? "Copy runbook URL" : "Copy runbook path"}
                  copiedLabel={
                    remoteSource !== undefined ? "Runbook URL copied" : "Runbook path copied"
                  }
                />
              )}
              {/* The name alone, as the title: the button before it copies
                  where the runbook is. */}
              <span
                className="truncate text-base text-foreground"
                // Out of the drag region, which gets no hover: a cut-off name
                // shows in full in its tooltip.
                style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
                title={runbookName}
                data-testid="runbook-name"
              >
                {runbookName}
              </span>
            </>
          )}
        </div>
        <div
          className={`col-start-3 justify-self-end flex items-center gap-5 font-normal text-md ${menusRightClass}`}
        >
          <SessionMenu
            sessionName={sessionName}
            sessionDir={sessionDir}
            onSessionRenamed={onSessionRenamed}
            onOpenSessions={onOpenSessions}
          />
          <DropdownMenu open={isMenuOpen} onOpenChange={setIsMenuOpen}>
            <DropdownMenuTrigger
              className="flex items-center gap-1 cursor-pointer hover:text-foreground transition-colors"
              style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
            >
              Menu
              <ChevronDown className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={(event) => {
                const open = afterMenuClose.current
                if (open === null) return
                afterMenuClose.current = null
                // Keep the focus off the Menu button: what opens takes it.
                event.preventDefault()
                if (open === "agent-access") onOpenAgentAccess()
                else onOpenCustomCa()
              }}
            >
              {/* First, as the visible way to learn the shortcut: on Windows
                  and Linux the native menu bar is hidden, so this is the only
                  place the palette is mentioned on screen. */}
              <DropdownMenuItem onClick={onOpenCommandPalette}>
                <SquareTerminal className="size-4" />
                Command Palette…
                <DropdownMenuShortcut>{formatShortcut("K")}</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={downloadRaw}
                disabled={!hasLogs}
                className={!hasLogs ? "opacity-50 cursor-not-allowed" : ""}
              >
                <Download className="size-4" />
                Download logs (Raw)
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={downloadJson}
                disabled={!hasLogs}
                className={!hasLogs ? "opacity-50 cursor-not-allowed" : ""}
              >
                <Download className="size-4" />
                Download logs (JSON)
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={onCloseRunbook}
                disabled={!hasRunbookOpen}
                className={!hasRunbookOpen ? "opacity-50 cursor-not-allowed" : ""}
              >
                <X className="size-4" />
                Close Runbook
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  afterMenuClose.current = "custom-ca"
                }}
              >
                <ShieldCheck className="size-4" />
                Custom CA Certificate…
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  afterMenuClose.current = "agent-access"
                }}
              >
                <Bot className="size-4" />
                AI Agent Access…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <ThemeToggle />
              <DropdownMenuSeparator />
              <InstructionModeToggle />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {hasSteps && <RunbookProgressBar progress={progress} />}
      </header>
    </>
  )
}
