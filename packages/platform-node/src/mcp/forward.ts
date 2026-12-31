import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client"
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server"
import { Effect, Exit, Schema } from "effect"
import { appDataFolder } from "../layers/appDataFolder.ts"
import { AgentEndpoint, APP_USER_DATA, ENDPOINT_FILE, TOOLS } from "./contract.ts"
import { serveServerOnStdio, type StdioEnd, type StdioStreams } from "./stdio.ts"
import { faultAnswer, makeToolServer, type ToolCall } from "./tools.ts"

export const defaultAppUserData = (env: Readonly<Record<string, string>>): string =>
  path.join(appDataFolder(process.platform, env, os.homedir()), APP_USER_DATA)

const FORWARD_TIMEOUT_MILLIS = 180_000

const unavailable = (message: string) => faultAnswer({ _tag: "AppUnavailable", message })

const decodeEndpoint = Schema.decodeUnknownExit(AgentEndpoint)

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

const unknownToolWords = (error: unknown): string | undefined =>
  error instanceof ProtocolError && error.code === ProtocolErrorCode.InvalidParams
    ? error.message
    : undefined

/** The SDK gives a refused input no code: only its text tells it from another failure. */
function refusedInputWords(answer: CallToolResult): string | undefined {
  const [first] = answer.content
  return answer.isError === true &&
    answer.structuredContent === undefined &&
    first?.type === "text" &&
    first.text.startsWith("Input validation error: ")
    ? first.text
    : undefined
}

function forwardToApp(userData: string, version: string): ToolCall {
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
    const versionsDiffer = (appSaid: string | undefined) => {
      const app = client.getServerVersion()?.version
      if (appSaid === undefined || app === undefined || app === version) return undefined
      return faultAnswer({
        _tag: "VersionsDiffer",
        message: `This MCP server is Runbooks ${version} and the app is Runbooks ${app}, so the app refused this call. Restart this MCP server (runbooks mcp --app) to match the app. If they still differ, restart the app. The app said: ${appSaid}`,
      })
    }
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: { headers: endpoint.headers },
        }),
      )
      const answer = await client.callTool(
        { name: TOOLS[tag].name, arguments: args as Record<string, unknown> },
        { signal, timeout: FORWARD_TIMEOUT_MILLIS },
      )
      return versionsDiffer(refusedInputWords(answer)) ?? answer
    } catch (error: unknown) {
      return (
        versionsDiffer(unknownToolWords(error)) ??
        unavailable(`The app at ${endpoint.url} did not answer: ${messageOf(error)}`)
      )
    } finally {
      void client.close()
    }
  }
}

export const makeForwardingServer = (userData: string, version: string): McpServer =>
  makeToolServer(forwardToApp(userData, version), version, "window", "asGiven")

export const serveAppOnStdio = (
  userData: string,
  version: string,
  streams: StdioStreams,
): Effect.Effect<StdioEnd> =>
  serveServerOnStdio(() => makeForwardingServer(userData, version), streams)
