import type { BlockClass } from "@runbooks/blocks-core/contract"
import type { Interaction } from "./coverage.ts"

export type LedgerEntry = {
  readonly file: string
  readonly title: string
  readonly covers: ReadonlyArray<Interaction>
} & ({ readonly tags: ReadonlyArray<string> } | { readonly classes: ReadonlyArray<BlockClass> })

const of =
  (tags: ReadonlyArray<string>) =>
  (covers: ReadonlyArray<Interaction>, file: string, title: string): LedgerEntry => ({
    tags,
    covers,
    file,
    title,
  })

const toy =
  (classes: ReadonlyArray<BlockClass>) =>
  (covers: ReadonlyArray<Interaction>, file: string, title: string): LedgerEntry => ({
    classes,
    covers,
    file,
    title,
  })

const ENGINE = "packages/core/src/engine/engine.test.ts"
const CREDENTIALS = "packages/core/src/engine/credentials.test.ts"
const RELOAD = "packages/core/src/engine/reload.test.ts"
const RESUME = "packages/core/src/engine/resume.test.ts"
export const OPENS_EVERY_BLOCK = "blocks/trustGate.test.ts"

export const LEDGER: ReadonlyArray<LedgerEntry> = [
  toy(["task", "form"])(
    ["chapters"],
    "blocks/chapter/block.test.ts",
    "leaves the blocks inside it the runbook's: each a step, reading a block in another chapter",
  ),
  toy(["task"])(
    ["resetRerun"],
    ENGINE,
    "unblocks a task's dependents when it is done and blocks them again when it is reset",
  ),
  toy(["task"])(
    ["trust"],
    ENGINE,
    "blocks every block of an untrusted session and refuses to run one",
  ),
  toy(["form"])(
    ["trust"],
    ENGINE,
    "submits no form of an untrusted session, and gives its values to no reader, until it is trusted",
  ),
  toy(["task", "form"])(
    ["reloadEdit"],
    RELOAD,
    "keeps each block that is as it was, starts over each that changed, drops each that went, and adds each new one",
  ),
  toy(["form"])(
    ["resetRerun", "reloadEdit"],
    RESUME,
    "brings back a form's first Submit: a reader gets its values once it was submitted, even if reset since, and its starting values if never",
  ),
  toy(["credential"])(
    ["resetRerun"],
    CREDENTIALS,
    "fails a run whose credential was signed out while its provider answered",
  ),
  toy(["credential"])(
    ["trust"],
    CREDENTIALS,
    "opens the block's provider once trusted, with its own state folder and settings",
  ),
  toy(["credential"])(
    ["waits"],
    CREDENTIALS,
    "starts over when a block whose output its props read runs again, waiting for it, and starts once it is done",
  ),
  toy(["credential"])(
    ["reloadEdit"],
    RESUME,
    "brings a Ready login back Ready once trusted, its provider finding it in the values it gave",
  ),

  of(["Check", "DirPicker", "Finish", "Prerequisites", "GitLabMergeRequest"])(
    ["trust"],
    OPENS_EVERY_BLOCK,
    "are those the engine holds until trust, in ${fixture}",
  ),

  of(["Command"])(
    ["reloadEdit"],
    "blocks/command/block.test.ts",
    "keeps its run when only its title and the messages it shows change, and starts over when its command does",
  ),
  of(["Command"])(
    ["trust"],
    "blocks/command/block.test.ts",
    "is refused before the session is trusted, having written and spawned nothing, and read only inside the runbook's folder, but for the home folder's real path, which it compares the folder with",
  ),
  of(["Command"])(
    ["resetRerun"],
    "e2e/step-count.spec.ts",
    "the header, Contents and the Sessions dialog give one count as steps show, fail, hide and start over",
  ),

  of(["Inputs"])(
    ["resetRerun"],
    "e2e/inputs.spec.ts",
    "prefilled: a reader that has run says which form's changes hold its next run",
  ),
  of(["Inputs"])(
    ["trust"],
    "blocks/inputs/block.test.ts",
    "can't be submitted before the runbook is trusted, and gives a task its values once it is",
  ),
  of(["Inputs"])(
    ["reloadEdit"],
    "e2e/saved-sessions.spec.ts",
    "a value typed into a trusted runbook's form is back once the app closes and opens it again",
  ),

  of(["DirPicker"])(
    ["resetRerun"],
    "blocks/dir-picker/block.test.ts",
    "withdraws `PATH` once its path is cleared, and its readers wait again",
  ),
  of(["DirPicker"])(
    ["trust"],
    "e2e/dir-picker.spec.ts",
    "root-dir: the dropdowns pick the Path, Submit gives PATH to the block that reads it, and Select takes PATH back",
  ),

  of(["Iframe"])(
    ["trust"],
    "blocks/iframe/block.test.ts",
    "with outputs, can't be submitted before the runbook is trusted, and gives its values once it is",
  ),
  of(["Iframe"])(
    ["resetRerun"],
    "blocks/iframe/block.test.ts",
    "takes the page's values as the person's window sets them, and is done once submitted; a reset withdraws its outputs, and an agent sets none",
  ),
  of(["Iframe"])(
    ["reloadEdit"],
    "blocks/iframe/block.test.ts",
    "with outputs, keeps its values and Submit across a reload that changes only its title, and starts over when its page does",
  ),

  of(["Finish"])(
    ["resetRerun"],
    "blocks/finish/block.test.ts",
    "without a final check, offers no Finish once done and refuses one, until a reset; with one, it runs again after a pass",
  ),
  of(["Finish"])(
    ["waits", "reads"],
    "blocks/finish/block.test.ts",
    "gives its final check the variables of a block it names in envFrom, and keeps the outputs it declares",
  ),
  of(["Finish"])(
    ["signInFeedsTask", "waits"],
    "blocks/finish/block.test.ts",
    "gives its final check the login of a credential block it names in envFrom, waiting for its sign-in",
  ),
  of(["Finish"])(
    ["formFeedsTask", "waits"],
    "blocks/finish/block.test.ts",
    "gives its final check a value from a form it names in inputsId, through its env, waiting for it to have one",
  ),
  of(["Finish"])(
    ["reloadEdit"],
    "e2e/finish.spec.ts",
    "a warning leaves the session to resume when the runbook opens again; a clean pass finishes it, so the next open is a new session",
  ),

  of(["Prerequisites"])(
    ["resetRerun"],
    "blocks/prerequisites/block.test.ts",
    "waits for a read that started, then looks on the PATH it read, so it finds a tool installed since; and reads again for Check again",
  ),
  of(["Prerequisites"])(
    ["signInFeedsTask", "waits"],
    "blocks/prerequisites/block.test.ts",
    "runs them with the login of a credential block it names in envFrom, waiting for its sign-in",
  ),
  of(["Prerequisites"])(
    ["formFeedsTask", "waits"],
    "blocks/prerequisites/block.test.ts",
    "looks on a PATH its env takes from a form it names in inputsId, waiting for it to have one",
  ),
  of(["Prerequisites"])(
    ["window"],
    "e2e/prerequisites.spec.ts",
    "keeps its block's height and each tool's place as one block fails, is checked again and warns",
  ),

  of(["Template"])(
    ["trust"],
    "blocks/template/block.test.ts",
    "renders nothing when the runbook opens, nor before it is trusted",
  ),
  of(["Template"])(
    ["reloadEdit"],
    "blocks/template/block.test.ts",
    "writes nothing when a session it generated in comes back, and shows a hand edit since as what Update writes over, until it runs in this one",
  ),
  of(["Template"])(
    ["resetRerun"],
    "blocks/template/block.test.ts",
    "says a file it wrote again is modified",
  ),

  of(["TemplateInline"])(
    ["trust"],
    "blocks/template-inline/block.test.ts",
    "renders nothing before trust, then its file once trusted, its name filled, each value as data and a sensitive one <redacted>",
  ),
  of(["TemplateInline"])(
    ["waits"],
    "blocks/template-inline/block.test.ts",
    "waits while a field it reads is empty, and holds up nothing else: a display block's reads hold nothing",
  ),
  of(["TemplateInline"])(
    ["resetRerun"],
    "blocks/template-inline/block.test.ts",
    "says a file it wrote again is modified, and names one with no outputPath template.txt",
  ),

  of(["GitClone"])(
    ["resetRerun"],
    "blocks/git-clone/block.test.ts",
    "never deletes on a late Delete & Clone: after a Cancel, a Reset, a change of Local Path or Git URL, or a first Delete & Clone that finished, it asks again",
  ),
  of(["GitClone"])(
    ["trust"],
    "blocks/git-clone/block.test.ts",
    "before the session is trusted, nor once it is until its Clone is clicked",
  ),
  of(["GitClone"])(
    ["reloadEdit"],
    "blocks/git-clone/block.test.ts",
    "keeps the run, and says so, when the repository is on another branch than the run checked out, or on none",
  ),
  of(["GitClone"])(
    ["formFeedsTask"],
    "blocks/git-clone/block.test.ts",
    "fills a {{ }} in a prefilled prop from the forms it reads, and clones what it comes to",
  ),

  // GitPullRequest and its aliases: a test never runs one, as it pushes.
  of(["GitPullRequest"])(
    ["formFeedsTask"],
    "blocks/git-pull-request/block.test.ts",
    "fills a {{ }} in a prefilled prop from the forms it reads, as GitClone's does",
  ),
  of(["GitPullRequest"])(
    ["signInFeedsTask"],
    "blocks/git-pull-request/block.test.ts",
    "sends that login's token, not the run's variable, to the host it is for",
  ),
  of(["GitPullRequest"])(
    ["reads", "signInFeedsTask", "window"],
    "e2e/git-pull-request.spec.ts",
    "runs end-to-end: commits the change, pushes it, opens the pull request with the token, then adds a second commit to it",
  ),
  of(["GitPullRequest"])(
    ["resetRerun"],
    "e2e/git-pull-request.spec.ts",
    "starts a rerun after a Cancel mid-run with a log of its own: none of the cancelled run's lines",
  ),
  of(["GitLabMergeRequest"])(
    ["window"],
    "e2e/git-pull-request.spec.ts",
    "names GitLabMergeRequest's form and button for a merge request",
  ),

  of(["AwsAuth"])(
    ["reloadEdit"],
    "blocks/aws-auth/block.test.ts",
    "keeps its login when only its title changes, and carries none over to an account it pins anew",
  ),
  of(["AwsAuth"])(
    ["waits"],
    "blocks/aws-auth/block.test.ts",
    "waits for the block a source lists first, and takes the login in its outputs over the environment's, with no Check again",
  ),
  of(["AwsAuth"])(
    ["window"],
    "e2e/aws-auth.spec.ts",
    "sign-in: a wrong secret key is refused and the right one signs the block in and reaches the run; neither is in a message the window gets, main's output or the user data folder",
  ),
  of(["AzureAuth"])(
    ["waits"],
    "blocks/azure-auth/block.test.ts",
    "waits for the block a source lists first, and takes the login in its outputs over the az login",
  ),
  of(["GoogleAuth"])(
    ["waits"],
    "blocks/google-auth/block.test.ts",
    "waits for the block a source lists first, and takes the login in its outputs over the environment's",
  ),
  of(["GoogleAuth"])(
    ["window"],
    "e2e/google-auth.spec.ts",
    "sign-in: a wrong key is refused and the right one signs the block in, in its project, and reaches the run; neither is in a message the window gets, main's output or the user data folder",
  ),
  of(["GitAuth"])(
    ["waits"],
    "blocks/git-auth/block.test.ts",
    "through the engine: waits for the answer, signs in to the provider it names, starts over on another when it changes, and fails naming one that is no provider",
  ),
]
