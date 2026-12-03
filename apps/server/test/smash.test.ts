/**
 * The Smash module on the server, end to end without a browser: the seeded
 * night goes in through the detector's entry point, the projections run on
 * a real Postgres, and the pages' API is called over real HTTP with the
 * typed client the web app uses.
 *
 * The tests in this file follow one night from its live run to the offline
 * run that replaces it, in order.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as PgClient from "@effect/sql-pg/PgClient";
import { MatchStarted, coreEvents, newId, type AssembledTrack, type Id, type User } from "@smash-clips/core";
import { SmashHttpApi, type SmashMatch } from "@smash-clips/module-smash";
import * as Effect from "effect/Effect";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServer } from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MatchCommandsDirect, PlayerCommandsDirect, SessionCommandsDirect } from "../src/domain/index.ts";
import { AdminOnlyLive, AuthenticatedLive } from "../src/http/middleware.ts";
import { sessionDetail } from "../src/http/views.ts";
import { ModuleApisLive, ModuleServicesLive } from "../src/modules/installed.ts";
import { ProjectionRunner, readModelsPostgres } from "../src/projections/index.ts";
import { appendTo } from "../src/projections/testSupport.ts";
import {
  MISREAD,
  SEED_PEOPLE,
  offlineRunId,
  seedPlayerId,
  seedSmashGames,
  seedSmashPeople,
  seedUserId,
  smashNightGames,
} from "../src/seed/smashNight.ts";
import { Auth, type AuthShape } from "../src/services/Auth.ts";
import { MatchCommands, SessionCommands } from "../src/services/Commands.ts";
import { Highlights } from "../src/services/Highlights.ts";
import { ReadModels } from "../src/services/ReadModels.ts";
import { SmashReads } from "../src/smash/index.ts";
import { EventStoreMemory } from "../src/testing/EventStoreMemory.ts";
import { freshDatabase } from "../src/testing/postgres.ts";

const users: Record<string, User> = {
  admin: { id: "u-admin", name: "Ada", email: "ada@example.test", role: "admin" },
  member: { id: "u-member", name: "Mel", email: "mel@example.test", role: "member" },
  guest: { id: "u-guest", name: "Gus", email: "gus@example.test", role: "guest" },
};
type Who = keyof typeof users | "nobody";

const unused = Effect.die("not used by these tests");
const authFake: AuthShape = {
  signInOptions: { discord: false },
  handler: async () => new Response(null, { status: 404 }),
  userFromHeaders: (headers) =>
    Effect.sync(() => Object.values(users).find((user) => headers.get("cookie") === `session=${user.id}`)),
  listUsers: unused,
  setRole: () => unused,
  listInvites: unused,
  createInvite: () => unused,
  revokeInvite: () => unused,
  bootstrapAdmin: () => unused,
};

const services = Layer.mergeAll(ModuleServicesLive, SessionCommandsDirect, PlayerCommandsDirect, MatchCommandsDirect).pipe(
  Layer.provideMerge(readModelsPostgres({ pollInterval: "20 millis" })),
  Layer.provideMerge(Layer.mergeAll(EventStoreMemory, PgClient.layer({ url: Redacted.make(freshDatabase().url) }))),
);
const runtime = ManagedRuntime.make(
  HttpRouter.serve(ModuleApisLive.pipe(Layer.provide([AuthenticatedLive, AdminOnlyLive])), { disableListenLog: true }).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provideMerge(Layer.succeed(Auth, authFake)),
    Layer.provideMerge(services),
  ),
);
const run = runtime.runPromise;

let baseUrl = "";
beforeAll(async () => {
  const address = await run(Effect.map(Effect.service(HttpServer), (server) => server.address));
  if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(() => runtime.dispose());

const clientAs = (who: Who) =>
  HttpApiClient.make(SmashHttpApi, {
    baseUrl,
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.setHeaders(who === "nobody" ? {} : { cookie: `session=${users[who]!.id}` }),
    ),
  }).pipe(Effect.provide(FetchHttpClient.layer));
type Client = Effect.Success<ReturnType<typeof clientAs>>;
const call = <A>(who: Who, use: (client: Client) => Effect.Effect<A, unknown>) => Effect.runPromise(clientAs(who).pipe(Effect.flatMap(use)));
const failure = (who: Who, use: (client: Client) => Effect.Effect<unknown, unknown>) =>
  Effect.runPromise(clientAs(who).pipe(Effect.flatMap(use), Effect.flip, Effect.map((error) => (error as { _tag?: string })._tag)));

const DURATION = 600;
const games = smashNightGames(DURATION);
const sessionId = newId();
const gameTrack = newId();
const system = { cause: { _tag: "System" as const } };
const track = (label: string, kind: AssembledTrack["kind"], ownerUserId?: string, trackId: Id = newId()): AssembledTrack => ({
  trackId,
  kind,
  label,
  offset: 0,
  original: `sessions/${sessionId}/original/${trackId}.mp4`,
  width: 640,
  height: 480,
  hasAudio: kind === "game",
  ...(ownerUserId === undefined ? {} : { ownerUserId }),
});
const tracks = [track("Game", "game", undefined, gameTrack), ...SEED_PEOPLE.map((person) => track(person.displayName, "camera", seedUserId(person.displayName)))];

/** A ready session of the given module, with no media behind it. */
const makeSession = (id: Id, title: string, startedAt: string, moduleId?: string) =>
  Effect.gen(function* () {
    const sessions = yield* SessionCommands;
    const start = new Date(startedAt);
    yield* sessions.start({ sessionId: id, title, startedAt: start, ...(moduleId === undefined ? {} : { moduleId }) }, system);
    yield* sessions.end(id, { endedAt: new Date(start.getTime() + DURATION * 1000) }, system);
    yield* sessions.assemble(id, { duration: DURATION, referenceTrackId: gameTrack, tracks }, system);
  });

