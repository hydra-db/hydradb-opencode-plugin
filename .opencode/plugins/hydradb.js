import path from "node:path"
import { fileURLToPath } from "node:url"
import { tool } from "@opencode-ai/plugin"
import { createEngineRunner } from "../../scripts/lib/engine-runner.mjs"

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

/**
 * HydraDB memory for OpenCode: prompt-time recall injected into the system
 * prompt, plus automatic workspace sync and turn capture over the same shared
 * engine used by the Claude Code / Codex / Cursor plugins.
 */
export const HydraDB = async () => {
  /**
   * Recalled context awaiting injection. Keyed single value, not a per-session
   * map: system.transform's sessionID is optional and often undefined, so it
   * cannot reliably match the chat.message key. A turn recalls then immediately
   * injects, so last-write-wins is correct for the active turn.
   */
  let pending = ""

  /**
   * Latest assistant text per session, assembled from streamed text parts and
   * consumed at session.idle so the completed reply is saved alongside the
   * prompt. Reset when a new user turn arrives so one turn is captured once.
   */
  const assistantText = new Map()

  return {
    // Agent-invocable recall tool. More reliable than experimental context
    // injection, which does not reach the model in headless `opencode run`.
    tool: {
      hydradb_recall: tool({
        description:
          "Recall relevant long-term memory and knowledge from HydraDB for a query. " +
          "Use before answering anything that may depend on prior conversations, decisions, or stored docs.",
        args: { query: tool.schema.string().describe("What to recall from HydraDB") },
        async execute({ query }) {
          const ctx = parseContext(
            await engine.run("user-prompt-submit", JSON.stringify({ session_id: "tool", prompt: query }), {
              lane: turnLane("tool"),
              late: SKIP_RECALL,
            })
          )
          return ctx || "No relevant HydraDB context found."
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
        const assistant = assistantText.get(sessionID) ?? ""
        assistantText.delete(sessionID)
        engine.start("stop", JSON.stringify({ session_id: sessionID, last_assistant_message: assistant }), {
          lane: turnLane(sessionID),
        })
      }
    },

    "chat.message": async (input, output) => {
      const sessionID = input?.sessionID ?? output?.message?.sessionID ?? ""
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
      if (ctx) pending = ctx
    },

    "experimental.chat.system.transform": async (_input, output) => {
      if (pending) {
        output.system.push(pending)
        pending = ""
      }
    },
  }
}
