/** The server's settings, read from the environment. Every one is required unless noted. */
export interface ServerConfig {
  readonly port: number;
  /** Postgres connection URL. Holds the event log, read models and accounts. */
  readonly databaseUrl: string;
  /** The site's public address, e.g. `https://clips.example.com`. Used for invite links and cookie checks. */
  readonly baseUrl: string;
  /** Signs session cookies. Long and random. */
  readonly authSecret: string;
  readonly media: {
    readonly endpoint: string;
    readonly region: string;
    readonly bucket: string;
    readonly accessKey: string;
    readonly secretKey: string;
  };
  /** Optional: creates the first admin when there are no users at all. */
  readonly bootstrapAdmin?: { readonly email: string; readonly password: string; readonly name: string };
}

/** A setting is missing or malformed. Names the variable, never its value. */
export class ConfigError extends Error {
  readonly _tag = "ConfigError";
}

export const readConfig = (env: Record<string, string | undefined> = process.env): ServerConfig => {
  const need = (name: string): string => {
    const value = env[name];
    if (!value) throw new ConfigError(`missing environment variable ${name}`);
    return value;
  };
  const port = Number(env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError("PORT must be a port number");
  const authSecret = need("AUTH_SECRET");
  if (authSecret.length < 32) throw new ConfigError("AUTH_SECRET must be at least 32 characters");
  const email = env.BOOTSTRAP_ADMIN_EMAIL;
  const password = env.BOOTSTRAP_ADMIN_PASSWORD;
  if ((email === undefined) !== (password === undefined)) {
    throw new ConfigError("set both BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD, or neither");
  }
  return {
    port,
    databaseUrl: need("DATABASE_URL"),
    baseUrl: need("BASE_URL").replace(/\/$/, ""),
    authSecret,
    media: {
      endpoint: need("S3_ENDPOINT"),
      region: need("S3_REGION"),
      bucket: need("S3_BUCKET"),
      accessKey: need("S3_ACCESS_KEY"),
      secretKey: need("S3_SECRET_KEY"),
    },
    ...(email && password ? { bootstrapAdmin: { email, password, name: env.BOOTSTRAP_ADMIN_NAME ?? "Admin" } } : {}),
  };
};
