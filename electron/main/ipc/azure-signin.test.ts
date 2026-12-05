import { describe, it, expect, spyOn, beforeEach, afterEach, afterAll } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Layer } from "effect"
import { runtime, sessionManager } from "./runtime.ts"
import {
  handleCancel,
  handleChangeTenant,
  handleCheckTenants,
  handleConfirmDetected,
  handleDetect,
  handleLoginPoll,
  handleLoginStart,
  handleSelectContext,
  handleServicePrincipal,
  handleTenantLoginStart,
  handleTenantRoleLoginPoll,
  handleTenantRoleLoginStart,
  handleValidateSession,
  resetAzureSignIns,
} from "./azure-signin.ts"
import { cleanupAzureConfigDirs, setAzureSessionConfigRoot } from "./azure-config-dirs.ts"
import { makeRecordingSpawner, type SpawnResponse } from "../../../src/test-utils/TestSpawner.ts"
import { makeTestEnvironment } from "../../../src/test-utils/TestEnvironment.ts"
import type { AzureSignInResultIpc } from "../../shared/channels.ts"

const GUEST_TENANT = "05547fca-944c-4be0-9f4a-fac8b78fb1ab"
const HOME_TENANT = "141052b1-f3e4-49c2-91a3-dc349beb66f1"

const jwt = (claims: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`

const out = (
  text: string,
  source: "stdout" | "stderr" = "stdout",
  exitCode = 0,
): SpawnResponse => ({
  lines: text.split("\n").map((line) => ({ line, source })),
  exitCode,
})

interface FakeAz {
  accounts: unknown[]
  tenants: unknown[]
  token: Record<string, unknown>
  assignments: unknown[]
  loginFails?: string
  refreshed?: unknown[]
  refreshFails?: string
  /** Tenants that give no token until az login --tenant signs in to them. */
  mfaTenants?: string[]
  /** A token for az's default tenant, with no --tenant, wants MFA. */
  defaultTenantMfa?: boolean
  /** Tenants that refuse this account outright. */
  refusingTenants?: string[]
  cloudName?: string
}

const tenantArg = (args: string[]) =>
  args.includes("--tenant") ? args[args.indexOf("--tenant") + 1] : undefined

let az: FakeAz
let processEnv: Record<string, string>
let spawner: ReturnType<typeof makeRecordingSpawner>

function respond(args: string[]): SpawnResponse {
  const cmd = args.slice(0, 3).join(" ")
  if (args[0] === "login") {
    if (az.loginFails) return out(`ERROR: ${az.loginFails}`, "stderr", 1)
    const tenant = tenantArg(args)
    if (tenant && az.mfaTenants) az.mfaTenants = az.mfaTenants.filter((t) => t !== tenant)
    if (args.includes("--use-device-code")) {
      return out(
        "To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD1234 to authenticate.",
        "stderr",
      )
    }
    return out("")
  }
  if (cmd === "account list --refresh") {
    if (az.refreshFails) return out(`ERROR: ${az.refreshFails}`, "stderr", 1)
    if (az.refreshed) az.accounts = az.refreshed
    return out("")
  }
  if (cmd.startsWith("account list")) return out(JSON.stringify(az.accounts))
  if (cmd.startsWith("account show")) {
    const def =
      (az.accounts as Array<{ isDefault?: boolean }>).find((a) => a.isDefault) ?? az.accounts[0]
    return def
      ? out(JSON.stringify(def))
      : out("ERROR: Please run 'az login' to setup account.", "stderr", 1)
  }
  if (cmd.startsWith("account set")) return out("")
  if (cmd.startsWith("cloud set")) return out("")
  if (cmd.startsWith("cloud show")) return out(az.cloudName ?? "AzureCloud")
  if (cmd.startsWith("account get-access-token")) {
    const tenant = tenantArg(args)
    if (!tenant && az.defaultTenantMfa) {
      return out(
        "ERROR: AADSTS50076: Due to a configuration change made by your administrator, or because you moved to a new location, you must use multi-factor authentication to access 'default'.",
        "stderr",
        1,
      )
    }
    if (tenant && az.mfaTenants?.includes(tenant)) {
      return out(
        `ERROR: AADSTS50076: Due to a configuration change made by your administrator, or because you moved to a new location, you must use multi-factor authentication to access '${tenant}'.`,
        "stderr",
        1,
      )
    }
    if (tenant && az.refusingTenants?.includes(tenant)) {
      return out(
        `ERROR: AADSTS50020: User account from identity provider does not exist in tenant '${tenant}'.`,
        "stderr",
        1,
      )
    }
    const known = (az.tenants as Array<{ tenantId: string }>).some((t) => t.tenantId === tenant)
    return out(jwt({ ...az.token, ...(known ? { tid: tenant } : {}) }))
  }
  if (args[0] === "rest") return out(JSON.stringify({ value: az.tenants }))
  if (cmd.startsWith("role assignment list")) return out(JSON.stringify(az.assignments))
  return out(`ERROR: unexpected az ${args.join(" ")}`, "stderr", 2)
}

const runPromise = spyOn(runtime, "runPromise").mockImplementation((<A, E>(
  effect: Effect.Effect<A, E, never>,
) =>
  Effect.runPromise(
    Effect.provide(
      effect,
      Layer.merge(spawner.layer, makeTestEnvironment(processEnv)),
    ) as Effect.Effect<A, E>,
  )) as typeof runtime.runPromise)

afterAll(() => {
  runPromise.mockRestore()
  cleanupAzureConfigDirs()
  sessionManager.deleteSession()
})

const sessionEnv = () =>
  Effect.runSync(sessionManager.getSession().pipe(Effect.map((s) => Object.fromEntries(s.env))))

const authenticated = (result: unknown) => {
  const r = result as AzureSignInResultIpc
  if (r.status !== "authenticated")
    throw new Error(`expected authenticated, got ${JSON.stringify(r)}`)
  return r
}

beforeEach(() => {
  resetAzureSignIns()
  processEnv = { PATH: "/usr/bin" }
  spawner = makeRecordingSpawner((_command, args) => respond(args))
  az = {
    accounts: [{ id: "sub-1", name: "LZ Testing", tenantId: GUEST_TENANT, isDefault: true }],
    tenants: [{ tenantId: GUEST_TENANT, displayName: "LZ Testing" }],
    token: { oid: "user-oid", tid: GUEST_TENANT, upn: "alice@contoso.com" },
    assignments: [],
  }
  Effect.runSync(
    sessionManager
      .createSession("/tmp")
      .pipe(
        Effect.provide(
          makeTestEnvironment({ ARM_USE_CLI: "true", AZURE_CONFIG_DIR: "/old", PATH: "/usr/bin" }),
        ),
      ),
  )
})

describe("azure:service-principal", () => {
  it("signs in to a dir of the block's own, and writes the session env", async () => {
    az.token = { oid: "sp-oid", tid: GUEST_TENANT, appid: "app-id", idtyp: "app" }
    const result = authenticated(
      await handleServicePrincipal({
        blockId: "sp",
        clientId: " app-id ",
        tenantId: GUEST_TENANT,
        clientSecret: "s3cret",
      }),
    )
    expect(result.principal.type).toBe("servicePrincipal")
    expect(result.subscriptionId).toBe("sub-1")
    expect(fs.existsSync(result.configDir)).toBe(true)
    expect(result.env.ARM_CLIENT_SECRET).toBe("s3cret")

    const env = sessionEnv()
    expect(env.AZURE_CONFIG_DIR).toBe(result.configDir)
    expect(env.ARM_CLIENT_ID).toBe("app-id")
    expect(env.ARM_TENANT_ID).toBe(GUEST_TENANT)
    expect(env.ARM_USE_CLI).toBeUndefined()

    const login = spawner.calls.find((call) => call.args[0] === "login")!
    expect(login.env?.AZURE_CONFIG_DIR).toBe(result.configDir)
    expect(login.args).toEqual(
      expect.arrayContaining(["--username", "app-id", "--tenant", GUEST_TENANT]),
    )
  })

  it("never echoes the secret, and releases the dir, when sign-in fails", async () => {
    az.loginFails = "AADSTS7000215: Invalid client secret provided."
    const result = await handleServicePrincipal({
      blockId: "sp",
      clientId: "app-id",
      tenantId: "t",
      clientSecret: "hunter2",
    })
    expect(result.status).toBe("failed")
    expect(JSON.stringify(result)).not.toContain("hunter2")
    const login = spawner.calls.find((call) => call.args[0] === "login")!
    expect(fs.existsSync(login.env!.AZURE_CONFIG_DIR!)).toBe(false)
    expect(sessionEnv().AZURE_CONFIG_DIR).toBe("/old")
  })

  it("needs a client ID and a tenant", async () => {
    expect(
      await handleServicePrincipal({
        blockId: "sp",
        clientId: "",
        tenantId: "t",
        clientSecret: "x",
      }),
    ).toEqual({ status: "failed", error: "A client ID and a tenant ID are required" })
    expect(spawner.calls).toHaveLength(0)
  })
})

describe("tenant and subscription choice", () => {
  it("asks a guest with several tenants to choose, then publishes the guest principal", async () => {
    az.accounts = [
      { id: "sub-home", name: "Home", tenantId: HOME_TENANT, isDefault: true },
      { id: "sub-1", name: "LZ Testing", tenantId: GUEST_TENANT },
    ]
    az.tenants = [
      { tenantId: HOME_TENANT, displayName: "Home" },
      { tenantId: GUEST_TENANT, displayName: "LZ Testing" },
    ]
    az.token = {
      oid: "guest-oid",
      tid: GUEST_TENANT,
      unique_name: "alice@contoso.com",
      idp: `https://sts.windows.net/${HOME_TENANT}/`,
    }

    const started = await handleLoginStart({ blockId: "lz", deviceCode: false })
    let polled = await handleLoginPoll({ flowId: started.flowId! })
    for (let i = 0; polled.status === "pending" && i < 50; i++) {
      await Bun.sleep(5)
      polled = await handleLoginPoll({ flowId: started.flowId! })
    }
    expect(polled.status).toBe("select_context")
    if (polled.status !== "select_context") return
    expect(polled.tenants.map((t) => t.tenantId)).toEqual([HOME_TENANT, GUEST_TENANT])
    expect(polled.subscriptions.map((s) => s.id)).toEqual(["sub-home", "sub-1"])

    const result = authenticated(
      await handleSelectContext({ blockId: "lz", tenantId: GUEST_TENANT, subscriptionId: "sub-1" }),
    )
    expect(result.principal).toMatchObject({
      type: "guest",
      homeTenantId: HOME_TENANT,
      objectId: "guest-oid",
    })
    expect(result.tenantName).toBe("LZ Testing")
    expect(result.authType).toBe("cli")
    expect(sessionEnv()).toMatchObject({
      AZURE_TENANT_ID: GUEST_TENANT,
      ARM_SUBSCRIPTION_ID: "sub-1",
      ARM_USE_CLI: "true",
      AZURE_PRINCIPAL_TYPE: "guest",
    })
    expect(sessionEnv().ARM_TENANT_ID).toBeUndefined()
    expect(result.env.ARM_TENANT_ID).toBeUndefined()
    const set = spawner.calls.find((call) => call.args[0] === "account" && call.args[1] === "set")!
    expect(set.args).toEqual(expect.arrayContaining(["--subscription", "sub-1"]))
  })

  it("fails on missing required roles without touching the session", async () => {
    az.assignments = [{ roleDefinitionName: "Reader", scope: "/" }]
    const result = await handleServicePrincipal({
      blockId: "sp",
      clientId: "app",
      tenantId: GUEST_TENANT,
      clientSecret: "x",
      requiredRoles: [{ role: "Owner" }],
    })
    expect(result).toMatchObject({
      status: "failed",
      missingRoles: [{ role: "Owner", scope: "/subscriptions/sub-1" }],
    })
    expect(sessionEnv().AZURE_CONFIG_DIR).toBe("/old")
  })
})

