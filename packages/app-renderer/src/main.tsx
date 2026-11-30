/**
 * The rebuilt app's window: the React root, over one engine client per
 * page load (`engine.ts`), which lasts as long as the page, and the
 * window's commands (`palette/windowCommands.ts`), which the application
 * menu runs by id.
 */
import { Effect, Scope } from "effect"
import type { WindowCommand } from "@runbooks/core/protocol"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./app.tsx"
import { makeEngineClient } from "./engine.ts"
import { makeWindowCommands } from "./palette/windowCommands.ts"
import { DARK_QUERY, followTheme } from "./system/colorScheme.ts"

/**
 * How long the window waits for its first theme before it renders anyway,
 * in the colors it has: as long as the engine might take to start, and no
 * longer, should it not answer.
 */
const FIRST_THEME_WAIT_MILLIS = 2_000

const root = document.getElementById("root")
if (root === null) throw new Error("index.html has no #root element")

const client = Effect.runSync(
  Effect.flatMap(Scope.make(), (scope) => Scope.provide(makeEngineClient(window.engine), scope)),
)

/**
 * Runs a window command main sends. No part of the window runs one yet:
 * the command palette's lookup goes here once its list has them.
 */
const runWindowCommand: (command: WindowCommand) => void = () => {}

const commands = makeWindowCommands(client)

let rendered = false
/** Renders the window, once. */
const render = () => {
  if (rendered) return
  rendered = true
  createRoot(root).render(
    <StrictMode>
      <App engine={client} runWindowCommand={runWindowCommand} commands={commands} />
    </StrictMode>,
  )
}

// The window draws the system theme at once (`followTheme`'s first step),
// and renders once the theme the settings name is drawn, so its first
// paint, which main waits for to show the window (ready-to-show), is in
// the OS's colors, and its first render in the setting's.
Effect.runFork(followTheme(client, document.documentElement, window.matchMedia(DARK_QUERY), render))
setTimeout(render, FIRST_THEME_WAIT_MILLIS)
