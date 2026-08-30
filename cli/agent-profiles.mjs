// Declarative Chorus runtime-agent profile reconciliation.
//
// The manifest and generated state are deliberately non-secret. Host credentials,
// the ACA front-door endpoint and worker identity stay outside this contract.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const PROFILE_API_VERSION = "chorus.ai/v1alpha1";
export const PROFILE_KIND = "AgentProfileFleet";

export const DEFAULT_PROFILE_CATALOG = Object.freeze({
  roles: new Set(["developer_agent", "pm_agent", "admin_agent"]),
  personaBundles: new Set(["developer", "pm", "admin"]),
  skillBundles: new Set(["developer", "pm", "admin"]),
});

const PROFILE_FIELDS = new Set([
  "key",
  "displayName",
  "role",
  "personaBundle",
  "skillBundle",
  "defaultModel",
  "modelAllowlist",
  "workspaceNamespace",
  "daemonDirectoryKey",
  "enabledEnvironments",
  "enabled",
]);

const IDENTIFIER = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const RAW_DESIRED = Symbol("rawDesiredProfile");

function isSecretKey(key) {
  const words = String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
  return /(?:^|_)(?:api_key|authorization|credentials?|password|secret|access_token|refresh_token|id_token|token)$/.test(words);
}

function issue(path, message) {
  return { path, message };
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateIdentifier(value, path, errors) {
  if (!nonEmptyString(value)) {
    errors.push(issue(path, "must be a non-empty string"));
  } else if (!IDENTIFIER.test(value)) {
    errors.push(issue(path, "must be a lowercase identifier using letters, digits, '.', '_' or '-'"));
  }
}

function duplicateErrors(profiles, field, label) {
  const seen = new Map();
  const errors = [];
  profiles.forEach((profile, index) => {
    const value = profile?.[field];
    if (!nonEmptyString(value)) return;
    const canonical = value.trim().toLowerCase();
    if (seen.has(canonical)) {
      errors.push(issue(`profiles[${index}].${field}`, `${label} duplicates profiles[${seen.get(canonical)}].${field}`));
    } else {
      seen.set(canonical, index);
    }
  });
  return errors;
}

/**
 * Validate and normalize a profile manifest. The whole document is checked before
 * callers may read or mutate external state.
 */
export function validateProfileManifest(input, { catalog = DEFAULT_PROFILE_CATALOG } = {}) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, errors: [issue("$", "must be an object")], manifest: null };
  }

  for (const field of Object.keys(input)) {
    if (!["apiVersion", "kind", "profiles"].includes(field)) {
      errors.push(issue(field, isSecretKey(field) ? "secret fields are forbidden" : "is not supported"));
    }
  }
  if (input.apiVersion !== PROFILE_API_VERSION) {
    errors.push(issue("apiVersion", `must equal ${PROFILE_API_VERSION}`));
  }
  if (input.kind !== PROFILE_KIND) {
    errors.push(issue("kind", `must equal ${PROFILE_KIND}`));
  }
  if (!Array.isArray(input.profiles)) {
    errors.push(issue("profiles", "must be an array"));
  }

  const profiles = Array.isArray(input.profiles) ? input.profiles : [];
  profiles.forEach((profile, index) => {
    const base = `profiles[${index}]`;
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      errors.push(issue(base, "must be an object"));
      return;
    }
    for (const field of Object.keys(profile)) {
      if (!PROFILE_FIELDS.has(field)) {
        errors.push(issue(`${base}.${field}`, isSecretKey(field) ? "secret fields are forbidden" : "is not supported"));
      }
    }

    validateIdentifier(profile.key, `${base}.key`, errors);
    if (!nonEmptyString(profile.displayName)) errors.push(issue(`${base}.displayName`, "must be a non-empty string"));
    if (!catalog.roles.has(profile.role)) errors.push(issue(`${base}.role`, `unknown native role '${String(profile.role)}'`));
    if (!catalog.personaBundles.has(profile.personaBundle)) {
      errors.push(issue(`${base}.personaBundle`, `unknown persona bundle '${String(profile.personaBundle)}'`));
    }
    if (!catalog.skillBundles.has(profile.skillBundle)) {
      errors.push(issue(`${base}.skillBundle`, `unknown skill bundle '${String(profile.skillBundle)}'`));
    }
    if (!nonEmptyString(profile.defaultModel)) errors.push(issue(`${base}.defaultModel`, "must be a non-empty string"));
    if (!Array.isArray(profile.modelAllowlist) || profile.modelAllowlist.length === 0) {
      errors.push(issue(`${base}.modelAllowlist`, "must be a non-empty array"));
    } else {
      if (profile.modelAllowlist.some((model) => !nonEmptyString(model))) {
        errors.push(issue(`${base}.modelAllowlist`, "must contain only non-empty model names"));
      }
      if (nonEmptyString(profile.defaultModel) && !profile.modelAllowlist.includes(profile.defaultModel)) {
        errors.push(issue(`${base}.defaultModel`, "must be present in modelAllowlist"));
      }
      if (new Set(profile.modelAllowlist).size !== profile.modelAllowlist.length) {
        errors.push(issue(`${base}.modelAllowlist`, "must not contain duplicate model names"));
      }
    }
    validateIdentifier(profile.workspaceNamespace, `${base}.workspaceNamespace`, errors);
    validateIdentifier(profile.daemonDirectoryKey, `${base}.daemonDirectoryKey`, errors);
    if (!Array.isArray(profile.enabledEnvironments) || profile.enabledEnvironments.length === 0) {
      errors.push(issue(`${base}.enabledEnvironments`, "must be a non-empty array"));
    } else if (profile.enabledEnvironments.some((environment) => !nonEmptyString(environment))) {
      errors.push(issue(`${base}.enabledEnvironments`, "must contain only non-empty environment names"));
    } else if (new Set(profile.enabledEnvironments).size !== profile.enabledEnvironments.length) {
      errors.push(issue(`${base}.enabledEnvironments`, "must not contain duplicate environment names"));
    }
    if (typeof profile.enabled !== "boolean") errors.push(issue(`${base}.enabled`, "must be a boolean"));
  });

  errors.push(...duplicateErrors(profiles, "key", "profile key"));
  errors.push(...duplicateErrors(profiles, "displayName", "display name"));
  errors.push(...duplicateErrors(profiles, "workspaceNamespace", "workspace namespace"));
  errors.push(...duplicateErrors(profiles, "daemonDirectoryKey", "daemon directory key"));

  if (errors.length > 0) return { valid: false, errors, manifest: null };
  return {
    valid: true,
    errors: [],
    manifest: {
      apiVersion: PROFILE_API_VERSION,
      kind: PROFILE_KIND,
      profiles: profiles.map(normalizeProfile),
    },
  };
}

