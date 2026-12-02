import { FIGHTERS, MODE_NAMES, STAGES, playerLabel, type SmashMatch, type SmashPerson } from "@smash-clips/module-smash";
import { useId, useState, type FormEvent } from "react";
import { describeError } from "../../app/errors.ts";
import { runSmash } from "./api.ts";
import { AS_READ, GUEST, correctionOf, emptyRow, formOf, nextPort, ordinalWord, type FixForm, type FixRow } from "./format.ts";

const TEAMS = ["red", "blue", "yellow", "green"];

/**
 * "Fix this match": the match as it is shown, in a form. Only what was
 * changed is sent; the server records it as a correction with the person's
 * name on it, and the stats follow. Deleting takes a game that never was
 * out of the lists; it can be put back from "Deleted games".
 */
export function FixMatch(props: {
  match: SmashMatch;
  /** What to call the match in labels, e.g. "game 3". */
  name: string;
  people: ReadonlyArray<SmashPerson>;
  onFixed: (match: SmashMatch) => void;
  onCancel: () => void;
}) {
  const { match, people } = props;
  const [form, setForm] = useState<FixForm>(() => formOf(match));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const fighters = useId();
  const stages = useId();
  const heading = useId();

  const setRow = (port: number, change: Partial<FixRow>) =>
    setForm((now) => ({ ...now, players: now.players.map((row) => (row.port === port ? { ...row, ...change } : row)) }));

  const send = async (correction: Parameters<typeof correctionOf>[0] | "delete") => {
    const checked = correction === "delete" ? { ok: true as const, correction: { deleted: true } } : correctionOf(correction, match);
    if (!checked.ok) {
      setError(checked.reason);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      props.onFixed(await runSmash((api) => api.smash.correct({ params: { matchId: match.id }, payload: checked.correction })));
    } catch (failure) {
      setError(`Could not save the fix. ${describeError(failure)}`);
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void send(form);
  };
  const free = nextPort(form);
  const places = form.players.filter((row) => !row.removed).length;

  return (
    <form className="smash-fix" aria-labelledby={heading} onSubmit={onSubmit}>
      <h5 id={heading}>Fix {props.name}</h5>
      <div className="smash-fix-fields">
        <label>
          Mode
          <select value={form.mode} onChange={(event) => setForm({ ...form, mode: event.target.value })}>
            {form.mode === "" && <option value="">Unknown</option>}
            {Object.entries(MODE_NAMES).map(([mode, label]) => (
              <option key={mode} value={mode}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Stage
          <input list={stages} value={form.stage} onChange={(event) => setForm({ ...form, stage: event.target.value })} />
        </label>
        <label>
          Starts at
          <input inputMode="decimal" value={form.startedAt} onChange={(event) => setForm({ ...form, startedAt: event.target.value })} />
        </label>
        <label>
          Ends at
          <input inputMode="decimal" value={form.endedAt} onChange={(event) => setForm({ ...form, endedAt: event.target.value })} />
        </label>
      </div>
      <datalist id={stages}>
        {STAGES.map((stage) => (
          <option key={stage} value={stage} />
        ))}
      </datalist>
      <datalist id={fighters}>
        {FIGHTERS.map((fighter) => (
          <option key={fighter} value={fighter} />
        ))}
      </datalist>

      {form.players.map((row) => {
        const shown = match.players.find((player) => player.port === row.port);
        const who = shown === undefined ? `player ${row.port}` : playerLabel(shown);
        return (
          <fieldset key={row.port} className="smash-fix-player" disabled={row.removed}>
            <legend>
              Port {row.port}
              {shown?.name !== undefined && <span className="smash-muted"> · read as “{shown.name}”</span>}
            </legend>
            <label>
              Player
              <select aria-label={`Who is ${who}`} value={row.who} onChange={(event) => setRow(row.port, { who: event.target.value })}>
                <option value={AS_READ}>Whoever the nickname belongs to</option>
                {people.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.displayName}
                  </option>
                ))}
                <option value={GUEST}>A guest (nobody we know)</option>
              </select>
            </label>
            <label>
              Character
              <input
                aria-label={`Character of ${who}`}
                list={fighters}
                value={row.character}
                onChange={(event) => setRow(row.port, { character: event.target.value })}
              />
            </label>
            {form.mode === "2v2" && (
              <label>
                Team
                <select aria-label={`Team of ${who}`} value={row.team} onChange={(event) => setRow(row.port, { team: event.target.value })}>
                  {row.team === "" && <option value="">Unknown</option>}
                  {TEAMS.map((team) => (
                    <option key={team} value={team}>
                      {team}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Place
              <select aria-label={`Place of ${who}`} value={row.place} onChange={(event) => setRow(row.port, { place: event.target.value })}>
                <option value="">Not known</option>
                {Array.from({ length: Math.max(places, Number(row.place) || 0) }, (_, index) => index + 1).map((place) => (
                  <option key={place} value={String(place)}>
                    {ordinalWord(place)}
                  </option>
                ))}
              </select>
            </label>
          </fieldset>
        );
      })}
      <div className="smash-fix-roster">
        {form.players.map((row) => (
          <label key={row.port} className="smash-check">
            <input type="checkbox" checked={row.removed} onChange={(event) => setRow(row.port, { removed: event.target.checked })} />
            Port {row.port} was not in this game
          </label>
        ))}
        {free !== undefined && (
          <button type="button" onClick={() => setForm({ ...form, players: [...form.players, emptyRow(free)] })}>
            Add a player the detector missed
          </button>
        )}
      </div>

      {error && (
        <p className="smash-error" role="alert">
          {error}
        </p>
      )}
      <div className="smash-fix-actions">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? "Saving…" : "Save the fix"}
        </button>
        <button type="button" onClick={props.onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="danger" disabled={busy} onClick={() => void send("delete")}>
          This was not a game: delete it
        </button>
      </div>
    </form>
  );
}
