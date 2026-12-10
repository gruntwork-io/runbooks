import { describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import YAML from "yaml"
import { numberDeclared, numberMatching, sourceOf, textDeclared } from "./declared.ts"
import config from "./playwright.config.ts"

const spec = (name: string) => `e2e/${name}.spec.ts`
const FIXTURES = "e2e/fixtures.ts"
const WIDTH = "packages/app-renderer/src/files/width.ts"
const APP_CSS = "packages/app-renderer/src/app.css"
const ADMONITION_VIEW = "blocks/admonition/View.tsx"
const SYSTEM = "packages/app-main/src/system"

const holds = (source: string, needle: string) =>
  expect({ needle, held: source.includes(needle) }).toEqual({ needle, held: true })

const EXPECT_TIMEOUT_MS = config.expect?.timeout ?? 5_000
const TAILWIND_SPACING_PX = 4
const REM_PX = 16

describe("the window's numbers the specs copy", () => {
  it("dragBy's drag threshold is the window's", () => {
    expect(numberDeclared(FIXTURES, "DRAG_THRESHOLD")).toBe(numberDeclared(WIDTH, "DRAG_THRESHOLD"))
  })

  it("the wide window reaches the theme's lg breakpoint, where the Files panel stands beside the runbook, and the title bar spec resizes to it", () => {
    const lg = numberMatching("packages/ui/src/theme.css", /--breakpoint-lg:\s*(\d+)px/)
    expect(
      numberMatching(FIXTURES, /^export const WIDE_WINDOW = \{ width: (\d+), height: \d+ \}$/),
    ).toBeGreaterThanOrEqual(lg)
    expect(numberDeclared(spec("title-bar"), "LG_BREAKPOINT")).toBe(lg)
  })

  it("the Files panel specs' divider stripe and least widths, and the arrow key's step, are the window's", () => {
    const stripe = numberMatching(
      APP_CSS,
      /\.files-divider::before \{\s*@apply [^;]*?\bw-([\d.]+)[\s;]/,
    )
    expect(numberDeclared(spec("files-panel"), "DIVIDER_STRIPE_PX")).toBe(
      stripe * TAILWIND_SPACING_PX,
    )
    const panel = numberMatching(
      APP_CSS,
      /> \.files-panel \{\s*@apply flex;\s*min-width: ([\d.]+)rem;/,
    )
    expect(
      numberMatching(
        spec("files-panel"),
        /expect\(panel\.width\)\.toBeGreaterThanOrEqual\((\d+)\)/,
      ),
    ).toBe(panel * REM_PX)
    expect(
      numberMatching(spec("resize-runbook"), /await expect\.poll\(width\)\.toBe\((\d+)\)/),
    ).toBe(numberDeclared(WIDTH, "MIN_RUNBOOK_WIDTH"))
    expect(numberDeclared(spec("resize-runbook"), "KEY_STEP_PX")).toBe(
      numberDeclared(WIDTH, "KEY_STEP"),
    )
  })

  it("the files that colour slowly are as long as a card colours", () => {
    expect(numberDeclared(spec("files-panel"), "SLOW_FILE_CHARS")).toBe(
      numberDeclared("packages/app-renderer/src/files/syntax.tsx", "MAX_COLOURED_CHARS"),
    )
  })
})

describe("the waits and paths the specs copy from the app", () => {
  it("a confirmed note's wait outlasts its hide delay and fade by half a second", () => {
    const hides = numberDeclared(ADMONITION_VIEW, "BEFORE_FADE_MS")
    const fades = numberDeclared(ADMONITION_VIEW, "FADE_MS")
    expect(numberDeclared(spec("admonition"), "AFTER_FADE_MS")).toBeGreaterThanOrEqual(
      hides + fades + 500,
    )
  })

  it("a closed note's fade is waited for inside the delay of a confirmed one, or the test cannot tell them apart", () => {
    expect(numberDeclared(spec("admonition"), "CLOSES_WITHIN_MS")).toBeLessThan(
      numberDeclared(ADMONITION_VIEW, "BEFORE_FADE_MS"),
    )
  })

  it("the first draw's wait outlasts the window's theme wait and expect's own, and leaves the test half its time", () => {
    const draw = numberMatching(FIXTURES, /^export const FIRST_DRAW = \{ timeout: ([\d_]+) \}$/)
    const themeWait = numberDeclared(
      "packages/app-renderer/src/main.tsx",
      "FIRST_THEME_WAIT_MILLIS",
    )
    expect(draw).toBeGreaterThan(themeWait + EXPECT_TIMEOUT_MS)
    expect(draw).toBeLessThanOrEqual((config.timeout ?? 0) / 2)
  })

  it("the wait after a read of the OS trust store spans both the read's timeouts, the stop grace and expect's own", () => {
    const coldRead = numberDeclared(
      "packages/core/src/domain/tls/system-ca.ts",
      "COLD_READ_TIMEOUT_MS",
    )
    const stopGrace = numberDeclared(
      "packages/platform-node/src/layers/ChildProcessSpawner.ts",
      "STOP_GRACE_MS",
    )
    expect(numberDeclared(spec("git-auth"), "AFTER_STORE_READ")).toBeGreaterThanOrEqual(
      2 * coldRead + stopGrace + EXPECT_TIMEOUT_MS,
    )
  })

  it("the wait for a pull request's summary spans several polls", () => {
    const polls = numberDeclared("blocks/git-pull-request/useLookup.ts", "POLL_MILLIS")
    expect(numberDeclared(spec("git-pull-request"), "POLLED")).toBeGreaterThanOrEqual(5 * polls)
  })

  it("the watch for an update check outlasts the first one's delay", () => {
    expect(numberDeclared(spec("system"), "UPDATE_CHECK_WINDOW_MS")).toBeGreaterThan(
      numberDeclared(`${SYSTEM}/updater.ts`, "UPDATE_CHECK_DELAY_MS"),
    )
  })

  it("the profile that prints too much prints more than a read of PATH takes", () => {
    expect(numberDeclared(spec("system"), "LOUD_PROFILE_BYTES")).toBeGreaterThan(
      numberDeclared(`${SYSTEM}/shellEnvironment.ts`, "SHELL_OUTPUT_CAP_BYTES"),
    )
  })

  it("the launcher the system spec looks for is where the app installs it, and where the docs say", () => {
    const installer = `${SYSTEM}/cliInstall.ts`
    const name = sourceOf(installer).match(
      /UNIX_LAUNCHER_PATH = path\.posix\.join\(UNIX_LAUNCHER_DIR, "([^"]+)"\)/,
    )?.[1]
    const launcher = textDeclared(spec("system"), "UNIX_LAUNCHER_PATH")
    expect(launcher).toBe(`${textDeclared(installer, "UNIX_LAUNCHER_DIR")}/${name}`)
    holds(sourceOf("docs/src/content/docs/intro/installation.mdx"), `\`${launcher}\``)
  })
})

describe("the logins and fixtures the specs copy", () => {
  const AZURE = "blocks/azure-auth/fake.ts"

  const loginOf = (file: string, token: string): string => {
    const source = sourceOf(file)
    const from = source.indexOf(`token: ${JSON.stringify(token)}`)
    if (from < 0) throw new Error(`${file} has no login with the token ${token}.`)
    const next = source.indexOf("token:", from + 1)
    return source.slice(from, next < 0 ? undefined : next)
  }

  it("the AWS spec's keys are the fake's static key and role session, each with its access key id", () => {
    const aws = spec("aws-auth")
    const fake = "blocks/aws-auth/fake.ts"
    expect(loginOf(fake, textDeclared(aws, "SECRET"))).toContain(
      `accessKeyId: ${JSON.stringify(textDeclared(aws, "KEY_ID"))}`,
    )
    expect(loginOf(fake, textDeclared(aws, "ROLE_SESSION"))).toContain(
      `accessKeyId: ${JSON.stringify(textDeclared(aws, "ROLE_KEY_ID"))}`,
    )
  })

  it("the Azure spec's tenants, subscriptions, service principal and CI app are the fake's", () => {
    for (const name of [
      "CONTOSO",
      "FABRIKAM",
      "MANAGEMENT",
      "WORKLOAD",
      "FABRIKAM_PROD",
      "CLIENT_ID",
      "SECRET",
      "CI_CLIENT_ID",
      "FEDERATED_TOKEN",
    ])
      expect({ name, value: textDeclared(spec("azure-auth"), name) }).toEqual({
        name,
        value: textDeclared(AZURE, name),
      })
  })

  it("the Azure spec's tenant names join the display name and domain the fake gives each tenant", () => {
    const fake = sourceOf(AZURE)
    for (const [id, name] of [
      ["CONTOSO", "CONTOSO_NAME"],
      ["FABRIKAM", "FABRIKAM_NAME"],
    ] as const) {
      const [display, domain] = textDeclared(spec("azure-auth"), name).split(" · ")
      holds(fake, `id: ${id}, name: ${JSON.stringify(display)}, domain: ${JSON.stringify(domain)}`)
    }
  })

  it("the Google spec's key is the fake's service account key of fake-project-prod", () => {
    expect(loginOf("blocks/google-auth/fake.ts", textDeclared(spec("google-auth"), "KEY"))).toMatch(
      /principal: "[^"]*@fake-project-prod\./,
    )
  })

  it("the Azure secret is the one the earlier-run and chapter specs give the environment", () => {
    const secret = textDeclared(AZURE, "SECRET")
    for (const file of ["earlier-run", "chapter"])
      expect({ file, secret: textDeclared(spec(file), "CI_ARM_CLIENT_SECRET") }).toEqual({
        file,
        secret,
      })
  })

  it("the chapter spec's environment is the variables of the sign-in fixture's signed in case", () => {
    const { tests } = YAML.parse(sourceOf("blocks/chapter/testdata/sign-in/runbook_test.yml")) as {
      tests: ReadonlyArray<{ name: string; env: Record<string, string> }>
    }
    const env = tests.find((each) => each.name === "signed in")?.env ?? {}
    expect(Object.keys(env).length).toBeGreaterThan(0)
    const chapter = sourceOf(spec("chapter"))
    for (const [key, value] of Object.entries(env))
      holds(chapter, `${key}: ${JSON.stringify(value)}`)
  })

  it("the git-auth spec's tokens are the ones the detect runbook spells in two pieces, and none is whole in it", () => {
    const runbook = sourceOf("blocks/git-auth/testdata/detect/runbook.mdx")
    const joined = runbook.replaceAll('""', "")
    for (const name of ["GITHUB_TOKEN", "GITLAB_TOKEN", "MINTED_TOKEN"]) {
      const token = textDeclared(spec("git-auth"), name)
      expect({ name, whole: runbook.includes(token), joined: joined.includes(token) }).toEqual({
        name,
        whole: false,
        joined: true,
      })
    }
  })
})

describe("what the specs share is written once", () => {
  const SHARED: ReadonlyArray<readonly [string, RegExp]> = [
    ["the key that lets Linux save a session", /RUNBOOKS_TEST_INSECURE_SESSION_KEY/],
    ["the stub of the OS's open dialog", /showOpenDialog/],
    ["the record of what the page's policy refuses", /(?:function|const) watchPolicy\b/],
    ["the Files panel's text on screen", /(?:function|const) panelText\b/],
    [
      "the files named under the session folders",
      /(?:function|const) (?:filesNamed|writtenNamed)\b/,
    ],
    ["the card of who a block signed in as", /(?:function|const) cardOf\b/],
  ]

  it.each(SHARED)("%s", (_what, pattern) => {
    const dir = import.meta.dirname
    const holding = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => pattern.test(fs.readFileSync(path.join(dir, file), "utf8")))
    expect(holding).toEqual(["fixtures.ts"])
  })
})
