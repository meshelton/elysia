#!/usr/bin/env node
// Measurement helper for the MicroVM renderer proof (docs/spikes/microvm-renderer.md).
// It creates real, billed MicroVMs, so nothing here runs on its own.
//
//   node infra/scripts/microvm-proof.mjs create <name> <cpus> <image> [idle] [port] [KEY=VALUE...]
//   node infra/scripts/microvm-proof.mjs resume <id> [path]      wait for "paused", then time one request
//   node infra/scripts/microvm-proof.mjs wait <id> <state> [timeoutSeconds]
//   node infra/scripts/microvm-proof.mjs watch <id> <seconds>    print each state change
//   node infra/scripts/microvm-proof.mjs get <id> [path]         one timed request to the endpoint
//   node infra/scripts/microvm-proof.mjs render <id> <call.json> [ndjson]   POST /render, timed
//   node infra/scripts/microvm-proof.mjs api <METHOD> <path> [json]
//   node infra/scripts/microvm-proof.mjs delete <id>
//
// The API token comes from DIGITALOCEAN_TOKEN or doctl's config and is never
// printed. Requests to a MicroVM use MICROVM_TOKEN when set (an access token
// for that one MicroVM), otherwise the API token.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MEMORY = { 1: 2048, 2: 4096, 4: 8192, 8: 16384, 16: 32768 };

const apiToken = () => {
  if (process.env.DIGITALOCEAN_TOKEN) return process.env.DIGITALOCEAN_TOKEN;
  const config = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "doctl", "config.yaml");
  const token = readFileSync(config, "utf8").match(/^access-token:\s*"?([^"\s]+)"?\s*$/m)?.[1];
  if (!token) throw new Error("No DigitalOcean token");
  return token;
};
const endpointToken = () => process.env.MICROVM_TOKEN || apiToken();

const now = () => performance.now();
const since = (t) => Math.round((now() - t) / 10) / 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const print = (value) => console.log(JSON.stringify(value));

const api = async (method, path, body) => {
  const response = await fetch(`https://api.digitalocean.com/v2${path}`, {
    method,
    headers: { authorization: `Bearer ${apiToken()}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  return { status: response.status, json };
};

const microvm = async (id) => (await api("GET", `/microvms/${id}`)).json?.microvm;
const hostOf = (vm) => vm?.urls?.find((u) => u.default)?.hostname;

const waitFor = async (id, state, timeoutSeconds = 600, everyMs = 500) => {
  const start = now();
  for (;;) {
    const vm = await microvm(id);
    if (vm?.state === state) return { vm, seconds: since(start) };
    if (vm?.state === "failed") throw new Error(`MicroVM failed: ${vm.failure_reason}`);
    if (since(start) > timeoutSeconds) throw new Error(`Still ${vm?.state} after ${timeoutSeconds}s`);
    await sleep(everyMs);
  }
};

/** One request to the MicroVM's endpoint, timed to headers and to the end of the body. */
const request = async (host, path, init = {}) => {
  const start = now();
  try {
    const response = await fetch(`https://${host}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${endpointToken()}`, ...init.headers },
    });
    const headerSeconds = since(start);
    const text = await response.text();
    return { status: response.status, headerSeconds, seconds: since(start), body: text.slice(0, 2000) };
  } catch (error) {
    return { status: 0, seconds: since(start), error: `${error.message} ${error.cause?.code ?? error.cause?.message ?? ""}` };
  }
};

const commands = {
  async create(name, cpus, image, idle = "5m", port = "8080", ...env) {
    const start = now();
    const created = await api("POST", "/microvms", {
      name,
      region: "mkc1",
      size: { cpu: Number(cpus), memory: MEMORY[cpus] },
      source: { oci_ref: image },
      http_port: Number(port),
      auto_pause: { idle_timeout: idle },
      environment: Object.fromEntries(env.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])),
      tags: ["sc2-proof"],
    });
    if (created.status !== 201) return print(created);
    const id = created.json.microvm.id;
    const apiSeconds = since(start);
    const { vm } = await waitFor(id, "running", 600, 250);
    const runningSeconds = since(start);
    // "running" is the VM. The endpoint may answer 404 for a moment after
    // that, and the server inside may need a moment more.
    const path = process.env.PROOF_PATH ?? "/health";
    const before = [];
    for (;;) {
      const answer = await request(hostOf(vm), path);
      if (answer.status === 200 || since(start) > 300) break;
      before.push(answer.status);
      await sleep(250);
    }
    print({ id, host: hostOf(vm), apiSeconds, runningSeconds, firstOkSeconds: since(start), statusesBefore: before });
  },

  async resume(id, path = "/health") {
    const { vm, seconds: waited } = await waitFor(id, "paused", 1800, 2000);
    const cold = await request(hostOf(vm), path);
    const warm = await request(hostOf(vm), path);
    print({ waitedForPauseSeconds: waited, resumeSeconds: cold.seconds, status: cold.status, warmSeconds: warm.seconds, error: cold.error });
  },

  async wait(id, state, timeout = "600") {
    const { seconds } = await waitFor(id, state, Number(timeout), 1000);
    print({ state, seconds });
  },

  async watch(id, seconds) {
    const start = now();
    let last;
    while (since(start) < Number(seconds)) {
      const vm = await microvm(id);
      if (vm?.state !== last) print({ at: since(start), state: (last = vm?.state) });
      await sleep(1000);
    }
  },

  async get(id, path = "/health") {
    print(await request(hostOf(await microvm(id)), path));
  },

  async render(id, file, mode) {
    const vm = await microvm(id);
    const stateBefore = vm.state;
    const start = now();
    const response = await fetch(`https://${hostOf(vm)}/render`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${endpointToken()}`,
        "content-type": "application/json",
        ...(mode === "ndjson" ? { accept: "application/x-ndjson" } : {}),
      },
      body: readFileSync(file),
    }).catch((error) => ({ failed: `${error.message} ${error.cause?.code ?? error.cause?.message ?? ""}` }));
    if (response.failed) return print({ stateBefore, seconds: since(start), error: response.failed });
    const headerSeconds = since(start);
    let text = "";
    let lines = 0;
    try {
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        lines += chunk.split("\n").length - 1;
      }
    } catch (error) {
      return print({ stateBefore, status: response.status, headerSeconds, seconds: since(start), lines, error: `${error.message} ${error.cause?.code ?? ""}`, tail: text.slice(-300) });
    }
    const last = text.trim().split("\n").at(-1);
    let answer;
    try {
      answer = JSON.parse(last);
    } catch {
      answer = last.slice(0, 500);
    }
    print({ stateBefore, status: response.status, headerSeconds, seconds: since(start), lines, answer });
  },

  async api(method, path, body) {
    print(await api(method, path, body ? JSON.parse(body) : undefined));
  },

  async delete(id) {
    print({ status: (await api("DELETE", `/microvms/${id}`)).status });
  },
};

const [command, ...args] = process.argv.slice(2);
if (!commands[command]) {
  console.error(`Unknown command. One of: ${Object.keys(commands).join(", ")}`);
  process.exit(2);
}
await commands[command](...args);
