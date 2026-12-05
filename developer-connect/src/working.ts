// "Working on it": show the people in a chat that your agent is working
// while a job runs. The contract, in three lines:
//
//   set     when you pick the work up
//   refresh while the job is still running, at half the time
//   reply   through `signal.reply`, so no refresh lands after it
//   clear   if you stop without replying (a reply clears it for you)
//
// mo never shows an agent as working on the strength of one old call: stop
// calling and the signal goes quiet at its time. It is not a reply, a read
// or mo_agree_to_handle, and it is never needed for a job to succeed, so
// nothing here can fail the job.
import { MoApiError, type MoApi } from "./mo-api.js";

export type WorkingOptions = {
  /** How long each call lasts, 5 to 600 seconds. Default 120. */
  forSeconds?: number;
  /** Told once when mo will not show the signal (the job still runs). */
  onRefused?: (error: unknown) => void;
};

/** What the job is given. */
export type WorkingSignal = {
  /**
   * Send the job's reply through this. It starts no new refresh and waits
   * for any refresh call already made to answer or fail, then sends. That
   * keeps the order right whenever mo answers. It cannot promise more: a
   * refresh that timed out here may still reach mo after the reply and
   * show the agent as working until that signal's own time runs out
   * (forSeconds at most). If the send fails, the refreshes start again and
   * the error is yours to handle.
   */
  reply<R>(send: () => Promise<R>): Promise<R>;
};

/**
 * Runs `job` with the working signal shown in `chatId`.
 *
 * Send the job's reply with `signal.reply(() => mo.send(...))`: the reply
 * ends the signal, and nothing is cleared twice. A job that ends without
 * replying, or throws, has its signal cleared in the `finally`.
 */
export async function withWorking<T>(
  mo: Pick<MoApi, "setWorking">,
  token: string,
  chatId: string,
  job: (signal: WorkingSignal) => Promise<T>,
  options: WorkingOptions = {},
): Promise<T> {
  const forSeconds = options.forSeconds ?? 120;
  let shown = false;
  let replied = false;
  /** No more refreshes: replying, finished, or refused for good. */
  let stopped = false;
  let refused = false;
  let inFlight: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  const set = async () => {
    if (stopped || refused) return;
    try {
      await mo.setWorking(token, chatId, { forSeconds });
      shown = true;
    } catch (error) {
      // Off on this mo, agents paused, not a member, too many calls: the
      // signal is not shown and the job goes on. A refusal that will not
      // change stops the timer; anything else is tried again at the next
      // refresh.
      if (error instanceof MoApiError && error.status < 500) {
        if (error.status !== 409 && error.status !== 429) refused = true;
        options.onRefused?.(error);
      }
    }
  };
  // Refresh at half the time, so one lost call never lets it lapse.
  const start = () => {
    stopped = false;
    timer = setInterval(
      () => {
        inFlight = inFlight.then(set);
      },
      (forSeconds * 1000) / 2,
    );
  };
  /** No new refresh starts, and every call already made has answered or failed. */
  const settle = async () => {
    clearInterval(timer);
    stopped = true;
    await inFlight;
  };
  await set();
  start();
  try {
    return await job({
      async reply(send) {
        await settle();
        try {
          const sent = await send();
          replied = true;
          return sent;
        } catch (error) {
          // Not replied: still working, so the signal is kept up.
          start();
          throw error;
        }
      },
    });
  } finally {
    // A refresh that arrived after the clear would show the agent as
    // working again, so it lands first.
    await settle();
    if (shown && !replied)
      await mo
        .setWorking(token, chatId, { working: false })
        .catch(() => undefined);
  }
}
