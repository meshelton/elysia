import type { ClipSummary, HighlightSuggestion, LayoutPreset } from "@smash-clips/core";
import { useState } from "react";
import { paths } from "../../routes.ts";
import { describeStatus } from "./clip.ts";
import { errorMessage } from "./errors.ts";
import { clipForSuggestion, suggestionLine, suggestionTitle } from "./suggestions.ts";

function SuggestionRow(props: {
  suggestion: HighlightSuggestion;
  /** The clip already made from it, if any. */
  made: ClipSummary | undefined;
  onPreview: (suggestion: HighlightSuggestion) => void;
  onEdit: (suggestion: HighlightSuggestion) => void;
  onMake: (suggestion: HighlightSuggestion) => Promise<void>;
}) {
  const { suggestion, made } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Said only to screen readers: every row has the same three buttons.
  const which = suggestionTitle(suggestion);

  const make = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await props.onMake(suggestion);
    } catch (failure) {
      setError(`Could not make this clip. ${errorMessage(failure)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <li aria-label={`Suggestion: ${which}`}>
      <div className="viewer-clip-head">
        <div>
          <span>{suggestionLine(suggestion)}</span>
          {made && (
            <div className="viewer-muted viewer-small">
              Clip made:{" "}
              <a href={paths.sharedClip(made.id)} target="_blank" rel="noopener">
                {made.title}
              </a>{" "}
              · <span className={`viewer-status-${made.status}`}>{describeStatus(made)}</span>
            </div>
          )}
        </div>
        <div className="viewer-clip-actions">
          <button type="button" onClick={() => props.onPreview(suggestion)}>
            Preview<span className="viewer-sr">: {which}</span>
          </button>
          <button type="button" onClick={() => props.onEdit(suggestion)}>
            Edit<span className="viewer-sr">: {which}</span>
          </button>
          {!made && (
            <button type="button" className="primary" disabled={busy} onClick={() => void make()}>
              {busy ? "Making…" : "Make clip"}
              <span className="viewer-sr">: {which}</span>
            </button>
          )}
        </div>
      </div>
      {error && (
        <p className="viewer-error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}

/**
 * Clips the page suggests, one per marker and per highlight of the session's game (a KO, say): a few seconds around the moment,
 * in a ready-made layout. One click makes the clip; Edit puts it in the
 * clipper first. Which were already made is read from the session's clips.
 */
export function Suggestions(props: {
  suggestions: ReadonlyArray<HighlightSuggestion>;
  /** The session's clips, newest first. */
  clips: ReadonlyArray<ClipSummary>;
  /** The layouts the session allows. With more than one, the list offers the choice. */
  presets: ReadonlyArray<LayoutPreset>;
  /** The layout the suggestions are in. */
  presetId: LayoutPreset["id"] | undefined;
  onPreset: (presetId: LayoutPreset["id"]) => void;
  /** Whether the session has markers or highlights at all (they may give no suggestions when nothing can be shown). */
  hasMarkers: boolean;
  onPreview: (suggestion: HighlightSuggestion) => void;
  onEdit: (suggestion: HighlightSuggestion) => void;
  /** Make the clip. Rejects when that failed. */
  onMake: (suggestion: HighlightSuggestion) => Promise<void>;
}) {
  const { suggestions, presets } = props;
  return (
    <section className="viewer-suggestions" aria-labelledby="viewer-suggestions-heading">
      <h3 id="viewer-suggestions-heading">Suggested clips</h3>
      {suggestions.length === 0 ? (
        <p className="viewer-muted">
          {props.hasMarkers
            ? "This session has no picture to cut suggested clips from."
            : "Suggestions come from “Clip that!” during the night and from markers added here."}
        </p>
      ) : (
        <>
          {presets.length > 1 && (
            <label className="viewer-suggest-layout">
              Layout for suggested clips{" "}
              <select
                value={props.presetId ?? presets[0]?.id}
                onChange={(event) => {
                  const picked = presets.find((preset) => preset.id === event.target.value);
                  if (picked) props.onPreset(picked.id);
                }}
              >
                {presets.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <ul className="viewer-clip-list" aria-label="Suggested clips">
            {suggestions.map((suggestion) => (
              <SuggestionRow
                key={suggestion.id}
                suggestion={suggestion}
                made={clipForSuggestion(suggestion, props.clips)}
                onPreview={props.onPreview}
                onEdit={props.onEdit}
                onMake={props.onMake}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
