import type { ReactNode } from "react"
import { AlertTriangle, Check, CircleHelp, ExternalLink, Loader2, Play, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { PreflightState } from "../preflight"

/** Something the block waits on, with what to do. */
export function Waiting({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-muted p-3 text-sm text-warning-foreground">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
      <p className="m-0">{children}</p>
    </div>
  )
}

/** What the preflight found, with each problem's fix. */
export function Preflight({
  state,
  onPlanAnyway,
}: {
  state: PreflightState
  onPlanAnyway?: () => void
}) {
  switch (state.kind) {
    case "idle":
      return null
    case "running":
      return (
        <p className="m-0 flex items-center gap-2 text-sm text-foreground">
          <Loader2 className="size-4 animate-spin" /> Running the preflight checks…
        </p>
      )
    case "error":
      return (
        <Finding tone="error" title="The preflight failed">
          {state.error}
        </Finding>
      )
    case "missing-tools":
      return (
        <Finding tone="error" title="Install what the unit runs with">
          <ul className="m-0 list-none space-y-1 p-0">
            {state.tools
              .filter((tool) => !tool.found)
              .map((tool) => (
                <li key={tool.command}>
                  <code>{tool.command}</code> isn't on your PATH.{" "}
                  <a href={tool.install} target="_blank" rel="noreferrer" className="underline">
                    Install it
                  </a>
                  .
                </li>
              ))}
          </ul>
        </Finding>
      )
    case "unpushed":
      return (
        <Finding tone="error" title="Push the changes first">
          {state.message}
        </Finding>
      )
    case "ready": {
      const failed = state.results.filter((r) => r.outcome.outcome === "failed")
      const unknown = state.results.filter((r) => r.outcome.outcome === "unknown")
      const tools = state.tools.map((tool) => `${tool.command} ${tool.version ?? ""}`.trim())
      if (state.problems.length > 0) {
        return (
          <Finding tone="error" title="The auth prop doesn't fit the module's checks">
            <ul className="m-0 list-disc space-y-1 pl-5">
              {state.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          </Finding>
        )
      }
      if (failed.length > 0) {
        return (
          <Finding tone="error" title="A preflight check failed">
            <ul className="m-0 list-none space-y-1 p-0">
              {failed.map(({ use, outcome }) =>
                outcome.outcome === "failed" ? (
                  <li key={JSON.stringify(use)} className="flex items-start gap-2">
                    <X className="mt-0.5 size-4 shrink-0" />
                    <span>
                      {outcome.message}
                      {outcome.fix && (
                        <>
                          {" "}
                          <a
                            href={outcome.fix}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 underline"
                          >
                            Fix it <ExternalLink className="size-3" />
                          </a>
                        </>
                      )}
                    </span>
                  </li>
                ) : null,
              )}
            </ul>
          </Finding>
        )
      }
      if (unknown.length > 0 || state.moduleNote) {
        return (
          <Finding tone="warning" title="Some checks couldn't run">
            <ul className="m-0 list-none space-y-1 p-0">
              {state.moduleNote && (
                <li className="flex items-start gap-2">
                  <CircleHelp className="mt-0.5 size-4 shrink-0" />
                  {state.moduleNote}
                </li>
              )}
              {unknown.map(({ use, outcome }) => (
                <li key={JSON.stringify(use)} className="flex items-start gap-2">
                  <CircleHelp className="mt-0.5 size-4 shrink-0" />
                  <span>
                    <code>{use.from}</code>: {outcome.outcome === "unknown" ? outcome.detail : ""}
                  </span>
                </li>
              ))}
            </ul>
            {onPlanAnyway && (
              <Button type="button" size="sm" className="mt-2" onClick={onPlanAnyway}>
                <Play className="size-3.5" /> Plan anyway
              </Button>
            )}
          </Finding>
        )
      }
      const passed = state.results.length
      return (
        <p
          className="m-0 flex items-center gap-1.5 text-xs text-muted-foreground"
          title={tools.join(" · ")}
        >
          <Check className="size-3.5 text-success" />
          Preflight passed
          {passed > 0 ? `: ${passed === 1 ? "1 check" : `${passed} checks`}` : ""}
          {/* A simulated preflight looks for no tools. */}
          {tools.length > 0 ? `, with ${tools.join(" and ")}` : ""}.
        </p>
      )
    }
  }
}

export function Finding({
  tone,
  title,
  children,
}: {
  tone: "error" | "warning"
  title: string
  children: ReactNode
}) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`rounded-md border px-3 py-2 text-sm ${
        tone === "error"
          ? "border-destructive/30 bg-destructive/5 text-destructive"
          : "border-warning/30 bg-warning-muted text-warning-foreground"
      }`}
    >
      <p className="m-0 font-medium">{title}</p>
      <div className="mt-1 text-foreground">{children}</div>
    </div>
  )
}

/** Units a stack's generation took out: their resources still exist, and nothing manages them now. */
export function RemovedUnits({ removed }: { removed: readonly string[] }) {
  if (removed.length === 0) return null
  return (
    <Finding
      tone="warning"
      title={
        removed.length === 1 ? "A unit left the stack" : `${removed.length} units left the stack`
      }
    >
      <p className="m-0">
        The stack no longer has{" "}
        {removed.map((name, i) => (
          <span key={name}>
            {i > 0 && (i === removed.length - 1 ? " and " : ", ")}
            <code>{name}</code>
          </span>
        ))}
        , so the block removed{" "}
        {removed.length === 1 ? "its generated folder" : "their generated folders"}.{" "}
        {removed.length === 1 ? "Its resources" : "Their resources"} still exist, and are still in
        state. Destroy a unit's resources before taking it out of a stack, or move them to a unit
        that keeps them.
      </p>
    </Finding>
  )
}
