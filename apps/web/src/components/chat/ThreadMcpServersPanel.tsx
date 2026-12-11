import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlugIcon, Settings2Icon } from "lucide-react";
import { useState } from "react";
import type { AgentToolsMcpServer } from "@t3tools/contracts/agentTools";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "../../lib/utils";
import { useQuietThreadVisibleTurnItems, useThreadShell } from "../../state/entities";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Switch } from "../ui/switch";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

interface FailedCall {
  readonly kind: "call-failed";
  readonly message: string | null;
  readonly tool: string | null;
  readonly at: number;
}

type McpProblem = { readonly kind: "start-failed" } | { readonly kind: "sign-in" } | FailedCall;

interface McpActivity {
  readonly tools: Set<string>;
  calls: number;
  problem: FailedCall | null;
}

const SwitchedAtSchema = Schema.Record(Schema.String, Schema.Number);

function failureText(output: unknown): string | null {
  if (typeof output === "string") return output.trim() || null;
  if (typeof output !== "object" || output === null) return null;
  const text = Reflect.get(output, "error") ?? Reflect.get(output, "message");
  return typeof text === "string" ? text.trim() || null : null;
}

/**
 * What the transcript says about each MCP server's calls, keyed by lowercased name. Startup
 * failures and sign-ins come from the provider's status instead.
 */
function mcpActivityByServer(rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) {
  const byServer = new Map<string, McpActivity>();
  const activityOf = (server: string) => {
    const key = server.toLowerCase();
    const existing = byServer.get(key);
    if (existing !== undefined) return existing;
    const created: McpActivity = { tools: new Set(), calls: 0, problem: null };
    byServer.set(key, created);
    return created;
  };
  for (const { item } of rows) {
    if (item.type === "dynamic_tool") {
      const key = item.toolSource?.key;
      if (!key?.startsWith("mcp:")) continue;
      if (item.status !== "completed" && item.status !== "failed") continue;
      const activity = activityOf(key.slice("mcp:".length));
      const tool = (item.toolName ?? "").replace(/^mcp__.+?__/u, "") || null;
      if (tool !== null) activity.tools.add(tool);
      activity.calls += 1;
      // A call that went through means the server is connected, whatever failed before it.
      activity.problem =
        item.status === "completed"
          ? null
          : {
              kind: "call-failed",
              message: failureText(item.output),
              tool,
              at: DateTime.toEpochMillis(item.updatedAt),
            };
    }
  }
  return byServer;
}

