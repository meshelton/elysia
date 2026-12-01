/**
 * Keyboard shortcuts, as a plain decision: which action a key press means,
 * if any. The old site had I, O, comma, full stop and space; the arrow keys
 * are new.
 */
export type KeyAction =
  | { readonly type: "setIn" }
  | { readonly type: "setOut" }
  | { readonly type: "toggle" }
  /** Step by this many seconds. */
  | { readonly type: "step"; readonly seconds: number }
  /** Step by this many frames. */
  | { readonly type: "frame"; readonly frames: number };

export interface KeyPress {
  readonly key: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  /** The focused element's tag name, e.g. `INPUT`. */
  readonly tag?: string;
  /** The focused input's `type`, when it is an input. */
  readonly inputType?: string;
  readonly editable?: boolean;
}

/** Inputs you do not type letters into; shortcuts that are letters still work there. */
const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "range"]);

export const keyAction = (press: KeyPress): KeyAction | undefined => {
  if (press.ctrlKey || press.metaKey || press.altKey) return undefined;
  const tag = (press.tag ?? "").toUpperCase();
  const typing =
    press.editable === true ||
    tag === "TEXTAREA" ||
    (tag === "INPUT" && !NON_TEXT_INPUTS.has((press.inputType ?? "text").toLowerCase()));
  if (typing) return undefined;

  const key = press.key.length === 1 ? press.key.toLowerCase() : press.key;
  if (key === "i") return { type: "setIn" };
  if (key === "o") return { type: "setOut" };
  if (key === ",") return { type: "frame", frames: -1 };
  if (key === ".") return { type: "frame", frames: 1 };

  // Below here are keys that already mean something on a focused control
  // (space presses a button, arrows move a slider or a select, a focused
  // video handles both itself), so they are left to the control.
  const control = tag === "BUTTON" || tag === "VIDEO" || tag === "INPUT" || tag === "SELECT" || tag === "A" || tag === "SUMMARY";
  if (control) return undefined;
  if (key === " ") return { type: "toggle" };
  if (key === "ArrowLeft") return { type: "step", seconds: press.shiftKey ? -5 : -1 };
  if (key === "ArrowRight") return { type: "step", seconds: press.shiftKey ? 5 : 1 };
  return undefined;
};
