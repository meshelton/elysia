import type { AdminOverview } from "@smash-clips/core";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { runSignedIn } from "../../app/signedIn.ts";
import { paths } from "../../routes.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { checkTitle, errorReason, formatBytes, formatDate, plural, TITLE_MAX } from "./format.ts";
import {
  countClips,
  type OverviewClip,
  type OverviewSession,
  removeClipFrom,
  removeSessionFrom,
  renameClipIn,
  renameSessionIn,
  sessionDeleteWarning,
} from "./overview.ts";

/** What the delete confirmation is currently asking about. */
type PendingDelete = { kind: "session"; session: OverviewSession } | { kind: "clip"; clip: OverviewClip };

/** What is stored and how big it is, with rename and delete for each session and clip. */
export function StorageSection() {
  const [overview, setOverview] = useState<AdminOverview>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<PendingDelete>();
  const [deleting, setDeleting] = useState(false);
  // What came of the last "Assemble again".
  const [reassembly, setReassembly] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setOverview(await runSignedIn((api) => api.admin.overview()));
      setError(undefined);
    } catch (cause) {
      setError(`Could not load what is stored. ${errorReason(cause)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Rejections reach the row's editor, which shows them next to the input.
  const renameSession = async (session: OverviewSession, title: string) => {
    const renamed = await runSignedIn((api) =>
      api.admin.renameSession({ params: { sessionId: session.id }, payload: { title } }),
    );
    setOverview((current) => current && renameSessionIn(current, session.id, renamed.title));
  };

  const renameClip = async (clip: OverviewClip, title: string) => {
    const renamed = await runSignedIn((api) => api.admin.renameClip({ params: { clipId: clip.id }, payload: { title } }));
    setOverview((current) => current && renameClipIn(current, clip.id, renamed.title));
  };

  /** Assembles a session again from its recordings as they are now (D46). The work is a run in the workflows list. */
  const reassemble = async (session: OverviewSession) => {
    setReassembly(`Asking for "${session.title}" to be assembled again…`);
    try {
      await runSignedIn((api) => api.admin.reassembleSession({ params: { sessionId: session.id } }));
      setReassembly(`"${session.title}" is being assembled again. Its run is in the workflows list; markers, matches and clips stay as they are.`);
    } catch (cause) {
      setReassembly(undefined);
      setError(`Could not assemble "${session.title}" again. ${errorReason(cause)}`);
    }
  };

  const confirmDelete = async () => {
    if (!pending) return;
    setDeleting(true);
    try {
      if (pending.kind === "session") {
        const { id } = pending.session;
        await runSignedIn((api) => api.admin.deleteSession({ params: { sessionId: id } }));
        setOverview((current) => current && removeSessionFrom(current, id));
      } else {
        const { id } = pending.clip;
        await runSignedIn((api) => api.admin.deleteClip({ params: { clipId: id } }));
        setOverview((current) => current && removeClipFrom(current, id));
      }
      setError(undefined);
    } catch (cause) {
      const name = pending.kind === "session" ? pending.session.title : pending.clip.title;
      setError(`Could not delete "${name}". ${errorReason(cause)}`);
      return;
    } finally {
      setDeleting(false);
      setPending(undefined);
    }
    // The row is already gone; this brings the sizes and the total up to date.
    void load();
  };

  return (
    <section className="admin-section" aria-labelledby="admin-storage">
      <div className="admin-heading">
        {/* Focusable from code only: where focus lands after a delete removed the row it came from. */}
        <h2 id="admin-storage" ref={heading} tabIndex={-1}>
          Storage
        </h2>
        <button type="button" onClick={() => void load()} disabled={loading}>
          Refresh
        </button>
      </div>

      <p className="admin-muted" role="status">
        {reassembly ?? ""}
      </p>
      {error && (
        <p className="admin-error" role="alert">
          {error}
        </p>
      )}

      {overview ? (
        <>
          <p className="admin-muted">
            {formatBytes(overview.totalBytes)} stored · {plural(overview.sessions.length, "session")} ·{" "}
            {plural(countClips(overview), "clip")}
          </p>
          {overview.sessions.length === 0 ? (
            <p className="admin-muted">No sessions.</p>
          ) : (
            <ul className="admin-list">
              {overview.sessions.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  onRename={(title) => renameSession(session, title)}
                  onRenameClip={renameClip}
                  onDelete={() => setPending({ kind: "session", session })}
                  onReassemble={() => void reassemble(session)}
                  onDeleteClip={(clip) => setPending({ kind: "clip", clip })}
                />
              ))}
            </ul>
          )}
        </>
      ) : (
        loading && <p className="admin-muted">Loading…</p>
      )}

      {pending?.kind === "session" && (
        <ConfirmDialog
          title={`Delete the session "${pending.session.title}"?`}
          confirmLabel="Delete session"
          typeToConfirm="DELETE"
          busy={deleting}
          fallbackFocus={() => heading.current}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPending(undefined)}
        >
          <p>{sessionDeleteWarning(pending.session)}</p>
        </ConfirmDialog>
      )}
      {pending?.kind === "clip" && (
        <ConfirmDialog
          title={`Delete the clip "${pending.clip.title}"?`}
          confirmLabel="Delete clip"
          busy={deleting}
          fallbackFocus={() => heading.current}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPending(undefined)}
        >
          <p>Its share link will stop working. This cannot be undone.</p>
        </ConfirmDialog>
      )}
    </section>
  );
}

function SessionRow(props: {
  session: OverviewSession;
  onRename: (title: string) => Promise<void>;
  onRenameClip: (clip: OverviewClip, title: string) => Promise<void>;
  onDelete: () => void;
  onReassemble: () => void;
  onDeleteClip: (clip: OverviewClip) => void;
}) {
  const { session, onRename, onRenameClip, onDelete, onReassemble, onDeleteClip } = props;
  // Clips start folded away, as on the old page: a year of sessions stays scannable.
  const [open, setOpen] = useState(false);
  const clipsId = useId();
  const clipCount = session.clips.length;

  return (
    <li>
      <Row
        kind="session"
        title={session.title}
        href={paths.session(session.id)}
        detail={<time dateTime={session.startedAt}>{formatDate(session.startedAt)}</time>}
        size={session.sizeBytes}
        onRename={onRename}
        onDelete={onDelete}
        extra={
          <button
            type="button"
            className="admin-toggle"
            aria-expanded={open && clipCount > 0}
            aria-controls={clipsId}
            aria-label={`${plural(clipCount, "clip")} in ${session.title}`}
            disabled={clipCount === 0}
            onClick={() => setOpen(!open)}
          >
            <span aria-hidden="true">{open && clipCount > 0 ? "▾" : "▸"}</span> {plural(clipCount, "clip")}
          </button>
        }
        more={
          <button type="button" onClick={onReassemble} aria-label={`Assemble ${session.title} again`}>
            Assemble again
          </button>
        }
      />
      <ul id={clipsId} className="admin-clips" hidden={!open || clipCount === 0}>
        {open &&
          session.clips.map((clip) => (
            <li key={clip.id}>
              <Row
                kind="clip"
                title={clip.title}
                href={paths.sharedClip(clip.id)}
                size={clip.sizeBytes}
                onRename={(title) => onRenameClip(clip, title)}
                onDelete={() => onDeleteClip(clip)}
              />
            </li>
          ))}
      </ul>
    </li>
  );
}

/** One line of the list: a title that can be renamed in place, a size, and a delete button. */
function Row(props: {
  kind: "session" | "clip";
  title: string;
  href: string;
  detail?: ReactNode;
  size: number;
  extra?: ReactNode;
  /** More actions, before Rename. */
  more?: ReactNode;
  onRename: (title: string) => Promise<void>;
  onDelete: () => void;
}) {
  const { kind, title, href, detail, size, extra, more, onRename, onDelete } = props;
  const [editing, setEditing] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  // Closing the editor removes the focused input, so focus is handed back to
  // the button that opened it instead of being dropped at the top of the page.
  const refocus = useRef(false);
  useEffect(() => {
    if (!editing && refocus.current) {
      refocus.current = false;
      renameButton.current?.focus();
    }
  }, [editing]);
  const close = () => {
    refocus.current = true;
    setEditing(false);
  };

  return (
    <div className="admin-row">
      <div className="admin-main">
        {editing ? (
          <TitleEditor kind={kind} title={title} onSave={onRename} onClose={close} />
        ) : (
          <>
            <a href={href}>{title}</a>
            {detail && <div className="admin-muted admin-small">{detail}</div>}
          </>
        )}
      </div>
      <div className="admin-size">{formatBytes(size)}</div>
      {extra}
      {more}
      <button
        type="button"
        ref={renameButton}
        aria-label={`Rename ${kind} ${title}`}
        disabled={editing}
        onClick={() => setEditing(true)}
      >
        Rename
      </button>
      <button type="button" className="danger" aria-label={`Delete ${kind} ${title}`} onClick={onDelete}>
        {kind === "session" ? "Delete session" : "Delete"}
      </button>
    </div>
  );
}

/**
 * The input a title turns into while it is renamed. Enter saves and Escape
 * cancels. When the save is refused the editor stays open with the reason, so
 * the typed name is not lost; the list keeps the old title until a save works.
 */
function TitleEditor(props: {
  kind: "session" | "clip";
  title: string;
  onSave: (title: string) => Promise<void>;
  onClose: () => void;
}) {
  const { kind, title, onSave, onClose } = props;
  const [value, setValue] = useState(title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const save = async () => {
    const checked = checkTitle(value);
    if (!checked.ok) {
      setError(checked.reason);
      return;
    }
    if (checked.title === title) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      await onSave(checked.title);
      onClose();
    } catch (cause) {
      setError(`Could not rename. ${errorReason(cause, "The server refused that name.")}`);
      setSaving(false);
      input.current?.focus();
    }
  };

  return (
    <form
      className="admin-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !saving) onClose();
      }}
    >
      <input
        ref={input}
        value={value}
        maxLength={TITLE_MAX}
        aria-label={`New name for ${kind} ${title}`}
        aria-invalid={error !== undefined}
        aria-describedby={error ? errorId : undefined}
        readOnly={saving}
        onChange={(event) => setValue(event.target.value)}
      />
      <button type="submit" className="primary" disabled={saving}>
        {saving ? "Saving…" : "Save"}
      </button>
      <button type="button" onClick={onClose} disabled={saving}>
        Cancel
      </button>
      {error && (
        <p id={errorId} className="admin-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
