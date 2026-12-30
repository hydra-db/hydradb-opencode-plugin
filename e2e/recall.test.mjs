import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";

import { createSandbox, hookContext, parseStdoutJson, runAdapter } from "./lib/sandbox.mjs";

const DECISION = "The chosen failover plan is HERON-77.";
const HEAD = "# Instructions\n\nThis is the response markdown for the query: recall our decision\n\n";
const FACTS = `## Related facts\n\nFacts from the knowledge graph that connect entities in the results.\n\n- ${DECISION}\n`;
const EMPTY = `${HEAD}No results found for this query.`;

function notes(size, line = "Keep the ledger decision with its evidence. ") {
  const bodies = Array.from({ length: 12 }, (_, i) => {
    const tail = ` END-RESULT-${i + 1}.`;
    return `${line.repeat(Math.ceil(size / line.length)).slice(0, size - tail.length)}${tail}`;
  });
  const chunks = bodies.map((chunk_content, i) => ({
    source_id: `note-${i + 1}`, chunk_content, source_title: `Runbook ${i + 1}`
  }));
  const llm_prompt = `${HEAD}## Results\n\nThe chunks retrieved for this query, ranked by relevance to it.\n\n` +
    chunks.map((chunk, i) => `### ${i + 1}. ${chunk.source_title}\n- **Relevance:** 0.80 · **Type:** memory\n- **Id:** ${chunk.source_id}\n\n**Original content:**\n${chunk.chunk_content}\n`).join("\n") +
    `\n${FACTS}`;
  return { chunks, llm_prompt };
}

