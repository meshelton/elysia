// @vitest-environment jsdom
/**
 * A sign-in that ends while a page is open: any page's API call that is
 * refused as `Unauthorized` makes the shell re-check who is signed in and
 * send the user to sign in, returning to the same address afterwards.
 */
import { Id, type User } from "@smash-clips/core";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotFound, Unauthorized } from "effect/http-api/HttpApiError";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { afterEach, expect, test, vi } from "vitest";
import { linkIsStale, LINK_MAX_AGE_MS } from "../src/app/mediaLinks.ts";
import { routes } from "../src/app/routes.tsx";
import { onSignInExpired, reportApiError, runSignedIn } from "../src/app/signedIn.ts";
import { paths } from "../src/routes.ts";

const api = vi.hoisted(() => ({
  account: { me: vi.fn() },
  sessions: { list: vi.fn(), get: vi.fn() },
}));

vi.mock("../src/api.ts", () => ({
  run: (call: (client: typeof api) => Promise<unknown>) => Promise.resolve().then(() => call(api)),
}));

// A stand-in for any feature page: it makes a signed-in call when asked, as the real pages do.
vi.mock("../src/features/viewer/index.tsx", async () => {
  const { runSignedIn: call } = await import("../src/app/signedIn.ts");
  return {
    SessionPage: ({ sessionId }: { sessionId: string }) => (
      <button
        type="button"
        onClick={() => void call((client) => (client as unknown as typeof api).sessions.get({ params: { sessionId } })).catch(() => {})}
      >
        ask the API
      </button>
    ),
  };
});
vi.mock("../src/features/share/index.tsx", () => ({ SharedClipPage: () => <p>shared clip</p> }));
vi.mock("../src/features/admin/index.tsx", () => ({ AdminPage: () => <p>the admin page</p> }));

const member: User = { id: "u1", name: "Mina", email: "mina@example.com", role: "member" };
const sessionId = Id.make("0193f1a0-0000-4000-8000-000000000001");

const open = (path: string) => {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
};
const where = (router: ReturnType<typeof open>) => router.state.location.pathname + router.state.location.search;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("a page's refused call sends the user to sign in, and back to the same address afterwards", async () => {
  api.account.me.mockResolvedValue(member);
  const here = `${paths.session(sessionId)}?t=90`;
  const router = open(here);
  const ask = await screen.findByRole("button", { name: "ask the API" });
  expect(api.account.me).toHaveBeenCalledTimes(1);

  // The sign-in ended: the page's call is refused, and so is the shell's own question.
  api.sessions.get.mockRejectedValue(new Unauthorized());
  api.account.me.mockRejectedValue(new Unauthorized());
  await userEvent.setup().click(ask);

  expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
  expect(where(router)).toBe(`${paths.login}?next=${encodeURIComponent(here)}`);
});

test("a refusal that is not about the sign-in leaves the user where they are", async () => {
  api.account.me.mockResolvedValue(member);
  const router = open(paths.session(sessionId));
  const ask = await screen.findByRole("button", { name: "ask the API" });
  api.sessions.get.mockRejectedValue(new NotFound());
  await userEvent.setup().click(ask);
  await waitFor(() => expect(api.sessions.get).toHaveBeenCalled());
  expect(api.account.me).toHaveBeenCalledTimes(1);
  expect(where(router)).toBe(paths.session(sessionId));
});

test("a refused call does not sign anyone out when the API still knows them", async () => {
  api.account.me.mockResolvedValue(member);
  const router = open(paths.session(sessionId));
  const ask = await screen.findByRole("button", { name: "ask the API" });
  api.sessions.get.mockRejectedValue(new Unauthorized());
  await userEvent.setup().click(ask);
  // The shell asked again, was told the user is still signed in, and stayed.
  await waitFor(() => expect(api.account.me).toHaveBeenCalledTimes(2));
  expect(where(router)).toBe(paths.session(sessionId));
  expect(screen.getByRole("button", { name: "ask the API" })).toBeTruthy();
});

test("runSignedIn passes results and rejections through, and reports only Unauthorized", async () => {
  const expired = vi.fn<() => void>();
  const stop = onSignInExpired(expired);
  const call = (client: unknown) => (client as typeof api).sessions.list() as never;

  api.sessions.list.mockResolvedValue(["a"]);
  await expect(runSignedIn(call)).resolves.toEqual(["a"]);
  const notFound = new NotFound();
  api.sessions.list.mockRejectedValue(notFound);
  await expect(runSignedIn(call)).rejects.toBe(notFound);
  expect(expired).not.toHaveBeenCalled();

  const unauthorized = new Unauthorized();
  api.sessions.list.mockRejectedValue(unauthorized);
  await expect(runSignedIn(call)).rejects.toBe(unauthorized);
  expect(expired).toHaveBeenCalledTimes(1);

  // After it stops listening, reports go nowhere.
  stop();
  reportApiError(unauthorized);
  expect(expired).toHaveBeenCalledTimes(1);
});

test("a media link counts as old 45 minutes after it arrived", () => {
  expect(LINK_MAX_AGE_MS).toBe(45 * 60 * 1000);
  expect(linkIsStale(1000, 1000 + LINK_MAX_AGE_MS - 1)).toBe(false);
  expect(linkIsStale(1000, 1000 + LINK_MAX_AGE_MS)).toBe(true);
});
