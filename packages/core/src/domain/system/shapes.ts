import { Schema } from "effect"
import { AbsolutePath } from "../../absolute-path.ts"
import { ConfigError } from "../../document/configError.ts"
import { LIMITS } from "../../limits.ts"

export const CaCertificateSummary = Schema.Struct({
  subject: Schema.String,
  issuer: Schema.String,
  validFrom: Schema.String,
  validTo: Schema.String,
  fingerprint256: Schema.String,
  isCa: Schema.Boolean,
})
export type CaCertificateSummary = typeof CaCertificateSummary.Type

export const CustomCaView = Schema.Struct({
  path: Schema.optionalKey(Schema.String),
  certificates: Schema.Array(CaCertificateSummary),
  error: Schema.optionalKey(Schema.String),
})
export type CustomCaView = typeof CustomCaView.Type

export const CliState = Schema.Literals(["installed", "notInstalled", "unknown"])
export type CliState = typeof CliState.Type

export const WINDOW_COMMANDS = [
  "find",
  "findNext",
  "findPrevious",
  "commandPalette",
  "openFromUrl",
  "switchSession",
  "renameSession",
  "resetSession",
  "preferences",
  "customCa",
  "launchNotice",
] as const
export const WindowCommand = Schema.Literals(WINDOW_COMMANDS)
export type WindowCommand = typeof WindowCommand.Type

export const WINDOW_COMMANDS_HELD = 16

export const APP_COMMANDS = [
  "openRunbook",
  "installCli",
  "uninstallCli",
  "chooseCustomCa",
  "closeRunbook",
  "reloadRunbook",
  "zoomIn",
  "zoomOut",
  "actualSize",
  "closeLaunchNotice",
  "retryLaunch",
] as const
export const AppCommand = Schema.Literals(APP_COMMANDS)
export type AppCommand = typeof AppCommand.Type

export const APP_COMMANDS_HELD = 16

export const PickedPathText = AbsolutePath.check(Schema.isMaxLength(LIMITS.maxPickedPathLength))

export const PickedPath = Schema.Union([
  Schema.TaggedStruct("Picked", {
    path: PickedPathText.check(
      Schema.isPattern(/^\P{Cc}*$/u, { expected: "a path with no control character" }),
    ),
  }),
  Schema.TaggedStruct("Cancelled", {}),
]).annotate({ identifier: "PickedPath" })
export type PickedPath = typeof PickedPath.Type

export const NotOpenedReason = Schema.Union([
  Schema.TaggedStruct("Invalid", {
    /** At most MAX_ERRORS, in the file's order, then the one that counts the rest. */
    errors: Schema.NonEmptyArray(ConfigError),
    /** Every error, also those the list leaves out. */
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  Schema.TaggedStruct("Missing", {}),
  Schema.TaggedStruct("NoRunbookInFolder", {}),
  Schema.TaggedStruct("NotARunbook", {}),
  Schema.TaggedStruct("Unreadable", { message: Schema.String }),
  Schema.TaggedStruct("UnknownFolder", {}),
  Schema.TaggedStruct("AgentHasIt", {}),
  Schema.TaggedStruct("NotSaved", {}),
  Schema.TaggedStruct("Busy", {}),
  Schema.TaggedStruct("SessionsUnreadable", { message: Schema.String }),
  Schema.TaggedStruct("Remote", { message: Schema.String }),
  Schema.TaggedStruct("Failed", { message: Schema.String }),
])
export type NotOpenedReason = typeof NotOpenedReason.Type

export const LaunchNotice = Schema.Union([
  Schema.TaggedStruct("NotOpened", {
    /** What the title calls it. None for a session that is no longer saved, or a web address that can't be named. */
    name: Schema.optionalKey(Schema.String),
    /** The path, or the URL without its secrets. */
    from: Schema.optionalKey(Schema.String),
    /** The file that was read, which an error's place is told against. */
    runbook: Schema.optionalKey(Schema.String),
    remote: Schema.optionalKey(Schema.Literal(true)),
    reason: NotOpenedReason,
    /** How many files were dropped, when it was more than one. */
    dropped: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(2))),
    retry: Schema.Literals(["none", "offered", "running"]),
  }),
  Schema.TaggedStruct("OthersNotOpened", {
    count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  }),
  Schema.TaggedStruct("OpenedFirst", {
    files: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
    runbook: Schema.String,
  }),
])
export type LaunchNotice = typeof LaunchNotice.Type
