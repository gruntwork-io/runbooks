/**
 * How long a task's render of its output may take (`TaskBlock.renderOutput`
 * in the block contract): Template's and TemplateInline's, for Generate,
 * Update and the next files the engine shows. It is the command preview's
 * (`LIMITS.previewTimeLimitMillis`), as the human ruled on 2026-12-02 (3):
 * "Add a time limit, matching the command preview's." A render past it is
 * stopped, and the block fails, saying so.
 */
import { TaskFailed } from "@runbooks/blocks-core/contract"
import { LIMITS } from "../../engine/protocol.ts"

export const RENDER_TIME_LIMIT_MILLIS = LIMITS.previewTimeLimitMillis

/** Why a render stopped at `RENDER_TIME_LIMIT_MILLIS` failed the block. */
export const renderTookTooLong = (): TaskFailed =>
  new TaskFailed({
    message: `The template took over ${RENDER_TIME_LIMIT_MILLIS / 1000} seconds to render, so Runbooks stopped it.`,
  })
