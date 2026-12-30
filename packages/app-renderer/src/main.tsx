import { Effect, Scope } from "effect"
import { StrictMode } from "react"
import { followPresses } from "@runbooks/ui/repeated-clicks"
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

declare const __RUNBOOKS_VERSION__: string

const FIRST_THEME_WAIT_MILLIS = 2_000

const root = document.getElementById("root")
if (root === null) throw new Error("index.html has no #root element")

const client = Effect.runSync(
  Effect.flatMap(Scope.make(), (scope) => Scope.provide(makeEngineClient(window.engine), scope)),
)

const customCa = makeDialogOpener()

const agentAccess = agentAccessOf(client)

const colourer = makeWindowColourer()

followPresses()

const commands = makeWindowCommands(
  client,
  pageSources({ customCa, agentAccess, version: __RUNBOOKS_VERSION__ }),
)

let rendered = false
const render = () => {
  if (rendered) return
  rendered = true
  createRoot(root).render(
    <StrictMode>
      <ColourerContext value={colourer}>
        <App engine={client} commands={commands} version={__RUNBOOKS_VERSION__} />
      </ColourerContext>
      <CustomCaDialog engine={client} opener={customCa} />
      <AgentAccess control={agentAccess} foot={commands.contentsFoot} />
    </StrictMode>,
  )
}

Effect.runFork(followTheme(client, document.documentElement, window.matchMedia(DARK_QUERY), render))
setTimeout(render, FIRST_THEME_WAIT_MILLIS)
