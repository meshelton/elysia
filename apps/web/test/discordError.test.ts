import { expect, test } from "vitest";
import { discordError } from "../src/app/authClient.ts";

const of = (query: string) => discordError(new URLSearchParams(query));

test("no error in the address, nothing to say", () => {
  expect(of("")).toBeUndefined();
  expect(of("next=/sessions")).toBeUndefined();
  expect(of("error=")).toBeUndefined();
});

test("each refusal is put in words", () => {
  expect(of("error=INVITE_REQUIRED")).toContain("invite link");
  expect(of("error=INVITE_INVALID&error_description=This+invite+is+not+valid")).toBe("This invite is not valid");
  expect(of("error=INVITE_INVALID")).toContain("new one");
  expect(of("error=account_not_linked")).toContain("Link Discord");
  expect(of("error=account_already_linked_to_different_user")).toContain("another account");
  expect(of("error=access_denied")).toContain("cancelled");
  expect(of("error=something_else")).toContain("something_else");
});
