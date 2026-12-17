import { Layer } from "effect"
import { gitCliClient } from "@runbooks/core/domain/git/gitCliClient"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"
import { ProcessEnvironmentLive } from "./ProcessEnvironment.ts"

export const GitCliClientLive = gitCliClient.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystemLive, ProcessEnvironmentLive)),
)
