import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { enrichHook } from "../hooks/session-tokens.mjs";
import { applyEvent, groupAgents } from "../src/lib/agents.ts";
import { normalizeEvent } from "../src/lib/server/harnesses/index.ts";

const lines = (...rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

test("Claude reports the /rename title over its generated default, and the newest of each", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dashboard-names-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "parent.jsonl");
  const payload = { session_id: "parent", hook_event_name: "PostToolUse", transcript_path: path, prompt: "private-prompt" };
  const report = async (extra = {}) => enrichHook({ ...payload, ...extra }, "claude-code");
  const prompt = { type: "user", sessionId: "parent", message: { content: "private-conversation" } };

  await writeFile(path, lines(prompt));
  assert.equal((await report()).session_name, undefined);

  await writeFile(path, lines(prompt,
    { type: "ai-title", aiTitle: "First generated title", sessionId: "parent" },
    { type: "ai-title", aiTitle: " Later generated title ", sessionId: "parent" },
    { type: "ai-title", aiTitle: "Another session", sessionId: "other" }));
  assert.equal((await report()).session_name, "Later generated title");

  await writeFile(path, lines(
    { type: "custom-title", customTitle: "Old name", sessionId: "parent" },
    { type: "agent-name", agentName: "Old name", sessionId: "parent" },
    { type: "custom-title", customTitle: "Release checks", sessionId: "parent" },
    { type: "ai-title", aiTitle: "Generated after the rename", sessionId: "parent" }));
  const renamed = await report();
  assert.equal(renamed.session_name, "Release checks");
  assert.doesNotMatch(JSON.stringify(renamed), /private-|transcript_path/);

  // A child reads its own log, where title records never name the child.
  const childDirectory = join(directory, "parent", "subagents");
  await mkdir(childDirectory, { recursive: true });
  await writeFile(join(childDirectory, "agent-child.jsonl"),
    lines({ type: "custom-title", customTitle: "Release checks", sessionId: "parent" }));
  assert.equal((await report({ agent_id: "child" })).session_name, undefined);
  assert.equal((await report({ transcript_path: join(directory, "missing.jsonl") })).session_name, undefined);
});

test("Codex reports the newest non-empty name its session index holds for that thread", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dashboard-codex-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const payload = { session_id: "thread-1", hook_event_name: "Stop" };
  const report = async (extra = {}) => enrichHook({ ...payload, ...extra }, "codex", home);
  assert.equal((await report()).session_name, undefined);

  const entry = (id, name) => ({ id, thread_name: name, updated_at: "2026-11-17T02:00:00Z" });
  await writeFile(join(home, "session_index.jsonl"), lines(
    entry("thread-1", "First name"), entry("thread-2", "Another thread"),
    entry("thread-1", "Renamed thread"), entry("thread-1", "  "), entry("thread-10", "Longer ID"),
  ) + '{"id":"thread-1","thread_name":"partial');
  // The name needs no transcript, so sessions report it before their log exists.
  assert.equal((await report()).session_name, "Renamed thread");
  assert.equal((await report({ agent_id: "thread-2" })).session_name, "Another thread");
  assert.equal((await report({ session_id: "unnamed" })).session_name, undefined);
  assert.equal((await enrichHook(payload, "claude-code", home)).session_name, undefined);
});

test("the dashboard accepts only a bounded text name and ignores names nested in hook content", () => {
  const payload = { session_id: "parent", hook_event_name: "Stop" };
  const name = (value) => normalizeEvent({ ...payload, session_name: value }, "test-pc", "claude-code").sessionName;
  assert.equal(name("  Release checks  "), "Release checks");
  assert.equal(name("x".repeat(400)).length, 256);
  for (const invalid of ["", "   ", 12, null, ["Release checks"], { name: "Release checks" }]) assert.equal(name(invalid), undefined);
  const nested = normalizeEvent({ ...payload, tool_input: { session_name: "private-name" } }, "test-pc", "codex");
  assert.equal(nested.sessionName, undefined);
  assert.doesNotMatch(JSON.stringify(nested), /private-name/);
});

test("a session keeps its name through unnamed hooks, follows a rename, and can be found by it", () => {
  const event = (extra = {}, harness = "claude-code") => normalizeEvent(
    { session_id: "parent", hook_event_name: "PostToolUse", cwd: "P:/project", ...extra }, "test-pc", harness);
  let agents = applyEvent([], event());
  assert.equal(agents[0].sessionName, undefined);
  agents = applyEvent(agents, event({ session_name: "Generated title" }));
  agents = applyEvent(agents, event({ hook_event_name: "Stop" }));
  assert.equal(agents[0].sessionName, "Generated title");
  agents = applyEvent(agents, event({ session_name: "Release checks" }));
  assert.equal(agents[0].sessionName, "Release checks");

  // Children and other harnesses reusing the ID stay unnamed.
  agents = applyEvent(agents, event({ agent_id: "child" }));
  agents = applyEvent(agents, event({}, "codex"));
  const named = agents.filter((agent) => agent.sessionName);
  assert.deepEqual(named.map((agent) => [agent.harness, agent.sessionId]), [["claude-code", "parent"]]);

  assert.deepEqual(groupAgents(agents, "release CHECKS").map((node) => node.harness), ["claude-code"]);
  assert.deepEqual(groupAgents(agents, "generated title"), []);
});
