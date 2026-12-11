import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/thread-activity-announcement";

// Dismissed suggestions, keyed by environment and run, shared by every mounted composer and kept
// across remounts. Run ids derive from thread ids, which can repeat across environments.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;
const setDismissedKeys = (next: ReadonlySet<string>) => {
  dismissedKeys = next;
  for (const listener of listeners) listener();
};

// The main composer's way to bring back its dismissed suggestion, read by the command palette.
let restoreAction: (() => void) | null = null;
const restoreListeners = new Set<() => void>();

/** Publishes `restore` while the main composer has a dismissed suggestion it could show again. */
export function publishPromptSuggestionRestore(restore: () => void): () => void {
  restoreAction = restore;
  for (const listener of restoreListeners) listener();
  return () => {
    if (restoreAction !== restore) return;
    restoreAction = null;
    for (const listener of restoreListeners) listener();
  };
}

export function usePromptSuggestionRestore(): (() => void) | null {
  return useSyncExternalStore(
    (listener) => {
      restoreListeners.add(listener);
      return () => restoreListeners.delete(listener);
    },
    () => restoreAction,
  );
}

/**
 * The suggestion to insert when Tab or the hint accepts it. The hint unmounts a render after
 * typing starts, so a late accept must not prepend the suggestion to a draft that has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

/**
 * The provider's predicted next prompt, while the run that produced it is the thread's latest
 * completed run and Escape has not dismissed it.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): {
  readonly suggestion: string | null;
  readonly dismissedSuggestion: string | null;
  readonly dismiss: () => void;
  readonly restore: () => void;
} {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const enabled = useServerConfigs().get(environmentId)?.settings.promptSuggestionsEnabled === true;
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    enabled && thread?.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const offered = offeredPromptSuggestion(data, thread?.latestRun, runs);
  const key = offered ? dismissKey(environmentId, offered.runId) : null;
  const isDismissed = key !== null && dismissed.has(key);
  return {
    suggestion: offered && !isDismissed ? offered.text : null,
    dismissedSuggestion: offered && isDismissed ? offered.text : null,
    dismiss: () => {
      if (key === null) return;
      setDismissedKeys(new Set(dismissedKeys).add(key));
    },
    restore: () => {
      if (key === null || !dismissedKeys.has(key)) return;
      const next = new Set(dismissedKeys);
      next.delete(key);
      setDismissedKeys(next);
    },
  };
}
