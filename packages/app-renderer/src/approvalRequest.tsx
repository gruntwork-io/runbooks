/**
 * What an agent asked of a block that waits for the person to approve it
 * (`BlockView.approval`), drawn in the block's frame with Approve and Deny,
 * which answer it as the person (`Following.resolve`, the engine's
 * `ResolveApproval`): approving starts what the agent asked, and denying
 * starts nothing. The engine holds the request, whichever client the agent
 * came through, and the frame shows it for as long as the block's view
 * holds it: the engine withdraws one that no longer holds (`Approval`).
 *
 * An agent's run of a task with a next run names its version
 * (`RunApproval.nextRunVersion`), and the request draws that next run
 * (`nextRun.tsx`), in place of the body above Run, so the person approves
 * what they read. While the window shows another, which may be a lag or a
 * change (a version has no order), the request says why without saying
 * which (a status, so a screen reader reads it), and Approve does nothing: it
 * stays focusable, `aria-disabled` and described by that line, so a
 * keyboard reaches it and hears why. The engine withdraws a request whose
 * next run changed, and the agent can ask again.
 *
 * It shows on a block folded once done too, since nothing else answers it.
 * Instruction mode runs nothing, so there it offers Deny alone and says to
 * turn the mode off to approve. Both buttons are off while the engine is
 * asked, and once it took the answer, until the request goes from the
 * view. An ask that failed says why under them, and turns them on again.
 */
import { Effect } from "effect"
import { type ReactNode, useContext, useId, useState } from "react"
import type { Approval, ApprovalTarget, BlockView } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { FollowingContext, useInstructionMode } from "./following.ts"
import { ScriptText } from "./scriptText.tsx"

/** Where the person's answer is: not given, sent and not yet answered, or taken. */
type Answering = "open" | "asking" | "taken"

