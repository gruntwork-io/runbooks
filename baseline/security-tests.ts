export interface Guard {
  readonly guard: string
  readonly fix: string
  readonly portsTo: string
  readonly tests: ReadonlyArray<{ readonly file: string; readonly names: ReadonlyArray<string> }>
}

export const SECURITY_TESTS: ReadonlyArray<Guard> = [
  {
    guard:
      "Script environment allowlist: a run gets only the variables a credential block passes; no caller sets PATH, BASH_ENV, LD_PRELOAD or a runbook-managed variable",
    fix: "#376 (f24016c6), #378 (10f63e95)",
    portsTo: "phase 2: the per-run environment builder in packages/core",
    tests: [
      {
        file: "src/domain/exec/executor.test.ts",
        names: [
          "refuses names no auth block passes, before creating or spawning anything",
          "passes every auth block's vars over the session's",
        ],
      },
      {
        file: "src/domain/exec/blockEnv.test.ts",
        names: [
          "refuses a name a shell can't export",
          "refuses the names Runbooks sets for every run",
          "quotes each value so a shell sets it exactly, running nothing",
        ],
      },
      {
        file: "electron/main/ipc/session.test.ts",
        names: ["session:set-env refuses a var an <AwsAuth> block doesn't write, and sets nothing"],
      },
      {
        file: "electron/main/ipc/session-env.test.ts",
        names: [
          "refuses an override that isn't an auth block's, and runs nothing",
          "strips inherited AWS credentials for a runbook with <AwsAuth>, and only for it",
          "does not write a run's block-scoped env overrides into the session",
        ],
      },
    ],
  },
  {
    guard:
      "Path guard: no read, write, clone or served asset reaches outside its root, through `..`, a symlink, percent-encoding or a cycle",
    fix: "#160 (aab30b51), #205 (c97770d7), #207 (d2492366)",
    portsTo:
      "phase 2: the filesystem roots the engine sets, in packages/core, with the containment helpers in packages/platform-node; phase 3: the served-asset tests, in packages/app-main (runbookAssets.test.ts)",
    tests: [
      {
        file: "src/path-validation.test.ts",
        names: [
          "detects Windows-style backslash traversal",
          "returns false for prefix-but-not-parent",
          "rejects a path that escapes via a symlink to an existing outside target",
          "rejects a write through a dangling symlink that points outside",
          "rejects a relative dangling symlink reached through a directory symlink",
          "rejects a dangling symlink whose target has `..` after a directory symlink",
          "rejects an input path with `..` after a directory symlink that points outside",
          "rejects a symlink reached after `..` pops a not-yet-existing segment",
          "rejects an input path whose `..` escapes only once collapsed lexically",
          "fails closed on a symlink cycle",
        ],
      },
      {
        file: "electron/main/ipc/path-guard.test.ts",
        names: [
          "rejects a path in the session that is a symlink to outside it",
          "rejects the working directory's absolute path",
          "rejects a destination reached through a symlink that points outside",
          "rejects a destination outside the working directory",
          "refuses another runbook's host",
          "refuses a symlink that points outside the runbook directory",
          "refuses an outside symlink named with percent-encoding",
          "refuses traversal, including percent-encoded separators",
          "refuses malformed percent-encoding",
          "refuses files in the runbook directory outside assets/",
          "refuses everything when assets/ is a symlink out of the runbook directory",
        ],
      },
    ],
  },
  {
    guard:
      "GitClone git config: a repository's own config (core.fsmonitor and the like) never runs a command in Runbooks' git, and a bare-looking directory is never taken for a repository",
    fix: "#474 (03e804d6)",
    portsTo: "phase 1: the git layer copied into packages/platform-node; phase 4: blocks/git-clone",
    tests: [
      {
        file: "src/domain/git/env.test.ts",
        names: [
          "turns off the settings that let a repository's own config run a command",
          "adds them after config the environment already passes, so they win over it",
          "does not run the command a repository's core.fsmonitor names",
          "does not take a plain directory of repository files for a repository",
        ],
      },
      {
        file: "src/domain/git/local-repo.test.ts",
        names: [
          "refuses a selected directory that looks like a bare repository, before running git there",
          "refuses a subdirectory of a bare-looking directory that git would reach before a .git",
          "refuses a git too old to take config from the environment",
          "refuses a git whose version it can't read",
        ],
      },
    ],
  },
  {
    guard:
      "Git tokens: a token never lands in .git/config, a remote URL or another origin, and a URL or branch name is never taken as a git option",
    fix: "#205 (c97770d7)",
    portsTo: "phase 1: the git layer in packages/platform-node; phase 4: blocks/git-auth",
    tests: [
      {
        file: "src/layers/GitCliClient.test.ts",
        names: [
          "never lets a clone's URL act as a git option",
          "push takes an option-like branch as a refspec and never runs it",
          "clones with the token without writing it into the checkout's origin URL",
          "does not send the token to a push URL on another origin",
          "never hands a rejected token's fallback to the user's credential helper",
          "strips a token embedded in the origin URL from getInfo and getRemoteUrl",
        ],
      },
      {
        file: "src/domain/git/local-repo.test.ts",
        names: ["never returns a token embedded in the remote URL"],
      },
    ],
  },
  {
    guard: "Opening a runbook runs none of its code: MDX is literal only",
    fix: "#206 (db292ec5)",
    portsTo: "phase 1: parseRunbook in packages/core",
    tests: [
      {
        file: "src/remarkLiteralOnly.test.ts",
        names: [
          "rejects anything that runs JavaScript",
          "names the line, prop and block in the error",
        ],
      },
      {
        file: "web/src/components/__tests__/MDXContainer.security.test.tsx",
        names: [
          "MDXContainer — runbook code cannot run on open",
          "rejects %s and never calls the API",
          "still renders literal props, comments and template strings",
        ],
      },
    ],
  },
  {
    guard: "Template values and keys never run a command",
    fix: "#376 (f24016c6)",
    portsTo: "phase 4: blocks/template and blocks/template-inline",
    tests: [
      {
        file: "src/domain/boilerplate/flattenInputs.test.ts",
        names: [
          "strips entries whose key is a template, at any depth",
          "never passes a map key that is still a template to the var file",
        ],
      },
      {
        file: "src/layers/WasmBoilerplate.test.ts",
        names: ["turns the CLI's shell helper off for a var file with a shell call in it"],
      },
    ],
  },
]

