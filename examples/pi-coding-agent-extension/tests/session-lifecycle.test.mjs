/**
 * Session lifecycle under hosts that keep one extension runner across
 * conversations (omp's `/new`, `/resume`, `/fork`) and hosts that reset the
 * conversation in place (`/clear`).
 *
 * The failure these cover is silent: the extension memoizes `started` and the
 * OpenViking session id, so a new conversation was captured into the previous
 * one's memory stream, with the old boundary, watermark and recall ledger
 * leaking into it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ledgerKey } from "../lib/recall-ledger.mjs";
import { addedOf, lastSessionId, withExtension } from "./support/pi-harness.mjs";

test("a session switch rebinds the OpenViking session to the new conversation", async (t) => {
  await withExtension(t, async ({ handlers, session, statuses, turn, ctx, shutdown }) => {
    await turn("hello");
    assert.equal(lastSessionId(statuses), "pi-host-A");

    // omp mutates the same SessionManager in place and then emits
    // session_switch — no session_shutdown, no new session_start.
    session.id = "host-B";
    await handlers.get("session_switch")({ type: "session_switch", reason: "new" }, ctx());
    await turn("second conversation");

    assert.equal(lastSessionId(statuses), "pi-host-B", "the new conversation must not reuse the old OV session");
    await shutdown();
  });
});

test("the switch commits the conversation being left under its own id", async (t) => {
  await withExtension(t, async ({ handlers, session, turn, server, notified, ctx, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Conversation being left.", timestamp: 1 } },
    ];
    await turn("hello");
    server.bodies.length = 0;
    server.requests.length = 0;
    const before = notified.length;
    await handlers.get("session_before_switch")({ type: "session_before_switch", reason: "new" }, ctx());
    assert.equal(server.requests.length, 0, "the pre-event only records");

    session.id = "host-B";
    session.branch = [];
    await handlers.get("session_switch")({ type: "session_switch", reason: "new" }, ctx());
    assert.ok(
      server.bodies.some((entry) => entry.path.includes("pi-host-A") && entry.body.includes("Conversation being left.")),
      JSON.stringify(server.bodies),
    );
    assert.ok(server.requests.some((request) => /pi-host-A\/commit$/.test(request)), JSON.stringify(server.requests));
    assert.equal(notified.length, before, "a flush is silent unless it fails");
    await shutdown();
  });
});

test("a host that re-emits session_start with a new id resets through the safety net", async (t) => {
  await withExtension(t, async ({ handlers, session, statuses, turn, ctx, shutdown }) => {
    await turn("hello");
    assert.equal(lastSessionId(statuses), "pi-host-A");

    // pi's path: same runner torn down and rebuilt, so session_start arrives
    // again with a different id instead of a session_switch event.
    session.id = "host-C";
    await handlers.get("session_start")({ type: "session_start", reason: "new" }, ctx());
    await turn("after the switch");

    assert.equal(lastSessionId(statuses), "pi-host-C", "the stale session state must not survive the new id");
    await shutdown();
  });
});

test("session_start without an id change does not rebind", async (t) => {
  await withExtension(t, async ({ handlers, server, turn, statuses, ctx, shutdown }) => {
    await turn("hello");
    const initializes = server.initializes.length;
    await handlers.get("session_start")({ type: "session_start", reason: "reload" }, ctx());
    await turn("same session");
    assert.equal(lastSessionId(statuses), "pi-host-A");
    // The reload re-attempts the handshake (the session is toolless), but it
    // must not have re-run the OV session binding.
    assert.ok(server.initializes.length >= initializes);
    await shutdown();
  });
});

test("/clear moves the conversation to its own OpenViking session", async (t) => {
  await withExtension(t, async ({ session, statuses, turn, ctx, shutdown }) => {
    await turn("before the clear");
    assert.equal(lastSessionId(statuses), "pi-host-A");

    // `/clear` keeps the session id and the transcript, and appends a marker.
    // No session_clear here (older omp, or a lost event): the next prompt
    // still finds the marker the binding is not on.
    session.branch = [{ type: "reset_boundary", id: "1" }];
    await turn("after the clear");

    assert.equal(
      lastSessionId(statuses),
      "pi-host-A__1",
      "the cleared context must be captured into its own OV session",
    );
    await shutdown();
  });
});

test("a clear that predates the first observation keeps the cleared stream", async (t) => {
  await withExtension(t, async ({ session, statuses, turn, ctx, shutdown }) => {
    // The branch already carries a marker when the extension first looks: the
    // session was started against the post-clear branch. Bind to the marker's
    // suffix directly, so this stream stays separate from any pre-clear
    // conversation and survives a restart.
    session.branch = [{ type: "reset_boundary", id: "1" }];
    await turn("first turn");
    assert.equal(lastSessionId(statuses), "pi-host-A__1");

    // A later clear still counts.
    session.branch = [{ type: "reset_boundary", id: "1" }, { type: "reset_boundary", id: "2" }];
    await turn("after a real clear");
    assert.equal(lastSessionId(statuses), "pi-host-A__2");
    await shutdown();
  });
});

test("the same clear marker does not rebind on every turn", async (t) => {
  await withExtension(t, async ({ session, statuses, turn, ctx, shutdown }) => {
    session.branch = [{ type: "reset_boundary", id: "1" }];
    await turn("first");
    session.branch = [{ type: "reset_boundary", id: "1" }, { type: "reset_boundary", id: "2" }];
    await turn("cleared");
    assert.equal(lastSessionId(statuses), "pi-host-A__2");

    await turn("next turn");
    await turn("another turn");
    assert.equal(lastSessionId(statuses), "pi-host-A__2", "the marker is handled once, not per turn");
    await shutdown();
  });
});

test("/viking starts the session when session_start was never delivered", async (t) => {
  await withExtension(t, async ({ server, commands, ctx }) => {
    assert.equal(server.initializes.length, 0);
    await commands.get("viking").handler("", ctx());
    assert.ok(server.initializes.length > 0, "the command must run the startup chain itself");
    await commands.get("viking").handler("", ctx());
    assert.equal(server.initializes.length, 1, "start() is memoized");
  });
});

test("session_shutdown commits the final tail outside takeover", async (t) => {
  await withExtension(t, async ({ server, session, turn, ctx, handlers, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Final conversation turn.", timestamp: 1 } },
    ];
    await turn("last turn");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    server.requests.length = 0;
    await shutdown();
    assert.ok(
      server.requests.some((request) => /\/commit$/.test(request)),
      JSON.stringify(server.requests),
    );
  });
});

test("under takeover no session end commits through the flow", async (t) => {
  // Takeover's commits keep a recent tail on the server and record it in their
  // boundary; a flow commit (`keep_recent_count: 0`) would archive that tail
  // behind takeover's back. Session ends capture, they do not commit.
  await withExtension(t, async ({ server, session, turn, ctx, handlers, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Takeover conversation turn.", timestamp: 1 } },
    ];
    await turn("takeover turn");
    server.bodies.length = 0;
    server.requests.length = 0;

    await handlers.get("session_before_shutdown")({ type: "session_before_shutdown" }, ctx());
    assert.ok(
      server.bodies.some((entry) => /\/messages(?:\/batch)?$/.test(entry.path) && entry.body.includes("Takeover conversation turn.")),
      "the pre-close hook still captures the tail",
    );
    await shutdown();
    assert.ok(!server.requests.some((request) => /\/commit$/.test(request)), JSON.stringify(server.requests));
  }, { env: { OPENVIKING_TAKEOVER: "true" } });
});

test("omp's session_clear event commits the outgoing conversation and rebinds immediately", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, statuses, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Old conversation turn.", timestamp: 1 } },
    ];
    await turn("old conversation");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    server.requests.length = 0;

    session.branch = [...session.branch, { id: "1", type: "reset_boundary" }];
    await handlers.get("session_clear")({ type: "session_clear" }, ctx());
    assert.ok(
      server.requests.some((request) => /\/commit$/.test(request)),
      JSON.stringify(server.requests),
    );

    await turn("after the clear");
    assert.equal(lastSessionId(statuses), "pi-host-A__1");
    await shutdown();
  });
});

test("omp's session_clear commits the outgoing tail before the reset marker", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Outgoing tail before clear.", timestamp: 1 } },
    ];
    // Start the session without syncing this turn: the clear must capture the
    // unflushed tail while it still belongs to the outgoing conversation.
    await turn("old conversation");
    session.branch = [...session.branch, { id: "1", type: "reset_boundary" }];
    server.bodies.length = 0;
    await handlers.get("session_clear")({ type: "session_clear" }, ctx());
    assert.ok(
      server.bodies.some((entry) => /\/messages(?:\/batch)?$/.test(entry.path) && entry.body.includes("Outgoing tail before clear.")),
      JSON.stringify(server.bodies),
    );
    await shutdown();
  });
});

test("omp's branch commits the old session once session_branch lands, then binds the new one", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, statuses, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Branching conversation.", timestamp: 1 } },
    ];
    await turn("old conversation");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    server.requests.length = 0;

    await handlers.get("session_before_branch")({ type: "session_before_branch", reason: "branch" }, ctx());
    assert.ok(
      !server.requests.some((request) => /\/commit$/.test(request)),
      "the pre-event can still be cancelled, so it must not commit",
    );

    session.id = "host-B";
    session.header = { parentSession: "old.jsonl" };
    await handlers.get("session_branch")({ type: "session_branch", reason: "branch" }, ctx());
    const commits = server.requests.filter((request) => /\/commit$/.test(request));
    assert.equal(commits.length, 1, JSON.stringify(server.requests));
    assert.match(commits[0], /pi-host-A/, "the old session is the one committed");

    await turn("new branch turn");
    assert.equal(lastSessionId(statuses), "pi-host-B");
    await shutdown();
  });
});

test("a cancelled switch commits nothing and keeps the session", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, statuses, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Conversation that stays.", timestamp: 1 } },
    ];
    await turn("first");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    server.requests.length = 0;

    // Another handler vetoes: no session_switch follows.
    await handlers.get("session_before_switch")({ type: "session_before_switch", reason: "new" }, ctx());
    await turn("still here");
    // A later completed event must not commit the stale snapshot either.
    await handlers.get("session_tree")({ type: "session_tree" }, ctx());

    assert.ok(!server.requests.some((request) => /\/commit$/.test(request)), JSON.stringify(server.requests));
    assert.equal(lastSessionId(statuses), "pi-host-A");
    await shutdown();
  });
});

test("tree navigation across a /clear marker commits the branch left and rebinds", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, statuses, shutdown }) => {
    session.branch = [
      { id: "m0", type: "message", message: { role: "user", content: "Before clear.", timestamp: 1 } },
      { id: "1", type: "reset_boundary" },
      { id: "m1", type: "message", message: { role: "user", content: "After clear.", timestamp: 2 } },
    ];
    await turn("post-clear");
    assert.equal(lastSessionId(statuses), "pi-host-A__1");
    server.requests.length = 0;

    await handlers.get("session_before_tree")({ type: "session_before_tree" }, ctx());
    session.branch = [
      { id: "m0", type: "message", message: { role: "user", content: "Before clear.", timestamp: 1 } },
    ];
    await handlers.get("session_tree")({ type: "session_tree" }, ctx());
    assert.ok(server.requests.some((request) => /__1\/commit$/.test(request)), JSON.stringify(server.requests));
    await turn("pre-clear");
    assert.equal(lastSessionId(statuses), "pi-host-A");
    await shutdown();
  });
});

test("tree navigation inside one stream commits nothing", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, statuses, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "First idea.", timestamp: 1 } },
      { id: "m2", type: "message", message: { role: "user", content: "Second idea.", timestamp: 2 } },
    ];
    await turn("tree");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    server.requests.length = 0;

    await handlers.get("session_before_tree")({ type: "session_before_tree" }, ctx());
    session.branch = session.branch.slice(0, 1);
    await handlers.get("session_tree")({ type: "session_tree" }, ctx());
    assert.ok(!server.requests.some((request) => /\/commit$/.test(request)), JSON.stringify(server.requests));
    assert.equal(lastSessionId(statuses), "pi-host-A");
    await shutdown();
  });
});

test("omp's session_before_shutdown flushes and commits before the short shutdown handler", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Final conversation turn.", timestamp: 1 } },
    ];
    await turn("last turn");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    server.requests.length = 0;

    await handlers.get("session_before_shutdown")({ type: "session_before_shutdown" }, ctx());
    assert.ok(
      server.requests.some((request) => /\/commit$/.test(request)),
      JSON.stringify(server.requests),
    );
    await shutdown();
  });
});

test("a turn captured before the clear is not captured again after it", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, statuses, shutdown }) => {
    // The old conversation is captured normally before `/clear` happens.
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Remember the first conversation before clearing it.", timestamp: 1 } },
      { id: "m2", type: "message", message: { role: "assistant", content: "The first conversation has useful details that must remain in its original session.", timestamp: 2 } },
      { id: "m3", type: "message", message: { role: "user", content: "Remember the second exchange before clearing it.", timestamp: 3 } },
      { id: "m4", type: "message", message: { role: "assistant", content: "The second exchange must not be copied into the conversation created after clearing.", timestamp: 4 } },
    ];
    await turn("old conversation");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());

    // `/clear` keeps the branch — the host only appends a marker — so the
    // capture watermark must resume *after* the marker. Resetting it to zero
    // re-sends the cleared prefix into the session that follows and extracts
    // the same memories twice.
    session.branch = [...session.branch, { id: "b1", type: "reset_boundary" }];
    await turn("after the clear");

    // The turn that follows the clear lands after the marker.
    session.branch = [
      ...session.branch,
      { id: "m5", type: "message", message: { role: "user", content: "This is the first exchange after clearing the conversation.", timestamp: 5 } },
      { id: "m6", type: "message", message: { role: "assistant", content: "Only this exchange belongs to the new conversation after the reset boundary.", timestamp: 6 } },
    ];
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());

    // Exactly this turn's two payloads. Without the marker-aware decode the
    // four entries before the clear would be re-sent as well.
    assert.equal(addedOf(statuses), 2, JSON.stringify(statuses));

    // And the conversation being left is archived, not abandoned: nothing would
    // otherwise commit the tail of a session the next one replaces.
    assert.ok(
      server.requests.some((request) => /\/commit$/.test(request)),
      JSON.stringify(server.requests),
    );
    await shutdown();
  });
});

test("a branch starts capturing after the parent's copied entries", async (t) => {
  await withExtension(t, async ({ session, turn, ctx, handlers, server, statuses, shutdown }) => {
    const parent = [
      { id: "m1", type: "message", message: { role: "user", content: "Parent question already captured.", timestamp: 1 } },
      { id: "m2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Parent answer already captured." }], timestamp: 2 } },
    ];
    session.branch = [...parent];
    await turn("parent");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());

    await handlers.get("session_before_branch")({ type: "session_before_branch", reason: "btw" }, ctx());
    // omp copies the parent's entries with their ids, and `/btw` adds the
    // promoted exchange before session_branch.
    session.id = "host-F";
    session.header = { parentSession: "/sessions/parent.jsonl" };
    session.branch = [
      ...parent,
      { id: "b1", type: "message", message: { role: "user", content: "Promoted side question.", timestamp: 3 } },
    ];
    await handlers.get("session_branch")({ type: "session_branch", reason: "btw" }, ctx());
    assert.ok(
      session.branch.some((entry) => entry.customType === "ov-fork" && entry.data?.lastEntryId === "m2"),
      JSON.stringify(session.branch),
    );

    server.bodies.length = 0;
    await turn("fork turn");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    const sent = server.bodies.filter((entry) => entry.path.includes("pi-host-F")).map((entry) => entry.body).join("\n");
    assert.ok(sent.includes("Promoted side question."), sent);
    assert.ok(!sent.includes("Parent question already captured."), "the parent's turns must not be captured twice");
    assert.equal(lastSessionId(statuses), "pi-host-F");
    await shutdown();
  });
});

test("a /clear while the session is still starting lands in the cleared stream", async (t) => {
  await withExtension(t, async ({ session, server, statuses, ctx, handlers, turn, shutdown }) => {
    let release;
    server.gate.rest = new Promise((resolve) => { release = resolve; });
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Before the early clear.", timestamp: 1 } },
    ];
    // Startup reads the branch, then waits on the server.
    await handlers.get("session_start")({ type: "session_start" }, ctx());
    session.branch = [...session.branch, { id: "9", type: "reset_boundary" }];
    const cleared = handlers.get("session_clear")({ type: "session_clear" }, ctx());
    release();
    server.gate.rest = null;
    await cleared;
    await turn("after the early clear");
    assert.equal(lastSessionId(statuses), "pi-host-A__9");
    await shutdown();
  });
});

test("a session_start for another id while the first start is in flight binds the new id", async (t) => {
  await withExtension(t, async ({ session, server, statuses, ctx, handlers, turn, shutdown }) => {
    let release;
    server.gate.rest = new Promise((resolve) => { release = resolve; });
    await handlers.get("session_start")({ type: "session_start" }, ctx());
    // pi rebuilt its runtime for another conversation before the first
    // startup chain heard back from the server.
    session.id = "host-C";
    await handlers.get("session_start")({ type: "session_start", reason: "new" }, ctx());
    release();
    server.gate.rest = null;
    await turn("after the early switch");
    assert.equal(lastSessionId(statuses), "pi-host-C");
    await shutdown();
  });
});

test("a switch while the session is still starting waits for the start, then rebinds", async (t) => {
  await withExtension(t, async ({ session, server, statuses, ctx, handlers, turn, shutdown }) => {
    let release;
    server.gate.rest = new Promise((resolve) => { release = resolve; });
    await handlers.get("session_start")({ type: "session_start" }, ctx());
    const leaving = handlers.get("session_before_switch")({ type: "session_before_switch", reason: "new" }, ctx());
    release();
    server.gate.rest = null;
    await leaving;
    session.id = "host-B";
    await handlers.get("session_switch")({ type: "session_switch", reason: "new" }, ctx());
    statuses.length = 0;
    await turn("in the new conversation");
    assert.equal(lastSessionId(statuses), "pi-host-B");
    await shutdown();
  });
});

test("the recall ledger stays the host session's across a /clear", async (t) => {
  const ledgerDir = await mkdtemp(join(tmpdir(), "ov-ledger-"));
  t.after(() => rm(ledgerDir, { recursive: true, force: true }));
  const block = "<openviking-context>earlier recall</openviking-context>";
  await writeFile(join(ledgerDir, "host-A.json"), JSON.stringify({
    version: 1,
    entries: [{ key: ledgerKey("m2", "asked after the clear"), block }],
  }));
  await withExtension(t, async ({ session, ctx, handlers, turn, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "before", timestamp: 1 } },
      { id: "r1", type: "reset_boundary" },
      { id: "m2", type: "message", message: { role: "user", content: "asked after the clear", timestamp: 2 } },
      { id: "m3", type: "message", message: { role: "user", content: "newest", timestamp: 3 } },
    ];
    await turn("newest");
    const messages = [
      { role: "user", content: "asked after the clear", timestamp: 2 },
      { role: "user", content: "newest", timestamp: 3 },
    ];
    const result = await handlers.get("context")({ type: "context", messages }, ctx());
    const first = (result?.messages ?? messages)[0];
    assert.match(JSON.stringify(first.content), /earlier recall/);
    await shutdown();
  }, { env: { OPENVIKING_RECALL_LEDGER_DIR: ledgerDir } });
});

test("a /clear marker id is normalized before it becomes part of a session id", async (t) => {
  await withExtension(t, async ({ session, server, ctx, handlers, turn, shutdown }) => {
    session.branch = [
      { id: "x:1/2", type: "reset_boundary" },
      { id: "m1", type: "message", message: { role: "user", content: "after an odd marker", timestamp: 1 } },
    ];
    await turn("after an odd marker");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    assert.ok(
      server.requests.some((request) => request.includes("/sessions/pi-host-A__x-1-2/")),
      JSON.stringify(server.requests),
    );
    await shutdown();
  });
});
