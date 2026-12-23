import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import path from "node:path"
import { Effect } from "effect"
import type { PluginEntry } from "@runbooks/core/plugin/transport"
import type { ContractScenarios } from "@runbooks/core/test-utils/credentialProviderContract"
import { binaryName } from "../../layers/NodePluginProcess.ts"
import { readPluginsLock } from "../../layers/PluginsLock.ts"
import { PLATFORM } from "./pluginBin.ts"

export { PLATFORM }

export const PINNED = process.env["RUNBOOKS_PINNED_PLUGINS"] === "1"

const RESOURCES = path.join(import.meta.dirname, "..", "..", "..", "..", "..", "resources")

export const BIN_DIR = path.join(RESOURCES, "bin")

export const CASE_PATH = [
  path.dirname(process.execPath),
  "/usr/bin",
  "/bin",
  ...(process.env["RUNBOOKS_CONTRACT_PATH"] ?? "")
    .split(path.delimiter)
    .filter((dir) => dir !== ""),
]

export const blackhole = async () => {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

const AWS_OFFLINE: ContractScenarios = {
  invalidSignIns: [
    { method: "credentials", fields: {} },
    {
      method: "credentials",
      fields: { accessKeyId: "contract-test-key", secretAccessKey: "contract-test-secret" },
      pins: { account: "not-an-account" },
    },
    { method: "sso", fields: { ssoStartUrl: "http://example.awsapps.com/start" } },
  ],
  waitingSignIn: {
    method: "sso",
    fields: { ssoStartUrl: "https://example.awsapps.com/start", ssoRegion: "us-east-1" },
  },
  giveUpAfterMillis: 2_000,
}

const GOOGLE_OFFLINE: ContractScenarios = {
  invalidSignIns: [
    { method: "service_account", fields: {} },
    { method: "service_account", fields: { key: "not a service account key" } },
    { method: "oauth", fields: { clientSecret: "contract-test-secret" } },
    { method: "gcloud", fields: { configuration: "../outside" } },
  ],
  waitingSignIn: {
    method: "oauth",
    fields: {
      clientId: "contract-test.apps.googleusercontent.com",
      clientSecret: "contract-test-secret",
    },
  },
  giveUpAfterMillis: 2_000,
}

const AZURE_OFFLINE: ContractScenarios = {
  invalidSignIns: [
    { method: "service_principal", fields: {} },
    {
      method: "service_principal",
      fields: {
        clientId: "00000000-0000-0000-0000-000000000001",
        tenantId: "00000000-0000-0000-0000-000000000002",
        clientSecret: "contract-test-secret",
        clientCertificatePath: "/abs/path/cert.pem",
      },
    },
    {
      method: "service_principal",
      fields: {
        clientId: "00000000-0000-0000-0000-000000000001",
        tenantId: "00000000-0000-0000-0000-000000000002",
      },
    },
    { method: "cli", fields: { tenantId: "not a tenant" } },
  ],
  waitingSignIn: {
    method: "device_code",
    fields: { tenantId: "00000000-0000-0000-0000-000000000002" },
  },
  reach: {
    level: "tenant",
    id: "00000000-0000-0000-0000-000000000002",
    notAnId: "not a tenant id",
  },
  giveUpAfterMillis: 2_000,
}

export const OFFLINE: { readonly [plugin: string]: ContractScenarios } = {
  aws: AWS_OFFLINE,
  google: GOOGLE_OFFLINE,
  azure: AZURE_OFFLINE,
}

const STAND_IN_AZ = `#!/bin/sh
case "$*" in *login*) exec sleep 60;; *) echo "{}";; esac
`

export const offlinePath = (plugin: string, root: string): string => {
  if (plugin !== "azure") return CASE_PATH.join(path.delimiter)
  const dir = mkdtempSync(path.join(root, "az-"))
  const az = path.join(dir, "az")
  writeFileSync(az, STAND_IN_AZ)
  chmodSync(az, 0o755)
  return [dir, ...CASE_PATH].join(path.delimiter)
}

export const credentialPins = async (): Promise<ReadonlyArray<PluginEntry>> => {
  const lock = path.join(RESOURCES, "plugins.lock")
  const entries = await Effect.runPromise(readPluginsLock(lock))
  const pins = entries.filter((entry) => entry.kind === "credential")
  if (pins.length === 0) throw new Error(`${lock} pins no credential plugin.`)
  return pins
}

export const pinnedPlugin = (pin: PluginEntry) => {
  const scenarios = OFFLINE[pin.name]
  if (scenarios === undefined)
    throw new Error(`The ${pin.name} plugin has no scenarios: add its scenarios to offline.ts.`)
  const sha256 = pin.sha256[PLATFORM]
  if (sha256 === undefined)
    throw new Error(
      `resources/plugins.lock has no hash of the ${pin.name} plugin for ${PLATFORM}: run this on a platform it pins.`,
    )
  const binary = path.join(BIN_DIR, binaryName("credential", pin.name, PLATFORM))
  if (!existsSync(binary))
    throw new Error(`The ${pin.name} plugin is not at ${binary}: run just fetch-plugins.`)
  return { binary, sha256, scenarios }
}
