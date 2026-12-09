import { join } from "node:path";
import type { HarnessStorage } from "../storage.js";
import { defaultRuntime, type RuntimeServices } from "../runtime.js";
import { FileArtifactStore } from "./artifacts.js";
import { JsonlJournalStore } from "./journal.js";
import { FileProjectionStore } from "./projection.js";
import { FileSessionCatalog } from "./sessions.js";

/**
 * Creates the durable filesystem reference storage bundle under one root.
 *
 * Several processes may open the same root. Each may write its own
 * sessions, and any may read, while the others work: the catalog and the
 * artifact store write each value once and treat a second identical write
 * as done, and a projection is replaced whole. The one rule is the
 * journal's: a session has one writer at a time (see `JsonlJournalStore`).
 * The `profile.*.notes` strings say the same per port.
 */
export function createFileStorage(
  rootDirectory: string,
  runtime: RuntimeServices = defaultRuntime,
): HarnessStorage {
  return {
    journal: new JsonlJournalStore(join(rootDirectory, "journals"), runtime),
    artifacts: new FileArtifactStore(join(rootDirectory, "artifacts"), runtime),
    projections: new FileProjectionStore(
      join(rootDirectory, "projections"),
      runtime,
    ),
    sessions: new FileSessionCatalog(join(rootDirectory, "catalog"), runtime),
    profile: {
      name: "node-filesystem",
      journal: {
        adapter: "JsonlJournalStore",
        durability: "durable",
        coordination: "single_instance",
        notes:
          "Processes may write different sessions and read any session at once. One writer per session at a time: overlapping appends to one session are not prevented and leave a journal that fails to read. Replace for concurrent writers of one session.",
      },
      artifacts: {
        adapter: "FileArtifactStore",
        durability: "durable",
        coordination: "multi_process",
        notes:
          "Content-addressed and written once; the same bytes from several processes are stored once.",
      },
      projections: {
        adapter: "FileProjectionStore",
        durability: "durable",
        coordination: "multi_process",
        notes: "Last atomic replacement wins; projections are disposable.",
      },
      sessions: {
        adapter: "FileSessionCatalog",
        durability: "durable",
        coordination: "multi_process",
        notes:
          "Descriptors and configs are written once; the same value from several processes is stored once, a different value under the same id is refused.",
      },
    },
  };
}
