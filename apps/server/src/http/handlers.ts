/**
 * The handlers for every endpoint of the API (`packages/core/src/api.ts`),
 * one Layer per group.
 *
 * Handlers stay thin: they call commands, read the read models and shape the
 * answer with the plain functions in `views.ts`. Failures are mapped in one
 * place, `errors.ts`.
 *
 * Reading back after a command. A command returns before the projections
 * have applied its events. Every handler that changes something therefore
 * waits for the read side with `ReadModels.caughtUp` before it answers, so
 * its own answer and the client's next request both see the change. The wait
 * gives up after a short timeout, so answers are still built to be right
 * without it:
 *
 * - from the request alone (`addMarker`, `clips.create`);
 * - by reading the record and writing the change we just made on top of it
 *   (`setVisibility`, `renameSession`, `renameClip`).
 */
import { Api, CurrentUser, newId, type Cause as EventCause, type Id, type User } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import { Auth } from "../services/Auth.ts";
import { ClipRendering } from "../services/Clipper.ts";
import { WorkflowsLive } from "./workflows.ts";
import { ClipCommands, NotFound as CommandNotFound, SessionCommands } from "../services/Commands.ts";
import { relayMediaPrefixes } from "../relay/night.ts";
import { Highlights } from "../services/Highlights.ts";
import { LiveRoom } from "../services/LiveRoom.ts";
import { MediaStore, mediaKeys, type MediaStoreError } from "../services/MediaStore.ts";
import { ReadModels } from "../services/ReadModels.ts";
import { Relay } from "../services/Relay.ts";
import { SessionAssembly } from "../services/SessionAssembly.ts";
import { CompanionHandlersLive } from "./companion.ts";
import { answering, ApiNotFound, BadRequest } from "./errors.ts";
import { LiveHandlersLive } from "./live.ts";
import {
  publicClip,
  clipSummary,
  requestedClip,
  sessionDetail,
  sessionSummary,
  storageOverview,
  totalSize,
  tracksOutsideSession,
  type Link,
} from "./views.ts";

/** Every command a person triggers through the API is recorded as caused by them. */
const causedBy = (user: User): { cause: EventCause } => ({ cause: { _tag: "User", userId: user.id } });

/** Fails with the API's `NotFound` when a read came back empty. */
const orNotFound = <A>(value: A | undefined): Effect.Effect<A, ApiNotFound> =>
  value === undefined ? Effect.fail(new ApiNotFound()) : Effect.succeed(value);

export const AccountLive = HttpApiBuilder.group(Api, "account", (handlers) =>
  handlers.handle("me", () =>
    Effect.gen(function* () {
      return yield* CurrentUser;
    }),
  ),
);

export const SessionsLive = HttpApiBuilder.group(Api, "sessions", (handlers) =>
  Effect.gen(function* () {
    const readModels = yield* ReadModels;
    const media = yield* MediaStore;
    const sessions = yield* SessionCommands;
    const link: Link<MediaStoreError> = (key, options) => media.urlFor(key, options);

    return handlers
      .handle("list", () =>
        readModels.listSessions.pipe(
          Effect.map((records) => records.map(sessionSummary)),
          answering("sessions.list", "none"),
        ),
      )
      .handle("get", ({ params }) =>
        Effect.gen(function* () {
          const record = yield* readModels.getSession(params.sessionId).pipe(Effect.flatMap(orNotFound));
          const clips = yield* readModels.listClips(record.id);
          // From the session's game module. A server set up without modules has none to ask.
          const highlights = yield* Effect.serviceOption(Highlights);
          const moments = highlights._tag === "Some" ? yield* highlights.value.forSession(record) : [];
          return yield* sessionDetail(record, clips, link, moments);
        }).pipe(answering("sessions.get", "notFound")),
      )
      .handle("addMarker", ({ params, payload }) =>
        // Answer: built from the request and the id the command returns.
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const marker = { at: payload.at, label: payload.label, source: "user" as const };
          const markerId = yield* sessions.addMarker(params.sessionId, marker, causedBy(user));
          yield* readModels.caughtUp;
          return { markerId, ...marker };
        }).pipe(answering("sessions.addMarker", "change")),
      );
  }),
);