describe("the tenant a new sign-in is for", () => {
  async function signIn(tenantId?: string) {
    const started = await handleLoginStart({
      blockId: "lz",
      deviceCode: false,
      ...(tenantId ? { tenantId } : {}),
    })
    const pins = tenantId ? { tenantId } : {}
    let polled = await handleLoginPoll({ flowId: started.flowId!, ...pins })
    for (let i = 0; polled.status === "pending" && i < 50; i++) {
      await Bun.sleep(5)
      polled = await handleLoginPoll({ flowId: started.flowId!, ...pins })
    }
    return polled
  }

  beforeEach(() => {
    az.accounts = [
      { id: "sub-home", name: "Home", tenantId: HOME_TENANT },
      { id: "sub-1", name: "LZ Testing", tenantId: GUEST_TENANT, isDefault: true },
      { id: "sub-2", name: "LZ Testing 2", tenantId: GUEST_TENANT },
    ]
    az.tenants = [
      { tenantId: HOME_TENANT, displayName: "Home" },
      { tenantId: GUEST_TENANT, displayName: "LZ Testing" },
    ]
  })

  it("passes the tenant to az login, and the picker shows it selected", async () => {
    const polled = await signIn(GUEST_TENANT)
    const login = spawner.calls.find((call) => call.args[0] === "login")!
    expect(login.args).toEqual(expect.arrayContaining(["--tenant", GUEST_TENANT]))
    expect(polled).toMatchObject({ status: "select_context", defaultTenantId: GUEST_TENANT })
  })

  it("selects az's current tenant even when it wants MFA and another tenant gives a token", async () => {
    az.mfaTenants = [GUEST_TENANT]
    const polled = await signIn()
    expect(polled.status).toBe("select_context")
    if (polled.status !== "select_context") return
    // The principal comes from the tenant that gave a token...
    expect(polled.principal.tenantId).not.toBe(GUEST_TENANT)
    // ...but the picker opens on the tenant az is signed in to.
    expect(polled.defaultTenantId).toBe(GUEST_TENANT)
  })
})

