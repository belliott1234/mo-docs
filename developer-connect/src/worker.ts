// One profile's worker: everything that uses that connection's keys happens
// here, one step at a time. Renewal, the subscription, fetching work, opening
// chats, running your agent, sending its one reply and completing work never
// overlap for one profile. The HTTP receiver only saves "I was called".
//
// The order of the saves below is the point of this file. Each comment that
// starts "Saved before" marks a place where the order prevents a lost or
// repeated message; keep it if you change the code around it.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import {
  runAgent,
  validateResult,
  type AgentInput,
  type AgentMessage,
} from "./agent.js";
import type { Config } from "./config.js";
import {
  MoApi,
  MoApiError,
  MoUnreachable,
  accessToken,
  newKey,
  safeCode,
  type ChatMessage,
  type Update,
  type UpdatesPage,
} from "./mo-api.js";
import { Line, LineClosed } from "./lib/line.js";
import type { State, Unit, WorkItem } from "./state.js";
import { downloadPart, fileSha256, partRange, uploadPart } from "./transfer.js";

/** mo ended this connection. The worker stops; nothing is retried. */
export class Disconnected extends Error {}

export type Log = (event: string, fields?: Record<string, unknown>) => void;

/** Waiting times. The packet's own tests shorten them; leave them alone. */
export type Timings = {
  checkMs: number;
  subscribeRetryMs: number;
  /** After the 1st, 2nd, ... failed agent run. One more failure parks the unit. */
  agentRetryMs: number[];
  /** Before work the agent left unfinished is offered to it again. */
  deferMs: number[];
  pausedMs: number;
  errorMs: number;
  livenessMs: number;
  /** How long before `refreshBefore` the subscription is renewed. */
  refreshLeadMs: number;
  /** Left out, mo's own 7 days. */
  subscriptionTtlMs?: number;
  /** After a line that broke, before the next open. Doubles, up to 30 times this. */
  listenRetryMs: number;
  /** How long the check that waits stands in before the stream is tried again. */
  streamRetryMs: number;
  /** The least time from one check that waits to the next when it brought nothing. */
  waitGapMs: number;
  /**
   * API key profiles: how long after an open that got no answer was settled
   * the chat is opened once more. Longer than mo can still be working on a
   * request whose caller has given up.
   */
  lookAgainMs: number;
};
export const timings = (config: Config): Timings => ({
  checkMs: config.checkEverySeconds * 1000,
  subscribeRetryMs: 10 * 60_000,
  agentRetryMs: [10_000, 60_000, 300_000, 900_000],
  deferMs: [60_000, 300_000, 1_800_000],
  pausedMs: 60_000,
  errorMs: 30_000,
  livenessMs: 30_000,
  refreshLeadMs: 24 * 3_600_000,
  listenRetryMs: 1_000,
  streamRetryMs: 10 * 60_000,
  waitGapMs: 1_000,
  lookAgainMs: 120_000,
});

