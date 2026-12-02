import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createElement, type ReactNode } from "react"
import { renderHook, act, cleanup } from "@testing-library/react"
import { ApiProvider } from "@/contexts/ApiContext"
import { RunbookContextProvider } from "@/contexts/RunbookContext"
import { useRunbookContext } from "@/contexts/useRunbook"
import { SimulationContext } from "@/contexts/SimulationContext.types"
import { makeTestApi, type HeldCall, type Params, type TestApi } from "@/test/test-api"
import { renderedInline } from "@/test/render-inline"
import { SENSITIVE_DISPLAY_RENDER_NOTE, useScriptExecution } from "../useScriptExecution"
import {
  isSensitiveOutput,
  revealOutputs,
  sensitiveOutput,
  type OutputValues,
} from "@/lib/outputValues"

// The hook runs inside the real RunbookContextProvider, so inputs and block
// outputs reach it through registerInputs/registerOutputs exactly as they do in
// the app. Only the contexts that would need their own providers, and the IPC
// bridge (handed to ApiProvider), are stubbed.
vi.mock("@/hooks/useExecutableRegistry", () => {
  const registry = {
    getExecutableByComponentId: (componentId: string) => ({
      id: `exec-${componentId}`,
      componentId,
    }),
    registryVersion: 0,
  }
  return { useExecutableRegistry: () => registry }
})
vi.mock("@/hooks/useGeneratedFiles", () => {
  const ctx = { updateGeneratedFileTree: () => {} }
  return { useGeneratedFiles: () => ctx }
})
vi.mock("@/contexts/useGitWorkTree", () => {
  const ctx = { invalidateGitFileTree: () => {} }
  return { useGitWorkTree: () => ctx }
})
vi.mock("@/contexts/useLogs", () => {
  const ctx = { registerLogs: () => {} }
  return { useLogs: () => ctx }
})

/**
 * Stands in for the boilerplate engine: substitutes each `{{ .inputs.x }}` /
 * `{{ .outputs.block.key }}` from the payload the hook sends.
 */
function fakeRenderInline({ templateFiles, inputs }: Params<"boilerplate:render-inline">) {
  const ctx = Object.fromEntries(inputs.map((v) => [v.name, v.value]))
  const content = templateFiles["script.sh"]!.replace(
    /\{\{\s*\.([\w.]+)\s*\}\}/g,
    (_, path: string) =>
      String(
        path.split(".").reduce<unknown>((obj, key) => (obj as Record<string, unknown>)[key], ctx),
      ),
  )
  return renderedInline({ "script.sh": content })
}

let testApi: TestApi
/** Every exec:run, in call order. Each stays in flight until a test ends it. */
let heldRuns: readonly HeldCall<"exec:run">[]

beforeEach(() => {
  testApi = makeTestApi({
    "boilerplate:render-inline": fakeRenderInline,
    "exec:cancel": () => ({ ok: true }),
  })
  // Leave each run in flight: most tests only look at what was sent.
  heldRuns = testApi.hold("exec:run")
})

afterEach(() => {
  // Unmount first: the hook cancels its run on unmount.
  cleanup()
})

type Props = Omit<Parameters<typeof useScriptExecution>[0], "componentId" | "componentType">

function Providers({ children }: { children: ReactNode }) {
  return createElement(
    ApiProvider,
    { api: testApi.api },
    createElement(RunbookContextProvider, null, children),
  )
}

function renderScriptExecution(props: Props) {
  return renderHook(
    (p: Props) => ({
      exec: useScriptExecution({ componentId: "target", componentType: "command", ...p }),
      runbook: useRunbookContext(),
    }),
    { initialProps: props, wrapper: Providers },
  )
}

type EncodedOutputs = Record<string, { value: string; sensitive: boolean }>

/** Ends the latest exec:run, held open since it started, with a result. */
function holdRuns() {
  const settle = (result: Parameters<HeldCall<"exec:run">["resolve"]>[0]) =>
    act(async () => {
      heldRuns.at(-1)!.resolve(result)
    })
  return {
    finish: (status: "success" | "fail", exitCode: number, outputs: EncodedOutputs = {}) =>
      settle({ status: { status, exitCode }, outputs }),
    stop: () => settle({ status: null, cancelled: true }),
  }
}