export const ClipsLive = HttpApiBuilder.group(Api, "clips", (handlers) =>
  Effect.gen(function* () {
    const readModels = yield* ReadModels;
    const media = yield* MediaStore;
    const clips = yield* ClipCommands;
    const rendering = yield* ClipRendering;
    const link: Link<MediaStoreError> = (key, options) => media.urlFor(key, options);

    return handlers
      .handle("create", ({ params, payload }) =>
        // Answer: built from the request. Rendering has only just been
        // started, and the client polls `clips.get` from here.
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const session = yield* readModels.getSession(params.sessionId).pipe(Effect.flatMap(orNotFound));
          // Until a session is assembled it has no originals to cut from.
          if (session.status !== "ready") return yield* Effect.fail(new BadRequest());
          if (tracksOutsideSession(payload.layout, session.tracks).length > 0) {
            return yield* Effect.fail(new BadRequest());
          }
          // A clip cannot run past the end of what was recorded.
          if (session.duration !== undefined && payload.end > session.duration) {
            return yield* Effect.fail(new BadRequest());
          }
          const clipId = newId();
          yield* clips.request(
            {
              clipId,
              sessionId: session.id,
              title: payload.title,
              start: payload.start,
              end: payload.end,
              layout: payload.layout,
              requestedByUserId: user.id,
            },
            causedBy(user),
          );
          // The renderer and the client's first poll both look the clip up.
          yield* readModels.caughtUp;
          // Returns at once; the outcome is recorded by the renderer itself.
          yield* rendering.start(clipId);
          return requestedClip({ clipId, sessionId: session.id, request: payload, userId: user.id, now: new Date() });
        }).pipe(answering("clips.create", "change")),
      )
      .handle("get", ({ params }) =>
        readModels.getClip(params.clipId).pipe(
          Effect.flatMap(orNotFound),
          Effect.flatMap((record) => clipSummary(record, link)),
          answering("clips.get", "notFound"),
        ),
      )
      .handle("setVisibility", ({ params, payload }) =>
        // Answer: the clip's record with the new visibility written over it.
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          yield* clips.setVisibility(params.clipId, { public: payload.public }, causedBy(user));
          yield* readModels.caughtUp;
          const record = yield* readModels.getClip(params.clipId).pipe(Effect.flatMap(orNotFound));
          return yield* clipSummary({ ...record, public: payload.public }, link);
        }).pipe(answering("clips.setVisibility", "change")),
      );
  }),
);

export const PublicLive = HttpApiBuilder.group(Api, "public", (handlers) =>
  Effect.gen(function* () {
    const readModels = yield* ReadModels;
    const media = yield* MediaStore;
    const auth = yield* Auth;

    return handlers.handle("signInOptions", () => Effect.succeed(auth.signInOptions)).handle("clip", ({ params }) =>
      readModels.getClip(params.clipId).pipe(
        // A private clip answers exactly as a missing one does, so a stranger
        // with an id cannot even learn that the clip exists.
        Effect.map((record) => (record?.public === true ? record : undefined)),
        Effect.flatMap(orNotFound),
        Effect.flatMap((record) => clipSummary(record, (key, options) => media.urlFor(key, options))),
        // A stranger gets what is needed to watch the clip and nothing else.
        Effect.map(publicClip),
        answering("public.clip", "notFound"),
      ),
    );
  }),
);

