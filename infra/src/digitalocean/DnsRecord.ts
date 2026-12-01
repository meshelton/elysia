import * as DigitalOcean from "@distilled.cloud/digitalocean";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import { changed, ignoreMissing, orUndefinedIfMissing } from "./common.ts";
import type { Providers } from "./Providers.ts";

export interface DnsRecordProps {
  /** A domain already hosted on DigitalOcean DNS, e.g. `example.com`. */
  domain: string;
  type: "A" | "AAAA" | "CNAME" | "TXT";
  /** Host part relative to the domain, e.g. `live` for `live.example.com`. */
  name: string;
  data: string;
  /** Seconds. Short by default, because the media server's address changes. */
  ttl?: number;
}

export interface DnsRecordAttributes {
  id: number;
  domain: string;
  fqdn: string;
}

export type DnsRecord = Resource<"DigitalOcean.DnsRecord", DnsRecordProps, DnsRecordAttributes, never, Providers>;
export const DnsRecord = Resource<DnsRecord>("DigitalOcean.DnsRecord");

/** Another record already has this name and type, and this stack did not create it. */
export class DnsRecordConflict extends Error {
  readonly _tag = "DnsRecordConflict";
}

const DEFAULT_TTL = 60;

export const DnsRecordProvider = () =>
  Provider.succeed(
    DnsRecord,
    DnsRecord.Provider.of({
      stables: ["id"],
      list: () => Effect.succeed([]),
      diff: Effect.fn(function* ({ news, olds }) {
        const next = news as DnsRecordProps;
        if (
          changed(next.domain, olds.domain) ||
          changed(next.type, olds.type) ||
          changed(next.name, olds.name)
        ) {
          return { action: "replace" } as const;
        }
        return undefined;
      }),
      reconcile: Effect.fn(function* ({ news, output }) {
        const fqdn = `${news.name}.${news.domain}`;
        const ttl = news.ttl ?? DEFAULT_TTL;
        let record = output
          ? (yield* orUndefinedIfMissing(
              DigitalOcean.getDomainRecord({ domain_name: news.domain, domain_record_id: output.id }),
            ))?.domain_record
          : undefined;
        if (!record) {
          const existing = yield* DigitalOcean.listDomainRecords({
            domain_name: news.domain,
            name: fqdn,
            type: news.type,
            per_page: 200,
          });
          const same = existing.domain_records.filter((r) => r.name === news.name && r.type === news.type);
          // An identical record is ours from a deploy whose state was not
          // saved. Any other record at this name belongs to someone else:
          // stop rather than overwrite it.
          record = same.find((r) => r.data === news.data);
          if (!record && same.length > 0) {
            return yield* Effect.fail(
              new DnsRecordConflict(
                `${news.type} ${fqdn} already exists and is not managed by this stack; refusing to change it`,
              ),
            );
          }
        }
        if (!record) {
          record = (yield* DigitalOcean.createDomainRecord({
            domain_name: news.domain,
            body: { type: news.type, name: news.name, data: news.data, ttl },
          })).domain_record;
        } else if (record.data !== news.data || record.ttl !== ttl) {
          record = (yield* DigitalOcean.updateDomainRecord({
            domain_name: news.domain,
            domain_record_id: record.id,
            type: news.type,
            name: news.name,
            data: news.data,
            ttl,
          })).domain_record;
        }
        return { id: record.id, domain: news.domain, fqdn };
      }),
      delete: Effect.fn(function* ({ output }) {
        yield* ignoreMissing(
          DigitalOcean.deleteDomainRecord({ domain_name: output.domain, domain_record_id: output.id }),
        );
      }),
    }),
  );
