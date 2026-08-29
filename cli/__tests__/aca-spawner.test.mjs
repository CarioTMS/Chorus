import { describe, it, expect, vi } from "vitest";
import {
  AcaSpawner,
  RemoteRunHandle,
  killRemoteRun,
  parseSseFrames,
} from "../aca-spawner.mjs";
import { selectSpawner } from "../spawner-select.mjs";
import { KNOWN_AGENTS } from "../daemon-agent.mjs";

/** Turn SSE text into the byte stream `fetch` would hand back. */
function sseBody(text) {
  return (async function* () {
    for (const piece of text.split("|CHUNK|")) yield new TextEncoder().encode(piece);
  })();
}

function frame(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

const RUN = "resp_abc123";
const CONV = "chorus-idea-uuid";

function happyStream({ resumed = false, deltas = ["Hello ", "world"], terminal = "response.completed" } = {}) {
  return (
    frame("response.created", {
      type: "response.created",
      response: { id: RUN, conversation: { id: CONV }, cario_conversation_resumed: resumed },
    }) +
    ": keep-alive\n\n" +
    deltas.map((d) => frame("response.output_text.delta", { delta: d })).join("") +
    frame(terminal, { type: terminal })
  );
}

function spawnerWith(sse, overrides = {}) {
  const calls = [];
  const fetchImpl = vi.fn(async (url, init) => {
    calls.push({ url, init });
    if (String(url).endsWith("/cancel")) return { ok: true, status: 200, text: async () => "" };
    return { ok: true, status: 200, body: sseBody(sse), text: async () => "" };
  });
  const spawner = new AcaSpawner({
    baseUrl: "https://frontdoor.test",
    audience: "api://frontdoor",
    fetchImpl,
    getTokenFn: async () => "test-token",
    textIdleMs: 0,
    ...overrides,
  });
  return { spawner, fetchImpl, calls };
}

describe("selection seam", () => {
  it("accepts aca as an agent type and returns the remote spawner", () => {
    expect(KNOWN_AGENTS).toContain("aca");
    expect(selectSpawner("aca")).toBeInstanceOf(AcaSpawner);
  });

  it("leaves the transcript probe non-authoritative, since it describes local sessions only", () => {
    expect(selectSpawner("aca").sessionDecision).toEqual({ probeIsAuthoritative: false });
  });

  it("still returns the local backends unchanged", () => {
    expect(selectSpawner("codex")).not.toBeInstanceOf(AcaSpawner);
    expect(selectSpawner("claude-code")).not.toBeInstanceOf(AcaSpawner);
  });
});

describe("wake", () => {
  it("submits exactly one run and returns 0 for a completed one", async () => {
    const { spawner, fetchImpl } = spawnerWith(happyStream());

    const result = await spawner.wake({ prompt: "do it", sessionId: CONV });

    const submits = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith("/v1/responses"));
    expect(submits).toHaveLength(1);
    expect(result.exitCode).toBe(0);
    expect(result.sessionId).toBe(CONV);
    expect(result.backendSessionId).toBe(RUN);
  });

  it("sends the Chorus session id as the conversation, so no local mapping is needed", async () => {
    const { spawner, calls } = spawnerWith(happyStream());

    await spawner.wake({ prompt: "do it", sessionId: CONV });

    expect(JSON.parse(calls[0].init.body)).toMatchObject({ conversation: CONV, input: "do it", stream: true });
  });

  it("reports new-vs-resume from the backend rather than guessing", async () => {
    const fresh = await spawnerWith(happyStream({ resumed: false })).spawner.wake({ prompt: "p", sessionId: CONV });
    const resumed = await spawnerWith(happyStream({ resumed: true })).spawner.wake({ prompt: "p", sessionId: CONV });

    expect(fresh.isNew).toBe(true);
    expect(resumed.isNew).toBe(false);
  });

  it("delivers text during the run, not only at the end", async () => {
    const seen = [];
    const { spawner } = spawnerWith(happyStream());

    await spawner.wake({
      prompt: "p",
      sessionId: CONV,
      onMessage: (m) => seen.push(m),
    });

    expect(seen.length).toBeGreaterThan(0);
    const text = seen.map((m) => m.message.content[0].text).join("");
    expect(text).toBe("Hello world");
    // The dialect the transcript relay already reads — no shared code taught a new one.
    expect(seen[0]).toMatchObject({ type: "assistant", session_id: CONV, message: { role: "assistant" } });
  });

  it("reports a failed run with a non-zero exit code", async () => {
    const { spawner } = spawnerWith(happyStream({ terminal: "response.failed" }));

    expect((await spawner.wake({ prompt: "p", sessionId: CONV })).exitCode).toBe(1);
  });

  it("reports a cancelled run as non-zero so the turn is not called clean", async () => {
    const { spawner } = spawnerWith(happyStream({ terminal: "response.incomplete" }));

    expect((await spawner.wake({ prompt: "p", sessionId: CONV })).exitCode).toBe(1);
  });

  it("does not claim success when the stream ends with no terminal frame", async () => {
    const { spawner } = spawnerWith(
      frame("response.created", { response: { id: RUN, conversation: { id: CONV } } })
    );

    expect((await spawner.wake({ prompt: "p", sessionId: CONV })).exitCode).toBe(1);
  });
});