export function ApprovalRequest({
  block,
  approval,
  nextRun,
  switching,
}: {
  readonly block: BlockView["block"]
  readonly approval: Approval
  /**
   * Whether the block is switching (`Switching`): an agent's SignIn then
   * replaces the login the block keeps, at the target the card names.
   */
  readonly switching: boolean
  /**
   * For a run's request that names a next run's version: that next run,
   * drawn, while the window shows it, else nothing.
   */
  readonly nextRun: ReactNode
}) {
  const following = useContext(FollowingContext)
  const instructionMode = useInstructionMode()
  const [answering, setAnswering] = useState<Answering>("open")
  const [said, setSaid] = useState<string>()
  const answer = (approve: boolean) => {
    setAnswering("asking")
    Effect.runFork(
      Effect.flatMap(following.resolve(block, approval.approval, approve), (line) =>
        Effect.sync(() => {
          setSaid(line)
          setAnswering(line === undefined ? "taken" : "open")
        }),
      ),
    )
  }
  const off = answering !== "open"
  // A run's request may name its next run and its answer to the block's question; a credential action's names neither.
  const run = approval.action === "run" ? approval : undefined
  // A run of a next run this window doesn't show can't be approved here.
  const changed = run?.nextRunVersion !== undefined && nextRun === null
  const changedId = useId()
  return (
    <section className="block-approval" aria-label="An agent's request">
      <p>
        <strong>{asked(approval.action, switching)}</strong>
      </p>
      {approval.action === "run" || approval.target === undefined ? null : (
        <Target target={approval.target} />
      )}
      <p>{consequence(approval.action, switching)}</p>
      {/* The answer the agent's run names to its block's question, in the block's words. */}
      {run?.answer === undefined ? null : <p>{run.answer.does}</p>}
      {run?.nextRunVersion === undefined ? null : changed ? (
        <p id={changedId} role="status">
          This window shows a different run than the one the agent asked about, so it can't approve
          yet. If the run changed, the request goes and the agent can ask again.
        </p>
      ) : (
        <div className="block-approval-next-run">{nextRun}</div>
      )}
      {run?.nextFilesVersion === undefined ? null : (
        <p>
          It writes the changes Update shows below. If a file there changes before you approve, it
          writes nothing, and the block shows the change.
        </p>
      )}
      <div className="block-approval-actions">
        {instructionMode ? (
          <p>Turn off instruction mode to approve it.</p>
        ) : (
          <Button
            type="button"
            size="sm"
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            disabled={off}
            aria-disabled={changed ? true : undefined}
            aria-describedby={changed ? changedId : undefined}
            onClick={() => (changed ? undefined : answer(true))}
          >
            Approve
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={off}
          onClick={() => answer(false)}
        >
          Deny
        </Button>
      </div>
      {said === undefined ? null : <p className="block-approval-said">{said}</p>}
    </section>
  )
}

/**
 * What a credential action acts on: the role, the level, and the target by
 * its name and ID, or None. The agent chose some of the text and the
 * provider the rest, so each is drawn as text of a line, each invisible
 * character marked where it is (`ScriptText`).
 */
function Target({ target }: { readonly target: ApprovalTarget }) {
  const line = (text: string) => <ScriptText text={text} oneLine />
  const both = target.name !== undefined && target.id != null
  return (
    <dl className="block-approval-target">
      {target.role === undefined ? null : (
        <>
          <dt>Role</dt>
          <dd>{line(target.role)}</dd>
        </>
      )}
      {target.level === undefined ? null : (
        <>
          <dt>Level</dt>
          <dd>{line(target.level)}</dd>
        </>
      )}
      {target.id === undefined && target.name === undefined ? null : (
        <>
          <dt>Target</dt>
          <dd>
            {target.id === null ? (
              "None"
            ) : (
              <>
                {target.name === undefined ? null : line(target.name)}
                {both ? " (" : null}
                {target.id === undefined ? null : line(target.id)}
                {both ? ")" : null}
              </>
            )}
          </dd>
        </>
      )}
    </dl>
  )
}

/** What the agent asks, in the person's words. */
function asked(action: Approval["action"], switching: boolean): string {
  switch (action) {
    case "run":
      return "An AI agent asks to run this block."
    case "Confirm":
      return "An AI agent asks to use the login found here."
    case "SignIn":
      return switching
        ? "An AI agent asks to sign in at the target shown, in place of this login."
        : "An AI agent asks to sign in here."
    case "ChooseTarget":
      return "An AI agent asks to choose what this login works on, such as an account or a role."
    case "ChangeTarget":
      return "An AI agent asks to change what this login works on, such as a tenant or a subscription."
    case "Switch":
      return "An AI agent asks to sign in somewhere else, such as another host. This login stays until the new sign-in is accepted, and the blocks that use it wait while the form is open."
    case "SignInTo":
      return "An AI agent asks to sign in to another tenant with this login."
    case "SignOut":
      return "An AI agent asks to sign out of this login."
    default: {
      const unhandled: never = action
      throw new Error(`The window has no words for an agent asking ${String(unhandled)}.`)
    }
  }
}

/** What comes of approving `action`, as today's app's confirmation said it. */
function consequence(action: Approval["action"], switching: boolean): string {
  switch (action) {
    case "run":
      return "It runs on this machine with your credentials, and can change real things, such as a repository or a cloud account."
    case "SignIn":
      if (switching)
        return "If it works, this login is replaced: the blocks that use it then run with the new one, and can change real things, such as a repository or a cloud account. If it fails, this login stays."
      return "The blocks that use this login then run with your credentials, and can change real things, such as a repository or a cloud account."
    case "Switch":
      return "Nothing is signed out. This login is replaced only if a sign-in there is accepted."
    case "Confirm":
    case "ChooseTarget":
    case "ChangeTarget":
    case "SignInTo":
      return "The blocks that use this login then run with your credentials, and can change real things, such as a repository or a cloud account."
    case "SignOut":
      return "The blocks that use this login can't run until someone signs in again."
    default: {
      const unhandled: never = action
      throw new Error(`The window has no words for an agent asking ${String(unhandled)}.`)
    }
  }
}