function renderWithOutputs(props: Props, outputs: Record<string, OutputValues>) {
  const hook = renderScriptExecution(props)
  act(() => {
    for (const [blockId, values] of Object.entries(outputs)) {
      hook.result.current.runbook.registerOutputs(blockId, values)
    }
  })
  return hook
}

const renderCalls = () => testApi.callsTo("boilerplate:render-inline")

describe("useScriptExecution — auth gates", () => {
  it("keeps a googleAuthId block gated when the referenced block withdrew its authentication", () => {
    // buildGoogleAuthEnvVars always emits the blank CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE,
    // so only the markerOnly check reads __AUTHENTICATED here. Without it the gate
    // could never re-close.
    const { result } = renderWithOutputs(
      { command: "gcloud projects list", googleAuthId: "gcp" },
      { gcp: { __AUTHENTICATED: "false" } },
    )
    expect(result.current.exec.hasGoogleAuthDependency).toBe(false)
    expect(result.current.exec.unmetGoogleAuthDependency).toEqual({ blockId: "gcp" })
  })

  it("gates a googleAuthId block whose referenced block has not run", () => {
    const { result } = renderScriptExecution({
      command: "gcloud projects list",
      googleAuthId: "gcp",
    })
    expect(result.current.exec.hasGoogleAuthDependency).toBe(false)
  })

  it("opens a googleAuthId block for an access-token credential with no credential file", () => {
    const { result } = renderWithOutputs(
      { command: "gcloud projects list", googleAuthId: "gcp" },
      {
        gcp: {
          GOOGLE_APPLICATION_CREDENTIALS: "",
          CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "",
          CLOUDSDK_CORE_PROJECT: "proj",
          __AUTHENTICATED: "true",
        },
      },
    )
    expect(result.current.exec.hasGoogleAuthDependency).toBe(true)
  })

  it("opens an awsAuthId block once the referenced block has an access key and secret", () => {
    const { result } = renderWithOutputs(
      { command: "aws sts get-caller-identity", awsAuthId: "aws" },
      { aws: { AWS_ACCESS_KEY_ID: "AKIA", AWS_SECRET_ACCESS_KEY: "secret" } },
    )
    expect(result.current.exec.hasAwsAuthDependency).toBe(true)
  })

  it("gates an awsAuthId block whose referenced block ran without credentials", () => {
    const { result } = renderWithOutputs(
      { command: "aws sts get-caller-identity", awsAuthId: "aws" },
      { aws: {} },
    )
    expect(result.current.exec.hasAwsAuthDependency).toBe(false)
    expect(result.current.exec.unmetAwsAuthDependency).toEqual({ blockId: "aws" })
  })

  it("opens a gitAuthId block when the referenced block emitted GITLAB_TOKEN", () => {
    const { result } = renderWithOutputs(
      { command: "glab repo list", gitAuthId: "git" },
      { git: { GITLAB_TOKEN: "glpat-x", GITLAB_USER: "tanuki" } },
    )
    expect(result.current.exec.hasGitHubAuthDependency).toBe(true)
  })

  it.each([
    ["githubAuthId", { gh: {}, gl: { GITLAB_TOKEN: "fake-gl-token" } }, "gh"],
    ["gitAuthId", { gh: { GITHUB_TOKEN: "fake-gh-token" }, gl: {} }, "gl"],
  ])(
    "with both githubAuthId and gitAuthId, stays gated until the %s block has signed in too",
    (_prop, outputs, unmet) => {
      const { result } = renderWithOutputs(
        { command: "gh repo list && glab repo list", githubAuthId: "gh", gitAuthId: "gl" },
        outputs,
      )
      expect(result.current.exec.unmetGitHubAuthDependency).toEqual({ blockId: unmet })
    },
  )

  it("with both githubAuthId and gitAuthId, is not gated once both blocks have signed in", () => {
    const { result } = renderWithOutputs(
      { command: "gh repo list && glab repo list", githubAuthId: "gh", gitAuthId: "gl" },
      { gh: { GITHUB_TOKEN: "fake-gh-token" }, gl: { GITLAB_TOKEN: "fake-gl-token" } },
    )
    expect(result.current.exec.unmetGitHubAuthDependency).toBeNull()
  })

  it("gates a gitAuthId block whose referenced block has no token", () => {
    const { result } = renderWithOutputs(
      { command: "glab repo list", gitAuthId: "git" },
      { git: {} },
    )
    expect(result.current.exec.hasGitHubAuthDependency).toBe(false)
    expect(result.current.exec.unmetGitHubAuthDependency).toEqual({ blockId: "git" })
  })
})

