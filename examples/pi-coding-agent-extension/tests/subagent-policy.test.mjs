/**
 * Spawned-session policy.
 *
 * omp rebinds extension factories into every task/eval subagent and `/tan`
 * clone, and each rebound instance runs the whole lifecycle: its own
 * OpenViking session, profile, recall, capture and commit. Full participation
 * is the default that every harness visible to subagents uses (Claude Code
 * isolates them per session, opencode isolates per child session), so the
 * extension keeps parity unless the shared `skipSubagentSessions` knob says
 * otherwise.
 *
 * The one thing genuinely shared is the process-wide coexistence marker, which
 * is what the refcount below protects.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { lastSessionId, withExtension } from "./support/pi-harness.mjs";

const SUBAGENT = { kind: "sub", id: "0-Explore", name: "explore", depth: 1, parentId: "Main" };

test("a spawned session participates fully by default", async (t) => {
  await withExtension(t, async ({ statuses, turn, shutdown }) => {
    await turn("explore the repo");
    assert.equal(lastSessionId(statuses), "pi-host-A", "omp gives each subagent its own session id");
    assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__, "and its own marker claim");
    await shutdown();
  }, { agent: SUBAGENT });
});

test("skipSubagentSessions keeps a spawned session off OpenViking entirely", async (t) => {
  await withExtension(t, async ({ statuses, turn, tools, shutdown }) => {
    await turn("explore the repo");
    assert.equal(lastSessionId(statuses), "", "no OpenViking session is bound");
    assert.deepEqual(tools, [], "and no tool surface is registered");
    assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined, "nor is the probe published");
    await shutdown();
  }, { agent: SUBAGENT, env: { OPENVIKING_SKIP_SUBAGENT_SESSIONS: "true" } });
});

test("a skipped subagent settles once and reports why", async (t) => {
  await withExtension(t, async ({ turn, commands, ctx, notified, server, shutdown }) => {
    await turn("first");
    const requests = server.requests.length;
    await turn("second");
    await turn("third");
    assert.equal(server.requests.length, requests, "later prompts do not re-run startup or reach OpenViking");
    await commands.get("viking").handler("", ctx());
    assert.match(notified.at(-1)?.[0] ?? "", /skipSubagentSessions/);
    await shutdown();
  }, { agent: SUBAGENT, env: { OPENVIKING_SKIP_SUBAGENT_SESSIONS: "true" } });
});

test("skipSubagentSessions leaves the top-level session alone", async (t) => {
  await withExtension(t, async ({ statuses, turn, shutdown }) => {
    await turn("run the tests");
    assert.equal(lastSessionId(statuses), "pi-host-A");
    await shutdown();
  }, { env: { OPENVIKING_SKIP_SUBAGENT_SESSIONS: "true" } });
});

test("a subagent finishing does not clear the parent's coexistence marker", async (t) => {
  await withExtension(t, async (parent) => {
    await parent.turn("parent work");
    assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__, "the parent published the probe");

    // A second instance of the same extension directory, which is what a
    // subagent is: the module is imported once, the factory runs again. It
    // writes the same process-wide key, and its shutdown must not remove a
    // claim the parent still holds — with the probe gone, the experimental
    // context-management fork re-engages alongside OpenViking takeover.
    await withExtension(t, async (child) => {
      await child.turn("subagent work");
      await child.shutdown();
      assert.ok(globalThis.__OPENVIKING_PI_EXTENSION__, "the parent is still live");
    }, { agent: SUBAGENT });

    await parent.shutdown();
    assert.equal(globalThis.__OPENVIKING_PI_EXTENSION__, undefined, "the last instance clears it");
  });
});

test("a spawned session is bypass-evaluated against its own directory", async (t) => {
  // Bypass patterns match the session's cwd. A subagent working under a
  // bypassed path must stand down even when the parent's directory is not
  // bypassed — before the cwd was plumbed, both were judged by the host
  // process's cwd and the subagent kept talking to OpenViking.
  await withExtension(t, async ({ statuses, turn, ctx, handlers, shutdown }) => {
    await turn("explore the repo");
    assert.equal(lastSessionId(statuses), "pi-host-A", "the parent directory is not bypassed");

    // Same instance, but the next conversation reports the bypassed directory.
    statuses.length = 0;
    const vendorCtx = {
      ...ctx(),
      cwd: "/work/repo/vendor/generated",
      sessionManager: {
        getSessionId: () => "host-vendor",
        getBranch: () => [],
        getLeafId: () => "entry-1",
      },
    };
    await handlers.get("session_switch")({ type: "session_switch", reason: "new" }, vendorCtx);

    assert.equal(lastSessionId(statuses), "", "a bypassed directory must not bind an OpenViking session");
    await shutdown();
  }, { agent: SUBAGENT, env: { OPENVIKING_BYPASS_SESSION_PATTERNS: "**/vendor/**" } });
});

test("a /tan clone whose runtime cannot append entries keeps working under takeover", async (t) => {
  // omp binds factories into `/tan` clones without initializing their
  // runtime: appendEntry throws ExtensionRuntimeNotInitializedError there.
  await withExtension(t, async ({ session, statuses, turn, ctx, handlers, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Clone turn.", timestamp: 1 } },
    ];
    await turn("clone work");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    await handlers.get("session_before_shutdown")({ type: "session_before_shutdown" }, ctx());
    await shutdown();
    assert.equal(lastSessionId(statuses), "pi-host-A");
  }, {
    agent: { kind: "sub", id: "tan-1", name: "sub", depth: 0, parentId: "Main" },
    env: { OPENVIKING_TAKEOVER: "true" },
    appendEntry: () => { throw new Error("ExtensionRuntimeNotInitializedError"); },
  });
});

test("a session in another directory is filed under that directory's peer", async (t) => {
  // loadConfig pins the launch directory's workspace peer as `peerId`; a
  // session living elsewhere (a cross-project /resume, a subagent in another
  // repository) must not inherit it.
  const elsewhere = await mkdtemp(join(tmpdir(), "ov-peer-elsewhere-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await withExtension(t, async ({ session, server, turn, ctx, handlers, shutdown }) => {
    session.branch = [
      { id: "m1", type: "message", message: { role: "user", content: "Work in the other project.", timestamp: 1 } },
    ];
    await turn("other project");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    const peers = new Set(server.bodies.map((entry) => entry.headers["x-openviking-actor-peer"]).filter(Boolean));
    assert.ok(peers.size > 0, "the flow sends an actor peer");
    for (const peer of peers) {
      assert.ok(peer.toLowerCase().includes(basename(elsewhere).toLowerCase()), `${peer} is not the session directory's peer`);
    }
    await shutdown();
  }, { cwd: elsewhere, env: { OPENVIKING_PEER_SOURCE: "cwd" } });
});

test("a bypassed start still owns its session, so a re-emitted session_start elsewhere restarts", async (t) => {
  // A host that rebuilds its runtime per conversation re-emits session_start.
  // A bypassed start used to leave no owner, so the change of session went
  // unnoticed and the next conversation stayed bypassed until a restart.
  await withExtension(t, async ({ statuses, ctx, handlers, turn, shutdown }) => {
    const vendorCtx = { ...ctx(), cwd: "/work/repo/vendor/generated" };
    await handlers.get("session_start")({ type: "session_start" }, vendorCtx);
    await handlers.get("before_agent_start")({ type: "before_agent_start", prompt: "x", systemPrompt: "BASE" }, vendorCtx);
    assert.equal(lastSessionId(statuses), "", "the vendor directory is bypassed");

    const homeCtx = {
      ...ctx(),
      sessionManager: { ...ctx().sessionManager, getSessionId: () => "host-home" },
    };
    await handlers.get("session_start")({ type: "session_start", reason: "resume" }, homeCtx);
    await handlers.get("before_agent_start")({ type: "before_agent_start", prompt: "y", systemPrompt: "BASE" }, homeCtx);
    assert.equal(lastSessionId(statuses), "pi-host-home");
    await shutdown();
  }, { env: { OPENVIKING_BYPASS_SESSION_PATTERNS: "**/vendor/**" } });
});

test("takeover commits a session in another directory under that directory's peer", async (t) => {
  // Takeover's own commits used the launch directory's client, so the flow
  // wrote the session under one peer and takeover committed it under another.
  const elsewhere = await mkdtemp(join(tmpdir(), "ov-peer-takeover-"));
  t.after(() => rm(elsewhere, { recursive: true, force: true }));
  await withExtension(t, async ({ session, server, turn, ctx, handlers, commands, shutdown }) => {
    // More user turns than takeover keeps recent (3), so a boundary can advance.
    session.branch = Array.from({ length: 5 }, (_, i) => [
      { id: `u${i}`, type: "message", message: { role: "user", content: `Question ${i}.`, timestamp: 2 * i + 1 } },
      { id: `a${i}`, type: "message", message: { role: "assistant", content: [{ type: "text", text: `Answer ${i}.` }], timestamp: 2 * i + 2 } },
    ]).flat();
    await turn("other project");
    await handlers.get("turn_end")({ type: "turn_end" }, ctx());
    await commands.get("viking").handler("commit", ctx());
    const commits = server.bodies.filter((entry) => /\/commit$/.test(entry.path));
    assert.ok(commits.length > 0, JSON.stringify(server.requests));
    for (const commit of commits) {
      const peer = String(commit.headers["x-openviking-actor-peer"] || "");
      assert.ok(peer.toLowerCase().includes(basename(elsewhere).toLowerCase()), `${peer} is not the session directory's peer`);
    }
    await shutdown();
  }, { cwd: elsewhere, env: { OPENVIKING_PEER_SOURCE: "cwd", OPENVIKING_TAKEOVER: "true" } });
});
