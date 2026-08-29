// cli/aca-spawner.mjs
// Backend: the Cario coding agent, reached over HTTP through its front door.
//
// This spawner starts no process and mounts no share. The front door owns the run —
// it starts one Container Apps job execution, relays that execution's events, and
// stops it on request — so the daemon needs the endpoint and its own caller identity
// and nothing else. No ARM permissions, no storage credentials, no file share.
//
// The front door speaks the OpenAI Responses protocol; this file is a client of that
// public contract, not of anything Chorus-shaped inside it.
//
// Plain ESM, zero new deps: the caller token comes from the Azure CLI already used to
// reach the estate, injected for tests.

import { spawn } from "node:child_process";
import { killProcessTree } from "./process-killer.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };

/** Coalescing window for streamed text. See `#flush` — one transcript row per burst, not per token. */
const DEFAULT_TEXT_IDLE_MS = 750;

/**
 * Ask Entra for a token as the daemon's OWN application, via client credentials.
 *
 * This is the identity the front door should be told about. A token from the Azure CLI
 * carries the CLI's first-party app id, so allow-listing it would admit anything able to
 * run `az` on any machine — the grant would not describe this daemon at all. A dedicated
 * app registration gives a distinct app id to allow-list and to revoke on its own.
 *
 * A form POST, so no dependency: MSAL would buy refresh and cache handling that a
 * per-wake token does not need.
 *
 * @param {{ tenantId: string, clientId: string, clientSecret: string, audience: string,
 *           fetchImpl?: typeof fetch }} o
 * @returns {Promise<string>}
 */
export async function getEntraClientCredentialsToken({
  tenantId,
  clientId,
  clientSecret,
  audience,
  fetchImpl = globalThis.fetch,
}) {
  const scope = audience.endsWith("/.default") ? audience : `${audience.replace(/\/+$/, "")}/.default`;
  const response = await fetchImpl(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope,
    }).toString(),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    // Never echo the response body: a token endpoint's error can carry request context.
    throw new Error(`client-credentials token request failed (${response.status}): ${payload.error ?? "no token"}`);
  }
  return payload.access_token;
}

/**
 * Ask the Azure CLI for a token for the front door's audience.
 *
 * Development convenience, not the production shape, for three reasons of increasing
 * seriousness.
 *
 * The token's app id is the CLI's rather than this daemon's, so allow-listing it admits
 * every caller that can run `az`. It stops working when the operator's login goes stale —
 * silently, because cached tokens for other audiences keep succeeding.
 *
 * And the one that is a correctness problem rather than a security or availability one:
 * the front door partitions sessions by the caller's object id, and a user-delegated token
 * carries the *person's*. So conversations belong to whoever is signed in. Change operator,
 * or run the daemon from a second machine under a different login, and every existing
 * conversation resolves to an empty session — the agent re-clones and the workspace is
 * lost. Continuity therefore requires a stable service identity, which makes
 * {@link getEntraClientCredentialsToken} a requirement for any real deployment rather than
 * a hardening step.
 *
 * The daemon authenticates as whoever is signed in, which is the whole point: its
 * identity is the isolation key the front door partitions sessions by, so two daemons
 * cannot see each other's runs. Shelling out keeps this dependency-free and means the
 * daemon holds no secret of its own — only a login it already has.
 *
 * @param {{ audience: string, spawnImpl?: typeof spawn }} o
 * @returns {Promise<string>}
 */
export function getAzureCliToken({ audience, spawnImpl = spawn }) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(
      "az",
      ["account", "get-access-token", "--resource", audience, "--query", "accessToken", "-o", "tsv"],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let out = "";
    let err = "";
    child.stdout?.on("data", (d) => (out += String(d)));
    child.stderr?.on("data", (d) => (err += String(d)));
    child.on("error", (e) => reject(new Error(`az not runnable: ${e.message}`)));
    child.on("close", (code) => {
      const token = out.trim();
      if (code === 0 && token) resolve(token);
      else reject(new Error(`az get-access-token failed (${code}): ${err.trim() || "no token"}`));
    });
  });
}

/**
 * Parse a Server-Sent Events byte stream into `{ event, data }` frames.
 *
 * Comment lines (`: keep-alive`) are skipped by design — the front door emits them so a
 * quiet run does not hit the ingress idle timeout, and a client that treated one as a
 * frame would see garbage every twenty seconds.
 *
 * @param {AsyncIterable<Uint8Array|string>} body
 * @returns {AsyncGenerator<{ event: string, data: string }>}
 */
