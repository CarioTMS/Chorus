// cli/spawner-select.mjs
// Backend selection seam: maps the resolved agent type (daemon-agent.mjs) to a
// concrete Spawner instance. This is the ONLY place the daemon branches on the
// backend — the wake pipeline above it (queue, waker, directed delivery, headless
// guard, reporters) stays backend-agnostic and drives whichever spawner is
// injected purely through the shared wake(...) contract.
//
// The function is TOTAL: resolveAgentType has already rejected unknown values
// before this runs, so an unrecognized type here is not a user error path — we
// fall back to the safe default (claude-code) rather than throw.

import { AcaSpawner } from "./aca-spawner.mjs";
import { ClaudeSpawner } from "./claude-spawner.mjs";
import { CodexSpawner } from "./codex-spawner.mjs";
import { KiroSpawner } from "./kiro-spawner.mjs";

/**
 * Construct the spawner backend for `agentType`.
 * @param {string} agentType  "claude-code" | "codex" | "kiro" | "aca" (already validated upstream).
 * @param {{ logger?: any, permissionMode?: "chorus"|"yolo", creds?: { url: string, apiKey: string } }} [opts]
 * @returns {import("./codex-spawner.mjs").Spawner}
 */
export function selectSpawner(agentType, opts = {}) {
  const { logger, permissionMode, creds } = opts;
  if (agentType === "aca") {
    // Remote backend: no subprocess, no share. Takes neither permissionMode (the run's
    // sandbox is the job container) nor creds (it authenticates as its own caller
    // identity), so passing them would only imply an influence it does not have.
    return new AcaSpawner({ logger });
  }
  if (agentType === "codex") {
    return new CodexSpawner({ logger, permissionMode, creds });
  }
  if (agentType === "kiro") {
    return new KiroSpawner({ logger, permissionMode, creds });
  }
  return new ClaudeSpawner({ logger, permissionMode, creds });
}
