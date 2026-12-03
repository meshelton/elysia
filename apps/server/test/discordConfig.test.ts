import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "../src/app/config.ts";

describe("the Discord app setting", () => {
  const env = {
    DATABASE_URL: "postgres://x",
    BASE_URL: "https://clips.example.com",
    AUTH_SECRET: "x".repeat(32),
    S3_ENDPOINT: "https://s3.example.com",
    S3_REGION: "us-east-1",
    S3_BUCKET: "b",
    S3_ACCESS_KEY: "k",
    S3_SECRET_KEY: "s",
  };

  it("is off unless both the id and the secret are set", () => {
    expect(readConfig(env).discord).toBeUndefined();
    expect(readConfig({ ...env, DISCORD_CLIENT_ID: "1", DISCORD_CLIENT_SECRET: "s" }).discord).toEqual({ clientId: "1", clientSecret: "s" });
  });

  it("refuses one without the other, naming the variables and not the value", () => {
    expect(() => readConfig({ ...env, DISCORD_CLIENT_ID: "1" })).toThrow(ConfigError);
    expect(() => readConfig({ ...env, DISCORD_CLIENT_SECRET: "the-secret" })).toThrow(/DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET/);
    expect(() => readConfig({ ...env, DISCORD_CLIENT_SECRET: "the-secret" })).not.toThrow(/the-secret/);
  });
});
