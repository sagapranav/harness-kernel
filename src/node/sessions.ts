import {
  link,
  mkdir,
  readdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { cloneJson, jsonEqual } from "../json.js";
import { defaultRuntime, type RuntimeServices } from "../runtime.js";
import {
  assertRunConfig,
  assertSessionDescriptor,
  ImmutableConfigConflictError,
  selectSessionPage,
  type SessionCatalog,
  type SessionListOptions,
  type SessionListPage,
} from "../sessions.js";
import type { ImmutableRunConfig, SessionDescriptor } from "../protocol.js";
import { storageKey, temporaryKey } from "./storage-key.js";

/**
 * Immutable JSON descriptors/configs. Journals remain in the JournalStore.
 * Safe for several processes on one root: each value is written to a
 * temporary file and linked into place, so a reader sees nothing or the
 * whole value, a second identical write is a no-op, and a different value
 * under the same id is refused.
 */
export class FileSessionCatalog implements SessionCatalog {
  constructor(
    readonly rootDirectory: string,
    readonly runtime: RuntimeServices = defaultRuntime,
  ) {}

  async putSession(session: SessionDescriptor): Promise<void> {
    assertSessionDescriptor(session);
    const stableSession = cloneJson(session);
    await this.writeOnce(this.sessionPath(stableSession.id), stableSession);
  }

  async getSession(sessionId: string): Promise<SessionDescriptor | null> {
    const session = await this.readJson<SessionDescriptor>(
      this.sessionPath(sessionId),
    );
    if (session !== null) assertSessionDescriptor(session);
    return session;
  }

  /**
   * Reads every descriptor under the root for each page, so a page costs one
   * small file read per session in the catalog. A directory whose descriptor
   * has not been linked yet (a put in flight, or one a crash interrupted) is
   * not a session and is skipped; a descriptor that cannot be read, or that
   * sits under another session's key, fails the listing.
   */
  async listSessions(
    options: SessionListOptions = {},
  ): Promise<SessionListPage> {
    const directory = join(this.rootDirectory, "sessions");
    let keys: string[];
    try {
      keys = (await readdir(directory, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      keys = [];
    }
    const sessions: SessionDescriptor[] = [];
    const batch = 32;
    for (let offset = 0; offset < keys.length; offset += batch) {
      const read = await Promise.all(
        keys.slice(offset, offset + batch).map(async (key) => {
          const path = join(directory, key, "session.json");
          const session = await this.readJson<SessionDescriptor>(path);
          if (session === null) return null;
          assertSessionDescriptor(session);
          if (storageKey(session.id, "session id") !== key) {
            throw new Error(
              `session descriptor ${path} is stored under another session's key`,
            );
          }
          return session;
        }),
      );
      for (const session of read) if (session !== null) sessions.push(session);
    }
    return selectSessionPage(sessions, options);
  }

  async putConfig(config: ImmutableRunConfig): Promise<void> {
    assertRunConfig(config);
    const stableConfig = cloneJson(config);
    const existing = await this.getConfig(stableConfig.id);
    if (existing !== null) {
      if (!jsonEqual(existing, stableConfig)) {
        throw new ImmutableConfigConflictError(existing, stableConfig);
      }
      return;
    }
    await this.writeOnce(this.configPath(stableConfig.id), stableConfig);
  }

  async getConfig(configId: string): Promise<ImmutableRunConfig | null> {
    const config = await this.readJson<ImmutableRunConfig>(
      this.configPath(configId),
    );
    if (config !== null) assertRunConfig(config);
    return config;
  }

  private async readJson<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async writeOnce(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${temporaryKey(
      this.runtime.createId("catalog"),
    )}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
    });
    try {
      await link(temporary, path);
    } catch (error) {
      const existing = await this.readJson<unknown>(path);
      if (existing === null) throw error;
      if (!jsonEqual(existing, value))
        throw new Error(`immutable value conflict: ${path}`);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  private sessionPath(sessionId: string): string {
    return join(
      this.rootDirectory,
      "sessions",
      storageKey(sessionId, "session id"),
      "session.json",
    );
  }

  private configPath(configId: string): string {
    return join(
      this.rootDirectory,
      "configs",
      `${storageKey(configId, "config id")}.json`,
    );
  }
}
