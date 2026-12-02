/**
 * What can be worked out from what was read: the mode from the meters, who
 * placed where from the stocks lost, and who got which KO. Used by the rules
 * (to fill in `MatchStarted.mode` and `MatchEnded.outcome`) and by the view.
 */
import type { CreditState, KoState } from "./state.ts";

/** Seconds within which a KO and a KO credit, or two reports of one KO, are about the same stock. */
export const SAME_KO_SECONDS = 3;

/**
 * The mode a set of meters means: two is a 1v1, three a free-for-all, four a
 * 2v2 when the colours pair up (team battles colour both team mates alike)
 * and a free-for-all otherwise. Undefined with fewer than two.
 */
export const modeOfPorts = (ports: ReadonlyArray<{ readonly colour?: string | undefined }>): string | undefined => {
  if (ports.length < 2) return undefined;
  if (ports.length === 2) return "1v1";
  if (ports.length === 4) {
    const counts = new Map<string, number>();
    for (const port of ports) {
      if (port.colour === undefined) return "ffa";
      counts.set(port.colour, (counts.get(port.colour) ?? 0) + 1);
    }
    if (counts.size === 2 && [...counts.values()].every((count) => count === 2)) return "2v2";
  }
  return "ffa";
};

/**
 * Places from the stocks lost: the side with someone still standing is
 * first, and the others follow in the reverse of the order they went out.
 * Team mates share a place.
 *
 * Undefined when that cannot be told: a starting stock count was never
 * read, or more than one side (or none) is still standing.
 */
export const placesFromKos = (
  ports: ReadonlyArray<{ readonly port: number; readonly stocks?: number | undefined; readonly team?: string | undefined }>,
  kos: ReadonlyArray<Pick<KoState, "at" | "port">>,
): Readonly<Record<string, number>> | undefined => {
  if (ports.length < 2) return undefined;
  const sides = new Map<string, { ports: Array<number>; outAt: number | undefined; alive: boolean }>();
  for (const port of ports) {
    if (port.stocks === undefined) return undefined;
    const falls = kos.filter((ko) => ko.port === port.port).sort((a, b) => a.at - b.at);
    const outAt = port.stocks > 0 && falls.length >= port.stocks ? falls[port.stocks - 1]!.at : undefined;
    const key = port.team ?? `port:${port.port}`;
    const side = sides.get(key) ?? { ports: [], outAt: undefined, alive: false };
    side.ports.push(port.port);
    if (outAt === undefined) side.alive = true;
    else side.outAt = Math.max(side.outAt ?? outAt, outAt);
    sides.set(key, side);
  }
  const all = [...sides.values()];
  if (all.length < 2 || all.filter((side) => side.alive).length !== 1) return undefined;
  const places: Record<string, number> = {};
  for (const side of all) {
    // Everyone who is still standing, or went out later, placed ahead.
    const ahead = all.filter((other) => other !== side && (other.alive || (!side.alive && other.outAt! > side.outAt!))).length;
    for (const port of side.ports) places[String(port)] = side.alive ? 1 : ahead + 1;
  }
  return places;
};

export interface CreditedKo extends KoState {
  /** Who got the KO, when known. */
  readonly byPort?: number;
  /** `seen`: the detector saw who got it. `assumed`: a two-player game, so it was the other one. */
  readonly credit?: "seen" | "assumed";
}

/**
 * KOs in time order, each with who got it. A credit goes to the nearest KO
 * of another port within a few seconds (either may have been reported
 * first). In a two-player game a KO nobody was credited for is assumed to be
 * the other player's; a self-destruct looks the same from the meters, and
 * only the results screen tells them apart.
 */
export const creditKos = (
  kos: ReadonlyArray<KoState>,
  credits: ReadonlyArray<CreditState>,
  ports: ReadonlyArray<number>,
): ReadonlyArray<CreditedKo> => {
  const ordered: Array<CreditedKo> = [...kos].sort((a, b) => a.at - b.at || a.port - b.port);
  for (const credit of [...credits].sort((a, b) => a.at - b.at)) {
    let best: number | undefined;
    for (const [index, ko] of ordered.entries()) {
      if (ko.byPort !== undefined || ko.port === credit.byPort) continue;
      if (credit.victimPort !== undefined && ko.port !== credit.victimPort) continue;
      const distance = Math.abs(ko.at - credit.at);
      if (distance > SAME_KO_SECONDS) continue;
      if (best === undefined || distance < Math.abs(ordered[best]!.at - credit.at)) best = index;
    }
    if (best !== undefined) ordered[best] = { ...ordered[best]!, byPort: credit.byPort, credit: "seen" };
  }
  if (ports.length !== 2) return ordered;
  return ordered.map((ko) => {
    const other = ports.find((port) => port !== ko.port);
    return ko.byPort === undefined && other !== undefined && ports.includes(ko.port)
      ? { ...ko, byPort: other, credit: "assumed" as const }
      : ko;
  });
};
