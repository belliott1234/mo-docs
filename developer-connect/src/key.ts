// Working with an agent API key: the one setting is the key itself, in the
// environment (MO_API_KEY). There is no join, no renewal and no saved
// secret. The key is asked about once at each start, and what mo says about
// it (which account, which connection) is saved so that work begun before a
// restart goes on. Lose the folder and nothing about the connection is
// lost: start again with the key.
import { randomBytes } from "node:crypto";
import { Stop, whsec } from "./join.js";
import { MoApi, MoApiError, accessToken, safeCode } from "./mo-api.js";
import type { State } from "./state.js";

/** The profile an API key works under. One key, one folder. */
export const KEY_PROFILE = "key";
export const DEFAULT_SERVER = "https://app.getonmo.com";

const SHAPE =
  /^mo_a_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{20,})$/;

/** The key's two halves, or a Stop that never repeats the key. */
export function parseKey(value: string) {
  const match = SHAPE.exec(value.trim());
  if (!match)
    throw new Stop(
      "MO_API_KEY is not an agent API key. Copy it again in the mo app: Agents, your agent, API key, Copy key. It starts with mo_a_.",
    );
  return { id: match[1]!, secret: match[2]! };
}

/**
 * Asks mo about the key and saves the profile it works under. Returns the
 * secret half for the worker, which keeps it in memory only.
 *
 * mo not answering is not a refusal: with a profile saved by an earlier
 * start the connector starts anyway and keeps trying; with none, there is
 * nothing to start as, and the command says so.
 */
export async function useKey(
  state: State,
  input: { key: string; server: string },
  log: (event: string, fields?: Record<string, unknown>) => void = () => {},
) {
  const key = parseKey(input.key);
  const api = new MoApi(input.server);
  const saved = state.profile(KEY_PROFILE);
  // A key has a folder to itself: `run` stops when the key is refused, and
  // must not be kept up, or taken down, by some other connection's worker.
  if (state.profiles().some((profile) => !state.usesKey(profile.name)))
    throw new Stop(
      "This folder already holds a joined connection. An API key needs a folder to itself: use another one (--dir) for the key.",
    );
  if (saved && saved.server !== api.server)
    throw new Stop(
      `This folder holds work from ${saved.server}. Use another folder (--dir) for ${api.server}.`,
    );
  let session;
  try {
    session = await api.account(accessToken(key));
  } catch (error) {
    if (error instanceof MoApiError && error.status === 401)
      throw new Stop(
        "mo refused the API key. It was replaced, or the agent was removed. Copy the current key in the mo app (Agents, your agent, API key) and set MO_API_KEY to it.",
      );
    const busy =
      !(error instanceof MoApiError) ||
      error.status >= 500 ||
      error.status === 429;
    if (!busy)
      // In these words only: an answer's own may repeat what was sent.
      throw new Stop(
        `mo did not take the request that checks the key (status ${(error as MoApiError).status}, ${safeCode((error as MoApiError).code)}). Nothing was started.`,
      );
    if (
      saved?.state === "active" &&
      saved.access_id === key.id &&
      state.keyChecked(KEY_PROFILE, key.id)
    ) {
      // mo said at an earlier start that this very key is an agent's, and
      // now it is only out of reach. A profile saved without that record
      // (by a version from before the check) must be checked first.
      log("key_unchecked", { profile: KEY_PROFILE });
      return key.secret;
    }
    throw new Stop(
      "mo did not answer, so the key could not be checked. Run the same command again.",
    );
  }
  // Only an agent's key. A person's own credential has the same shape, and
  // with it the connector would read that person's chats and answer as
  // them. Checked on every start, before anything is saved or started.
  if (session.credential.role !== "agent")
    throw new Stop(
      "This key is a person's own access to mo, not an agent's. Nothing was started and nothing was saved. Use the agent's API key from the mo app: Agents, your agent, API key, Copy key.",
    );
  if (saved?.account_id && saved.account_id !== session.account.id)
    throw new Stop(
      "This folder holds the work of another mo account, and this key is for a different one. Nothing was changed. Use another folder (--dir) for this key.",
    );
  // What is saved or logged from the answer is checked for its form, and
  // nothing else of it is kept: an answer can carry anything, the key
  // included (the label, for one, which is fixed here instead).
  const ends = session.credential.expiresAt;
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    !uuid.test(String(session.account.id)) ||
    !uuid.test(String(session.credential.connectionId)) ||
    !(ends === null || (typeof ends === "string" && !isNaN(Date.parse(ends))))
  )
    throw new Stop(
      "mo's answer about the key was not in the form expected. Nothing was started and nothing was saved.",
    );
  const expires = ends === null ? null : new Date(ends).toISOString();
  if (ends !== null && Date.parse(ends) - Date.now() < 365 * 86_400_000)
    // Not an API key from the mo app: this connector cannot renew it.
    log("key_ends", { profile: KEY_PROFILE, expiresAt: expires });
  const cancelled = state.saveKeyProfile({
    name: KEY_PROFILE,
    server: api.server,
    label: "API key",
    accountId: session.account.id,
    connectionId: session.credential.connectionId,
    accessId: key.id,
    accessExpires: expires,
    routeToken: randomBytes(24).toString("base64url"),
    signingSecret: whsec(),
  });
  if (cancelled !== null)
    // The key was replaced. mo does not carry the old key's unfinished work
    // over to the new one, so what was open here could not be finished.
    log("key_replaced", { profile: KEY_PROFILE, cancelled });
  return key.secret;
}