describe("useScriptExecution — simulation", () => {
  const simulating = (scripts: string[]) =>
    function SimulatingProviders({ children }: { children: ReactNode }) {
      return createElement(
        SimulationContext.Provider,
        {
          value: {
            state: {
              enabled: true,
              scenarios: [],
              active: "happy-path",
              answers: { runUnanswered: false, units: [], responses: [], scripts },
            },
            setScenario: () => {},
            revision: 0,
          },
        },
        createElement(Providers, null, children),
      )
    }
  const props: Props = {
    command: "aws sts get-caller-identity",
    awsAuthId: "aws",
    googleAuthId: "gcp",
    githubAuthId: "gh",
    azureAuthId: "az",
  }

  it("needs no sign-in for a block the scenario runs", () => {
    const { result } = renderHook(
      () => useScriptExecution({ componentId: "target", componentType: "check", ...props }),
      { wrapper: simulating(["target"]) },
    )
    expect(result.current.hasAwsAuthDependency).toBe(true)
    expect(result.current.hasGoogleAuthDependency).toBe(true)
    expect(result.current.hasGitHubAuthDependency).toBe(true)
    expect(result.current.hasAzureAuthDependency).toBe(true)
  })

  it("needs no sign-in for a block whose id the scenario spells with _ for -", () => {
    const { result } = renderHook(
      () => useScriptExecution({ componentId: "set-settings", componentType: "check", ...props }),
      { wrapper: simulating(["set_settings"]) },
    )
    expect(result.current.hasAwsAuthDependency).toBe(true)
  })

  it("still needs its sign-ins for a block the scenario doesn't answer", () => {
    const { result } = renderHook(
      () => useScriptExecution({ componentId: "target", componentType: "check", ...props }),
      { wrapper: simulating(["other"]) },
    )
    expect(result.current.unmetAwsAuthDependency).toEqual({ blockId: "aws" })
    expect(result.current.hasGoogleAuthDependency).toBe(false)
    expect(result.current.hasGitHubAuthDependency).toBe(false)
    expect(result.current.hasAzureAuthDependency).toBe(false)
  })
})

