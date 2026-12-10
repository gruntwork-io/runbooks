import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { Option, Redacted, Schema } from "effect"
import { FAKE_SCRIPT, type FakeScript } from "@runbooks/core/credential/fake"
import type { ProviderConfig } from "@runbooks/core/credential/provider"
import type { PluginEntry } from "@runbooks/core/plugin/transport"
import {
  ContractScenarios,
  credentialProviderContract,
  decodeScenarios,
  FAKE_SCENARIOS,
  type OpenedSubject,
  type Reach,
} from "@runbooks/core/test-utils/credentialProviderContract"
import { binaryName } from "../../layers/NodePluginProcess.ts"
import { installBinary, installFake, PLATFORM, pluginProviders } from "./pluginBin.ts"

const CASE_PATH = [
  path.dirname(process.execPath),
  "/usr/bin",
  "/bin",
  ...(process.env["RUNBOOKS_CONTRACT_PATH"] ?? "")
    .split(path.delimiter)
    .filter((dir) => dir !== ""),
]

const blackhole = async () => {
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

const subject =
  (
    provider: string,
    install: (binDir: string) => PluginEntry,
    more: {
      readonly environment?: { readonly [name: string]: string }
      readonly settings?: { readonly [name: string]: string }
    } = {},
  ) =>
  async (reach: Reach): Promise<OpenedSubject> => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "runbooks-contract-")))
    const binDir = path.join(root, "bin")
    mkdirSync(binDir)
    const runDir = path.join(root, "run")
    mkdirSync(runDir, { mode: 0o700 })
    mkdirSync(path.join(root, "home"))
    const proxy = reach === "offline" ? await blackhole() : undefined
    const environment = {
      PATH: CASE_PATH.join(path.delimiter),
      HOME: path.join(root, "home"),
      ...more.environment,
    }
    const config: ProviderConfig = {
      stateDir: path.join(root, "state", "s1", "block"),
      environment: new Map(
        Object.entries(environment).map(([name, value]) => [name, Redacted.make(value)]),
      ),
      caBundleFile: Option.none(),
      proxy: Option.fromUndefinedOr(proxy?.url),
      settings: more.settings ?? {},
    }
    return {
      layer: pluginProviders(binDir, runDir, [install(binDir)]),
      provider,
      config,
      release: async () => {
        await proxy?.close()
        rmSync(root, { recursive: true, force: true })
      },
    }
  }

credentialProviderContract("the fake, as a process", {
  scenarios: FAKE_SCENARIOS,
  open: subject("fake", (binDir) => installFake(binDir), {
    settings: { fakeScript: JSON.stringify(FAKE_SCRIPT) },
  }),
})

const REACHING: FakeScript = {
  ...FAKE_SCRIPT,
  reach: { level: "account", refused: { "222222222222": "needsMfa" }, idPattern: "^[0-9]{12}$" },
}

credentialProviderContract("the fake with a level that checks targets, as a process", {
  scenarios: {
    ...FAKE_SCENARIOS,
    reach: { level: "account", id: "111111111111", notAnId: "not an account id" },
  },
  open: subject("fake", (binDir) => installFake(binDir), {
    settings: { fakeScript: JSON.stringify(REACHING) },
  }),
})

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

const OFFLINE: { readonly [plugin: string]: ContractScenarios } = {
  aws: AWS_OFFLINE,
  google: GOOGLE_OFFLINE,
  azure: AZURE_OFFLINE,
}

const ScenariosFile = Schema.Struct({
  ...ContractScenarios.fields,
  environment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

const binary = process.env["RUNBOOKS_CONTRACT_BINARY"]
if (binary !== undefined) {
  const sha256 = process.env["RUNBOOKS_CONTRACT_SHA256"]
  if (sha256 === undefined) throw new Error("RUNBOOKS_CONTRACT_SHA256 must give the binary's hash.")
  const prefix = binaryName("credential", "", PLATFORM).replace(/\.exe$/, "")
  const fileName = path.basename(binary)
  const plugin =
    process.env["RUNBOOKS_CONTRACT_PLUGIN"] ??
    (fileName.startsWith(prefix) ? fileName.slice(prefix.length).split(/[_.]/)[0] : undefined)
  if (plugin === undefined || plugin === "")
    throw new Error("RUNBOOKS_CONTRACT_PLUGIN must name the plugin.")
  const file = process.env["RUNBOOKS_CONTRACT_SCENARIOS"]
  const decoded =
    file === undefined
      ? OFFLINE[plugin]
      : decodeScenarios(ScenariosFile, JSON.parse(readFileSync(file, "utf8")), file)
  if (decoded === undefined)
    throw new Error(`RUNBOOKS_CONTRACT_SCENARIOS must name the scenarios for ${plugin}.`)
  if (
    file === undefined &&
    plugin === "azure" &&
    !CASE_PATH.some((dir) => existsSync(path.join(dir, "az")))
  )
    throw new Error(
      `azure's waiting sign-in runs az: RUNBOOKS_CONTRACT_PATH must name the folder holding it. The case's PATH is ${CASE_PATH.join(path.delimiter)}.`,
    )
  const { environment, settings, ...scenarios } = decoded as typeof ScenariosFile.Type
  credentialProviderContract(`${plugin}, ${fileName}`, {
    scenarios,
    open: subject(plugin, (binDir) => installBinary(binDir, plugin, binary, sha256), {
      ...(environment === undefined ? {} : { environment }),
      ...(settings === undefined ? {} : { settings }),
    }),
  })
}
