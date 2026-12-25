import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Deferred, Effect, Exit, Fiber, Layer, Stream, SubscriptionRef } from "effect"
import { TestClock } from "effect/testing"
import { NO_CUSTOM_CA } from "../domain/system/customCa.ts"
import { FileSystem } from "../services/FileSystem.ts"
import { testFileSystem } from "../test-utils/TestFileSystem.ts"
import { testSettingsStore } from "../test-utils/TestSettingsFile.ts"
import type { CustomCaView } from "./protocol.ts"
import { TrustedCustomCa, trustedCustomCaView } from "./trustedCustomCa.ts"

const FIXTURES = path.resolve(import.meta.dir, "../../../../testdata/test-fixtures/tls")
const CA = readFileSync(path.join(FIXTURES, "ca.pem"))
const CA_NAME = "Runbooks TLS Test Fixture CA"

describe("trustedCustomCaView", () => {
  const A: CustomCaView = { path: "/certs/a.pem", certificates: [] }
  const B: CustomCaView = { path: "/certs/b.pem", certificates: [], error: "No certificates." }
  const C: CustomCaView = { path: "/certs/c.pem", certificates: [] }

  const waiting = (
    trusted: SubscriptionRef.SubscriptionRef<CustomCaView>,
    setting: () => string | null,
  ) =>
    Effect.gen(function* () {
      const compared = yield* Deferred.make<void>()
      const released = yield* Deferred.make<void>()
      const fiber = yield* trustedCustomCaView(
        SubscriptionRef.changes(trusted).pipe(
          Stream.ensuring(Deferred.succeed(released, undefined)),
        ),
        Effect.sync(setting).pipe(Effect.tap(() => Deferred.succeed(compared, undefined))),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(compared)
      return { fiber, released }
    })

  const onTestClock = <A>(test: Effect.Effect<A>) =>
    Effect.runPromise(test.pipe(Effect.provide(TestClock.layer())))

  it("answers as soon as main's read of the file the setting names lands, with the clock never moved", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        const { fiber } = yield* waiting(trusted, () => "/certs/b.pem")
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* SubscriptionRef.set(trusted, B)
        expect(yield* Fiber.join(fiber)).toEqual(B)
      }),
    ))

  it("reads the setting again at each of main's reads, so one moved on since it asked doesn't hold it", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        let setting = "/certs/b.pem"
        const { fiber } = yield* waiting(trusted, () => setting)
        setting = "/certs/c.pem"
        yield* SubscriptionRef.set(trusted, C)
        expect(yield* Fiber.join(fiber)).toEqual(C)
      }),
    ))

  it("answers what is trusted at the bound when main never reads the file the setting names", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        const { fiber, released } = yield* waiting(trusted, () => "/certs/b.pem")
        yield* TestClock.adjust(4_999)
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(1)
        expect(yield* Fiber.join(fiber)).toEqual(A)
        yield* Deferred.await(released)
      }),
    ))

  it("ends on an interrupt during the wait, and lets go of main's changes", () =>
    onTestClock(
      Effect.gen(function* () {
        const trusted = yield* SubscriptionRef.make(A)
        const { fiber, released } = yield* waiting(trusted, () => "/certs/b.pem")
        yield* Fiber.interrupt(fiber)
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
        yield* Deferred.await(released)
      }),
    ))

  it("answers at once what is trusted of the file the setting names, or nothing with none set", () =>
    onTestClock(
      Effect.gen(function* () {
        expect(
          yield* trustedCustomCaView(Stream.make(A, B), Effect.succeed("/certs/a.pem")),
        ).toEqual(A)
        expect(yield* trustedCustomCaView(Stream.make(NO_CUSTOM_CA), Effect.succeed(null))).toEqual(
          NO_CUSTOM_CA,
        )
      }),
    ))

  it("answers the last it was given, at once, when the changes end without the file the setting names", () =>
    onTestClock(
      Effect.gen(function* () {
        expect(
          yield* trustedCustomCaView(Stream.make(A, C), Effect.succeed("/certs/b.pem")),
        ).toEqual(C)
      }),
    ))
})

describe("TrustedCustomCa.readingTheFile", () => {
  it("reads the file the settings name as each subscriber subscribes, and gives nothing after", async () => {
    const files = Layer.succeed(FileSystem, testFileSystem({ "/certs/ca.pem": CA.toString() }))
    const views = (caBundleFile: string | null) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const trusted = yield* TrustedCustomCa
          return Array.from(yield* Stream.runCollect(trusted.changes))
        }).pipe(
          Effect.provide(TrustedCustomCa.readingTheFile),
          Effect.provide(Layer.merge(testSettingsStore({ caBundleFile }), files)),
        ),
      )
    const [named] = await views("/certs/ca.pem")
    expect(named?.path).toBe("/certs/ca.pem")
    expect(named?.certificates.map((c) => c.subject)).toEqual([CA_NAME])
    expect(await views(null)).toEqual([NO_CUSTOM_CA])
  })
})
