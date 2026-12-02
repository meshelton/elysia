/**
 * Reading what ffmpeg and ffprobe say: the finished clip's facts, and the
 * part of an error log that is safe and useful to keep. Plain functions, used
 * wherever ffmpeg is run (the API process and the renderer).
 */
import type { RenderResult } from "./request.ts";

/** The ffprobe arguments (without the program name) whose output `parseProbe` reads. */
export const probeArgs = (path: string): Array<string> => [
  "-v",
  "error",
  "-print_format",
  "json",
  "-show_format",
  "-show_streams",
  path,
];

/**
 * Reads the clip's length and picture size out of `ffprobe -print_format json
 * -show_format -show_streams`. An audio-only clip has a 0 x 0 picture.
 * Returns undefined if the output is not a usable description of a media file.
 */
export const parseProbe = (json: string): Omit<RenderResult, "sizeBytes"> | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  const probe = parsed as {
    format?: { duration?: string };
    streams?: ReadonlyArray<{ codec_type?: string; width?: number; height?: number }>;
  } | null;
  const duration = Number(probe?.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) return undefined;
  const video = probe?.streams?.find((stream) => stream.codec_type === "video");
  return { duration, width: video?.width ?? 0, height: video?.height ?? 0 };
};

/** Removes the query string, which carries the signature, from every link in a text. */
export const redactLinks = (text: string): string => text.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/gi, "$1?<redacted>");

/** The last line of a log tail that says something, for a one-line error message. */
export const lastLine = (tail: string): string | undefined =>
  tail
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "");

/** How many lines of a program's log are kept for the error. */
export const TAIL_LINES = 30;

/**
 * Collects the last lines of a program's stderr as it arrives in chunks.
 * `add` takes each chunk; `text` gives the lines kept so far.
 */
export const tailCollector = (maxLines: number = TAIL_LINES) => {
  let unfinished = "";
  const lines: Array<string> = [];
  return {
    add: (chunk: string): void => {
      const parts = (unfinished + chunk).split(/\r?\n/);
      unfinished = parts.pop() ?? "";
      lines.push(...parts);
      if (lines.length > maxLines) lines.splice(0, lines.length - maxLines);
    },
    text: (): string =>
      [...lines, unfinished]
        .filter((line) => line.trim() !== "")
        .slice(-maxLines)
        .join("\n"),
  };
};
