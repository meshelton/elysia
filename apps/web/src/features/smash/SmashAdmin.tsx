import type { Id } from "@smash-clips/core";
import type { SmashPerson, UnknownName } from "@smash-clips/module-smash";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { describeError } from "../../app/errors.ts";
import { paths } from "../../routes.ts";
import { runSmash } from "./api.ts";
import "./smash.css";

/** Its own value in the "who is this?" select: make a new player with no account. */
const NEW_GUEST = "new-guest";

function WhoIsThis(props: { unknown: UnknownName; people: ReadonlyArray<SmashPerson>; onAnswered: () => void }) {
  const { unknown, people } = props;
  const [who, setWho] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const answer = async (event: FormEvent) => {
    event.preventDefault();
    if (who === "") return;
    setBusy(true);
    setError(undefined);
    try {
      if (who === NEW_GUEST) {
        await runSmash((api) => api.smashAdmin.addGuest({ payload: { displayName: unknown.name, nickname: unknown.name } }));
      } else {
        await runSmash((api) => api.smashAdmin.addNickname({ params: { playerId: who as Id }, payload: { name: unknown.name } }));
      }
      props.onAnswered();
    } catch (failure) {
      setError(`Could not save who “${unknown.name}” is. ${describeError(failure)}`);
      setBusy(false);
    }
  };

  return (
    <li>
      <form className="smash-who" onSubmit={(event) => void answer(event)}>
        <span>
          <strong>{unknown.name}</strong>{" "}
          <span className="admin-muted">
            · in {unknown.games} {unknown.games === 1 ? "game" : "games"} ·{" "}
            <a href={paths.session(unknown.lastSessionId)}>see a session they played in</a>
          </span>
        </span>
        <select aria-label={`Who is ${unknown.name}?`} value={who} onChange={(event) => setWho(event.target.value)} disabled={busy}>
          <option value="">Pick a person…</option>
          {people.map((person) => (
            <option key={person.id} value={person.id}>
              {person.displayName}
            </option>
          ))}
          <option value={NEW_GUEST}>Someone new, with no account (a guest)</option>
        </select>
        <button type="submit" className="primary" disabled={busy || who === ""}>
          That’s them<span className="smash-sr">: {unknown.name}</span>
        </button>
      </form>
      {error && (
        <p className="admin-error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

function AddNickname(props: { person: SmashPerson; onAdded: () => void; onError: (message: string | undefined) => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() === "") return;
    setBusy(true);
    props.onError(undefined);
    try {
      await runSmash((api) => api.smashAdmin.addNickname({ params: { playerId: props.person.id }, payload: { name: name.trim() } }));
      setName("");
      props.onAdded();
    } catch (failure) {
      props.onError(`Could not add the nickname for ${props.person.displayName}. ${describeError(failure)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="smash-add-nickname" onSubmit={(event) => void add(event)}>
      <input
        aria-label={`New nickname for ${props.person.displayName}`}
        value={name}
        maxLength={64}
        placeholder="Switch nickname"
        onChange={(event) => setName(event.target.value)}
      />
      <button type="submit" disabled={busy || name.trim() === ""}>
        Add <span className="smash-sr">a nickname for {props.person.displayName}</span>
      </button>
    </form>
  );
}

/**
 * What Smash adds to the admin page: the "who is this?" queue (nicknames
 * seen in games that belong to nobody yet) and everyone's Switch nicknames.
 * Answering a "who is this?" names that player in every game the nickname
 * appears in, and the stats follow.
 */
export function SmashAdmin() {
  const [unknown, setUnknown] = useState<ReadonlyArray<UnknownName>>();
  const [people, setPeople] = useState<ReadonlyArray<SmashPerson>>();
  const [error, setError] = useState<string>();
  const [nicknameError, setNicknameError] = useState<string>();

  const load = useCallback(() => {
    let current = true;
    Promise.all([runSmash((api) => api.smashAdmin.unknownNames()), runSmash((api) => api.smash.people())]).then(
      ([names, everyone]) => {
        if (!current) return;
        setUnknown(names);
        setPeople(everyone);
        setError(undefined);
      },
      (failure) => current && setError(`Could not load the Smash nicknames. ${describeError(failure)}`),
    );
    return () => {
      current = false;
    };
  }, []);
  useEffect(() => load(), [load]);

  return (
    <>
      <section className="admin-section" aria-labelledby="smash-who-heading">
        <h2 id="smash-who-heading">Smash: who is this?</h2>
        {error && (
          <p className="admin-error" role="alert">
            {error}
          </p>
        )}
        {unknown === undefined || people === undefined ? (
          !error && <p className="admin-muted">Loading…</p>
        ) : unknown.length === 0 ? (
          <p className="admin-muted">Every nickname seen in a game belongs to someone.</p>
        ) : (
          <ul className="admin-list smash-who-list" aria-label="Nicknames nobody owns yet">
            {unknown.map((each) => (
              <WhoIsThis key={each.name} unknown={each} people={people} onAnswered={load} />
            ))}
          </ul>
        )}
      </section>

      <section className="admin-section" aria-labelledby="smash-nicknames-heading">
        <h2 id="smash-nicknames-heading">Smash: nicknames</h2>
        <p className="admin-muted admin-small">
          The Switch nicknames each person plays under. A person can have several; a nickname given to someone else moves over.
        </p>
        {nicknameError && (
          <p className="admin-error" role="alert">
            {nicknameError}
          </p>
        )}
        {people !== undefined && (
          <table className="admin-table" aria-label="Smash nicknames">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Nicknames</th>
                <th scope="col">Add one</th>
              </tr>
            </thead>
            <tbody>
              {people.map((person) => (
                <tr key={person.id}>
                  <th scope="row">
                    {person.displayName}
                    {!person.hasAccount && <span className="admin-muted"> (guest)</span>}
                  </th>
                  <td>{person.nicknames.length === 0 ? <span className="admin-muted">none yet</span> : person.nicknames.join(", ")}</td>
                  <td>
                    <AddNickname person={person} onAdded={load} onError={setNicknameError} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
