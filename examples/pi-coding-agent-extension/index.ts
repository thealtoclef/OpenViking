/**
 * Pi OpenViking Extension
 *
 * Integrates pi with an OpenViking context database for persistent,
 * cross-session memory. pi's callbacks build a payload and run it through the
 * shared flow (`shared/flow/`, host description in `host.mjs`): capture, commit,
 * recall and the session opening are decided there. What only pi has stays
 * here: compaction takeover, the MCP tool bridge, sealing and the placement of
 * recalled context in each provider request.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCaptureEnabled } from "./shared/capture-utils.mjs";
import { createLogger } from "./shared/debug-log.mjs";
import { runStage, type Outcome } from "./shared/flow/index.mjs";
import { EXTENSION_VERSION, loadConfig, buildBridgeProxyConfig, type OVConfig } from "./config.js";
import { OVClient } from "./client.js";
import piHost, { ovSessionIdFor } from "./host.mjs";
import { RecallManager } from "./recall.js";
import { RecallLedger } from "./lib/recall-ledger.mjs";
import { isBypassed } from "./shared/session-model.mjs";
import { guardVikingUriToolCall, noticeVikingUriToolResult } from "./lib/uri-guard-adapter.mjs";
import { appendSystemPrompt } from "./lib/system-prompt.mjs";
import { resolveContextMessageIds } from "./lib/context-message-ids.mjs";
import { isSubagent } from "./lib/host-adapter.mjs";
import { latestResetBoundary } from "./lib/reset-boundary.mjs";
import type { TakeoverMessage } from "./lib/takeover-core.mjs";
import { createMcpBridge, DEFAULT_HANDSHAKE_BUDGET_MS } from "./lib/mcp-bridge.mjs";
import { registerMcpTools } from "./tools.js";
import { createTakeoverManager } from "./takeover.js";
import { HANDLER_BUDGET_MS, estimatePayloadTokens, type SyncBranchResult } from "./lib/takeover-core.mjs";
import { createSealHandlers, createSealPost } from "./lib/seal-adapter.mjs";
import { featureStatus, healthVersion } from "./shared/server-features.mjs";

/** This extension's directory, published for the experimental fork's probe. */
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));

/** The turns a capture decoded, for takeover's token estimate. */
interface Probe {
  turns?: Array<{ payload?: unknown }>;
}

const host = {
  ...piHost,
  decode(input: any) {
    const decoded = piHost.decode(input);
    if (input.payload?.probe) input.payload.probe.turns = decoded.turns;
    return decoded;
  },
};

