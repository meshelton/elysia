/**
 * Highlights: every KO is a moment worth a one-click clip (DESIGN.md clip
 * mode 2). The core turns each into a suggested clip from 8 seconds before
 * to 3 after, with the game and the cameras of the two players involved.
 */
import type { DecodedEvent, Highlight, HighlightContext, Id } from "@smash-clips/core";
import { fighterName } from "./characters.ts";
import type { SmashMatch, SmashPlayer } from "./model.ts";
import { fold } from "./state.ts";
import { matchView, peopleOf, playerLabel } from "./view.ts";

const withFighter = (player: SmashPlayer | undefined, port: number): string => {
  const label = player === undefined ? `Player ${port}` : playerLabel(player);
  return player?.character === undefined ? label : `${label} (${fighterName(player.character)})`;
};

/** One line per KO: "shelly (Roy) KO'd szunami (Mii Brawler)", or "… lost a stock" when nobody was seen getting it. */
export const koLabel = (match: SmashMatch, ko: SmashMatch["kos"][number]): string => {
  const playerOn = (port: number) => match.players.find((player) => player.port === port);
  const victim = withFighter(playerOn(ko.port), ko.port);
  return ko.byPort === undefined ? `${victim} lost a stock` : `${withFighter(playerOn(ko.byPort), ko.byPort)} KO'd ${victim}`;
};

/** The KOs of matches as shown, as highlights in time order. Deleted matches give none. */
export const koHighlights = (matches: ReadonlyArray<SmashMatch>, context?: HighlightContext): ReadonlyArray<Highlight> => {
  const userOf = new Map((context?.players ?? []).map((player) => [player.id as string, player.userId]));
  const camerasOf = (match: SmashMatch, ports: ReadonlyArray<number>): ReadonlyArray<Id> => {
    const users = new Set(
      ports.flatMap((port) => {
        const playerId = match.players.find((player) => player.port === port)?.playerId;
        const userId = playerId === undefined ? undefined : userOf.get(playerId);
        return userId === undefined ? [] : [userId];
      }),
    );
    return (context?.tracks ?? [])
      .filter((track) => track.kind === "camera" && track.ownerUserId !== undefined && users.has(track.ownerUserId))
      .map((track) => track.trackId);
  };
  return matches
    .filter((match) => !match.deleted)
    .flatMap((match) =>
      match.kos.map((ko) => ({
        at: ko.at,
        label: koLabel(match, ko),
        trackIds: camerasOf(match, ko.byPort === undefined ? [ko.port] : [ko.port, ko.byPort]),
      })),
    )
    .sort((a, b) => a.at - b.at);
};

/** The module's `highlights` hook: the events of a session's matches in, KOs out. */
export const smashHighlights = (events: ReadonlyArray<DecodedEvent>, context?: HighlightContext): ReadonlyArray<Highlight> => {
  const streams = new Map<string, Array<DecodedEvent>>();
  for (const event of events) streams.set(event.streamId, [...(streams.get(event.streamId) ?? []), event]);
  const people = peopleOf(context?.players ?? []);
  const matches = [...streams.values()].flatMap((stream) => {
    const view = matchView(fold(stream), people);
    return view === undefined ? [] : [view];
  });
  return koHighlights(matches, context);
};
