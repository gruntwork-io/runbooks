/**
 * `runbooks mcp --app`: the MCP tools on stdio, each call forwarded to the
 * app's listener (`listener.ts`) as the same tool's call, and answered as
 * the app answers it. The app is the engine: its sessions and settings,
 * and the person in its window, who approves what the agent asks.
 *
 * - Each call reads `ENDPOINT_FILE` in the app's user data folder for the
 *   URL the app listens on and the header its requests carry, so the
 *   command may start before the app, and follows it when it starts again.
 * - With no file, or no answer at its URL, the call is a tool error,
 *   `AppUnavailable`, saying why. A call that failed once forwarded may
 *   have reached the app.
 * - Arguments are checked here first, against the same input schemas, and
 *   again by the app.
 * - A call the agent cancels ends in the app: its request ends.
 */
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Effect, Exit, Schema } from "effect"
import { LIMITS } from "@runbooks/core/protocol"
import { AgentEndpoint, APP_USER_DATA, ENDPOINT_FILE, TOOLS } from "./contract.ts"
import { serveServerOnStdio, type StdioEnd, type StdioStreams } from "./stdio.ts"
import { faultAnswer, makeToolServer, type ToolCall } from "./tools.ts"

/** Electron's `app.getPath("appData")` on `platform`, for a person whose home is `home`. */
export function appDataFolder(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string>>,
  home: string,
): string {
  if (platform === "darwin") return path.join(home, "Library", "Application Support")
  if (platform === "win32") return env.APPDATA ?? path.join(home, "AppData", "Roaming")
  const config = env.XDG_CONFIG_HOME
  return config !== undefined && path.isAbsolute(config) ? config : path.join(home, ".config")
}

/** The app's user data folder when it was started with no `--user-data-dir`. */
export const defaultAppUserData = (env: Readonly<Record<string, string>>): string =>
  path.join(appDataFolder(process.platform, env, os.homedir()), APP_USER_DATA)

/**
 * How long a forwarded call waits for the app's answer: longer than any
 * tool waits (`LIMITS.maxWaitMillis`). The agent's own client may give up
 * sooner, and cancel.
 */
const FORWARD_TIMEOUT_MILLIS = LIMITS.maxWaitMillis + 60_000

const unavailable = (message: string) => faultAnswer({ _tag: "AppUnavailable", message })

const decodeEndpoint = Schema.decodeUnknownExit(AgentEndpoint)

/** The endpoint `text` names, or undefined when it names none. */
function endpointOf(text: string): AgentEndpoint | undefined {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return undefined
  }
  const decoded = decodeEndpoint(json)
  return Exit.isSuccess(decoded) ? decoded.value : undefined
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Each call forwarded to the app whose user data folder is `userData`, by
 * a client of its own: a call is one request to the app and its answer, so
 * nothing is kept between calls, and the next follows the file.
 */
export function forwardToApp(userData: string, version: string): ToolCall {
  const file = path.join(userData, ENDPOINT_FILE)
  return async (tag, args, signal) => {
    let text: string
    try {
      text = await fs.readFile(file, "utf8")
    } catch {
      return unavailable(
        `The app is not serving agents: ${file} is not there. Start the app, and turn agent access on.`,
      )
    }
    const endpoint = endpointOf(text)
    if (endpoint === undefined) return unavailable(`${file} does not say where the app listens.`)
    const client = new Client({ name: "runbooks-mcp-app", version })
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: { headers: endpoint.headers },
        }),
      )
      return await client.callTool(
        { name: TOOLS[tag].name, arguments: args as Record<string, unknown> },
        { signal, timeout: FORWARD_TIMEOUT_MILLIS },
      )
    } catch (error: unknown) {
      // Once the agent has cancelled the call, nobody reads this.
      return unavailable(`The app at ${endpoint.url} did not answer: ${messageOf(error)}`)
    } finally {
      // Ends the call's request, if it is still open: a call the agent
      // cancelled ends in the app with it.
      void client.close()
    }
  }
}

/**
 * Serves the tools on `streams`, each call forwarded to the app whose user
 * data folder is `userData`, until the agent closes `input` or until
 * interrupted, as `serveOnStdio` serves them, and gives how it ended.
 */
export const serveAppOnStdio = (
  userData: string,
  version: string,
  streams: StdioStreams,
): Effect.Effect<StdioEnd> =>
  serveServerOnStdio(
    () => makeToolServer(forwardToApp(userData, version), version, "window"),
    streams,
  )
