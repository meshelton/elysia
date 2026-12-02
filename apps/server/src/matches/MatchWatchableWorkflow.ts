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
 *                   out: Ready { sessionId, from, to } | NotYet | Gone
 *       Are the recordings that cover the match there to cut from? Today
 *       that means: has the match's session been assembled. `NotYet` waits
 *       (a durable timer) and looks again. This step is the seam for the new
 *       recorder: when recordings arrive in short pieces during the night,
 *       it becomes "do the pieces cover from..to yet", and a match is
 *       watchable minutes after it ends instead of after the night.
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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as DurableClock from "effect/workflow/DurableClock";
import * as Workflow from "effect/workflow/Workflow";
import type { WorkflowEngine } from "effect/workflow/WorkflowEngine";
import { ClipRenderWorkflow } from "../clipper/ClipRenderWorkflow.ts";
import { ClipCommands, type ClipCommandsShape } from "../services/Commands.ts";
import { Highlights, type HighlightsShape } from "../services/Highlights.ts";
import { ReadModels, type ReadModelsShape } from "../services/ReadModels.ts";
import { Attempt, runKey, step, StepFailed } from "../workflows/steps.ts";
import { highlightClips, matchClip, type PlannedClip, type TimeRange } from "./watchable.ts";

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
  Schema.Struct({ _tag: Schema.tag("NotYet") }),
  Schema.Struct({ _tag: Schema.tag("Gone") }),
]);

const Encoded = Schema.Struct({ clipId: Schema.NullOr(Id) });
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
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

interface Parts {
  readonly readModels: ReadModelsShape;
  readonly commands: ClipCommandsShape;
  readonly highlights: HighlightsShape;
}

const makeSteps = (parts: Parts, options: MatchWatchableOptions) => {
  const { readModels, commands, highlights } = parts;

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
    /** Are the recordings that cover the match there to cut from? */
    source: (matchId: Id, n: number) =>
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
          if (session.status !== "ready") return { _tag: "NotYet" as const };
          return { _tag: "Ready" as const, sessionId: session.id, from: match.startedAt, to: match.endedAt };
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

    // 1. Wait until the match's recordings are there.
    let source = yield* steps.source(matchId, 1);
    for (let n = 1; source._tag === "NotYet"; n++) {
      if (n >= maxLooks) {
        return yield* new StepFailed({ step: `source/${n}`, message: `the match's recordings were still not there after ${n} looks` });
      }
      yield* DurableClock.sleep({ name: `source/${n}`, duration: Duration.seconds(waitSeconds) });
      source = yield* steps.source(matchId, n + 1);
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
): Layer.Layer<never, never, ReadModels | ClipCommands | Highlights | WorkflowEngine> =>
  Layer.unwrap(
    Effect.gen(function* () {
      const parts: Parts = { readModels: yield* ReadModels, commands: yield* ClipCommands, highlights: yield* Highlights };
      return MatchWatchableWorkflow.toLayer(body(makeSteps(parts, options), options));
    }),
  );
