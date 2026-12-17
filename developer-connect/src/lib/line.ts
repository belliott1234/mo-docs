// The open line to mo: how an agent hears of a message the moment mo has it.
//
// The stream first (GET /v1/updates/stream); where mo does not offer it, a
// check that waits (GET /v1/updates?waitSeconds=25). Either only hands work
// to its host a little sooner. The host's own regular check goes on
// underneath and is what catches everything.
//
// The pacing in `waitingChecks` is the point of this file. mo answers a
// waiting check at once while anything is unfinished, counts rows it has
// scanned whether or not they are finished, and allows one address 120
// requests a minute. Each branch below exists because leaving it out made a
// loop, a stall or a lost message in a real run; keep them if you change it.
import {
  MoApiError,
  type MoApi,
  type UpdatesPage,
  safeCode,
  MoUnreachable,
} from "./api.js";
import { readStream, type StreamResult } from "./stream.js";

/** Thrown by `token()` when the host's access to mo has ended. */
export class LineClosed extends Error {}

export type LineTimes = {
  /** The host's regular check. */
  checkMs: number;
  /** After a line that broke, before the next open. Doubles, up to 30 times this. */
  listenRetryMs: number;
  /** How long the check that waits stands in before the stream is tried again. */
  streamRetryMs: number;
  /** The least time from one check that waits to the next when it brought nothing. */
  waitGapMs: number;
};

/** What the line needs of whoever sorts the work (a "pass" is one sorting). */
export type LineHost = {
  api: MoApi;
  /** The current `Bearer ...` value. Throws LineClosed when access has ended. */
  token(): string;
  /** The pace told to mo, which the people who write see. */
  checkEverySeconds: number;
  times: LineTimes;
  /** A page mo handed over. `whole`: it is all that is new since a full fetch. */
  hand(page: UpdatesPage, whole: boolean): void;
  /** The next pass must fetch everything itself. Does not start a pass. */
  fetchDue(): void;
  /** As fetchDue, and start a pass now. */
  fetchSoon(): void;
  /** Resolves when a pass that began after this call has ended. */
  afterPass(): Promise<void>;
  /** How many passes have failed so far. */
  failedPasses(): number;
  /** Where the last complete fetch of the feed ended, if one has been made. */
  scanned(): number | undefined;
  clearScanned(): void;
  log(event: string, fields?: Record<string, unknown>): void;
  /**
   * Optional, for a host that makes requests of its own: mo's limit (a 429
   * with a time) is one for the address, so each side tells the other.
   * `hold`: the line was told to wait until this time. `heldUntil`: the
   * time the host was told to wait until, or 0.
   */
  hold?(until: number): void;
  heldUntil?(): number;
};

/** The longest mo keeps a check that waits open. */
const WAIT_SECONDS = 25;
/** Between plain checks that mo answers at once (see waitingChecks). */
const REPEAT_MS = 2000;
/** Failed opens of the stream in a row before the check that waits stands in. */
const FAILED_OPENS = 3;

export class Line {
  /** "stream", "check" (the check that waits) or "off". */
  listening: "stream" | "check" | "off" = "off";
  private stopped = false;
  private stopListening: (() => void) | null = null;
  /**
   * A position mo refused. Never asked with again, for as long as this
   * process runs: also not when the check that waits stands in again later.
   */
  private refused: number | undefined;
  /**
   * mo said to wait (a 429 with a time). No request of this line is made
   * before then, whichever of the stream and the check that waits is next.
   */
  private notBefore = 0;

  constructor(
    private readonly host: LineHost,
    /** False: never the stream, only the check that waits. */
    private readonly useStream = true,
  ) {}

  stop() {
    this.stopped = true;
    this.stopListening?.();
  }

  private hold(ms: number) {
    if (ms <= 0) return;
    this.notBefore = Math.max(this.notBefore, Date.now() + ms);
    // The host's own requests go to the same mo from the same address.
    this.host.hold?.(this.notBefore);
  }

  /** How long until this line, and its host, may ask mo again. */
  private held() {
    return Math.max(this.notBefore, this.host.heldUntil?.() ?? 0) - Date.now();
  }

