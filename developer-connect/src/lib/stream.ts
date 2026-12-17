// Reading mo's stream (GET /v1/updates/stream): server-sent events.
//
//   ready    once, first: { heartbeatSeconds, closesInSeconds, ... }
//   updates  one whole answer of GET /v1/updates, the same shape
//   end      mo is closing the line, and why: { reason, retryAfterSeconds? }
//   a line starting with ":" is a keep-alive and carries nothing
//
// mo keeps the position. Nothing here is remembered between opens, and no
// event id is sent back: a new open is handed everything not yet completed.
// A frame cut before its blank line is dropped; its updates stay unfinished
// at mo and arrive again.
import type { UpdatesPage } from "./api.js";

export type StreamEnd = {
  /** access_ended, replaced, rotate, try_again or server_closing. */
  reason: string;
  retryAfterSeconds?: number;
};
/** How one open went. `dropped`: the line broke with no `end` from mo. */
export type StreamResult =
  { opened: boolean; end: StreamEnd } | { opened: boolean; end: null };

/**
 * Reads one open stream to its end. `quietMs` is how long the line may give
 * nothing at all (mo sends a keep-alive well inside it) before the request is
 * aborted and the line counts as dropped.
 */
export async function readStream(
  body: ReadableStream<Uint8Array>,
  on: {
    ready?: (ready: { heartbeatSeconds?: number }) => void;
    updates: (page: UpdatesPage) => void;
  },
  quietMs: (heartbeatSeconds: number | undefined) => number,
  request: AbortController,
): Promise<StreamResult> {
  const reader = body.getReader();
  // After fetch returns, aborting the request alone may no longer wake a
  // blocked read. Cancel the locked reader directly, including when stop
  // won the race with the open.
  const { signal } = request;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  const decoder = new TextDecoder();
  let text = "";
  let opened = false;
  let heartbeat: number | undefined;
  let quiet: NodeJS.Timeout | undefined;
  const heard = () => {
    clearTimeout(quiet);
    quiet = setTimeout(() => request.abort(), quietMs(heartbeat));
  };
  if (signal.aborted) {
    cancel();
    return { opened, end: null };
  }
  signal.addEventListener("abort", cancel, { once: true });
  try {
    heard();
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        return { opened, end: null };
      }
      if (signal.aborted || chunk.done) return { opened, end: null };
      heard();
      text += decoder.decode(chunk.value, { stream: true });
      while (!signal.aborted) {
        const at = text.indexOf("\n\n");
        if (at < 0) break;
        const frame = text.slice(0, at);
        text = text.slice(at + 2);
        let event = "";
        const data: string[] = [];
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:"))
            data.push(line.slice(5).replace(/^ /, ""));
        }
        if (!event) continue;
        let value: unknown;
        try {
          value = JSON.parse(data.join("\n"));
        } catch {
          // Not something mo sends: treat the line as broken.
          return { opened, end: null };
        }
        if (event === "ready") {
          opened = true;
          heartbeat = (value as { heartbeatSeconds?: number }).heartbeatSeconds;
          on.ready?.(value as { heartbeatSeconds?: number });
          heard();
        } else if (event === "updates") on.updates(value as UpdatesPage);
        else if (event === "end") return { opened, end: value as StreamEnd };
        // An event this version does not know is skipped.
      }
    }
  } finally {
    clearTimeout(quiet);
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) cancel();
  }
}
