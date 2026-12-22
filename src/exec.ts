import fs from "node:fs";

const CANDIDATES: Record<string, readonly string[]> = {
  git: ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"],
  npm: [
    "/opt/homebrew/opt/node@22/bin/npm",
    "/opt/homebrew/bin/npm",
    "/usr/local/bin/npm",
    "/usr/bin/npm",
  ],
  gh: ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"],
};

/**
 * Resolves a trusted CLI executable using fixed, explicit system directories
 * instead of searching an untrusted PATH environment variable (Sonar S4036).
 */
export function resolveTrustedBin(name: "git" | "npm" | "gh"): string {
  for (const candidate of CANDIDATES[name]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Trusted executable '${name}' not found in fixed system directories.`);
}
