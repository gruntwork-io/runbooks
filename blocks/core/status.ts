/**
 * One status for every block that has a lifecycle. The engine moves a block
 * between these; a block never sets its own. Environment contributions
 * exist exactly while a block is `Done`. Outputs exist while it is `Done`,
 * and one more while: a task whose run was cancelled (`Failed` with
 * `TaskCancelled`) after it was done keeps that done run's outputs, so the
 * blocks that only read them can still run, as today's app has it. A first
 * run cancelled publishes nothing, and a rerun that fails or runs out of
 * time withdraws them. Defined as schemas because the engine protocol
 * carries them to every client.
 */
import { Schema } from "effect"
import { BlockId, Capability, CredentialError, TaskError } from "./contract.ts"

/** Why a block cannot start yet. */
export const Blocker = Schema.Union([
  /**
   * A referenced block is not done; for a block that only reads its
   * outputs, nor cancelled with the outputs of the done run before it.
   */
  Schema.TaggedStruct("WaitingFor", { block: BlockId, capability: Capability }),
  /** The session is not trusted, so nothing runs. */
  Schema.TaggedStruct("Untrusted", {}),
  /**
   * A field the block's templates read (`{{ .inputs.<input> }}`), in the
   * form `block`, is empty, and has no default that lets it stay empty.
   * `input` is the reference's path: the field's name, or a map field's
   * name and key (`tags.env`).
   */
  Schema.TaggedStruct("EmptyInput", { block: BlockId, input: Schema.String }),
  /**
   * `block` is running, and the two may not run at once: one of them runs
   * alone (`TaskBlock.exclusive`), the `running` one or the one `waiting`,
   * and the other runs commands (the `process` effect). When either reading
   * holds, `running`.
   */
  Schema.TaggedStruct("Exclusive", {
    block: BlockId,
    runsAlone: Schema.Literals(["running", "waiting"]),
  }),
  /**
   * The block needs the target of `role`, one the credential block `block`
   * lists (`TaskBlock.reaches`), and that block's sign-in cannot reach it:
   * its row says why, and a sign-in to it may fix it. A role whose id has no
   * value yet is `WaitingFor` the block that gives it, or `EmptyInput`.
   */
  Schema.TaggedStruct("TenantUnreachable", { block: BlockId, role: Schema.String }),
]).annotate({ identifier: "Blocker" })
export type Blocker = typeof Blocker.Type

/** How a done block finished. A warning (exit 2) still satisfies `dependsOn` and `envFrom`. */
export const Outcome = Schema.Literals(["success", "warning"])
export type Outcome = typeof Outcome.Type

export const BlockStatus = Schema.Union([
  Schema.TaggedStruct("Idle", {}),
  /** Something keeps it from starting: at least one blocker, each named. */
  Schema.TaggedStruct("Blocked", { by: Schema.NonEmptyArray(Blocker) }),
  /** A form, or a task's own form, has fields that are empty or invalid. */
  Schema.TaggedStruct("NeedsInput", { fields: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("Running", {}),
  Schema.TaggedStruct("Done", {
    outcome: Outcome,
    /**
     * For a warning its script's exit code gave (2), that code, which a
     * client's status line explains, as the log holds only what the script
     * printed. Absent for a pass, and for a warning the block said in its
     * log.
     */
    exitCode: Schema.optionalKey(Schema.Int),
  }),
  Schema.TaggedStruct("Failed", { error: Schema.Union([TaskError, CredentialError]) }),
  /** Its configuration has errors, which its document node holds. It never runs; the others do. */
  Schema.TaggedStruct("Misconfigured", {}),
]).annotate({ identifier: "BlockStatus" })
export type BlockStatus = typeof BlockStatus.Type

/**
 * What a task that folds its form (`TaskFold`) draws in the form's place,
 * given its status and the findings it has: once its latest run ended Done
 * with a pass, that run's findings, else none; while a run goes, the
 * findings it has, which are those the form was folded for when the run
 * started from there (`ViewProps.findings`), since the engine sends none
 * while a run goes (`BlockView.findings`). GitClone's view draws its
 * summary only from these, and the frame folds the form of a block that
 * folds it only for these, so both ask this and the summary and the form
 * are never both shown, nor both gone. A view that draws findings of any
 * ended run, as Prerequisites' does, reads `BlockView.findings` itself.
 */
export const foldedFindings = <F>(
  status: BlockStatus | undefined,
  findings: F | undefined,
): F | undefined =>
  (status?._tag === "Done" && status.outcome === "success") || status?._tag === "Running"
    ? findings
    : undefined
