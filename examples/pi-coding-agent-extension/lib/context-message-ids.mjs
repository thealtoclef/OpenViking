import { latestResetBoundary } from "./reset-boundary.mjs";

function readUserMessage(value) {
  if (!value || typeof value !== "object" || value.role !== "user" || !("content" in value)) return null;
  return value;
}

/**
 * What a user message is matched on: its timestamp and its text.
 *
 * Runs over every user message in the branch and the context on every
 * provider request, so it never serializes attachment payloads: a non-text
 * block contributes its type and size only. A pasted image would otherwise be
 * re-stringified, megabytes of base64, before each request.
 */
function messageKey(message) {
  const content = message.content;
  let body;
  if (typeof content === "string") {
    body = content;
  } else if (Array.isArray(content)) {
    body = content.map((block) => {
      if (block?.type === "text") return `t:${block.text ?? ""}`;
      const data = block?.data ?? block?.source?.data ?? "";
      return `${block?.type ?? "?"}:${typeof data === "string" ? data.length : 0}`;
    }).join("\u0000");
  } else {
    body = String(content);
  }
  return `${typeof message.timestamp === "number" ? message.timestamp : ""}:${body}`;
}

function userEntryIds(entries) {
  return entries
    .filter((entry) => entry?.type === "message" && readUserMessage(entry.message))
    .map((entry) => entry.id)
    .filter((id) => typeof id === "string");
}

/**
 * Associates context-hook user-message objects with persisted session entry ids.
 *
 * Pi exposes `buildContextEntries()`, whose projection is exactly the context
 * hook's message list, so the nth user message matches the nth user entry.
 * omp exposes `getModelBranch()` — the branch with shake projections applied —
 * but no `buildContextEntries()`, so the ids are recovered by content instead,
 * starting after the newest `/clear` marker. Without this the recall ledger
 * gets no ids under omp and stops replaying injected blocks onto history,
 * which costs the provider prompt cache the exact bytes it saw last turn.
 */
export function resolveContextMessageIds(messages, sessionManager) {
  const contextEntries = sessionManager?.buildContextEntries;
  if (typeof contextEntries === "function") {
    const ids = userEntryIds(contextEntries.call(sessionManager));
    const resolved = new WeakMap();
    let index = 0;
    for (const message of messages) {
      if (!readUserMessage(message)) continue;
      const id = ids[index++];
      if (id) resolved.set(message, id);
    }
    return resolved;
  }

  const branch = typeof sessionManager?.getModelBranch === "function"
    ? sessionManager.getModelBranch()
    : typeof sessionManager?.getBranch === "function"
      ? sessionManager.getBranch()
      : [];
  const boundary = latestResetBoundary(branch);
  const active = boundary.index >= 0 ? branch.slice(boundary.index + 1) : branch;
  const idsByMessage = new Map();
  for (const entry of active) {
    const message = entry?.type === "message" ? readUserMessage(entry.message) : null;
    if (!message || typeof entry.id !== "string") continue;
    const key = messageKey(message);
    const ids = idsByMessage.get(key) ?? [];
    ids.push(entry.id);
    idsByMessage.set(key, ids);
  }

  const resolved = new WeakMap();
  for (const message of messages) {
    const userMessage = readUserMessage(message);
    if (!userMessage) continue;
    const id = idsByMessage.get(messageKey(userMessage))?.shift();
    if (id) resolved.set(message, id);
  }
  return resolved;
}
