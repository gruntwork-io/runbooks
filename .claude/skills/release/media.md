# Pictures for the release notes

Stills and recordings come from the app built at the release commit, taken by `capture.ts` beside this file. Run with no arguments, it prints its usage; this page says how to use it for a release.

## Before taking any

- **The app, built at the release commit**: the next section.
- **ffmpeg**, for recordings, and for looking through one (below). `ffmpeg -version` must print its version; on macOS, `brew install ffmpeg`.
- **cwebp**, for a WebP still, which only docs pages take. `cwebp -version` must print its version; on macOS, `brew install webp`.

`capture.ts` checks for the tool a picture needs before it launches the app, and stops, naming it, when it doesn't run.

## Build the release commit

In a scratch folder, never the shared checkout:

```bash
git worktree add <dir> <release SHA>
cd <dir>
bun install --frozen-lockfile
just fetch-boilerplate && just fetch-plugins && just _electron-binary
just build
```

`ls app-out/main/index.js` must list the file. Build from the release commit, not a branch with unreleased changes: the app shows `package.json`'s version, and a runbook that requires the new version opens only in a build that has it.

## Take a still or a recording

From `<dir>`:

```bash
mise x node -- node .claude/skills/release/capture.ts <runbook> <block-id> <out> \
  [--run <block-id>]... [--env NAME=VALUE]... [--theme light|dark]
```

- `<out>` ending in `.png` is a still of the block. `.mp4` is a recording of a pointer clicking the block's Run, Check or Generate button and the run to its end. `.webp` is a lossless still for a docs page; release notes take `.png`, because GitHub's editor accepts PNG, GIF, JPEG and SVG images and MP4, MOV and WebM videos, not WebP.
- `--run` runs a block to Done before the picture, in the order given. A sign-in that finishes by itself, such as a fake login found in the environment, counts.
- On success it prints the file, its size in pixels and its size in bytes, tab-separated, and exits 0. It exits 1 on a failure and 2 on bad arguments, with the reason on stderr.
- The window is never shown, so it never comes in front of the person or takes focus. If the session has a focus guard for Electron launches, run the command through it anyway.
- The app gets an empty home folder of its own under `/tmp`, so a script the runbook runs reads none of the person's dotfiles: `git config --global user.name` prints nothing. `--env HOME=<folder>` gives it another.
- A commit a runbook makes in a capture is by Ada <ada@example.com>, author and committer: the app's environment sets `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL`. Without them git, finding no identity, would make one from the account's full name and the user name at the host, and `git log` would show it.
- Stop it with Ctrl-C (SIGINT), SIGTERM or SIGHUP at any moment, while the app is still starting too: it ends the app's processes, removes its folders and exits 130, 143 or 129, as a shell gives a script a signal stops. A picture not yet written is not written. It finds the app's processes by their command lines, which name the capture's folder, so a launch still under way is ended too, and ends them with `pkill`: every capture's app the script holds open, one whose folder a script removed itself with `removeScratch` too. When pkill doesn't run, or takes over 2 seconds, the stop says on stderr that the app's processes may be left, and the command that ends them. A SIGKILL always leaves the processes. Find any left with `pgrep -fl runbooks-capture-`, end them with `kill <pid>`, and remove `/tmp/runbooks-capture-*`.

Examples, each run on the app, `<scratch>` the session's scratch folder:

```bash
# A Check block after its run.
mise x node -- node .claude/skills/release/capture.ts testdata/sample-runbooks/my-first-runbook \
  check-git <scratch>/check-git.png --run check-git

# The same block's run, recorded.
mise x node -- node .claude/skills/release/capture.ts testdata/sample-runbooks/my-first-runbook \
  check-git <scratch>/check-git.mp4

# AwsAuth signed in against the fake, with no real account.
mise x node -- node .claude/skills/release/capture.ts blocks/aws-auth/testdata/detect prod <scratch>/aws.png \
  --run prod --env PROD_AWS_ACCESS_KEY_ID=ASIAFAKE0001 --env PROD_AWS_SECRET_ACCESS_KEY=fake-aws-role-0001
```

### Pick the runbook

`testdata/feature-demos/<feature>` and each block's `blocks/<name>/testdata/` hold runbooks that show one feature each. When none shows the change well, write a small demo runbook in the scratch folder. The app opens the runbook in place and keeps its session in its own user data folder, so nothing is written into the checkout.

### Signed-in blocks without real accounts