export const AdminLive = HttpApiBuilder.group(Api, "admin", (handlers) =>
  Effect.gen(function* () {
    // Only there when the relay runs the live room.
    const relay = yield* Effect.serviceOption(Relay);
    const assembly = yield* SessionAssembly;
    const readModels = yield* ReadModels;
    const media = yield* MediaStore;
    const sessions = yield* SessionCommands;
    const clips = yield* ClipCommands;
    const auth = yield* Auth;
    const link: Link<MediaStoreError> = (key, options) => media.urlFor(key, options);
    const sizeOf = (prefix: string) => media.list(prefix).pipe(Effect.map(totalSize));

    /**
     * Deletes a clip that the read models listed. The log may already hold
     * its deletion (the projection is a moment behind, or an earlier delete
     * of the session stopped half way), and that is the outcome we want.
     */
    const deleteListedClip = (clipId: Id, user: User) =>
      clips.delete(clipId, causedBy(user)).pipe(
        Effect.catchIf(
          (error) => error instanceof CommandNotFound,
          () => Effect.void,
        ),
      );

    return handlers
      .handle("overview", () =>
        Effect.gen(function* () {
          const records = yield* readModels.listSessions;
          const measured = yield* Effect.forEach(
            records,
            (record) =>
              Effect.gen(function* () {
                const clipRecords = yield* readModels.listClips(record.id);
                return {
                  record,
                  sizeBytes: yield* sizeOf(mediaKeys.session(record.id)),
                  clips: yield* Effect.forEach(
                    clipRecords,
                    (clip) => sizeOf(mediaKeys.clipFolder(clip.id)).pipe(Effect.map((sizeBytes) => ({ record: clip, sizeBytes }))),
                    { concurrency: 4 },
                  ),
                };
              }),
            { concurrency: 4 },
          );
          return storageOverview(measured);
        }).pipe(answering("admin.overview", "none")),
      )
      .handle("renameSession", ({ params, payload }) =>
        // Answer: the session's record with the new title written over it.
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          yield* sessions.rename(params.sessionId, { title: payload.title }, causedBy(user));
          yield* readModels.caughtUp;
          const record = yield* readModels.getSession(params.sessionId).pipe(Effect.flatMap(orNotFound));
          return sessionSummary({ ...record, title: payload.title });
        }).pipe(answering("admin.renameSession", "change")),
      )
      .handle("deleteSession", ({ params }) =>
        // The log first, the bucket last: once the events are recorded the
        // session is gone for everyone, and files left behind by a failure
        // here are only wasted space. The other order could leave a session
        // that is still listed but has no media.
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          // 404 for a session that does not exist, before anything is touched.
          const record = yield* readModels.getSession(params.sessionId).pipe(Effect.flatMap(orNotFound));
          const clipRecords = yield* readModels.listClips(params.sessionId);
          // Clip files go first, while the clips are still listed. If any
          // step below fails, asking again repeats every step, each of which
          // is harmless to repeat, so a retry always finishes the job. The
          // other order could record the deletes and then lose track of
          // which clip folders were left in the bucket.
          yield* Effect.forEach(clipRecords, (clip) => media.deletePrefix(mediaKeys.clipFolder(clip.id)), {
            discard: true,
          });
          yield* Effect.forEach(clipRecords, (clip) => deleteListedClip(clip.id, user), { discard: true });
          yield* media.deletePrefix(mediaKeys.session(params.sessionId));
          // A night on the relay also has its room's folders: the packet
          // log, the per-track files and the live pieces.
          const relayFolders = relayMediaPrefixes(params.sessionId, {
            relayIsBackend: (yield* LiveRoom).backend === "relay",
            assembled: record.status === "ready",
            files: [...record.recordedTracks.map((track) => track.file), ...record.tracks.map((track) => track.original)],
          });
          yield* Effect.forEach(relayFolders, (prefix) => media.deletePrefix(prefix), { discard: true });
          yield* sessions.delete(params.sessionId, causedBy(user));
          // The admin page reloads its overview right after this answer.
          yield* readModels.caughtUp;
        }).pipe(answering("admin.deleteSession", "change")),
      )
      .handle("reassembleSession", ({ params }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          const record = yield* readModels.getSession(params.sessionId).pipe(Effect.flatMap(orNotFound));
          if (record.status !== "ready") return yield* Effect.fail(new BadRequest());
          return yield* assembly.reassemble(params.sessionId, user.id);
        }).pipe(answering("admin.reassembleSession", "change")),
      )
      .handle("remakeSessionFiles", ({ params }) =>
        Effect.gen(function* () {
          const record = yield* readModels.getSession(params.sessionId).pipe(Effect.flatMap(orNotFound));
          if (relay._tag === "None" || record.status === "recording") return yield* Effect.fail(new BadRequest());
          const answer = yield* relay.value.remakeFiles(params.sessionId);
          // Still open on the relay: the night has not been closed there yet.
          if (answer === "open") return yield* Effect.fail(new BadRequest());
        }).pipe(
          // The relay being away is a 503, as for the live room; everything else as usual.
          Effect.catchTag("RelayUnavailable", () => Effect.succeed(HttpServerResponse.jsonUnsafe({ _tag: "ServiceUnavailable" }, { status: 503 }))),
          answering("admin.remakeSessionFiles", "change"),
        ),
      )
      .handle("renameClip", ({ params, payload }) =>
        // Answer: the clip's record with the new title written over it.
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          yield* clips.rename(params.clipId, { title: payload.title }, causedBy(user));
          yield* readModels.caughtUp;
          const record = yield* readModels.getClip(params.clipId).pipe(Effect.flatMap(orNotFound));
          return yield* clipSummary({ ...record, title: payload.title }, link);
        }).pipe(answering("admin.renameClip", "change")),
      )
      .handle("deleteClip", ({ params }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          yield* readModels.getClip(params.clipId).pipe(Effect.flatMap(orNotFound));
          // The file first, then the record, so a failure in between leaves
          // a clip that is still listed and can be deleted again.
          yield* media.deletePrefix(mediaKeys.clipFolder(params.clipId));
          yield* clips.delete(params.clipId, causedBy(user));
          yield* readModels.caughtUp;
        }).pipe(answering("admin.deleteClip", "change")),
      )
      .handle("listUsers", () => auth.listUsers.pipe(answering("admin.listUsers", "none")))
      .handle("setRole", ({ params, payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          // An admin cannot demote themselves, so the site cannot be left
          // with no admin by accident. Another admin can still do it.
          if (params.userId === user.id && payload.role !== "admin") return yield* Effect.fail(new BadRequest());
          return yield* auth.setRole(params.userId, payload.role);
        }).pipe(answering("admin.setRole", "change")),
      )
      .handle("listInvites", () => auth.listInvites.pipe(answering("admin.listInvites", "none")))
      .handle("createInvite", ({ payload }) =>
        Effect.gen(function* () {
          const user = yield* CurrentUser;
          return yield* auth.createInvite({ role: payload.role, createdByUserId: user.id });
        }).pipe(answering("admin.createInvite", "none")),
      )
      .handle("revokeInvite", ({ params }) =>
        auth.revokeInvite(params.inviteId).pipe(answering("admin.revokeInvite", "notFound")),
      );
  }),
);

/** Every group's handlers. Needs the services they call and both access checks. */
export const HandlersLive = Layer.mergeAll(
  AccountLive,
  SessionsLive,
  ClipsLive,
  PublicLive,
  AdminLive,
  LiveHandlersLive,
  CompanionHandlersLive,
  WorkflowsLive,
);
