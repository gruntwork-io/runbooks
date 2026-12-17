import { describe, expect, it } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { type Argument, type CallExpression, type Expression, parseSync, Visitor } from "oxc-parser"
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

interface Named {
  readonly type: string
  readonly name?: unknown
  readonly value?: unknown
}

const nameOf = (node: Named | null | undefined): string | undefined => {
  if (node === null || node === undefined) return undefined
  if (node.type === "Identifier") return typeof node.name === "string" ? node.name : undefined
  return node.type === "Literal" && typeof node.value === "string" ? node.value : undefined
}

const calledName = ({ callee }: CallExpression) =>
  callee.type === "MemberExpression" ? nameOf(callee.property) : nameOf(callee)

const receiverOf = ({ callee }: CallExpression): Expression | undefined =>
  callee.type === "MemberExpression" && callee.object.type !== "Super" ? callee.object : undefined

const isText = (node: Named | null | undefined, text: string) =>
  node?.type === "Literal" && node.value === text

const hasOption = (node: Argument | undefined, key: string, value?: true) =>
  node?.type === "ObjectExpression" &&
  node.properties.some(
    (property) =>
      property.type === "Property" &&
      nameOf(property.key) === key &&
      (value === undefined ||
        (property.value.type === "Literal" && property.value.value === value)),
  )

const SHARED_HELPERS = ["watchPolicy", "panelText", "filesNamed", "writtenNamed", "cardOf"] as const

type SharedHelper = (typeof SHARED_HELPERS)[number]

const helpersWrittenIn = (file: string, source: string): SharedHelper[] => {
  const parsed = parseSync(file, source, { preserveParens: false })
  const problem = parsed.errors[0]
  if (problem) throw new Error(`${file} does not parse: ${problem.message}`)
  const calls: CallExpression[] = []
  const bound = new Map<string, Expression[]>()
  new Visitor({
    CallExpression(call) {
      calls.push(call)
    },
    VariableDeclarator(declarator) {
      if (declarator.id.type === "Identifier" && declarator.init)
        bound.set(declarator.id.name, [...(bound.get(declarator.id.name) ?? []), declarator.init])
    },
  }).visit(parsed.program)

  const unwrapped = (node: Expression | undefined): Expression | undefined => {
    let at = node
    while (
      at?.type === "TSAsExpression" ||
      at?.type === "TSNonNullExpression" ||
      at?.type === "TSSatisfiesExpression" ||
      at?.type === "AwaitExpression"
    )
      at = at.type === "AwaitExpression" ? at.argument : at.expression
    return at
  }
  const callsWithin = (name: string, outer: Argument) =>
    calls.filter(
      (call) => calledName(call) === name && call.start >= outer.start && call.end <= outer.end,
    )
  const listsRecursively = (node: Expression | undefined, seen = new Set<string>()): boolean => {
    const at = unwrapped(node)
    if (at?.type === "Identifier" && !seen.has(at.name))
      return (bound.get(at.name) ?? []).some((init) =>
        listsRecursively(init, new Set([...seen, at.name])),
      )
    return (
      at?.type === "CallExpression" &&
      calledName(at) === "readdirSync" &&
      at.arguments.some((argument) => hasOption(argument, "recursive"))
    )
  }

  const found: SharedHelper[] = []
  for (const call of calls) {
    const [first] = call.arguments
    const name = calledName(call)
    const receiver = unwrapped(receiverOf(call))
    if (name === "addEventListener" && isText(first, "securitypolicyviolation"))
      found.push("watchPolicy")
    if (name === "getByLabel" && isText(first, "Signed in as")) found.push("cardOf")
    if (name === "filter" && first !== undefined) {
      if (
        receiver?.type === "CallExpression" &&
        calledName(receiver) === "getByText" &&
        hasOption(first, "visible", true)
      )
        found.push("panelText")
      if (listsRecursively(receiver) && callsWithin("basename", first).length > 0)
        found.push("filesNamed")
    }
    if (
      name === "startsWith" &&
      first !== undefined &&
      callsWithin("join", first).some((join) =>
        ["v1", "sessions", "dirs"].every((text, at) => isText(join.arguments[at], text)),
      )
    )
      found.push("writtenNamed")
  }
  return found
}

describe("the shared helpers' bodies", () => {
  const COPIES: ReadonlyArray<readonly [SharedHelper, string]> = [
    [
      "filesNamed",
      `const made = fs
        .readdirSync(userDataDir, { recursive: true, encoding: "utf8" })
        .filter((file) => path.basename(file) === "made-by-setup.txt")`,
    ],
    [
      "filesNamed",
      `const find = (dir: string, name: string) =>
        fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => path.basename(f) === name)`,
    ],
    [
      "filesNamed",
      `const all = fs.readdirSync(dir, { recursive: true, encoding: "utf8" })
      const made = all.filter((file) => basename(file) === "made")`,
    ],
    [
      "filesNamed",
      `const made = (await readdirSync(dir, { encoding: "utf8", recursive: true }) as string[]).filter(
        (file) => path.basename(file) === "made",
      )`,
    ],
    [
      "cardOf",
      `const signedInAs = (p: Page, id: string) =>
        p.locator(\`#runbook-block-\${id}\`).getByLabel("Signed in as").locator("dt, dd")`,
    ],
    [
      "panelText",
      `const shown = (p: Page, text: string) => p.getByText(text, { exact: true }).filter({ visible: true })`,
    ],
    [
      "watchPolicy",
      `async function refusals(page: Page) {
        await page.evaluate(() => {
          document.addEventListener("securitypolicyviolation", (event) => seen.push(event.blockedURI))
        })
      }`,
    ],
    [
      "writtenNamed",
      `const inSession = (files: string[]) =>
        files.filter((file) => file.startsWith(path.join("v1", "sessions", "dirs") + path.sep))`,
    ],
  ]

  it.each(COPIES)("finds %s written out under another name: %s", (helper, source) => {
    expect(helpersWrittenIn("a.spec.ts", source)).toEqual([helper])
  })

  it("finds none in what only looks like them", () => {
    for (const source of [
      "const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())",
      'const names = fs.readdirSync(dir).filter((file) => path.basename(file) === "x")',
      'const files = fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((file) => fs.lstatSync(file).isFile())',
      'const objects = list(dir).filter((file) => path.basename(file) === "x")',
      'const inner = page.getByTestId("a").filter({ visible: true })',
      'const text = page.getByText("a", { exact: true })',
      'const run = `document.addEventListener("securitypolicyviolation", (event) => seen.push(event))`',
      'const card = page.getByLabel("Signed in")',
      'const db = path.join(userDataDir, "v1", "sessions", "db", "sessions.db")',
      'files.filter((file) => file.startsWith("v1"))',
    ])
      expect(helpersWrittenIn("a.spec.ts", source), source).toEqual([])
  })

  const files = fs
    .readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(?:ts|mjs)$/.test(file) && !file.endsWith(".test.ts"))
    .filter((file) => !file.startsWith("test-results"))

  it("is read from the specs and the fixtures", () => {
    expect(files).toContain("fixtures.ts")
    expect(files).toContain("command.spec.ts")
  })

  it.each([...SHARED_HELPERS])(
    "%s is written in e2e/fixtures.ts once, and in no other file",
    (helper) => {
      const written = Object.fromEntries(
        files
          .map((file) => [
            file,
            helpersWrittenIn(
              file,
              fs.readFileSync(path.join(import.meta.dirname, file), "utf8"),
            ).filter((each) => each === helper).length,
          ])
          .filter(([, count]) => count !== 0),
      )
      expect(written).toEqual({ "fixtures.ts": 1 })
    },
  )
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