The app runs with `RUNBOOKS_FAKE_CREDENTIALS=1`, so AwsAuth, GoogleAuth and AzureAuth sign in against the fakes in `blocks/<name>/fake.ts`, and GitAuth takes a token from its variables at face value and sends it nowhere. With its empty home folder, nothing reads the person's own `~/.aws`, `gh`, `glab` or `az` logins either.

- Each fake's `logins` list, in its `fake.ts`, holds the logins it knows and the variable or sign-in each needs. The e2e specs (`e2e/aws-auth.spec.ts`, `e2e/google-auth.spec.ts`, `e2e/azure-auth.spec.ts`, `e2e/git-auth.spec.ts`) show the `--env` values and clicks for each state.
- A detected login that the block doesn't pin waits for the person to confirm it. A still of that needs the custom steps below, or a block that pins the account, as `prod` in `blocks/aws-auth/testdata/detect` does.
- GitAuth at face value shows who it signed in as as the variable it read, such as "the token in GITHUB_TOKEN", not a user name.

### More steps than running blocks

When a picture needs typing, a tab or a dialog, write a short script in the scratch folder that imports the pieces, and run it from `<dir>` with `mise x node -- node <script>.ts`. This one fills a Template's form, generates, and takes the block:

```ts
import os from "node:os"
import { frameOf, openHidden, privateTextOf, runToDone, stillOf } from "<dir>/.claude/skills/release/capture.ts"

const refused = privateTextOf({ home: os.homedir(), user: os.userInfo().username, host: os.hostname() })
const { page, close } = await openHidden("testdata/sample-runbooks/my-first-runbook", {
  theme: "light",
  size: { width: 1440, height: 2400 },
})
try {
  await frameOf(page, "project").getByLabel(/^Author/).fill("Ada")
  await runToDone(page, "project")
  // A run that writes files opens the Files panel, which narrows the runbook.
  await page.getByRole("button", { name: "Hide files workspace" }).click()
  await page.waitForFunction(() => document.getAnimations().length === 0)
  console.log(await stillOf(page, "project", { file: "<scratch>/project.png", format: "png" }, refused))
} finally {
  await close()
}
```

`openHidden` gives the app the same environment and empty home folder as the command, and takes `env` to add to it, as `--env` does. For a recording, open the page at `{ width: 1440, height: 810 }` and pass the steps to `record(page, file, refused, async (pointer) => { ... })`, clicking with `pointer.click(locator)`, which glides the drawn pointer to the target first and holds after. `frameOf(page, id)` is a block's frame; the e2e specs show the roles and names of each block's controls.

## Sizes

Match the last releases:

- Stills: 1628 pixels wide, the block at 2x in a page 1440 wide, which `capture.ts` gives. Height follows the block (602 to 1640 in v0.34.0 and v0.35.0).
- Recordings: 1440x810, 30 fps, H.264, which `capture.ts` gives. Keep one to one feature and under about 25 seconds; v0.34.0's were 26 seconds and under 0.5 MB.
- GitHub takes images up to 10 MB, and videos up to 100 MB on a paid plan (10 MB on a free one).

## No private data

`capture.ts` refuses to write a picture whose text holds the machine's home folder, user name or host name, and names each line it saw one on, masked. For a still it reads the block as it is shot. For a recording it reads the whole page, the text shown and the fields' values, before the first frame, after every change to the page until the last, and once more at the end: a line a block shows only while it runs, then folds away, is refused too. It knows no other private data, and it reads only the app's own page: not the page an iframe shows, such as an Iframe block's, nor what a shadow root holds, nor text drawn on a canvas or in an image. An Iframe block whose page shows the home folder is recorded and written. Nor does it know the account's full name, which `id -F` and `dscl . -read /Users/<name> RealName` print, even with the empty home folder: a runbook in a capture mustn't run them, or anything that prints them. So look at every picture too:

- A still: open it with the Read tool.
- A recording: tile one frame a second into images of nine, numbered, and open each. A 25 second clip gives three.

  ```bash
  ffmpeg -v error -i <scratch>/check-git.mp4 -vf "fps=1,scale=720:405,tile=3x3" <scratch>/check-git-frames-%02d.png
  ```

Look for account names, email addresses, tokens, real account or subscription IDs, paths under a home folder, and tool paths under a version manager. A script the runbook runs sees the empty home folder under `/tmp`, which isn't private.

## Where the files go

Keep the pictures in the scratch folder, named for the feature (`view-plan.png`, `auto-collapse.mp4`). Never commit them and never attach them with `gh release upload`, which lists a file among the downloads. GitHub has no API for the inline pictures a release body shows: the maintainer drags each file onto its 📎 line in the draft's editor, and GitHub writes it in as an `<img>` tag or a video link.
