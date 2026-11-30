import type { AgentEvent } from "./events";
import type { SessionTokenUsage } from "./tokens";

export interface Agent {
  key: string;
  harness: string;
  harnessLabel: string;
  machine: string;
  sessionId: string;
  parentSessionId?: string;
  agentType?: string;
  /** Set with /rename, or the harness's own default; unknown until a hook reports it. */
  sessionName?: string;
  tokenUsage?: SessionTokenUsage;
  cwd: string;
  status: string;
  lastSeen: string;
  latestEvent: string;
  tools: Record<string, string>;
  updates: number;
}

export interface AgentNode {
  key: string;
  harness: string;
  harnessLabel: string;
  machine: string;
  sessionId: string;
  agent?: Agent;
  children: AgentNode[];
}

/** Rebuild families from the current tab's events, including parents not yet seen. */
export function groupAgents(agents: Agent[], query = ""): AgentNode[] {
  const nodes = new Map<string, AgentNode>();
  function nodeFor(harness: string, harnessLabel: string, machine: string, sessionId: string): AgentNode {
    const key = JSON.stringify([harness, machine, sessionId]);
    let node = nodes.get(key);
    if (!node) {
      node = { key, harness, harnessLabel, machine, sessionId, children: [] };
      nodes.set(key, node);
    }
    return node;
  }
  for (const agent of agents) nodeFor(agent.harness, agent.harnessLabel, agent.machine, agent.sessionId).agent = agent;
  const attached = new Set<string>();
  for (const agent of agents) {
    if (!agent.parentSessionId) continue;
    const node = nodeFor(agent.harness, agent.harnessLabel, agent.machine, agent.sessionId);
    const parent = nodeFor(agent.harness, agent.harnessLabel, agent.machine, agent.parentSessionId);
    // Ignore cyclic relationships instead of losing cards or recursing forever.
    const visited = new Set([node.key]);
    let ancestor: AgentNode | undefined = parent;
    let cyclic = false;
    while (ancestor) {
      if (visited.has(ancestor.key)) { cyclic = true; break; }
      visited.add(ancestor.key);
      ancestor = ancestor.agent?.parentSessionId
        ? nodes.get(JSON.stringify([ancestor.harness, ancestor.machine, ancestor.agent.parentSessionId]))
        : undefined;
    }
    if (cyclic) continue;
    parent.children.push(node);
    attached.add(node.key);
  }
  const search = query.trim().toLowerCase();
  function filter(node: AgentNode): AgentNode | undefined {
    const agent = node.agent;
    if (!search || `${node.harness} ${node.harnessLabel} ${node.machine} ${node.sessionId} ${agent?.sessionName ?? ""} ${agent?.cwd ?? ""} ${agent?.agentType ?? ""}`.toLowerCase().includes(search)) return node;
    const children = node.children.map(filter).filter((child): child is AgentNode => !!child);
    return children.length ? { ...node, children } : undefined;
  }
  const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
  function projectName(node: AgentNode): string {
    return node.agent?.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  }
  function compareProjects(a: AgentNode, b: AgentNode): number {
    const first = projectName(a);
    const second = projectName(b);
    // Unknown projects follow named projects; ties never depend on activity.
    return Number(!first) - Number(!second)
      || collator.compare(first, second)
      || collator.compare(a.machine, b.machine)
      || collator.compare(a.agent?.cwd ?? "", b.agent?.cwd ?? "")
      || a.harness.localeCompare(b.harness)
      || a.sessionId.localeCompare(b.sessionId);
  }
  return [...nodes.values()]
    .filter((node) => !attached.has(node.key))
    .sort(compareProjects)
    .map(filter)
    .filter((node): node is AgentNode => !!node);
}

/** Remove a session and its known descendants from this tab, without hiding future events. */
export function removeAgent(agents: Agent[], key: string): Agent[] {
  const removed = new Set([key]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const agent of agents) {
      if (!agent.parentSessionId || removed.has(agent.key)) continue;
      const parentKey = JSON.stringify([agent.harness, agent.machine, agent.parentSessionId]);
      if (removed.has(parentKey)) {
        removed.add(agent.key);
        changed = true;
      }
    }
  }
  return agents.filter((agent) => !removed.has(agent.key));
}

