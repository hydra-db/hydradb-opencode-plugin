import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { tool } from "@opencode-ai/plugin"
import { fitsOutput } from "../../scripts/lib/context-format.mjs"
import { createEngineRunner } from "../../scripts/lib/engine-runner.mjs"
import { toolOutputLimit } from "../../scripts/lib/host.mjs"

/** Repo root resolved from this plugin file (.opencode/plugins/ -> ../../). */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

/**
 * The shared HydraDB engine, started without blocking OpenCode: recall is awaited (with a time
 * limit), capture and sync run in the background. One session's recall and capture run in order.
 */
const engine = createEngineRunner({ env: () => ({ ...process.env, CLAUDE_PLUGIN_ROOT: ROOT }) })
const turnLane = (sessionID) => `turn:${sessionID}`
/** A prompt whose recall time ran out is still recorded for its turn's capture, without recall. */
const SKIP_RECALL = { HYDRADB_AUTO_RECALL: "false" }

/** Extract the injected context string from an engine hook payload. */
function parseContext(out) {
  for (const line of out.trim().split("\n")) {
    try {
      const parsed = JSON.parse(line)
      const ctx = parsed?.hookSpecificOutput?.additionalContext ?? parsed?.additional_context
      if (ctx) return ctx
    } catch {
      /* non-JSON engine line */
    }
  }
  return ""
}

async function hasLocalQuerySkill(directory, worktree) {
  const boundary = worktree && path.resolve(worktree)
  for (let dir = directory && path.resolve(directory); dir;) {
    const files = ["skill", "skills"].map((folder) => path.join(dir, ".opencode", folder, "hydradb-query", "SKILL.md"))
    const present = await Promise.all(files.map((file) => fs.stat(file).then((info) => info.isFile(), () => false)))
    if (present.some(Boolean)) return true
    const parent = path.dirname(dir)
    if (!boundary || dir === boundary || dir === parent || !dir.startsWith(`${boundary}${boundary.endsWith(path.sep) ? "" : path.sep}`)) break
    dir = parent
  }
  return false
}

/**
 * HydraDB memory for OpenCode: prompt-time recall injected into the system
 * prompt, plus automatic workspace sync and turn capture over the same shared
 * engine used by the Claude Code / Codex / Cursor plugins.
 */
export const HydraDB = async ({ directory, worktree } = {}) => {
  const pending = new Map()
  let outputLimit = toolOutputLimit()

  /**
   * Latest assistant text per session, assembled from streamed text parts and
   * consumed at session.idle so the completed reply is saved alongside the
   * prompt. Reset when a new user turn arrives so one turn is captured once.
   */
  const assistantText = new Map()

  return {
    config: async (input) => {
      outputLimit = toolOutputLimit({ bytes: input.tool_output?.max_bytes, lines: input.tool_output?.max_lines })
      const skillPath = path.join(ROOT, ".opencode", "skills", "hydradb-query")
      const paths = input.skills?.paths ?? []
      if (!paths.includes(skillPath) && !await hasLocalQuerySkill(directory, worktree)) {
        input.skills = { ...input.skills, paths: [...paths, skillPath] }
      }
    },

    "shell.env": async (_input, output) => {
      output.env.HYDRADB_OPENCODE_TOOL_BYTES = String(outputLimit.bytes)
      output.env.HYDRADB_OPENCODE_TOOL_LINES = String(outputLimit.lines)
    },

    tool: {
      hydradb_recall: tool({
        description:
          "Recall relevant long-term memory and knowledge from HydraDB for a query. " +
          "Use before answering anything that may depend on prior conversations, decisions, or stored docs.",
        args: { query: tool.schema.string().describe("What to recall from HydraDB") },
        async execute({ query }) {
          const limit = outputLimit
          const ctx = parseContext(
            await engine.run("user-prompt-submit", JSON.stringify({
              session_id: "tool",
              prompt: query,
              opencode_recall_tool: true,
              opencode_tool_output: limit,
            }), {
              lane: turnLane("tool"),
              late: SKIP_RECALL,
            })
          )
          if (ctx && fitsOutput(ctx, limit)) return ctx
          const notices = ctx.startsWith("<hydradb-status>")
            ? ["Setup required.", "Setup.", "!"]
            : ctx
              ? ["Output omitted.", "Omitted.", "!"]
              : ["No relevant HydraDB context found.", "No results.", "None.", "-"]
          return notices.find((text) => fitsOutput(text, limit)) ?? ""
        },
      }),
    },

    event: async ({ event }) => {
      if (event?.type === "file.edited") {
        const file = event.properties?.file ?? event.properties?.path
        engine.start("post-tool-use", JSON.stringify({ tool_input: { file_path: file } }))
      } else if (event?.type === "message.part.updated") {
        // Parts arrive with the full current text; keep the latest per session.
        const part = event.properties?.part
        if (part?.type === "text" && typeof part.text === "string") {
          assistantText.set(part.sessionID ?? part.sessionId ?? "", part.text)
        }
      } else if (event?.type === "session.idle") {
        const sessionID = event.properties?.sessionID ?? ""
        pending.delete(sessionID)
        const assistant = assistantText.get(sessionID) ?? ""
        assistantText.delete(sessionID)
        engine.start("stop", JSON.stringify({ session_id: sessionID, last_assistant_message: assistant }), {
          lane: turnLane(sessionID),
        })
      }
    },

    "chat.message": async (input, output) => {
      const sessionID = input?.sessionID ?? output?.message?.sessionID ?? ""
      const turn = { context: "" }
      if (sessionID) pending.set(sessionID, turn)
      assistantText.set(sessionID, "")
      const prompt = (output?.parts ?? [])
        .map((p) => p?.text ?? "")
        .join(" ")
        .trim()
      if (!prompt) return
      const ctx = parseContext(
        await engine.run("user-prompt-submit", JSON.stringify({ session_id: sessionID, prompt }), {
          lane: turnLane(sessionID),
          late: SKIP_RECALL,
        })
      )
      if (pending.get(sessionID) === turn) turn.context = ctx
    },

    "experimental.chat.system.transform": async (input, output) => {
      const sessionID = input?.sessionID
      const context = pending.get(sessionID)?.context
      if (!context) return
      output.system.push(context)
    },
  }
}