export interface Port {
  readonly file: string
  readonly name: string
  readonly why: string
}

export const PORTED_AS: Readonly<Record<string, Port>> = {
  "session:set-env refuses a var an <AwsAuth> block doesn't write, and sets nothing": {
    file: "packages/core/src/credential/plugin.test.ts",
    name: "refuses an env value with a name configure did not declare",
    why: "The new tree has no session:set-env: no window writes a credential block's variables. They come only from the block's provider, and the credential client (packages/core/src/credential/plugin.ts) fails the provider's whole env when it returns a name the plugin did not declare, so nothing is set. The old test's PATH and BASH_ENV from a source are refused, nothing run, by credentials.test.ts's \"refuses names no auth block passes, before creating or spawning anything\", which already stands for executor.test.ts's test of that name.",
  },
  "refuses an override that isn't an auth block's, and runs nothing": {
    file: "packages/core/src/engine/credentials.test.ts",
    name: "refuses names no auth block passes, before creating or spawning anything",
    why: "The new tree has no override a caller passes to a run: variables come only from a credential block's provider. The test gives a run names its sign-in does not declare, and shows the run fail naming them, with nothing started.",
  },
  "strips inherited AWS credentials for a runbook with <AwsAuth>, and only for it": {
    file: "blocks/aws-auth/block.test.ts",
    name: "gives a script none of the person's AWS variables in a runbook with an AwsAuth it doesn't name, and all of them in a runbook with no sign-in block",
    why: "The test runs one script in a runbook with an AwsAuth and in one without, so it holds both halves of the old guarantee: the AWS variables are taken out, and only for a runbook with the block. The names are AwsAuth's envNames, which hold more than the three keys of 0.35.",
  },
  "detects Windows-style backslash traversal": {
    file: "packages/core/src/relative-path.test.ts",
    name: "finds a `..` part anywhere, by either separator",
    why: "#861 (217938c7e) renamed containsPathTraversal to hasUpPart. The old test's one input, foo\\..\\bar, is among this test's five, with the same answer: true.",
  },
  "turns the CLI's shell helper off for a var file with a shell call in it": {
    file: "packages/platform-node/src/layers/WasmBoilerplate.test.ts",
    name: "turns the CLI's shell helper off",
    why: "#918 (fe57055da) gives the CLI every value as data, so a var file no longer carries a shell call verbatim, as the old test's first assertion had it: boilerplateCli.test.ts's \"renders each value as written: at the top level, under outputs, in a list, and as a map's key and value\" runs the real CLI on a `shell` value under outputs and finds no file made. This test keeps the old one's --no-shell assertion, for every render, as it stops a shell call the template itself makes.",
  },
  "refuses a selected directory that looks like a bare repository, before running git there": {
    file: "packages/platform-node/src/integration/domain/git/env.test.ts",
    name: "does not take a plain directory of repository files for a repository",
    why: 'The old local-repo.ts looked for a bare-looking directory itself only for a git older than 2.38, which ignores safe.bareRepository. Runbooks refuses such a git before any other git it runs starts (packages/platform-node/src/layers/GitCliClient.test.ts, "refuses Git %s with the version it found, before any other git runs"), and so before any git looks at a folder GitClone\'s local checkout names (blocks/git-clone/block.test.ts, "refuses a git older than 2.38, or one whose version it can\'t read, before any git looks at the folder"), and the git it runs has gitSpawnEnv\'s safe.bareRepository=explicit, which this test shows refusing the directory with real git.',
  },
  "refuses a subdirectory of a bare-looking directory that git would reach before a .git": {
    file: "packages/platform-node/src/integration/domain/git/env.test.ts",
    name: "does not take a plain directory of repository files above the folder for a repository",
    why: "As for the selected directory itself: Runbooks refuses a git older than 2.38 before any other git it runs starts, and this test shows real git, with gitSpawnEnv's safe.bareRepository=explicit, refusing the bare-looking directory it reaches from a folder below it.",
  },
  "refuses a git too old to take config from the environment": {
    file: "blocks/git-clone/block.test.ts",
    name: "refuses a git older than 2.38, or one whose version it can't read, before any git looks at the folder",
    why: "Every git Runbooks runs needs Git 2.38 (MINIMUM_GIT_VERSION), later than 2.31, the first to take config from the environment (GIT_CONFIG_COUNT). This test refuses Git 2.37.3 and 2.30.0.windows.1 before any git runs in the folder of GitClone's local checkout, the code that opens a folder a person names, and packages/platform-node/src/layers/GitCliClient.test.ts's \"refuses Git %s with the version it found, before any other git runs\" refuses 2.37.9, 2.37.3 and 2.30.0 before any other git the GitClient layer runs.",
  },
  "refuses a git whose version it can't read": {
    file: "blocks/git-clone/block.test.ts",
    name: "refuses a git older than 2.38, or one whose version it can't read, before any git looks at the folder",
    why: "GitClone's local checkout, the code that opens a folder a person names, refuses `git: unknown version` in this test before any git runs in the folder, and packages/platform-node/src/layers/GitCliClient.test.ts's \"refuses a git whose version it can't read, or whose --version fails, with what it said, before any other git runs\" refuses one before any other git the GitClient layer runs.",
  },
  "strips entries whose key is a template, at any depth": {
    file: "packages/platform-node/src/integration/layers/boilerplateCli.test.ts",
    name: "renders each value as written: at the top level, under outputs, in a list, and as a map's key and value",
    why: "The old flattenInputs.ts stripped a template left in a key so the CLI never evaluated it. #918 (fe57055da) gives the CLI every value as data instead: this test runs the real CLI on `shell` and `include` calls at the top level, under outputs, in a list, and as a map's keys and values, and finds each rendered as typed and the shell call's marker file never made.",
  },
  "never passes a map key that is still a template to the var file": {
    file: "packages/platform-node/src/integration/layers/boilerplateCli.test.ts",
    name: "renders each value as written: at the top level, under outputs, in a list, and as a map's key and value",
    why: "A map key that holds a template reaches the CLI as data since #918 (fe57055da), not as a template it evaluates: this test runs the real CLI on a map whose keys are `shell` and `include` calls and finds each written as typed, and the shell call's marker file never made.",
  },
}
