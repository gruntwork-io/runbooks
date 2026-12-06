/**
 * The credential provider contract
 * (`@runbooks/core/test-utils/credentialProviderContract`) against plugins
 * as processes, through the credential client and the transport owner, as
 * the app runs them: the fake always, and a released binary when the
 * environment names one. From the repository's root:
 *
 *   RUNBOOKS_CONTRACT_BINARY=/path/to/the/binary \
 *   RUNBOOKS_CONTRACT_SHA256=<its SHA-256, as plugins.lock pins it> \
 *   bun test packages/platform-node/src/integration/credential/contract.test.ts
 *
 * The plugin's name is the binary's file name after the kind's prefix, up
 * to a `_` (a release asset's version and platform);
 * `RUNBOOKS_CONTRACT_PLUGIN` names it otherwise. The offline scenarios for
 * `aws`, `google` and `azure` are built in. Azure's waiting sign-in runs
 * `az`, so for it `RUNBOOKS_CONTRACT_PATH` must name the folder holding
 * `az`: it adds folders to each case's PATH, which otherwise holds only
 * Bun's folder, /usr/bin and /bin. For another plugin, or to add the
 * `[account]` cases,
 * `RUNBOOKS_CONTRACT_SCENARIOS` names a JSON file holding
 * `ContractScenarios`, with `environment` (more variables for the plugin)
 * and `settings` (the block's) when it needs them. Its keys are closed:
 * the suite refuses an unknown key, or a missing or malformed one, at its
 * path, quoting no value. Only the account cases reach the cloud.
 * `-t '\[account\]'` runs only those.
 *
 * Its `account.detections` are the detection paths the plugin reads, each
 * the case `[account] detects <name>`:
 *
 *   { "name": "a profile in ~/.aws/config",
 *     "sources": [{ "kind": "env" }],
 *     "environment": { "AWS_PROFILE": "contract" },
 *     "files": { ".aws/config": "[profile contract]\n..." },
 *     "expect": { "source": "env" } }
 *
 * `sources` are what detect gets, as the engine resolves them: `env`
 * with an optional `prefix`, `values` (`from`, and each value as `{
 * "value", "secret" }`) and `named`. `pins` and `requirements` are a
 * sign-in's. `environment` is merged over the case's (HOME itself is the
 * case's own). `files` are written under that HOME, by relative path,
 * owner-only, before the plugin is configured. `${HOME}` in any value
 * the scenarios give, a variable's, a file's text, a sign-in's field or
 * a values source's value, is the case's HOME. The case runs detect,
 * which must find a login in `expect.source`, by `expect.method` when
 * given. `expect.source` is one of `sources`, as a found login names it:
 * `env` for an env source, whatever its prefix, a named source's name,
 * or a values source's `from`. Then env must give declared names only,
 * secrets sensitive and files owner-only in the state folder; then
 * signOut must delete the plugin's own files, drop the login, and leave
 * each of `files` byte for byte. `account.signIns` are more sign-ins
 * beside `signIn`, each with a `name`, an `environment` and `files` of
 * its own, checked as `signIn` is. Every value the scenarios give
 * (fields, variables, files, secret values), and each run of 8 or more
 * token characters in one, is hidden from what any case reports or
 * throws, and a `name` may hold none of them.
 *
 * Each case gets a temporary folder holding a bin folder with a copy of the
 * binary, pinned by the given hash (the owner refuses another), a HOME of
 * its own, and the block's state folder. An offline case's proxy is a
 * port on 127.0.0.1 that accepts connections and never answers, so a
 * sign-in that would reach the network waits there until the suite gives
 * it up. An account case has no proxy.
 */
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

/** The PATH each case's plugin gets. */
const CASE_PATH = [
  path.dirname(process.execPath),
  "/usr/bin",
  "/bin",
  ...(process.env["RUNBOOKS_CONTRACT_PATH"] ?? "")
    .split(path.delimiter)
    .filter((dir) => dir !== ""),
]

/** A port that accepts connections and never answers: a network that does not. */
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

/**
 * A fresh case: a temporary folder with a bin folder, a HOME and a state
 * folder, `install` putting the plugin in the bin folder, and for an
 * offline case a proxy that never answers. An account case has no proxy.
 */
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

/** The fake with a level that checks targets and signs in to them, as the Azure plugin's tenants are. */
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

/**
 * The offline scenarios for the AWS plugin: refused before it reaches the
 * network (a missing field, a pin that is no account id, a start URL that
 * is not https), or an SSO sign-in waiting on the proxy. A plugin that
 * ignored `proxy` would reach AWS here and fail the waiting case.
 */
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

/**
 * Google's: refused before it reaches the network (a service account with
 * no key or one that isn't a key, an OAuth client with no id, a gcloud
 * configuration name that is a path), or an OAuth sign-in waiting on the
 * proxy. Written by runbooks-plugins.
 */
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

/**
 * Azure's: refused before it reaches the network (a service principal with
 * no fields, with both a secret and a certificate, or with neither, a CLI
 * sign-in to a tenant that isn't one), or a device-code sign-in, which runs
 * `az`, waiting on the proxy. Written by runbooks-plugins.
 */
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
  // Its tenants: reach and signInTo take a tenant's GUID, and answer text that is no GUID unknown, or invalidParams.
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
