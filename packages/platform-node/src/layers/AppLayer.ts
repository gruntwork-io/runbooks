/**
 * Composed application layer providing all live service implementations.
 */
import { Layer } from "effect"
import type { WasmRuntime } from "@runbooks/core/services/WasmRuntime"
import { NodeFileSystemLive } from "./NodeFileSystem.ts"
import { ChildProcessSpawnerLive } from "./ChildProcessSpawner.ts"
import { ProcessEnvironmentLive } from "./ProcessEnvironment.ts"
import { AwsSdkClientLive } from "./AwsSdkClient.ts"
import { GoogleSdkClientLive } from "./GoogleSdkClient.ts"
import { GitHubHttpClientLive } from "./GitHubHttpClient.ts"
import { GitLabHttpClientLive } from "./GitLabHttpClient.ts"
import { type BoilerplateCli, wasmBoilerplate } from "./WasmBoilerplate.ts"
import { type BoilerplateWasm, nodeWasmRuntime } from "./NodeWasmRuntime.ts"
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
const boilerplateLive = (cli: BoilerplateCli, wasm: Layer.Layer<WasmRuntime>) =>
  Layer.provide(
    wasmBoilerplate(cli),
    Layer.mergeAll(NodeFileSystemLive, ChildProcessSpawnerLive, wasm),
  )

/**
 * Bundle producer shells out to the same boilerplate binary (just with the
 * `inputs map --include-bundle` subcommand) so it only needs ProcessSpawner.
 */
const bundleProducerLive = (cli: BoilerplateCli) =>
  Layer.provide(nodeBundleProducer(cli), ChildProcessSpawnerLive)

/**
 * Warm dispatcher needs BundleProducer (for bundle JSON) and WasmRuntime (to
 * actually call the WASM exports).
 */
const warmRenderLive = (cli: BoilerplateCli, wasm: Layer.Layer<WasmRuntime>) =>
  Layer.provide(NodeWarmRenderDispatcherLive, Layer.mergeAll(bundleProducerLive(cli), wasm))

/**
 * Git layer requires ProcessSpawner — provide it explicitly from BaseLive.
 */
const GitLive = Layer.provide(GitCliClientLive, ChildProcessSpawnerLive)

/**
 * Full application layer with all services wired together, the boilerplate
 * ones over the vendored CLI `cli` and WASM `wasm`, of one release. One
 * runtime serves them all, so the WASM loads once.
 *
 * Usage:
 *   Effect.runPromise(myProgram.pipe(Effect.provide(appLive(cli, wasm))))
 */
export const appLive = (cli: BoilerplateCli, wasm: BoilerplateWasm) => {
  const runtime = nodeWasmRuntime(wasm)
  return Layer.mergeAll(
    BaseLive,
    GitLive,
    boilerplateLive(cli, runtime),
    bundleProducerLive(cli),
    runtime,
    warmRenderLive(cli, runtime),
  )
}