function normalizeProfile(profile) {
  return {
    key: profile.key.trim(),
    displayName: profile.displayName.trim(),
    role: profile.role,
    personaBundle: profile.personaBundle,
    skillBundle: profile.skillBundle,
    defaultModel: profile.defaultModel.trim(),
    modelAllowlist: [...new Set(profile.modelAllowlist.map((model) => model.trim()))].sort(),
    workspaceNamespace: profile.workspaceNamespace.trim(),
    daemonDirectoryKey: profile.daemonDirectoryKey.trim(),
    enabledEnvironments: [...new Set(profile.enabledEnvironments.map((environment) => environment.trim()))].sort(),
    enabled: profile.enabled,
  };
}

function desiredForEnvironment(profile, environment) {
  return {
    ...profile,
    environment,
    active: profile.enabled && profile.enabledEnvironments.includes(environment),
  };
}

function managedProfile(profile) {
  if (!profile) return null;
  return {
    key: profile.key,
    displayName: profile.displayName,
    role: profile.role,
    personaBundle: profile.personaBundle,
    skillBundle: profile.skillBundle,
    defaultModel: profile.defaultModel,
    modelAllowlist: [...(profile.modelAllowlist ?? [])].sort(),
    workspaceNamespace: profile.workspaceNamespace,
    daemonDirectoryKey: profile.daemonDirectoryKey,
    enabledEnvironments: [...(profile.enabledEnvironments ?? [])].sort(),
    enabled: profile.enabled,
    environment: profile.environment,
    active: profile.active,
  };
}

function equalManaged(left, right) {
  return JSON.stringify(managedProfile(left)) === JSON.stringify(managedProfile(right));
}

function change(action, profile, extra = {}) {
  return { key: profile.key, displayName: profile.displayName, action, ...extra };
}

function summarize(changes) {
  const summary = { create: 0, update: 0, noop: 0, error: 0 };
  for (const item of changes) summary[item.action] += 1;
  return summary;
}

export function redactSecrets(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((entry) => redactSecrets(entry, seen));
  } else {
    out = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = isSecretKey(key) ? "[REDACTED]" : redactSecrets(entry, seen);
    }
  }
  seen.delete(value);
  return out;
}

function safeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/cho_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/\b(api[-_]?key|authorization|credentials?|password|client[-_]?secret|secret|access[-_]?token|refresh[-_]?token|id[-_]?token|token)\b\s*[:=]\s*\S+/gi, "$1=[REDACTED]");
}

