import {
  Arbitrary,
  Config,
  ConfigProvider,
  Effect,
  Formatter,
  Option,
  Predicate,
  Schema,
} from "effect"

export interface Tries<Kind extends string> {
  /** How many inputs are made: the same ones in each run of the tests, the smallest first. */
  readonly runs: number
  /** The fewest that must be of each kind, so that a property can't pass without meeting its case. */
  readonly least: Readonly<Record<Kind, number>>
  /** The longest list in an input that sets no length of its own. */
  readonly size?: number
  /** How long smaller inputs are looked for once one fails: less than the test's own limit, or bun ends it with no input named. */
  readonly shrinkMillis?: number
}

const byHand = Config.all({
  seed: Config.withDefault(Config.String("PROPERTY_SEED"), "runbooks"),
  runs: Config.option(Config.Int("PROPERTY_RUNS")),
})

const written = (input: unknown): string =>
  Formatter.format(input, { space: 2 }).replace(
    /[^\n -~]/gu,
    (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
  )

/**
 * Tries `property` on made inputs. It throws for one that is wrong, and gives the kind of case the input was, or nothing where it tested nothing.
 * PROPERTY_SEED makes other inputs and PROPERTY_RUNS more, by hand: for many more, give the test a longer limit of its own, as --timeout doesn't change it.
 */
export const holds = <A, Kind extends string>(
  inputs: Arbitrary.Arbitrary<A>,
  { runs: usual, least, size = 10, shrinkMillis = 2_000 }: Tries<Kind>,
  property: (input: A) => Kind | undefined | Promise<Kind | undefined>,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { seed, runs: asked } = yield* Effect.orDie(byHand.parse(ConfigProvider.fromEnv()))
      const runs = Option.getOrElse(asked, () => usual)
      const met = new Map<string, number>()
      const meet = (kind: Kind | undefined): boolean => {
        if (kind !== undefined) met.set(kind, (met.get(kind) ?? 0) + 1)
        return true
      }
      let lookUntil = Infinity
      const wrong = (error: unknown) => {
        lookUntil = Math.min(lookUntil, performance.now() + shrinkMillis)
        return error
      }
      const tried = (input: A): boolean | Effect.Effect<boolean, unknown> => {
        if (performance.now() >= lookUntil) return true
        try {
          const kind = property(input)
          return Predicate.isPromise(kind)
            ? Effect.map(Effect.tryPromise({ try: () => kind, catch: wrong }), meet)
            : meet(kind)
        } catch (error) {
          return Effect.fail(wrong(error))
        }
      }
      const result = yield* Arbitrary.checkEffect(inputs, tried, {
        runs,
        size,
        maxShrinks: 1_000,
        seed,
      })
      if (result._tag === "Falsified") {
        const input = result.shrunkInput
        return yield* Effect.die(
          new Error(
            [
              `Wrong for input ${result.runs} of ${runs}, from the seed "${seed}". The smallest input found:`,
              written(input),
              ...(Predicate.isString(input) && input.includes("\n") ? ["As text:", input] : []),
            ].join("\n"),
            { cause: result.failure._tag === "PropertyError" ? result.failure.error : undefined },
          ),
        )
      }
      if (result._tag !== "Passed")
        return yield* Effect.die(new Error(Arbitrary.formatCheckFailure(result)))
      for (const [kind, fewest] of Object.entries<number>(least)) {
        const wanted = Math.floor((fewest * runs) / usual)
        const came = met.get(kind) ?? 0
        if (runs >= usual && came < wanted)
          return yield* Effect.die(
            new Error(`Only ${came} of ${runs} inputs were of the kind "${kind}", not ${wanted}.`),
          )
      }
    }),
  )

export const between = (minimum: number, maximum: number): Arbitrary.Arbitrary<number> =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))

/** One of `values`, a smaller input holding the first. `Schema.Literals` makes no smaller input. */
export const oneOf = <const A>(values: ReadonlyArray<A>): Arbitrary.Arbitrary<A> =>
  Arbitrary.map(between(0, values.length - 1), (at) => values[at]!)

export const anyOf = <A>(...made: ReadonlyArray<Arbitrary.Arbitrary<A>>): Arbitrary.Arbitrary<A> =>
  Arbitrary.flatMap(oneOf(made), (one) => one)

export const textOf = (
  parts: ReadonlyArray<string>,
  maxLength: number,
  minLength = 0,
): Arbitrary.Arbitrary<string> =>
  Arbitrary.map(Arbitrary.array(oneOf(parts), { minLength, maxLength }), (each) => each.join(""))