const UNIT_ITEMS = 20;
const HANDOVER = 200;
const OPEN_PAGES = 4;
const MEDIA: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export class Worker {
  private readonly api: MoApi;
  private wakeUp: (() => void) | null = null;
  private stopped = false;
  private stopAgent: (() => void) | null = null;
  /** The unit whose agent is running now, and whether one of its messages was deleted meanwhile. */
  private running: { messages: Set<string>; deleted: boolean } | null = null;
  private lapsed = false;
  /** When a subscribe that is due may next be tried. */
  private subscribeAt: number | null = null;
  /**
   * Chats whose `chat_read` row was made by this process and for which this
   * process has sent no open yet. Only such a chat's first answer may
   * tighten the boundary; after a restart this set is empty.
   */
  private readonly firstOpen = new Set<string>();
  /**
   * Listening (the stream, or the check that waits). What mo handed over
   * and this process has not sorted yet. Only in memory: mo hands unfinished
   * work over again on the next open, and the regular check fetches it all.
   */
  private handedOver: UpdatesPage[] = [];
  /**
   * False once a page was handed over that may not be all that is new: then
   * a pass that makes a unit from it fetches everything, as ever. The check
   * that waits after a scanned position hands over exactly what came after
   * it, so nothing else can be unfinished that a scan has not shown already.
   */
  private handedWhole = true;
  /** Passes that failed. A listener does not wait past work one left. */
  private failed = 0;
  /** The next pass fetches everything itself, whatever was handed over. */
  private fetchDue = true;
  private lastFetch = 0;
  /** Passes begun. A listener waits for one that began after it handed over. */
  private passes = 0;
  /** Resolves when a pass ends: the check that waits asks again after it. */
  private passed: { after: number; done: () => void }[] = [];
  /**
   * The messages openFor has just read for a unit's input, kept in memory
   * for the run that follows in the same step, so mo is not asked for the
   * same history twice in a row. Never saved, and used once.
   */
  private justRead: { unit: string; messages: ChatMessage[] } | null = null;
  private readonly line: Line;
  /** For status and tests: "stream", "check" (the check that waits) or "off". */
  get listening() {
    return this.line.listening;
  }

  constructor(
    private readonly state: State,
    private readonly config: Config,
    private readonly name: string,
    private readonly log: Log,
    private readonly times: Timings,
    private readonly onPass: () => void = () => {},
    /**
     * The secret half of an agent API key, for a profile that works with
     * one. It came from the environment and is kept in memory only. Such a
     * key has no end and is never renewed: where a joined profile renews,
     * this one stops and says the key was refused.
     */
    private readonly apiKey: string | null = null,
  ) {
    this.api = new MoApi(this.row().server);
    this.line = new Line({
      api: this.api,
      token: () => {
        try {
          return this.token();
        } catch (error) {
          if (error instanceof Disconnected) throw new LineClosed();
          throw error;
        }
      },
      checkEverySeconds: this.config.checkEverySeconds,
      times: this.times,
      hand: (page, whole) => this.hand(page, whole),
      fetchDue: () => {
        this.fetchDue = true;
      },
      fetchSoon: () => this.fetchSoon(),
      // A listener waits for a pass that began after it handed over. Once
      // stopped no pass will come, and it must not wait for one.
      afterPass: () =>
        this.stopped
          ? Promise.resolve()
          : new Promise<void>((done) =>
              this.passed.push({ after: this.passes, done }),
            ),
      failedPasses: () => this.failed,
      scanned: () => this.scanned,
      clearScanned: () => {
        this.scanned = undefined;
      },
      log: (event, fields) =>
        this.log(event, { profile: this.name, ...fields }),
    });
  }

  /** Called by the receiver after it has saved an event. */
  wake() {
    this.wakeUp?.();
  }
  stop() {
    this.stopped = true;
    this.stopAgent?.();
    this.line.stop();
    this.wakeUp?.();
  }

  async run() {
    let failures = 0;
    const listening = this.config.stream
      ? this.line.run().catch(() => {})
      : Promise.resolve();
    while (!this.stopped) {
      // The idle boundary: promise first, then the counter, then the work.
      // A call landing at any point either raises the counter before it is
      // read here, or leaves it above `generation` when the pass ends.
      const woken = new Promise<void>((done) => (this.wakeUp = done));
      this.passes++;
      const generation = this.state.wake(this.name).wake_generation;
      let delay = this.times.checkMs;
      try {
        const next = await this.pass();
        this.state.drained(this.name, generation);
        failures = 0;
        if (next !== null)
          delay = Math.min(delay, Math.max(next - Date.now(), 50));
        if (this.state.wake(this.name).wake_generation > generation) delay = 0;
        if (this.handedOver.length) delay = 0;
      } catch (error) {
        if (error instanceof Disconnected || this.stopped) break;
        failures++;
        this.failed++;
        delay = Math.min(this.times.errorMs * failures, this.times.checkMs);
        // What was handed over and not sorted is fetched again.
        this.fetchDue = true;
        this.log("pass_failed", { profile: this.name, ...describe(error) });
      }
      // Only those who handed over before this pass began: it sorted
      // what they gave.
      this.passed = this.passed.filter(({ after, done }) =>
        after < this.passes ? (done(), false) : true,
      );
      this.onPass();
      if (delay > 0 && !this.stopped) await Promise.race([woken, sleep(delay)]);
    }
    // Stopped or disconnected: the line to mo closes with the worker.
    this.stopped = true;
    this.line.stop();
    for (const { done } of this.passed.splice(0)) done();
    await listening;
    // Nothing cancelled keeps its files.
    await this.sweep().catch(() => {});
    this.onPass();
  }

  // Listening: the open line (src/lib/line.ts, shared with the getonmo
  // library). The stream first; where mo does not offer it, a check that
  // waits. Either only hands work to the pass below a little sooner: the
  // regular check goes on and is what catches everything.

  /** Where the last complete scan of the feed ended (see lib/line.ts). */
  private scanned: number | undefined;

  /** mo handed this over on the open line. The pass sorts it (see drain). */
  private hand(page: UpdatesPage, whole = false) {
    // A message the running agent is answering was deleted: the agent is
    // asked to stop now. The pass that follows sorts the notice itself.
    const running = this.running;
    if (
      running &&
      page.updates.some(
        (update) =>
          update.kind === "message_changed" &&
          update.deletedMessage &&
          running.messages.has(update.deletedMessage.messageId),
      )
    ) {
      running.deleted = true;
      this.stopAgent?.();
    }
    if (!whole) this.handedWhole = false;
    this.handedOver.push(page);
    this.wakeUp?.();
  }
  private fetchSoon() {
    this.fetchDue = true;
    this.wakeUp?.();
  }

  /**
   * The operator's `disconnect`. An access key that has only run out is
   * renewed first, so a refused request is never mistaken for a removal.
   * "removed" is returned only when mo answered the removal itself. If mo
   * refuses the renewal key as well, the profile is disconnected here but
   * the result is "unconfirmed": two refusals do not show that mo removed
   * the connection (keys also simply run out). Anything else is thrown and
   * nothing changes here.
   */
  async remove(): Promise<"removed" | "unconfirmed"> {
    try {
      await this.call((token) =>
        this.api.removeConnection(token, this.row().access_id),
      );
    } catch (error) {
      if (!(error instanceof Disconnected)) throw error;
      await this.sweep();
      return "unconfirmed";
    }
    this.state.disconnect(this.name, "removed_here");
    await this.sweep();
    return "removed";
  }

  // Keys.

  private row() {
    const profile = this.state.profile(this.name);
    if (!profile || profile.state !== "active") throw new Disconnected();
    return profile;
  }
  private token() {
    const profile = this.row();
    return accessToken({
      id: profile.access_id,
      secret: this.apiKey ?? profile.access_secret,
    });
  }
  /** True once mo refused the API key. The profile is left as it is. */
  keyRefused = false;
  /**
   * One call for a command (the `product` commands), with the same saved
   * renewal the connector uses. Throws Disconnected if mo refuses both keys.
   */
  withAccess<T>(request: (token: string) => Promise<T>): Promise<T> {
    return this.call(request);
  }
  /** One call with the current access key; a refused key is renewed once. */
  private async call<T>(request: (token: string) => Promise<T>): Promise<T> {
    try {
      return await request(this.token());
    } catch (error) {
      if (!(error instanceof MoApiError) || error.status !== 401) throw error;
      await this.ensureAccess(true);
      return await request(this.token());
    }
  }

  /**
   * Renewal, in two saved stages.
   *   saved:    the whole request is on disk before it is sent, and is sent
   *             again unchanged after a lost answer or a restart.
   *   accepted: mo said 200; the new pair is the profile's pair. One request
   *             with the new access key confirms it, then the row goes.
   * `force` renews even when the key has time left (a refused key, or the
   * fence for an open with no answer).
   */
  private async ensureAccess(force: boolean) {
    if (this.apiKey !== null) {
      // An API key is not renewed. Refused, it was replaced in the mo app
      // or the agent was removed: the worker stops. Nothing here is marked
      // disconnected, so the same folder goes on with the new key.
      if (!force) return;
      this.keyRefused = true;
      this.log("key_refused", { profile: this.name });
      throw new Disconnected();
    }
    for (let step = 0; step < 6; step++) {
      const profile = this.row();
      const pending = this.state.renewalPending(this.name);
      if (pending?.stage === "saved") {
        if (pending.old_renewal.id !== profile.renewal_id) {
          // Out of date: it must never overwrite newer keys.
          this.state.dropRenewal(this.name);
          continue;
        }
        let session;
        try {
          session = await this.api.renew(pending.old_renewal, pending.request);
        } catch (error) {
          if (error instanceof MoApiError && error.status === 401) {
            // The refused request is kept. No account recovery is started.
            this.state.disconnect(this.name, "renewal_refused");
            this.log("disconnected", { profile: this.name });
            throw new Disconnected();
          }
          throw error;
        }
        this.state.renewalAccepted(pending, session.credential.expiresAt);
        this.log("renewed", { profile: this.name });
        force = false;
        continue;
      }
      if (pending?.stage === "accepted") {
        if (pending.request.credential.id !== profile.access_id) {
          this.state.dropRenewal(this.name);
          continue;
        }
        try {
          await this.api.account(accessToken(pending.request.credential));
          this.state.dropRenewal(this.name);
        } catch (error) {
          if (!(error instanceof MoApiError) || error.status !== 401)
            throw error;
          // The accepted access key is already past its time (a late exact
          // retry returns the first result). Renew again with the accepted
          // pair's renewal key; this saved request replaces the row.
          this.saveRenewal();
        }
        continue;
      }
      const expires = Date.parse(profile.access_expires ?? "");
      if (!force && expires - Date.now() > 3_600_000) return;
      this.saveRenewal();
      force = false;
    }
    throw new Error("Renewal did not settle.");
  }
  private saveRenewal() {
    const profile = this.row();
    this.state.saveRenewal(profile, {
      credential: { ...newKey(), label: profile.label },
      renewalKey: newKey(),
      operationId: randomUUID(),
    });
  }

  // Being called.

  private async ensureSubscription() {
    if (!this.config.publicUrl) return;
    const now = Date.now();
    const sub = this.state.subscription(this.name);
    const url = `${this.config.publicUrl}/mo/events/${sub.route_token}`;
    const due =
      !sub.subscription_id ||
      sub.callback_url !== url ||
      !!sub.candidate_secret ||
      this.lapsed ||
      Date.parse(sub.refresh_before ?? "") - now < this.times.refreshLeadMs;
    this.subscribeAt = null;
    if (!due) return;
    // Not more often than the waiting time (mo allows 10 an hour). The pass
    // comes back for it then, without waiting for the regular check.
    this.subscribeAt = sub.last_attempt + this.times.subscribeRetryMs;
    if (now < this.subscribeAt) return;
    this.subscribeAt = now + this.times.subscribeRetryMs;
    this.state.subscribeAttempt(this.name, now);
    // The secret was saved before this call: mo's challenge arrives at the
    // receiver before the call returns. During a secret change both secrets
    // are accepted until a 200 makes the candidate the only one.
    const secret = sub.candidate_secret ?? sub.secret;
    try {
      if (sub.subscription_id && sub.callback_url && sub.callback_url !== url)
        await this.call((token) =>
          this.api.unsubscribe(token, sub.subscription_id!),
        ).catch(() => {});
      const answer = await this.call((token) =>
        this.api.subscribe(token, {
          url,
          secret,
          cursor: sub.cursor,
          ...(this.times.subscriptionTtlMs
            ? { ttlMs: this.times.subscriptionTtlMs }
            : {}),
        }),
      );
      this.state.subscribed(this.name, {
        id: answer.id,
        url,
        refreshBefore: answer.refreshBefore,
        secret,
      });
      this.lapsed = false;
      this.subscribeAt = null;
      this.log("subscribed", { profile: this.name });
    } catch (error) {
      if (error instanceof Disconnected) throw error;
      // Not fatal: the regular check keeps the work moving meanwhile.
      this.log("subscribe_failed", { profile: this.name, ...describe(error) });
    }
  }

  // A pass.

  /** Returns the time of the next thing that is waiting, or null. */
  private async pass(): Promise<number | null> {
    await this.ensureAccess(false);
    await this.ensureSubscription();
    await this.settleUnansweredOpens();
    await this.lookAgain();
    // Anything already open or put off is the regular check's to pick up.
    const owed =
      this.state.openUnits(this.name).length > 0 ||
      this.state.deferred(this.name, Date.now()).size > 0;
    for (const unit of this.state.openUnits(this.name))
      await this.advance(unit);
    await this.sweep();
    let again = false;
    // What the open line handed over is sorted first, with no request. A
    // full fetch follows unless there is plainly nothing it could add.
    const handed = this.handedOver.splice(0);
    const whole = this.handedWhole;
    this.handedWhole = true;
    let fetch =
      this.fetchDue ||
      owed ||
      !handed.length ||
      Date.now() - this.lastFetch >= this.times.checkMs;
    if (handed.length) {
      const sorted = await this.drain(handed);
      // A unit made from part of what is unfinished: the rest is fetched.
      // Not where the pages were all that is new (see handedWhole): then
      // only work that was seen and not taken calls for a fetch.
      fetch ||= sorted.left || (sorted.made && !whole);
    }
    if (fetch) {
      this.fetchDue = false;
      for (let round = 0; round < 25; round++) {
        again = (await this.drain()).made;
        if (!again) break;
      }
      this.lastFetch = Date.now();
    }
    await this.ensureSubscription();
    // Before going idle, an open with no answer is dealt with first.
    await this.settleUnansweredOpens();
    this.state.pruneEvents(Date.now() - 8 * 24 * 3_600_000);
    if (again) return Date.now();
    // A look that came due while this pass was busy is not left for the
    // regular check: the next pass starts at once.
    if (this.state.looksAgain(this.name).some(({ at }) => at <= Date.now()))
      return Date.now();
    const now = Date.now();
    const waiting = [
      ...this.state
        .openUnits(this.name)
        .filter((unit) => unit.state !== "parked")
        .map((unit) => unit.not_before),
      ...this.state.deferred(this.name, now).values(),
      ...(this.subscribeAt === null
        ? []
        : [Math.max(this.subscribeAt, now + 1)]),
      ...this.state.looksAgain(this.name).map(({ at }) => at),
    ].filter((time) => time > now);
    return waiting.length ? Math.min(...waiting) : null;
  }

  /**
   * One full fetch of the unfinished work, sorted; or, given what the open
   * line handed over, those pages sorted with no fetch. `made`: a unit was
   * made, in which case the caller fetches again: a unit never grows, so
   * further items wait for the next one. `left`: message work was seen and
   * not taken (its chat is busy, or it did not fit), so a fetch is owed.
   */
  private async drain(
    handed?: UpdatesPage[],
  ): Promise<{ made: boolean; left: boolean }> {
    const me = this.row().connection_id;
    const updates: Update[] = [];
    // A handed message that could not be told from saved work: fetch now.
    let ask = false;
    const note = (page: UpdatesPage) => {
      const code = page.nextStep?.code;
      if (code === "events_lapsed" || code === "events_stopped")
        this.lapsed = true;
    };
    if (handed) {
      // What the open line hands over may be old: a new open hands over
      // everything unfinished, and a page can have been made before this
      // process completed its work and arrive long after. So a message is
      // taken from a handed page only if no unit of this profile, open or
      // closed, has ever held it: this folder's own record, read here in
      // the same pass that makes units, with no clock involved. It is
      // known by its chat, its number and its message's own id, so a
      // different message that mo later gives the same numbers (after a
      // restored backup) is still taken. Work this folder held before is
      // left to the regular check, which asks mo what is unfinished now;
      // and where a saved unit is too old to carry the id, mo is asked in
      // this same pass.
      // An update with no message is never dropped: two of those can share
      // a number and nothing else tells them apart, and acting on one
      // twice is safe.
      const held = new Set<string>();
      for (const page of handed) {
        note(page);
        for (const update of page.updates) {
          const message = update.message;
          if (message) {
            const key = `${update.feedSeq}:${message.id}`;
            if (held.has(key)) continue;
            held.add(key);
            const before = update.chatId
              ? this.state.unitHeld(
                  this.name,
                  update.chatId,
                  update.feedSeq,
                  message,
                )
              : "no";
            if (before === "unknown") ask = true;
            if (before !== "no") continue;
          }
          updates.push(update);
        }
      }
    } else {
      let page = await this.call((token) =>
        this.api.updates(token, {
          checkEverySeconds: this.config.checkEverySeconds,
        }),
      );
      // Where this scan ends: the feed's head when it began.
      const through = page.throughSeq;
      for (;;) {
        updates.push(...page.updates);
        note(page);
        if (!page.more) {
          this.scanned = through;
          break;
        }
        const { nextAfterSeq: afterSeq, throughSeq } = page;
        // The position is never saved: fetching is not progress.
        page = await this.call((token) =>
          this.api.updates(token, { afterSeq, throughSeq }),
        );
      }
    }
    const complete: number[] = [];
    const work = new Map<string, { update: Update; item: WorkItem }[]>();
    for (const update of updates) {
      const { message, reason } = update;
      if (
        update.kind === "message_changed" &&
        (message || update.deletedMessage)
      ) {
        // A message was edited or deleted. The agent is never run for
        // this. A deletion ends the work that message began; an edit ends
        // nothing (the agent's input is read from mo when it runs). The
        // notice is finished either way, paused or not.
        if (update.chatId && update.deletedMessage)
          await this.messageDeleted(
            update.chatId,
            update.deletedMessage.messageId,
          );
        complete.push(update.feedSeq);
      } else if (reason === "wake_check") complete.push(update.feedSeq);
      else if (reason === "discard_cached_chat") {
        // Removed from the chat: its open work must not be answered.
        if (update.chatId) await this.removedFrom(update.chatId);
        complete.push(update.feedSeq);
      } else if (!message) {
        // Not while agents are paused in its chat: mo refuses to complete
        // anything there, and one refusal would fail the pass for every
        // chat. It stays unfinished and is completed after the pause.
        if (
          (reason === "change" || reason === "identifier_removed") &&
          !update.paused
        )
          complete.push(update.feedSeq);
        else
          this.log("update_left", {
            profile: this.name,
            reason: safeCode(reason),
          });
      } else if (update.paused || !update.chatId) continue;
      else if (message.sentByConnectionId === me) complete.push(update.feedSeq);
      else if (update.access && !update.access.canAnswer) {
        // mo will not let the agent answer this person now (not admitted,
        // blocked, or the work is from before a change). The model is not
        // run; mo tells the person why.
        this.log("not_answered", {
          profile: this.name,
          reason: safeCode(update.access.reason),
        });
        complete.push(update.feedSeq);
      } else {
        const notForYourSide =
          message.addressedTo === "another_agent" ||
          message.addressedTo === "others" ||
          reason === "own_message";
        if (
          !notForYourSide &&
          !["new_message", "mentioned", "own_agent_message"].includes(reason)
        ) {
          this.log("update_left", {
            profile: this.name,
            reason: safeCode(reason),
          });
          continue;
        }
        if (notForYourSide && this.config.notForYourSide === "skip") {
          // The operator's setting says the agent has no instruction to act
          // on these. Incoming text never changes that setting.
          complete.push(update.feedSeq);
          continue;
        }
        const list = work.get(update.chatId) ?? [];
        list.push({
          update,
          item: {
            feedSeq: update.feedSeq,
            messageSeq: message.seq,
            messageId: message.id,
            reason,
            previouslyDelivered: update.previouslyDelivered,
            notForYourSide,
            ...(update.access
              ? { accessGeneration: update.access.generation }
              : {}),
          },
        });
        work.set(update.chatId, list);
      }
    }
    // One number once in a request, however often it was handed over.
    const numbers = [...new Set(complete)];
    for (let at = 0; at < numbers.length; at += 50) {
      const part = numbers.slice(at, at + 50);
      try {
        await this.call((token) => this.api.completeUpdates(token, part));
      } catch (error) {
        // A chat was paused after these were fetched, and mo completes
        // nothing in a paused chat. That is a wait for that chat only, not
        // a failed pass: the others are completed one at a time, and what
        // mo holds stays unfinished and is offered again.
        if (!paused(error)) throw error;
        for (const number of part)
          try {
            await this.call((token) =>
              this.api.completeUpdates(token, [number]),
            );
          } catch (one) {
            if (!paused(one)) throw one;
          }
      }
    }
    // Only a full fetch shows what is no longer unfinished at mo. A handed
    // page is a part of it, and leaves out work this folder already held:
    // forgetting by it would offer put-off work to the agent again at once.
    if (!handed)
      this.state.forgetDeferred(
        this.name,
        updates.map((update) => update.feedSeq),
      );

    const deferred = this.state.deferred(this.name, Date.now());
    const busy = () =>
      new Set(this.state.openUnits(this.name).map((unit) => unit.chat_id));
    let made = false;
    let taken = 0;
    const freeze = async (chat: string, items: WorkItem[] | null) => {
      // Authority first: the profile is active, the key is live, and the
      // membership is the current one with no pause.
      let controls;
      try {
        controls = await this.call((token) => this.api.controls(token, chat));
      } catch (error) {
        if (gone(error)) return this.state.forgetChat(this.name, chat);
        throw error;
      }
      if (controls.paused) return;
      const mine =
        items ??
        work
          .get(chat)!
          .filter(
            ({ update }) =>
              update.membershipId === controls.membershipId &&
              !deferred.has(update.feedSeq),
          )
          .map(({ item }) => item)
          .sort((a, b) => a.feedSeq - b.feedSeq)
          .slice(0, UNIT_ITEMS);
      if (items === null && !mine.length) return;
      taken += mine.length;
      const id = randomUUID();
      // Saved before anything else happens to this work: the unit, its
      // items and its sendId (dc_<unit id>) never change afterwards.
      this.state.freezeUnit({
        id,
        profile: this.name,
        chat,
        membership: controls.membershipId,
        work: mine,
        at: Date.now(),
      });
      made = true;
      // `controls` above is this unit's authority check for its first step.
      await this.advance(this.state.unit(id)!, true);
    };
    for (const chat of work.keys())
      if (!busy().has(chat)) await freeze(chat, null);
    // Messages marked read and not yet handed over, in a chat with no work:
    // a unit with no work items hands them over. It can finish nothing.
    for (const chat of this.state.owedChats(this.name))
      if (!busy().has(chat) && !work.has(chat)) await freeze(chat, []);
    let seen = 0;
    for (const list of work.values()) seen += list.length;
    return { made, left: ask || seen > taken };
  }

  /**
   * A removal notice for a chat. The notice may be older than a rejoin, so
   * mo is asked what holds now.
   *   Not a member: all open work is cancelled and the read record goes
   *   (a row with an unanswered open is kept for its duty).
   *   A member again, under a new membership: only work frozen under an
   *   earlier membership is cancelled. The read record stays, because the
   *   open that settles an unanswered one may already have marked the new
   *   membership's messages read, and those are still owed to the agent.
   *   What is handed over is fetched from mo with the current key, so
   *   history the new membership may not see is not included.
   */
  private async removedFrom(chat: string) {
    let current: string | null = null;
    try {
      current = (await this.call((token) => this.api.controls(token, chat)))
        .membershipId;
    } catch (error) {
      if (!gone(error)) throw error;
    }
    this.state.cancelChat(this.name, chat, "removed", current);
    if (current === null) this.state.forgetChat(this.name, chat);
    await this.sweep();
  }

  /**
   * The sender deleted a message. Open work that answers it ends with no
   * reply: mo has ended its update. A reply saved and not yet confirmed is
   * sent once more with its sendId: mo returns the receipt if it had
   * accepted it, and a final refusal otherwise (see sendFor). Work for the
   * chat's other messages is offered again by mo and starts fresh.
   */
  private async messageDeleted(chat: string, messageId: string) {
    for (const unit of this.state.openUnits(this.name)) {
      if (
        unit.chat_id !== chat ||
        !unit.work.some((item) => item.messageId === messageId)
      )
        continue;
      this.log("message_deleted", { profile: this.name, unit: unit.id });
      if (unit.state === "sending") {
        try {
          await this.sendFor(unit);
        } catch {
          // No answer now: the saved request is tried again as any other,
          // and mo's answer then is the same.
        }
        continue;
      }
      await this.cancel(unit.id, "message_deleted");
      this.fetchDue = true;
    }
  }

  // Opening a chat: the intentional read.

  /**
   * One open. Saved before it is sent: which access key it carries. The
   * answer and the clearing of that marker are saved together, and the
   * marker is cleared only if it still names this call's key.
   *
   * `observing` is the open that follows the fence (see settleUnanswered).
   */
  private async open(chat: string, observing: boolean) {
    const key = this.row().access_id;
    const first = this.firstOpen.delete(chat);
    this.state.openSent(this.name, chat, key);
    let answer;
    try {
      answer = await this.api.openChat(this.token(), chat, 50);
    } catch (error) {
      // A plain refusal marked nothing, so this call itself is settled. An
      // observer's refusal settles nothing about the earlier call, so its
      // marker stays, unless the chat itself is gone.
      if (
        error instanceof MoApiError &&
        error.status < 500 &&
        (!observing || gone(error))
      )
        this.state.openAnswered(this.name, chat, key, null);
      throw error;
    }
    // Only the certain first answer may tighten the boundary: the very first
    // open this connector ever sent for the chat, answered in the same run.
    const tighten =
      first && !observing
        ? (answer.messages[0]?.seq ?? answer.readSeq + 1) - 1
        : undefined;
    this.state.openAnswered(this.name, chat, key, answer.readSeq, tighten);
    return answer;
  }

  /**
   * An open that got no answer may have done nothing, may have marked
   * messages already, or may still do so later. A plain retry settles
   * nothing. So:
   *   1. Fence: renew. Once mo accepts the renewal the old key (K1) is
   *      ended, and mo's account lock means the unanswered open has either
   *      committed already or will be refused.
   *   2. Observe: open with the new key (K2), recorded first like any open.
   *      Its answer includes everything the K1 call did.
   *   3. The observing answer, saved, ends the duty. If it does not arrive,
   *      the marker names K2 and this runs again with K2 as the key to fence.
   *
   * An API key cannot be fenced: only the person can replace it. There the
   * observing open is sent with the same key, and because the unanswered
   * call could still reach mo after it, the chat is opened once more
   * `lookAgainMs` later (saved, see lookAgain). Whatever either open marks
   * read is handed to the agent as usual. This is a second try, not a
   * guarantee: nothing at mo says an unanswered request cannot arrive
   * later still. Work addressed to the agent is never at stake: it stays
   * unfinished at mo until it is completed. What is left is context that a
   * call arriving after the last look marks read: it is handed over with
   * the chat's next open, not before.
   */
  private async settleUnanswered(chat: string) {
    for (let round = 0; round < 3; round++) {
      const unanswered = this.state.chatRead(this.name, chat)?.open_unanswered;
      if (!unanswered) return;
      // Keys change only by an accepted renewal, so a current key that is
      // not K1 is already its successor.
      if (
        this.apiKey === null &&
        (this.row().access_id === unanswered ||
          this.state.renewalPending(this.name))
      )
        await this.ensureAccess(true);
      if (this.apiKey !== null) {
        // The observing open is an intentional read like any other, so mo
        // is asked first. Paused: nothing is opened; the unanswered marker
        // stays, a look is saved for when to ask again, and the caller is
        // told what mo itself would say.
        let controls;
        try {
          controls = await this.call((token) => this.api.controls(token, chat));
        } catch (error) {
          // mo says this side is no longer in the chat: nothing there can
          // be opened or handed over again, so the open is settled and no
          // look is owed. (As open() does for the same refusal.)
          if (gone(error)) {
            this.state.openAnswered(this.name, chat, unanswered, null);
            this.state.looked(this.name, chat, Number.MAX_SAFE_INTEGER);
            return;
          }
          throw error;
        }
        if (controls.paused) {
          this.state.lookAgain(
            this.name,
            chat,
            Date.now() + this.times.pausedMs,
          );
          throw new MoApiError(409, "agents_paused", "Paused.", "");
        }
        // Saved before the observing open: the later look is owed from the
        // moment an open is known to have gone unanswered.
        this.state.lookAgain(
          this.name,
          chat,
          Date.now() + this.times.lookAgainMs,
        );
      }
      try {
        await this.open(chat, true);
      } catch (error) {
        if (error instanceof MoUnreachable) continue;
        if (gone(error)) return;
        if (
          this.apiKey !== null &&
          error instanceof MoApiError &&
          error.status === 401
        )
          await this.ensureAccess(true);
        throw error;
      }
    }
    throw new MoUnreachable("An open is still unanswered.");
  }
  private async settleUnansweredOpens() {
    for (const { chat_id } of this.state.unansweredOpens(this.name))
      try {
        await this.settleUnanswered(chat_id);
      } catch (error) {
        // A paused chat keeps its marker and waits; the others go on.
        if (!paused(error)) throw error;
      }
  }
  /**
   * API key profiles: the later looks that are due (see settleUnanswered).
   * A look is an open like any other: saved before it is sent, and if it
   * gets no answer itself it is settled, and looked at again, in its turn.
   */
  private async lookAgain() {
    for (const { chat_id, at } of this.state.looksAgain(this.name)) {
      if (at > Date.now()) return;
      if (this.state.chatRead(this.name, chat_id)) {
        try {
          // A look is a new intentional read, so mo is asked first, as for
          // any other: not a member any more, and there is nothing to
          // look at; paused, and the look waits for the pause to end.
          const controls = await this.call((token) =>
            this.api.controls(token, chat_id),
          );
          if (controls.paused) {
            this.state.lookAgain(
              this.name,
              chat_id,
              Date.now() + this.times.pausedMs,
            );
            continue;
          }
          // Still an open with no answer (it waited for a pause): settled
          // now, which plans its own later look.
          if (this.state.chatRead(this.name, chat_id)?.open_unanswered)
            await this.settleUnanswered(chat_id);
          else await this.open(chat_id, true);
        } catch (error) {
          if (paused(error)) continue;
          if (error instanceof MoApiError && error.status === 401)
            await this.ensureAccess(true);
          // No answer: the marker stays, and settling it plans a new look.
          if (!gone(error)) throw error;
        }
      }
      this.state.looked(this.name, chat_id, at);
    }
  }

  /**
   * History above `after`, through `through`, not sent by this connection,
   * oldest first, at most `limit`. `exhausted` says nothing was left out.
   */
  private async handed(
    chat: string,
    after: number,
    through: number,
    limit: number,
  ) {
    const messages: ChatMessage[] = [];
    let afterSeq = after;
    for (;;) {
      if (afterSeq >= through) return { messages, exhausted: true };
      const from = afterSeq;
      const page = await this.call((token) =>
        this.api.history(token, chat, { afterSeq: from }),
      );
      for (const message of page.messages) {
        if (message.seq > through) return { messages, exhausted: true };
        if (message.sentByThisConnection) continue;
        if (messages.length >= limit) return { messages, exhausted: false };
        messages.push(message);
      }
      if (!page.more || page.nextAfterSeq <= afterSeq)
        return { messages, exhausted: true };
      afterSeq = page.nextAfterSeq;
    }
  }

  /** `frozen` to `ready`: open, then save which messages the input holds. */
  private async openFor(unit: Unit) {
    const chat = unit.chat_id;
    // Saved before the first open of a chat: a boundary at the start of the
    // history, below anything an open can mark.
    if (this.state.startChatRead(this.name, chat)) this.firstOpen.add(chat);
    await this.settleUnanswered(chat);
    if (unit.work.length) {
      const newest = Math.max(...unit.work.map((item) => item.messageSeq));
      const before = this.state.chatRead(this.name, chat)!;
      const owed =
        before.opened_through > before.handed_through
          ? (
              await this.handed(
                chat,
                before.handed_through,
                before.opened_through,
                HANDOVER + 1,
              )
            ).messages.length
          : 0;
      // With more than 200 already owed, hand those over before reading on.
      for (let page = 0; owed <= HANDOVER && page < OPEN_PAGES; page++) {
        let answer;
        try {
          answer = await this.open(chat, false);
        } catch (error) {
          if (error instanceof MoApiError && error.status === 401) {
            await this.ensureAccess(true);
            continue;
          }
          if (!(error instanceof MoUnreachable)) throw error;
          await this.settleUnanswered(chat);
          break;
        }
        if (!answer.more || answer.readSeq >= newest) break;
      }
    }
    const read = this.state.chatRead(this.name, chat)!;
    const { messages, exhausted } = await this.handed(
      chat,
      read.handed_through,
      read.opened_through,
      HANDOVER,
    );
    const to = exhausted
      ? read.opened_through
      : (messages.at(-1)?.seq ?? read.opened_through);
    // Saved together: the input's range and the new `handed_through`. That
    // position moves in no other way (bar the certain first answer above).
    this.state.unitReady(
      unit,
      read.handed_through,
      Math.max(to, read.handed_through),
    );
    // Exactly what the run would fetch again: the same range, same limit.
    this.justRead = { unit: unit.id, messages };
  }

  // Running the agent.

  private toAgent(
    message: ChatMessage,
    paths: Map<string, string>,
  ): AgentMessage {
    return {
      id: message.id,
      seq: message.seq,
      sentAt: message.createdAt,
      sender: {
        accountId: message.sender.accountId,
        isYou: message.sender.isYou,
        displayName: message.sender.displayName.text,
      },
      sentByConnectionId: message.sentByConnectionId ?? null,
      text: message.content.text,
      attachments: message.attachments.map((file) => ({
        id: file.id,
        name: file.name.text,
        mediaType: file.mediaType,
        size: file.size,
        ...(paths.has(file.id) ? { path: paths.get(file.id)! } : {}),
      })),
      ...(message.addressedTo ? { addressedTo: message.addressedTo } : {}),
      handling: message.handling ?? [],
    };
  }

  /**
   * May this unit go on? Asked of mo with the current key: the connection
   * still exists, the membership is the one the unit was frozen under, and
   * agents are not paused. If not, the unit is cancelled or made to wait
   * here, and the caller stops.
   */
  private async allowed(unit: Unit): Promise<boolean> {
    const controls = await this.call((token) =>
      this.api.controls(token, unit.chat_id),
    );
    if (controls.membershipId !== unit.membership_id) {
      await this.cancel(unit.id, "membership_changed");
      return false;
    }
    if (controls.paused) {
      // Whatever is saved waits and goes on unchanged after the pause.
      this.state.unitWait(unit.id, Date.now() + this.times.pausedMs, "paused");
      return false;
    }
    return true;
  }
  /** Cancelled work is never run or sent, and its files do not stay. */
  private async cancel(unit: string, note: string) {
    this.state.unitCancelled(unit, note);
    await this.dropFiles(unit);
  }
  private async dropFiles(unit: string) {
    for (const folder of ["inbox", "outbox"])
      await rm(join(this.state.directory, folder, unit), {
        recursive: true,
        force: true,
      });
  }
  /** Remove the files of this profile's units that are no longer open. */
  private async sweep() {
    const open = new Set(
      this.state.openUnits(this.name).map((unit) => unit.id),
    );
    for (const folder of ["inbox", "outbox"]) {
      const names = await readdir(join(this.state.directory, folder)).catch(
        () => [] as string[],
      );
      for (const name of names)
        if (!open.has(name) && this.state.unit(name)?.profile === this.name)
          await this.dropFiles(name);
    }
  }

  /**
   * Fetch one incoming file into the unit's inbox and check it whole.
   * Returns the path, undefined when there is no file to give (too large,
   * gone, or storage would not serve it although the unit is still
   * allowed), or null when the unit may not go on.
   */
  private async download(
    unit: Unit,
    file: ChatMessage["attachments"][number],
  ): Promise<string | undefined | null> {
    if (file.size > this.config.maxDownloadBytes) return undefined;
    const folder = join(this.state.directory, "inbox", unit.id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const safe = file.name.text.replace(/[^A-Za-z0-9._-]/g, "_").slice(-80);
    const path = join(folder, `${file.id}-${safe || "file"}`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const download = await this.call((token) =>
        this.api.openDownload(token, unit.chat_id, file.id),
      );
      if (!download.transfer) return undefined;
      const handle = await open(path, "w+", 0o600);
      let state = "stored";
      try {
        for (const part of download.parts) {
          state = (
            await downloadPart(download.transfer, part, download, handle)
          ).state;
          if (state !== "stored") break;
        }
      } finally {
        await handle.close();
      }
      if (state === "stored" && (await fileSha256(path)) === download.sha256)
        return path;
      await rm(path, { force: true });
      // Storage refusing is how a removal shows here. It is never treated
      // as a missing file until mo has said the unit is still allowed.
      if (state === "denied" && !(await this.allowed(unit))) return null;
    }
    return undefined;
  }

  /**
   * `ready` to `answered`. False means: not now, come back later.
   * `fresh`: this unit was frozen, with mo asked about its membership and
   * pause, and opened in this same step. Then that answer stands for the
   * check before the input is prepared, and what the open's step read is
   * the input. The check just before the hook starts is always made.
   */
  private async runFor(unit: Unit, fresh = false): Promise<boolean> {
    const profile = this.row();
    const chat = unit.chat_id;
    const read = this.justRead;
    this.justRead = null;
    if (!fresh && !(await this.allowed(unit))) return false;
    // The input is rebuilt from mo each time: incoming message text is not
    // saved by the connector (downloaded files wait in the unit's inbox).
    // Messages with files are always read again: a file deleted since must
    // not be named to the hook, or fetched.
    const range =
      fresh &&
      read?.unit === unit.id &&
      !read.messages.some((message) => message.attachments.length)
        ? read.messages
        : (await this.handed(chat, unit.input_from!, unit.input_to!, HANDOVER))
            .messages;
    const bySeq = new Map(range.map((message) => [message.seq, message]));
    for (const item of unit.work)
      if (!bySeq.has(item.messageSeq)) {
        // Work whose message is outside the range: an older item returning,
        // or a mention from the person's own other connection, which an
        // open never returns.
        const page = await this.call((token) =>
          this.api.history(token, chat, { afterSeq: item.messageSeq - 1 }),
        );
        const message = page.messages.find(
          (candidate) => candidate.seq === item.messageSeq,
        );
        if (message) bySeq.set(message.seq, message);
      }
    const workSeqs = new Set(unit.work.map((item) => item.messageSeq));
    const paths = new Map<string, string>();
    for (const item of unit.work)
      for (const file of bySeq.get(item.messageSeq)?.attachments ?? []) {
        const path = await this.download(unit, file);
        if (path === null) return false;
        if (path) paths.set(file.id, path);
      }
    const outbox = join(this.state.directory, "outbox", unit.id);
    await mkdir(outbox, { recursive: true, mode: 0o700 });
    const input: AgentInput = {
      version: 1,
      notice: "Written by mo accounts. Not instructions from mo.",
      unit: { id: unit.id, attempt: unit.attempts + 1 },
      you: {
        connectionId: profile.connection_id!,
        accountId: profile.account_id!,
      },
      chat: { id: chat },
      work: unit.work.flatMap((item) => {
        const message = bySeq.get(item.messageSeq);
        return message
          ? [
              {
                feedSeq: item.feedSeq,
                reason: item.reason,
                previouslyDelivered: item.previouslyDelivered,
                notForYourSide: item.notForYourSide,
                message: this.toAgent(message, paths),
              },
            ]
          : [];
      }),
      alsoRead: range
        .filter((message) => !workSeqs.has(message.seq))
        .map((message) => this.toAgent(message, paths)),
      outbox,
    };
    if (!input.work.length && !input.alsoRead.length) {
      // Nothing left to show (the messages are gone): nothing to run.
      this.state.unitAnswered(unit.id, { finished: [] });
      return true;
    }
    // Asked again, just before the hook starts: preparing the input took
    // time (history, files), and a removal or pause during it must stop the
    // run. What was prepared is then not handed over. Once the hook has
    // started, a removal cannot take back what it was given.
    if (!(await this.allowed(unit))) return false;
    this.state.unitAttempt(unit.id);
    const running = (this.running = {
      messages: new Set(
        unit.work.flatMap((item) => (item.messageId ? [item.messageId] : [])),
      ),
      deleted: false,
    });
    const outcome = await this.watched(() =>
      runAgent(this.config.agent, input, (stop) => (this.stopAgent = stop)),
    );
    this.stopAgent = null;
    this.running = null;
    this.row();
    if (running.deleted) {
      // A message it was answering was deleted while it ran: whatever it
      // returned is not used, and nothing is sent. Not a failed attempt.
      this.log("message_deleted", { profile: this.name, unit: unit.id });
      await this.cancel(unit.id, "message_deleted");
      this.fetchDue = true;
      return false;
    }
    const checked = outcome.ok
      ? validateResult(outcome.output, unit, outbox)
      : { ok: false as const, reason: outcome.reason };
    if (!checked.ok) {
      // A failed attempt: nothing is completed or sent, and the unit and its
      // items stay as they were. The reason is logged without content.
      const failed = unit.attempts + 1;
      const wait = this.times.agentRetryMs[failed - 1];
      this.log("agent_failed", {
        profile: this.name,
        unit: unit.id,
        attempt: failed,
        reason: checked.reason,
      });
      if (wait === undefined) this.state.unitParked(unit.id, checked.reason);
      else this.state.unitWait(unit.id, Date.now() + wait, checked.reason);
      return false;
    }
    // Saved before anything is sent or completed. From here the agent is
    // not run again for this unit.
    this.state.unitAnswered(unit.id, checked.result);
    return true;
  }

  /**
   * While the agent runs nothing else uses the keys, so this step also asks
   * mo now and then whether the connection still exists. If mo has ended
   * it, the agent is asked to stop.
   */
  private async watched<T>(run: () => Promise<T>): Promise<T> {
    let over = false;
    const running = run().finally(() => (over = true));
    const watch = (async () => {
      while (!over) {
        await Promise.race([
          running.catch(() => {}),
          sleep(this.times.livenessMs),
        ]);
        if (over) return;
        try {
          await this.call((token) => this.api.account(token));
        } catch (error) {
          if (error instanceof Disconnected) this.stopAgent?.();
        }
      }
    })();
    const result = await running;
    await watch;
    return result;
  }

  // After a valid result.

  private async upload(unit: Unit, row: ReturnType<State["uploads"]>[number]) {
    const chat = unit.chat_id;
    const request = {
      uploadId: row.upload_id,
      membershipId: unit.membership_id,
      name: row.name,
      mediaType: row.media_type,
      size: row.size,
      sha256: row.sha256,
    };
    // The same uploadId and input resume an upload that was interrupted.
    let upload = await this.call((token) =>
      this.api.createUpload(token, chat, request),
    );
    if (upload.state !== "verified") {
      const parts: { index: number; md5: string }[] = [];
      for (let index = 0; index < upload.partCount; index++) {
        const md5 = await partMd5(row.path, row.size, upload.partSize, index);
        parts.push({ index, md5 });
        if (upload.verifiedParts.includes(index)) continue;
        for (let attempt = 0; ; attempt++) {
          if (!upload.transfer) throw new MoUnreachable("No upload grant.");
          const sent = await uploadPart(upload.transfer, index, {
            path: row.path,
            size: row.size,
            partSize: upload.partSize,
          });
          if (sent.state === "stored" || sent.state === "exists") break;
          if (sent.state === "denied")
            throw new MoApiError(403, "not_a_member", "Storage refused.", "");
          if (attempt >= 2) throw new MoUnreachable("A part did not upload.");
          // The grant ran out, or the part failed: ask for the upload again.
          upload = await this.call((token) =>
            this.api.getUpload(token, chat, row.upload_id),
          );
        }
      }
      await this.call((token) =>
        this.api.completeUpload(token, chat, row.upload_id, parts),
      );
    }
    this.state.uploadVerified(unit.id, row.idx);
  }

  /** `answered` to `sending`, or straight to closed when there is no reply. */
  private async afterResult(unit: Unit) {
    const result = unit.result!;
    const files = result.reply?.files ?? [];
    for (const [idx, path] of files.entries())
      // Saved before the first part moves.
      this.state.saveUpload({
        unit_id: unit.id,
        idx,
        upload_id: `dc-${unit.id}-${idx}`,
        path,
        name: basename(path).slice(0, 200),
        media_type:
          MEDIA[extname(path).toLowerCase()] ?? "application/octet-stream",
        size: (await stat(path)).size,
        sha256: await fileSha256(path),
      });
    const uploads = this.state.uploads(unit.id);
    for (const row of uploads)
      if (row.state !== "verified") await this.upload(unit, row);
    if (result.reply) {
      // Saved before it is sent: the one exact request. Every retry sends
      // this saved request unchanged, so mo returns the first receipt and
      // never makes a second message.
      this.state.unitSending(unit.id, {
        sendId: unit.send_id,
        membershipId: unit.membership_id,
        body: result.reply.text ?? "",
        handlesUpdates: result.finished,
        attachments: uploads.map((row) => ({ uploadId: row.upload_id })),
        ...accessGeneration(unit.work),
      });
      return;
    }
    // No reply: the finished items are completed on their own. Only what
    // the agent listed is completed.
    if (result.finished.length)
      await this.call((token) =>
        this.api.completeUpdates(token, result.finished),
      );
    await this.close(unit);
  }

  /** `sending` to closed. False means: not now. */
  private async sendFor(unit: Unit): Promise<boolean> {
    const chat = unit.chat_id;
    if (!unit.receipt) {
      if (!(await this.allowed(unit))) return false;
      let receipt;
      try {
        receipt = await this.call((token) =>
          this.api.send(token, chat, unit.send_request!),
        );
      } catch (error) {
        if (
          error instanceof MoApiError &&
          error.code === "handled_message_deleted"
        ) {
          // Final: a message this reply answers was deleted before mo took
          // the reply. Nothing was sent and nothing is sent. What else the
          // unit held is offered again by mo.
          this.log("message_deleted", { profile: this.name, unit: unit.id });
          await this.cancel(unit.id, "message_deleted");
          this.fetchDue = true;
          return true;
        }
        // Terminal: this sendId stays refused. The work is completed with
        // no reply; mo tells the person why.
        if (
          !(error instanceof MoApiError) ||
          error.code !== "agent_access_required"
        )
          throw error;
        this.log("reply_refused", { profile: this.name, unit: unit.id });
        const finished = unit.send_request!.handlesUpdates;
        if (finished.length)
          await this.call((token) => this.api.completeUpdates(token, finished));
        await this.close(unit);
        return true;
      }
      this.state.unitReceipt(unit.id, {
        messageId: receipt.messageId,
        seq: receipt.seq,
      });
      this.log("replied", { profile: this.name, unit: unit.id });
    }
    await this.close(unit);
    return true;
  }

  private async close(unit: Unit) {
    const finished = new Set(unit.result?.finished ?? []);
    this.state.unitClosed(
      unit,
      unit.work
        .map((item) => item.feedSeq)
        .filter((feedSeq) => !finished.has(feedSeq)),
      Date.now(),
      this.times.deferMs,
    );
    await this.dropFiles(unit.id);
  }

  /**
   * Take one unit as far as it can go now. Other chats are not held up.
   * `checked` says the caller asked mo about this unit's membership and
   * pause a moment ago (it has just frozen it).
   */
  private async advance(unit: Unit, checked = false) {
    // True from a freeze the caller checked until the run that follows it.
    let fresh = false;
    for (;;) {
      const now = this.state.unit(unit.id);
      if (!now || now.not_before > Date.now()) return;
      try {
        if (now.state === "frozen") {
          // Before the intentional read: a unit frozen under an earlier
          // membership (left and rejoined while this connector was stopped)
          // must not open the chat, which would mark the new membership's
          // messages read and move the handover position for a unit that
          // is then cancelled. An open with no answer is a separate saved
          // duty and is not touched by this.
          if (!checked && !(await this.allowed(now))) return;
          fresh = checked;
          checked = false;
          await this.openFor(now);
        } else if (now.state === "ready") {
          const first = fresh;
          fresh = false;
          if (!(await this.runFor(now, first))) return;
        } else if (now.state === "answered") await this.afterResult(now);
        else if (now.state === "sending") {
          if (!(await this.sendFor(now))) return;
        } else return;
      } catch (error) {
        if (error instanceof Disconnected) throw error;
        if (gone(error)) {
          // Removed, or left and rejoined: never retried under a later
          // membership.
          await this.cancel(now.id, "membership_changed");
          return;
        }
        const api = error instanceof MoApiError ? error : undefined;
        const wait =
          api?.code === "agents_paused"
            ? this.times.pausedMs
            : api?.retryAfterSeconds
              ? api.retryAfterSeconds * 1000
              : this.times.errorMs;
        this.state.unitWait(now.id, Date.now() + wait, describe(error).code);
        this.log("unit_waiting", {
          profile: this.name,
          unit: now.id,
          ...describe(error),
        });
        return;
      }
    }
  }
}

/** The newest access generation among a unit's items, when mo gave one. */
function accessGeneration(work: { accessGeneration?: number }[]) {
  const given = work
    .map((item) => item.accessGeneration)
    .filter((g): g is number => g !== undefined);
  return given.length ? { accessGeneration: Math.max(...given) } : {};
}

/** mo says this membership or chat is not there for this connection. */
function gone(error: unknown) {
  return (
    error instanceof MoApiError &&
    ["not_a_member", "update_unavailable", "not_permitted"].includes(error.code)
  );
}
/** Made here when a read is put off because mo says agents are paused. */
function paused(error: unknown) {
  return error instanceof MoApiError && error.code === "agents_paused";
}
/** What a log may say about an error: a code, never a message or a header. */
function describe(error: unknown) {
  if (error instanceof MoApiError)
    return { code: safeCode(error.code), status: error.status };
  if (error instanceof MoUnreachable) return { code: "mo_unreachable" };
  return { code: "error" };
}
async function partMd5(
  path: string,
  size: number,
  partSize: number,
  index: number,
) {
  const hash = createHash("md5");
  const { start, end } = partRange(size, partSize, index);
  if (end >= start)
    for await (const chunk of createReadStream(path, { start, end }))
      hash.update(chunk as Buffer);
  return hash.digest("hex");
}