const matches = () => call("member", (client) => client.smash.matches({ params: { sessionId } }));
const stats = () => call("member", (client) => client.smash.stats());
const shelly = seedPlayerId("Shelly");
const szunami = seedPlayerId("Szunami");
const pprct = seedPlayerId("Pprct");

/** What must not change when a better run replaces a worse one. */
let liveIds: ReadonlyArray<Id> = [];

describe("the live run of a seeded night", () => {
  beforeAll(() =>
    run(
      Effect.gen(function* () {
        yield* seedSmashPeople;
        yield* makeSession(sessionId, "Smash night", "2026-11-27T20:00:00Z", "smash");
        yield* seedSmashGames({ sessionId, feedId: gameTrack, duration: DURATION, stage: "live" });
      }),
    ),
  );

  it("lists the games in order, the one that never was among them", async () => {
    const list = await matches();
    liveIds = list.map((match) => match.id);
    expect(list.map((match) => match.mode)).toEqual(["1v1", "1v1", "ffa", "2v2", "1v1", "ffa", undefined]);
    expect(list.every((match) => match.runId === "live" && !match.deleted)).toBe(true);
    // The second game's "GO!" was heard late.
    expect(list[1]!.startedAt).toBeCloseTo(games[1]!.start + 1.4);
    expect(list.at(-1)).toMatchObject({ players: [], kos: [] });
    expect(list[0]).toMatchObject({ stage: "battlefield", resultsRead: true });
    expect(list[0]!.players).toMatchObject([
      { name: "shelly", playerId: shelly, displayName: "Shelly", character: "roy", place: 1 },
      { name: "szunami", playerId: szunami, displayName: "Szunami", character: "mii-brawler", place: 2 },
    ]);
    // KOs the live run missed were made up for from the stock counts: nobody lost more or fewer than they did.
    for (const [index, game] of games.entries()) {
      expect(list[index]!.players.map((player) => player.falls), `game ${index + 1}`).toEqual(
        game.players.map((player) => game.kos.filter((ko) => ko.port === player.port).length),
      );
    }
    expect(list.some((match) => match.kos.some((ko) => ko.inferred === true))).toBe(true);
  });

  it("has the seed's fix on the misread fighter, and no winner for the game nobody won", async () => {
    const list = await matches();
    expect(list[MISREAD.game]).toMatchObject({ corrected: true, resultsRead: false });
    expect(list[MISREAD.game]!.players[MISREAD.port - 1]).toMatchObject({ character: "mii-brawler" });
    // The stocks say who won that one even without its results screen.
    expect(list[MISREAD.game]!.players.map((player) => player.place).sort()).toEqual([1, 2, 3]);
    expect(list[2]!.players.map((player) => player.place)).toEqual([undefined, undefined, undefined]);
    expect(list[2]!.players.map((player) => player.name)).toEqual(["shelly", "szunami", "pprct."]);
  });

  it("asks who the unknown nicknames are, and rates only the games where everyone is known", async () => {
    expect(await call("admin", (client) => client.smashAdmin.unknownNames())).toEqual([
      { name: "pprct.", games: 5, lastSessionId: sessionId },
      { name: "tk", games: 1, lastSessionId: sessionId },
    ]);
    const before = await stats();
    // Six real games and the ghost; the ghost has no players, so it is not counted.
    expect(before.games).toBe(6);
    expect(before.players.map((player) => [player.displayName, player.rating?.games])).toEqual([["Shelly", 1], ["Szunami", 1]]);
    expect(before.players.find((player) => player.playerId === shelly)).toMatchObject({ games: 5, oneVsOne: { wins: 1, losses: 1 } });
    expect(before.headToHead).toEqual([{ a: shelly, b: szunami, aWins: 1, bWins: 0 }]);
  });

  it("an admin says who a nickname is, and every game it is in follows", async () => {
    expect(await failure("member", (client) => client.smashAdmin.unknownNames())).toBe("Forbidden");
    expect(await failure("member", (client) => client.smashAdmin.addNickname({ params: { playerId: pprct }, payload: { name: "pprct." } }))).toBe("Forbidden");
    expect(await failure("admin", (client) => client.smashAdmin.addNickname({ params: { playerId: newId() }, payload: { name: "x" } }))).toBe("NotFound");
    expect(await failure("admin", (client) => client.smashAdmin.addNickname({ params: { playerId: pprct }, payload: { name: "   " } }))).toBe("BadRequest");

    expect(await call("admin", (client) => client.smashAdmin.addNickname({ params: { playerId: pprct }, payload: { name: " pprct. " } }))).toEqual({
      id: pprct,
      displayName: "Pprct",
      hasAccount: true,
      nicknames: ["pprct."],
    });
    const guest = await call("admin", (client) => client.smashAdmin.addGuest({ payload: { displayName: "TK", nickname: "tk" } }));
    expect(guest).toMatchObject({ displayName: "TK", hasAccount: false, nicknames: ["tk"] });
    // A second nickname for the same person.
    await call("admin", (client) => client.smashAdmin.addNickname({ params: { playerId: shelly }, payload: { name: "Shells" } }));

    expect(await call("admin", (client) => client.smashAdmin.unknownNames())).toEqual([]);
    const people = await call("member", (client) => client.smash.people());
    expect(people.map((person) => [person.displayName, person.nicknames])).toEqual([
      ["Shelly", ["shelly", "Shells"]],
      ["Szunami", ["szunami"]],
      ["Pprct", ["pprct."]],
      ["TK", ["tk"]],
    ]);
    const list = await matches();
    expect(list[1]!.players[1]).toMatchObject({ name: "pprct.", playerId: pprct, displayName: "Pprct" });
    expect(list[3]!.players.map((player) => player.displayName)).toEqual(["Shelly", "Szunami", "Pprct", "TK"]);
    // Now every game with a result can be rated: five of the six (one had no winner).
    const after = await stats();
    expect(after.players.map((player) => player.rating?.games)).toEqual(expect.arrayContaining([4, 4, 4, 1]));
    expect(after.duos).toHaveLength(2);
    expect(after.players.find((player) => player.playerId === pprct)?.freeForAll.games).toBe(1);
  });

  it("a member fixes a match, and the stats follow", async () => {
    const list = await matches();
    const nobodyWon = list[2]!;
    const before = await stats();
    expect(before.players.find((player) => player.playerId === szunami)!.freeForAll).toEqual({ games: 1, placements: expect.any(Array) });

    const fixed = await call("member", (client) =>
      client.smash.correct({
        params: { matchId: nobodyWon.id },
        payload: { places: [{ port: 1, place: 2 }, { port: 2, place: 1 }, { port: 3, place: 3 }], stage: "Smashville" },
      }),
    );
    expect(fixed).toMatchObject({ id: nobodyWon.id, corrected: true, stage: "smashville" });
    expect(fixed.players.map((player) => player.place)).toEqual([2, 1, 3]);

    const after = await stats();
    const of = (all: typeof after, playerId: Id) => all.players.find((player) => player.playerId === playerId)!;
    expect(of(after, szunami).freeForAll.games).toBe(2);
    expect(of(after, szunami).freeForAll.placements[0]).toBe(of(before, szunami).freeForAll.placements[0]! + 1);
    expect(of(after, szunami).rating!.games).toBe(of(before, szunami).rating!.games + 1);
    expect(of(after, szunami).rating!.ordinal).toBeGreaterThan(of(before, szunami).rating!.ordinal);
    expect(after.stages.find((stage) => stage.stage === "smashville")!.games).toBe(2);
  });

  it("refuses a fix that makes no sense, a match that is not there, and people who may not", async () => {
    const [first] = await matches();
    const correct = (who: Who, matchId: Id, payload: Parameters<Client["smash"]["correct"]>[0]["payload"]) =>
      failure(who, (client) => client.smash.correct({ params: { matchId }, payload }));
    expect(await correct("member", first!.id, {})).toBe("BadRequest");
    expect(await correct("member", first!.id, { endedAt: 1 })).toBe("BadRequest");
    expect(await correct("member", first!.id, { places: [{ port: 1, place: 1 }] })).toBe("BadRequest");
    expect(await correct("member", newId(), { deleted: true })).toBe("NotFound");
    expect(await correct("guest", first!.id, { deleted: true })).toBe("Forbidden");
    expect(await correct("nobody", first!.id, { deleted: true })).toBe("Unauthorized");
    expect(await failure("nobody", (client) => client.smash.stats())).toBe("Unauthorized");
    expect(await failure("member", (client) => client.smash.matches({ params: { sessionId: newId() } }))).toBe("NotFound");
    // A body that is not a correction at all.
    const response = await fetch(`${baseUrl}/api/smash/matches/${first!.id}/correction`, {
      method: "POST",
      headers: { cookie: "session=u-member", "content-type": "application/json" },
      body: JSON.stringify({ mode: "5v5" }),
    });
    expect(response.status).toBe(400);
    expect((await matches())[0]!.corrected).toBe(false);
  });

  it("a deleted match leaves the generic list and the stats, stays in the Smash list, and can be put back", async () => {
    const ghost = (await matches()).at(-1)!;
    const core = () => run(Effect.flatMap(Effect.service(ReadModels), (read) => read.getSession(sessionId)));
    expect((await core())!.matches).toHaveLength(7);
    expect(await call("member", (client) => client.smash.correct({ params: { matchId: ghost.id }, payload: { deleted: true } }))).toMatchObject({ deleted: true });
    expect((await core())!.matches.map((match) => match.id)).toEqual(liveIds.slice(0, 6));
    expect((await matches()).map((match) => match.deleted)).toEqual([false, false, false, false, false, false, true]);
    await call("member", (client) => client.smash.correct({ params: { matchId: ghost.id }, payload: { deleted: false } }));
    expect((await core())!.matches).toHaveLength(7);
    // The generic list shows each match as corrected: the second game's mode and the run's start.
    expect((await core())!.matches[1]).toEqual({ id: liveIds[1], sessionId, startedAt: games[1]!.start + 1.4, endedAt: games[1]!.end, mode: "1v1" });
  });
});

