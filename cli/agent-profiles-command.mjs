import { join } from "node:path";
import { homedir } from "node:os";
import {
  JsonFileProfileStore,
  applyProfileReconciliation,
  planProfileReconciliation,
  readProfileManifest,
  validateProfileManifest,
} from "./agent-profiles.mjs";

export function agentProfilesHelpText() {
  return `Chorus agent profiles — declarative runtime-agent fleet reconciliation

USAGE
  chorus profiles validate --manifest <path>
  chorus profiles plan    --manifest <path> --environment <name> [--state <path>]
  chorus profiles apply   --manifest <path> --environment <name> [--state <path>]

OPTIONS
  --manifest <path>       Versioned non-secret JSON profile manifest
  --environment <name>    Environment to reconcile (for example: test)
  --state <path>          Non-secret deployment state adapter file
                          (default: ~/.chorus/agent-profiles-state.json)
  --pretty                Pretty-print JSON output
  -h, --help              Show this help

The state adapter records only managed non-secret fields and has no delete path.
Host ACA endpoint/authentication and worker identity are configured separately.
`;
}

export function parseAgentProfilesArgs(args) {
  if (args[0] === "--help" || args[0] === "-h") return { mode: undefined, pretty: false, help: true };
  const result = { mode: args[0], pretty: false };
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--pretty") result.pretty = true;
    else if (arg === "--help" || arg === "-h") result.help = true;
    else if (["--manifest", "--environment", "--state"].includes(arg)) result[arg.slice(2)] = args[++index];
    else if (arg.startsWith("--") && arg.includes("=")) {
      const [key, ...value] = arg.slice(2).split("=");
      if (!["manifest", "environment", "state"].includes(key)) throw new Error(`Unknown option --${key}`);
      result[key] = value.join("=");
    } else throw new Error(`Unknown argument '${arg}'`);
  }
  return result;
}

function invalidResult(mode, environment, message) {
  return {
    mode,
    environment,
    valid: false,
    errors: [{ path: "$", message }],
    changes: [],
    summary: { create: 0, update: 0, noop: 0, error: 0 },
  };
}

export async function runAgentProfiles(args, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  let flags;
  try {
    flags = parseAgentProfilesArgs(args);
  } catch (error) {
    stderr.write(`${error.message}\n${agentProfilesHelpText()}`);
    return 2;
  }

  if (flags.help) {
    stdout.write(agentProfilesHelpText());
    return 0;
  }
  if (!["validate", "plan", "apply"].includes(flags.mode)) {
    stderr.write(agentProfilesHelpText());
    return 2;
  }
  if (!flags.manifest) {
    stderr.write("--manifest is required\n");
    return 2;
  }
  if (flags.mode !== "validate" && !flags.environment) {
    stderr.write("--environment is required for plan and apply\n");
    return 2;
  }

  let manifest;
  try {
    manifest = await (deps.readManifest ?? readProfileManifest)(flags.manifest);
  } catch (error) {
    const result = invalidResult(flags.mode, flags.environment, `cannot read manifest: ${error.message}`);
    stdout.write(`${JSON.stringify(result, null, flags.pretty ? 2 : 0)}\n`);
    return 2;
  }

  let result;
  if (flags.mode === "validate") {
    const validation = validateProfileManifest(manifest, deps.validationOptions);
    result = {
      mode: "validate",
      valid: validation.valid,
      errors: validation.errors,
      profileCount: validation.manifest?.profiles.length ?? 0,
    };
  } else {
    const store = deps.store ?? new JsonFileProfileStore(flags.state ?? join(homedir(), ".chorus", "agent-profiles-state.json"));
    const options = { environment: flags.environment, store, ...deps.validationOptions };
    result = flags.mode === "plan"
      ? await planProfileReconciliation(manifest, options)
      : await applyProfileReconciliation(manifest, options);
  }

  stdout.write(`${JSON.stringify(result, null, flags.pretty ? 2 : 0)}\n`);
  if (!result.valid) return 2;
  if (result.summary?.error > 0) return 1;
  return 0;
}