describe("useScriptExecution — execute", () => {
  it("sends blank AWS_SESSION_TOKEN and CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE rather than dropping them", () => {
    // Both blanks overwrite values another auth block may have left in the
    // session env. Dropping them would run this script with that block's
    // session token or gcloud credential.
    const { result } = renderWithOutputs(
      { command: "deploy", awsAuthId: "aws", googleAuthId: "gcp" },
      {
        aws: {
          AWS_ACCESS_KEY_ID: "AKIA",
          AWS_SECRET_ACCESS_KEY: "secret",
          AWS_REGION: "us-east-1",
        },
        gcp: {
          CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "",
          CLOUDSDK_CORE_PROJECT: "proj",
          __AUTHENTICATED: "true",
        },
      },
    )

    act(() => result.current.exec.execute())

    expect(testApi.invoke).toHaveBeenCalledWith(
      "exec:run",
      expect.objectContaining({
        executableId: "exec-target",
        envVarsOverride: expect.objectContaining({
          AWS_ACCESS_KEY_ID: "AKIA",
          AWS_SECRET_ACCESS_KEY: "secret",
          AWS_SESSION_TOKEN: "",
          CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "",
          CLOUDSDK_CORE_PROJECT: "proj",
        }),
      }),
    )
  })

  it("passes the vars of both githubAuthId and gitAuthId blocks", () => {
    const { result } = renderWithOutputs(
      { command: "gh repo list && glab repo list", githubAuthId: "gh", gitAuthId: "gl" },
      {
        gh: { GITHUB_TOKEN: "fake-gh-token", GITHUB_USER: "octocat" },
        gl: { GITLAB_TOKEN: "fake-gl-token", GITLAB_USER: "tanuki" },
      },
    )

    act(() => result.current.exec.execute())

    expect(testApi.invoke).toHaveBeenCalledWith(
      "exec:run",
      expect.objectContaining({
        envVarsOverride: expect.objectContaining({
          GITHUB_TOKEN: "fake-gh-token",
          GITHUB_USER: "octocat",
          GITLAB_TOKEN: "fake-gl-token",
          GITLAB_USER: "tanuki",
        }),
      }),
    )
  })

  it("passes the gitAuthId block's GitHub vars where the githubAuthId block sets them too", () => {
    const { result } = renderWithOutputs(
      { command: "gh repo list", githubAuthId: "old", gitAuthId: "new" },
      {
        old: { GITHUB_TOKEN: "fake-old-token", GITHUB_USER: "old-user" },
        new: { GITHUB_TOKEN: "fake-new-token", GITHUB_USER: "new-user" },
      },
    )

    act(() => result.current.exec.execute())

    expect(testApi.invoke).toHaveBeenCalledWith(
      "exec:run",
      expect.objectContaining({
        envVarsOverride: expect.objectContaining({
          GITHUB_TOKEN: "fake-new-token",
          GITHUB_USER: "new-user",
        }),
      }),
    )
  })

  it("passes the real value of a credential the referenced block marked sensitive", () => {
    const { result } = renderWithOutputs(
      { command: "aws sts get-caller-identity", awsAuthId: "mint" },
      { mint: { AWS_ACCESS_KEY_ID: "AKIA", AWS_SECRET_ACCESS_KEY: sensitiveOutput("topsecret") } },
    )

    act(() => result.current.exec.execute())

    expect(testApi.invoke).toHaveBeenCalledWith(
      "exec:run",
      expect.objectContaining({
        envVarsOverride: expect.objectContaining({
          AWS_ACCESS_KEY_ID: "AKIA",
          AWS_SECRET_ACCESS_KEY: "topsecret",
        }),
      }),
    )
  })
})

describe("useScriptExecution — template dependencies", () => {
  it("lists the inputs the script reads and waits for their values", () => {
    const { result } = renderScriptExecution({
      command: "deploy {{ .inputs.env }} {{ .inputs.region }}",
      inputsId: "cfg",
    })
    expect(result.current.exec.inputDependencies).toEqual(["env", "region"])
    expect(result.current.exec.unmetInputDependencies).toEqual(["env", "region"])

    act(() =>
      result.current.runbook.registerInputs("cfg", { env: "prod", region: "" }, { variables: [] }),
    )
    expect(result.current.exec.unmetInputDependencies).toEqual(["region"])
    expect(result.current.exec.hasAllInputDependencies).toBe(false)
  })

  it("names the outputs it waits for", () => {
    const { result } = renderWithOutputs(
      { command: "echo {{ .outputs.a.x }} {{ .outputs.a.y }}" },
      { a: { x: "1" } },
    )
    expect(result.current.exec.unmetOutputDependencies).toEqual([
      { blockId: "a", outputNames: ["y"] },
    ])
  })

  it("waits only for the block to run when the script guards an output with hasKey", () => {
    const command = '{{ if hasKey .outputs.a "org" }}--org {{ .outputs.a.org }}{{ end }}'
    const { result } = renderScriptExecution({ command })
    expect(result.current.exec.unmetOutputDependencies).toEqual([{ blockId: "a", outputNames: [] }])

    act(() => result.current.runbook.registerOutputs("a", { other: "1" }))
    expect(result.current.exec.hasAllOutputDependencies).toBe(true)
  })
})