describe("resuming a detected sign-in", () => {
  const envSp = () => {
    processEnv = {
      ...processEnv,
      ARM_CLIENT_ID: "app",
      ARM_TENANT_ID: GUEST_TENANT,
      ARM_CLIENT_SECRET: "x",
    }
    az.token = { oid: "sp-oid", tid: GUEST_TENANT, appid: "app", idtyp: "app" }
  }

  it("signs in when the sign-in is still the expected principal", async () => {
    envSp()
    const result = authenticated(
      await handleConfirmDetected({
        blockId: "sp",
        source: "env",
        tenantId: GUEST_TENANT,
        subscriptionId: "sub-1",
        principalObjectId: "sp-oid",
      }),
    )
    expect(result.principal.objectId).toBe("sp-oid")
    expect(sessionEnv().AZURE_CONFIG_DIR).toBe(result.configDir)
  })

  it("refuses another principal without touching the session, and releases the dir", async () => {
    envSp()
    const result = await handleConfirmDetected({
      blockId: "sp",
      source: "env",
      tenantId: GUEST_TENANT,
      principalObjectId: "someone-else",
    })
    expect(result).toMatchObject({ status: "failed" })
    expect(sessionEnv().AZURE_CONFIG_DIR).toBe("/old")
    const login = spawner.calls.find((call) => call.args[0] === "login")
    expect(fs.existsSync(login!.env!.AZURE_CONFIG_DIR!)).toBe(false)
  })
})

describe("pins and cancellation", () => {
  it("resolves a tenant pinned by domain to its ID", async () => {
    const started = await handleLoginStart({
      blockId: "lz",
      deviceCode: false,
      tenantId: "contoso.onmicrosoft.com",
    })
    let polled = await handleLoginPoll({
      flowId: started.flowId!,
      tenantId: "contoso.onmicrosoft.com",
    })
    for (let i = 0; polled.status === "pending" && i < 50; i++) {
      await Bun.sleep(5)
      polled = await handleLoginPoll({
        flowId: started.flowId!,
        tenantId: "contoso.onmicrosoft.com",
      })
    }
    expect(authenticated(polled).tenantId).toBe(GUEST_TENANT)
    const tokenCall = spawner.calls.find(
      (call) =>
        call.args[1] === "get-access-token" && call.args.includes("contoso.onmicrosoft.com"),
    )
    expect(tokenCall).toBeDefined()
  })

  it("refuses an environment service principal from another tenant than the block's pin", async () => {
    processEnv = {
      ...processEnv,
      ARM_CLIENT_ID: "app",
      ARM_TENANT_ID: GUEST_TENANT,
      ARM_CLIENT_SECRET: "x",
    }
    const result = await handleConfirmDetected({
      blockId: "sp",
      source: "env",
      tenantId: "99999999-9999-9999-9999-999999999999",
    })
    expect(result).toMatchObject({ status: "failed" })
    expect(sessionEnv().AZURE_CONFIG_DIR).toBe("/old")
  })

  it("drops a sign-in cancelled while it was finishing", async () => {
    const pending = handleServicePrincipal({
      blockId: "sp",
      clientId: "app",
      tenantId: GUEST_TENANT,
      clientSecret: "x",
    })
    handleCancel({ blockId: "sp" })
    expect(await pending).toEqual({ status: "failed", error: "This sign-in was cancelled" })
    expect(sessionEnv().AZURE_CONFIG_DIR).toBe("/old")
  })
})

describe("one sign-in per block", () => {
  it("gives two blocks separate dirs, and releases a block's old dir when it signs in again", async () => {
    const sp = { clientId: "app", tenantId: GUEST_TENANT, clientSecret: "x" }
    const a1 = authenticated(await handleServicePrincipal({ blockId: "a", ...sp }))
    const b = authenticated(await handleServicePrincipal({ blockId: "b", ...sp }))
    expect(a1.configDir).not.toBe(b.configDir)

    const a2 = authenticated(await handleServicePrincipal({ blockId: "a", ...sp }))
    expect(fs.existsSync(a1.configDir)).toBe(false)
    expect(fs.existsSync(a2.configDir)).toBe(true)
    expect(fs.existsSync(b.configDir)).toBe(true)
  })
})

describe("device code", () => {
  it("reports the code az printed, then signs in", async () => {
    const started = await handleLoginStart({
      blockId: "dc",
      deviceCode: true,
      tenantId: GUEST_TENANT,
    })
    expect(started.flowId).toBeDefined()
    const login = spawner.calls.find((call) => call.args[0] === "login")!
    expect(login.args).toEqual(
      expect.arrayContaining(["--use-device-code", "--tenant", GUEST_TENANT]),
    )
    let polled = await handleLoginPoll({ flowId: started.flowId! })
    for (let i = 0; polled.status === "pending" && i < 50; i++) {
      await Bun.sleep(5)
      polled = await handleLoginPoll({ flowId: started.flowId! })
    }
    expect(authenticated(polled).authType).toBe("device_code")
  })

  it("says the flow is gone after it finished", async () => {
    expect(await handleLoginPoll({ flowId: "nope" })).toMatchObject({ status: "failed" })
  })
})