export async function* parseSseFrames(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let split;
    while ((split = buffer.indexOf("\n\n")) !== -1) {
      const raw = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      let event = "message";
      const dataLines = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith(":")) continue; // comment / keep-alive
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) yield { event, data: dataLines.join("\n") };
    }
  }
}

/**
 * A handle to a run owned by the front door, standing where a `ChildProcess` stands for
 * the local backends. It is what `onChild` receives, so the waker can advance the turn
 * pending→running and the control handler has something to interrupt.
 *
 * It carries its own `kill()` because only this object knows which endpoint stops the
 * run; `killRemoteRun` below is the killer that honours it.
 */
export class RemoteRunHandle {
  /** @param {{ runId: string, conversationId: string, stop: () => Promise<void>, logger?: any }} o */
  constructor({ runId, conversationId, stop, logger = NOOP_LOGGER }) {
    this.runId = runId;
    this.conversationId = conversationId;
    this.remote = true;
    this.pid = null; // deliberately not a pid: there is no local process to signal
    this.stop = stop;
    this.logger = logger;
  }

  /** Invoked by {@link killRemoteRun}. Never throws into the control path. */
  async kill() {
    try {
      await this.stop();
      return { signaled: true, killed: true, escalated: false, remote: true };
    } catch (err) {
      this.logger.warn(`[Chorus] aca: stopping run ${this.runId} failed: ${err}`);
      return { signaled: false, killed: false, escalated: false, remote: true };
    }
  }
}

/**
 * Killer for the control handler's injectable `killer` seam.
 *
 * A remote run has no pid, so the default process killer would warn and no-op and the
 * interrupt would be silently ignored. Anything that knows how to stop itself is asked
 * to; everything else falls through to the process tree killer unchanged.
 *
 * @param {any} target
 * @param {{ sigintTimeoutMs?: number, logger?: any }} [opts]
 */
export async function killRemoteRun(target, opts = {}) {
  if (target && typeof target.kill === "function" && target.remote === true) {
    return target.kill(opts);
  }
  return killProcessTree(target, opts);
}

/**
 * Configuration:
 *
 *   CHORUS_ACA_FRONTDOOR_URL   front-door base URL
 *   CHORUS_ACA_AUDIENCE        token audience the front door validates
 *   CHORUS_ACA_MODEL           optional model name passed through to the agent
 *   CHORUS_ACA_TENANT_ID       \
 *   CHORUS_ACA_CLIENT_ID        > the daemon's own application; without these it falls
 *   CHORUS_ACA_CLIENT_SECRET   /  back to the operator's Azure CLI login (development only)
 *
 * The secret is a property of where this daemon runs, not of the design. Running on a
 * laptop, a client secret is the way to hold a service identity. In Azure the same app
 * registration is replaced by a managed identity and the secret disappears; in CI a
 * federated credential does the same with nothing to rotate. What matters in every case is
 * that the identity is a service rather than a person, because that is what keeps the
 * front door's isolation key — and therefore the conversation — stable.
 *
 * @typedef {Object} AcaSpawnerOptions
 * @property {string} [baseUrl]    Front-door base URL; defaults to CHORUS_ACA_FRONTDOOR_URL.
 * @property {string} [audience]   Token audience; defaults to CHORUS_ACA_AUDIENCE.
 * @property {string} [model]      Optional model name passed through to the agent.
 * @property {typeof fetch} [fetchImpl]
 * @property {(o: { audience: string }) => Promise<string>} [getTokenFn]
 * @property {number} [textIdleMs]
 * @property {any} [logger]
 */