describe("useScriptExecution — outputs", () => {
  it("keeps a sensitive output wrapped, for display and for downstream blocks", async () => {
    const runs = holdRuns()
    const { result } = renderScriptExecution({ command: "mint-token" })

    act(() => result.current.exec.execute())
    await runs.finish("success", 0, {
      TOKEN: { value: "x", sensitive: true },
      user: { value: "u", sensitive: false },
    })

    // ViewOutputs gets the wrapped value, so it masks it
    const shown = result.current.exec.outputs ?? {}
    expect(isSensitiveOutput(shown.TOKEN!)).toBe(true)
    expect(shown.user).toBe("u")
    // Downstream blocks get the same, and read the real value through revealOutput
    const registered = result.current.runbook.blockOutputs.target?.values ?? {}
    expect(isSensitiveOutput(registered.TOKEN!)).toBe(true)
    expect(revealOutputs(registered)).toEqual({ TOKEN: "x", user: "u" })
  })

  it("publishes a finished run's outputs in the render that shows it succeeded", async () => {
    const runs = holdRuns()
    // What downstream blocks read in each render where the block shows success.
    // An empty map there leaves them "Waiting for outputs" from a block that
    // shows success and lists those outputs.
    const publishedOnSuccess: unknown[] = []
    const { result } = renderHook(
      () => {
        const exec = useScriptExecution({
          componentId: "target",
          componentType: "command",
          command: "create-accounts",
        })
        const runbook = useRunbookContext()
        if (exec.status === "success") publishedOnSuccess.push(runbook.blockOutputs.target?.values)
        return { exec, runbook }
      },
      { wrapper: Providers },
    )

    act(() => result.current.exec.execute())
    await runs.finish("success", 0, { AccountId: { value: "1", sensitive: false } })

    expect(result.current.exec.outputs).toEqual({ AccountId: "1" })
    expect(publishedOnSuccess.length).toBeGreaterThan(0)
    for (const published of publishedOnSuccess) {
      expect(published).toEqual({ AccountId: "1" })
    }
  })

  it("withdraws its outputs when a later run finishes without any", async () => {
    const runs = holdRuns()
    const { result } = renderScriptExecution({ command: "create-accounts" })
    act(() => result.current.exec.execute())
    await runs.finish("success", 0, { AccountId: { value: "1", sensitive: false } })
    expect(result.current.runbook.blockOutputs.target?.values).toEqual({ AccountId: "1" })

    act(() => result.current.exec.execute())
    await runs.finish("fail", 1)

    expect(result.current.runbook.blockOutputs.target?.values).toEqual({})
  })

  it("keeps its outputs when a later run is stopped", async () => {
    const runs = holdRuns()
    const { result } = renderScriptExecution({ command: "create-accounts" })
    act(() => result.current.exec.execute())
    await runs.finish("success", 0, { AccountId: { value: "1", sensitive: false } })

    act(() => result.current.exec.execute())
    await runs.stop()

    expect(result.current.runbook.blockOutputs.target?.values).toEqual({ AccountId: "1" })
  })
})

