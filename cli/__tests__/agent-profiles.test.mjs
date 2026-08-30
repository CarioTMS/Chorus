import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  applyProfileReconciliation,
  JsonFileProfileStore,
  planProfileReconciliation,
  validateProfileManifest,
} from "../agent-profiles.mjs";
import { runAgentProfiles } from "../agent-profiles-command.mjs";

function profile(overrides = {}) {
  return {
    key: "dev-1",
    displayName: "Developer One",
    role: "developer_agent",
    personaBundle: "developer",
    skillBundle: "developer",
    defaultModel: "gpt-5.6-sol",
    modelAllowlist: ["gpt-5.6-sol", "gpt-5.6-terra"],
    workspaceNamespace: "dev-1",
    daemonDirectoryKey: "dev-1",
    enabledEnvironments: ["test"],
    enabled: true,
    ...overrides,
  };
}

function manifest(profiles = [profile()]) {
  return { apiVersion: "chorus.ai/v1alpha1", kind: "AgentProfileFleet", profiles };
}

class MemoryStore {
  constructor(items = [], { failCreate = new Set(), failUpdate = new Set() } = {}) {
    this.items = structuredClone(items);
    this.failCreate = failCreate;
    this.failUpdate = failUpdate;
    this.list = vi.fn(async () => structuredClone(this.items));
    this.create = vi.fn(async (item) => {
      if (this.failCreate.has(item.key)) {
        throw new Error("apiKey=cho_sensitive authorization=Bearer_private password=hunter2 Bearer eyJhbGciOiJIUzI1NiJ9.SECRETPAYLOAD.sig cho_live_9f3aSECRETKEY");
      }
      this.items.push(structuredClone(item));
    });
    this.update = vi.fn(async (key, item) => {
      if (this.failUpdate.has(key)) throw new Error("apiKey=cho_sensitive");
      const index = this.items.findIndex((entry) => entry.key === key);
      this.items[index] = structuredClone(item);
    });
  }
}

describe("agent profile manifest", () => {
  it("accepts and normalizes valid multi-profile input", () => {
    const input = manifest([
      profile(),
      profile({
        key: "pm-1",
        displayName: "Project Manager One",
        role: "pm_agent",
        personaBundle: "pm",
        skillBundle: "pm",
        defaultModel: "gpt-5.6-terra",
        modelAllowlist: ["gpt-5.6-terra"],
        workspaceNamespace: "pm-1",
        daemonDirectoryKey: "pm-1",
      }),
    ]);

    const result = validateProfileManifest(input);

    expect(result.valid).toBe(true);
    expect(result.manifest.profiles).toHaveLength(2);
    expect(result.manifest.profiles[0].modelAllowlist).toEqual(["gpt-5.6-sol", "gpt-5.6-terra"]);
  });

  it.each([
    ["duplicate keys", [profile(), profile({ key: "dev-1", displayName: "Other", workspaceNamespace: "other", daemonDirectoryKey: "other" })], "key"],
    ["duplicate names", [profile(), profile({ key: "other", displayName: "developer one", workspaceNamespace: "other", daemonDirectoryKey: "other" })], "displayName"],
    ["reused namespace", [profile(), profile({ key: "other", displayName: "Other", workspaceNamespace: "dev-1", daemonDirectoryKey: "other" })], "workspaceNamespace"],
    ["reused directory key", [profile(), profile({ key: "other", displayName: "Other", workspaceNamespace: "other", daemonDirectoryKey: "dev-1" })], "daemonDirectoryKey"],
    ["unknown role", [profile({ role: "owner" })], "role"],
    ["unknown persona bundle", [profile({ personaBundle: "sales" })], "personaBundle"],
    ["unknown skill bundle", [profile({ skillBundle: "root" })], "skillBundle"],
    ["empty allowlist", [profile({ modelAllowlist: [] })], "modelAllowlist"],
    ["default outside allowlist", [profile({ defaultModel: "grok-4.3" })], "defaultModel"],
  ])("rejects %s", (_name, profiles, path) => {
    const result = validateProfileManifest(manifest(profiles));
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => error.path.includes(path))).toBe(true);
  });

  it("rejects non-allowlisted credential fields without echoing their values", () => {
    const input = manifest([{
      ...profile(),
      apiKey: "cho_do-not-print",
      authorization: "Bearer private",
      password: "also-private",
    }]);
    const output = JSON.stringify(validateProfileManifest(input));

    expect(output).toContain("is not supported");
    expect(output).not.toContain("cho_do-not-print");
    expect(output).not.toContain("Bearer private");
    expect(output).not.toContain("also-private");
  });
});