describe("cloud", () => {
  it("points the block's dir at Azure Government before az login, and tells Terraform", async () => {
    const started = await handleLoginStart({
      blockId: "gov",
      deviceCode: true,
      cloud: "usgovernment",
    })
    let polled = await handleLoginPoll({ flowId: started.flowId! })
    for (let i = 0; polled.status === "pending" && i < 50; i++) {
      await Bun.sleep(5)
      polled = await handleLoginPoll({ flowId: started.flowId! })
    }
    const result = authenticated(polled)
    expect(spawner.calls[0]!.args.slice(0, 4)).toEqual([
      "cloud",
      "set",
      "--name",
      "AzureUSGovernment",
    ])
    expect(spawner.calls[0]!.env!.AZURE_CONFIG_DIR).toBe(result.configDir)
    expect(spawner.calls[1]!.args[0]).toBe("login")
    expect(result.env.ARM_ENVIRONMENT).toBe("usgovernment")
    expect(sessionEnv().ARM_ENVIRONMENT).toBe("usgovernment")
  })

  it("signs in to the public cloud without a cloud", async () => {
    const result = authenticated(
      await handleServicePrincipal({
        blockId: "sp",
        clientId: "app-id",
        tenantId: GUEST_TENANT,
        clientSecret: "s3cret",
      }),
    )
    expect(spawner.calls.some((call) => call.args[0] === "cloud")).toBe(false)
    expect(result.env.ARM_ENVIRONMENT).toBe("public")
  })

  it("refuses a cloud it doesn't know without running az", async () => {
    const result = await handleServicePrincipal({
      blockId: "sp",
      clientId: "app-id",
      tenantId: GUEST_TENANT,
      clientSecret: "s3cret",
      cloud: "china" as never,
    })
    expect(result).toMatchObject({ status: "failed" })
    expect(spawner.calls).toHaveLength(0)
  })
})

describe("detection", () => {
  it("reports an environment service principal from its names, without signing in", async () => {
    processEnv = {
      ...processEnv,
      CI_AZURE_CLIENT_ID: "app",
      CI_AZURE_TENANT_ID: "t",
      CI_AZURE_CLIENT_SECRET: "secret",
    }
    const detected = await handleDetect({ prefix: "CI_", sources: ["env"] })
    expect(detected).toEqual({
      found: true,
      source: "env",
      principalName: "app",
      tenantId: "t",
      envVarPrefix: "CI_AZURE_",
    })
    expect(JSON.stringify(detected)).not.toContain("secret")
    expect(spawner.calls).toHaveLength(0)
  })

  it("reads the user's own az login from a copy it then removes", async () => {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-azure-"))
    fs.writeFileSync(path.join(userDir, "azureProfile.json"), "{}")
    const previous = process.env.AZURE_CONFIG_DIR
    process.env.AZURE_CONFIG_DIR = userDir
    try {
      const detected = await handleDetect({ sources: ["cli"] })
      expect(detected).toMatchObject({
        found: true,
        source: "cli",
        principalName: "alice@contoso.com",
      })
      const used = spawner.calls[0]!.env!.AZURE_CONFIG_DIR!
      expect(used).not.toBe(userDir)
      expect(fs.existsSync(used)).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.AZURE_CONFIG_DIR
      else process.env.AZURE_CONFIG_DIR = previous
      fs.rmSync(userDir, { recursive: true, force: true })
    }
  })

  it("signs in with the user's own az login without ARM_TENANT_ID, and removes one an earlier block set", async () => {
    authenticated(
      await handleServicePrincipal({
        blockId: "sp",
        clientId: "app",
        tenantId: GUEST_TENANT,
        clientSecret: "x",
      }),
    )
    expect(sessionEnv().ARM_TENANT_ID).toBe(GUEST_TENANT)

    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-azure-"))
    fs.writeFileSync(path.join(userDir, "azureProfile.json"), "{}")
    const previous = process.env.AZURE_CONFIG_DIR
    process.env.AZURE_CONFIG_DIR = userDir
    try {
      const result = authenticated(
        await handleConfirmDetected({ blockId: "cli", source: "cli", subscriptionId: "sub-1" }),
      )
      expect(result.authType).toBe("cli")
      expect(result.env.ARM_TENANT_ID).toBeUndefined()
      const env = sessionEnv()
      expect(env.ARM_TENANT_ID).toBeUndefined()
      expect(env).toMatchObject({
        AZURE_TENANT_ID: GUEST_TENANT,
        ARM_SUBSCRIPTION_ID: "sub-1",
        ARM_USE_CLI: "true",
      })
    } finally {
      if (previous === undefined) delete process.env.AZURE_CONFIG_DIR
      else process.env.AZURE_CONFIG_DIR = previous
      fs.rmSync(userDir, { recursive: true, force: true })
    }
  })

  it("reports the tenant and the CLI's tenants when the user's az login needs MFA", async () => {
    az.accounts = [
      {
        id: "sub-1",
        name: "LZ Testing",
        tenantId: GUEST_TENANT,
        isDefault: true,
        tenantDisplayName: "LZ Testing",
        tenantDefaultDomain: "lztesting.onmicrosoft.com",
      },
      { id: "sub-home", name: "Home", tenantId: HOME_TENANT, tenantDisplayName: "Home" },
    ]
    az.defaultTenantMfa = true
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-azure-"))
    fs.writeFileSync(path.join(userDir, "azureProfile.json"), "{}")
    const previous = process.env.AZURE_CONFIG_DIR
    process.env.AZURE_CONFIG_DIR = userDir
    try {
      const detected = await handleDetect({ sources: ["cli"] })
      expect(detected).toMatchObject({
        found: false,
        error: expect.stringContaining("AADSTS50076"),
        tenantId: GUEST_TENANT,
        mfaRequired: true,
        tenants: [
          {
            tenantId: GUEST_TENANT,
            displayName: "LZ Testing",
            defaultDomain: "lztesting.onmicrosoft.com",
          },
          { tenantId: HOME_TENANT, displayName: "Home" },
        ],
      })
    } finally {
      if (previous === undefined) delete process.env.AZURE_CONFIG_DIR
      else process.env.AZURE_CONFIG_DIR = previous
      fs.rmSync(userDir, { recursive: true, force: true })
    }
  })

  it("refuses an invalid prefix", async () => {
    expect((await handleDetect({ prefix: "a;b", sources: ["env"] })).found).toBe(false)
    expect(
      (await handleConfirmDetected({ blockId: "x", source: "env", prefix: "a;b" })).status,
    ).toBe("failed")
  })
})

