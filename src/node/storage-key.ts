import { createHash, randomBytes } from "node:crypto";

/**
 * Maps an opaque application identifier to one bounded filesystem component.
 */
export function storageKey(value: string, label = "identifier"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * The name part of a temporary file a write is staged in before it is linked
 * or renamed into place. `runtimeId` is an id the caller took from its
 * runtime, as these adapters always have, so a host's id sequence is what it
 * was. The process id and random bytes make the name unique where the
 * runtime id alone is not: two processes that share a deterministic runtime,
 * or a restart of one after a crash left its temporary file behind.
 */
export function temporaryKey(runtimeId: string): string {
  return `${storageKey(runtimeId, "temporary id")}.${process.pid}.${randomBytes(8).toString("hex")}`;
}
