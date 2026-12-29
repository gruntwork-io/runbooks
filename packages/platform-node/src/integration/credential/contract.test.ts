import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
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
import {
  blackhole,
  CASE_PATH,
  credentialPins,
  OFFLINE,
  offlinePath,
  PINNED,
  pinnedPlugin,
} from "./offline.ts"
import { installBinary, installFake, PLATFORM, pluginProviders } from "./pluginBin.ts"

const subject =
  (
    provider: string,
    install: (binDir: string) => PluginEntry,
    more: {
      readonly environment?: { readonly [name: string]: string }
      readonly settings?: { readonly [name: string]: string }
      readonly path?: (root: string) => string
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
      PATH: more.path?.(root) ?? CASE_PATH.join(path.delimiter),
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

// A pinned run leaves these to the unit tests, which CI runs on the same system.
if (!PINNED) {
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
}

const ScenariosFile = Schema.Struct({
  ...ContractScenarios.fields,
  environment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

const contractOn = (
  plugin: string,
  binary: string,
  sha256: string,
  {
    environment,
    settings,
    path: pathFor,
    ...scenarios
  }: typeof ScenariosFile.Type & { readonly path?: (root: string) => string },
) =>
  credentialProviderContract(`${plugin}, ${path.basename(binary)}`, {
    scenarios,
    open: subject(plugin, (binDir) => installBinary(binDir, plugin, binary, sha256), {
      ...(environment === undefined ? {} : { environment }),
      ...(settings === undefined ? {} : { settings }),
      ...(pathFor === undefined ? {} : { path: pathFor }),
    }),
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
  contractOn(plugin, binary, sha256, decoded as typeof ScenariosFile.Type)
}

if (PINNED) {
  for (const pin of await credentialPins()) {
    const { binary: file, sha256, scenarios } = pinnedPlugin(pin)
    contractOn(pin.name, file, sha256, {
      ...scenarios,
      path: (root) => offlinePath(pin.name, root),
    })
  }
}
