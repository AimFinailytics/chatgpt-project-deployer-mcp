// Resolve a project name/path to a local directory (and optionally a GitHub repo).
import { readdirSync, existsSync, statSync } from 'node:fs';
import { join, basename, resolve as resolvePath } from 'node:path';
import { api, log } from './util.mjs';

// Find a local directory matching `nameOrPath`.
// 1) exact path  2) exact dir-name under a root  3) substring match under a root
export function resolveLocal(nameOrPath, roots) {
  if (existsSync(nameOrPath) && statSync(nameOrPath).isDirectory())
    return resolvePath(nameOrPath);

  const target = basename(nameOrPath).toLowerCase();
  const candidates = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(root, entry.name);
      const name = entry.name.toLowerCase();
      if (name === target) return full;                 // exact wins immediately
      if (name.includes(target) || target.includes(name)) candidates.push(full);
    }
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    log.warn(`Multiple local matches for "${nameOrPath}":`);
    candidates.forEach((c) => log.dim(c));
    return candidates[0]; // pick first; caller can override with a full path
  }
  return null;
}

// Search the user's GitHub for a repo by name (needs a token).
export async function resolveGithub(name, { token, owner }) {
  if (!token) return null;
  const q = encodeURIComponent(`${name} user:${owner}`);
  const { ok, json } = await api(`https://api.github.com/search/repositories?q=${q}`, { token });
  if (!ok || !json?.items?.length) return null;
  // Prefer an exact name match, else the top result.
  const exact = json.items.find((r) => r.name.toLowerCase() === name.toLowerCase());
  return exact || json.items[0];
}