  /** Runs until `stop`, or until mo says another copy is listening. */
  async run() {
    const { host } = this;
    let failedOpens = 0;
    let broken = 0;
    const pause = (ms: number) =>
      new Promise<void>((done) => {
        const timer = setTimeout(done, ms);
        this.stopListening = () => {
          clearTimeout(timer);
          done();
        };
      });
    // mo's own wait (a 429's retryAfterSeconds), when it gave one, is never
    // cut short by this side's shorter one.
    let asked = 0;
    const backoff = () => {
      const ms = Math.max(
        host.times.listenRetryMs * Math.min(2 ** broken++, 30),
        asked,
      );
      asked = 0;
      return pause(ms);
    };
    while (!this.stopped) {
      const began = Date.now();
      let result: StreamResult | "refused" | "no_stream" | "failed";
      if (!this.useStream) result = "no_stream";
      else
        try {
          // Not while mo's limit holds (a 429 here, or one the host got).
          while (this.held() > 0 && !this.stopped) await pause(this.held());
          if (this.stopped) return;
          result = await this.stream();
        } catch (error) {
          if (error instanceof LineClosed) return;
          result =
            error instanceof MoApiError && error.status === 401
              ? "refused"
              : error instanceof MoApiError &&
                  (error.status === 404 || error.status === 503)
                ? "no_stream"
                : "failed";
          asked = askedWait(error);
          // A 429 is mo's limit on every request from here. A 503 with a
          // time is only about the stream (no room): the check that waits
          // stands in at once.
          if (error instanceof MoApiError && error.status === 429)
            this.hold(asked);
          if (result !== "refused")
            host.log("stream_not_opened", describe(error));
        }
      this.listening = "off";
      if (this.stopped) return;
      if (result === "refused") {
        // The key ran out or was replaced. The host deals with it in its
        // pass, and the next open carries whatever key it has then.
        host.fetchSoon();
        await backoff();
        continue;
      }
      if (result !== "no_stream" && result !== "failed") {
        if (result.opened) failedOpens = 0;
        if (Date.now() - began > 30_000) broken = 0;
        const end = result.end;
        if (end?.reason === "replaced") {
          // Another copy of this connection is listening. This one stops
          // listening and keeps its regular check.
          host.log("stream_replaced");
          return;
        }
        if (end?.reason === "rotate") continue;
        if (end?.reason === "access_ended") {
          host.fetchSoon();
          await backoff();
          continue;
        }
        if (end) {
          // try_again or server_closing: mo says how long to wait.
          await pause((end.retryAfterSeconds ?? 5) * 1000);
          continue;
        }
        if (result.opened) {
          // The line broke after it opened.
          await backoff();
          continue;
        }
        result = "failed";
      }
      if (result === "failed" && ++failedOpens < FAILED_OPENS) {
        await backoff();
        continue;
      }
      // mo has no stream here (404), has no room (503), or three opens in
      // a row failed: the check that waits stands in, then the stream is
      // tried again.
      failedOpens = 0;
      broken = 0;
      // The check that waits is another request to the same mo: what mo
      // asked of the stream's opens holds for it too.
      while (this.held() > 0 && !this.stopped) await pause(this.held());
      if (this.stopped) return;
      let replaced: boolean;
      try {
        replaced = await this.waitingChecks(
          Date.now() + host.times.streamRetryMs,
        );
      } catch (error) {
        if (error instanceof LineClosed) return;
        throw error;
      }
      if (replaced) {
        // Another copy of this connection is listening: as for a stream.
        host.log("stream_replaced");
        return;
      }
    }
  }

  /** One open of the stream, read to its end. */
  private async stream(): Promise<StreamResult> {
    const { host } = this;
    const abort = new AbortController();
    this.stopListening = () => abort.abort();
    if (this.stopped) throw new LineClosed();
    // No bytes at all, the open included, for this long: the line is dead.
    const quietMs = (heartbeat: number | undefined) =>
      Math.max((heartbeat ?? 20) * 3000, 15_000);
    const opening = setTimeout(() => abort.abort(), quietMs(undefined));
    let body;
    try {
      body = await host.api.openStream(host.token(), abort.signal);
    } finally {
      clearTimeout(opening);
    }
    return readStream(
      body,
      {
        ready: () => {
          this.listening = "stream";
          host.log("stream_open");
        },
        updates: (page) => host.hand(page, false),
      },
      quietMs,
      abort,
    );
  }

