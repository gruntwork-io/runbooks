/**
 * GitClient over the git CLI (`gitCliClient` in the core, the one module
 * that starts git), with Node's file system and this process's environment.
 * It needs a ProcessSpawner.
 */
import { Layer } from "effect"
import { gitCliClient } from "@runbooks/core/domain/git/gitCliClient"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"
import { ProcessEnvironmentLive } from "./ProcessEnvironment.ts"

export const GitCliClientLive = gitCliClient.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystemLive, ProcessEnvironmentLive)),
)