export default async function (pi: ExtensionAPI) {
  // --- Load config ---
  const cwd = process.cwd();
  const config = loadConfig(cwd);
  if (!config.enabled) return;
  // Shared key (`shared/config-schema.mjs`), already honoured by opencode: the
  // MCP tool surface is off, while recall, sync and takeover carry on.
  const mcpEnabled = (config as any).mcpEnabled !== false;

  // What the flow is run with. Takeover owns the commits and the context after
  // a compaction when it is on (a 0 threshold turns the server's auto-commit off); without tools the session-history note would
  // name a tool the model does not have.
  const asFlowCfg = (base: OVConfig) => ({
    ...base,
    // Modes are the launch configuration's, so one process never mixes them.
    takeoverEnabled: config.takeoverEnabled,
    ...(config.takeoverEnabled
      ? { resumeArchiveInject: false, commitTokenThreshold: 0, commitIdleSeconds: 0 }
      : {}),
    ...(mcpEnabled ? {} : { sessionHistoryPointer: false }),
  });
  const flowCfg = asFlowCfg(config);

  /**
   * The flow configuration for a session's own directory.
   *
   * `loadConfig` resolves the workspace peer from the directory it is given
   * and pins it as `peerId`, which the flow then treats as explicit. Loaded
   * once for the launch directory, it would file every session under that
   * peer — including an omp `/resume` of another project's session, a session
   * whose cwd moved, or a subagent working in another repository. Identity and
   * workspace overrides therefore follow the session's directory; the
   * extension-level modes (takeover, tools) stay the launch configuration's.
   */
  const flowCfgByDir = new Map<string, ReturnType<typeof asFlowCfg>>([[cwd, flowCfg]]);
  const flowCfgFor = (dir: string) => {
    let cfg = flowCfgByDir.get(dir);
    if (!cfg) {
      try {
        cfg = asFlowCfg(loadConfig(dir));
      } catch (error) {
        logger.logError("config", error);
        cfg = flowCfg;
      }
      flowCfgByDir.set(dir, cfg);
    }
    return cfg;
  };

  // Installed as an extension rather than a package, so pi does not scan
  // skills/ on its own. The skills teach the MCP tools, so they follow them.
  // omp never emits this event; it reads a plugin's or configured root's
  // skills/ directly (see the README's omp install notes).
  if (mcpEnabled) {
    pi.on("resources_discover", async () => ({ skillPaths: [join(EXTENSION_DIR, "skills")] }));
  }

  // --- Initialize modules ---
  const client = new OVClient(config);
  /**
   * The REST client for a session's own directory: the same endpoint, key and
   * peer the flow writes that session with. Takeover's commits, archive reads
   * and backlog drain go through it, so a session filed under another
   * directory's peer (or server) is committed there too, not under the
   * launch directory's.
   */
  const clientByDir = new Map<string, OVClient>([[cwd, client]]);
  const clientFor = (dir: string): OVClient => {
    let dirClient = clientByDir.get(dir);
    if (!dirClient) {
      const dirCfg = flowCfgFor(dir);
      dirClient = dirCfg === flowCfg ? client : new OVClient(dirCfg);
      clientByDir.set(dir, dirClient);
    }
    return dirClient;
  };
  // The ledger keeps request prefixes byte-stable for provider prompt caches
  // (#4137); it is per pi session and opened once the id is known.
  const recall = new RecallManager(config.recallLedger ? new RecallLedger() : null);
  const logger = createLogger("pi", {
    debug: Boolean(config.debugLogPath),
    debugLogPath: config.debugLogPath,
  });

  // Session state
  let bypassed = false;
  /** Why this session stands down, for `/viking`; set together with `bypassed`. */
  let bypassReason = "";
  let piSessionId = "";
  let ovSessionId: string | null = null;
  let opening = "";
  let pendingPrompt: string | null = null;
  let toolsReady = false;
  let toolsRegistered = false;
  let closed = false;
  const marker = { dir: EXTENSION_DIR };
  const toolNames: string[] = [];
  let toolFailureNotified = false;
  let compactedInRun = false;
  let startReason = "";
  let started = false;
  let startPromise: Promise<void> | null = null;
  /**
   * Bumped whenever the instance drops its conversation. A start chain still
   * in flight from before the bump belongs to a conversation that is gone, so
   * it must not settle `started`, `opening` or the owner over the next one.
   */
  let startEpoch = 0;
  let watermark = 0;
  let dropped = 0;
  /** Host session this instance's state belongs to, from the moment a start begins; null when unbound. */
  let sessionOwnerId: string | null = null;
  /**
   * Session-id suffix for the post-`/clear` conversation: the id of the newest
   * `reset_boundary` on the active branch, "" before any clear. While the
   * instance is bound this always equals that marker, which is what
   * `followClearMarker` checks.
   */
  let clearGeneration = "";

  /**
   * The host-side id of the stream the instance is bound to: the host session,
   * plus the newest `/clear` marker after one. Both the flow (which derives
   * `pi-<id>` from it) and the status line use this one spelling. The suffix
   * is normalized the way `deriveHarnessSessionId` normalizes its suffix, so a
   * marker id cannot put a `:` or `/` into a session id or a state file name.
   */
  const streamId = (): string =>
    clearGeneration ? `${piSessionId}__${clearGeneration.replace(/[^A-Za-z0-9._-]/g, "-")}` : piSessionId;
  /**
   * The directory this instance currently answers for.
   *
   * `process.cwd()` is the host process's, which is the parent's even while a
   * subagent runs in a worktree or another directory. Peer identity derives
   * from the repository's git origin, which a worktree shares, but workspace
   * overrides and bypass patterns are path-based and must see the session's own
   * directory.
   */
  let hostCwd = process.cwd();
  /**
   * omp re-invokes the factory for every subagent, so several instances can
   * exist in one process. The experimental fork's coexistence probe is owned
   * by the directory and removed only when its last instance shuts down.
   */
  const markerHost = globalThis as unknown as {
    __OPENVIKING_PI_EXTENSION__?: { dir: string };
    __OPENVIKING_PI_INSTANCE_COUNTS__?: Map<string, number>;
  };
  const instanceCounts = (markerHost.__OPENVIKING_PI_INSTANCE_COUNTS__ ??= new Map<string, number>());
  let markerClaimed = false;

  /**
   * Drop the conversation this instance was tracking.
   *
   * Order matters: the flow state is selected by the composite session id, so
   * clearing the generation is enough to give the next conversation its own
   * cursor, lock and pending queue; the takeover state is persisted zeroed so
   * a later restore cannot revive the old conversation's boundary.
   */
  const resetSessionState = (reason: string, persistTakeover = true): void => {
    started = false;
    startEpoch++;
    startPromise = null;
    bypassed = false;
    bypassReason = "";
    opening = "";
    compactedInRun = false;
    pendingPrompt = null;
    startReason = "";
    watermark = 0;
    dropped = 0;
    recall.reset();
    takeover.resetSession(reason, { persist: persistTakeover });
    sessionOwnerId = null;
    piSessionId = "";
    ovSessionId = null;
    clearGeneration = "";
  };

  /**
   * Settle the conversation being left behind. The outgoing conversation is
   * still the active one in this instance, so its id, ledger and takeover
   * state are used; a failure is logged and never blocks a switch or quit.
   *
   * Outside takeover this is the flow's session end: capture the tail, then
   * commit with `keep_recent_count: 0`. Under takeover the flow never commits —
   * takeover's own commits keep a recent tail on the server and track it in
   * their boundary, and a flow commit would archive that tail behind
   * takeover's back — so only the capture runs, and takeover persists its
   * state.
   */
  const flushCurrent = async (
    ctx: any,
    event: string,
    branch = branchOf(ctx),
    { persistTakeover = true, cwd: flushCwd = "" }: { persistTakeover?: boolean; cwd?: string } = {},
  ): Promise<void> => {
    if (!started || bypassed || closed || !ovSessionId) return;
    const extra = flushCwd ? { cwd: flushCwd } : {};
    try {
      if (config.takeoverEnabled) {
        if (isCaptureEnabled(config)) await capture(branch, ctx, extra);
        if (persistTakeover) await takeover.shutdown();
      } else {
        await run(ctx, event, { branch, ...extra });
      }
    } catch (error) {
      logger.logError("session_flush", error);
    }
  };

  /**
   * The conversation a cancellable pre-event is about to leave.
   *
   * omp's `session_before_switch`, `session_before_branch` and
   * `session_before_tree` can still be cancelled after every handler ran
   * (another extension's veto, Escape during the tree summary, a refused
   * resume). Committing there would close a conversation that carries on, so
   * the pre-event only records what is being left — the branch, the stream it
   * belongs to and its directory — and the completed event commits it. A
   * snapshot nobody completed is dropped at the next prompt.
   */
  interface Outgoing {
    event: string;
    branch: any[];
    generation: string;
    cwd: string;
  }
  let outgoing: Outgoing | null = null;

  const holdOutgoing = (ctx: any, event: string): void => {
    outgoing = started && !bypassed && !closed && ovSessionId
      ? { event, branch: branchOf(ctx), generation: clearGeneration, cwd: hostCwd }
      : null;
  };

  /**
   * Commit a held conversation; the instance must still be bound to it.
   * Returns the snapshot so a fork can tell inherited entries from new ones.
   */
  const flushOutgoing = async (ctx: any): Promise<Outgoing | null> => {
    const held = outgoing;
    outgoing = null;
    if (!held || held.generation !== clearGeneration) return null;
    // Takeover state was persisted at the pre-event, onto the branch it
    // describes; appending now would land on the conversation just entered.
    await flushCurrent(ctx, held.event, held.branch, { persistTakeover: false, cwd: held.cwd });
    return held;
  };

  /**
   * Mark where a forked conversation's own turns begin.
   *
   * `/branch`, `/fork` and `/btw` copy the parent's entries into the new
   * session with their ids, and the parent's OpenViking session has already
   * captured and committed them. Without a cursor the new session would send
   * the whole copied prefix again and extract the same memories twice. The
   * newest entry that was on the parent's branch is recorded as an `ov-fork`
   * entry, which `branchCursor` reads as the starting cursor — durably, so a
   * restart before the first capture still starts there. Entries the host adds
   * after the copy (a promoted `/btw` exchange) are this session's own and are
   * captured.
   */
  const markForkStart = (ctx: any, parent: Outgoing | null): void => {
    if (!parent || !started || bypassed || closed || !ovSessionId) return;
    const inherited = new Set(parent.branch.map((entry) => entry?.id).filter((id) => typeof id === "string"));
    const branch = branchOf(ctx);
    let lastEntryId = "";
    for (const entry of branch) {
      if (typeof entry?.id === "string" && inherited.has(entry.id)) lastEntryId = entry.id;
    }
    if (!lastEntryId) return;
    try {
      pi.appendEntry("ov-fork", { sessionId: ovSessionId, lastEntryId });
    } catch (error) {
      logger.logError("fork_cursor", error);
    }
  };

  const branchOf = (ctx: any): any[] =>
    typeof ctx?.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : [];

  /**
   * Run one flow stage for the conversation this instance is bound to.
   *
   * `extra.cwd` pins the directory, for a commit of a conversation that was
   * left for one in another directory; otherwise the session's live directory
   * is read and remembered.
   */
  const run = (ctx: any, event: string, extra: Record<string, unknown> = {}, outcome: Outcome = {}) => {
    if (typeof extra.cwd !== "string" || !extra.cwd) {
      const nextCwd = String(ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? "").trim();
      if (nextCwd) hostCwd = nextCwd;
    }
    return runStage(
      host,
      event,
      {
        sessionId: streamId() || ctx?.sessionManager?.getSessionId?.(),
        cwd: hostCwd,
        ...extra,
      },
      { cfg: flowCfgFor(typeof extra.cwd === "string" && extra.cwd ? extra.cwd : hostCwd), outcome },
    );
  };

  /** Capture the branch through the flow, as takeover reads the result. */
  const capture = async (
    branch: any[],
    ctx: any = null,
    extra: Record<string, unknown> = {},
  ): Promise<SyncBranchResult> => {
    const probe: Probe = {};
    const outcome: Outcome = {};
    await run(ctx, "turn_end", { branch, probe, ...extra }, outcome);
    const turns = probe.turns ?? [];
    const result = outcome.capture;
    if (!probe.turns) return { added: 0, tokens: 0, allDelivered: false, queued: 0, permanentFailures: 0 };
    const held = result?.held ?? 0;
    const accepted = result ? turns.length - held : turns.length;
    if (held === 0) watermark = branch.length;
    dropped += result?.failed ?? 0;
    let tokens = 0;
    for (const turn of turns.slice(0, accepted)) tokens += estimatePayloadTokens(turn.payload);
    return {
      added: result ? result.sent + result.queued : 0,
      tokens,
      allDelivered: !result || (result.queued === 0 && result.failed === 0 && held === 0),
      queued: result?.queued ?? 0,
      permanentFailures: result?.failed ?? 0,
    };
  };

  const takeover = createTakeoverManager({
    pi, client: () => clientFor(hostCwd), config,
    capture: { syncBranch: (branch) => capture(branch), watermark: () => watermark, dropped: () => dropped },
    sessionId: () => ovSessionId,
    log: (message: string) => logger.log("takeover", message),
  });

  // Re-read credentials before connecting or invoking a tool.
  const bridge = mcpEnabled
    ? createMcpBridge({
      readConfig: () => buildBridgeProxyConfig(loadConfig(hostCwd)),
      // No "memory" in the name: every plugin identity is moving to plain
      // `openviking`, and a new identifier starts out on the new spelling.
      clientInfo: { name: "openviking-pi", version: EXTENSION_VERSION },
    })
    : null;

  // Plugin-side sealing (`sealSecrets`). Whether the server supports it is read
  // from its own /health on the first hook that needs it, and again while it
  // cannot seal. When sealing
  // cannot be done the traffic is stopped. A bypassed directory does not touch
  // OpenViking at all, sealing included.
  const seal = (config as any).sealSecrets === true && !isBypassed(config, { cwd })
    ? createSealHandlers({
      post: createSealPost((path, init, options) => client.fetchJSON(path, init, options)),
      enrollToolSecrets: (config as any).enrollToolSecrets === true,
      check: async () => featureStatus(
        "privacy_seal",
        await healthVersion((path, init, options) => client.fetchJSON(path, init, options)),
      ),
      ownToolNames: () => toolNames,
      tell: tellUser,
    })
    : null;

  /**
   * Take a finished handshake: register what the server listed, or report the
   * failure once.
   *
   * The tool list is never refreshed later in the session. pi has no
   * `unregisterTool`, and adding or removing a tool mid-session rewrites the
   * system prompt's tool section, which invalidates the provider's cached
   * prefix. A server that gained or lost a tool takes effect in the next pi
   * session.
   */
  const adoptBridgeTools = (
    ctx: any,
    state: { connected: boolean; error: string | null },
  ): void => {
    if (!bridge || closed || toolsRegistered) return;
    if (state.connected) {
      toolNames.push(...registerMcpTools(pi, bridge));
      toolsRegistered = true;
      toolsReady = toolNames.length > 0;
      logger.log("mcp_tools", { registered: toolNames.length });
      return;
    }
    // A dead, unauthorized or MCP-less server costs the session its tools and
    // nothing else, so it is said once and not repeated every turn.
    if (toolFailureNotified) return;
    toolFailureNotified = true;
    if (config.logLevel === "silent") return;
    ctx?.ui?.notify?.(
      `OpenViking: no tools this session — ${state.error || "handshake failed"}${rootKeyHint(state.error)}`,
      "warning",
    );
  };

  /** The `/viking` line about the tool surface: a count, or the last failure. */
  const toolsStatusLine = (): string => {
    if (!bridge) return "tools: disabled by mcpEnabled";
    if (toolNames.length) return `tools: ${toolNames.length}`;
    const error = bridge.state.error;
    if (!error) return "tools: none (handshake not finished)";
    return `tools: none — ${error}${rootKeyHint(error)}`;
  };

  // ================================================================
  // Event Handlers
  // ================================================================

  const start = async (ctx: any): Promise<void> => {
    if (started || closed) return;
    if (startPromise) return startPromise;

    const epoch = startEpoch;
    const stale = () => closed || epoch !== startEpoch;
    const promise: Promise<void> = (async () => {
      // Answer for this session's own directory from here on. Read before the
      // bypass check, which is path-based.
      hostCwd = String(ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? "").trim() || process.cwd();
      // Claimed up front and on every path, bypasses included, so a host that
      // re-emits session_start for another conversation — even mid-start — is
      // noticed and the instance restarts on it.
      sessionOwnerId = String(ctx?.sessionManager?.getSessionId?.() ?? "") || null;

      // A spawned session is excluded when the shared knob asks for it (default
      // false, matching every harness that can see subagents). Returning before
      // any state is bound keeps the subagent off the OpenViking session list
      // and, more importantly, stops it publishing the coexistence marker the
      // parent owns.
      // Settled as a bypass, so every handler stands down and later prompts
      // do not re-run this startup chain.
      if (config.skipSubagentSessions && isSubagent(ctx)) {
        logger.log("subagent", { skipped: true });
        bypassed = true;
        bypassReason = "skipped in subagent sessions (skipSubagentSessions)";
        started = true;
        return;
      }

      // Bypass check
      // Judged by the directory's own configuration: its workspace can carry
      // bypass patterns the launch directory's does not.
      if (isBypassed(flowCfgFor(hostCwd), { cwd: hostCwd })) {
        bypassed = true;
        bypassReason = "bypassed in this directory";
        started = true;
        return;
      }

      // What the experimental fork probes to stand down: this extension owns
      // the OpenViking session, with or without tools.
      if (!markerClaimed) {
        markerClaimed = true;
        markerHost.__OPENVIKING_PI_EXTENSION__ = marker;
        instanceCounts.set(EXTENSION_DIR, (instanceCounts.get(EXTENSION_DIR) ?? 0) + 1);
      }

      // Discover tools alongside the session opening; failure leaves the rest working.
      const handshake = bridge ? bridge.connect(DEFAULT_HANDSHAKE_BUDGET_MS) : null;

      piSessionId = ctx.sessionManager.getSessionId();
      const branch = branchOf(ctx);
      // `/clear` keeps the host session id, so carry its durable marker into
      // the OpenViking id. This keeps a cleared conversation in its own stream
      // after a restart or resume, where no session_clear event arrives.
      clearGeneration = latestResetBoundary(branch).id || "";
      ovSessionId = ovSessionIdFor(streamId());
      // Keyed by the host session, not the stream: ledger keys are entry ids,
      // which stay unique across a `/clear`, and ledgers on disk predate the
      // composite stream id.
      recall.openLedger(piSessionId);

      if (config.takeoverEnabled) takeover.restore(branch);
      const output = await run(ctx, "session_start", {
        branch,
        reason: startReason,
        forked: Boolean(ctx.sessionManager.getHeader?.()?.parentSession),
      });
      if (stale()) return;
      opening = output.context || "";

      // Join the handshake and publish whatever the server listed (also needed
      // for pi -c continuations, which never fire session_start).
      if (handshake) adoptBridgeTools(ctx, await handshake);
      if (stale()) return;
      updateStatus(ctx, 0, ovSessionId, config, takeover.state, toolsReady);

      started = true;
      if (config.logLevel === "info") {
        ctx.ui.notify(`OpenViking session ${ovSessionId}`, "info");
      }
    })().finally(() => {
      // A reset may already have handed the slot to the next conversation's chain.
      if (startPromise === promise) startPromise = null;
    });
    startPromise = promise;
    return promise;
  };

  /**
   * Persist takeover state onto the branch being left. Local and idempotent,
   * so it is safe in a pre-event that may still be cancelled.
   */
  /**
   * Wait for a start still in flight. A transition handled mid-start would
   * otherwise read a half-bound instance: nothing to commit for the
   * conversation being left, and a second chain racing the first.
   */
  const joinStart = async (): Promise<void> => {
    if (startPromise) await startPromise.catch(() => {});
  };

  const persistTakeoverForLeave = async (): Promise<void> => {
    if (!config.takeoverEnabled || !started || bypassed || closed) return;
    try {
      await takeover.shutdown();
    } catch (error) {
      logger.logError("takeover_persist", error);
    }
  };

  // --- session_before_switch --- / --- session_switch ---
  //
  // omp's `/new`, `/resume` and whole-session `/fork` move to another
  // conversation on the same extension runner, mutating the SessionManager in
  // place. The pre-event only records the conversation being left (it can
  // still be cancelled); session_switch commits it under its own id, then
  // rebinds. Without the rebind the new conversation is captured into the old
  // OpenViking session and the old one's boundary, watermark and ledger leak
  // into it. pi emits neither event: it rebuilds its runtime and re-emits
  // session_start, handled by the safety net there.
  pi.on("session_before_switch", async (_event, ctx) => {
    await joinStart();
    holdOutgoing(ctx, "session_before_switch");
    await persistTakeoverForLeave();
  });

  pi.on("session_switch", async (event, ctx) => {
    await joinStart();
    const parent = await flushOutgoing(ctx);
    resetSessionState("switch", false);
    startReason = stringField(event, "reason");
    await start(ctx);
    // A whole-session `/fork` copies the parent's file; `/new` and `/resume`
    // inherit nothing.
    if (startReason === "fork") markForkStart(ctx, parent);
  });

  // --- session_before_branch --- / --- session_branch ---
  //
  // omp's `/branch`, `/fork <entry>` and `/btw` move the live session onto a
  // new session file with a new id. Same split as a switch: record at the
  // pre-event, commit the old session and bind the new one once the branch
  // exists, before its first turn.
  pi.on("session_before_branch", async (_event, ctx) => {
    await joinStart();
    holdOutgoing(ctx, "session_before_branch");
    await persistTakeoverForLeave();
  });

  pi.on("session_branch", async (event, ctx) => {
    await joinStart();
    const parent = await flushOutgoing(ctx);
    resetSessionState("branch", false);
    startReason = stringField(event, "reason");
    await start(ctx);
    markForkStart(ctx, parent);
  });

  // --- session_before_tree --- / --- session_tree ---
  //
  // `/tree` stays in the same session file and keeps entry ids, so ordinary
  // navigation keeps the current OpenViking stream and commits nothing. Only a
  // move onto the other side of a `/clear` marker changes the stream the
  // active branch belongs to: then the branch being left is committed into its
  // own stream and the instance rebinds to the destination's. Takeover state
  // is not persisted here, because an entry appended now would land on the
  // destination branch and be restored as its state.
  pi.on("session_before_tree", async (_event, ctx) => {
    await joinStart();
    holdOutgoing(ctx, "session_before_tree");
  });

  pi.on("session_tree", async (_event, ctx) => {
    await joinStart();
    const nextGeneration = latestResetBoundary(branchOf(ctx)).id || "";
    if (nextGeneration === clearGeneration) {
      outgoing = null;
      return;
    }
    await flushOutgoing(ctx);
    resetSessionState("tree", false);
    // start() binds to the destination's marker.
    await start(ctx);
  });

  /**
   * Move to the stream of the newest `/clear` marker, when the instance is
   * bound to an older one.
   *
   * `/clear` keeps the session id and the transcript and appends a
   * `reset_boundary`. The conversation before the new marker is committed into
   * the stream it belongs to — the slice before the marker, because decode
   * starts after the newest marker and would otherwise drop the outgoing tail —
   * and the next start binds to `<session>__<marker>`. A no-op while unbound
   * (start() derives the generation itself) or already on the newest marker.
   */
  const followClearMarker = async (ctx: any): Promise<void> => {
    if (!started || bypassed || closed || !ovSessionId) return;
    const branch = branchOf(ctx);
    const boundary = latestResetBoundary(branch);
    const generation = boundary.id || "";
    if (generation === clearGeneration) return;
    if (boundary.index >= 0) await flushCurrent(ctx, "session_clear", branch.slice(0, boundary.index));
    // The next start binds to the new marker's stream.
    resetSessionState("clear");
  };

  // --- session_clear ---
  //
  // omp emits this after an in-place `/clear` appended its marker, while the
  // conversation being cleared is still this instance's. A start still in
  // flight (a `/clear` right after launch) is joined first, so the commit and
  // the rebind see the binding it produces.
  pi.on("session_clear", async (_event, ctx) => {
    await joinStart();
    await followClearMarker(ctx);
  });

  // --- session_start ---
  pi.on("session_start", async (event, ctx) => {
    // A host that rebuilds its runtime per conversation re-emits this event
    // instead of session_switch. A changed id means the state in flight belongs
    // to a conversation that is no longer current, so drop it before starting.
    const sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? "");
    if (sessionOwnerId && sessionId && sessionOwnerId !== sessionId) {
      resetSessionState("session_start", false);
    }
    startReason = stringField(event, "reason");
    // Fire-and-forget: blocking session_start on the session opening delays
    // every pi startup. start() is memoized via startPromise, so
    // before_agent_start awaits the same in-flight chain before the first
    // provider request — the first turn still gets profile + recall.
    void start(ctx).catch((error) => {
      logger.logError("session_start", error);
    });
  });

  // --- before_agent_start ---
  pi.on("before_agent_start", async (event, ctx) => {
    const deadline = Date.now() + HANDLER_BUDGET_MS;
    // Read before awaiting, because this is what separates the retry below
    // from the attempt start() makes: on the turn that runs the startup chain
    // this is false, and from the next turn on it is true. Testing `started`
    // after the await would be true on turn one as well, and the retry would
    // fire a second handshake in the same turn — a real one, since the bridge
    // clears its in-flight promise as soon as a failed attempt settles.
    const wasStarted = started;
    // From here on the note rides in this run's system prompt.
    compactedInRun = false;
    // A transition held by a pre-event that never completed was cancelled.
    outgoing = null;

    // Safety net for a `/clear` no session_clear reported: omp builds before
    // the event, or a handler that failed. Idempotent after session_clear.
    await followClearMarker(ctx);

    // session_start doesn't fire for pi -c continuations.
    await start(ctx);

    // Retry the handshake when the session is live but toolless — a server
    // started after pi, or a credential fixed mid-session. `bridge` is null
    // exactly when `mcpEnabled` is false; a bypassed directory never gets
    // here. `connect()` re-handshakes only after a failure; after a success it
    // hands back the state it already has.
    if (bridge && wasStarted && started && !bypassed && !closed && !toolsRegistered) {
      adoptBridgeTools(ctx, await bridge.connect(DEFAULT_HANDSHAKE_BUDGET_MS));
      updateStatus(ctx, 0, ovSessionId, config, takeover.state, toolsReady);
    }

    if (!started || bypassed || closed) return;

    // A summary that finished since the last turn — or in the last `pi -p`
    // process — trims this prompt's request already.
    if (config.takeoverEnabled) {
      await takeover.resumePending(() => branchOf(ctx), { deadline });
    }

    // Recalled in the context hook: pi renders the user message before it, so
    // recall latency does not delay the message appearing. omp's `revive`
    // wake has an empty prompt and no user work.
    pendingPrompt = event.messageType === "custom" || stringField(event, "reason") === "revive" ? null : event.prompt;
    // An idle custom message has no user query and must not reuse fresh
    // recall from the previous run on that run's last user message.
    recall.invalidate();

    // pi rebuilds the system prompt each turn, so the opening (profile, and
    // after a compaction or resume the session-history note) is added every turn.
    const parts: string[] = [];
    if (opening) parts.push(opening);
    // Generated from what actually registered, so it can never name a tool the
    // server does not have.
    if (toolNames.length) {
      parts.push(`OpenViking tools (use these for viking:// URIs): ${toolNames.join(", ")}.`);
    }
    const additions = parts.join("\n\n");
    if (!additions) return;

    return {
      systemPrompt: appendSystemPrompt(event.systemPrompt, additions),
    };
  });

  // --- sealing: input, and the session text and note of each run ---
  // After the handler above, so the session text follows the profile block.
  if (seal) {
    pi.on("input", async (event, ctx) => seal.onInput(event, ctx));
    pi.on("before_agent_start", async (event, _ctx) => seal.onBeforeAgentStart(event));
  }

  // --- context ---
  pi.on("context", async (event, ctx) => {
    if (!started || bypassed) return;

    // Recall stays synchronous with the provider request so the current prompt
    // still receives current-query memory; later requests of the run reuse it.
    if (pendingPrompt !== null) {
      const prompt = pendingPrompt;
      pendingPrompt = null;
      const output = await run(ctx, "context", { prompt });
      recall.setBlock(output.context || null);
    }

    // The entry IDs let the recall ledger replay an injected block onto the
    // historical message it was sent with, keeping the provider prompt-prefix
    // cache stable. The mapping differs per host (projected context on pi, raw
    // branch on omp), so it lives in one helper.
    const sessionManager = ctx.sessionManager;
    const messageIds = resolveContextMessageIds(event.messages, sessionManager);

    // Takeover's boundary is a branch entry id; it maps it onto these messages
    // through pi's context projection of the branch.
    const afterTakeover = config.takeoverEnabled
      ? takeover.transformContext(event.messages as TakeoverMessage[], branchOf(ctx))
      : event.messages;
    const messages = recall.injectRecall(
      afterTakeover,
      (message) => messageIds.get(message) ?? null,
    );
    // A compaction inside a run keeps that run's system prompt, so the rest of
    // the run gets the session-history note right after the summary.
    const note = compactedInRun ? historyNote(opening) : "";
    if (note) {
      const at = messages.findIndex((message: any) => message?.role === "compactionSummary") + 1;
      messages.splice(at, 0, { role: "user", content: [{ type: "text", text: note }], timestamp: Date.now() });
    }
    return { messages };
  });

  // --- tool_call ---
  // The URI guard first, so it judges what the model wrote; then sealing puts
  // the real values in for the references, in place.
  pi.on("tool_call", async (event, ctx) => {
    const decision = guardVikingUriToolCall(event, piSessionId || ctx?.sessionManager?.getSessionId?.() || "");
    if (!decision) return;
    return decision;
  });
  if (seal) pi.on("tool_call", async (event, _ctx) => seal.onToolCall(event));

  // --- tool_result ---
  // Sealing first, so the notice below is added to the sealed result and is
  // kept even when the result had to be withheld.
  if (seal) pi.on("tool_result", async (event, _ctx) => seal.onToolResult(event));
  pi.on("tool_result", async (event, _ctx) => {
    const notice = noticeVikingUriToolResult(event);
    if (!notice) return;
    return notice;
  });

  // --- turn_end ---
  pi.on("turn_end", async (_event, ctx) => {
    if (!started || bypassed || closed || !isCaptureEnabled(config)) return;

    // The host's 30s cap covers this whole handler, capture included.
    const deadline = Date.now() + HANDLER_BUDGET_MS;
    const result = await capture(branchOf(ctx), ctx);
    logger.log("turn_end", { added: result.added, tokens: result.tokens });
    if ((result.permanentFailures ?? 0) > 0) takeover.recordCaptureGap();
    // The branch is what the boundary is frozen against and re-confirmed on, so
    // takeover needs it, not just the token delta.
    await takeover.onTurnSynced(result.tokens, () => branchOf(ctx), { deadline });
    updateStatus(ctx, result.added, ovSessionId, config, takeover.state, toolsReady);
  });

  // --- session_before_compact ---
  pi.on("session_before_compact", async (event, ctx) => {
    if (!started || bypassed || !isCaptureEnabled(config)) return;

    if (config.takeoverEnabled) {
      const deadline = Date.now() + HANDLER_BUDGET_MS;
      const prep = (event as any)?.preparation ?? {};
      // Native compaction syncs the latest branch, archives all captured
      // history and reuses pi's own firstKeptEntryId, so hand it the branch.
      return await takeover.handleBeforeCompact({
        firstKeptEntryId: prep.firstKeptEntryId,
        tokensBefore: prep.tokensBefore ?? 0,
        signal: (event as any)?.signal,
      }, () => branchOf(ctx), { deadline });
    }

    await run(ctx, "session_before_compact", { branch: branchOf(ctx) });
    // Return nothing → pi proceeds with default compaction
  });

  pi.on("session_compact", async (_event, ctx) => {
    if (!started || bypassed || closed) return;
    compactedInRun = true;
    const output = await run(ctx, "session_compact", { branch: branchOf(ctx) });
    if (output.context) opening = output.context;
  });

  // --- session_before_shutdown ---
  // omp's `session_shutdown` handler gets only 2 seconds; this pre-close hook
  // runs while the session is intact and gets the normal budget, so the final
  // turns are committed here. Forced closes skip it and fall back to the
  // bounded commit in session_shutdown below.
  pi.on("session_before_shutdown", async (_event, ctx) => {
    if (!started || bypassed || closed || !ovSessionId) return;
    await flushCurrent(ctx, "session_before_shutdown");
  });

  // --- session_shutdown ---
  pi.on("session_shutdown", async (_event, ctx) => {
    closed = true;
    // Drop this instance's claim on the probe. The last live instance for this
    // directory removes it — comparing by directory, not by object identity,
    // because a second instance may have published its own marker since (a
    // subagent did), and refusing to clear another instance's marker would
    // leave a stale one behind after every instance is gone.
    if (markerClaimed) {
      markerClaimed = false;
      const remaining = (instanceCounts.get(EXTENSION_DIR) ?? 1) - 1;
      if (remaining > 0) {
        instanceCounts.set(EXTENSION_DIR, remaining);
      } else {
        instanceCounts.delete(EXTENSION_DIR);
        if (markerHost.__OPENVIKING_PI_EXTENSION__?.dir === EXTENSION_DIR) {
          delete markerHost.__OPENVIKING_PI_EXTENSION__;
        }
      }
    }
    // Release MCP requests without holding up the final commit.
    if (bridge) {
      try {
        await bridge.close();
      } catch (error) {
        logger.logError("session_shutdown", error);
      }
    }

    if (!ovSessionId || bypassed) return;

    // Under takeover every turn was captured at turn_end and takeover owns the
    // commits, so only its state is persisted. Otherwise the flow archives the
    // conversation; what misses the short budget is queued for the next start.
    if (config.takeoverEnabled) {
      await takeover.shutdown();
    } else {
      await run(ctx, "session_shutdown", { branch: branchOf(ctx) });
    }
  });

  // --- agent_end ---
  pi.on("agent_end", async (_event, _ctx) => {
    recall.invalidate();
  });

  // ================================================================
  // Commands
  // ================================================================

  pi.registerCommand("viking", {
    description: "OpenViking status and manual operations. Use 'commit' to force a sync.",
    handler: async (args, ctx) => {
      // A host can install the extension into a session that is already
      // running, so `session_start` was delivered before this extension
      // existed and will not arrive again. Starting here is what makes
      // `/viking` usable on that install; start() is memoized.
      await start(ctx);
      if (!started || bypassed) {
        ctx.ui.notify(`OpenViking: ${bypassed ? bypassReason || "bypassed" : "not started"}`, "warning");
        return;
      }

      if (args?.trim() === "commit") {
        if (config.takeoverEnabled) {
          // Manual commit freezes and confirms the boundary against the current
          // branch, exactly like the automatic path.
          const ok = await takeover.commitAndAdvance(() => branchOf(ctx));
          if (ok) {
            ctx.ui.notify("OpenViking: committed successfully", "info");
          } else if (takeover.state.pendingArchive) {
            ctx.ui.notify(
              "OpenViking: committed; the context is trimmed once the archive summary is ready",
              "info",
            );
          } else {
            // Say why: a bare "commit failed" left users with nothing to act on.
            const reason = takeover.lastFailure;
            logger.log("commit", { ok: false, manual: true, reason: reason || "unknown" });
            if (reason.startsWith("nothing")) {
              // Not an error: the server already holds this history.
              ctx.ui.notify(`OpenViking: ${reason}`, "warning");
            } else {
              ctx.ui.notify(`OpenViking: commit failed${reason ? ` — ${reason}` : ""}`, "error");
            }
          }
          return;
        }
        const outcome: Outcome = {};
        await run(ctx, "viking_commit", { branch: branchOf(ctx) }, outcome);
        if (outcome.committed) {
          ctx.ui.notify("OpenViking: committed successfully", "info");
        } else {
          ctx.ui.notify(
            "OpenViking: nothing new to commit, or the commit is queued until the server answers",
            "warning",
          );
        }
        return;
      }

      // Status
      const sid = ovSessionId ?? "none";
      const t = takeover.state;
      const takeoverInfo = config.takeoverEnabled
        ? ` | takeover: ${t.coveredUserTurns}/${t.lastSeenUserTurns} turns archived, ~${t.pendingTokens} tokens pending`
        : "";
      ctx.ui.notify(
        `OpenViking: session ${sid.slice(0, 12)}...${takeoverInfo} | ${toolsStatusLine()}`,
        "info",
      );
    },
  });
}