describe("planning", () => {
  it("reports creates, updates and no-ops without mutation", async () => {
    const unchanged = { ...profile(), environment: "test", active: true };
    const changed = {
      ...profile({ key: "pm-1", displayName: "Old PM", role: "pm_agent", personaBundle: "pm", skillBundle: "pm", workspaceNamespace: "pm-1", daemonDirectoryKey: "pm-1" }),
      environment: "test",
      active: true,
    };
    const store = new MemoryStore([unchanged, changed]);
    const input = manifest([
      profile(),
      profile({ key: "pm-1", displayName: "New PM", role: "pm_agent", personaBundle: "pm", skillBundle: "pm", workspaceNamespace: "pm-1", daemonDirectoryKey: "pm-1" }),
      profile({ key: "admin-1", displayName: "Admin", role: "admin_agent", personaBundle: "admin", skillBundle: "admin", workspaceNamespace: "admin-1", daemonDirectoryKey: "admin-1" }),
    ]);

    const result = await planProfileReconciliation(input, { environment: "test", store });

    expect(result.summary).toEqual({ create: 1, update: 1, noop: 1, error: 0 });
    expect(result.changes.map((item) => item.action)).toEqual(["noop", "update", "create"]);
    expect(store.create).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
  });

  it("validates the whole manifest before reading external state", async () => {
    const store = new MemoryStore();
    const result = await planProfileReconciliation(manifest([profile({ modelAllowlist: [] })]), { environment: "test", store });

    expect(result.valid).toBe(false);
    expect(store.list).not.toHaveBeenCalled();
  });
});

describe("apply", () => {
  it("is idempotent: the second unchanged apply makes no material changes", async () => {
    const store = new MemoryStore();

    const first = await applyProfileReconciliation(manifest(), { environment: "test", store });
    const second = await applyProfileReconciliation(manifest(), { environment: "test", store });

    expect(first.summary).toEqual({ create: 1, update: 0, noop: 0, error: 0 });
    expect(second.summary).toEqual({ create: 0, update: 0, noop: 1, error: 0 });
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(store.update).not.toHaveBeenCalled();
  });

  it("passes validated desired values unchanged through plan and apply", async () => {
    const store = new MemoryStore();
    const result = await applyProfileReconciliation(manifest(), { environment: "test", store });
    const desired = {
      ...profile(),
      environment: "test",
      active: true,
    };

    expect(result.changes[0].desired).toEqual(desired);
    expect(store.create).toHaveBeenCalledWith(desired, "test");
    expect(store.items[0]).toEqual(desired);
  });

  it("reports a partial profile failure and continues other profiles", async () => {
    const store = new MemoryStore([], { failCreate: new Set(["pm-1"]) });
    const input = manifest([
      profile(),
      profile({ key: "pm-1", displayName: "PM", role: "pm_agent", personaBundle: "pm", skillBundle: "pm", workspaceNamespace: "pm-1", daemonDirectoryKey: "pm-1" }),
      profile({ key: "admin-1", displayName: "Admin", role: "admin_agent", personaBundle: "admin", skillBundle: "admin", workspaceNamespace: "admin-1", daemonDirectoryKey: "admin-1" }),
    ]);

    const result = await applyProfileReconciliation(input, { environment: "test", store });

    expect(result.summary).toEqual({ create: 2, update: 0, noop: 0, error: 1 });
    expect(store.items.map((item) => item.key)).toEqual(["dev-1", "admin-1"]);
    expect(JSON.stringify(result)).not.toContain("cho_sensitive");
    expect(JSON.stringify(result)).not.toContain("Bearer_private");
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(JSON.stringify(result)).not.toContain("eyJhbGciOiJIUzI1NiJ9.SECRETPAYLOAD.sig");
    expect(JSON.stringify(result)).not.toContain("cho_live_9f3aSECRETKEY");
    expect(result.changes.find((item) => item.key === "pm-1").error).toContain("[REDACTED]");
  });

  it("does not retire current state when a manifest entry is removed", async () => {
    const store = new MemoryStore();
    const pm = profile({ key: "pm-1", displayName: "PM", role: "pm_agent", personaBundle: "pm", skillBundle: "pm", workspaceNamespace: "pm-1", daemonDirectoryKey: "pm-1" });
    await applyProfileReconciliation(manifest([profile(), pm]), { environment: "test", store });

    const result = await applyProfileReconciliation(manifest([profile()]), { environment: "test", store });

    expect(result.summary).toEqual({ create: 0, update: 0, noop: 1, error: 0 });
    expect(store.items.map((item) => item.key)).toEqual(["dev-1", "pm-1"]);
    expect(store.delete).toBeUndefined();
  });

  it("reconciles an explicitly disabled profile without deleting it", async () => {
    const store = new MemoryStore();
    await applyProfileReconciliation(manifest(), { environment: "test", store });

    const result = await applyProfileReconciliation(manifest([profile({ enabled: false })]), { environment: "test", store });

    expect(result.summary).toEqual({ create: 0, update: 1, noop: 0, error: 0 });
    expect(store.items[0]).toMatchObject({ key: "dev-1", enabled: false, active: false });
  });
});