function plannedChange(action, profile, desired) {
  const item = change(action, profile, { desired: redactSecrets(desired) });
  Object.defineProperty(item, RAW_DESIRED, { value: desired });
  return item;
}

/** Plan every desired profile. Missing current profiles are never retired. */
export async function planProfileReconciliation(manifestInput, { environment, store, catalog } = {}) {
  const validation = validateProfileManifest(manifestInput, { catalog });
  if (!validation.valid) {
    return { mode: "plan", environment, valid: false, errors: validation.errors, changes: [], summary: summarize([]) };
  }
  if (!nonEmptyString(environment)) {
    return { mode: "plan", environment, valid: false, errors: [issue("environment", "must be a non-empty string")], changes: [], summary: summarize([]) };
  }
  if (!store || typeof store.list !== "function") throw new Error("profile store must implement list(environment)");

  let current;
  try {
    current = await store.list(environment);
  } catch (error) {
    return {
      mode: "plan",
      environment,
      valid: true,
      errors: [],
      changes: validation.manifest.profiles.map((profile) => change("error", profile, { error: safeError(error) })),
      summary: { create: 0, update: 0, noop: 0, error: validation.manifest.profiles.length },
    };
  }

  const byKey = new Map();
  const duplicateCurrent = new Set();
  for (const item of current ?? []) {
    if (byKey.has(item.key)) duplicateCurrent.add(item.key);
    else byKey.set(item.key, item);
  }

  const changes = validation.manifest.profiles.map((profile) => {
    if (duplicateCurrent.has(profile.key)) return change("error", profile, { error: "current state contains duplicate profile keys" });
    const desired = desiredForEnvironment(profile, environment);
    const existing = byKey.get(profile.key);
    if (!existing) return plannedChange("create", profile, desired);
    if (equalManaged(existing, desired)) return change("noop", profile);
    return plannedChange("update", profile, desired);
  });

  return { mode: "plan", environment, valid: true, errors: [], changes, summary: summarize(changes) };
}

/** Apply creates/updates independently; errors are profile-scoped and do not hide partial success. */
export async function applyProfileReconciliation(manifestInput, options = {}) {
  const plan = await planProfileReconciliation(manifestInput, options);
  if (!plan.valid || !options.store) return { ...plan, mode: "apply" };
  const results = [];
  for (const item of plan.changes) {
    if (item.action === "noop" || item.action === "error") {
      results.push(item);
      continue;
    }
    try {
      // Plans expose only redacted desired state. Apply uses the private raw value so
      // future non-secret fields containing words such as "Tokens" cannot be corrupted
      // into the literal string "[REDACTED]" on their way to the store.
      const desired = item[RAW_DESIRED] ?? item.desired;
      if (item.action === "create") await options.store.create(desired, options.environment);
      else await options.store.update(item.key, desired, options.environment);
      results.push({ key: item.key, displayName: item.displayName, action: item.action, desired: item.desired, applied: true });
    } catch (error) {
      results.push(change("error", item, { error: safeError(error) }));
    }
  }
  return { ...plan, mode: "apply", changes: results, summary: summarize(results) };
}

/**
 * Non-secret durable adapter for deployment tooling. It intentionally manages only
 * profiles present in the manifest: no delete/retire method exists.
 */
export class JsonFileProfileStore {
  constructor(path) {
    this.path = resolve(path);
  }

  async #read() {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : { environments: {} };
    } catch (error) {
      if (error?.code === "ENOENT") return { apiVersion: PROFILE_API_VERSION, environments: {} };
      throw error;
    }
  }

  async #write(state) {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(redactSecrets(state), null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }

  async list(environment) {
    const state = await this.#read();
    return state.environments?.[environment] ?? [];
  }

  async create(profile, environment) {
    const state = await this.#read();
    state.environments ??= {};
    const profiles = state.environments[environment] ?? [];
    if (profiles.some((entry) => entry.key === profile.key)) throw new Error(`profile '${profile.key}' already exists`);
    state.environments[environment] = [...profiles, managedProfile(profile)];
    await this.#write(state);
  }

  async update(key, profile, environment) {
    const state = await this.#read();
    state.environments ??= {};
    const profiles = state.environments[environment] ?? [];
    const index = profiles.findIndex((entry) => entry.key === key);
    if (index === -1) throw new Error(`profile '${key}' does not exist`);
    profiles[index] = managedProfile(profile);
    state.environments[environment] = profiles;
    await this.#write(state);
  }
}

export async function readProfileManifest(path) {
  return JSON.parse(await readFile(resolve(path), "utf8"));
}
