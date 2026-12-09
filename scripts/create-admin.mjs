// Creates an administrator and prints their one-time invitation link (valid 7 days).
// Used to create the first admin; after that, admins invite people from the "Équipe" page.
//
//   node scripts/create-admin.mjs preview    "Kamindu" kamindu@example.com
//   node scripts/create-admin.mjs production "Roy"     roy@example.com
//
// Needs `npx wrangler login` with access to the "Runia OS" Cloudflare account.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TARGETS = {
  preview: { db: "runia-os-preview", env: ["--env", "preview"], origin: "https://runia-os-preview.runia-os.workers.dev" },
  production: { db: "runia-os-prod", env: [], origin: "https://runia-os.runia-os.workers.dev" },
};

const [target, name, email] = process.argv.slice(2);
const t = TARGETS[target];
if (!t || !name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Usage: node scripts/create-admin.mjs <preview|production> "Name" email@example.com');
  process.exit(1);
}

const sql = (s) => `'${String(s).replaceAll("'", "''")}'`;
const token = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(token).digest("hex");
const userId = randomUUID();
const now = Date.now();

const statements = [
  `INSERT INTO users (id, email, name, role) VALUES (${sql(userId)}, ${sql(email.toLowerCase())}, ${sql(name)}, 'admin');`,
  `INSERT INTO auth_tokens (token_hash, user_id, purpose, expires_at, created_at) VALUES (${sql(tokenHash)}, ${sql(userId)}, 'invite', ${now + 7 * 24 * 3600 * 1000}, ${now});`,
].join(" ");

// SQL goes through a temporary file: passing it as an argument breaks on Windows shells.
const dir = mkdtempSync(join(tmpdir(), "runia-os-"));
const file = join(dir, "create-admin.sql");
writeFileSync(file, statements);
try {
  execFileSync("npx", ["wrangler", "d1", "execute", t.db, "--remote", ...t.env, "--file", file, "--yes"], {
    stdio: ["ignore", "ignore", "inherit"],
    shell: process.platform === "win32",
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`Admin ${name} <${email}> created on ${target}.`);
console.log(`Invitation link (single use, valid 7 days):\n${t.origin}/invitation/${token}`);
