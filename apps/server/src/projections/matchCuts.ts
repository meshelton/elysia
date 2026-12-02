/**
 * Match cuts: the file each ended match was cut into while its night was
 * still going (`MatchCutMade`), so the room page and the session page can
 * play it before the night is assembled. One row per match; a later cut
 * replaces an earlier one. Read through the match's own row
 * (`matches.ts`), which a deleted or replaced match no longer has.
 */
import { coreEvents, parseStreamId } from "@smash-clips/core";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import { defineProjection } from "./Projection.ts";

export const matchCutsProjection = defineProjection(coreEvents, {
  name: "match-cuts",
  tables: ["read_match_cuts"],
  handlers: {
    MatchCutMade: (event) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient;
        // The match is the stream's; the payload says the same, and the stream is what was checked when it was written.
        const stream = parseStreamId(event.streamId);
        if (stream?.kind !== "match") return;
        const { sessionId, file, from, to, madeAt } = event.payload;
        yield* sql`
          insert into read_match_cuts (match_id, session_id, file, from_seconds, to_seconds, made_at)
          values (${stream.id}, ${sessionId}, ${file}, ${from}, ${to}, ${madeAt})
          on conflict (match_id) do update set
            session_id = excluded.session_id,
            file = excluded.file,
            from_seconds = excluded.from_seconds,
            to_seconds = excluded.to_seconds,
            made_at = excluded.made_at`;
      }),
  },
});
