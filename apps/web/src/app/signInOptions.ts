/**
 * How people can sign in on this site (`GET /api/public/sign-in-options`):
 * the Discord button shows only where the site has a Discord app. A failure
 * means "email only", never an error on the page.
 */
import type { SignInOptions } from "@smash-clips/core";
import { useEffect, useState } from "react";
import { run } from "../api.ts";

const EMAIL_ONLY: SignInOptions = { discord: false };

export const useSignInOptions = (): SignInOptions => {
  const [options, setOptions] = useState<SignInOptions>(EMAIL_ONLY);
  useEffect(() => {
    let live = true;
    void Promise.resolve()
      .then(() => run((api) => api.public.signInOptions()))
      .then(
        (answer) => live && setOptions(answer),
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, []);
  return options;
};