export class AcaSpawner {
  /** @param {AcaSpawnerOptions} [opts] */
  constructor(opts = {}) {
    // The daemon's on-disk transcript probe describes local Claude sessions and says
    // nothing about a conversation living in the front door's session store, so the
    // backend decides new-vs-resume and reports it.
    this.sessionDecision = { probeIsAuthoritative: false };

    this.baseUrl = (opts.baseUrl ?? process.env.CHORUS_ACA_FRONTDOOR_URL ?? "").replace(/\/+$/, "");
    this.audience = opts.audience ?? process.env.CHORUS_ACA_AUDIENCE ?? "";
    this.model = opts.model ?? process.env.CHORUS_ACA_MODEL ?? null;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    // The daemon's own application when one is configured, otherwise the operator's CLI
    // login. Configuring the first is what lets the front door allow-list this daemon
    // specifically rather than every caller that happens to use the Azure CLI.
    this.tenantId = opts.tenantId ?? process.env.CHORUS_ACA_TENANT_ID ?? "";
    this.clientId = opts.clientId ?? process.env.CHORUS_ACA_CLIENT_ID ?? "";
    this.clientSecret = opts.clientSecret ?? process.env.CHORUS_ACA_CLIENT_SECRET ?? "";
    this.getTokenFn = opts.getTokenFn ?? this.#defaultTokenSource();
    this.textIdleMs = opts.textIdleMs ?? DEFAULT_TEXT_IDLE_MS;
    this.logger = opts.logger ?? NOOP_LOGGER;

    // Set once the missing-continuity gap has been reported, so it is stated per spawner
    // rather than per wake. See the branch that sets it.
    this.warnedAboutContinuity = false;

    // Supplied to the control handler's killer seam, so an interrupt reaches the front
    // door's stop endpoint instead of a pid that does not exist.
    this.killer = killRemoteRun;
  }

