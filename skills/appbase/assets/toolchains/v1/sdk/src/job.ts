// A scheduled job's side of the SDK (#207, spec/reference/jobs.md). The job's code calls the app
// through `client`, the same client a screen has, sent to its run's entrance with its run's key.
// The engine checks every call (who the job runs as, its deadline, its calls); what this module
// counts is only what the code sees in `remaining()` and `budget()`.

import { _useJobTransport, AppBaseError, createClient, type Client } from "./index.js";

export { AppBaseError };

/** What a job's function is called with. */
export interface JobContext {
  /** The app's API as the member chosen for the job: reads, `commands.execute`, permitted creates and updates, `properties`, `users`, `people`. */
  client: Client;
  /** Today in Japan time, `YYYY-MM-DD`. */
  today: string;
  /** What the previous run returned as `continue`, or `null` (also after a release or rollback). */
  cursor: string | null;
  /** Milliseconds left before the run is stopped. */
  remaining(): number;
  /** API calls left in this run. */
  budget(): number;
  /** Keeps text in the run's history (64 KiB a run). */
  log(text: string): void;
}

/** `{ done: true }`, or `{ continue }` (at most 1 KiB) to run again a minute later with it as `cursor`. */
export type JobResult = { done: true } | { continue: string };

/** What the runner passes to a job's code (not for the job's own use). */
export interface JobStart {
  /** The entrance the app's API is under (`.../` ending in a slash). */
  base: string;
  /** Headers every call carries besides the key (the cloud's private entry names its API). */
  headers?: Record<string, string>;
  key: string;
  today: string;
  cursor: string | null;
  deadline: number;
  budget: number;
}

export interface DefinedJob {
  run(start: JobStart): Promise<{ result: { done: true } | { continue: string } | { error: string }; log: string }>;
}

const MAX_LOG = 64 * 1024;
const encoder = new TextEncoder();

/** A scheduled job: `export default defineJob(async ({ client, today, cursor }) => ...)`. */
export function defineJob(fn: (ctx: JobContext) => Promise<JobResult> | JobResult): DefinedJob {
  return {
    async run(start) {
      let calls = 0;
      let logged = "";
      let bytes = 0;
      _useJobTransport({
        base: new URL(start.base),
        headers: { ...(start.headers ?? {}), Authorization: `Bearer ${start.key}` },
        onCall: () => {
          calls++;
        },
      });
      const ctx: JobContext = {
        client: createClient(),
        today: start.today,
        cursor: start.cursor,
        remaining: () => Math.max(0, start.deadline - Date.now()),
        budget: () => Math.max(0, start.budget - calls),
        log: (text) => {
          // At most 64 KiB of UTF-8, whole characters only, so the result always reaches the engine.
          if (bytes === MAX_LOG) return;
          const value = String(text);
          if (logged) {
            logged += "\n";
            bytes++;
          }
          const remaining = MAX_LOG - bytes;
          // Three UTF-8 bytes per UTF-16 code unit is the upper bound (including lone surrogates).
          if (value.length * 3 <= remaining) {
            bytes += encoder.encode(value).length;
            logged += value;
            return;
          }
          // encodeInto stops before a character that would cross the boundary. Its read count
          // indexes the original string, preserving lone surrogates just as an uncut log does.
          const { read, written } = encoder.encodeInto(value, new Uint8Array(remaining));
          if (read === value.length) {
            logged += value;
            bytes += written;
          } else {
            // Copy the bounded prefix so a tiny truncation cannot retain a very large log argument.
            logged += structuredClone(value.slice(0, read));
            bytes = MAX_LOG;
          }
        },
      };
      try {
        const out = await fn(ctx);
        if (out && "continue" in out && typeof out.continue === "string") return { result: { continue: out.continue }, log: logged };
        if (out && "done" in out && out.done === true) return { result: { done: true }, log: logged };
        return { result: { error: "ジョブは { done: true } か { continue: \"...\" } を返してください" }, log: logged };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return { result: { error: message }, log: logged };
      } finally {
        _useJobTransport(undefined);
      }
    },
  };
}
