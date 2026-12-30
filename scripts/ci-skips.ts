export interface Skip {
  readonly file: string
  /** The title of the test, or of a `describe` around it. */
  readonly title: string
  readonly why: string
}

const ON_WINDOWS = "It needs Windows: Windows CLI Tests runs it."
const ON_A_MAC = "It needs a Mac, and no job has one."
const PINNED = "It needs the pinned plugins: Plugin Binaries runs it."
const FOLDS =
  "It needs a disk that takes two spellings for one file, as a Mac's does, and no job has one."

/** Each test that CI's Linux jobs skip. A skip with no line here fails the run, as does a line whose test runs. */
export const SKIPPED_ON_LINUX: ReadonlyArray<Skip> = [
  {
    file: "packages/app-main/src/system/windowsPath.test.ts",
    title: "editWindowsPath on the registry",
    why: ON_WINDOWS,
  },
  {
    file: "packages/cli/src/windowsPrograms.test.ts",
    title: "a bash.exe in the folder a program starts in",
    why: ON_WINDOWS,
  },
  {
    file: "packages/cli/src/windowsPrograms.test.ts",
    title: "a pwsh script",
    why: ON_WINDOWS,
  },
  {
    file: "packages/cli/src/windowsPrograms.test.ts",
    title: "the bash on PATH",
    why: ON_WINDOWS,
  },
  {
    file: "e2e/command.spec.ts",
    title:
      "runs a script under the bash on PATH on Windows, not a bash.exe in the folder it runs in",
    why: ON_WINDOWS,
  },
  ...["light", "dark", "system"].map((theme) => ({
    file: "e2e/menu-commands.spec.ts",
    title: `Preferences… puts the focus on the ${theme} theme, in view at 1024x600`,
    why: ON_A_MAC,
  })),
  {
    file: "e2e/window-state.spec.ts",
    title: "saves a later size after opening maximized with an earlier one that filled the screen",
    why: `${ON_A_MAC} Run it there when windowPlace.ts changes.`,
  },
  {
    file: "packages/app-main/src/system/cliInstall.test.ts",
    title: "survives osascript's do shell script with a hostile staging path",
    why: ON_A_MAC,
  },
  {
    file: "packages/platform-node/src/integration/domain/git/ownRepository.test.ts",
    title: "a clone typed under /System/Volumes/Data",
    why: ON_A_MAC,
  },
  {
    file: "scripts/plugins/fakes.test.ts",
    title: "what a block copies from its plugin",
    why: PINNED,
  },
  {
    file: "scripts/plugins/fakes.test.ts",
    title: "the names a block says its sign-in needs from another block",
    why: PINNED,
  },
  {
    file: "packages/platform-node/src/layers/NodeFileSystem.test.ts",
    title: "on disk: names that fold",
    why: FOLDS,
  },
  {
    file: "packages/platform-node/src/path-validation.test.ts",
    title: "matches a differently-cased spelling of the container",
    why: FOLDS,
  },
  {
    file: "blocks/command/cli.test.ts",
    title: "runs a read-only script file whose `path` differs in case from its name on disk",
    why: FOLDS,
  },
  {
    file: "packages/platform-node/src/integration/domain/git/ownRepository.test.ts",
    title: "a clone typed in another letter case",
    why: FOLDS,
  },
  {
    file: "packages/core/src/engine/signInOrders.test.ts",
    title: "a sign-in in the orders that `just sign-in-orders` asks for",
    why: "It takes minutes, or goes one way that a failure printed: a person runs it by hand.",
  },
]

export interface Ran {
  readonly file: string
  /** The titles around the test, then its own. */
  readonly titles: ReadonlyArray<string>
  readonly skipped: boolean
}

export const skipProblems = (
  ran: ReadonlyArray<Ran>,
  listed: ReadonlyArray<Skip>,
): ReadonlyArray<string> =>
  ran.flatMap(({ file, titles, skipped }) => {
    const named = listed.some((skip) => skip.file === file && titles.includes(skip.title))
    if (skipped === named) return []
    const test = `${file}: ${titles.join(" > ")}`
    return [
      skipped
        ? `Skipped, and scripts/ci-skips.ts doesn't say why: ${test}`
        : `It ran, so its line in scripts/ci-skips.ts goes: ${test}`,
    ]
  })