  /** Client credentials when the daemon has an identity of its own; the CLI otherwise. */
  #defaultTokenSource() {
    if (this.tenantId && this.clientId && this.clientSecret) {
      return ({ audience }) =>
        getEntraClientCredentialsToken({
          tenantId: this.tenantId,
          clientId: this.clientId,
          clientSecret: this.clientSecret,
          audience,
          fetchImpl: this.fetchImpl,
        });
    }
    return getAzureCliToken;
  }

  /**
   * Submit one run and relay it until it ends.
   *
   * The Chorus session id is sent as the conversation id: the front door adopts a
   * caller-chosen identifier, so the daemon needs no mapping of its own and the next
   * wake on the same entity resumes the same agent workspace.
   *
   * @param {{ prompt: string, sessionId: string|null, isNew?: boolean, mcpConfigPath?: string,
   *           cwd?: string, onMessage?: (obj: any) => void, onChild?: (child: any) => void }} params
   * @returns {Promise<{ sessionId: string, backendSessionId: string|null, exitCode: number|null, isNew: boolean }>}
   */
  async wake({ prompt, sessionId, onMessage, onChild }) {
    const anchor = typeof sessionId === "string" ? sessionId : "";
    if (!this.baseUrl || !this.audience) {
      this.logger.error(
        "[Chorus] aca: CHORUS_ACA_FRONTDOOR_URL and CHORUS_ACA_AUDIENCE must be set; not waking"
      );
      return { sessionId: anchor, backendSessionId: null, exitCode: null, isNew: false };
    }

    let token;
    try {
      token = await this.getTokenFn({ audience: this.audience });
    } catch (err) {
      this.logger.error(`[Chorus] aca: could not acquire a caller token: ${err}`);
      return { sessionId: anchor, backendSessionId: null, exitCode: null, isNew: false };
    }

    const body = { input: prompt, stream: true };
    if (anchor) body.conversation = anchor;
    if (this.model) body.model = this.model;

    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      this.logger.error(`[Chorus] aca: submit failed: ${err}`);
      return { sessionId: anchor, backendSessionId: null, exitCode: null, isNew: false };
    }

    if (!response.ok || !response.body) {
      const detail = await safeText(response);
      this.logger.error(`[Chorus] aca: submit rejected (${response.status}): ${detail}`);
      return { sessionId: anchor, backendSessionId: null, exitCode: null, isNew: false };
    }

    return this.#relay({ response, anchor, token, onMessage, onChild });
  }

  /** Consume the SSE stream, reporting progress as it arrives and the outcome at the end. */
  async #relay({ response, anchor, token, onMessage, onChild }) {
    let runId = null;
    let conversationId = anchor || null;
    let isNew = true;
    let outcome = null;
    let pending = "";
    let flushTimer = null;

    const emit = (text) => {
      if (!text || !onMessage) return;
      try {
        // The Claude Code stream-json dialect, which the transcript relay already reads.
        // Speaking an existing dialect keeps the mapping inside this backend instead of
        // teaching shared code a third one.
        onMessage({
          type: "assistant",
          session_id: conversationId ?? anchor,
          message: { role: "assistant", content: [{ type: "text", text }] },
        });
      } catch (err) {
        this.logger.warn(`[Chorus] onMessage handler threw: ${err}`);
      }
    };

    const flush = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      const text = pending;
      pending = "";
      emit(text);
    };

    // Deltas arrive token-sized; one transcript row each would be unreadable. Coalescing
    // on an idle gap keeps the transcript live during the run — which is the point — while
    // posting whole thoughts rather than fragments.
    const scheduleFlush = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = setTimeout(flush, this.textIdleMs);
      if (typeof flushTimer.unref === "function") flushTimer.unref();
    };

    try {
      for await (const frame of parseSseFrames(response.body)) {
        let payload;
        try {
          payload = JSON.parse(frame.data);
        } catch {
          continue; // a frame we cannot read is not a reason to fail the run
        }

        if (frame.event === "response.created") {
          runId = payload?.response?.id ?? runId;
          conversationId = payload?.response?.conversation?.id ?? conversationId;
          if (typeof payload?.response?.cario_conversation_resumed === "boolean") {
            isNew = !payload.response.cario_conversation_resumed;
          } else if (anchor && !this.warnedAboutContinuity) {
            // Once per spawner, not once per wake. A warning that repeats every turn stops
            // being read by the third one, and this describes a deployment gap that does
            // not change between wakes — so saying it once keeps it legible.
            this.warnedAboutContinuity = true;
            // The field is absent, so this front door predates it — and the commit that
            // added it is the one after the commit that made a caller-chosen conversation
            // id persist. A front door without the first very likely lacks the second, in
            // which case it reads our id and stores under its own, and every wake silently
            // starts a new conversation while reporting continuity. That failure is
            // invisible from here: runs succeed, the agent just re-clones every time. Say
            // so once rather than let it be discovered as "the agent never remembers".
            this.logger.warn(
              "[Chorus] aca: front door did not report cario_conversation_resumed; it predates " +
                "caller-chosen conversation ids, so this session may not resume and the agent may " +
                "re-clone on every wake. Deploy a front door at or after the conversation-id fix."
            );
          }
          // The run exists and the job execution has started — the same instant the local
          // backends report a spawned subprocess. The waker advances the turn
          // pending→running here, so a run that never reached this point never claims to
          // have started.
          this.#announce({ runId, conversationId, token, onChild });
        } else if (frame.event === "response.output_text.delta") {
          if (typeof payload?.delta === "string") {
            pending += payload.delta;
            scheduleFlush();
          }
        } else if (frame.event === "cario.events_dropped") {
          this.logger.warn(
            `[Chorus] aca: front door reported ${payload?.dropped_total ?? "?"} dropped agent updates; ` +
              "the transcript for this turn is incomplete"
          );
        } else if (TERMINAL_EVENTS.has(frame.event)) {
          outcome = frame.event;
          flush();
        }
      }
    } catch (err) {
      this.logger.error(`[Chorus] aca: event stream failed for run ${runId ?? "(unstarted)"}: ${err}`);
      flush();
      return { sessionId: anchor, backendSessionId: runId, exitCode: 1, isNew };
    }

    flush();

    // Map the run's real outcome onto an exit code, because that is what the waker
    // classifies on: 0 is a clean turn, anything else is reported as interrupted.
    const exitCode = outcome === "response.completed" ? 0 : 1;
    if (outcome !== "response.completed") {
      this.logger.warn(`[Chorus] aca: run ${runId ?? "(unknown)"} ended as ${outcome ?? "no terminal event"}`);
    }
    return { sessionId: anchor, backendSessionId: runId, exitCode, isNew };
  }

  /** Hand the run to the waker exactly once, with the means to stop it. */
  #announce({ runId, conversationId, token, onChild }) {
    if (!onChild || !runId || this.announced === runId) return;
    this.announced = runId;
    const handle = new RemoteRunHandle({
      runId,
      conversationId,
      logger: this.logger,
      stop: async () => {
        const res = await this.fetchImpl(`${this.baseUrl}/v1/responses/${runId}/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        });
        if (!res.ok) throw new Error(`cancel returned ${res.status}: ${await safeText(res)}`);
      },
    });
    try {
      onChild(handle);
    } catch (err) {
      this.logger.warn(`[Chorus] onChild handler threw: ${err}`);
    }
  }
}

/** Frames that end a run. `response.incomplete` covers cancellation and the stream deadline. */
const TERMINAL_EVENTS = new Set(["response.completed", "response.failed", "response.incomplete"]);

async function safeText(response) {
  try {
    return (await response.text()).slice(0, 500);
  } catch {
    return "(no body)";
  }
}
