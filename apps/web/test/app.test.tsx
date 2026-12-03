// @vitest-environment jsdom
/**
 * The shell end to end: router, guards, sign-in, sign-up and sign-out.
 *
 * Two things are faked. The API client (`src/api.ts`) is replaced by an object
 * whose methods the tests script. BetterAuth's real React client is kept and
 * only `fetch` under it is faked, so these tests see the requests the server
 * will see: the address, the body and the invite header.
 */
import { Id, INVITE_COOKIE, INVITE_HEADER, type User } from "@smash-clips/core";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Forbidden, Unauthorized } from "effect/http-api/HttpApiError";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { routes } from "../src/app/routes.tsx";
import { paths } from "../src/routes.ts";

const api = vi.hoisted(() => ({
  account: { me: vi.fn() },
  sessions: { list: vi.fn() },
  public: { signInOptions: vi.fn() },
}));

// BetterAuth's client takes hold of `fetch` when it is created, which is when
// the app's modules load. So the fake has to be in place before any import:
// a fixed stand-in that hands every call to a mock each test scripts.
const fetchMock = vi.hoisted(() => {
  const mock = vi.fn<typeof fetch>();
  globalThis.fetch = (input, init) => mock(input, init);
  return mock;
});

vi.mock("../src/api.ts", () => ({
  run: (call: (client: typeof api) => Promise<unknown>) => call(api),
}));

// The feature pages are other packages' work; stand-ins keep these tests about the shell.
vi.mock("../src/features/viewer/index.tsx", () => ({
  SessionPage: ({ sessionId }: { sessionId: string }) => <p>viewer for {sessionId}</p>,
}));
vi.mock("../src/features/share/index.tsx", () => ({
  SharedClipPage: ({ clipId }: { clipId: string }) => <p>shared clip {clipId}</p>,
}));
vi.mock("../src/features/admin/index.tsx", () => ({ AdminPage: () => <p>the admin page</p> }));

const member: User = { id: "u1", name: "Mina", email: "mina@example.com", role: "member" };
const admin: User = { id: "u2", name: "Ada", email: "ada@example.com", role: "admin" };
const sessionId = Id.make("0193f1a0-0000-4000-8000-000000000001");

type AuthRequest = { path: string; method: string; headers: Headers; body: unknown };
type AuthAnswer = { status: number; body: unknown };

/** Fakes the BetterAuth server: records each request and answers with what `answer` returns. */
const fakeAuthServer = (answer: (request: AuthRequest) => AuthAnswer) => {
  const requests: AuthRequest[] = [];
  fetchMock.mockImplementation(
    async (input, init) => {
      const asRequest = input instanceof Request ? input : undefined;
      const url = new URL(asRequest?.url ?? String(input), window.location.origin);
      const rawBody = asRequest ? await asRequest.text() : init?.body;
      const request: AuthRequest = {
        path: url.pathname,
        method: asRequest?.method ?? init?.method ?? "GET",
        headers: new Headers(asRequest?.headers ?? init?.headers),
        body: typeof rawBody === "string" && rawBody !== "" ? JSON.parse(rawBody) : undefined,
      };
      requests.push(request);
      const { status, body } = answer(request);
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  );
  return requests;
};

const signedOut = () => api.account.me.mockRejectedValue(new Unauthorized());
const signedInAs = (user: User) => api.account.me.mockResolvedValue(user);

const open = (path: string) => {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
};

const where = (router: ReturnType<typeof open>) => router.state.location.pathname + router.state.location.search;

beforeEach(() => {
  api.sessions.list.mockResolvedValue([]);
  api.public.signInOptions.mockResolvedValue({ discord: false });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const fillSignIn = async (email: string, password: string) => {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: "Sign in" }));
};

test("signed out, opening the session list lands on sign-in", async () => {
  signedOut();
  const router = open(paths.sessions);
  expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
  expect(where(router)).toBe(paths.login);
  expect(api.sessions.list).not.toHaveBeenCalled();
});

