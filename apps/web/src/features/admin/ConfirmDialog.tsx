import { type ReactNode, useEffect, useId, useRef, useState } from "react";

/**
 * Asks before something that cannot be undone.
 *
 * Built by hand instead of `window.confirm` so it can name what will be lost,
 * style the destructive button, and ask for a typed word. While open it holds
 * keyboard focus: it starts on the safe choice, Escape cancels, Tab stays
 * inside, and focus goes back to the button that opened it on close.
 */
export function ConfirmDialog(props: {
  title: string;
  /** What will be deleted and what follows from it. */
  children: ReactNode;
  confirmLabel: string;
  /** When set, the confirm button stays off until this word is typed (any case). */
  typeToConfirm?: string;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { title, children, confirmLabel, typeToConfirm, busy, onConfirm, onCancel } = props;
  const titleId = useId();
  const bodyId = useId();
  const box = useRef<HTMLDivElement>(null);
  const [typed, setTyped] = useState("");
  const armed = typeToConfirm === undefined || typed.trim().toUpperCase() === typeToConfirm.toUpperCase();

  useEffect(() => {
    const opener = document.activeElement;
    box.current?.querySelector<HTMLElement>("[data-initial-focus]")?.focus();
    return () => {
      // The opener is gone when its row was deleted; then there is nothing to return to.
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && !busy) {
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    const stops = [
      ...(box.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)") ?? []),
    ];
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="admin-overlay">
      <div
        ref={box}
        className="admin-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        onKeyDown={onKeyDown}
      >
        <h3 id={titleId}>{title}</h3>
        <div id={bodyId}>{children}</div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (armed && !busy) onConfirm();
          }}
        >
          {typeToConfirm !== undefined && (
            <label className="admin-field">
              Type {typeToConfirm} to confirm
              <input
                data-initial-focus
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          )}
          <div className="admin-dialog-actions">
            <button
              type="button"
              onClick={onCancel}
              disabled={busy}
              {...(typeToConfirm === undefined ? { "data-initial-focus": true } : {})}
            >
              Cancel
            </button>
            <button type="submit" className="danger" disabled={!armed || busy}>
              {busy ? "Deleting…" : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
