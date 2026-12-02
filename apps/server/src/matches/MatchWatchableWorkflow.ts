/**
 * Making an ended match watchable, as a durable workflow (DECISIONS.md D39).
 * Off unless `MATCH_WORKFLOW=on`.
 *
 * It is here for two reasons: as the job itself, in a first thin form, and as
 * the pattern for the next job. It shows a workflow that is started by a
 * domain event (`MatchEnded`, through `workflows/triggers.ts`), keyed by the
 * thing it is about (the match's id, so a match found again by a later
 * detector run is the same run), that waits durably for something outside
 * itself, and that runs other workflows as its children.
 *
 * The steps, with what goes in and what is stored:
 *
 *   source/<n>      in:  the match's id
 *                   out: Ready { sessionId, from, to } | Live { ... } | NotYet | Gone
 *       Are the recordings that cover the match there to cut from? There
 *       are two ways for that to be so. The session has been assembled:
 *       `Ready`. Or, with the relay recording (`livePieces`), the night is
 *       still going and the relay's live pieces cover the match's stretch
 *       (`relay/livePieces.ts`): `Live`, with the tracks to cut. `NotYet`
 *       waits (a durable timer) and looks again.
 *
 *   encode-live     in:  sessionId, the range and the tracks of a `Live` source
 *                   out: the bucket key of the cut, or none
 *       Cuts the match from the live pieces into one file (the game's
 *       picture and every sound), seconds after the match ended instead of
 *       after the night, and records it (`MatchCutMade`), which is what the
 *       room page and the session page show. Done once per run. While the
 *       pieces do not cover the match yet, the looks come seconds apart
 *       (`liveWaitSeconds`), not two minutes. The run then goes on waiting for
 *       the assembled session, and the steps below follow as they always did.
 *
 *   encode-range    in:  sessionId, from, to
 *                   out: the id of the clip that is the whole match, or none
 *       Encodes the match's stretch of the recordings. Today it asks for an
 *       ordinary clip of that stretch (game, cameras, every sound) under an
 *       id made from the match's id, and the clip's own workflow renders it
 *       as this run's child: same turn-taking, same renderer and fallback,
 *       and the result is on the site like any clip. With the new recorder
 *       it would encode from the pieces instead, and need not be a clip.
 *
 *   highlights      in:  sessionId, from, to
 *                   out: the ids of the clips asked for
 *       Asks for a clip of each of the match's highlights, as the session's
 *       game module sees them (for Smash, every KO). Each is rendered as a
 *       child too, one after another.
 *
 * A clip that fails to render does not fail the match's run: the failure is
 * on the clip, where the site shows it.
 */
