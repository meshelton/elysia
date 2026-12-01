/**
 * Shared vocabulary for Smash Clips. Phase 1 only needs the id helper;
 * event schemas and the module interface arrive in phase 2.
 */
import * as Schema from "effect/Schema";

/** Every id in the system is a random UUID (never auto-increment). */
export const Id = Schema.String.pipe(Schema.brand("Id"));
export type Id = typeof Id.Type;

export const newId = (): Id => Id.make(crypto.randomUUID());
