export function resolveContextMessageIds(
  messages: readonly object[],
  sessionManager: {
    buildContextEntries?: () => unknown[];
    getModelBranch?: () => unknown[];
    getBranch?: () => unknown[];
  } | undefined,
): WeakMap<object, string>;