async function sandbox(t, respond, settings = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (!req.url.endsWith("/query")) {
      res.writeHead(404).end();
      return;
    }
    let input = "";
    for await (const chunk of req) input += chunk;
    const request = JSON.parse(input);
    requests.push(request);
    const response = respond(request);
    res.writeHead(response.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(response.body ?? { success: true, data: response }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const sb = await createSandbox("recall", {
    HYDRADB_API_KEY: "local-test-placeholder",
    HYDRADB_DATABASE: "offline",
    HYDRADB_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    HYDRADB_SEARCH_MODE: "memory",
    HYDRADB_MAX_MEMORY_RESULTS: "12",
    HYDRADB_AUTO_INGEST: "false",
    ...settings
  });
  t.after(() => sb.cleanup());
  return { sb, requests };
}

function assertBlock(block, original) {
  assert.match(block ?? "", /^<hydradb-context>\n/);
  assert.ok(block.endsWith("\n</hydradb-context>"));
  assert.ok(block.includes(DECISION));
  assert.ok(block.includes(original.llm_prompt.trim()), "the model did not get the original safe server text");
}

async function adapterRecall(sb, prompt, limits) {
  const sessionId = "ses_offline_recall";
  const { output } = await runAdapter(sb, [
    ...(limits ? [{ fire: "config", data: { tool_output: limits } }] : []),
    { fire: "chat.message", data: { sessionId, prompt } },
    { fire: "experimental.chat.system.transform", data: { sessionId } },
    { fire: "tool:hydradb_recall", data: { prompt } }
  ]);
  return output.steps.map((step) => {
    assert.equal(step.error, undefined);
    return step.result?.context;
  }).slice(-2);
}

for (const size of [900, 1700]) {
  test(`engine, system injection, recall tool and both query modes preserve all 12 × ${size} results`, async (t) => {
    const original = notes(size);
    const { sb, requests } = await sandbox(t, () => original);
    const prompt = "recall our decision";
    const hook = await sb.runHook(["user-prompt-submit"], { stdin: JSON.stringify({ session_id: "baseline", prompt }) });
    const text = await sb.run(["query", prompt]);
    const json = await sb.run(["query", "--json", prompt]);
    const [system, tool] = await adapterRecall(sb, prompt);
    for (const [name, result] of [["hook", hook], ["text", text], ["json", json]]) {
      assert.equal(result.code, 0, `${name}: ${result.stderr}`);
    }
    const payload = parseStdoutJson(json.stdout);
    const contexts = {
      hook: hookContext(parseStdoutJson(hook.stdout)),
      system, tool, text: text.stdout.trim(), json: payload.additionalContext
    };
    t.diagnostic(JSON.stringify(Object.fromEntries(Object.entries({
      ...contexts, parsedFirstChunk: payload.memory.chunks[0].text
    }).map(([name, value]) => [name, {
      chars: value?.length, decision: value?.includes(DECISION),
      firstTail: value?.includes("END-RESULT-1."), lastTail: value?.includes("END-RESULT-12.")
    }]))));
    for (const block of Object.values(contexts)) assertBlock(block, original);
    assert.equal(payload.memory.chunks.length, 12);
    assert.equal(payload.memory.chunks[0].title, "Runbook 1");
    assert.equal(payload.memory.chunks[0].textLength, size);
    assert.deepEqual(payload.errors, []);
    assert.equal(payload.memory.llmPrompt, undefined);
    assert.equal(payload.memory.promptChunks, undefined);
    if (size > 1200) {
      assert.ok(payload.memory.chunks[0].text.length <= 1200);
      assert.doesNotMatch(payload.memory.chunks[0].text, /END-RESULT-1\./);
      assert.match(payload.memory.chunks[0].text, /\[truncated:/);
    }
    assert.equal(requests.length, 5);
    assert.ok(requests.every((request) => request.max_results === 12));
  });
}

function overflowPath(text) {
  return /use Read with offset\/limit on (.+\.txt)\]/.exec(text)?.[1];
}

function assertCompleteResults(context, original) {
  const ids = [];
  for (const match of context.matchAll(/^### (\d+)\. Runbook (\d+)$/gm)) {
    assert.equal(match[1], match[2]);
    const id = Number(match[1]);
    ids.push(id);
    assert.ok(context.includes(`**Original content:**\n${original.chunks[id - 1].chunk_content}\n`));
  }
  assert.ok(ids.length > 0 && ids.length < original.chunks.length);
  assert.deepEqual(ids, Array.from({ length: ids.length }, (_, i) => i + 1));
  assert.match(context, new RegExp(`${original.chunks.length - ids.length} of ${original.chunks.length} results`));
  assert.ok(context.includes(DECISION));
}

for (const [kind, size, line] of [
  ["UTF-8 bytes", 4000, "台帳の切り替え。😀 "],
  ["lines", 2430, "Evidence kept.\n"]
]) {
  test(`OpenCode's ${kind} cap limits the tool and plain query, not system or JSON`, async (t) => {
    const original = notes(size, line);
    const { sb } = await sandbox(t, () => original);
    const [system, tool] = await adapterRecall(sb, "recall our decision");
    const text = await sb.run(["query", "recall our decision"]);
    const json = await sb.run(["query", "--json", "recall our decision"]);
    assertBlock(system, original);
    assertBlock(parseStdoutJson(json.stdout).additionalContext, original);
    for (const context of [tool, text.stdout]) {
      assert.ok(Buffer.byteLength(context) <= 50 * 1024);
      assert.ok(context.split("\n").length <= 2000);
      assertCompleteResults(context, original);
      const file = overflowPath(context);
      assert.ok(file);
      assert.equal(path.dirname(file), path.join(sb.dataDir, "recall"));
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
      assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
      const full = await fs.readFile(file, "utf8");
      assert.ok(full.split("\n").every((line) => line.length <= 2000));
      assert.ok(full.includes("END-RESULT-12."));
      assert.ok(full.includes(DECISION));
    }
  });
}

test("explicit plugin cap affects hook and tool, and OpenCode tool overrides only affect tool and shell", async (t) => {
  const original = notes(900, "Evidence kept for the ledger decision.\n");
  const { sb } = await sandbox(t, () => original, { HYDRADB_MAX_CONTEXT_CHARS: "6200" });
  const limits = { max_bytes: 7500, max_lines: 95 };
  const [system, tool] = await adapterRecall(sb, "recall our decision", limits);
  assertCompleteResults(system, original);
  assert.ok(system.length <= 6200);
  assert.ok(system.split("\n").length > limits.max_lines);
  assertCompleteResults(tool, original);
  assert.ok(tool.split("\n").length <= limits.max_lines);

  const { output } = await runAdapter(sb, [
    { fire: "config", data: { tool_output: limits } },
    { fire: "shell.env" }
  ]);
  const env = output.steps[1].result.env;
  const shell = await sb.run(["query", "recall our decision"], { env });
  assertCompleteResults(shell.stdout, original);
  assert.ok(shell.stdout.split("\n").length <= limits.max_lines);
  assert.ok(Buffer.byteLength(shell.stdout) <= limits.max_bytes);
  assertBlock(parseStdoutJson((await sb.run(["query", "--json", "recall our decision"])).stdout).additionalContext, original);
});

test("overflow writes only to the private project data folder", async (t) => {
  const original = notes(1700);
  const { sb } = await sandbox(t, () => original, { HYDRADB_MAX_CONTEXT_CHARS: "3500" });
  const target = path.join(sb.base, "elsewhere");
  await fs.mkdir(target);
  const transcript = path.join(target, "test-session.jsonl");
  await fs.writeFile(transcript, "leave this alone");
  const hook = () => sb.runHook(["user-prompt-submit"], {
    stdin: JSON.stringify({ session_id: "test-session", prompt: "recall our decision", transcript_path: transcript }),
    env: { CLAUDE_PLUGIN_DATA: path.join(sb.base, "separate-engine-data") }
  });
  const dir = path.join(sb.dataDir, "recall");
  const file = overflowPath(hookContext(parseStdoutJson((await hook()).stdout)));
  assert.ok(file);
  assert.equal(path.dirname(file), dir);
  assertBlock(await fs.readFile(file, "utf8"), original);
  await fs.rm(dir, { recursive: true });
  await fs.symlink(target, dir);
  const context = hookContext(parseStdoutJson((await hook()).stdout));
  assertCompleteResults(context, original);
  assert.match(context, /omitted/);
  assert.equal(overflowPath(context), undefined);
  assert.deepEqual(await fs.readdir(target), ["test-session.jsonl"]);
  assert.equal(await fs.readFile(transcript, "utf8"), "leave this alone");
});

test("empty results do not inject or reuse a different session's context; no-key setup is unchanged", async (t) => {
  const { sb, requests } = await sandbox(t, ({ query }) =>
    query === "empty result" ? { chunks: [], llm_prompt: EMPTY } : notes(900)
  );
  const { output } = await runAdapter(sb, [
    { fire: "chat.message", data: { sessionId: "ses_one", prompt: "recall our decision" } },
    { fire: "experimental.chat.system.transform", data: { sessionId: "ses_two" } },
    { fire: "experimental.chat.system.transform", data: { sessionId: "ses_one" } },
    { fire: "experimental.chat.system.transform", data: { sessionId: "ses_one" } },
    { fire: "chat.message", data: { sessionId: "ses_one", prompt: "empty result" } },
    { fire: "experimental.chat.system.transform", data: { sessionId: "ses_one" } },
    { fire: "tool:hydradb_recall", data: { prompt: "empty result" } }
  ]);
  assert.ok(output.steps.every((step) => !step.error));
  const [, other, before, model, , empty, tool] = output.steps.map((step) => step.result?.context);
  assert.equal(other, "");
  assertBlock(before, notes(900));
  assert.equal(model, before);
  assert.equal(empty, "");
  assert.equal(tool, "No relevant HydraDB context found.");

  const unconfigured = await runAdapter(sb, [{ fire: "tool:hydradb_recall", data: { prompt: "recall our decision" } }], {
    env: { HYDRADB_API_KEY: "" }
  });
  assert.match(unconfigured.output.steps[0].result.context, /^<hydradb-status>\n[\s\S]*@hydradb\/setup/);
  assert.equal(requests.length, 3);
});

test("partial and failed searches report safe diagnostics; facts with an empty marker still reach the model", async (t) => {
  const fact = "## Temporal facts\n\nDated facts relevant to this query.\n\n- Dana chose the ledger failover.\n\nNo results found for this query.";
  const { sb } = await sandbox(t, ({ type }) => type === "memory" ? {
    body: {
      success: true,
      data: { llm_prompt: `${HEAD}${fact}`, warnings: [{ code: "DATA_WARNING", password: "private-cell-sentinel" }] },
      meta: { warnings: [{ code: "META_WARNING" }] }
    }
  } : { body: { success: false, data: { chunks: [], llm_prompt: "unsuccessful result payload" } } },
  { HYDRADB_SEARCH_MODE: "both" });
  const [system, tool] = await adapterRecall(sb, "recall our decision");
  const json = parseStdoutJson((await sb.run(["query", "--json", "recall our decision"])).stdout);
  const plain = (await sb.run(["query", "recall our decision"])).stdout;
  for (const context of [system, tool, json.additionalContext, plain]) {
    assert.ok(context.includes(fact));
    assert.match(context, /DATA_WARNING/);
    assert.match(context, /META_WARNING/);
    assert.match(context, /a part of recall was unavailable .*unsuccessful search/);
    assert.doesNotMatch(context, /private-cell-sentinel|unsuccessful result payload/);
  }
  assert.deepEqual(json.memory.warnings.map(({ code }) => code), ["DATA_WARNING", "META_WARNING"]);
  assert.equal(json.errors.length, 1);
});

test("invalid explicit maxContextChars reports a configuration error and remains bounded", async (t) => {
  const { sb } = await sandbox(t, () => notes(1700), { HYDRADB_MAX_CONTEXT_CHARS: "Infinity" });
  const doctor = parseStdoutJson((await sb.run(["doctor", "--json"])).stdout);
  assert.equal(doctor.resolvedConfig.maxContextChars, 7000);
  assert.ok(doctor.errors.some((error) => error.includes("maxContextChars")));
  const [system] = await adapterRecall(sb, "recall our decision");
  assert.ok(system.length <= 7000);
  assert.match(system, /omitted/);
  assert.ok(overflowPath(system));
});

test("styled credential labels and typed credential table values are redacted on every model path", async (t) => {
  const original = notes(900);
  const styled = [
    "- **DB_PASSWORD:** loose-styled-credential · **Region:** west",
    "- **Access token**: `several private words` and the rollout stays on schedule.",
    "- __Service Cookie__: inline-cookie-sentinel",
    "- **Authorization:** another-auth-sentinel",
    '- **Password:** "escaped \\" quote-sentinel" and the alert is cleared.',
    "- The copied pin is 815172. The separate ticket number is 8151729."
  ].join("\n");
  original.llm_prompt = original.llm_prompt.replace(FACTS, `${FACTS}\n${styled}\n`);
  original.chunks[0].chunk_content += `\n${styled}`;
  original.tabular_data = { records: [{ access_pin: 815172, region: "west" }] };
  const { sb } = await sandbox(t, () => original);
  const [system, tool] = await adapterRecall(sb, "recall our decision");
  const plain = (await sb.run(["query", "recall our decision"])).stdout;
  const json = await sb.run(["query", "--json", "recall our decision"]);
  for (const text of [system, tool, plain, parseStdoutJson(json.stdout).additionalContext, json.stdout]) {
    assert.doesNotMatch(text, /loose-styled-credential|several private words|inline-cookie-sentinel|another-auth-sentinel|quote-sentinel|\b815172\b/);
    assert.match(text, /\*\*Region:\*\* west/);
    assert.match(text, /the rollout stays on schedule/);
    assert.match(text, /the alert is cleared/);
    assert.match(text, /separate ticket number is 8151729/);
  }
});

test("overlapping prompts cannot install stale recall after a newer empty turn", async (t) => {
  const original = notes(900);
  const { sb } = await sandbox(t, ({ query }) =>
    query === "no matches" ? { chunks: [], llm_prompt: EMPTY } : original
  );
  const sessionId = "ses_overlapping";
  const transform = { fire: "experimental.chat.system.transform", data: { sessionId } };
  const { output } = await runAdapter(sb, [
    { fire: "chat.message.overlap", data: { sessionId, prompts: ["old decision", ""] } },
    transform,
    { fire: "chat.message.overlap", data: { sessionId, prompts: ["old decision", "no matches"] } },
    transform,
    { fire: "chat.message", data: { sessionId, prompt: "new decision" } },
    transform,
    transform
  ]);
  assert.ok(output.steps.every((step) => !step.error));
  assert.equal(output.steps[1].result.context, "");
  assert.equal(output.steps[3].result.context, "");
  assertBlock(output.steps[5].result.context, original);
  assert.equal(output.steps[5].result.context, output.steps[6].result.context);
});

test("a project-local OpenCode query skill keeps precedence over the bundled skill", async (t) => {
  const { sb } = await sandbox(t, () => notes(900));
  const run = () => runAdapter(sb, [{ fire: "config" }]);
  const bundled = (await run()).output.steps[0].result.skills.paths;
  assert.equal(bundled.length, 1);
  assert.ok(bundled[0].endsWith(`${path.sep}hydradb-query`));
  await sb.writeFile(".opencode/skills/hydradb-query/SKILL.md", "---\nname: hydradb-query\ndescription: Project query skill\n---\n");
  assert.equal((await run()).output.steps[0].result.skills, undefined);
});

test("blank context cap overrides do not replace a file setting", async (t) => {
  const { sb } = await sandbox(t, () => notes(1700), { HYDRADB_MAX_CONTEXT_CHARS: "  " });
  await sb.writeFile(".hydradb-plugin.json", JSON.stringify({ maxContextChars: 4100 }));
  const doctor = parseStdoutJson((await sb.run(["doctor", "--json"])).stdout);
  assert.equal(doctor.resolvedConfig.maxContextChars, 4100);
  assert.ok(!doctor.errors.some((error) => error.includes("maxContextChars")));
  const [system] = await adapterRecall(sb, "recall our decision");
  assert.ok(system.length <= 4100);
  assert.match(system, /omitted/);
});

test("only the exact multiline query echo with an empty marker is suppressed", async (t) => {
  const prompt = "Find the failover plan.\nCheck the incident review.";
  const fact = "## Related facts\n\nFacts from the knowledge graph that connect entities in the results.\n\n- Failover is approved.";
  let hasFact = false;
  const { sb } = await sandbox(t, ({ query }) => ({
    chunks: [],
    llm_prompt: `# Instructions\n\nThis is the response markdown for the query: ${query}\n\n${hasFact ? `${fact}\n\n` : ""}No results found for this query.`
  }));
  const [system, tool] = await adapterRecall(sb, prompt);
  assert.equal(system, "");
  assert.equal(tool, "No relevant HydraDB context found.");
  assert.equal(parseStdoutJson((await sb.run(["query", "--json", prompt])).stdout).additionalContext, undefined);
  hasFact = true;
  const [systemWithFact, toolWithFact] = await adapterRecall(sb, prompt);
  for (const text of [systemWithFact, toolWithFact]) assert.ok(text.includes(fact));
});

test("tiny native caps distinguish omission from no results without overflowing", async (t) => {
  const { sb } = await sandbox(t, ({ query }) => query === "no matches" ? { chunks: [], llm_prompt: EMPTY } : notes(900));
  for (const [bytes, omitted, none] of [[16, "Output omitted.", "No results."], [1, "!", "-"]]) {
    const [, tool] = await adapterRecall(sb, "recall our decision", { max_bytes: bytes, max_lines: 1 });
    const [, emptyTool] = await adapterRecall(sb, "no matches", { max_bytes: bytes, max_lines: 1 });
    assert.equal(tool, omitted);
    assert.equal(emptyTool, none);
    const env = { HYDRADB_OPENCODE_TOOL_BYTES: String(bytes), HYDRADB_OPENCODE_TOOL_LINES: "1" };
    assert.equal((await sb.run(["query", "recall our decision"], { env })).stdout, omitted);
    assert.equal((await sb.run(["query", "no matches"], { env })).stdout, none);
  }
});
