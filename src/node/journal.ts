import { mkdir, open, readFile, stat, truncate } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  assertExpectedJournalHead,
  assertSessionId,
  createJournalEvent,
  selectJournalEvents,
  validateChain,
  type AppendOptions,
  type JournalReadOptions,
  type JournalStore,
} from "../journal.js";
import { cloneJson } from "../json.js";
import type { AppendEventInput, JournalEvent } from "../protocol.js";
import { defaultRuntime, type RuntimeServices } from "../runtime.js";
import { storageKey } from "./storage-key.js";

interface JournalFileState {
  events: JournalEvent[];
  /** Byte length of the fully written prefix; anything past it is a torn tail. */
  validBytes: number;
  /**
   * True when the last event's line is whole but has no newline after it: a
   * crash persisted every byte of the line except the last. The event is
   * read; the next append has to end its line before starting another.
   */
  unterminated: boolean;
}

interface JournalTail {
  bytes: number;
  head: JournalEvent | null;
  /** See `JournalFileState.unterminated`. */
  unterminated: boolean;
}

/**
 * One JSONL file per session. Writes are serialized per store instance and
 * synced before append resolves. A partial final line left by a crash
 * mid-write is ignored by reads and truncated before the next append. A
 * final line that is whole but lost its newline is an event: reads return
 * it and the next append ends its line first, so an event that was once
 * readable is never dropped. Corruption anywhere before the final line
 * still fails loudly.
 *
 * What is safe when several instances or processes share one root:
 *
 * - Writing different sessions at once. Each session is its own file, and
 *   nothing is shared between them.
 * - Reading any session while another process appends to it. `read()` and
 *   `head()` return a whole, valid prefix; a line still being written is
 *   left out.
 * - Writing one session from several processes one after another: a worker
 *   that picks up where an exited one stopped, or processes that take
 *   turns. An append re-reads the file when its size is not what this
 *   instance last left, and a stale `expectedHeadId` is refused with
 *   `JournalConflictError`.
 *
 * What is not safe: two processes (or two instances in one process)
 * appending to the same session at the same moment. Nothing prevents it,
 * and `expectedHeadId` does not either, because the head is checked and the
 * line is written in two steps. Both appends report success and both lines
 * reach the disk with the same sequence number. From then on every
 * `read()`, `head()` and `append()` of that session, from any process,
 * throws `non-contiguous sequence at <event id>` until one of the two lines
 * is removed by hand; other sessions are unaffected. Give each session one
 * writer at a time, by a lease or a queue the host owns, or use a
 * transactional JournalStore.
 */
export class JsonlJournalStore implements JournalStore {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly tails = new Map<string, JournalTail>();

  constructor(
    readonly rootDirectory: string,
    readonly runtime: RuntimeServices = defaultRuntime,
  ) {}

  async append<TData>(
    sessionId: string,
    input: AppendEventInput<TData>,
    options?: AppendOptions,
  ): Promise<JournalEvent<TData>> {
    const stableInput = cloneJson(input);
    let result: JournalEvent<TData> | undefined;
    await this.exclusive(sessionId, async () => {
      assertSessionId(sessionId);
      const path = this.eventPath(sessionId);
      const size = await this.fileSize(path);
      let tail = this.tails.get(sessionId);
      if (tail === undefined || tail.bytes !== size) {
        const loaded = await this.load(sessionId);
        if (loaded.validBytes < size) {
          await truncate(path, loaded.validBytes);
        }
        tail = {
          bytes: loaded.validBytes,
          head: loaded.events.at(-1) ?? null,
          unterminated: loaded.unterminated,
        };
      }
      assertExpectedJournalHead(tail.head, options);
      const event = createJournalEvent(
        sessionId,
        tail.head,
        stableInput,
        this.runtime,
      );
      // One write either way. If it is torn after the leading newline the
      // earlier line is ended and the rest is an ordinary torn tail.
      const line = `${tail.unterminated ? "\n" : ""}${JSON.stringify(event)}\n`;
      await mkdir(dirname(path), { recursive: true });
      const handle = await open(path, "a");
      try {
        await handle.writeFile(line);
        await handle.datasync();
      } finally {
        await handle.close();
      }
      this.tails.set(sessionId, {
        bytes: tail.bytes + Buffer.byteLength(line, "utf8"),
        head: event as JournalEvent,
        unterminated: false,
      });
      result = event;
    });
    return result!;
  }

  async read(
    sessionId: string,
    options?: JournalReadOptions,
  ): Promise<JournalEvent[]> {
    const { events } = await this.load(sessionId);
    return selectJournalEvents(events, options);
  }

  async head(sessionId: string): Promise<JournalEvent | null> {
    return (await this.load(sessionId)).events.at(-1) ?? null;
  }

  private async load(sessionId: string): Promise<JournalFileState> {
    assertSessionId(sessionId);
    const path = this.eventPath(sessionId);
    let contents: string;
    try {
      contents = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { events: [], validBytes: 0, unterminated: false };
      }
      throw error;
    }

    const events: JournalEvent[] = [];
    let validBytes = 0;
    let unterminated = false;
    const lines = contents.split("\n");
    for (const [index, line] of lines.entries()) {
      if (line.length === 0) {
        if (index < lines.length - 1) validBytes += 1;
        continue;
      }
      try {
        events.push(JSON.parse(line) as JournalEvent);
      } catch (error) {
        const isTail = lines
          .slice(index + 1)
          .every((rest) => rest.length === 0);
        if (isTail) break;
        throw new Error(`invalid journal JSON at ${path}:${index + 1}`, {
          cause: error,
        });
      }
      // Every line but the last piece of the split had a newline after it.
      unterminated = index === lines.length - 1;
      validBytes += Buffer.byteLength(line, "utf8") + (unterminated ? 0 : 1);
    }
    validateChain(sessionId, events);
    return { events, validBytes, unterminated };
  }

  private async fileSize(path: string): Promise<number> {
    try {
      return (await stat(path)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  }

  private eventPath(sessionId: string): string {
    return join(
      this.rootDirectory,
      storageKey(sessionId, "session id"),
      "events.jsonl",
    );
  }

  private async exclusive(
    sessionId: string,
    operation: () => Promise<void>,
  ): Promise<void> {
    const prior = this.queues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => current);
    this.queues.set(sessionId, tail);
    await prior;
    try {
      await operation();
    } finally {
      release();
      if (this.queues.get(sessionId) === tail) this.queues.delete(sessionId);
    }
  }
}