describe("signing in with the user's own az login", () => {
  async function withUserAzureDir<A>(body: (userDir: string) => Promise<A>): Promise<A> {
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "user-azure-"))
    fs.writeFileSync(path.join(userDir, "azureProfile.json"), "{}")
    const previous = process.env.AZURE_CONFIG_DIR
    process.env.AZURE_CONFIG_DIR = userDir
    try {
      return await body(userDir)
    } finally {
      if (previous === undefined) delete process.env.AZURE_CONFIG_DIR
      else process.env.AZURE_CONFIG_DIR = previous
      fs.rmSync(userDir, { recursive: true, force: true })
    }
  }

  const azArgs = () => spawner.calls.map((call) => call.args.slice(0, 3).join(" "))

  it("refreshes the copy's subscriptions before choosing one, so a new subscription can be used", async () => {
    az.refreshed = [
      ...az.accounts,
      { id: "sub-new", name: "Created since az login", tenantId: GUEST_TENANT },
    ]
    await withUserAzureDir(async (userDir) => {
      const result = authenticated(
        await handleConfirmDetected({ blockId: "cli", source: "cli", subscriptionId: "sub-new" }),
      )
      expect(result.subscriptionId).toBe("sub-new")
      const refresh = spawner.calls.find((call) => call.args.includes("--refresh"))!
      expect(refresh.env!.AZURE_CONFIG_DIR).toBe(result.configDir)
      expect(refresh.env!.AZURE_CONFIG_DIR).not.toBe(userDir)
      expect(azArgs().indexOf("account list --refresh")).toBeLessThan(
        azArgs().indexOf("account list --all"),
      )
    })
  })

  it("points the copy at the block's cloud before reading it", async () => {
    await withUserAzureDir(async () => {
      const result = authenticated(
        await handleConfirmDetected({ blockId: "cli", source: "cli", cloud: "usgovernment" }),
      )
      expect(azArgs()[0]).toBe("cloud set --name")
      expect(spawner.calls[0]!.args).toContain("AzureUSGovernment")
      expect(spawner.calls[0]!.env!.AZURE_CONFIG_DIR).toBe(result.configDir)
    })
  })

  it("without a cloud, keeps the copy's cloud and tells Terraform which it is", async () => {
    az.cloudName = "AzureUSGovernment"
    await withUserAzureDir(async () => {
      const result = authenticated(await handleConfirmDetected({ blockId: "cli", source: "cli" }))
      expect(azArgs()).not.toContain("cloud set --name")
      expect(result.env.ARM_ENVIRONMENT).toBe("usgovernment")
    })
  })

  it("signs in with the copied subscriptions when the refresh fails", async () => {
    az.refreshFails = "network unreachable"
    await withUserAzureDir(async () => {
      const result = authenticated(
        await handleConfirmDetected({ blockId: "cli", source: "cli", subscriptionId: "sub-1" }),
      )
      expect(result.subscriptionId).toBe("sub-1")
    })
  })
})

describe("azure:validate-session", () => {
  it("reports an unreachable Azure apart from a refused sign-in", async () => {
    const result = authenticated(
      await handleServicePrincipal({
        blockId: "u",
        clientId: "a",
        tenantId: GUEST_TENANT,
        clientSecret: "x",
      }),
    )
    spawner = makeRecordingSpawner(() =>
      out("ERROR: HTTPSConnectionPool: Max retries exceeded with url", "stderr", 1),
    )
    expect(
      await handleValidateSession({
        blockId: "u",
        configDir: result.configDir,
        tenantId: GUEST_TENANT,
      }),
    ).toMatchObject({ valid: false, unreachable: true })
  })

  it("refuses a dir main didn't create, as a sign-in that ended", async () => {
    expect(
      await handleValidateSession({ blockId: "x", configDir: "/home/me/.azure", tenantId: "t" }),
    ).toMatchObject({ valid: false, ended: true })
    expect(spawner.calls).toHaveLength(0)
  })

  it("says a refused sign-in in a dir that is there did not end", async () => {
    const result = authenticated(
      await handleServicePrincipal({
        blockId: "v",
        clientId: "a",
        tenantId: GUEST_TENANT,
        clientSecret: "x",
      }),
    )
    spawner = makeRecordingSpawner(() => out("ERROR: AADSTS700082: expired", "stderr", 1))
    const checked = await handleValidateSession({
      blockId: "v",
      configDir: result.configDir,
      tenantId: GUEST_TENANT,
    })
    expect(checked).toMatchObject({ valid: false })
    expect(checked.ended).toBeUndefined()
  })

  it("accepts a block's own dir that still gets a token", async () => {
    const result = authenticated(
      await handleServicePrincipal({
        blockId: "r",
        clientId: "a",
        tenantId: GUEST_TENANT,
        clientSecret: "x",
      }),
    )
    resetAzureSignIns()
    expect(
      await handleValidateSession({
        blockId: "r",
        configDir: result.configDir,
        tenantId: GUEST_TENANT,
      }),
    ).toEqual({ valid: true })
  })
})

