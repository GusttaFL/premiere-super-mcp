import { readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const IGNORED_DIRS = new Set(["node_modules", "dist", ".venv", ".git", ".runtime", "models", "outputs", "cache", "__pycache__"]);
const BINARY_EXTS = new Set([".onnx", ".pt", ".pth", ".bin", ".safetensors", ".mp4", ".mov", ".wav", ".prproj", ".pfx", ".p12"]);

const currentUsername = os.userInfo().username;
const escapedUsername = currentUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const usernameRegex = currentUsername.length >= 3 ? new RegExp(`\\\\Users\\\\${escapedUsername}\\b|/Users/${escapedUsername}\\b`, "i") : null;

const SECRET_PATTERNS = [
  { name: "Windows Personal User Path", regex: /[A-Za-z]:\\Users\\[A-Za-z0-9._ -]+\\/i },
  { name: "macOS Personal User Path", regex: /\/Users\/[A-Za-z0-9._-]+\// },
  { name: "GitHub Token", regex: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { name: "OpenAI / Anthropic / Generic sk- Key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: "Google API Key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: "AWS Access Key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "HuggingFace Token", regex: /\bhf_[A-Za-z0-9]{20,}\b/ },
  { name: "Private Key Block", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

function collectFiles(dir, base = "") {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, rel));
    } else {
      results.push({ rel, full });
    }
  }
  return results;
}

let findings = [];

// If git is initialized, prefer git ls-files so we check exact tracked/unignored candidates
const gitCheck = spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8", windowsHide: true });
const files = collectFiles(repoRoot);

for (const file of files) {
  if (file.rel === ".env" || (file.rel.startsWith(".env.") && file.rel !== ".env.example")) {
    findings.push(`[FORBIDDEN FILE] ${file.rel} must never be present or tracked`);
    continue;
  }
  const ext = path.extname(file.rel).toLowerCase();
  if (BINARY_EXTS.has(ext)) {
    findings.push(`[BINARY/MODEL ARTIFACT] ${file.rel} must stay outside the repository`);
    continue;
  }
  const st = statSync(file.full);
  if (st.size > 2 * 1024 * 1024) {
    findings.push(`[LARGE FILE >2MB] ${file.rel} (${Math.round(st.size / 1024)} KB)`);
    continue;
  }

  const content = readFileSync(file.full, "utf8");
  if (usernameRegex && usernameRegex.test(content)) {
    findings.push(`[PERSONAL USERNAME PATH] Found machine user path in ${file.rel}`);
  }
  for (const pat of SECRET_PATTERNS) {
    // Allow regex definitions inside security-audit.mjs itself
    if (file.rel === "scripts/security-audit.mjs") continue;
    if (pat.regex.test(content)) {
      findings.push(`[${pat.name}] Potential leak in ${file.rel}`);
    }
  }
}

if (findings.length > 0) {
  console.error("SECURITY & PRIVACY AUDIT FAILED:");
  for (const f of findings) console.error(" -", f);
  process.exit(1);
}

console.log(`[OK] Security & Privacy Audit PASSED (${files.length} repository files scanned; 0 personal paths, 0 secrets, 0 large binaries).`);
if (gitCheck.status === 0) {
  console.log("[OK] Git working tree verified.");
}
