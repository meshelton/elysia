// @vitest-environment jsdom
import { type ClipSummary, Id, timestamp } from "@smash-clips/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Forbidden, NotFound, Unauthorized } from "effect/http-api/HttpApiError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LINK_MAX_AGE_MS } from "../src/app/mediaLinks.ts";
import { POLL_LIMIT_MS, POLL_MS } from "../src/features/share/clipView.ts";
import { SharedClipPage } from "../src/features/share/index.tsx";

const api = vi.hoisted(() => ({ public: { clip: vi.fn() }, clips: { get: vi.fn() } }));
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
  // Unless a test says otherwise the visitor is signed out, so the members' API refuses them.
  api.clips.get.mockRejectedValue(new Unauthorized());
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

describe("a private clip's share page", () => {
  const privateClip = clip({ public: false, url: "https://media.example/clips/private.mp4?sig=1" });

  it("shows the clip to a signed-in member", async () => {
    api.public.clip.mockRejectedValue(new NotFound({}));
    api.clips.get.mockResolvedValue(privateClip);
    const { container } = render(<SharedClipPage clipId={clipId} />);
    await pass();

    expect(api.clips.get).toHaveBeenCalledWith({ params: { clipId } });
    expect(screen.getByRole("heading", { name: "Triple kill" })).toBeTruthy();
    expect(container.querySelector("video")?.getAttribute("src")).toBe(privateClip.url);
    expect(screen.queryByRole("heading", { name: "Clip not available" })).toBeNull();
  });

  it("follows a member's private clip while it renders, through the members' API only", async () => {
    api.public.clip.mockRejectedValue(new NotFound({}));
    api.clips.get.mockResolvedValue(clip({ public: false, status: "rendering" }));
    const { container } = render(<SharedClipPage clipId={clipId} />);
    await pass();
    expect(screen.getByRole("status").textContent).toMatch(/still rendering/);

    api.clips.get.mockResolvedValue(privateClip);
    await pass(POLL_MS);
    expect(container.querySelector("video")).not.toBeNull();
    // The public API said no once; it is not asked again on every check.
    expect(api.public.clip).toHaveBeenCalledTimes(1);
  });

  it("shows the one message, word for word, to the signed out, to a guest, and for a clip that does not exist", async () => {
    api.public.clip.mockRejectedValue(new NotFound({}));
    const pages: string[] = [];
    for (const refusal of [new Unauthorized(), new Forbidden({}), new NotFound({})]) {
      api.clips.get.mockRejectedValue(refusal);
      const page = render(<SharedClipPage clipId={clipId} />);
      await pass();
      expect(screen.getByRole("heading", { name: "Clip not available" })).toBeTruthy();
      pages.push(page.container.innerHTML);
      page.unmount();
    }
    expect(new Set(pages).size).toBe(1);
    expect(pages[0]).not.toContain("Triple kill");
  });

  it("offers another try when the members' API cannot be reached, instead of saying the clip is not there", async () => {
    api.public.clip.mockRejectedValue(new NotFound({}));
    api.clips.get.mockRejectedValue(new Error("Failed to fetch"));
    render(<SharedClipPage clipId={clipId} />);
    await pass();
    expect(screen.getByRole("heading", { name: "Could not load the clip" })).toBeTruthy();
  });
});

describe("a shared clip that takes too long or stops loading", () => {
  it("stops asking after twenty minutes of rendering and offers to check again", async () => {
    api.public.clip.mockResolvedValue(clip({ status: "rendering" }));
    render(<SharedClipPage clipId={clipId} />);
    await pass();
    await pass(POLL_LIMIT_MS - POLL_MS);
    expect(screen.getByRole("status").textContent).toMatch(/still rendering/);
    await pass(POLL_MS);
    expect(screen.getByRole("status").textContent).toMatch(/taking unusually long/);
    expect(document.title).toBe("Triple kill");
    const asked = api.public.clip.mock.calls.length;
    await pass(POLL_MS * 5);
    expect(api.public.clip).toHaveBeenCalledTimes(asked);

    api.public.clip.mockResolvedValue(ready);
    await act(async () => screen.getByRole("button", { name: "Check again" }).click());
    await pass();
    expect(document.querySelector("video")?.getAttribute("src")).toBe(ready.url);
  });

  it("shows the one message when a clip is deleted while the page waits for it", async () => {
    api.public.clip.mockResolvedValueOnce(clip({ status: "rendering" }));
    api.public.clip.mockRejectedValue(new NotFound({}));
    render(<SharedClipPage clipId={clipId} />);
    await pass();
    await pass(POLL_MS);
    expect(screen.getByRole("heading", { name: "Clip not available" })).toBeTruthy();
    const asked = api.public.clip.mock.calls.length;
    await pass(POLL_MS * 5);
    expect(api.public.clip).toHaveBeenCalledTimes(asked);
  });

  it("gets a fresh link when the video fails, and says so with a retry if that fails too", async () => {
    api.public.clip.mockResolvedValue(ready);
    const { container } = render(<SharedClipPage clipId={clipId} />);
    await pass();
    const fresh = { ...ready, url: "https://media.example/clips/triple.mp4?sig=2" };
    api.public.clip.mockResolvedValue(fresh);
    const first = container.querySelector("video")!;
    await act(async () => {
      fireEvent.error(first);
    });
    await pass();
    expect(api.public.clip).toHaveBeenCalledTimes(2);
    const second = container.querySelector("video")!;
    expect(second.getAttribute("src")).toBe(fresh.url);
    // A new element, so the browser loads again even if the link's text had been the same.
    expect(second).not.toBe(first);

    await act(async () => {
      fireEvent.error(second);
    });
    await pass();
    expect(screen.getByRole("alert").textContent).toMatch(/could not be played/);
    expect(api.public.clip).toHaveBeenCalledTimes(2);

    await act(async () => screen.getByRole("button", { name: "Try again" }).click());
    await pass();
    expect(api.public.clip).toHaveBeenCalledTimes(3);
    expect(container.querySelector("video")?.getAttribute("src")).toBe(fresh.url);
  });

  it("gets a fresh link before a download through one that is 45 minutes old", async () => {
    api.public.clip.mockResolvedValue({ ...ready, downloadUrl: "https://media.example/dl/old" });
    render(<SharedClipPage clipId={clipId} />);
    await pass();
    // What the browser would have followed: clicks nobody cancelled, and where they led.
    const followed: string[] = [];
    const record = (event: MouseEvent) => {
      const link = (event.target as Element).closest("a");
      if (link?.hasAttribute("download") && !event.defaultPrevented) followed.push(link.href);
      event.preventDefault();
    };
    document.addEventListener("click", record);
    try {
      const link = screen.getByRole("link", { name: "Download" });
      await act(async () => link.click());
      expect(followed).toEqual(["https://media.example/dl/old"]);
      expect(api.public.clip).toHaveBeenCalledTimes(1);

      await pass(LINK_MAX_AGE_MS);
      api.public.clip.mockResolvedValue({ ...ready, downloadUrl: "https://media.example/dl/fresh" });
      await act(async () => link.click());
      await pass();
      expect(followed).toEqual(["https://media.example/dl/old", "https://media.example/dl/fresh"]);
      expect(api.public.clip).toHaveBeenCalledTimes(2);
    } finally {
      document.removeEventListener("click", record);
    }
  });
});
