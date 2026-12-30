// The host this copy of the HydraDB engine runs under. Every other file in scripts/ is the
// same in each HydraDB coding-agent plugin; this one is what differs between them.
export const HOST = Object.freeze({
  // The host's name in what the plugin stores: memory titles and the session transcript heading.
  name: "OpenCode",
  // The `source` stamped on synced workspace files. Nothing reads it back: sync and delete
  // match files by their `claude-file:` ids, which stay the same on every host.
  source: "opencode-plugin",
  // The legacy environment prefix this host's users set (CONTRACT §1), read after HYDRADB_*.
  // Empty when the host has none.
  envPrefix: "",
  // The `--agent` id for `npx @hydradb/setup init`, printed in the no-API-key setup choice.
  // "generic" where the setup tool has no id for this host.
  setupAgent: "generic",
  toolOutput: Object.freeze({ bytes: 50 * 1024, lines: 2000 })
});

export function toolOutputLimit(overrides = {}) {
  return {
    bytes: Number.isSafeInteger(overrides.bytes) && overrides.bytes >= 0 ? overrides.bytes : HOST.toolOutput.bytes,
    lines: Number.isSafeInteger(overrides.lines) && overrides.lines >= 0 ? overrides.lines : HOST.toolOutput.lines
  };
}
