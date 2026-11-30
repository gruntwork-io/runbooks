/**
 * The rebuilt app's window: the React root, over one engine client per
 * page load (`engine.ts`), which lasts as long as the page.
 */
import { Effect, Scope } from "effect"
import type { WindowCommand } from "@runbooks/core/protocol"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./app.tsx"
import { makeEngineClient } from "./engine.ts"
import { DARK_QUERY, followColorScheme } from "./system/colorScheme.ts"

// Before the first render, so the page draws in its colors from the start.
followColorScheme(document.documentElement, window.matchMedia(DARK_QUERY))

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

createRoot(root).render(
  <StrictMode>
    <App engine={client} runWindowCommand={runWindowCommand} />
  </StrictMode>,
)
