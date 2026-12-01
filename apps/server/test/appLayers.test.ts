import { Id } from "@smash-clips/core";
import * as Schema from "effect/Schema";
import { expect, it } from "vitest";
import { playerIdFor } from "../src/app/layers.ts";
import { readConfig } from "../src/app/config.ts";

it("gives a user the same player id every time, and different users different ones", () => {
  const first = playerIdFor("user-1");
  expect(Schema.is(Id)(first)).toBe(true);
  // A retry of "register this user's player" must land on the same stream.
  expect(playerIdFor("user-1")).toBe(first);
  expect(playerIdFor("user-2")).not.toBe(first);
});

const env = {
  DATABASE_URL: "postgres://x",
  BASE_URL: "https://clips.example.com/",
  AUTH_SECRET: "x".repeat(32),
  S3_ENDPOINT: "https://s3.example.com",
  S3_REGION: "us-east-1",
  S3_BUCKET: "b",
  S3_ACCESS_KEY: "k",
  S3_SECRET_KEY: "s",
};

it("reads its settings, and names a missing one without printing any value", () => {
  expect(readConfig(env)).toMatchObject({ port: 3000, baseUrl: "https://clips.example.com", media: { bucket: "b" } });
  expect(() => readConfig({ ...env, AUTH_SECRET: "short" })).toThrow(/AUTH_SECRET must be at least 32 characters/);
  expect(() => readConfig({ ...env, S3_SECRET_KEY: undefined })).toThrow(/missing environment variable S3_SECRET_KEY/);
  expect(() => readConfig({ ...env, BOOTSTRAP_ADMIN_EMAIL: "a@b.c" })).toThrow(/both BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD/);
  expect(() => readConfig({ ...env, PORT: "abc" })).toThrow(/PORT/);
});

it("reads the live room's settings: none, keys only (media server off), or all", () => {
  expect(readConfig(env).liveKit).toBeUndefined();
  const keys = { LIVEKIT_API_KEY: "APIx", LIVEKIT_API_SECRET: "s" };
  expect(readConfig({ ...env, ...keys }).liveKit).toEqual({ apiKey: "APIx", apiSecret: "s" });
  expect(
    readConfig({ ...env, ...keys, LIVEKIT_HOST: "http://10.0.0.3:7880", LIVEKIT_URL: "wss://live.example.com" }).liveKit,
  ).toEqual({ apiKey: "APIx", apiSecret: "s", host: "http://10.0.0.3:7880", publicUrl: "wss://live.example.com" });
  expect(() => readConfig({ ...env, LIVEKIT_API_KEY: "APIx" })).toThrow(/both LIVEKIT_API_KEY and LIVEKIT_API_SECRET/);
  expect(() => readConfig({ ...env, ...keys, LIVEKIT_HOST: "http://x" })).toThrow(/both LIVEKIT_HOST and LIVEKIT_URL/);
  expect(() => readConfig({ ...env, LIVEKIT_HOST: "http://x", LIVEKIT_URL: "wss://x" })).toThrow(/needs LIVEKIT_API_KEY/);
});