test("signed out, a session page lands on sign-in, and signing in arrives at that session", async () => {
  signedOut();
  const requests = fakeAuthServer(() => {
    signedInAs(member); // the cookie is set: `me` now answers
    return { status: 200, body: { token: "t", user: { id: member.id } } };
  });
  const router = open(paths.session(sessionId));

  await screen.findByRole("button", { name: "Sign in" });
  expect(router.state.location.pathname).toBe(paths.login);
  expect(screen.queryByText(/viewer for/)).toBeNull();

  await fillSignIn("mina@example.com", "correct horse");

  expect(await screen.findByText(`viewer for ${sessionId}`)).toBeTruthy();
  expect(where(router)).toBe(paths.session(sessionId));
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    path: "/api/auth/sign-in/email",
    method: "POST",
    body: { email: "mina@example.com", password: "correct horse" },
  });
});

test("signing in from the front door arrives at the session list", async () => {
  signedOut();
  fakeAuthServer(() => {
    signedInAs(member);
    return { status: 200, body: { token: "t", user: { id: member.id } } };
  });
  const router = open(paths.sessions);
  await fillSignIn("mina@example.com", "correct horse");
  expect(await screen.findByRole("heading", { name: "Sessions" })).toBeTruthy();
  expect(where(router)).toBe(paths.sessions);
});

test("a return address pointing at another site is ignored", async () => {
  signedInAs(member);
  const router = open(`${paths.login}?next=${encodeURIComponent("//evil.example/x")}`);
  expect(await screen.findByRole("heading", { name: "Sessions" })).toBeTruthy();
  expect(where(router)).toBe(paths.sessions);
});

test("a failed sign-in shows the server's reason and stays on sign-in", async () => {
  signedOut();
  fakeAuthServer(() => ({ status: 401, body: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" } }));
  const router = open(paths.sessions);
  await fillSignIn("mina@example.com", "wrong");
  expect((await screen.findByRole("alert")).textContent).toBe("Invalid email or password");
  expect(where(router)).toBe(paths.login);
  // The form is usable again for another try.
  expect((screen.getByRole("button", { name: "Sign in" }) as HTMLButtonElement).disabled).toBe(false);
});

test("a sign-in that cannot reach the server says so", async () => {
  signedOut();
  fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
  open(paths.login);
  await fillSignIn("mina@example.com", "pw");
  expect((await screen.findByRole("alert")).textContent).toMatch(/Could not reach the server/);
});

test("the shared clip page renders signed out, without the signed-in layout", async () => {
  signedOut();
  const router = open(paths.sharedClip("clip-1"));
  expect(await screen.findByText("shared clip clip-1")).toBeTruthy();
  await waitFor(() => expect(api.account.me).toHaveBeenCalled());
  expect(where(router)).toBe(paths.sharedClip("clip-1"));
  expect(screen.queryByRole("navigation")).toBeNull();
  expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
});

test("the shared clip page has no signed-in layout even for a signed-in user", async () => {
  signedInAs(member);
  open(paths.sharedClip("clip-1"));
  expect(await screen.findByText("shared clip clip-1")).toBeTruthy();
  await waitFor(() => expect(api.account.me).toHaveBeenCalled());
  expect(screen.queryByRole("navigation")).toBeNull();
});

test("a member sees their name, no admin link, and 'not allowed' on the admin page", async () => {
  signedInAs(member);
  open(paths.admin);
  expect(await screen.findByRole("heading", { name: "Not allowed" })).toBeTruthy();
  expect(screen.queryByText("the admin page")).toBeNull();
  expect(screen.getByText("Mina")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Sessions" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Admin" })).toBeNull();
});

test("an admin gets the admin page and an admin link", async () => {
  signedInAs(admin);
  open(paths.admin);
  expect(await screen.findByText("the admin page")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Admin" }).getAttribute("href")).toBe(paths.admin);
  expect(screen.queryByRole("heading", { name: "Not allowed" })).toBeNull();
});

test("a guest account is told it has no archive access rather than being looped to sign-in", async () => {
  api.account.me.mockRejectedValue(new Forbidden());
  const router = open(paths.sessions);
  expect(await screen.findByRole("heading", { name: "Not allowed" })).toBeTruthy();
  expect(where(router)).toBe(paths.sessions);
  expect(api.sessions.list).not.toHaveBeenCalled();
});

test("when the server cannot be asked who you are, the error is shown and can be retried", async () => {
  api.account.me.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  open(paths.sessions);
  expect((await screen.findByRole("alert")).textContent).toMatch(/Could not reach the server/);
  signedInAs(member);
  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("heading", { name: "Sessions" })).toBeTruthy();
});

const fillSignUp = async () => {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText("Name"), "Mina");
  await user.type(screen.getByLabelText("Email"), "mina@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign up" }));
};