describe("changing tenant", () => {
  const twoTenants = () => {
    az.accounts = [
      { id: "sub-home", name: "Home", tenantId: HOME_TENANT, isDefault: true },
      { id: "sub-1", name: "LZ Testing", tenantId: GUEST_TENANT },
    ]
    az.tenants = [
      { tenantId: HOME_TENANT, displayName: "Home" },
      { tenantId: GUEST_TENANT, displayName: "LZ Testing" },
    ]
  }

  const settle = async <T extends { status: string }>(next: () => Promise<T>) => {
    let polled = await next()
    for (let i = 0; polled.status === "pending" && i < 50; i++) {
      await Bun.sleep(5)
      polled = await next()
    }
    return polled
  }

  /** Sign a block in with the browser, to the picker. */
  const toPicker = async (blockId: string) => {
    const started = await handleLoginStart({ blockId, deviceCode: false })
    const polled = await settle(() => handleLoginPoll({ flowId: started.flowId! }))
    if (polled.status !== "select_context") throw new Error(`got ${JSON.stringify(polled)}`)
    return polled
  }

  const signedInTo = async (blockId: string, tenantId: string, subscriptionId: string) => {
    await toPicker(blockId)
    return authenticated(await handleSelectContext({ blockId, tenantId, subscriptionId }))
  }

  const logins = () => spawner.calls.filter((call) => call.args[0] === "login")

  it("lists the tenants of the block's sign-in, then commits another without signing in again", async () => {
    twoTenants()
    const home = await signedInTo("lz", HOME_TENANT, "sub-home")
    const loginsBefore = logins().length

    const picker = await handleChangeTenant({
      blockId: "lz",
      configDir: home.configDir,
      authType: "cli",
      tenantId: HOME_TENANT,
    })
    expect(picker).toMatchObject({ status: "select_context", authType: "cli" })
    if (picker.status !== "select_context") return
    expect(picker.tenants.map((t) => t.tenantId)).toEqual([HOME_TENANT, GUEST_TENANT])
    expect(picker.subscriptions.map((s) => s.id)).toEqual(["sub-home", "sub-1"])
    expect(sessionEnv().AZURE_TENANT_ID).toBe(HOME_TENANT)

    const guest = authenticated(
      await handleSelectContext({ blockId: "lz", tenantId: GUEST_TENANT, subscriptionId: "sub-1" }),
    )
    expect(guest).toMatchObject({ tenantId: GUEST_TENANT, subscriptionId: "sub-1" })
    expect(guest.configDir).toBe(home.configDir)
    expect(fs.existsSync(home.configDir)).toBe(true)
    expect(sessionEnv()).toMatchObject({
      AZURE_TENANT_ID: GUEST_TENANT,
      ARM_SUBSCRIPTION_ID: "sub-1",
    })
    expect(logins()).toHaveLength(loginsBefore)
  })

  it("makes a tenant-level choice the CLI's default tenant", async () => {
    az.accounts = [
      { id: "sub-home", name: "Home", tenantId: HOME_TENANT, isDefault: true },
      { id: "sub-off", name: "Old", tenantId: GUEST_TENANT, state: "Disabled" },
      { id: GUEST_TENANT, name: "N/A(tenant level account)", tenantId: GUEST_TENANT },
    ]
    az.tenants = [
      { tenantId: HOME_TENANT, displayName: "Home" },
      { tenantId: GUEST_TENANT, displayName: "Billing" },
    ]
    await signedInTo("billing", HOME_TENANT, "sub-home")
    const setsBefore = spawner.calls.filter((call) => call.args[1] === "set").length

    authenticated(await handleSelectContext({ blockId: "billing", tenantId: GUEST_TENANT }))

    const sets = spawner.calls.filter((call) => call.args[1] === "set").slice(setsBefore)
    expect(sets.map((call) => call.args.at(-1))).toEqual([GUEST_TENANT])
  })

  it("signs in to a tenant that wants MFA in the block's own dir, then commits it", async () => {
    twoTenants()
    az.mfaTenants = [GUEST_TENANT]
    const home = await signedInTo("lz", HOME_TENANT, "sub-home")
    await handleChangeTenant({
      blockId: "lz",
      configDir: home.configDir,
      authType: "cli",
      tenantId: HOME_TENANT,
    })

    const refused = await handleSelectContext({
      blockId: "lz",
      tenantId: GUEST_TENANT,
      subscriptionId: "sub-1",
    })
    expect(refused).toMatchObject({ status: "failed", interactionRequired: true })
    expect(JSON.stringify(refused)).not.toContain("AADSTS")
    expect(sessionEnv().AZURE_TENANT_ID).toBe(HOME_TENANT)
    expect(spawner.calls.some((call) => call.args.includes("sub-1"))).toBe(false)

    const started = await handleTenantLoginStart({
      blockId: "lz",
      tenantId: GUEST_TENANT,
      subscriptionId: "sub-1",
    })
    const login = logins().at(-1)!
    expect(login.args).toEqual(expect.arrayContaining(["--tenant", GUEST_TENANT]))
    expect(login.args).not.toContain("--use-device-code")
    expect(login.env?.AZURE_CONFIG_DIR).toBe(home.configDir)

    const guest = authenticated(await settle(() => handleLoginPoll({ flowId: started.flowId! })))
    expect(guest).toMatchObject({
      tenantId: GUEST_TENANT,
      subscriptionId: "sub-1",
      authType: "cli",
    })
    expect(guest.configDir).toBe(home.configDir)
    expect(sessionEnv().AZURE_TENANT_ID).toBe(GUEST_TENANT)
  })

  it("does the same from the picker after the first sign-in", async () => {
    twoTenants()
    az.mfaTenants = [GUEST_TENANT]
    await toPicker("lz")
    const dir = logins()[0]!.env!.AZURE_CONFIG_DIR!

    expect(
      await handleSelectContext({ blockId: "lz", tenantId: GUEST_TENANT, subscriptionId: "sub-1" }),
    ).toMatchObject({ status: "failed", interactionRequired: true })
    const started = await handleTenantLoginStart({
      blockId: "lz",
      tenantId: GUEST_TENANT,
      subscriptionId: "sub-1",
    })
    expect(logins().at(-1)!.env?.AZURE_CONFIG_DIR).toBe(dir)
    const guest = authenticated(await settle(() => handleLoginPoll({ flowId: started.flowId! })))
    expect(guest.configDir).toBe(dir)
  })

  it("keeps the block's sign-in when its tenant sign-in is cancelled", async () => {
    twoTenants()
    az.mfaTenants = [GUEST_TENANT]
    await toPicker("lz")
    const dir = logins()[0]!.env!.AZURE_CONFIG_DIR!

    const started = await handleTenantLoginStart({ blockId: "lz", tenantId: GUEST_TENANT })
    handleCancel({ blockId: "lz" })
    expect(await handleLoginPoll({ flowId: started.flowId! })).toMatchObject({ status: "failed" })
    expect(fs.existsSync(dir)).toBe(true)

    const home = authenticated(
      await handleSelectContext({
        blockId: "lz",
        tenantId: HOME_TENANT,
        subscriptionId: "sub-home",
      }),
    )
    expect(home.configDir).toBe(dir)
  })

  it("gives the dir its default subscription back when the new tenant can't be committed", async () => {
    twoTenants()
    az.mfaTenants = [GUEST_TENANT]
    const home = await signedInTo("lz", HOME_TENANT, "sub-home")
    const started = await handleTenantLoginStart({
      blockId: "lz",
      tenantId: GUEST_TENANT,
      subscriptionId: "sub-1",
    })
    const result = await settle(() =>
      handleLoginPoll({ flowId: started.flowId!, requiredRoles: [{ role: "Owner" }] }),
    )
    expect(result).toMatchObject({ status: "failed", missingRoles: [{ role: "Owner" }] })
    const sets = spawner.calls.filter((call) => call.args[1] === "set")
    expect(sets.at(-1)!.args).toEqual(expect.arrayContaining(["--subscription", "sub-home"]))
    expect(sets.at(-1)!.env?.AZURE_CONFIG_DIR).toBe(home.configDir)
    expect(sessionEnv().AZURE_TENANT_ID).toBe(HOME_TENANT)
  })

  it("asks the user to choose when the signed-in tenant refuses a token but another works", async () => {
    twoTenants()
    az.refusingTenants = [HOME_TENANT]
    const picker = await toPicker("lz")
    expect(picker.principal.tenantId).toBe(GUEST_TENANT)
  })

  it("changes one block's tenant without touching another block's sign-in", async () => {
    twoTenants()
    const a = await signedInTo("a", HOME_TENANT, "sub-home")
    const b = await signedInTo("b", HOME_TENANT, "sub-home")
    const from = spawner.calls.length

    await handleChangeTenant({
      blockId: "a",
      configDir: a.configDir,
      authType: "cli",
      tenantId: HOME_TENANT,
    })
    authenticated(
      await handleSelectContext({ blockId: "a", tenantId: GUEST_TENANT, subscriptionId: "sub-1" }),
    )
    const dirs = new Set(spawner.calls.slice(from).map((call) => call.env?.AZURE_CONFIG_DIR))
    expect([...dirs]).toEqual([a.configDir])
    expect(fs.existsSync(b.configDir)).toBe(true)
  })

  it("picks up a block's sign-in again after a runbook switch forgot it", async () => {
    twoTenants()
    const home = await signedInTo("lz", HOME_TENANT, "sub-home")
    resetAzureSignIns()
    const picker = await handleChangeTenant({
      blockId: "lz",
      configDir: home.configDir,
      authType: "cli",
      tenantId: HOME_TENANT,
      extensionDir: `${home.configDir}/cliextensions`,
    })
    expect(picker.status).toBe("select_context")
    const guest = authenticated(
      await handleSelectContext({ blockId: "lz", tenantId: GUEST_TENANT, subscriptionId: "sub-1" }),
    )
    expect(guest.configDir).toBe(home.configDir)
    expect(guest.env.AZURE_EXTENSION_DIR).toBe(`${home.configDir}/cliextensions`)
  })

  it("lists subscriptions created since the block signed in", async () => {
    twoTenants()
    const home = await signedInTo("lz", HOME_TENANT, "sub-home")
    az.refreshed = [
      ...az.accounts,
      { id: "sub-new", name: "Created since sign-in", tenantId: GUEST_TENANT },
    ]
    const picker = await handleChangeTenant({
      blockId: "lz",
      configDir: home.configDir,
      authType: "cli",
      tenantId: HOME_TENANT,
    })
    if (picker.status !== "select_context") throw new Error(`got ${JSON.stringify(picker)}`)
    expect(picker.subscriptions.map((s) => s.id)).toContain("sub-new")
    const refresh = spawner.calls.find((call) => call.args.includes("--refresh"))!
    expect(refresh.env!.AZURE_CONFIG_DIR).toBe(home.configDir)
  })

  it("keeps the block's cloud after a runbook switch forgot its sign-in", async () => {
    twoTenants()
    az.cloudName = "AzureUSGovernment"
    const started = await handleLoginStart({
      blockId: "gov",
      deviceCode: false,
      cloud: "usgovernment",
    })
    await settle(() => handleLoginPoll({ flowId: started.flowId! }))
    const home = authenticated(
      await handleSelectContext({
        blockId: "gov",
        tenantId: HOME_TENANT,
        subscriptionId: "sub-home",
      }),
    )
    resetAzureSignIns()
    await handleChangeTenant({
      blockId: "gov",
      configDir: home.configDir,
      authType: "cli",
      tenantId: HOME_TENANT,
    })
    const guest = authenticated(
      await handleSelectContext({
        blockId: "gov",
        tenantId: GUEST_TENANT,
        subscriptionId: "sub-1",
      }),
    )
    expect(guest.env.ARM_ENVIRONMENT).toBe("usgovernment")
  })

  it("refuses a service principal, and a dir main didn't create", async () => {
    expect(
      await handleChangeTenant({
        blockId: "sp",
        configDir: "/tmp/whatever",
        authType: "service_principal",
        tenantId: GUEST_TENANT,
      }),
    ).toMatchObject({ status: "failed" })
    expect(
      await handleChangeTenant({
        blockId: "x",
        configDir: "/home/me/.azure",
        authType: "cli",
        tenantId: GUEST_TENANT,
      }),
    ).toMatchObject({ status: "failed" })
    expect(spawner.calls).toHaveLength(0)
  })
})

