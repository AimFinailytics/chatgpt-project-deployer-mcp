// Shared helpers: config loading, logging, shell exec.
import { execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(__dirname, '..');

const C = { reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m' };
export const log = {
  info: (m) => console.log(`${C.cyan}•${C.reset} ${m}`),
  ok: (m) => console.log(`${C.green}✓${C.reset} ${m}`),
  warn: (m) => console.log(`${C.yellow}!${C.reset} ${m}`),
  err: (m) => console.log(`${C.red}✗${C.reset} ${m}`),
  step: (m) => console.log(`\n${C.bold}${C.cyan}▸ ${m}${C.reset}`),
  dim: (m) => console.log(`${C.dim}  ${m}${C.reset}`),
};

// Load deploy.config.json, layering env vars on top (env wins).
export function loadConfig() {
  const path = join(ROOT, 'deploy.config.json');
  let cfg = {};
  if (existsSync(path)) cfg = JSON.parse(readFileSync(path, 'utf8'));
  cfg.github ??= {}; cfg.cloudflare ??= {}; cfg.render ??= {};
  cfg.github.token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || cfg.github.token || '';
  cfg.github.owner ??= 'AimFinailytics';
  cfg.github.ownerType ??= 'org';
  cfg.cloudflare.apiToken = process.env.CLOUDFLARE_API_TOKEN || cfg.cloudflare.apiToken || '';
  cfg.cloudflare.accountId = process.env.CLOUDFLARE_ACCOUNT_ID || cfg.cloudflare.accountId || '';
  cfg.render.apiKey = process.env.RENDER_API_KEY || cfg.render.apiKey || '';
  cfg.render.region ??= 'oregon';
  cfg.render.plan ??= 'free';
  cfg.projectRoots ??= ['C:/Users/ManasKotrru/Claude', 'C:/Users/ManasKotrru/Claude/deployables'];
  return cfg;
}

// Promise-based exec that captures stdout/stderr and never throws on non-zero
// unless `must` is true. Returns { code, stdout, stderr }.
export function run(cmd, args, { cwd, env, must = false, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    // .cmd/.bat shims (npx, npm) can only be launched through a shell on Windows.
    // Real .exe files (git, node) run directly with shell:false, which keeps
    // argument quoting intact (critical for commit messages / paths with spaces).
    const needsShell = process.platform === 'win32' && /^(npx|npm|yarn|pnpm|netlify|wrangler|vercel)$/.test(cmd);
    let runCmd = cmd, runArgs = args, useShell = false;
    if (needsShell) {
      const q = (a) => (/[\s"&|<>^()]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : a);
      runCmd = [cmd, ...args].map(q).join(' ');  // single quoted command line
      runArgs = [];
      useShell = true;
    }
    execFile(runCmd, runArgs, { cwd, env, shell: useShell, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      const out = { code: error?.code ?? 0, stdout: stdout || '', stderr: stderr || '' };
      if (!quiet && out.stdout.trim()) log.dim(out.stdout.trim().split('\n').slice(-4).join('\n'));
      if (error && must) { reject(new Error(`${cmd} ${args.join(' ')} failed (code ${out.code})\n${out.stderr || out.stdout}`)); return; }
      resolve(out);
    });
  });
}

// Minimal JSON HTTP helper around fetch.
export async function api(url, { method = 'GET', token, bearer, headers = {}, body } = {}) {
  const h = { 'Content-Type': 'application/json', 'User-Agent': 'deploy-anywhere', ...headers };
  if (bearer) h['Authorization'] = `Bearer ${bearer}`;
  if (token) h['Authorization'] = `token ${token}`;
  const res = await fetch(url, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { ok: res.ok, status: res.status, json };
}

export const slugify = (s) =>
  s.toLowerCase().trim().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 58);