import { Id } from "@smash-clips/core";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DurableClock from "effect/workflow/DurableClock";
import * as Workflow from "effect/workflow/Workflow";
import type { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import { ClipRenderWorkflow } from "../clipper/ClipRenderWorkflow.ts";
import { ClipCommands, type ClipCommandsShape, MatchCommands, type MatchCommandsShape } from "../services/Commands.ts";
import { cutLiveRange, readLiveTracks } from "../relay/liveCut.ts";
import { liveSourceFor } from "../relay/livePieces.ts";
import { Highlights, type HighlightsShape } from "../services/Highlights.ts";
import { MediaStore, mediaKeys, type MediaStoreShape } from "../services/MediaStore.ts";
import { ReadModels, type ReadModelsShape } from "../services/ReadModels.ts";
import { Attempt, runKey, step, StepFailed } from "../workflows/steps.ts";
import { cutRange, highlightClips, liveWaitSeconds, matchClip, type PlannedClip, type TimeRange } from "./watchable.ts";

// ---------------------------------------------------------------------------
// The workflow and what its steps store
// ---------------------------------------------------------------------------

export const MatchWatchableWorkflow = Workflow.make("MatchWatchable", {
  payload: { matchId: Id, attempt: Attempt },
  success: Schema.Literals(["watchable", "skipped"]),
  error: StepFailed,
  idempotencyKey: ({ matchId, attempt }) => runKey(matchId, attempt),
})
  // A step that fails parks the run for an admin instead of ending it.
  .annotate(Workflow.SuspendOnFailure, true);

const Source = Schema.Union([
  Schema.Struct({ _tag: Schema.tag("Ready"), sessionId: Id, from: Schema.Number, to: Schema.Number }),
  /** The night is still going and its live pieces cover the match. Times are Unix milliseconds on the relay's clock. */
  Schema.Struct({
    _tag: Schema.tag("Live"),
    sessionId: Id,
    fromMs: Schema.Number,
    toMs: Schema.Number,
    tracks: Schema.Array(Schema.Struct({ trackId: Schema.String, media: Schema.Literals(["video", "audio"]) })),
  }),
  /** `live`: the night is still going and its live pieces do not cover the match yet; the next look comes soon. */
  Schema.Struct({ _tag: Schema.tag("NotYet"), live: Schema.optionalKey(Schema.Literal(true)) }),
  Schema.Struct({ _tag: Schema.tag("Gone") }),
]);

const Encoded = Schema.Struct({ clipId: Schema.NullOr(Id) });
/** The bucket key of a match cut from the live pieces, or nothing when there was no picture to cut. Never a link. */
const Cut = Schema.Struct({ key: Schema.NullOr(Schema.String) });
const Asked = Schema.Struct({ clipIds: Schema.Array(Id) });

/** Who asked for the clips this workflow makes: nobody's user id. */
export const MATCH_WORKFLOW_USER = "system:match-workflow";

export interface MatchWatchableOptions {
  /** How long to wait before looking again for recordings that are not there yet. Default 2 minutes. */
  readonly waitSeconds?: number;
  /** After this many looks the run is parked for a person. Default 720: a day at the default wait. */
  readonly maxLooks?: number;
  /** The most highlights of one match that are made into clips. Default 5. */
  readonly maxHighlights?: number;
  /**
   * The relay records the nights: a match is also cut from the live pieces
   * while its night is still going. Needs `liveStore`. Default false.
   */
  readonly livePieces?: boolean;
  /** How long a track's pieces must have stood still to count as stopped. Default `LIVE_PIECES_SETTLE_MS`. */
  readonly livePiecesSettleMs?: number;
  /** Where the cut's temporary files go. Default: the system's temporary directory. */
  readonly tempRoot?: string;
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

interface Parts {
  readonly readModels: ReadModelsShape;
  readonly commands: ClipCommandsShape;
  /** Where the cut is recorded (`MatchCutMade`). */
  readonly matches: MatchCommandsShape;
  readonly highlights: HighlightsShape;
  /** The bucket, for the live pieces. Only there when `livePieces` is on. */
  readonly media: MediaStoreShape | undefined;
}

const makeSteps = (parts: Parts, options: MatchWatchableOptions) => {
  const { readModels, commands, matches, highlights, media } = parts;

  /** Asks for a clip under its planned id. One that already exists is the same clip: nothing to do. */
  const request = (matchId: Id, sessionId: Id, clip: PlannedClip) =>
    commands
      .request(
        { ...clip, sessionId, requestedByUserId: MATCH_WORKFLOW_USER },
        { cause: { _tag: "System" }, idempotencyKey: `match-watchable:${matchId}:${clip.clipId}` },
      )
      .pipe(Effect.catchTag("Rejected", () => Effect.void));

  const sessionOf = (sessionId: Id) =>
    readModels.getSession(sessionId).pipe(
      Effect.flatMap((session) =>
        session === undefined || session.status !== "ready" || session.duration === undefined
          ? Effect.fail(new StepFailed({ step: "session", message: "the match's session is no longer there to cut from" }))
          : Effect.succeed({ ...session, duration: session.duration }),
      ),
    );

  return {
    /**
     * Are the recordings that cover the match there to cut from? `live`
     * says whether the live pieces are still of interest: once a match has
     * been cut from them, only the assembled session is waited for.
     */
    source: (matchId: Id, n: number, live = false) =>
      step({
        name: `source/${n}`,
        success: Source,
        attempts: 3,
        execute: Effect.gen(function* () {
          yield* readModels.caughtUp;
          const match = yield* readModels.getMatch(matchId);
          // Not a match any more (deleted, or only found by a detector run that was replaced).
          if (match === undefined || match.endedAt === undefined) return { _tag: "Gone" as const };
          const session = yield* readModels.getSession(match.sessionId);
          if (session === undefined) return { _tag: "Gone" as const };
          if (session.status === "ready") {
            return { _tag: "Ready" as const, sessionId: session.id, from: match.startedAt, to: match.endedAt };
          }
          // The live pieces are for a night that is still going. Once it has
          // ended, the relay makes whole files and assembly is on its way.
          if (!live || media === undefined || session.status !== "recording") return { _tag: "NotYet" as const };
          // A match's times are seconds on the session's timeline, whose zero
          // is the session's start: on the relay, its first track's start on
          // the relay's clock, which is the clock inside the pieces.
          const zeroMs = Date.parse(session.startedAt);
          const fromMs = zeroMs + match.startedAt * 1000;
          const toMs = zeroMs + match.endedAt * 1000;
          const found = liveSourceFor({
            ...(yield* readLiveTracks(media, session.id, { fromMs, toMs })),
            fromMs,
            toMs,
            nowMs: yield* Clock.currentTimeMillis,
            ...(options.livePiecesSettleMs === undefined ? {} : { settleMs: options.livePiecesSettleMs }),
          });
          if (found._tag === "NotYet") return { _tag: "NotYet" as const, live: true as const };
          // `Nothing`: no game picture in the range. Said as a cut of no tracks, so it is not looked for again.
          const tracks = found._tag === "Ready" ? found.tracks : [];
          return { _tag: "Live" as const, sessionId: session.id, fromMs, toMs, tracks };
        }).pipe(Effect.annotateLogs({ matchId })),
      }),

    /** Cuts the match from the live pieces and uploads it. The same key every time, so twice is once. */
    encodeLive: (matchId: Id, source: Extract<typeof Source.Type, { _tag: "Live" }>) =>
      step({
        name: "encode-live",
        success: Cut,
        attempts: 2,
        execute: Effect.gen(function* () {
          if (media === undefined || source.tracks.length === 0) return { key: null };
          const key = mediaKeys.liveMatch(source.sessionId, matchId);
          const made = yield* cutLiveRange(media, {
            room: source.sessionId,
            tracks: source.tracks,
            fromMs: source.fromMs,
            toMs: source.toMs,
            outputKey: key,
            ...(options.tempRoot === undefined ? {} : { tempRoot: options.tempRoot }),
          });
          if (made === undefined) return { key: null };
          // Said where the site reads it, so the room page and the session page can play it. The same cut
          // recorded again (the step done twice) is one fact.
          const match = yield* readModels.getMatch(matchId);
          const range = match === undefined ? undefined : cutRange(match);
          if (range !== undefined) {
            yield* matches
              .recordCut(
                matchId,
                { sessionId: source.sessionId, file: key, ...range, madeAt: new Date(yield* Clock.currentTimeMillis) },
                { cause: { _tag: "System" }, idempotencyKey: `match-cut:${matchId}:${source.fromMs}-${source.toMs}` },
              )
              // A match deleted or reopened meanwhile has no cut to show.
              .pipe(Effect.catchTags({ Rejected: () => Effect.void, NotFound: () => Effect.void }));
          }
          return { key };
        }).pipe(Effect.annotateLogs({ matchId })),
      }),

    /** Asks for the clip that is the whole match. The clip's own workflow renders it. */
    encodeRange: (matchId: Id, sessionId: Id, range: TimeRange) =>
      step({
        name: "encode-range",
        success: Encoded,
        attempts: 3,
        execute: Effect.gen(function* () {
          const clip = matchClip(matchId, range, yield* sessionOf(sessionId));
          if (clip === undefined) return { clipId: null };
          yield* request(matchId, sessionId, clip);
          return { clipId: clip.clipId };
        }).pipe(Effect.annotateLogs({ matchId })),
      }),

    /** Asks for a clip of each of the match's highlights. */
    highlights: (matchId: Id, sessionId: Id, range: TimeRange) =>
      step({
        name: "highlights",
        success: Asked,
        attempts: 3,
        execute: Effect.gen(function* () {
          const session = yield* sessionOf(sessionId);
          const clips = highlightClips(matchId, range, session, yield* highlights.forSession(session), options.maxHighlights ?? 5);
          for (const clip of clips) yield* request(matchId, sessionId, clip);
          return { clipIds: clips.map((clip) => clip.clipId) };
        }).pipe(Effect.annotateLogs({ matchId })),
      }),
  };
};

// ---------------------------------------------------------------------------
// The workflow's body: which step follows which
// ---------------------------------------------------------------------------

const body = (steps: ReturnType<typeof makeSteps>, options: MatchWatchableOptions) =>
  Effect.fn(function* ({ matchId }: { readonly matchId: Id }) {
    const waitSeconds = options.waitSeconds ?? 120;
    const maxLooks = options.maxLooks ?? 720;

    // 1. Wait until the match's recordings are there. On the way, with the
    // relay recording, the match is cut from the live pieces as soon as they
    // cover it; that is done once, and the wait for the session goes on.
    // While the night is on and its pieces do not cover the match yet, the
    // looks come seconds apart at first (`liveWaitSeconds`).
    let live = options.livePieces === true;
    let liveLooks = 0;
    let source = yield* steps.source(matchId, 1, live);
    for (let n = 1; source._tag === "NotYet" || source._tag === "Live"; n++) {
      if (source._tag === "Live") {
        yield* steps.encodeLive(matchId, source);
        live = false;
      }
      if (n >= maxLooks) {
        return yield* new StepFailed({ step: `source/${n}`, message: `the match's recordings were still not there after ${n} looks` });
      }
      const wait = source._tag === "NotYet" && source.live === true ? liveWaitSeconds(liveLooks++, waitSeconds) : waitSeconds;
      yield* DurableClock.sleep({ name: `source/${n}`, duration: Duration.seconds(wait) });
      source = yield* steps.source(matchId, n + 1, live);
    }
    if (source._tag === "Gone") return "skipped" as const;
    const range = { from: source.from, to: source.to };

    // 2. The whole match, then 3. its highlights. Each clip is rendered by the
    // clip workflow as a child of this run: this run waits while it works.
    const { clipId } = yield* steps.encodeRange(matchId, source.sessionId, range);
    if (clipId !== null) yield* ClipRenderWorkflow.execute({ clipId });
    const { clipIds } = yield* steps.highlights(matchId, source.sessionId, range);
    for (const highlight of clipIds) yield* ClipRenderWorkflow.execute({ clipId: highlight });
    return "watchable" as const;
  });

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/** Registers the workflow. Clip rendering must be registered in the same engine: its clips are rendered there. */
export const matchWatchable = (
  options: MatchWatchableOptions = {},
): Layer.Layer<never, never, ReadModels | ClipCommands | MatchCommands | Highlights | WorkflowEngine> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const parts: Parts = {
        readModels: yield* ReadModels,
        commands: yield* ClipCommands,
        matches: yield* MatchCommands,
        highlights: yield* Highlights,
        // Only asked for when it is used, so a server without the relay needs no bucket here.
        media: options.livePieces ? yield* Effect.serviceOption(MediaStore).pipe(Effect.map((found) => (found._tag === "Some" ? found.value : undefined))) : undefined,
      };
      return MatchWatchableWorkflow.toLayer(body(makeSteps(parts, options), options));
    }),
  );