// ================================================================
// Helper Functions
// ================================================================

/** Read an optional string field from an opaque host event payload. */
function stringField(value: unknown, key: string): string {
  if (!value || typeof value !== "object" || !(key in value)) return "";
  const field = value[key];
  return typeof field === "string" ? field : "";
}

/** The session-history note at the end of an opening, without the profile block before it. */
function historyNote(opening: string): string {
  const end = opening.lastIndexOf("</openviking-context>");
  return (end < 0 ? opening : opening.slice(end + "</openviking-context>".length)).trim();
}

/**
 * Reach the user when sealing stops something. A notification in the TUI,
 * stderr in print and JSON modes, where pi's notifications do nothing.
 */
function tellUser(ctx: any, message: string): void {
  if (ctx?.hasUI) {
    ctx.ui.notify(message, "error");
    return;
  }
  process.stderr.write(`${message}\n`);
}

/**
 * The extra line for a failed handshake that a root key explains.
 *
 * A root key authenticates fine and is then refused on `/mcp`, so the HTTP
 * status is the only clue, and without this the operator sees a 403 with no
 * way to act on it.
 */
function rootKeyHint(error: string | null): string {
  return error && /\b403\b/.test(error)
    ? "\nA root key cannot reach /mcp — use a user or admin key."
    : "";
}

function updateStatus(
  ctx: any,
  added: number,
  sessionId: string | null,
  config: OVConfig,
  takeoverState?: { pendingTokens?: number; coveredUserTurns?: number },
  toolsReady?: boolean,
): void {
  const setter = ctx?.ui?.setStatus;
  if (typeof setter !== "function") return;
  const threshold = config.takeoverEnabled
    ? config.takeoverTokenThreshold
    : config.commitTokenThreshold;
  const pending = config.takeoverEnabled && takeoverState
    ? ` · ctx ${takeoverState.coveredUserTurns ?? 0} · ~${takeoverState.pendingTokens ?? 0}/${threshold}`
    : ` · ✎ ${threshold}`;
  // Only worth a segment when tools were expected and are missing;
  // `mcpEnabled: false` asked for that and is not a fault.
  const tools = (config as any).mcpEnabled !== false && !toolsReady ? " · tools ✗" : "";
  const status = `OV${tools} · ↩${added}${pending} · ${sessionId ? sessionId.slice(0, 12) : "none"}`;
  try {
    setter("openviking", status);
  } catch {
    // Best effort; pi API shape may vary across fast-moving versions.
  }
}
