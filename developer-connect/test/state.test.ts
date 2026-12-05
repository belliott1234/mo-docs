// The saved-work lookup the open line uses (State.unitHeld).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { State } from "../src/state.js";

test("unitHeld: the message's own id decides; a unit saved without one is unknown; other messages are not held", () => {
  const directory = mkdtempSync(join(tmpdir(), "dc-state-"));
  const state = new State(directory);
  try {
    const item = {
      reason: "new_message",
      previouslyDelivered: false,
      notForYourSide: false,
    };
    state.freezeUnit({
      id: "u1",
      profile: "main",
      chat: "chat-a",
      membership: "m1",
      work: [{ feedSeq: 7, messageSeq: 1, messageId: "id-one", ...item }],
      at: 1,
    });
    // Saved by a version from before the id was kept.
    state.freezeUnit({
      id: "u2",
      profile: "main",
      chat: "chat-b",
      membership: "m2",
      work: [{ feedSeq: 9, messageSeq: 4, ...item }],
      at: 2,
    });
    const held = (chat: string, feedSeq: number, id: string, seq: number) =>
      state.unitHeld("main", chat, feedSeq, { id, seq });
    assert.equal(held("chat-a", 7, "id-one", 1), "held");
    // Both numbers given again to a different message (after a restore).
    assert.equal(held("chat-a", 7, "id-two", 1), "no");
    // Another number, another chat, another profile.
    assert.equal(held("chat-a", 8, "id-one", 1), "no");
    assert.equal(held("chat-b", 7, "id-one", 1), "no");
    assert.equal(
      state.unitHeld("other", "chat-a", 7, { id: "id-one", seq: 1 }),
      "no",
    );
    // No id saved: the same numbers cannot be told apart here.
    assert.equal(held("chat-b", 9, "id-any", 4), "unknown");
    assert.equal(held("chat-b", 9, "id-any", 5), "no");
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
