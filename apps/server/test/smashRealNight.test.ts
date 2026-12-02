/**
 * The real night: the detector's observations of the one night of footage
 * there is (2026-11-30, 30 games), sent through the Smash module's rules by
 * `Detection.observe` with the event log and the projections on a real
 * Postgres, and the matches the site would show compared with what is known
 * of that night (`compareNight` in the module).
 *
 * The footage is not in the repository. Without it this file is skipped,
 * and says so. To run it:
 *
 *   (cd crates/smash-detect && cargo build --release)
 *   SMASH_FOOTAGE=~/.local/share/smash-clips-footage/2026-11-30-3s pnpm vitest run apps/server/test/smashRealNight.test.ts
 *
 * That decodes the whole night twice (about four minutes each on a desktop):
 * once at five pictures a second, as the offline pass does, and once through
 * the live path at one picture a second (`smash-detect frames | smash-detect
 * live`). To use observations saved earlier instead, set
 * `SMASH_OFFLINE_OBSERVATIONS` and `SMASH_LIVE_OBSERVATIONS` to the files
 * (JSON lines). The report is printed, and written to `SMASH_REPORT` when
 * that is set.
 *
 * Every number asserted here was measured on this one night, the night the
 * detector's reference pictures and sounds were cut from.
 */
import * as PgClient from "@effect/sql-pg/PgClient";
import { newId, type AssembledTrack, type Id, type Observation } from "@smash-clips/core";
import { SMASH_MODULE_ID, compareNight, recordedKinds, reportNight, truthOf } from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MatchCommandsDirect, PlayerCommandsDirect, SessionCommandsDirect } from "../src/domain/index.ts";
import { EventStoreMigrations, EventStorePostgres } from "../src/eventstore/index.ts";
import { ModuleServicesLive } from "../src/modules/installed.ts";
import { readModelsPostgres } from "../src/projections/index.ts";
import { PlayerCommands, SessionCommands } from "../src/services/Commands.ts";
import { Detection } from "../src/services/Detection.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { SmashReads } from "../src/smash/index.ts";
import { freshDatabase } from "../src/testing/postgres.ts";

const root = join(import.meta.dirname, "../../..");
const footage = process.env["SMASH_FOOTAGE"];
const recording = footage === undefined ? undefined : join(footage, "game-preview.mp4");
const detector = join(root, "crates/smash-detect/target/release/smash-detect");
const saved = { offline: process.env["SMASH_OFFLINE_OBSERVATIONS"], live: process.env["SMASH_LIVE_OBSERVATIONS"] };

const missing =
  footage === undefined
    ? "set SMASH_FOOTAGE to the directory with game-preview.mp4 and session.json"
    : !existsSync(join(footage, "session.json"))
      ? `no session.json in ${footage}`
      : saved.offline !== undefined && saved.live !== undefined
        ? undefined
        : !existsSync(recording!)
          ? `no game-preview.mp4 in ${footage}`
          : !existsSync(detector)
            ? "the detector is not built (cargo build --release in crates/smash-detect)"
            : undefined;

const lines = (text: string): ReadonlyArray<Observation> =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Observation);

/** The offline pass: the whole recording at five pictures a second. */
const detectOffline = (): ReadonlyArray<Observation> =>
  saved.offline !== undefined
    ? lines(readFileSync(saved.offline, "utf8"))
    : lines(execFileSync(detector, [recording!, "--threads", "4"], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] }));

