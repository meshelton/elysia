// @vitest-environment jsdom
/** The session list page and the helpers it is built from. */
import { Id, Timestamp, type SessionSummary, type User } from "@smash-clips/core";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotFound, Unauthorized } from "effect/http-api/HttpApiError";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { afterEach, expect, test, vi } from "vitest";
import { describeError } from "../src/app/errors.ts";
import {
  clipCountLabel,
  formatDuration,
  formatStartedAt,
  loginPathWithNext,
  safeNext,
  statusLabel,
} from "../src/app/format.ts";
import { routes } from "../src/app/routes.tsx";
import { paths } from "../src/routes.ts";

const api = vi.hoisted(() => ({
  account: { me: vi.fn() },
  sessions: { list: vi.fn() },
}));

vi.mock("../src/api.ts", () => ({
  run: (call: (client: typeof api) => Promise<unknown>) => call(api),
}));

const member: User = { id: "u1", name: "Mina", email: "mina@example.com", role: "member" };

const session = (n: number, rest: Partial<SessionSummary> & Pick<SessionSummary, "title" | "status">): SessionSummary => ({
  id: Id.make(`0193f1a0-0000-4000-8000-00000000000${n}`),
  startedAt: Timestamp.make(`2026-11-0${n}T20:00:00Z`),
  clipCount: 0,
  ...rest,
});

const openList = () => {
  api.account.me.mockResolvedValue(member);
  const router = createMemoryRouter(routes, { initialEntries: [paths.sessions] });
  render(<RouterProvider router={router} />);
  return router;
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("shows a loading message until the sessions arrive, then says when there are none", async () => {
  let arrive!: (sessions: SessionSummary[]) => void;
  api.sessions.list.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
  openList();
  expect(await screen.findByText("Loading sessions…")).toBeTruthy();
  expect(screen.queryByText("No sessions yet.")).toBeNull();

  arrive([]);
  expect(await screen.findByText("No sessions yet.")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("list")).toBeNull();
});

test("lists sessions in the API's order, each linking to its page with its details", async () => {
  const newest = session(3, { title: "Friday night", status: "recording" });
  const middle = session(2, { title: "Factorio run", status: "assembling", clipCount: 1 });
  const oldest = session(1, { title: "Smash night", status: "ready", duration: 3725, clipCount: 4 });
  api.sessions.list.mockResolvedValue([newest, middle, oldest]);
  openList();

  const links = within(await screen.findByRole("list")).getAllByRole("link");
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    paths.session(newest.id),
    paths.session(middle.id),
    paths.session(oldest.id),
  ]);

  // Not ready: the status in words, and no duration even though none is known.
  expect(links[0]!.textContent).toContain("Friday night");
  expect(links[0]!.textContent).toContain("Recording now");
  expect(links[0]!.textContent).toContain("no clips");
  expect(links[0]!.textContent).not.toMatch(/\d:\d\d:\d\d/);
  expect(links[1]!.textContent).toContain("Processing");
  expect(links[1]!.textContent).toContain("1 clip");

  // Ready: the duration, and no status badge.
  expect(links[2]!.textContent).toContain("Smash night");
  expect(links[2]!.textContent).toContain("1:02:05");
  expect(links[2]!.textContent).toContain("4 clips");
  expect(links[2]!.textContent).not.toMatch(/Recording|Processing/);

  // The date is shown, machine-readable as the API sent it.
  const time = links[2]!.querySelector("time")!;
  expect(time.getAttribute("datetime")).toBe(oldest.startedAt);
  expect(time.textContent).toBe(formatStartedAt(oldest.startedAt));
  expect(time.textContent).toContain("2026");
});

test("a session that is not ready hides a duration the API happened to send", async () => {
  api.sessions.list.mockResolvedValue([session(1, { title: "Still going", status: "assembling", duration: 3725 })]);
  openList();
  const link = within(await screen.findByRole("list")).getByRole("link");
  expect(link.textContent).not.toContain("1:02:05");
});

test("a failed load shows the reason and can be retried", async () => {
  api.sessions.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  openList();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/Could not load the sessions\. Could not reach the server/);
  expect(screen.queryByText("No sessions yet.")).toBeNull();

  api.sessions.list.mockResolvedValue([session(1, { title: "Smash night", status: "ready", duration: 60 })]);
  await userEvent.setup().click(within(alert).getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Smash night")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("when the session has ended on the server, the list sends the user to sign in and back", async () => {
  api.sessions.list.mockImplementation(() => {
    api.account.me.mockRejectedValue(new Unauthorized());
    return Promise.reject(new Unauthorized());
  });
  const router = openList();
  expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
  expect(router.state.location.pathname).toBe(paths.login);
});

test("formatDuration", () => {
  expect(formatDuration(0)).toBe("0:00");
  expect(formatDuration(59.9)).toBe("0:59");
  expect(formatDuration(75)).toBe("1:15");
  expect(formatDuration(3600)).toBe("1:00:00");
  expect(formatDuration(3725)).toBe("1:02:05");
});

test("formatStartedAt uses the reader's time zone and survives a bad value", () => {
  expect(formatStartedAt("2026-11-30T20:01:12.345Z", "en-US", "UTC")).toBe("Nov 30, 2026, 8:01 PM");
  expect(formatStartedAt("2026-12-01T02:30:00Z", "en-US", "America/New_York")).toBe("Nov 30, 2026, 9:30 PM");
  expect(formatStartedAt("not a date")).toBe("not a date");
});

test("clipCountLabel and statusLabel", () => {
  expect([0, 1, 2].map(clipCountLabel)).toEqual(["no clips", "1 clip", "2 clips"]);
  expect(statusLabel("recording")).toBe("Recording now");
  expect(statusLabel("assembling")).toBe("Processing");
});

test("safeNext only accepts paths on this site", () => {
  expect(safeNext("/sessions/abc?x=1", "/")).toBe("/sessions/abc?x=1");
  expect(safeNext(null, "/")).toBe("/");
  expect(safeNext("", "/")).toBe("/");
  expect(safeNext("https://evil.example", "/")).toBe("/");
  expect(safeNext("//evil.example", "/")).toBe("/");
  expect(safeNext("/\\evil.example", "/")).toBe("/");
  expect(safeNext("sessions", "/")).toBe("/");
});

test("loginPathWithNext round-trips through the query string", () => {
  expect(loginPathWithNext("/login", "/")).toBe("/login");
  const to = loginPathWithNext("/login", "/sessions/abc?t=1&u=2#x");
  expect(new URL(to, "http://x").searchParams.get("next")).toBe("/sessions/abc?t=1&u=2#x");
});

test("describeError puts API errors in plain words", () => {
  expect(describeError(new Unauthorized())).toMatch(/not signed in/);
  expect(describeError(new NotFound())).toMatch(/could not be found/);
  expect(describeError({ _tag: "HttpClientError", reason: { _tag: "TransportError" } })).toMatch(/Could not reach the server/);
  expect(describeError({ _tag: "HttpClientError", reason: { _tag: "StatusCodeError" } })).toMatch(/unexpected answer/);
  expect(describeError(new Error("boom"))).toBe("Something went wrong (boom). Try again in a moment.");
  expect(describeError("weird")).toBe("Something went wrong. Try again in a moment.");
});
