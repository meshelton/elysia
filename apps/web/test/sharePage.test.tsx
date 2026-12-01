// @vitest-environment jsdom
import { type ClipSummary, Id, timestamp } from "@smash-clips/core";
import { act, cleanup, render, screen } from "@testing-library/react";
import { NotFound } from "effect/http-api/HttpApiError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POLL_MS } from "../src/features/share/clipView.ts";
import { SharedClipPage } from "../src/features/share/index.tsx";

const api = vi.hoisted(() => ({ public: { clip: vi.fn() } }));
vi.mock("../src/api.ts", () => ({ run: (call: (client: typeof api) => unknown) => call(api) }));

const clipId = Id.make("00000000-0000-4000-8000-000000000011");
const clip = (fields: Partial<ClipSummary>): ClipSummary => ({
  id: clipId,
  sessionId: Id.make("00000000-0000-4000-8000-000000000001"),
  title: "Triple kill",
  status: "ready",
  start: 10,
  end: 25,
  public: true,
  createdAt: timestamp(new Date("2026-11-20T01:00:00.000Z")),
  createdByUserId: "u-sam",
  ...fields,
});
const ready = clip({ url: "https://media.example/clips/triple.mp4?sig=1", sizeBytes: 45_000_000 });

/** Let pending promises settle and move the fake clock on. */
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  document.title = "Smash Clips";
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("shared clip page", () => {
  it("shows a ready clip with its title, a player and a download link", async () => {
    api.public.clip.mockResolvedValue(ready);
    const { container, unmount } = render(<SharedClipPage clipId={clipId} />);
    await pass();

    expect(api.public.clip).toHaveBeenCalledWith({ params: { clipId } });
    expect(screen.getByRole("heading", { name: "Triple kill" })).toBeTruthy();
    const video = container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(ready.url);
    expect(video.hasAttribute("controls")).toBe(true);
    const download = screen.getByRole("link", { name: "Download" });
    expect(download.getAttribute("href")).toBe(ready.url);
    expect(download.hasAttribute("download")).toBe(true);
    expect(document.title).toBe("Triple kill");

    // A ready clip is not asked about again.
    await pass(POLL_MS * 3);
    expect(api.public.clip).toHaveBeenCalledTimes(1);

    unmount();
    expect(document.title).toBe("Smash Clips");
  });

  it("says a clip is rendering and checks again until it is ready", async () => {
    api.public.clip.mockResolvedValue(clip({ status: "rendering" }));
    const { container } = render(<SharedClipPage clipId={clipId} />);
    await pass();

    expect(screen.getByRole("status").textContent).toMatch(/still rendering/);
    expect(container.querySelector("video")).toBeNull();
    expect(document.title).toBe("Triple kill");
    expect(api.public.clip).toHaveBeenCalledTimes(1);

    // Nothing happens before the interval is up.
    await pass(POLL_MS - 1);
    expect(api.public.clip).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(api.public.clip).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toMatch(/still rendering/);

    api.public.clip.mockResolvedValue(ready);
    await pass(POLL_MS);
    expect(api.public.clip).toHaveBeenCalledTimes(3);
    expect(container.querySelector("video")?.getAttribute("src")).toBe(ready.url);
    expect(screen.queryByText(/still rendering/)).toBeNull();

    await pass(POLL_MS * 3);
    expect(api.public.clip).toHaveBeenCalledTimes(3);
  });

  it("keeps waiting through a failed check while rendering", async () => {
    api.public.clip.mockResolvedValueOnce(clip({ status: "rendering" }));
    api.public.clip.mockRejectedValueOnce(new Error("Failed to fetch"));
    api.public.clip.mockResolvedValue(ready);
    const { container } = render(<SharedClipPage clipId={clipId} />);
    await pass();

    await pass(POLL_MS);
    expect(screen.getByRole("status").textContent).toMatch(/still rendering/);
    await pass(POLL_MS);
    expect(container.querySelector("video")).not.toBeNull();
  });

  it("stops checking when the page is left", async () => {
    api.public.clip.mockResolvedValue(clip({ status: "rendering" }));
    const { unmount } = render(<SharedClipPage clipId={clipId} />);
    await pass();
    unmount();
    await pass(POLL_MS * 3);
    expect(api.public.clip).toHaveBeenCalledTimes(1);
  });

  it("says a failed clip failed, without a player, and stops checking", async () => {
    api.public.clip.mockResolvedValue(clip({ status: "failed", failure: "ffmpeg exited 1 at /srv/render" }));
    const { container } = render(<SharedClipPage clipId={clipId} />);
    await pass();

    expect(screen.getByRole("alert").textContent).toMatch(/failed to render/);
    expect(container.querySelector("video")).toBeNull();
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    // The renderer's own words are for the people who made the clip, not the public.
    expect(document.body.textContent).not.toContain("ffmpeg");
    await pass(POLL_MS * 3);
    expect(api.public.clip).toHaveBeenCalledTimes(1);
  });

  it("shows the same message for a clip the API will not show and for an id that cannot exist", async () => {
    api.public.clip.mockRejectedValue(new NotFound({}));
    const first = render(<SharedClipPage clipId={clipId} />);
    await pass();
    const refused = first.container.innerHTML;
    expect(screen.getByRole("heading", { name: "Clip not available" })).toBeTruthy();
    expect(first.container.querySelector("video")).toBeNull();
    expect(document.title).toBe("Smash Clips");
    first.unmount();

    api.public.clip.mockClear();
    const second = render(<SharedClipPage clipId="not-a-clip" />);
    await pass();
    expect(second.container.innerHTML).toBe(refused);
    expect(api.public.clip).not.toHaveBeenCalled();
  });

  it("offers another try when the site cannot be reached", async () => {
    api.public.clip.mockRejectedValueOnce(new Error("Failed to fetch"));
    api.public.clip.mockResolvedValue(ready);
    const { container } = render(<SharedClipPage clipId={clipId} />);
    await pass();

    expect(screen.getByRole("heading", { name: "Could not load the clip" })).toBeTruthy();
    await act(async () => screen.getByRole("button", { name: "Try again" }).click());
    await pass();
    expect(container.querySelector("video")?.getAttribute("src")).toBe(ready.url);
  });
});
