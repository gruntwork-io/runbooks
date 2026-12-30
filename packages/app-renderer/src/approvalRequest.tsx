import { Effect } from "effect"
import { type ReactNode, useContext, useId, useState } from "react"
import type { Approval, ApprovalTarget, BlockView, TargetNoun } from "@runbooks/core/protocol"
import { Button } from "@runbooks/ui/button"
import { ignoreRepeatedClicks } from "@runbooks/ui/repeated-clicks"
import { nextPress } from "./answerLines.ts"
import { FollowingContext } from "./following.ts"
import { ScriptText } from "./scriptText.tsx"
import { TARGETS } from "./targetWords.ts"

type Answering = "open" | "asking" | "taken"

export function ApprovalRequest({
  block,
  approval,
  nextRun,
  switching,
  noun = TARGETS,
  say,
}: {
  readonly block: BlockView["block"]
  readonly approval: Approval
  readonly switching: boolean
  readonly noun: TargetNoun | undefined
  readonly nextRun: ReactNode
  readonly say: (press: number, line: string | undefined, run?: boolean) => void
}) {
  const following = useContext(FollowingContext)
  const [answering, setAnswering] = useState<Answering>("open")
  const [said, setSaid] = useState<string>()
  const answer = (approve: boolean) => {
    const press = nextPress()
    ignoreRepeatedClicks()
    setAnswering("asking")
    const runs = approve && approval.action === "run"
    if (runs) say(press, undefined, true)
    let told = false
    const stopped = (line: string | undefined) => {
      told = true
      say(press, line, runs)
    }
    Effect.runFork(
      Effect.flatMap(following.resolve(block, approval.approval, approve, stopped), (line) =>
        Effect.sync(() => {
          // A run that started is told to no one else.
          if (runs && !told) say(press, undefined, true)
          setSaid(line)
          setAnswering(line === undefined ? "taken" : "open")
        }),
      ),
    )
  }
  const off = answering !== "open"
  const run = approval.action === "run" ? approval : undefined
  const changed = run?.nextRunVersion !== undefined && nextRun === null
  const changedId = useId()
  return (
    <section className="block-approval" aria-label="An agent's request">
      <p>
        <strong>{asked(approval.action, switching, noun)}</strong>
      </p>
      {"target" in approval && approval.target !== undefined ? (
        <Target target={approval.target} />
      ) : null}
      <p>{consequence(approval.action, switching)}</p>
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
          It writes the changes the Files panel's Pending tab shows, as the Menu says for a file you
          changed. If a file there changes before you approve, it writes nothing, and the tab shows
          the change.
        </p>
      )}
      <div className="block-approval-actions">
        <Button
          type="button"
          size="sm"
          className="aria-disabled:cursor-not-allowed aria-disabled:bg-primary/50 aria-disabled:not-focus-visible:border-transparent aria-disabled:text-[color-mix(in_srgb,var(--primary-foreground)_50%,var(--warning-muted))] aria-disabled:shadow-black/5 aria-disabled:hover:bg-primary/45"
          disabled={off}
          aria-disabled={changed ? true : undefined}
          aria-describedby={changed ? changedId : undefined}
          onClick={() => (changed ? undefined : answer(true))}
        >
          Approve
        </Button>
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
      {said === undefined ? null : (
        <p className="block-approval-said" data-testid="block-approval-said">
          {said}
        </p>
      )}
    </section>
  )
}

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

export const AGENT_ASKS_TO_RUN = "An AI agent asks to run this block."

function asked(action: Approval["action"], switching: boolean, noun: TargetNoun): string {
  switch (action) {
    case "run":
      return AGENT_ASKS_TO_RUN
    case "cancel":
      return "An AI agent asks to stop this block."
    case "reset":
      return "An AI agent asks to reset this block."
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
      return `An AI agent asks to sign in to another ${noun.one} with this login.`
    case "SignOut":
      return "An AI agent asks to sign out of this login."
    default: {
      const unhandled: never = action
      throw new Error(`The window has no words for an agent asking ${String(unhandled)}.`)
    }
  }
}

function consequence(action: Approval["action"], switching: boolean): string {
  switch (action) {
    case "run":
      return "It runs on this machine with your credentials, and can change real things, such as a repository or a cloud account."
    case "cancel":
      return "Its run ends where it is. What it changed so far, such as files or cloud resources, stays."
    case "reset":
      return "The blocks that read its outputs or its values wait until it runs, or is submitted, again. A run in progress stops. What it changed so far, such as files or cloud resources, stays."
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