test("sign-up sends the invite token in the invite header and signs the new member in", async () => {
  signedOut();
  const requests = fakeAuthServer(() => {
    signedInAs(member);
    return { status: 200, body: { token: "t", user: { id: member.id } } };
  });
  const router = open(paths.signup("tok/en 1"));
  await fillSignUp();

  expect(await screen.findByRole("heading", { name: "Sessions" })).toBeTruthy();
  expect(where(router)).toBe(paths.sessions);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    path: "/api/auth/sign-up/email",
    method: "POST",
    body: { name: "Mina", email: "mina@example.com", password: "correct horse" },
  });
  expect(requests[0]!.headers.get(INVITE_HEADER)).toBe("tok/en 1");
});

test("sign-up shows the server's refusal when the invite is bad", async () => {
  signedOut();
  const requests = fakeAuthServer(() => ({ status: 403, body: { message: "This invite link has expired or was already used." } }));
  const router = open(paths.signup("stale"));
  await fillSignUp();
  expect((await screen.findByRole("alert")).textContent).toBe("This invite link has expired or was already used.");
  expect(requests[0]!.headers.get(INVITE_HEADER)).toBe("stale");
  expect(router.state.location.pathname).toBe("/signup");
});

test("a refusal with no words still shows an error", async () => {
  signedOut();
  fakeAuthServer(() => ({ status: 403, body: {} }));
  open(paths.signup("stale"));
  await fillSignUp();
  expect((await screen.findByRole("alert")).textContent).toMatch(/Sign-up failed/);
});

test("sign-up without an invite token shows the invite message and no form", async () => {
  signedOut();
  const requests = fakeAuthServer(() => ({ status: 500, body: {} }));
  open("/signup");
  expect(await screen.findByRole("heading", { name: "You need an invite link" })).toBeTruthy();
  expect(screen.queryByLabelText("Email")).toBeNull();
  expect(screen.queryByRole("button", { name: "Sign up" })).toBeNull();
  expect(requests).toHaveLength(0);
});

test("sign-out returns to sign-in, and a protected page is no longer reachable", async () => {
  signedInAs(member);
  const requests = fakeAuthServer(() => {
    signedOut(); // the cookie is gone
    return { status: 200, body: { success: true } };
  });
  const router = open(paths.session(sessionId));
  await screen.findByText(`viewer for ${sessionId}`);

  await userEvent.setup().click(screen.getByRole("button", { name: "Sign out" }));

  expect(await screen.findByRole("button", { name: "Sign in" })).toBeTruthy();
  // Plain sign-in: the next person to sign in is not dropped onto the page the last one left.
  expect(where(router)).toBe(paths.login);
  expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /api/auth/sign-out"]);

  await router.navigate(paths.session(sessionId));
  await waitFor(() => expect(router.state.location.pathname).toBe(paths.login));
  expect(screen.queryByText(/viewer for/)).toBeNull();
  expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
});

test("a failed sign-out is reported and the user stays signed in", async () => {
  signedInAs(member);
  fakeAuthServer(() => ({ status: 500, body: { message: "Could not end the session" } }));
  open(paths.sessions);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Sign out" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not end the session");
  expect(screen.getByText("Mina")).toBeTruthy();
});