export function applyEvent(agents: Agent[], event: AgentEvent): Agent[] {
  // Tool, prompt, and compaction hooks also carry the child identity. This
  // recreates a child after refresh even when its start event was missed.
  const isSubagent = !!event.agentId && event.agentId !== event.sessionId;
  const sessionId =
    isSubagent && event.agentId ? event.agentId : event.sessionId;
  const key = JSON.stringify([event.harness, event.machine, sessionId]);
  const previous = agents.find((agent) => agent.key === key);
  const tools = { ...previous?.tools };
  const isAsyncQuestion = (name: string) => event.harness === "codex"
    && /(?:^|[._])request_user_input_async$/.test(name);
  let status = "Working";
  let preserveActivity = false;
  switch (event.eventName) {
    case "SessionStart":
      status = "Session started";
      break;
    case "UserPromptSubmit":
      status = "Working";
      break;
    case "PreToolUse":
      tools[event.toolUseId ?? event.toolName ?? "tool"] =
        event.toolName ?? "Tool";
      status = "Using tools";
      break;
    case "PostToolUse": {
      const call = event.toolUseId ?? event.toolName ?? "tool";
      const wasActive = Object.hasOwn(tools, call);
      // Async questions return an acknowledgement before the user answers.
      // Keep the pending question until UserPromptSubmit supplies user input.
      if (!isAsyncQuestion(tools[call] ?? event.toolName ?? "")) delete tools[call];
      // Stop clears active calls. A delayed completion cannot reopen that session.
      preserveActivity = !wasActive && !!previous
        && ["Awaiting prompt", "Session ended", "Interrupted", "Subagent stopped"].includes(previous.status);
      status = preserveActivity ? previous!.status : Object.keys(tools).length ? "Using tools" : "Working";
      break;
    }
    case "PreModelRequest":
    case "PostModelRequest":
      // Diagnostic/token observations can arrive after Stop or a user question.
      // Actual prompt, tool and lifecycle hooks own the working state.
      status = previous?.status ?? "Working";
      preserveActivity = !!previous;
      break;
    case "PermissionRequest":
      status = "Approval requested";
      break;
    case "Stop":
      status = "Awaiting prompt";
      break;
    case "SessionEnd":
      status = "Session ended";
      break;
    case "Interrupt":
      status = "Interrupted";
      break;
    case "SubagentStart":
      status = "Working";
      break;
    case "SubagentStop":
      status = "Subagent stopped";
      break;
    case "PreCompact":
      status = "Compacting";
      break;
    case "PostCompact":
      status = "Working";
      break;
  }
  if (
    [
      "Stop",
      "SessionEnd",
      "Interrupt",
      "SubagentStop",
      "UserPromptSubmit",
    ].includes(event.eventName)
  ) {
    for (const id of Object.keys(tools)) {
      // Ending a model turn does not dismiss a question still shown to the user.
      if (event.eventName !== "Stop" || !isAsyncQuestion(tools[id])) delete tools[id];
    }
  }
  if (
    status !== "Approval requested" &&
    Object.values(tools).some((name) =>
      /(?:^|[._])request_user_input(?:_async)?$/.test(name)
      || (event.harness === "claude-code" && name === "AskUserQuestion"),
    )
  ) {
    status = "Awaiting answer";
  }
  const next: Agent = {
    key,
    harness: event.harness,
    harnessLabel: event.harnessLabel,
    machine: event.machine,
    sessionId,
    parentSessionId: previous?.parentSessionId ?? (isSubagent ? event.sessionId : undefined),
    agentType: event.agentType ?? previous?.agentType,
    sessionName: event.sessionName ?? previous?.sessionName,
    tokenUsage: event.tokenUsage && (!previous?.tokenUsage || event.tokenUsage.observedAt >= previous.tokenUsage.observedAt)
      ? event.tokenUsage : previous?.tokenUsage,
    cwd: event.cwd || previous?.cwd || "",
    status,
    lastSeen: event.receivedAt,
    latestEvent: preserveActivity ? previous!.latestEvent : event.eventName,
    tools,
    updates: (previous?.updates ?? 0) + 1,
  };
  // Bound browser memory while keeping the most recently updated sessions.
  return [next, ...agents.filter((agent) => agent.key !== key)].slice(0, 200);
}
