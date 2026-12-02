// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BadRequest, Forbidden, NotFound, Unauthorized } from "effect/http-api/HttpApiError";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onSignInExpired } from "../src/app/signedIn.ts";
import { AdminPage } from "../src/features/admin/index.tsx";
import { invites, kim, overview, sam, sessionA, sessionB } from "../src/features/admin/testing/fixtures.ts";

// The page calls `run((api) => api.admin.overview())`; here `api` is this object of mocks.
const api = vi.hoisted(() => ({
  account: { me: vi.fn() },
  admin: {
    overview: vi.fn(),
    renameSession: vi.fn(),
    deleteSession: vi.fn(),
    reassembleSession: vi.fn(),
    renameClip: vi.fn(),
    deleteClip: vi.fn(),
    listUsers: vi.fn(),
    setRole: vi.fn(),
    listInvites: vi.fn(),
    createInvite: vi.fn(),
    revokeInvite: vi.fn(),
  },
}));
vi.mock("../src/api.ts", () => ({ run: (call: (client: typeof api) => unknown) => call(api) }));
// What game modules add to the page has its own tests (smashPages.test.tsx); here it stays quiet.
vi.mock("../src/features/smash/api.ts", () => ({ runSmash: () => new Promise<never>(() => {}) }));

const never = () => new Promise<never>(() => {});
const region = (name: string) => within(screen.getByRole("region", { name }));

beforeEach(() => {
  vi.resetAllMocks();
  api.account.me.mockResolvedValue(sam);
  api.admin.overview.mockResolvedValue(overview);
  api.admin.listUsers.mockResolvedValue([sam, kim]);
  api.admin.listInvites.mockResolvedValue([]);
});
afterEach(cleanup);

/** Render the page and wait for the storage list. */
const openPage = async () => {
  const user = userEvent.setup();
  const view = render(<AdminPage />);
  await screen.findByRole("link", { name: sessionA.title });
  return { user, ...view };
};

const showClips = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(region("Storage").getByRole("button", { name: `2 clips in ${sessionA.title}` }));

describe("storage", () => {
  it("shows the total, each session with its size, and its clips once opened", async () => {
    const { user } = await openPage();
    const storage = region("Storage");

    expect(storage.getByText("4.1 GB stored · 2 sessions · 2 clips")).toBeTruthy();
    const rowA = storage.getByRole("link", { name: sessionA.title }).closest("li")!;
    expect(within(rowA).getByText("3.2 GB")).toBeTruthy();
    expect(rowA.querySelector("time")?.getAttribute("datetime")).toBe(sessionA.startedAt);
    const rowB = storage.getByRole("link", { name: sessionB.title }).closest("li")!;
    expect(within(rowB).getByText("800 MB")).toBeTruthy();

    // Clips are folded away until asked for.
    expect(storage.queryByRole("link", { name: "Triple kill" })).toBeNull();
    await showClips(user);
    const clip = storage.getByRole("link", { name: "Triple kill" }).closest("li")!;
    expect(within(clip).getByText("45 MB")).toBeTruthy();
    expect(within(storage.getByRole("link", { name: "The comeback" }).closest("li")!).getByText("12 MB")).toBeTruthy();
    // They sit inside their session's row.
    expect(rowA.contains(clip)).toBe(true);
  });

  it("says why when the overview cannot be loaded", async () => {
    api.admin.overview.mockRejectedValue(new Forbidden({}));
    render(<AdminPage />);
    expect((await region("Storage").findByRole("alert")).textContent).toMatch(/Could not load.*not allowed/);
  });
});

describe("assemble again (D46)", () => {
  it("asks for the session to be assembled again and says where the work is", async () => {
    api.admin.reassembleSession.mockResolvedValue({ workflow: "SessionReassembly", executionId: "run-1" });
    const { user } = await openPage();
    await user.click(region("Storage").getByRole("button", { name: `Assemble ${sessionA.title} again` }));
    expect(api.admin.reassembleSession).toHaveBeenCalledWith({ params: { sessionId: sessionA.id } });
    expect((await region("Storage").findByText(/is being assembled again/)).textContent).toMatch(/workflows list/);
  });

  it("says why when it is refused", async () => {
    api.admin.reassembleSession.mockRejectedValue(new Forbidden({}));
    const { user } = await openPage();
    await user.click(region("Storage").getByRole("button", { name: `Assemble ${sessionB.title} again` }));
    expect((await region("Storage").findByRole("alert")).textContent).toMatch(/Could not assemble .* again/);
  });
});

