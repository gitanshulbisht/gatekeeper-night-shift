import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;

const checks = [];
const record = (name, status, detail) => checks.push({ name, status, detail });

function run(cmd, args = []) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function parseEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const rawLine of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

// 1. Node version
const [major, minor] = process.versions.node.split(".").map(Number);
if (major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)) {
  record("node", "PASS", `v${process.versions.node} (>= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR})`);
} else {
  record("node", "FAIL", `v${process.versions.node} is too old. Run: export PATH="/opt/homebrew/opt/node@22/bin:$PATH"`);
}

// 2. Omega CLI
try {
  const omegaVer = run("omega", ["--version"]);
  record("omega", "PASS", `v${omegaVer}`);
} catch {
  record("omega", "FAIL", "omega CLI not found on PATH");
}

// 3. Tirion CLI & provider configuration
try {
  const doctorRaw = run("tirion", ["doctor", "--json"]);
  const doctor = JSON.parse(doctorRaw);
  const providerChecks = (doctor?.data?.checks ?? []).filter((c) => /^provider/i.test(c.name));
  const providersCheck = providerChecks.find((c) => c.name === "providers");
  const providersText = `${providersCheck?.summary ?? ""} ${providersCheck?.detail ?? ""}`;
  const hasConfiguredProvider =
    Boolean(providersCheck) &&
    !/no providers set up|no \[provider_profiles/i.test(providersText);
  if (hasConfiguredProvider) {
    record("tirion", "PASS", `v${doctor?.data?.version} with provider configured`);
  } else {
    record("tirion", "WARN", `v${doctor?.data?.version} installed, but NO model provider configured yet (open 'tirion' or Tirion Desktop to sign in)`);
  }
} catch (err) {
  record("tirion", "FAIL", `tirion check failed: ${err instanceof Error ? err.message : String(err)}`);
}

// 4. GitHub CLI
try {
  run("gh", ["auth", "status"]);
  record("gh", "PASS", "Authenticated with GitHub CLI");
} catch {
  record("gh", "WARN", "gh CLI not authenticated (Draft PR creation will be unavailable)");
}

// 5. Workspace path check (macOS /tmp gotcha)
const cwd = resolve(process.cwd());
if (cwd.startsWith("/tmp") || cwd.startsWith("/var")) {
  record("workspace", "FAIL", `Workspace is under ${cwd}. Move outside /tmp or /var so Tirion does not block file access on macOS.`);
} else {
  record("workspace", "PASS", cwd);
}

// 6. .env & required keys (existence only — never print secrets)
const envPath = resolve(".env");
const envFile = parseEnvFile(envPath);
const getVal = (k) => process.env[k] || envFile[k] || "";

if (!existsSync(envPath)) {
  record(".env", "WARN", "Missing .env (copy from .env.example and add SONAR_TOKEN + model API key)");
} else {
  const hasModelKey = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"].some((k) => Boolean(getVal(k)));
  record(".env", hasModelKey ? "PASS" : "WARN", hasModelKey ? "Found .env with model API key" : "Found .env, but no OPENAI/ANTHROPIC/GEMINI API key set");
}

// 7. SonarQube Cloud token & live API check
const sonarToken = getVal("SONAR_TOKEN");
const sonarHost = (getVal("SONAR_HOST_URL") || "https://sonarcloud.io").replace(/\/+$/, "");
const sonarKey = getVal("SONAR_PROJECT_KEY");

if (!sonarToken || !sonarKey) {
  record("sonarqube", "WARN", "SONAR_TOKEN or SONAR_PROJECT_KEY not set (Scout will run in local-only fallback mode)");
} else {
  try {
    const auth = Buffer.from(`${sonarToken}:`).toString("base64");
    const res = await fetch(`${sonarHost}/api/qualitygates/project_status?projectKey=${encodeURIComponent(sonarKey)}`, {
      headers: { Authorization: `Basic ${auth}` }
    });
    if (res.ok) {
      const json = await res.json();
      const gate = json?.projectStatus?.status ?? "UNKNOWN";
      record("sonarqube", gate === "OK" ? "PASS" : "WARN", `Connected to ${sonarKey} (Quality Gate: ${gate})`);
    } else {
      record("sonarqube", "FAIL", `HTTP ${res.status} from ${sonarHost} for project ${sonarKey}`);
    }
  } catch (err) {
    record("sonarqube", "FAIL", `Could not reach SonarQube Cloud: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// 8. Build output check
if (existsSync(resolve("dist/index.js"))) {
  record("build", "PASS", "dist/index.js present");
} else {
  record("build", "WARN", "dist/index.js not built yet — run Tirion with TIRION_PROMPT.md, then 'npm run build'");
}

// Print report
let hasFail = false;
console.log("\n=== Gatekeeper Night Shift Preflight ===\n");
for (const c of checks) {
  if (c.status === "FAIL") hasFail = true;
  const tag = c.status.padEnd(4);
  console.log(`[${tag}] ${c.name.padEnd(10)} ${c.detail}`);
}
console.log("");
if (hasFail) {
  console.error("Preflight found blocking FAIL item(s). Fix them before starting tonight's shift.");
  process.exit(1);
}
console.log("No blocking failures. Resolve any WARN items above before your 6h+ unattended shift.");
