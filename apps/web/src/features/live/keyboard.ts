/** The "Clip that!" shortcut, as a plain decision about one key press. */

export const CLIP_KEY = "c";

export interface KeyPress {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  /** True while the key is held down and repeating. */
  readonly repeat?: boolean;
  /** The focused element's tag name, e.g. `INPUT`. */
  readonly tag?: string;
  /** The focused input's `type`, when it is an input. */
  readonly inputType?: string;
  readonly editable?: boolean;
}

/** Inputs you do not type letters into; the shortcut still works there. */
const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "range"]);

/** Whether the focus is somewhere a letter key means "type this letter". */
export const isTyping = (press: Pick<KeyPress, "tag" | "inputType" | "editable">): boolean => {
  const tag = (press.tag ?? "").toUpperCase();
  return (
    press.editable === true ||
    tag === "TEXTAREA" ||
    // Letter keys jump to an option in a select.
    tag === "SELECT" ||
    (tag === "INPUT" && !NON_TEXT_INPUTS.has((press.inputType ?? "text").toLowerCase()))
  );
};

/**
 * Whether this key press means "Clip that!". Not while typing, not with a
 * modifier (Ctrl+C is copy), and not on key repeat: holding the key down
 * must not leave a row of markers.
 */
export const isClipShortcut = (press: KeyPress): boolean =>
  press.key.toLowerCase() === CLIP_KEY &&
  !press.ctrlKey &&
  !press.metaKey &&
  !press.altKey &&
  !press.repeat &&
  !isTyping(press);

/** Read a DOM key event into a `KeyPress`. */
export const keyPressOf = (event: KeyboardEvent): KeyPress => {
  const target = event.target instanceof HTMLElement ? event.target : undefined;
  return {
    key: event.key,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    repeat: event.repeat,
    ...(target ? { tag: target.tagName, editable: target.isContentEditable === true } : {}),
    ...(target instanceof HTMLInputElement ? { inputType: target.type } : {}),
  };
};