describe("a session's sign-in across a restart", () => {
  let root: string
  let userDir: string
  let previousConfigDir: string | undefined

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runbooks-azure-restart-")))
    userDir = path.join(root, "user-azure")
    fs.mkdirSync(userDir)
    fs.writeFileSync(path.join(userDir, "azureProfile.json"), '{"user":"alice"}')
    previousConfigDir = process.env.AZURE_CONFIG_DIR
    process.env.AZURE_CONFIG_DIR = userDir
    setAzureSessionConfigRoot(() => path.join(root, "credentials", "session-a"))
  })

  afterEach(() => {
    cleanupAzureConfigDirs()
    setAzureSessionConfigRoot(() => undefined)
    if (previousConfigDir === undefined) delete process.env.AZURE_CONFIG_DIR
    else process.env.AZURE_CONFIG_DIR = previousConfigDir
    fs.rmSync(root, { recursive: true, force: true })
  })

  /** Runbooks quits and starts again: main forgets every block's sign-in. */
  const restart = () => {
    cleanupAzureConfigDirs()
    resetAzureSignIns()
  }

  it("resumes the block's own dir as it was, without copying the user's az login again", async () => {
    const signedIn = authenticated(await handleConfirmDetected({ blockId: "cli", source: "cli" }))
    expect(path.dirname(signedIn.configDir)).toBe(path.join(root, "credentials", "session-a"))
    // What `az login --tenant` with MFA wrote into the block's dir.
    fs.writeFileSync(path.join(signedIn.configDir, "azureProfile.json"), '{"user":"alice+mfa"}')

    restart()
    // The user's own az login changed in the meantime.
    fs.writeFileSync(path.join(userDir, "azureProfile.json"), '{"user":"bob"}')
    const callsBefore = spawner.calls.length
    const checked = await handleValidateSession({
      blockId: "cli",
      configDir: signedIn.configDir,
      tenantId: GUEST_TENANT,
    })

    expect(checked).toEqual({ valid: true })
    expect(fs.readFileSync(path.join(signedIn.configDir, "azureProfile.json"), "utf8")).toBe(
      '{"user":"alice+mfa"}',
    )
    const used = new Set(spawner.calls.slice(callsBefore).map((call) => call.env?.AZURE_CONFIG_DIR))
    expect([...used]).toEqual([signedIn.configDir])
    expect(fs.readdirSync(path.join(root, "credentials", "session-a"))).toEqual([
      path.basename(signedIn.configDir),
    ])
  })

  it("changes the tenant of a resumed sign-in without signing in again", async () => {
    const signedIn = authenticated(await handleConfirmDetected({ blockId: "cli", source: "cli" }))
    restart()

    const picker = await handleChangeTenant({
      blockId: "cli",
      configDir: signedIn.configDir,
      authType: "cli",
      tenantId: GUEST_TENANT,
    })

    expect(picker.status).toBe("select_context")
    expect(spawner.calls.filter((call) => call.args[0] === "login")).toEqual([])
  })

  it("says a sign-in whose dir is gone ended", async () => {
    const signedIn = authenticated(await handleConfirmDetected({ blockId: "cli", source: "cli" }))
    restart()
    fs.rmSync(signedIn.configDir, { recursive: true })

    expect(
      await handleValidateSession({
        blockId: "cli",
        configDir: signedIn.configDir,
        tenantId: GUEST_TENANT,
      }),
    ).toMatchObject({ valid: false, ended: true })
  })
})