describe("onChild — the turn lifecycle gate", () => {
  it("fires once with a remote handle as soon as the run exists", async () => {
    const children = [];
    const { spawner } = spawnerWith(happyStream());

    await spawner.wake({ prompt: "p", sessionId: CONV, onChild: (c) => children.push(c) });

    expect(children).toHaveLength(1);
    expect(children[0]).toBeInstanceOf(RemoteRunHandle);
    expect(children[0].runId).toBe(RUN);
  });

  it("fires before the run ends, or every turn would strand in pending", async () => {
    const order = [];
    const { spawner } = spawnerWith(happyStream());

    await spawner.wake({
      prompt: "p",
      sessionId: CONV,
      onChild: () => order.push("child"),
      onMessage: () => order.push("message"),
    });

    expect(order[0]).toBe("child");
  });

  it("survives a throwing handler rather than failing the wake", async () => {
    const { spawner } = spawnerWith(happyStream());

    const result = await spawner.wake({
      prompt: "p",
      sessionId: CONV,
      onChild: () => {
        throw new Error("boom");
      },
    });

    expect(result.exitCode).toBe(0);
  });
});

describe("interrupt", () => {
  it("stops the run through the front door", async () => {
    const { spawner, fetchImpl } = spawnerWith(happyStream());
    let handle;
    await spawner.wake({ prompt: "p", sessionId: CONV, onChild: (c) => (handle = c) });

    await killRemoteRun(handle, {});

    const cancels = fetchImpl.mock.calls.filter(([url]) => String(url).endsWith(`/v1/responses/${RUN}/cancel`));
    expect(cancels).toHaveLength(1);
    expect(cancels[0][1].method).toBe("POST");
  });

  it("reports failure without throwing into the control path", async () => {
    const spawner = new AcaSpawner({
      baseUrl: "https://frontdoor.test",
      audience: "api://frontdoor",
      getTokenFn: async () => "t",
      fetchImpl: async () => ({ ok: false, status: 502, text: async () => "gateway" }),
    });
    const handle = new RemoteRunHandle({
      runId: RUN,
      conversationId: CONV,
      stop: () => spawner.fetchImpl().then((r) => {
        if (!r.ok) throw new Error("cancel failed");
      }),
    });

    await expect(killRemoteRun(handle, {})).resolves.toMatchObject({ killed: false });
  });

  it("leaves a real subprocess to the process-tree killer", async () => {
    // A local child has a pid and no kill capability of its own; the remote path must not
    // swallow it, or interrupting the local backends would silently stop working.
    const result = await killRemoteRun({ pid: undefined }, { logger: { warn() {} } });

    expect(result).toMatchObject({ signaled: false });
  });
});

describe("configuration and failure handling", () => {
  it("refuses to wake without an endpoint rather than half-starting", async () => {
    const spawner = new AcaSpawner({ baseUrl: "", audience: "", logger: { error() {}, warn() {} } });

    const result = await spawner.wake({ prompt: "p", sessionId: CONV });

    expect(result.exitCode).toBeNull();
  });

  it("does not report a run when the token cannot be acquired", async () => {
    const onChild = vi.fn();
    const spawner = new AcaSpawner({
      baseUrl: "https://frontdoor.test",
      audience: "api://frontdoor",
      logger: { error() {}, warn() {} },
      getTokenFn: async () => {
        throw new Error("not logged in");
      },
    });

    const result = await spawner.wake({ prompt: "p", sessionId: CONV, onChild });

    expect(result.exitCode).toBeNull();
    expect(onChild).not.toHaveBeenCalled();
  });

  it("does not report a run when the front door rejects the submit", async () => {
    const onChild = vi.fn();
    const spawner = new AcaSpawner({
      baseUrl: "https://frontdoor.test",
      audience: "api://frontdoor",
      logger: { error() {}, warn() {} },
      getTokenFn: async () => "t",
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => "unauthorized" }),
    });

    const result = await spawner.wake({ prompt: "p", sessionId: CONV, onChild });

    expect(result.exitCode).toBeNull();
    expect(onChild).not.toHaveBeenCalled();
  });
});

describe("SSE parsing", () => {
  it("skips keep-alive comments the front door sends during a quiet run", async () => {
    const frames = [];
    for await (const f of parseSseFrames(sseBody(": keep-alive\n\n" + frame("response.completed", { ok: true })))) {
      frames.push(f);
    }

    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe("response.completed");
  });

  it("reassembles a frame split across chunk boundaries", async () => {
    const whole = frame("response.output_text.delta", { delta: "x" });
    const split = whole.slice(0, 12) + "|CHUNK|" + whole.slice(12);
    const frames = [];
    for await (const f of parseSseFrames(sseBody(split))) frames.push(f);

    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0].data).delta).toBe("x");
  });
});
