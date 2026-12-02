import type { SessionDetail } from "@smash-clips/core";
import { fighterName, playerLabel, type SmashMatch, type SmashPerson, type SmashPlayer } from "@smash-clips/module-smash";
import { useCallback, useEffect, useState } from "react";
import { describeError } from "../../app/errors.ts";
import { formatTime } from "../viewer/time.ts";
import { runSmash } from "./api.ts";
import { FixMatch } from "./FixMatch.tsx";
import { gameSummary, koLine, koPosition, ordinalWord, resultLine, stocksText } from "./format.ts";
import "./smash.css";

/** How long before a KO its button starts playing, so the KO is seen coming. */
const KO_LEAD_SECONDS = 5;

function Stocks({ player }: { player: SmashPlayer }) {
  if (player.startingStocks === undefined || player.stocksLeft === undefined) return <span className="smash-muted">—</span>;
  const left = player.stocksLeft;
  return (
    <span className="smash-stocks" role="img" aria-label={stocksText(player)}>
      {Array.from({ length: player.startingStocks }, (_, index) => (
        <span key={index} className={index < left ? "smash-stock" : "smash-stock smash-stock-lost"} />
      ))}
    </span>
  );
}

function Place({ player }: { player: SmashPlayer }) {
  if (player.place === undefined) return <span className="smash-muted">—</span>;
  return player.place === 1 ? <strong className="smash-winner">Winner</strong> : <span>{ordinalWord(player.place)}</span>;
}