describe("tenant roles", () => {
  const settleRole = async (flowId: string) => {
    let polled = await handleTenantRoleLoginPoll({ flowId })
    for (let i = 0; polled.status === "pending" && i < 50; i++) {
      await Bun.sleep(5)
      polled = await handleTenantRoleLoginPoll({ flowId })
    }
    return polled
  }

  /** A block signed in with a service principal: a dir of its own, made by main. */
  const signedInDir = async (blockId: string) =>
    authenticated(
      await handleServicePrincipal({
        blockId,
        clientId: "a",
        tenantId: GUEST_TENANT,
        clientSecret: "x",
      }),
    ).configDir

  it("asks for a token per tenant and says what each needs", async () => {
    const configDir = await signedInDir("roles")
    az.tenants = [
      { tenantId: GUEST_TENANT, displayName: "LZ Testing", defaultDomain: "lz.example.com" },
      { tenantId: HOME_TENANT, displayName: "Billing", defaultDomain: "billing.example.com" },
    ]
    az.mfaTenants = [HOME_TENANT]
    az.refusingTenants = ["0000aaaa-0000-0000-0000-000000000000"]

    const result = await handleCheckTenants({
      blockId: "roles",
      configDir,
      tenantIds: [GUEST_TENANT, HOME_TENANT, "0000aaaa-0000-0000-0000-000000000000"],
    })

    expect(result.tenants).toEqual([
      {
        tenantId: GUEST_TENANT,
        status: "ready",
        displayName: "LZ Testing",
        defaultDomain: "lz.example.com",
      },
      {
        tenantId: HOME_TENANT,
        status: "needs_mfa",
        error: expect.stringContaining("AADSTS50076"),
        displayName: "Billing",
        defaultDomain: "billing.example.com",
      },
      {
        tenantId: "0000aaaa-0000-0000-0000-000000000000",
        status: "no_access",
        error: expect.stringContaining("AADSTS50020"),
      },
    ])
    const tokenCalls = spawner.calls.filter((call) => call.args.includes("get-access-token"))
    expect(tokenCalls.every((call) => call.env?.AZURE_CONFIG_DIR === configDir)).toBe(true)
  })

  it("doesn't call a tenant ready because the profile lists it", async () => {
    const configDir = await signedInDir("listed")
    az.accounts = [
      { id: "sub-1", name: "LZ Testing", tenantId: GUEST_TENANT, isDefault: true },
      { id: "sub-b", name: "Billing", tenantId: HOME_TENANT },
    ]
    az.mfaTenants = [HOME_TENANT]

    const result = await handleCheckTenants({
      blockId: "listed",
      configDir,
      tenantIds: [HOME_TENANT],
    })
    expect(result.tenants[0]!.status).toBe("needs_mfa")
  })

  it("says a dir main didn't make has ended, and runs nothing", async () => {
    expect(
      await handleCheckTenants({
        blockId: "x",
        configDir: "/home/me/.azure",
        tenantIds: [HOME_TENANT],
      }),
    ).toEqual({ ended: true, tenants: [] })
    expect(spawner.calls).toHaveLength(0)
  })

  it("signs in to one tenant in the block's dir, then gives the block its own default back", async () => {
    const configDir = await signedInDir("mfa")
    az.mfaTenants = [HOME_TENANT]
    spawner.calls.length = 0

    const started = await handleTenantRoleLoginStart({
      blockId: "mfa",
      configDir,
      tenantId: HOME_TENANT,
      deviceCode: true,
      restoreTenantId: GUEST_TENANT,
      restoreSubscriptionId: "sub-1",
    })
    expect(await settleRole(started.flowId!)).toEqual({ status: "done" })

    const args = spawner.calls.map((call) => call.args.join(" "))
    expect(args).toContainEqual(
      expect.stringMatching(new RegExp(`^login .*--use-device-code --tenant ${HOME_TENANT}`)),
    )
    expect(args).toContain("account list --refresh -o none")
    expect(args).toContain("account set --subscription sub-1")
    expect(spawner.calls.every((call) => call.env?.AZURE_CONFIG_DIR === configDir)).toBe(true)

    // The MFA sign-in made the tenant give tokens
    const checked = await handleCheckTenants({
      blockId: "mfa",
      configDir,
      tenantIds: [HOME_TENANT],
    })
    expect(checked.tenants[0]!.status).toBe("ready")
  })

  it("says why a tenant sign-in failed, and still gives the block its default back", async () => {
    const configDir = await signedInDir("fails")
    az.loginFails = "AADSTS50126: Invalid username or password."
    const started = await handleTenantRoleLoginStart({
      blockId: "fails",
      configDir,
      tenantId: HOME_TENANT,
      deviceCode: false,
      restoreTenantId: GUEST_TENANT,
    })
    const polled = await settleRole(started.flowId!)
    expect(polled).toMatchObject({
      status: "failed",
      error: expect.stringContaining("AADSTS50126"),
    })
    expect(fs.existsSync(configDir)).toBe(true)
    expect(spawner.calls.map((call) => call.args.join(" "))).toContain(
      "account set --subscription sub-1",
    )
  })
})
