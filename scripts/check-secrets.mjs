#!/usr/bin/env node
/**
 * Fails if tracked files look like they contain real secrets.
 * Runs in CI and can be run locally: `pnpm check:secrets`.
 *
 * Deliberately fake fixtures in tests may be marked with `secret-scan:allow`
 * on the same line.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  {
    encoding: 'utf8',
  },
)
  .split('\0')
  .filter(Boolean);

const RULES = [
  {
    name: 'JWT (e.g. Supabase anon/service key)',
    re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  },
  { name: 'Google API key', re: /AIza[0-9A-Za-z_-]{35}/ },
  { name: 'Supabase secret key', re: /sb_secret_[A-Za-z0-9_-]{10,}/ },
  { name: 'OpenAI-style key', re: /\bsk-(?:proj-)?[A-Za-z0-9]{20,}/ },
  {
    name: 'GitHub token',
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/,
  },
  { name: 'Private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  {
    name: 'Hosted Postgres URL with credentials',
    re: /postgres(?:ql)?:\/\/[^:\s/]+:[^@\s/]+@[^/\s]*(?:supabase|pooler|amazonaws|neon\.tech|render\.com)/i,
  },
  { name: 'Google OAuth client secret', re: /GOCSPX-[A-Za-z0-9_-]{20,}/ },
  { name: 'Google OAuth refresh token', re: /\b1\/\/0[A-Za-z0-9_-]{30,}/ },
  { name: 'Google OAuth access token', re: /\bya29\.[A-Za-z0-9_-]{30,}/ },
  { name: 'Supabase project URL', re: /https:\/\/[a-z0-9]{20}\.supabase\.co/ },
];

const FORBIDDEN_FILES = [
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$)[^/]+$/,
  /\.pem$/,
  /\.p12$/,
  /id_rsa/,
];

const problems = [];
for (const file of files) {
  if (FORBIDDEN_FILES.some((re) => re.test(file))) {
    problems.push(`${file}: environment/key files must not be committed`);
    continue;
  }
  if (file === 'scripts/check-secrets.mjs' || file === 'pnpm-lock.yaml') continue;
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\0')) continue; // binary
  text.split('\n').forEach((line, i) => {
    if (line.includes('secret-scan:allow')) return;
    for (const rule of RULES) {
      if (rule.re.test(line)) problems.push(`${file}:${i + 1}: possible ${rule.name}`);
    }
  });
}

if (problems.length > 0) {
  console.error(
    `Secret scan failed (${problems.length}):\n${problems.map((p) => `  - ${p}`).join('\n')}`,
  );
  process.exit(1);
}
console.log(`Secret scan passed (${files.length} files).`);