function MatchCard(props: {
  match: SmashMatch;
  number: number;
  people: ReadonlyArray<SmashPerson>;
  fixing: boolean;
  onFix: (fixing: boolean) => void;
  onFixed: (match: SmashMatch) => void;
  onJump: (time: number) => void;
}) {
  const { match, number } = props;
  const name = `game ${number}`;
  return (
    <article className="smash-match" aria-label={`Game ${number}`}>
      <header className="smash-match-head">
        <h4>
          Game {number} <span className="smash-muted">· {gameSummary(match)}</span>
        </h4>
        <div className="smash-match-actions">
          <button type="button" onClick={() => props.onJump(match.startedAt)}>
            Watch <span className="smash-sr">{name} from its start</span>
          </button>
          <button type="button" aria-expanded={props.fixing} onClick={() => props.onFix(!props.fixing)}>
            Fix this match<span className="smash-sr">: {name}</span>
          </button>
        </div>
      </header>
      <p className="smash-result">
        {resultLine(match)}
        {match.corrected && <span className="smash-tag">fixed by hand</span>}
        {!match.resultsRead && match.endedAt !== undefined && match.players.length > 0 && (
          <span className="smash-tag" title="Placements and totals come from what was seen during the game">
            no results screen
          </span>
        )}
      </p>

      {match.players.length > 0 && (
        <table className="smash-table" aria-label={`Players of ${name}`}>
          <thead>
            <tr>
              <th scope="col">Player</th>
              <th scope="col">Character</th>
              <th scope="col">Stocks</th>
              <th scope="col">KOs</th>
              <th scope="col">Falls</th>
              <th scope="col">Place</th>
            </tr>
          </thead>
          <tbody>
            {match.players.map((player) => (
              <tr key={player.port}>
                <th scope="row">
                  <span className={`smash-port smash-port-${player.team ?? player.colour ?? "none"}`} aria-hidden="true" />
                  {playerLabel(player)}
                  {player.playerId === undefined && player.guest !== true && player.name !== undefined && (
                    <span className="smash-tag" title="Nobody has said yet whose nickname this is">
                      who is this?
                    </span>
                  )}
                  {player.guest === true && <span className="smash-tag">guest</span>}
                </th>
                <td>{player.character === undefined ? <span className="smash-muted">—</span> : fighterName(player.character)}</td>
                <td>
                  <Stocks player={player} />
                </td>
                <td>{player.kos ?? 0}</td>
                <td>
                  {player.falls ?? 0}
                  {(player.selfDestructs ?? 0) > 0 && <span className="smash-muted">
                      {" "}
                      ({player.selfDestructs} self-destruct{player.selfDestructs === 1 ? "" : "s"})
                    </span>}
                </td>
                <td>
                  <Place player={player} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {match.kos.length > 0 && (
        <>
          {/* The bar is a picture of the list below it; the list is what is read out and clicked. */}
          <div className="smash-timeline" aria-hidden="true">
            {match.kos.map((ko, index) => (
              <span
                key={index}
                className={`smash-ko smash-port-${match.players.find((player) => player.port === ko.port)?.colour ?? "none"}`}
                style={{ left: `${koPosition(match, ko.at)}%` }}
                title={koLine(match, ko)}
              />
            ))}
          </div>
          <ol className="smash-kos" aria-label={`KOs of ${name}`}>
            {match.kos.map((ko, index) => (
              <li key={index}>
                <button type="button" title="Watch this KO" onClick={() => props.onJump(Math.max(0, ko.at - KO_LEAD_SECONDS))}>
                  {koLine(match, ko)}
                </button>
              </li>
            ))}
          </ol>
        </>
      )}

      {match.notes.length > 0 && (
        <ul className="smash-notes" aria-label={`Where the results screen of ${name} said something else`}>
          {match.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}

      {props.fixing && (
        <FixMatch match={match} name={name} people={props.people} onFixed={props.onFixed} onCancel={() => props.onFix(false)} />
      )}
    </article>
  );
}

type Load =
  | { readonly state: "loading" }
  | { readonly state: "error"; readonly message: string }
  | { readonly state: "loaded"; readonly matches: ReadonlyArray<SmashMatch>; readonly people: ReadonlyArray<SmashPerson> };

/**
 * A Smash session's games: who played whom as what, where, how each stock
 * went and who won, each with a "Fix this match" form. Shown on the session
 * page in place of the plain list of matches.
 */
export function SessionMatches({ session, onJump }: { session: SessionDetail; onJump: (time: number) => void }) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [fixingId, setFixingId] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    let current = true;
    setLoad({ state: "loading" });
    Promise.all([
      runSmash((api) => api.smash.matches({ params: { sessionId: session.id } })),
      runSmash((api) => api.smash.people()),
    ]).then(
      ([matches, people]) => current && setLoad({ state: "loaded", matches, people }),
      (failure) => current && setLoad({ state: "error", message: `Could not load the games. ${describeError(failure)}` }),
    );
    return () => {
      current = false;
    };
  }, [session.id, attempt]);

  const replace = useCallback((fixed: SmashMatch) => {
    setLoad((now) =>
      now.state !== "loaded"
        ? now
        : {
            ...now,
            matches: now.matches.map((match) => (match.id === fixed.id ? fixed : match)).sort((a, b) => a.startedAt - b.startedAt),
          },
    );
    setFixingId(undefined);
  }, []);

  const restore = async (match: SmashMatch) => {
    setError(undefined);
    try {
      replace(await runSmash((api) => api.smash.correct({ params: { matchId: match.id }, payload: { deleted: false } })));
    } catch (failure) {
      setError(`Could not put the game back. ${describeError(failure)}`);
    }
  };

  const shown = load.state === "loaded" ? load.matches.filter((match) => !match.deleted) : [];
  const deleted = load.state === "loaded" ? load.matches.filter((match) => match.deleted) : [];

  return (
    <section className="smash-matches" aria-labelledby="smash-matches-heading">
      <h3 id="smash-matches-heading">Games</h3>
      {load.state === "loading" && <p role="status">Loading games…</p>}
      {load.state === "error" && (
        <>
          <p className="smash-error" role="alert">
            {load.message}
          </p>
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Try again <span className="smash-sr">to load the games</span>
          </button>
        </>
      )}
      {load.state === "loaded" && shown.length === 0 && (
        <p className="smash-muted">No games have been found in this session yet.</p>
      )}
      {load.state === "loaded" && shown.length > 0 && (
        <ol className="smash-match-list" aria-label="Games">
          {shown.map((match, index) => (
            <li key={match.id}>
              <MatchCard
                match={match}
                number={index + 1}
                people={load.people}
                fixing={fixingId === match.id}
                onFix={(fixing) => setFixingId(fixing ? match.id : undefined)}
                onFixed={replace}
                onJump={onJump}
              />
            </li>
          ))}
        </ol>
      )}
      {error && (
        <p className="smash-error" role="alert">
          {error}
        </p>
      )}
      {deleted.length > 0 && (
        <details className="smash-deleted">
          <summary>
            Deleted games ({deleted.length})
          </summary>
          <ul aria-label="Deleted games">
            {deleted.map((match) => (
              <li key={match.id}>
                <span>
                  {formatTime(match.startedAt, false)} · {gameSummary(match)}
                </span>{" "}
                <button type="button" onClick={() => void restore(match)}>
                  Put it back<span className="smash-sr">: the game at {formatTime(match.startedAt, false)}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
