/**
 * The command line for making a test session.
 *
 * This file does not decide what it writes to. An entry point passes the
 * Layers for `SessionCommands` and `MediaStore` and runs the result:
 *
 * @example
 * // seed-local.ts
 * import * as Effect from "effect/Effect";
 * import * as Layer from "effect/Layer";
 * import { seedCli } from "./cli.ts";
 * Effect.runPromise(seedCli(Layer.mergeAll(SessionCommandsDirect, MediaStoreLocal("./media"))));
 *
 * // node seed-local.ts --title "Friday" --duration 20 --cameras 3 --mics 2
 */
import { Id } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { parseArgs } from "node:util";
import type { SessionCommands } from "../services/Commands.ts";
import type { MediaStore } from "../services/MediaStore.ts";
import { seedSession, type SeedError, type SeedOptions } from "./seedSession.ts";

export const SEED_USAGE = `Make a test session.

  --title <text>       the session's title (default "Test session")
  --duration <seconds> length of the media (default 4)
  --cameras <count>    number of cameras (default 2)
  --mics <count>       number of mics (default 2)
  --session <uuid>     reuse a session id; repeating a seed changes nothing
  --module <id>        the game module for the session (default none)`;

/** The options were not understood. `message` says why and how to call it. */
export class SeedUsageError extends Schema.TaggedError<SeedUsageError>()("SeedUsageError", {
  message: Schema.String,
}) {}

const labels = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);

/** Command-line arguments as seed options, or a sentence saying what is wrong with them. */
export const parseSeedArgs = (argv: ReadonlyArray<string>): SeedOptions | string => {
  let values: Record<string, string | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      options: {
        title: { type: "string" },
        duration: { type: "string" },
        cameras: { type: "string" },
        mics: { type: "string" },
        session: { type: "string" },
        module: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }

  const count = (name: "cameras" | "mics"): number | string | undefined => {
    const text = values[name];
    if (text === undefined) return undefined;
    // An upper bound keeps a typo from starting a hundred encodes.
    return /^\d+$/.test(text) && Number(text) <= 16 ? Number(text) : `--${name} must be a whole number from 0 to 16`;
  };
  const cameras = count("cameras");
  if (typeof cameras === "string") return cameras;
  const mics = count("mics");
  if (typeof mics === "string") return mics;

  let duration: number | undefined;
  if (values.duration !== undefined) {
    duration = Number(values.duration);
    if (!Number.isFinite(duration) || duration <= 0) return "--duration must be a number of seconds above 0";
  }
  if (values.title !== undefined && (values.title.length < 1 || values.title.length > 100)) {
    return "--title must be 1 to 100 characters";
  }
  if (values.session !== undefined && !Schema.is(Id)(values.session)) return "--session must be a UUID";

  return {
    ...(values.title === undefined ? {} : { title: values.title }),
    ...(duration === undefined ? {} : { duration }),
    ...(cameras === undefined ? {} : { cameras: labels("Camera", cameras) }),
    ...(mics === undefined ? {} : { mics: labels("Mic", mics) }),
    ...(values.session === undefined ? {} : { sessionId: Id.make(values.session) }),
    ...(values.module === undefined ? {} : { moduleId: values.module }),
  };
};

/**
 * Parse the arguments, seed a session against the given implementations,
 * print its id and return it.
 */
export const seedCli = <E>(
  layer: Layer.Layer<SessionCommands | MediaStore, E>,
  argv: ReadonlyArray<string> = process.argv.slice(2),
): Effect.Effect<Id, SeedUsageError | SeedError | E> =>
  Effect.gen(function* () {
    const options = parseSeedArgs(argv);
    if (typeof options === "string") {
      return yield* Effect.fail(new SeedUsageError({ message: `${options}\n\n${SEED_USAGE}` }));
    }
    const sessionId = yield* seedSession(options).pipe(Effect.provide(layer));
    yield* Effect.sync(() => console.log(`Seeded session ${sessionId}`));
    return sessionId;
  });
