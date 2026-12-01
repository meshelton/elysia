/**
 * What the shared clip page shows for each answer from the API. Plain
 * functions, so the decisions are tested without rendering anything.
 */
import { type ClipSummary, Id } from "@smash-clips/core";
import * as Schema from "effect/Schema";

export type ClipView =
  | { kind: "loading" }
  | { kind: "ready"; title: string; url: string; downloadUrl: string }
  | { kind: "rendering"; title: string }
  | { kind: "failed"; title: string }
  /** Never says why: a clip that is private, deleted or made up all look the same. */
  | { kind: "notFound" }
  /** The request itself failed (offline, server down). Worth trying again. */
  | { kind: "unreachable" };

/** How long to wait before asking again about a clip that is still rendering. */
export const POLL_MS = 3000;

export function clipView(clip: Pick<ClipSummary, "status" | "title" | "url" | "downloadUrl">): ClipView {
  switch (clip.status) {
    case "rendering":
      return { kind: "rendering", title: clip.title };
    case "failed":
      return { kind: "failed", title: clip.title };
    case "ready":
      // A ready clip always has a link; without one there is nothing to play.
      return clip.url === undefined
        ? { kind: "unreachable" }
        : // The download link saves the file; the plain link would only open it.
          { kind: "ready", title: clip.title, url: clip.url, downloadUrl: clip.downloadUrl ?? clip.url };
  }
}

/** True for the states that can still change, so the page keeps asking. */
export const shouldPoll = (view: ClipView): boolean => view.kind === "rendering";

/**
 * Clip ids are UUIDs. Anything else in the address cannot be a clip, and is
 * answered "not found" without asking the server.
 */
export const isClipId = (value: string): value is Id => Schema.is(Id)(value);

/** True when the API answered "not found" (its errors are tagged values, not messages). */
export const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "NotFound";

/** What the browser tab should say for a view, or undefined to leave it alone. */
export const titleFor = (view: ClipView): string | undefined =>
  view.kind === "ready" || view.kind === "rendering" || view.kind === "failed" ? view.title : undefined;
