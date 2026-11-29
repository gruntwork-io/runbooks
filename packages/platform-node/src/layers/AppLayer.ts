/**
 * Composed application layer providing all live service implementations.
 */
import { Layer } from "effect"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"
import { ChildProcessSpawnerLive } from "./ChildProcessSpawner.ts"
import { ProcessEnvironmentLive } from "./ProcessEnvironment.ts"
import { AwsSdkClientLive } from "./AwsSdkClient.ts"
import { GoogleSdkClientLive } from "./GoogleSdkClient.ts"
import { GitHubHttpClientLive } from "./GitHubHttpClient.ts"
import { GitLabHttpClientLive } from "./GitLabHttpClient.ts"
import { wasmBoilerplate } from "./WasmBoilerplate.ts"
import { NodeWasmRuntimeLive } from "./NodeWasmRuntime.ts"
import { nodeBundleProducer } from "./NodeBundleProducer.ts"
import { NodeWarmRenderDispatcherLive } from "./NodeWarmRenderDispatcher.ts"
import { GitCliClientLive } from "./GitCliClient.ts"
import { VcsCredentialsLive } from "./VcsCredentialsLive.ts"

/**
 * The unified VCS credential resolver needs the
 * spawn/env/fs primitives for source reads plus both HTTP clients for direct
 * validation.
 */
const VcsCredentialsWithDeps = Layer.provide(
  VcsCredentialsLive,
  Layer.mergeAll(
    NodeFileSystemLive,
    ChildProcessSpawnerLive,
    ProcessEnvironmentLive,
    GitHubHttpClientLive,
    GitLabHttpClientLive,
  ),
)

/**
 * Base services that have no inter-service dependencies.
 */
const BaseLive = Layer.mergeAll(
  NodeFileSystemLive,
  ChildProcessSpawnerLive,
  ProcessEnvironmentLive,
  AwsSdkClientLive,
  GoogleSdkClientLive,
  GitHubHttpClientLive,
  GitLabHttpClientLive,
  VcsCredentialsWithDeps,
)

/**
 * Boilerplate renderer requires FileSystem (for var-file + output dir work),
 * ProcessSpawner (for shelling out to the boilerplate CLI in renderTemplate),
 * and WasmRuntime (for the in-process renderFile / renderFileStrict paths used
 * by previews and Command/Check execution).
 */
const boilerplateLive = (binary: string) =>
  Layer.provide(
    wasmBoilerplate(binary),
    Layer.mergeAll(NodeFileSystemLive, ChildProcessSpawnerLive, NodeWasmRuntimeLive),
  )

/**
 * Bundle producer shells out to the same boilerplate binary (just with the
 * `inputs map --include-bundle` subcommand) so it only needs ProcessSpawner.
 */
const bundleProducerLive = (binary: string) =>
  Layer.provide(nodeBundleProducer(binary), ChildProcessSpawnerLive)

/**
 * Warm dispatcher needs BundleProducer (for bundle JSON) and WasmRuntime (to
 * actually call the WASM exports).
 */
const warmRenderLive = (binary: string) =>
  Layer.provide(
    NodeWarmRenderDispatcherLive,
    Layer.mergeAll(bundleProducerLive(binary), NodeWasmRuntimeLive),
  )

/**
 * Git layer requires ProcessSpawner — provide it explicitly from BaseLive.
 */
const GitLive = Layer.provide(GitCliClientLive, ChildProcessSpawnerLive)

/**
 * Full application layer with all services wired together, the boilerplate
 * ones over the vendored CLI at `boilerplateBinary`.
 *
 * Usage:
 *   Effect.runPromise(myProgram.pipe(Effect.provide(appLive(binary))))
 */
export const appLive = (boilerplateBinary: string) =>
  Layer.mergeAll(
    BaseLive,
    GitLive,
    boilerplateLive(boilerplateBinary),
    bundleProducerLive(boilerplateBinary),
    NodeWasmRuntimeLive,
    warmRenderLive(boilerplateBinary),
  )