/** The live path on the same file: pictures at one a second and sound, through the stream a live reader writes. */
const detectLive = (): ReadonlyArray<Observation> => {
  if (saved.live !== undefined) return lines(readFileSync(saved.live, "utf8"));
  const piped = spawnSync("sh", ["-c", `"${detector}" frames "${recording}" --fps 1 --threads 4 | "${detector}" live --rate 1`], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return lines(piped.stdout);
};

const DURATION = 6859.1;
const NICKNAMES = ["shelly", "szunami", "pprct."] as const;
const system = { cause: { _tag: "System" as const } };

describe.skipIf(missing !== undefined)(`the real night of 2026-11-30${missing === undefined ? "" : ` (skipped: ${missing})`}`, () => {
  const postgres = PgClient.layer({ url: Redacted.make(missing === undefined ? freshDatabase().url : "postgres://unused") });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(ModuleServicesLive, SessionCommandsDirect, PlayerCommandsDirect, MatchCommandsDirect).pipe(
      Layer.provideMerge(readModelsPostgres({ pollInterval: "20 millis" })),
      Layer.provideMerge(EventStorePostgres.pipe(Layer.provideMerge(EventStoreMigrations))),
      Layer.provideMerge(postgres),
    ),
  );
  afterAll(() => runtime.dispose());

  const sessionId = newId();
  const feedId = newId();
  const truth = () =>
    truthOf(
      JSON.parse(readFileSync(join(footage!, "session.json"), "utf8")),
      JSON.parse(readFileSync(join(root, "crates/smash-detect/eval/2026-11-30.eyes.json"), "utf8")),
    );

  /** Send a run's observations as a sender would: in batches, without the kinds nothing is recorded for. */
  const send = (runId: string, observations: ReadonlyArray<Observation>) =>
    Effect.gen(function* () {
      const detection = yield* Detection;
      const wanted = observations.filter((each) => recordedKinds.includes(each.kind));
      let events = 0;
      for (let from = 0; from < wanted.length; from += 100) {
        const result = yield* detection.observe({
          sessionId, feedId, runId, moduleId: SMASH_MODULE_ID, observations: wanted.slice(from, from + 100),
        });
        events += result.events;
      }
      return { sent: wanted.length, dropped: observations.length - wanted.length, events };
    });

  const shown = Effect.gen(function* () {
    yield* (yield* ReadModels).caughtUp;
    return (yield* (yield* SmashReads).sessionMatches(sessionId)) ?? [];
  });

  it("the night as the site shows it: the live run, then the offline run that replaces it", { timeout: 1_800_000 }, async () => {
    const offline = detectOffline();
    const live = detectLive();
    const report: Array<string> = [];

    const result = await runtime.runPromise(
      Effect.gen(function* () {
        const players = yield* PlayerCommands;
        const sessions = yield* SessionCommands;
        for (const nickname of NICKNAMES) {
          const playerId = newId();
          yield* players.register({ playerId, displayName: nickname, userId: `eval:${nickname}` }, system);
          yield* players.linkOnlineName(playerId, { name: nickname, moduleId: SMASH_MODULE_ID }, system);
        }
        const start = new Date("2026-11-30T21:16:11-05:00");
        const track: AssembledTrack = {
          trackId: feedId, kind: "game", label: "Game", offset: 0,
          original: `sessions/${sessionId}/original/${feedId}.mp4`, width: 1280, height: 720, hasAudio: true,
        };
        yield* sessions.start({ sessionId, title: "11/30/16 3s", startedAt: start, moduleId: SMASH_MODULE_ID }, system);
        yield* sessions.end(sessionId, { endedAt: new Date(start.getTime() + DURATION * 1000) }, system);
        yield* sessions.assemble(sessionId, { duration: DURATION, referenceTrackId: feedId, tracks: [track] }, system);
        yield* (yield* ReadModels).caughtUp;

        // The night as it would look while it is on: the live run alone.
        const liveSent = yield* send("live", live);
        const liveMatches = yield* shown;

        // After the night: the offline run, which then counts instead.
        const runId = `offline-${newId()}`;
        const offlineSent = yield* send(runId, offline);
        const superseded = yield* (yield* Detection).supersede({ sessionId, runId });
        const offlineMatches = yield* shown;

        // The whole offline run again changes nothing.
        const again = yield* send(runId, offline);
        return { liveSent, liveMatches, offlineSent, offlineMatches, superseded, again, runId, afterRepeat: yield* shown };
      }),
    );

    const known = truth();
    const offlineNight = compareNight(result.offlineMatches, known);
    const liveNight = compareNight(result.liveMatches, known, { reference: result.offlineMatches });
    report.push(
      `Observations: live ${live.length} (${result.liveSent.sent} sent, ${result.liveSent.events} events), ` +
        `offline ${offline.length} (${result.offlineSent.sent} sent, ${result.offlineSent.dropped} damage numbers left out, ${result.offlineSent.events} events)`,
      "",
      reportNight("OFFLINE RUN (five pictures a second) against what is known", offlineNight),
      "",
      reportNight("LIVE RUN (one picture a second, sound continuous) against what is known; KOs against the offline run", liveNight),
    );
    const text = report.join("\n");
    console.log(text);
    if (process.env["SMASH_REPORT"] !== undefined) writeFileSync(process.env["SMASH_REPORT"], `${text}\n`);

    // The offline run replaced the live one, and kept its matches' ids.
    expect(result.superseded.supersededRunIds).toEqual(["live"]);
    expect(result.offlineMatches.every((match) => match.runId === result.runId)).toBe(true);
    const liveIds = new Set(result.liveMatches.map((match) => match.id));
    expect(result.offlineMatches.filter((match) => liveIds.has(match.id)).length).toBe(liveNight.summary.found);
    expect(result.again.events).toBe(0);
    expect(result.afterRepeat).toEqual(result.offlineMatches);

    // The offline run, as measured on this night.
    expect(offlineNight.summary).toMatchObject({
      known: 30, found: 30, extra: 0, ended: 30, startWithin1s: 30, endWithin2s: 30, mode: 30,
      ports: 66, names: 66, characters: 66, identified: 66,
      winnerShown: 30, winnerRight: 30, resultsKnown: 28, resultsRead: 28, placesRight: 30, kosFit: 30,
    });
    // The live run finds every game, its players and its winner too. Its KOs are what one picture a
    // second costs: on this night 27 of 30 games' KO lists fit the outcome, 145 of the offline run's 153
    // KOs were found within 3 s, 5 were extra (D47).
    expect(liveNight.summary).toMatchObject({
      known: 30, found: 30, extra: 0, ended: 30, startWithin1s: 30, endWithin2s: 30, mode: 30, names: 66, characters: 66,
      winnerShown: 30, winnerRight: 30, resultsRead: 28,
    });
    expect(liveNight.summary.kosFit).toBeGreaterThanOrEqual(27);
    expect(liveNight.summary.kosSame).toBeGreaterThanOrEqual(144);
    expect(liveNight.summary.kosExtra).toBeLessThanOrEqual(5);
  });
});