describe("useScriptExecution — template render", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })
  }

  it("renders once, 300ms after the last input change", async () => {
    const { result } = renderScriptExecution({
      command: "echo {{ .inputs.name }}",
      inputsId: "cfg",
    })

    act(() => result.current.runbook.registerInputs("cfg", { name: "w" }, { variables: [] }))
    await advance(200)
    act(() => result.current.runbook.registerInputs("cfg", { name: "wo" }, { variables: [] }))
    await advance(299)
    expect(renderCalls()).toHaveLength(0)

    await advance(1)
    expect(renderCalls()).toHaveLength(1)
    expect(result.current.exec.sourceCode).toBe("echo wo")
  })

  it("does not render while an output dependency is missing", async () => {
    const { result } = renderScriptExecution({ command: "echo {{ .outputs.a.x }}" })

    await advance(1000)
    expect(renderCalls()).toHaveLength(0)
    expect(result.current.exec.hasAllOutputDependencies).toBe(false)
    expect(result.current.exec.sourceCode).toBe("echo {{ .outputs.a.x }}")
  })

  it("renders again when an output disappears and comes back with the same value", async () => {
    // A re-run of block A that fails without outputs registers {} for A, which
    // replaces its earlier values. When A succeeds again with the same value,
    // the render key matches the one from before, so the hook must not treat
    // it as already rendered: the display was cleared in between.
    const { result } = renderScriptExecution({ command: "echo {{ .outputs.a.x }}" })

    act(() => result.current.runbook.registerOutputs("a", { x: "foo" }))
    await advance(300)
    expect(result.current.exec.sourceCode).toBe("echo foo")

    act(() => result.current.runbook.registerOutputs("a", {}))
    await advance(300)
    expect(result.current.exec.hasAllOutputDependencies).toBe(false)
    expect(result.current.exec.sourceCode).toBe("echo {{ .outputs.a.x }}")

    act(() => result.current.runbook.registerOutputs("a", { x: "foo" }))
    await advance(300)
    expect(result.current.exec.hasAllOutputDependencies).toBe(true)
    expect(result.current.exec.sourceCode).toBe("echo foo")
  })

  it("shows a sensitive output as <redacted> in the rendered script, but runs with its real value", async () => {
    const { result } = renderScriptExecution({
      command: 'curl -H "Authorization: {{ .outputs.a.token }}" {{ .outputs.a.url }}',
    })

    act(() =>
      result.current.runbook.registerOutputs("a", {
        token: sensitiveOutput("s3cr3t"),
        url: "https://x",
      }),
    )
    await advance(300)

    // The script view is only shown, so its render never gets the secret
    expect(result.current.exec.sourceCode).toBe('curl -H "Authorization: <redacted>" https://x')
    expect(JSON.stringify(renderCalls())).not.toContain("s3cr3t")

    // execute() renders the script again in the main process, with the real value
    act(() => result.current.exec.execute())
    expect(testApi.invoke).toHaveBeenCalledWith(
      "exec:run",
      expect.objectContaining({
        templateVarValues: { inputs: {}, outputs: { a: { token: "s3cr3t", url: "https://x" } } },
      }),
    )
  })

  // The script view renders `<redacted>`, which a template that parses the
  // value can't handle, as boilerplate's fromJson fails on it. The error says
  // why, since the run renders the real value and succeeds.
  describe("when the script view render fails", () => {
    const FROM_JSON_ERROR =
      'template: script.sh:1:26: executing "script.sh" at <.outputs.a.creds>: nil data; no entry for key "user"'
    beforeEach(() => {
      testApi.handle("boilerplate:render-inline", () => {
        throw new Error(FROM_JSON_ERROR)
      })
    })

    it("explains it when the script uses a sensitive output", async () => {
      const { result } = renderScriptExecution({
        command: "echo user={{ (fromJson .outputs.a.creds).user }}",
      })

      act(() =>
        result.current.runbook.registerOutputs("a", { creds: sensitiveOutput('{"user":"bob"}') }),
      )
      await advance(300)

      expect(result.current.exec.renderError).toEqual({
        message: FROM_JSON_ERROR,
        details: SENSITIVE_DISPLAY_RENDER_NOTE,
      })
    })

    it("keeps the usual details when it does not", async () => {
      const { result } = renderScriptExecution({
        command: "echo user={{ (fromJson .outputs.a.creds).user }}",
      })

      act(() => result.current.runbook.registerOutputs("a", { creds: '{"user":"bob"}' }))
      await advance(300)

      expect(result.current.exec.renderError).toEqual({
        message: FROM_JSON_ERROR,
        details: "Failed to render script with variables",
      })
    })
  })

  // An empty value reveals nothing, and the script view's `{{ if }}` then takes the same branch as the run
  it("renders an empty sensitive output as empty in the script view", async () => {
    const { result } = renderScriptExecution({ command: "echo [{{ .outputs.a.token }}]" })

    act(() => result.current.runbook.registerOutputs("a", { token: sensitiveOutput("") }))
    await advance(300)

    expect(result.current.exec.sourceCode).toBe("echo []")
  })

  it("renders the new command when the command changes but the values do not", async () => {
    const { result, rerender } = renderScriptExecution({ command: "echo {{ .outputs.a.x }}" })

    act(() => result.current.runbook.registerOutputs("a", { x: "foo" }))
    await advance(300)
    expect(result.current.exec.sourceCode).toBe("echo foo")

    rerender({ command: "ls {{ .outputs.a.x }}" })
    await advance(300)
    expect(result.current.exec.sourceCode).toBe("ls foo")
  })
})
