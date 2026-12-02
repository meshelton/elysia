import { fighterName, stageName, type SmashStats } from "@smash-clips/module-smash";
import { useEffect, useState } from "react";
import { describeError } from "../../app/errors.ts";
import { runSmash } from "./api.ts";
import { lengthText, modeName, nameOf, placementsText, ratingText, recordText, sparkline, winRate } from "./format.ts";
import "./smash.css";

type Load =
  | { readonly state: "loading" }
  | { readonly state: "error"; readonly message: string }
  | { readonly state: "loaded"; readonly stats: SmashStats };

function Section(props: { id: string; title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="smash-section" aria-labelledby={props.id}>
      <h2 id={props.id}>{props.title}</h2>
      {props.note && <p className="muted small">{props.note}</p>}
      {props.children}
    </section>
  );
}

const SPARK = { width: 96, height: 24 };

function Ratings({ stats }: { stats: SmashStats }) {
  const rated = stats.players.filter((player) => player.rating !== undefined);
  if (rated.length === 0) return <p className="muted">Nobody has a rated game yet. A game is rated once it has a winner and everyone in it is known.</p>;
  return (
    <table className="smash-table" aria-label="Ratings">
      <thead>
        <tr>
          <th scope="col">#</th>
          <th scope="col">Player</th>
          <th scope="col">Rating</th>
          <th scope="col">Skill ± doubt</th>
          <th scope="col">Rated games</th>
          <th scope="col">Over time</th>
        </tr>
      </thead>
      <tbody>
        {rated.map((player, index) => {
          const rating = player.rating!;
          const points = sparkline(rating.history.map((each) => each.ordinal), SPARK.width, SPARK.height);
          return (
            <tr key={player.playerId}>
              <td>{index + 1}</td>
              <th scope="row">{player.displayName}</th>
              <td>
                <strong>{ratingText(rating)}</strong>
              </td>
              <td className="muted">
                {rating.mu.toFixed(1)} ± {rating.sigma.toFixed(1)}
              </td>
              <td>{rating.games}</td>
              <td>
                {points !== "" && (
                  <svg className="smash-spark" viewBox={`0 -2 ${SPARK.width} ${SPARK.height + 4}`} width={SPARK.width} height={SPARK.height + 4} aria-hidden="true">
                    <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * The Smash stats page: the rating table, records by mode, head-to-head,
 * characters, stages and duos. All of it is worked out from the games as
 * they are shown now, so a fixed match or a newly named nickname shows up
 * here on the next visit.
 */
export function StatsPage() {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let current = true;
    setLoad({ state: "loading" });
    runSmash((api) => api.smash.stats()).then(
      (stats) => current && setLoad({ state: "loaded", stats }),
      (failure) => current && setLoad({ state: "error", message: `Could not load the stats. ${describeError(failure)}` }),
    );
    return () => {
      current = false;
    };
  }, [attempt]);

  if (load.state === "loading") {
    return (
      <div className="smash-stats">
        <h1>Smash stats</h1>
        <p role="status">Loading stats…</p>
      </div>
    );
  }
  if (load.state === "error") {
    return (
      <div className="smash-stats">
        <h1>Smash stats</h1>
        <p className="error" role="alert">
          {load.message}
        </p>
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  }

  const { stats } = load;
  if (stats.games === 0) {
    return (
      <div className="smash-stats">
        <h1>Smash stats</h1>
        <p className="muted">No finished games yet. They appear here once a Smash night has been through the detector.</p>
      </div>
    );
  }
  const name = (playerId: Parameters<typeof nameOf>[1]) => nameOf(stats, playerId);

  return (
    <div className="smash-stats">
      <h1>Smash stats</h1>
      <p className="muted">
        {stats.games} {stats.games === 1 ? "game" : "games"}
        {stats.averageGameSeconds !== undefined && ` · ${lengthText(stats.averageGameSeconds)} on average`}
        {stats.byMode.map((mode) => ` · ${modeName(mode.mode)}: ${mode.games} (${lengthText(mode.averageGameSeconds)})`).join("")}
      </p>

      <Section
        id="smash-ratings"
        title="Ratings"
        note="One rating across every mode (OpenSkill). The rating is skill minus three times the doubt, so it starts near zero and rises as games are played."
      >
        <Ratings stats={stats} />
      </Section>

      <Section id="smash-records" title="Records">
        <table className="smash-table" aria-label="Records by mode">
          <thead>
            <tr>
              <th scope="col">Player</th>
              <th scope="col">Games</th>
              <th scope="col">1v1</th>
              <th scope="col">2v2</th>
              <th scope="col">Free-for-all</th>
              <th scope="col">KOs</th>
              <th scope="col">Falls</th>
              <th scope="col">Self-destructs</th>
            </tr>
          </thead>
          <tbody>
            {stats.players.map((player) => (
              <tr key={player.playerId}>
                <th scope="row">{player.displayName}</th>
                <td>{player.games}</td>
                <td>{recordText(player.oneVsOne)}</td>
                <td>{recordText(player.twoVsTwo)}</td>
                <td>{placementsText(player.freeForAll.placements)}</td>
                <td>{player.kos}</td>
                <td>{player.falls}</td>
                <td>{player.selfDestructs}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section id="smash-h2h" title="Head-to-head" note="1v1 games between two known players.">
        {stats.headToHead.length === 0 ? (
          <p className="muted">No 1v1 games with a result yet.</p>
        ) : (
          <table className="smash-table" aria-label="Head-to-head">
            <thead>
              <tr>
                <th scope="col">Players</th>
                <th scope="col">Score</th>
                <th scope="col">Games</th>
              </tr>
            </thead>
            <tbody>
              {stats.headToHead.map((pair) => (
                <tr key={`${pair.a}/${pair.b}`}>
                  <th scope="row">
                    {name(pair.a)} vs {name(pair.b)}
                  </th>
                  <td>
                    {pair.aWins}–{pair.bWins}
                  </td>
                  <td>{pair.aWins + pair.bWins}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <Section id="smash-characters" title="Characters">
        <table className="smash-table" aria-label="Characters">
          <thead>
            <tr>
              <th scope="col">Character</th>
              <th scope="col">Games</th>
              <th scope="col">Wins</th>
              <th scope="col">Win rate</th>
              <th scope="col">Played by</th>
            </tr>
          </thead>
          <tbody>
            {stats.characters.map((character) => (
              <tr key={character.character}>
                <th scope="row">{fighterName(character.character)}</th>
                <td>{character.games}</td>
                <td>{character.wins}</td>
                <td>{winRate(character.wins, character.games)}</td>
                <td>{character.players.map((each) => `${name(each.playerId)} ${each.wins}–${each.games - each.wins}`).join(", ") || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section id="smash-stages" title="Stages">
        {stats.stages.length === 0 ? (
          <p className="muted">No stage was read for any game yet.</p>
        ) : (
          <table className="smash-table" aria-label="Stages">
            <thead>
              <tr>
                <th scope="col">Stage</th>
                <th scope="col">Games</th>
                <th scope="col">Wins there</th>
              </tr>
            </thead>
            <tbody>
              {stats.stages.map((stage) => (
                <tr key={stage.stage}>
                  <th scope="row">{stageName(stage.stage)}</th>
                  <td>{stage.games}</td>
                  <td>{stage.winners.map((each) => `${name(each.playerId)} ${each.wins}`).join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <Section id="smash-duos" title="Best duos" note="2v2 teams of two known players.">
        {stats.duos.length === 0 ? (
          <p className="muted">No 2v2 games with a result yet.</p>
        ) : (
          <table className="smash-table" aria-label="Best duos">
            <thead>
              <tr>
                <th scope="col">Team</th>
                <th scope="col">Record</th>
                <th scope="col">Win rate</th>
              </tr>
            </thead>
            <tbody>
              {stats.duos.map((duo) => (
                <tr key={duo.players.join("/")}>
                  <th scope="row">{duo.players.map(name).join(" and ")}</th>
                  <td>{recordText({ wins: duo.wins, losses: duo.games - duo.wins })}</td>
                  <td>{winRate(duo.wins, duo.games)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </div>
  );
}
