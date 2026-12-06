/**
 * The rebuilt app's window: the React root, over one engine client per
 * page load (`engine.ts`), which lasts as long as the page, and the
 * window's commands (`palette/windowCommands.ts`), which the application
 * menu runs by id, from the page's sources (`pageSources`), and the colourer
 * of the Files cards' text (`files/syntax.tsx`). The page's
 * two dialogs of the app's settings, Custom CA Certificate and AI Agent
 * Access, show over the window.
 */
import { Effect, Scope } from "effect"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { AgentAccess } from "./agentAccess/agentAccess.tsx"
import { agentAccessOf } from "./agentAccess/control.ts"
import { App } from "./app.tsx"
import { makeEngineClient } from "./engine.ts"
import { ColourerContext, makeWindowColourer } from "./files/syntax.tsx"
import { pageSources } from "./pageSources.ts"
import { makeWindowCommands } from "./palette/windowCommands.ts"
import { DARK_QUERY, followTheme } from "./system/colorScheme.ts"
import { CustomCaDialog, makeDialogOpener } from "./system/customCaDialog.tsx"

/** The app's version, which the page is built with (electron.vite.app.config.ts), as main is. */
declare const __RUNBOOKS_VERSION__: string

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

/** The Custom CA Certificate dialog, which the `customCa` window command opens. */
const customCa = makeDialogOpener()

/** Agent access: the AI Agent Access dialog, and the indicator while access is on. */
const agentAccess = agentAccessOf(client)

/** What colours the Files cards' text, in a worker (`files/colourer.ts`). */
const colourer = makeWindowColourer()

const commands = makeWindowCommands(
  client,
  pageSources({ customCa, agentAccess, version: __RUNBOOKS_VERSION__ }),
)

let rendered = false
/** Renders the window, once. */
const render = () => {
  if (rendered) return
  rendered = true
  createRoot(root).render(
    <StrictMode>
      <ColourerContext value={colourer}>
        <App engine={client} commands={commands} version={__RUNBOOKS_VERSION__} />
      </ColourerContext>
      <CustomCaDialog engine={client} opener={customCa} />
      <AgentAccess control={agentAccess} />
    </StrictMode>,
  )
}

// The window draws the system theme at once (`followTheme`'s first step),
// and renders once the theme the settings name is drawn, so its first
// paint, which main waits for to show the window (ready-to-show), is in
// the OS's colors, and its first render in the setting's.
Effect.runFork(followTheme(client, document.documentElement, window.matchMedia(DARK_QUERY), render))
setTimeout(render, FIRST_THEME_WAIT_MILLIS)
