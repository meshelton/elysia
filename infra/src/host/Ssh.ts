/** Run commands on a server over SSH, with the caller's own keys or agent. */
import * as Effect from "effect/Effect";
import { execFile } from "node:child_process";

export class CommandError extends Error {
  readonly _tag = "CommandError";
}

/** Run a local program. Fails with its stderr when it exits non-zero. */
export const run = (
  program: string,
  args: string[],
  options: { timeoutMs?: number; input?: string } = {},
): Effect.Effect<string, CommandError> =>
  Effect.callback<string, CommandError>((resume) => {
    const child = execFile(
      program,
      args,
      { timeout: options.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resume(Effect.fail(new CommandError(`${program} failed: ${(stderr || error.message).trim()}`)));
        } else {
          resume(Effect.succeed(stdout.trim()));
        }
      },
    );
    if (options.input !== undefined) child.stdin?.end(options.input);
    return Effect.sync(() => void child.kill());
  });

const SSH_OPTIONS = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=10",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "ServerAliveInterval=15",
];

/** Run a shell command on `user@host`. The host key must already be in known_hosts. */
export const ssh = (
  target: { user: string; host: string },
  command: string,
  options: { timeoutMs?: number } = {},
): Effect.Effect<string, CommandError> =>
  run("ssh", [...SSH_OPTIONS, `${target.user}@${target.host}`, "--", command], options);