test("an unknown address says so", async () => {
  signedOut();
  open("/nope");
  expect(await screen.findByRole("heading", { name: "Page not found" })).toBeTruthy();
});

test("without a Discord app there is no Discord button", async () => {
  signedOut();
  open(paths.login);
  await screen.findByRole("button", { name: "Sign in" });
  await waitFor(() => expect(api.public.signInOptions).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "Continue with Discord" })).toBeNull();
});

test("Continue with Discord on sign-in asks BetterAuth to leave for Discord, coming back where the person was headed", async () => {
  signedOut();
  api.public.signInOptions.mockResolvedValue({ discord: true });
  const requests = fakeAuthServer(() => ({ status: 200, body: { url: "https://discord.com/api/oauth2/authorize?x=1", redirect: false } }));
  open(`${paths.login}?next=${encodeURIComponent(paths.session(sessionId))}`);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Continue with Discord" }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toMatchObject({
    path: "/api/auth/sign-in/social",
    method: "POST",
    body: { provider: "discord", callbackURL: paths.session(sessionId), errorCallbackURL: paths.login },
  });
});

test("Continue with Discord on an invite puts the invite in its cookie for the way back", async () => {
  signedOut();
  api.public.signInOptions.mockResolvedValue({ discord: true });
  const cookies: string[] = [];
  vi.spyOn(Document.prototype, "cookie", "set").mockImplementation((value: string) => void cookies.push(value));
  const requests = fakeAuthServer(() => ({ status: 200, body: { url: "https://discord.com/api/oauth2/authorize?x=1", redirect: false } }));
  open(paths.signup("tok/en 1"));
  await userEvent.setup().click(await screen.findByRole("button", { name: "Continue with Discord" }));
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(cookies).toHaveLength(1);
  expect(cookies[0]).toMatch(new RegExp(`^${INVITE_COOKIE}=tok%2Fen%201; Path=/api/auth; Max-Age=600; SameSite=Lax`));
  expect(requests[0]).toMatchObject({
    path: "/api/auth/sign-in/social",
    body: { provider: "discord", callbackURL: paths.sessions, errorCallbackURL: paths.signup("tok/en 1") },
  });
});

test("a return from Discord without an account says how to get one", async () => {
  signedOut();
  api.public.signInOptions.mockResolvedValue({ discord: true });
  open(`${paths.login}?error=INVITE_REQUIRED&error_description=Signing+up+needs+an+invite`);
  expect((await screen.findByRole("alert")).textContent).toContain("open an invite link from an admin");
});

test("a signed-in account without Discord is offered Link Discord, which leaves for Discord and comes back to the same page", async () => {
  signedInAs(member);
  api.public.signInOptions.mockResolvedValue({ discord: true });
  const requests = fakeAuthServer((request) =>
    request.path === "/api/auth/list-accounts"
      ? { status: 200, body: [{ id: "a1", providerId: "credential", accountId: member.id }] }
      : { status: 200, body: { url: "https://discord.com/api/oauth2/authorize?x=1", redirect: false } },
  );
  open(paths.sessions);
  await userEvent.setup().click(await screen.findByRole("button", { name: "Link Discord" }));
  await waitFor(() => expect(requests.some((r) => r.path === "/api/auth/link-social")).toBe(true));
  expect(requests.find((r) => r.path === "/api/auth/link-social")).toMatchObject({
    method: "POST",
    body: { provider: "discord", callbackURL: paths.sessions, errorCallbackURL: paths.sessions },
  });
});

test("an account that already has Discord is not offered Link Discord", async () => {
  signedInAs(member);
  api.public.signInOptions.mockResolvedValue({ discord: true });
  const requests = fakeAuthServer(() => ({ status: 200, body: [{ id: "a2", providerId: "discord", accountId: "80351110224678912" }] }));
  open(paths.sessions);
  await screen.findByRole("heading", { name: "Sessions" });
  await waitFor(() => expect(requests.some((r) => r.path === "/api/auth/list-accounts")).toBe(true));
  expect(screen.queryByRole("button", { name: "Link Discord" })).toBeNull();
});