describe("JSON profile store", () => {
  it("round-trips benign token-named properties unchanged", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chorus-profiles-"));
    try {
      const store = new JsonFileProfileStore(join(directory, "state.json"));
      const value = { ...profile(), environment: "test", active: true, maxOutputTokens: 4096, tokenBudget: 12 };

      await store.create(value, "test");

      expect(await store.list("test")).toEqual([value]);
      expect(JSON.parse(await readFile(join(directory, "state.json"), "utf8")).environments.test).toEqual([value]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("profiles command", () => {
  it("shows root help on stdout with a successful exit", async () => {
    let output = "";
    const code = await runAgentProfiles(["--help"], {
      stdout: { write: (text) => (output += text) },
      stderr: { write: vi.fn() },
    });

    expect(code).toBe(0);
    expect(output).toContain("chorus profiles validate");
  });

  it("emits machine-readable validation output", async () => {
    let output = "";
    const code = await runAgentProfiles(["validate", "--manifest", "fixture.json"], {
      readManifest: async () => manifest(),
      stdout: { write: (text) => (output += text) },
      stderr: { write: vi.fn() },
    });

    expect(code).toBe(0);
    expect(JSON.parse(output)).toMatchObject({ mode: "validate", valid: true, profileCount: 1 });
  });

  it("plan mode never invokes mutating store methods", async () => {
    const store = new MemoryStore();
    let output = "";
    const code = await runAgentProfiles(["plan", "--manifest", "fixture.json", "--environment", "test"], {
      readManifest: async () => manifest(),
      store,
      stdout: { write: (text) => (output += text) },
      stderr: { write: vi.fn() },
    });

    expect(code).toBe(0);
    expect(JSON.parse(output).summary.create).toBe(1);
    expect(store.create).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
  });

  it("keeps an environment named secret intact and makes the second apply byte-idempotent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chorus-profiles-"));
    const statePath = join(directory, "state.json");
    const args = ["apply", "--manifest", "fixture.json", "--environment", "secret", "--state", statePath];
    try {
      let firstOutput = "";
      const firstCode = await runAgentProfiles(args, {
        readManifest: async () => manifest(),
        stdout: { write: (text) => (firstOutput += text) },
        stderr: { write: vi.fn() },
      });

      expect(firstCode).toBe(0);
      expect(JSON.parse(firstOutput).summary).toEqual({ create: 1, update: 0, noop: 0, error: 0 });
      const firstBytes = await readFile(statePath, "utf8");
      expect(JSON.parse(firstBytes).environments.secret).toEqual([{
        ...profile(),
        environment: "secret",
        active: false,
      }]);
      expect(firstBytes).not.toContain("[REDACTED]");

      let secondOutput = "";
      const secondCode = await runAgentProfiles(args, {
        readManifest: async () => manifest(),
        stdout: { write: (text) => (secondOutput += text) },
        stderr: { write: vi.fn() },
      });

      expect(secondCode).toBe(0);
      expect(JSON.parse(secondOutput).summary).toEqual({ create: 0, update: 0, noop: 1, error: 0 });
      expect(await readFile(statePath, "utf8")).toBe(firstBytes);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps the checked-in schema and example parseable", async () => {
    const schema = JSON.parse(await readFile(new URL("../../config/agent-profiles.schema.json", import.meta.url), "utf8"));
    const example = JSON.parse(await readFile(new URL("../../config/examples/agent-profiles.json", import.meta.url), "utf8"));
    expect(schema.properties.apiVersion.const).toBe("chorus.ai/v1alpha1");
    expect(validateProfileManifest(example).valid).toBe(true);
  });
});