describe("the offline run replaces the live one", () => {
  let before: ReadonlyArray<SmashMatch> = [];
  beforeAll(async () => {
    before = await matches();
    await run(seedSmashGames({ sessionId, feedId: gameTrack, duration: DURATION, stage: "offline" }));
  });

  it("the games keep their ids, the game that never was is gone, and every fix is still there", async () => {
    const list = await matches();
    expect(list.map((match) => match.id)).toEqual(liveIds.slice(0, 6));
    expect(list.every((match) => match.runId === offlineRunId(sessionId))).toBe(true);
    expect(list.map((match) => [match.startedAt, match.endedAt])).toEqual(games.map((game) => [game.start, game.end]));
    // The seed's fix and the member's.
    expect(list[MISREAD.game]!.players[MISREAD.port - 1]!.character).toBe("mii-brawler");
    expect(list[2]).toMatchObject({ stage: "smashville", corrected: true });
    expect(list[2]!.players.map((player) => player.place)).toEqual([2, 1, 3]);
    // What only the offline run saw: the fifth game's results screen, and every KO as it happened.
    expect(before[4]!.resultsRead).toBe(false);
    expect(list[4]!.resultsRead).toBe(true);
    expect(list.map((match) => match.kos.length)).toEqual(games.map((game) => game.kos.length));
    expect(list.every((match) => match.kos.every((ko) => ko.inferred !== true))).toBe(true);
    expect(list.flatMap((match) => match.notes)).toEqual([]);
    const core = await run(Effect.flatMap(Effect.service(ReadModels), (read) => read.getSession(sessionId)));
    expect(core!.matches.map((match) => [match.id, match.startedAt])).toEqual(games.map((game, index) => [liveIds[index], game.start]));
  });

  it("sending the whole night again changes nothing", async () => {
    const snapshot = [await matches(), await stats()];
    await run(seedSmashGames({ sessionId, feedId: gameTrack, duration: DURATION, stage: "offline" }));
    expect(await run(Effect.flip(seedSmashGames({ sessionId, feedId: gameTrack, duration: DURATION, stage: "live" })))).toMatchObject({ _tag: "Rejected" });
    expect([await matches(), await stats()]).toEqual(snapshot);
  });

  it("every KO is a highlight with the two players' cameras, and the session's answer carries them", async () => {
    const { highlights, record } = await run(
      Effect.gen(function* () {
        const read = yield* ReadModels;
        const record = (yield* read.getSession(sessionId))!;
        return { record, highlights: yield* (yield* Highlights).forSession(record) };
      }),
    );
    expect(highlights).toHaveLength(games.reduce((sum, game) => sum + game.kos.length, 0));
    expect(highlights.map((each) => each.at)).toEqual([...highlights.map((each) => each.at)].sort((a, b) => a - b));
    const first = games[0]!.kos[0]!;
    expect(highlights[0]).toMatchObject({ at: first.at, label: first.port === 2 ? "Shelly (Roy) KO'd Szunami (Mii Brawler)" : "Szunami (Mii Brawler) KO'd Shelly (Roy)" });
    expect([...highlights[0]!.trackIds].sort()).toEqual([tracks[1]!.trackId, tracks[2]!.trackId].sort());
    const detail = await Effect.runPromise(sessionDetail(record, [], (key) => Effect.succeed(`https://bucket.example/${key}`), highlights));
    expect(detail.highlights).toHaveLength(highlights.length);
    expect(detail.highlights[0]).toEqual({ at: first.at, label: highlights[0]!.label, trackIds: highlights[0]!.trackIds });
  });

  it("rebuilding the projections from the log gives the same answers", async () => {
    const snapshot = [await matches(), await stats(), await call("admin", (client) => client.smashAdmin.unknownNames())];
    await run(
      Effect.gen(function* () {
        const runner = yield* ProjectionRunner;
        yield* runner.rebuild("smash");
        yield* runner.rebuild("matches");
        yield* (yield* ReadModels).caughtUp;
      }),
    );
    expect([await matches(), await stats(), await call("admin", (client) => client.smashAdmin.unknownNames())]).toEqual(snapshot);
  });
});

