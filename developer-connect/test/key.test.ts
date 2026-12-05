// Working with an API key: what is asked, what is saved, what is refused.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { joinProfile, Stop } from "../src/join.js";
import { safeCode } from "../src/mo-api.js";
import { KEY_PROFILE, parseKey, useKey } from "../src/key.js";
import { State } from "../src/state.js";

const ID = "3f0c1a52-8f0e-4d5e-9c53-0d6f3a2b1c4d";
const SECRET = "s3cr3t-s3cr3t-s3cr3t-s3cr3t-s3cr3t-s3cr3t-x";
const KEY = `mo_a_${ID}.${SECRET}`;

/** A mo that answers GET /v1/account as `answer` says. */
function mo(answer: () => { status: number; body: unknown } | "down") {
  const asked: { url: string; authorization: string | null }[] = [];
  const server = "http://127.0.0.1:9";
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    asked.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    const now = answer();
    if (now === "down") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(now.body), {
      status: now.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { asked, server, restore: () => (globalThis.fetch = real) };
}
const session = (
  connectionId: string,
  account = "11111111-1111-4111-8111-111111111111",
) => ({
  status: 200,
  body: {
    account: { id: account },
    credential: {
      id: ID,
      role: "agent",
      label: "Bob",
      // What mo says of a key made in the mo app.
      expiresAt: null,
      connectionId,
      keyType: "agent_key",
      renews: false,
    },
    renewal: null,
  },
});
const refusal = {
  status: 401,
  body: { error: { code: "invalid_token", message: "No.", nextAction: "" } },
};
function folder() {
  const directory = mkdtempSync(join(tmpdir(), "dc-key-"));
  return {
    directory,
    state: new State(directory),
    done: () => rmSync(directory, { recursive: true, force: true }),
  };
}

test("a key is told from other text, and a refusal to take one never repeats it", () => {
  assert.deepEqual(parseKey(`  ${KEY}\n`), { id: ID, secret: SECRET });
  for (const wrong of ["", "hunter2", `mo_n_${ID}.${SECRET}`, `mo_a_${ID}`])
    assert.throws(
      () => parseKey(wrong),
      (error: unknown) =>
        error instanceof Stop &&
        /not an agent API key/.test(error.message) &&
        (wrong.length < 4 || !error.message.includes(wrong)),
    );
});

test("the key is asked about once and its profile is saved with no secret; a key with no end date is taken as it is", async () => {
  const { state, directory, done } = folder();
  const fake = mo(() => session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"));
  try {
    const logged: string[] = [];
    const secret = await useKey(
      state,
      { key: KEY, server: fake.server },
      (event) => logged.push(event),
    );
    assert.equal(secret, SECRET);
    assert.deepEqual(fake.asked, [
      { url: `${fake.server}/v1/account`, authorization: `Bearer ${KEY}` },
    ]);
    const profile = state.profile(KEY_PROFILE)!;
    assert.deepEqual(
      {
        ...profile,
      },
      {
        name: "key",
        server: fake.server,
        // Never mo's own label: a fixed one.
        label: "API key",
        account_id: "11111111-1111-4111-8111-111111111111",
        connection_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        access_id: ID,
        access_secret: "",
        access_expires: null,
        renewal_id: "",
        renewal_secret: "",
        state: "active",
        reason: null,
        join_code: null,
      },
    );
    assert.equal(state.usesKey(KEY_PROFILE), true);
    assert.deepEqual(logged, []);
    state.close();
    assert.ok(!readFileSync(join(directory, "state.db")).includes(SECRET));
  } finally {
    fake.restore();
    done();
  }
});

test("refused, unreachable, or for another account: each says what to do and changes nothing", async () => {
  const { state, done } = folder();
  let answer: () => ReturnType<typeof session> | typeof refusal | "down" = () =>
    "down";
  const fake = mo(() => answer());
  const stops = async (pattern: RegExp) =>
    assert.rejects(
      useKey(state, { key: KEY, server: fake.server }),
      (error: unknown) =>
        error instanceof Stop &&
        pattern.test(error.message) &&
        !error.message.includes(SECRET),
    );
  try {
    // Never seen before, and mo is out of reach: nothing to start as.
    await stops(/mo did not answer, so the key could not be checked/);
    assert.equal(state.profile(KEY_PROFILE), undefined);
    answer = () => refusal;
    await stops(
      /mo refused the API key\. It was replaced, or the agent was removed/,
    );
    assert.equal(state.profile(KEY_PROFILE), undefined);
    answer = () => session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
    await useKey(state, { key: KEY, server: fake.server });
    // Known from an earlier start: out of reach is not a reason to stop.
    answer = () => "down";
    const logged: string[] = [];
    assert.equal(
      await useKey(state, { key: KEY, server: fake.server }, (event) =>
        logged.push(event),
      ),
      SECRET,
    );
    assert.deepEqual(logged, ["key_unchecked"]);
    // A key for a different account never takes this folder's work over.
    answer = () =>
      session(
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9",
        "22222222-2222-4222-8222-222222222222",
      );
    await stops(/this key is for a different one/);
    assert.equal(
      state.profile(KEY_PROFILE)!.account_id,
      "11111111-1111-4111-8111-111111111111",
    );
    assert.equal(
      state.profile(KEY_PROFILE)!.connection_id,
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
    );
    // Nor does another server.
    await assert.rejects(
      useKey(state, { key: KEY, server: "http://localhost:9" }),
      /holds work from http:\/\/127\.0\.0\.1:9/,
    );
  } finally {
    fake.restore();
    state.close();
    done();
  }
});

test("a replaced key is a new connection: work saved for the old one is cancelled and its positions start afresh; the same connection keeps everything", async () => {
  const { state, done } = folder();
  let connection = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const fake = mo(() => session(connection));
  const start = () => {
    const logged: [string, unknown][] = [];
    return useKey(state, { key: KEY, server: fake.server }, (event, fields) =>
      logged.push([event, fields?.cancelled]),
    ).then(() => logged);
  };
  try {
    await start();
    state.freezeUnit({
      id: "u1",
      profile: KEY_PROFILE,
      chat: "chat-a",
      membership: "m1",
      work: [
        {
          feedSeq: 7,
          messageSeq: 1,
          messageId: "id-one",
          reason: "new_message",
          previouslyDelivered: false,
          notForYourSide: false,
        },
      ],
      at: 1,
    });
    state.startChatRead(KEY_PROFILE, "chat-a");
    state.lookAgain(KEY_PROFILE, "chat-a", 5);
    // The same connection again (a restart): nothing is touched.
    assert.deepEqual(await start(), []);
    assert.equal(state.openUnits(KEY_PROFILE).length, 1);
    assert.ok(state.chatRead(KEY_PROFILE, "chat-a"));
    assert.equal(state.looksAgain(KEY_PROFILE).length, 1);
    // The person generated a new key: mo answers with another connection.
    connection = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    assert.deepEqual(await start(), [["key_replaced", 1]]);
    assert.equal(state.openUnits(KEY_PROFILE).length, 0);
    assert.equal(state.unit("u1")!.state, "cancelled");
    assert.equal(state.unit("u1")!.note, "key_replaced");
    assert.equal(state.chatRead(KEY_PROFILE, "chat-a"), undefined);
    assert.equal(state.looksAgain(KEY_PROFILE).length, 0);
    assert.equal(
      state.profile(KEY_PROFILE)!.connection_id,
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
    );
  } finally {
    fake.restore();
    state.close();
    done();
  }
});

test("a later look keeps the later of two times, and only the look that was made is cleared", () => {
  const { state, done } = folder();
  try {
    state.lookAgain("key", "chat-a", 100);
    state.lookAgain("key", "chat-a", 50);
    state.lookAgain("key", "chat-b", 70);
    assert.deepEqual(
      state.looksAgain("key").map((row) => ({ ...row })),
      [
        { chat_id: "chat-b", at: 70 },
        { chat_id: "chat-a", at: 100 },
      ],
    );
    // A look planned for 70 was made; meanwhile chat-a's moved to 100.
    state.looked("key", "chat-a", 70);
    state.looked("key", "chat-b", 70);
    assert.deepEqual(
      state.looksAgain("key").map((row) => ({ ...row })),
      [{ chat_id: "chat-a", at: 100 }],
    );
  } finally {
    state.close();
    done();
  }
});

test("review 1 and 2: only an agent's key is taken, and an answer that repeats the key is never repeated here", async () => {
  const { state, done } = folder();
  let answer: () => { status: number; body: unknown } = () => {
    const owner = session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
    return {
      ...owner,
      body: {
        ...owner.body,
        credential: { ...owner.body.credential, role: "owner" },
      },
    };
  };
  const fake = mo(() => answer());
  const reflects = (status: number) => () => ({
    status,
    body: { error: { code: KEY, message: KEY, nextAction: KEY } },
  });
  const stops = (pattern: RegExp) =>
    assert.rejects(
      useKey(state, { key: KEY, server: fake.server }),
      (error: unknown) =>
        error instanceof Stop &&
        pattern.test(error.message) &&
        !error.message.includes(SECRET),
    );
  try {
    await stops(/a person's own access to mo, not an agent's/);
    assert.equal(state.profile(KEY_PROFILE), undefined);
    // Busy (5xx, 429) is "no answer"; anything else is a status and no words.
    answer = reflects(503);
    await stops(/mo did not answer, so the key could not be checked/);
    answer = reflects(429);
    await stops(/mo did not answer/);
    answer = reflects(400);
    await stops(/status 400, error\)\. Nothing was started\./);
    assert.equal(state.profile(KEY_PROFILE), undefined);
    // Saved by an earlier start, the owner's credential still takes nothing over.
    answer = () => session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
    await useKey(state, { key: KEY, server: fake.server });
    answer = reflects(503);
    assert.equal(
      await useKey(state, { key: KEY, server: fake.server }),
      SECRET,
    );
  } finally {
    fake.restore();
    state.close();
    done();
  }
});

test("review 2: only a code that looks like one of mo's is ever logged or saved", () => {
  for (const code of ["not_a_member", "agents_paused", "error", "a1_b2"])
    assert.equal(safeCode(code), code);
  for (const code of [
    KEY,
    `Bearer ${KEY}`,
    SECRET,
    SECRET.toLowerCase().replace(/-/g, "_"),
    "Not_A_Code",
    "has space",
    "",
    undefined,
    42,
    "x".repeat(41),
  ])
    assert.equal(safeCode(code), "error");
});

test("review 3: a key has a folder to itself, both ways", async () => {
  const { state, done } = folder();
  const fake = mo(() => session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"));
  const joined = {
    name: "main",
    server: fake.server,
    label: "Developer connector",
    keys: {
      credential: { id: "a", secret: "b", label: "Developer connector" },
      renewalKey: { id: "c", secret: "d" },
    },
    joinCode: "code",
    routeToken: "route",
    signingSecret: "whsec_x",
  };
  try {
    state.createProfile(joined);
    await assert.rejects(
      useKey(state, { key: KEY, server: fake.server }),
      /An API key needs a folder to itself/,
    );
    assert.equal(fake.asked.length, 0, "refused before the key is sent");
    state.removeProfile("main");
    await useKey(state, { key: KEY, server: fake.server });
    await assert.rejects(
      joinProfile(state, {
        name: "main",
        server: () => fake.server,
        label: "Developer connector",
        joinCode: async () => assert.fail("no code is asked for"),
      }),
      /works with an API key, which has a folder to itself/,
    );
  } finally {
    fake.restore();
    state.close();
    done();
  }
});

test("recheck 1: a saved profile starts with mo out of reach only if mo once said this very key is an agent's", async () => {
  const { state, directory, done } = folder();
  let answer: () => { status: number; body: unknown } | "down" = () =>
    session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
  const fake = mo(() => answer());
  let open = state;
  try {
    await useKey(open, { key: KEY, server: fake.server });
    assert.equal(open.keyChecked(KEY_PROFILE, ID), true);
    assert.equal(open.keyChecked(KEY_PROFILE, "another-key-id"), false);
    open.close();
    // A folder as a version from before the role check left it: the
    // profile, and no record that mo was ever asked about the role.
    const raw = new DatabaseSync(join(directory, "state.db"));
    raw.exec("DELETE FROM key_checked");
    raw.close();
    open = new State(directory);
    for (const busy of ["down", { status: 503, body: {} }] as const) {
      answer = () => busy;
      await assert.rejects(
        useKey(open, { key: KEY, server: fake.server }),
        /mo did not answer, so the key could not be checked/,
      );
    }
    // Checked once with mo answering, it starts when mo is away again.
    answer = () => session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
    await useKey(open, { key: KEY, server: fake.server });
    answer = () => "down";
    assert.equal(await useKey(open, { key: KEY, server: fake.server }), SECRET);
  } finally {
    fake.restore();
    open.close();
    done();
  }
});

test("recheck 2: nothing of a successful answer is saved but ids and a date in their own form", async () => {
  const { state, directory, done } = folder();
  const good = session("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
  const withField = (change: Record<string, unknown>, account = {}) => ({
    status: 200,
    body: {
      ...good.body,
      account: { ...good.body.account, ...account },
      credential: { ...good.body.credential, ...change },
    },
  });
  let answer = () => withField({ label: `Bearer ${KEY}` });
  const fake = mo(() => answer());
  try {
    // The label hands the key back: taken, and the label saved is our own.
    await useKey(state, { key: KEY, server: fake.server });
    assert.equal(state.profile(KEY_PROFILE)!.label, "API key");
    state.removeProfile(KEY_PROFILE);
    for (const bad of [
      withField({ connectionId: KEY }),
      withField({ expiresAt: KEY }),
      withField({}, { id: KEY }),
    ]) {
      answer = () => bad;
      await assert.rejects(
        useKey(state, { key: KEY, server: fake.server }),
        (error: unknown) =>
          error instanceof Stop &&
          /not in the form expected/.test(error.message) &&
          !error.message.includes(SECRET),
      );
      assert.equal(state.profile(KEY_PROFILE), undefined);
    }
    // A date is saved as a date, however it was written.
    answer = () => withField({ expiresAt: "2126-01-02T03:04:05Z" });
    await useKey(state, { key: KEY, server: fake.server });
    assert.equal(
      state.profile(KEY_PROFILE)!.access_expires,
      "2126-01-02T03:04:05.000Z",
    );
    state.close();
    assert.ok(!readFileSync(join(directory, "state.db")).includes(SECRET));
  } finally {
    fake.restore();
    try {
      state.close();
    } catch {
      // Closed above.
    }
    done();
  }
});