describe("rename", () => {
  it("sends the new title and shows it", async () => {
    api.admin.renameSession.mockImplementation(async ({ payload }) => ({ ...sessionA, title: payload.title }));
    const { user } = await openPage();

    await user.click(screen.getByRole("button", { name: `Rename session ${sessionA.title}` }));
    const input = screen.getByRole("textbox", { name: `New name for session ${sessionA.title}` });
    expect(document.activeElement).toBe(input);
    await user.clear(input);
    await user.type(input, "  Grand finals {Enter}");

    expect(await screen.findByRole("link", { name: "Grand finals" })).toBeTruthy();
    expect(api.admin.renameSession).toHaveBeenCalledWith({
      params: { sessionId: sessionA.id },
      payload: { title: "Grand finals" },
    });
    expect(screen.queryByRole("link", { name: sessionA.title })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /New name/ })).toBeNull();
    // Focus returns to the row's rename button, now named after the new title.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename session Grand finals" }));
  });

  it("renames a clip through the clip endpoint", async () => {
    api.admin.renameClip.mockImplementation(async ({ payload }) => ({ title: payload.title }));
    const { user } = await openPage();
    await showClips(user);

    await user.click(screen.getByRole("button", { name: "Rename clip Triple kill" }));
    const input = screen.getByRole("textbox", { name: "New name for clip Triple kill" });
    await user.clear(input);
    await user.type(input, "Quad kill");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("link", { name: "Quad kill" })).toBeTruthy();
    expect(api.admin.renameClip).toHaveBeenCalledWith({
      params: { clipId: sessionA.clips[0]!.id },
      payload: { title: "Quad kill" },
    });
    expect(api.admin.renameSession).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "The comeback" })).toBeTruthy();
  });

  it("shows the reason for a rejected rename and keeps the old title", async () => {
    api.admin.renameSession.mockRejectedValue(new BadRequest({}));
    const { user } = await openPage();

    await user.click(screen.getByRole("button", { name: `Rename session ${sessionA.title}` }));
    const input = screen.getByRole("textbox", { name: /New name for session/ });
    await user.clear(input);
    await user.type(input, "Nope{Enter}");

    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not rename.*refused/);
    // The editor stays open with what was typed; cancelling shows the list as it was.
    expect((input as HTMLInputElement).value).toBe("Nope");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("link", { name: sessionA.title })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Nope" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not send an empty name, and Escape cancels", async () => {
    const { user } = await openPage();
    await user.click(screen.getByRole("button", { name: `Rename session ${sessionA.title}` }));
    const input = screen.getByRole("textbox", { name: /New name for session/ });
    await user.clear(input);
    await user.type(input, "   {Enter}");
    expect(screen.getByRole("alert").textContent).toMatch(/cannot be empty/);
    expect(api.admin.renameSession).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(screen.getByRole("link", { name: sessionA.title })).toBeTruthy();
    expect(api.admin.renameSession).not.toHaveBeenCalled();
  });
});