describe("what does not count", () => {
  it("a match in a session of no module is not a Smash match", async () => {
    const plain = newId();
    const matchId = newId();
    const gamesBefore = (await stats()).games;
    await run(
      Effect.gen(function* () {
        yield* makeSession(plain, "Board games", "2026-11-28T20:00:00Z");
        const live = yield* MatchCommands;
        yield* live.start({ matchId, sessionId: plain, startedAt: 10, mode: "catan" }, system);
        yield* live.end(matchId, { endedAt: 500 }, system);
        yield* (yield* ReadModels).caughtUp;
        const reads = yield* SmashReads;
        expect(yield* reads.sessionMatches(plain)).toBeUndefined();
        expect(yield* reads.match(matchId)).toBeUndefined();
        expect((yield* (yield* ReadModels).getSession(plain))?.matches).toEqual([{ id: matchId, sessionId: plain, startedAt: 10, endedAt: 500, mode: "catan" }]);
      }),
    );
    expect((await stats()).games).toBe(gamesBefore);
    expect(await failure("member", (client) => client.smash.correct({ params: { matchId }, payload: { deleted: true } }))).toBe("NotFound");
  });

  it("a second night adds to the stats, and deleting the session takes its games back out", async () => {
    const second = newId();
    const feed = newId();
    const before = await stats();
    await run(
      Effect.gen(function* () {
        yield* makeSession(second, "Second night", "2026-11-29T20:00:00Z", "smash");
        yield* seedSmashGames({ sessionId: second, feedId: feed, duration: DURATION });
      }),
    );
    const both = await stats();
    expect(both.games).toBe(before.games + 6);
    const shellyHistory = both.players.find((player) => player.playerId === shelly)!.rating!.history;
    expect(shellyHistory.map((each) => each.at)).toEqual([...shellyHistory.map((each) => each.at)].sort());

    await run(
      Effect.gen(function* () {
        yield* (yield* SessionCommands).delete(second, system);
        yield* (yield* ReadModels).caughtUp;
      }),
    );
    expect(await stats()).toEqual(before);
    expect(await failure("member", (client) => client.smash.matches({ params: { sessionId: second } }))).toBe("NotFound");
  });

  it("a late event of a run that was replaced does not bring its reading back", async () => {
    // A run that was replaced reports a start after all. The read side must not bring the match back.
    const list = await matches();
    await run(
      Effect.gen(function* () {
        const seq = yield* appendTo(
          `match/${list[0]!.id}`,
          coreEvents.make(MatchStarted, { matchId: list[0]!.id, sessionId, startedAt: 1, runId: "live" }, system),
        );
        yield* (yield* ReadModels).caughtUpTo(seq);
      }),
    );
    expect((await matches())[0]).toEqual(list[0]);
  });
});