/** The MCP servers T3 adds to this thread's sessions, each with a per-thread switch. */
export function ThreadMcpServersPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const threadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const shell = useThreadShell(threadRef);
  const rows = useQuietThreadVisibleTurnItems(threadRef);
  const toolsQuery = useEnvironmentQuery(
    serverEnvironment.toolsList({
      environmentId: props.environmentId,
      input: { threadId: props.threadId },
    }),
    useMessages(),
  );
  const setToolOverrides = useOrchestrationCommand(threadEnvironment.setToolOverrides, {
    reportFailure: false,
  });
  // When the user last flipped each server's switch; problems from before then stay hidden.
  const [switchedAt, setSwitchedAt] = useLocalStorage(
    `t3code:thread-mcp-switched-at:${props.environmentId}:${props.threadId}`,
    {},
    SwitchedAtSchema,
  );
  // The provider reports these until the server starts again or its settings change.
  const startupFailures =
    useAtomValue(mcpFailuresByEnvironmentAtom)
      .find((entry) => entry.environmentId === props.environmentId)
      ?.failures.filter(
        (failure) =>
          failure.instanceId === shell?.providerInstanceId &&
          (failure.projectId === null || failure.projectId === shell.projectId),
      ) ?? [];
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const [busyName, setBusyName] = useState<string | null>(null);

  const servers = toolsQuery.data?.mcpServers ?? [];
  if (toolsQuery.error === null && servers.length === 0) return null;

  const activity = mcpActivityByServer(rows);

  // The query's `enabled` is as of its last fetch; the shell carries the thread's live switches.
  const overrides = shell?.source.toolOverrides;
  const isOn = (server: AgentToolsMcpServer) =>
    overrides?.mcpServers?.[server.name] ?? server.settingsEnabled;

  const toggle = async (server: AgentToolsMcpServer, enabled: boolean) => {
    if (busyName !== null) return;
    // A switch that matches settings drops back to following them.
    const { [server.name]: _previous, ...rest } = overrides?.mcpServers ?? {};
    const mcpServers =
      enabled === server.settingsEnabled ? rest : { ...rest, [server.name]: enabled };
    setBusyName(server.name);
    setSwitchedAt((previous) => ({ ...previous, [server.name]: Date.now() }));
    const result = await setToolOverrides({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, toolOverrides: { ...overrides, mcpServers } },
    });
    setBusyName(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update MCP server`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const problemLabel = (problem: McpProblem) => {
    if (problem.kind === "sign-in") return gt`Needs a sign-in`;
    if (problem.kind === "start-failed") return gt`Failed to start`;
    const tool = problem.tool ?? gt`a tool`;
    return problem.message === null
      ? gt`Call to ${{ tool }} failed`
      : gt`Call to ${{ tool }} failed: ${{ message: problem.message }}`;
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-mcp-servers-heading"
      title={gt`MCP servers`}
      data-thread-mcp-servers-panel
      actions={
        <SharedTooltipTrigger
          render={
            <ThreadDetailsControl
              size="icon-xs"
              variant="ghost"
              part="icon"
              aria-label={gt`Manage MCP servers`}
              onClick={() => void navigate({ to: "/settings/tools" })}
            >
              <Settings2Icon className="size-3.5" />
            </ThreadDetailsControl>
          }
          label={
            <>
              <T>Manage MCP servers</T>
            </>
          }
        />
      }
    >
      <ul data-thread-details-mcp-list className="m-0 max-h-56 list-none overflow-y-auto p-0">
        {servers.map((server) => {
          const on = isOn(server);
          const used = activity.get(server.name.toLowerCase());
          const startupFailure = startupFailures.find((failure) => failure.name === server.name);
          const problem: McpProblem | null = !on
            ? null
            : startupFailure !== undefined
              ? { kind: startupFailure.signIn ? "sign-in" : "start-failed" }
              : used?.problem && used.problem.at > (switchedAt[server.name] ?? 0)
                ? used.problem
                : null;
          const toolNames = [...(used?.tools ?? [])].toSorted();
          const dotClass =
            problem?.kind === "sign-in"
              ? "bg-warning"
              : problem !== null
                ? "bg-destructive"
                : on && (used?.calls ?? 0) > 0
                  ? "bg-success"
                  : null;
          const status = !on
            ? gt`Off for this thread`
            : problem !== null
              ? problemLabel(problem)
              : used === undefined || used.calls === 0
                ? gt`Not used in this thread yet`
                : gt`Tools used: ${{ tools: toolNames.length }} · Calls: ${{ calls: used.calls }}`;
          return (
            <li
              key={server.name}
              className={cn(
                "group flex items-center rounded-lg py-1.5",
                THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
              )}
            >
              <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
                <PlugIcon
                  aria-hidden
                  className={cn(THREAD_DETAILS_PANEL_ICON_CLASS, !on && "opacity-50")}
                />
                {dotClass === null ? null : (
                  <span
                    aria-hidden
                    className={cn("absolute -right-1 -top-1 size-1.5 rounded-full", dotClass)}
                  />
                )}
              </span>
              <SharedTooltipTrigger
                render={<div className="min-w-0 flex-1" />}
                label={
                  <>
                    <p className="font-medium">{server.name}</p>
                    <p className="text-muted-foreground">{server.summary}</p>
                    {problem !== null ? <p className="text-destructive">{status}</p> : null}
                    {toolNames.length > 0 ? (
                      <p className="text-muted-foreground">
                        <T>
                          Used here: <Var>{toolNames.join(", ")}</Var>
                        </T>
                      </p>
                    ) : null}
                    <p className="text-muted-foreground">
                      <T>Changes apply from the thread's next turn.</T>
                    </p>
                  </>
                }
                side="left"
              >
                <span
                  className={cn(
                    "block truncate text-sm font-medium",
                    on ? "text-foreground/80" : "text-muted-foreground",
                  )}
                >
                  {server.name}
                </span>
                <p
                  className={cn(
                    "truncate text-2xs",
                    problem?.kind === "sign-in"
                      ? "text-warning"
                      : problem !== null
                        ? "text-destructive"
                        : "text-muted-foreground",
                  )}
                >
                  {status}
                </p>
              </SharedTooltipTrigger>
              <Switch
                checked={on}
                disabled={busyName !== null}
                aria-label={
                  on
                    ? gt`Turn off ${{ name: server.name }} for this thread`
                    : gt`Turn on ${{ name: server.name }} for this thread`
                }
                onCheckedChange={(enabled) => void toggle(server, enabled)}
              />
            </li>
          );
        })}
      </ul>
      {/* Kept last: the details card treats a section whose last child is empty as empty. */}
      {toolsQuery.error !== null ? (
        <p className="px-2.5 py-1.5 text-2xs text-destructive">
          <T>
            Could not load MCP servers: <Var>{toolsQuery.error}</Var>
          </T>
        </p>
      ) : null}
    </ThreadDetailsSection>
  );
}