  /**
   * The check that waits, until `until`. Returns true if mo said a newer
   * request of this connection took its place.
   *
   * mo answers at once while anything is unfinished, so this is paced by
   * what an answer brought, never by how fast mo answers:
   *   something new: handed to the pass, and the next one is asked only
   *     after a pass that began afterwards has ended;
   *   the same page as last time (work that is running, paused or left):
   *     handed over all the same, since an update with no message is never
   *     dropped, and then nothing is asked for a regular check's time;
   *   nothing: the next one starts no sooner than `waitGapMs` after this
   *     one started, so an empty answer that comes at once is not a loop.
   * "The same page" compares each update by its number with its message,
   * or with its reason and chat when it has none, and whether more follow.
   */
  private async waitingChecks(until: number): Promise<boolean> {
    const { host } = this;
    host.clearScanned();
    const abort = new AbortController();
    let wake = () => {};
    const stop = () => {
      abort.abort();
      wake();
    };
    // Never started once this listening is over: stopped, given up, or
    // out of time. A pause asked for after that returns at once.
    const over = () =>
      this.stopped || abort.signal.aborted || Date.now() >= until;
    const pause = (ms: number) =>
      new Promise<void>((done) => {
        if (over()) return done();
        const timer = setTimeout(done, Math.min(ms, until - Date.now()));
        wake = () => {
          clearTimeout(timer);
          done();
        };
      });
    let failures = 0;
    let last = "";
    // Set while work stays unfinished at mo (a paused chat, something the
    // agent is still working on or put off): mo answers a plain waiting
    // check at once with that same work, so nothing could be waited for.
    // The check then asks only for what comes after it, which mo can wait
    // on, so a message in any other chat is still heard at once. What lies
    // before it is the regular check's business.
    let after: number | undefined;
    // Where there is no position to wait after, plain checks go on, each
    // answered at once, so they are spaced: two seconds apart is a quarter
    // of what mo allows, and a new message is still heard within that.
    const spaced = () => pause(Math.min(host.times.checkMs, REPEAT_MS));
    const waitAfter = async (position: number) => {
      if (position !== this.refused) after = position;
      else await spaced();
    };
    // false once mo refused the option (a mo from before it existed).
    let tell = true;
    let replaced = false;
    // A request that is waiting when the time is up is given up.
    const expiry = setTimeout(stop, Math.max(until - Date.now(), 0));
    try {
      while (!over()) {
        this.stopListening = stop;
        const began = Date.now();
        let page: UpdatesPage;
        try {
          while (this.held() > 0 && !over()) await pause(this.held());
          if (over()) break;
          this.listening = "check";
          page = await host.api.updates(
            host.token(),
            {
              waitSeconds: WAIT_SECONDS,
              checkEverySeconds: host.checkEverySeconds,
              ...(after === undefined ? {} : { afterSeq: after }),
              // Told, not answered, if a newer request of this connection
              // takes this one's place.
              ...(tell ? { tellReplaced: true } : {}),
            },
            abort.signal,
          );
          failures = 0;
        } catch (error) {
          if (error instanceof LineClosed) throw error;
          this.hold(askedWait(error));
          if (this.stopped || abort.signal.aborted) break;
          if (error instanceof MoApiError && error.code === "wait_replaced") {
            replaced = true;
            break;
          }
          if (
            after !== undefined &&
            error instanceof MoApiError &&
            error.code === "invalid_cursor"
          ) {
            // mo no longer has this position (a restored backup, say). It
            // is dropped, not asked again: the next check is a plain one,
            // with everything else about it unchanged.
            this.refused = after;
            after = undefined;
            last = "";
            host.log("wait_position_dropped");
            await pause(
              Math.max(
                host.times.listenRetryMs * Math.min(2 ** failures++, 30),
                askedWait(error),
              ),
            );
            continue;
          }
          if (tell && error instanceof MoApiError && error.status === 400) {
            // A mo that waits but does not know the option refuses the
            // whole request. Asked again at once without it: an ordinary
            // wait, as before the option existed. Such a mo cannot say a
            // newer request took this one's place.
            tell = false;
            host.log("wait_plain");
            continue;
          }
          if (error instanceof MoApiError && error.status === 401)
            host.fetchSoon();
          await pause(
            Math.max(
              host.times.listenRetryMs * Math.min(2 ** failures++, 30),
              askedWait(error),
            ),
          );
          continue;
        }
        if (!page.updates.length && !page.more) {
          // Nothing new after the unfinished work: go on waiting past it.
          if (after === undefined) last = "";
          const gap = host.times.waitGapMs - (Date.now() - began);
          if (gap > 0) await pause(gap);
          continue;
        }
        if (after !== undefined && !page.updates.length) {
          // Nothing for this connection, yet more to scan: rows that are
          // already finished. Go on from where mo's scan stopped. An answer
          // that does not move on is of no use to wait after: plain checks,
          // spaced, until there is another position.
          if (page.nextAfterSeq > after) after = page.nextAfterSeq;
          else {
            this.refused = after;
            after = undefined;
            last = "";
            await spaced();
          }
          continue;
        }
        if (after !== undefined) {
          // Something new. It is handed over and sorted.
          const top = Math.max(
            after,
            ...page.updates.map((update) => update.feedSeq),
          );
          const news =
            page.more || page.updates.some((update) => !update.message);
          if (news) {
            // An update with no message (a pause that ended, say, frees
            // work from before the position), or more than this page: the
            // whole of what is unfinished is fetched once, and the next
            // check is a plain one again.
            after = undefined;
            last = "";
            host.fetchDue();
          } else host.clearScanned();
          const failed = host.failedPasses();
          const passed = host.afterPass();
          // Plain messages after a scanned position are all that is new:
          // the pass sorts them with no scan of what was scanned already.
          host.hand(page, !news);
          await passed;
          if (news) continue;
          if (host.failedPasses() !== failed) {
            // The pass failed, so the messages may not have been taken as
            // work. The check does not wait past them: a plain one brings
            // them again, at once, and the pass is tried again with them.
            after = undefined;
            last = "";
            continue;
          }
          // The check goes on waiting after them. Where the pass scanned
          // anyway, that scan's end is the position.
          await waitAfter(Math.max(host.scanned() ?? top, top));
          continue;
        }
        const now = JSON.stringify([
          page.more,
          ...page.updates.map((update) =>
            update.message
              ? `${update.feedSeq}:${update.message.id}`
              : `${update.feedSeq}:${update.reason}:${update.chatId}`,
          ),
        ]);
        const same = now === last;
        last = now;
        // More than one page: the pass fetches the rest. Once for a page.
        if (page.more && !same) host.fetchDue();
        const passed = host.afterPass();
        host.hand(page, false);
        await passed;
        if (!same) continue;
        // The same page twice: it is work that stays unfinished, and mo
        // answers a plain check with it at once. So wait for what comes
        // after it. With no more pages that is after its last number. With
        // more (mo counts what it scans, finished work too, so one old
        // notice and a busy chat are enough) the pass scans to the end
        // once, and the check waits after the place that scan reached.
        if (!page.more) {
          await waitAfter(
            Math.max(...page.updates.map((update) => update.feedSeq)),
          );
          continue;
        }
        // A scan already made since this listening began is as good: all
        // before its end has been sorted, all after it the wait brings.
        if (host.scanned() === undefined) {
          const scan = host.afterPass();
          host.fetchSoon();
          await scan;
        }
        const scanned = host.scanned();
        if (scanned !== undefined) await waitAfter(scanned);
        // The scan did not finish (mo out of reach, say).
        else await spaced();
      }
    } finally {
      clearTimeout(expiry);
      this.listening = "off";
    }
    return replaced;
  }
}

/** What a log may say about an error: a code, never a message or a header. */
export function describe(error: unknown) {
  if (error instanceof MoApiError)
    return { code: safeCode(error.code), status: error.status };
  if (error instanceof MoUnreachable) return { code: "mo_unreachable" };
  return { code: "error" };
}

/** How long mo asked this side to wait before asking again, in ms. */
function askedWait(error: unknown) {
  return error instanceof MoApiError && error.retryAfterSeconds !== undefined
    ? error.retryAfterSeconds * 1000 + 50
    : 0;
}