describe("delete", () => {
  it("asks first, naming the session and its clip count; cancelling calls nothing", async () => {
    const { user } = await openPage();
    await user.click(screen.getByRole("button", { name: `Delete session ${sessionA.title}` }));

    const dialog = screen.getByRole("alertdialog", { name: `Delete the session "${sessionA.title}"?` });
    expect(dialog.textContent).toMatch(/All 2 of its clips are deleted with it/);
    expect(dialog.textContent).toContain("3.2 GB");

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.admin.deleteSession).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: sessionA.title })).toBeTruthy();
    // Focus goes back to where the admin was.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: `Delete session ${sessionA.title}` }));
  });

  it("deletes a session only after DELETE is typed, then removes its row", async () => {
    api.admin.deleteSession.mockResolvedValue(undefined);
    const { user } = await openPage();
    // The follow-up fetch for fresh sizes never answers here, so the row can
    // only have gone because the page removed it itself.
    api.admin.overview.mockImplementation(never);

    await user.click(screen.getByRole("button", { name: `Delete session ${sessionA.title}` }));
    const dialog = within(screen.getByRole("alertdialog"));
    const confirm = dialog.getByRole("button", { name: "Delete session" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await user.type(dialog.getByRole("textbox", { name: "Type DELETE to confirm" }), "delet{Enter}");
    expect(api.admin.deleteSession).not.toHaveBeenCalled();
    await user.keyboard("e");
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);

    await waitFor(() => expect(screen.queryByRole("link", { name: sessionA.title })).toBeNull());
    expect(api.admin.deleteSession).toHaveBeenCalledExactlyOnceWith({ params: { sessionId: sessionA.id } });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("link", { name: sessionB.title })).toBeTruthy();
  });

  it("refreshes the sizes from the server after a delete", async () => {
    api.admin.deleteSession.mockResolvedValue(undefined);
    const { user } = await openPage();
    api.admin.overview.mockResolvedValue({ totalBytes: 800_000_000, sessions: [sessionB] });

    await user.click(screen.getByRole("button", { name: `Delete session ${sessionA.title}` }));
    await user.type(screen.getByRole("textbox", { name: "Type DELETE to confirm" }), "DELETE{Enter}");

    expect(await screen.findByText("800 MB stored · 1 session · 0 clips")).toBeTruthy();
  });

  it("deletes a clip after one confirmation, and Escape backs out", async () => {
    api.admin.deleteClip.mockResolvedValue(undefined);
    const { user } = await openPage();
    api.admin.overview.mockImplementation(never);
    await showClips(user);

    await user.click(screen.getByRole("button", { name: "Delete clip Triple kill" }));
    expect(screen.getByRole("alertdialog", { name: 'Delete the clip "Triple kill"?' }).textContent).toMatch(
      /share link will stop working/,
    );
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.admin.deleteClip).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Delete clip Triple kill" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete clip" }));

    await waitFor(() => expect(screen.queryByRole("link", { name: "Triple kill" })).toBeNull());
    expect(api.admin.deleteClip).toHaveBeenCalledExactlyOnceWith({ params: { clipId: sessionA.clips[0]!.id } });
    expect(screen.getByRole("link", { name: "The comeback" })).toBeTruthy();
    expect(screen.getByRole("link", { name: sessionA.title })).toBeTruthy();
  });

  it("shows the reason for a failed delete and leaves the list as it was", async () => {
    api.admin.deleteClip.mockRejectedValue(new NotFound({}));
    const { user } = await openPage();
    await showClips(user);

    await user.click(screen.getByRole("button", { name: "Delete clip Triple kill" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete clip" }));

    expect((await region("Storage").findByRole("alert")).textContent).toMatch(
      /Could not delete "Triple kill".*no longer exists/,
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("link", { name: "Triple kill" })).toBeTruthy();
    expect(api.admin.overview).toHaveBeenCalledTimes(1);
  });
});

describe("people", () => {
  const roleOf = (name: string) => region("People").getByRole("combobox", { name: `Role for ${name}` }) as HTMLSelectElement;

  it("lists users with their roles; changing one calls the API and shows the new role", async () => {
    api.admin.setRole.mockImplementation(async ({ payload }) => ({ ...kim, role: payload.role }));
    const { user } = await openPage();
    await region("People").findByText(kim.email);
    expect(roleOf("Sam").value).toBe("admin");
    expect(roleOf("Kim").value).toBe("member");

    await user.selectOptions(roleOf("Kim"), "admin");

    await waitFor(() => expect(roleOf("Kim").value).toBe("admin"));
    expect(api.admin.setRole).toHaveBeenCalledExactlyOnceWith({ params: { userId: kim.id }, payload: { role: "admin" } });
    expect(roleOf("Kim").disabled).toBe(false);
  });

  it("does not let you change your own admin role", async () => {
    const { user } = await openPage();
    await region("People").findByText(kim.email);

    expect(roleOf("Sam").disabled).toBe(true);
    expect(region("People").getByText("You cannot change your own admin role.")).toBeTruthy();
    await user.selectOptions(roleOf("Sam"), "member").catch(() => {});
    expect(roleOf("Sam").value).toBe("admin");
    expect(api.admin.setRole).not.toHaveBeenCalled();
    // Other people's rows stay changeable.
    expect(roleOf("Kim").disabled).toBe(false);
  });

  it("shows the server's refusal and keeps the old role", async () => {
    api.admin.setRole.mockRejectedValue(new Forbidden({}));
    const { user } = await openPage();
    await region("People").findByText(kim.email);

    await user.selectOptions(roleOf("Kim"), "guest");

    expect((await region("People").findByRole("alert")).textContent).toMatch(/Could not change Kim's role.*refused/);
    expect(roleOf("Kim").value).toBe("member");
  });
});

describe("invites", () => {
  it("lists invites with role, dates and state; only open ones can be revoked", async () => {
    const all = invites();
    api.admin.listInvites.mockResolvedValue([all.open, all.used, all.expired]);
    await openPage();
    const section = region("Invites");
    await section.findByRole("table");

    const rows = section.getAllByRole("row").slice(1);
    expect(rows.map((row) => row.getAttribute("data-state"))).toEqual(["open", "used", "expired"]);
    expect(within(rows[0]!).getByText("open")).toBeTruthy();
    expect(within(rows[2]!).getByText("guest")).toBeTruthy();
    expect([...rows[0]!.querySelectorAll("time")].map((time) => time.getAttribute("datetime"))).toEqual([
      all.open.createdAt,
      all.open.expiresAt,
    ]);
    expect(within(rows[0]!).getByRole("button", { name: /^Revoke/ })).toBeTruthy();
    expect(within(rows[1]!).queryByRole("button")).toBeNull();
    expect(within(rows[2]!).queryByRole("button")).toBeNull();
  });

  it("shows a new invite's link once, with copy, and not after leaving and returning", async () => {
    const made = { ...invites().open, id: "inv-new", role: "guest" as const };
    api.admin.createInvite.mockResolvedValue({ invite: made, url: "/signup?invite=s3cret" });
    const { user, unmount } = await openPage();
    const link = `${window.location.origin}/signup?invite=s3cret`;

    await user.selectOptions(region("Invites").getByRole("combobox", { name: "Role for the new invite" }), "guest");
    await user.click(region("Invites").getByRole("button", { name: "Make invite" }));

    const input = (await region("Invites").findByRole("textbox", { name: /Invite link/ })) as HTMLInputElement;
    expect(api.admin.createInvite).toHaveBeenCalledExactlyOnceWith({ payload: { role: "guest" } });
    expect(input.value).toBe(link);
    expect(region("Invites").getByText(/will not be shown again/)).toBeTruthy();
    // The new invite joins the list straight away.
    expect(region("Invites").getAllByRole("row")).toHaveLength(2);

    await user.click(region("Invites").getByRole("button", { name: "Copy link" }));
    expect(await region("Invites").findByText("Copied.")).toBeTruthy();
    expect(await navigator.clipboard.readText()).toBe(link);

    // Leave the page and come back: the server lists the invite but never its link.
    unmount();
    api.admin.listInvites.mockResolvedValue([made]);
    render(<AdminPage />);
    await region("Invites").findByRole("table");
    expect(region("Invites").getAllByRole("row")).toHaveLength(2);
    expect(screen.queryByRole("textbox", { name: /Invite link/ })).toBeNull();
    expect(screen.queryByDisplayValue(/s3cret/)).toBeNull();
    expect(document.body.textContent).not.toContain("s3cret");
  });

  it("revoke removes an open invite", async () => {
    const all = invites();
    api.admin.listInvites.mockResolvedValue([all.open, all.used]);
    api.admin.revokeInvite.mockResolvedValue(undefined);
    const { user } = await openPage();
    await region("Invites").findByRole("table");

    await user.click(region("Invites").getByRole("button", { name: /^Revoke/ }));

    await waitFor(() => expect(region("Invites").getAllByRole("row")).toHaveLength(2));
    expect(api.admin.revokeInvite).toHaveBeenCalledExactlyOnceWith({ params: { inviteId: all.open.id } });
    expect(region("Invites").getAllByRole("row")[1]!.getAttribute("data-state")).toBe("used");
  });

  it("keeps the invite and says why when revoking fails", async () => {
    const all = invites();
    api.admin.listInvites.mockResolvedValue([all.open]);
    api.admin.revokeInvite.mockRejectedValue(new NotFound({}));
    const { user } = await openPage();
    await region("Invites").findByRole("table");

    await user.click(region("Invites").getByRole("button", { name: /^Revoke/ }));

    expect((await region("Invites").findByRole("alert")).textContent).toMatch(/Could not revoke/);
    expect(region("Invites").getAllByRole("row")).toHaveLength(2);
  });
});

describe("the confirm dialog's focus", () => {
  it("moves focus to the section's heading after a delete removed the row it came from", async () => {
    api.admin.deleteClip.mockResolvedValue(undefined);
    const { user } = await openPage();
    // After the delete the server's overview no longer has the clip.
    api.admin.overview.mockResolvedValue({
      ...overview,
      sessions: [{ ...sessionA, clips: sessionA.clips.slice(1) }, sessionB],
    });
    await showClips(user);

    await user.click(screen.getByRole("button", { name: "Delete clip Triple kill" }));
    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete clip" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByRole("link", { name: "Triple kill" })).toBeNull();

    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Storage" }));
  });

  it("goes back to the button that opened it when the delete is cancelled", async () => {
    const { user } = await openPage();
    await showClips(user);
    const opener = screen.getByRole("button", { name: "Delete clip Triple kill" });
    await user.click(opener);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(opener);
  });

  it("keeps Tab inside while the delete is under way and its buttons are disabled", async () => {
    api.admin.deleteClip.mockImplementation(never);
    const { user } = await openPage();
    await showClips(user);

    await user.click(screen.getByRole("button", { name: "Delete clip Triple kill" }));
    const dialog = screen.getByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete clip" }));
    await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true));

    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab({ shift: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("brings Tab from the dialog itself to its fields, never out", async () => {
    api.admin.deleteSession.mockImplementation(never);
    const { user } = await openPage();
    await user.click(screen.getByRole("button", { name: `Delete session ${sessionA.title}` }));
    const dialog = screen.getByRole("alertdialog");
    const input = within(dialog).getByRole("textbox", { name: "Type DELETE to confirm" });
    await user.type(input, "DELETE{Enter}");
    await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true));
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
});

describe("an ended sign-in", () => {
  it("is reported to the shell from every section and from a change", async () => {
    const expired = vi.fn<() => void>();
    const stop = onSignInExpired(expired);
    try {
      api.admin.overview.mockRejectedValue(new Unauthorized());
      api.admin.listUsers.mockRejectedValue(new Unauthorized());
      api.admin.listInvites.mockRejectedValue(new Unauthorized());
      const user = userEvent.setup();
      render(<AdminPage />);
      expect((await region("Storage").findByRole("alert")).textContent).toMatch(/signed out/);
      await region("People").findByRole("alert");
      await region("Invites").findByRole("alert");
      // Storage, people and invites each asked and each was refused.
      expect(expired.mock.calls.length).toBeGreaterThanOrEqual(3);

      expired.mockClear();
      api.admin.createInvite.mockRejectedValue(new Unauthorized());
      await user.click(region("Invites").getByRole("button", { name: "Make invite" }));
      await waitFor(() => expect(expired).toHaveBeenCalledTimes(1));
    } finally {
      stop();
    }
  });

  it("is not reported for a refusal that is not about the sign-in", async () => {
    const expired = vi.fn<() => void>();
    const stop = onSignInExpired(expired);
    try {
      api.admin.overview.mockRejectedValue(new Forbidden({}));
      render(<AdminPage />);
      await region("Storage").findByRole("alert");
      expect(expired).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});
