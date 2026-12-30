<p align="center">
  <img src="https://raw.githubusercontent.com/hydra-db/hydradb-opencode-plugin/main/assets/icon.png" width="96" alt="HydraDB" />
</p>

# HydraDB OpenCode Plugin

Persistent, cross-session memory for [OpenCode](https://opencode.ai/docs/plugins/),
powered by [HydraDB](https://hydradb.com).

Unlike the MCP integration (pull-only tools the agent may call), this is a
native OpenCode **plugin**: it hooks the session lifecycle to **automatically**
recall relevant context at prompt time, sync workspace docs, and capture turns -
the same behavior as the Claude Code / Codex / Cursor plugins, on the same shared
engine (`scripts/plugin.mjs`).

## What it does

| OpenCode surface | Engine action |
|---|---|
| **`hydradb_recall` tool** (agent-invocable) | recall memory/knowledge for a query, returned to the agent |
| `event` -> `file.edited` | incremental workspace sync (`post-tool-use`) |
| `event` -> `session.idle` | capture the completed turn (`stop`) |
| `chat.message` + `experimental.chat.system.transform` | automatic recall in the system prompt |
| `hydradb-query` skill | run a focused HydraDB query in OpenCode's shell tool |

The **`hydradb_recall` tool** works independently of system prompt injection.
The system hook only injects when OpenCode supplies the matching session ID.

Tool calls need approval: run with `--auto` (auto-approve) or approve
`hydradb_recall` interactively, e.g.:

```bash
opencode run --auto "What did we decide? Use hydradb_recall."
```

## Prerequisites

- [Bun](https://bun.sh) (OpenCode's runtime) and Node.js >= 18
- A HydraDB account: API key + database ([hydradb.com](https://hydradb.com))

## Install

The plugin file lives in `.opencode/plugins/`. For local use, place this repo so
OpenCode can load `.opencode/plugins/hydradb.js`; or publish it and reference it
in `opencode.json` (see `opencode.json.example`):

```json
{ "plugin": ["hydradb-opencode-plugin"] }
```

Set credentials (resolved by the shared engine, same as the other plugins):

```bash
export HYDRADB_API_KEY="your-api-key"
export HYDRADB_DATABASE="your-database"
```

## Configuration

Config keys, env overrides, and capture/search/ingest modes are identical to the
other HydraDB plugins - see `config.example.json`.

## Recall output

The system prompt, the recall tool, and the query skill use HydraDB's own
rendering, with credentials redacted inside `<hydradb-context>`. There is no
default plugin length limit for that system context. Set `maxContextChars` (or
`HYDRADB_MAX_CONTEXT_CHARS`) to explicitly limit the system prompt and recall
tool contexts.

The recall tool and the skill's plain `query` command respect OpenCode's tool
output limits (50 KiB and 2,000 lines by default). If a response does not fit,
they show complete results where possible and say what was omitted. Use `read`
with an offset and limit on the named file in `.hydradb-plugin-data/recall/`.
The plugin uses private files and prunes old ones after seven days when saving
another overflow response. Very small limits may only fit an omission notice;
use terminal `query --json` for the full block in that case.

Run `node scripts/plugin.mjs query --json "your question"` in a terminal for
structured output. For model-facing text, read `additionalContext` rather than
the compatibility `memory.chunks` and `knowledge.chunks` previews. In an
OpenCode skill, use plain `query` so the shell can return a bounded block rather
than truncate the JSON document.

The plugin registers the bundled `hydradb-query` skill automatically unless the
project already has a skill at `.opencode/skills/hydradb-query/SKILL.md` (or the
singular `skill` directory). For duplicates discovered through other skill
paths, use distinct names; OpenCode resolves those collisions.

## MCP alternative

If you only want pull-style recall (agent-invoked tools), skip the plugin and add
the MCP server instead: `opencode mcp add hydradb --url https://mcp.hydradb.com`.
The plugin and MCP can be used together.

## HydraDB API

The plugin calls the HydraDB v2 API. For the API reference, see
[docs.hydradb.com/api-reference/v2](https://docs.hydradb.com/api-reference/v2).

## License

Apache-2.0 - Copyright (c) 2026 HydraDB

## Offline behavioral tests

Run the query and metadata regression tests with Node.js:

```bash
node --test tests/openapi-query.test.mjs
```
