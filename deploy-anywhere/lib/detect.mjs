// Classify a project directory and produce the commands each target needs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };

// Find the static directory to hand Cloudflare Pages (the one holding index.html).
// Checked even for server apps, so a Python/Node app still gets a static fallback site.
function findStaticDir(dir) {
  for (const c of ['dist-static', 'dist', 'build', 'public', 'site', 'www', 'static', '']) {
    if (existsSync(join(dir, c, 'index.html'))) return c || '.';
  }
  // any *.html at root?
  try { if (readdirSync(dir).some((f) => f.toLowerCase().endsWith('.html'))) return '.'; } catch { /* */ }
  return null;
}

// Returns:
// {
//   kind: 'node' | 'python' | 'docker' | 'static',
//   staticDir: <rel dir for Cloudflare> | null,
//   server: { runtime, buildCommand, startCommand, dockerfilePath?, healthCheckPath? } | null,
//   hasRenderYaml: bool,
//   reasons: [...]
// }
export function detect(dir) {
  const reasons = [];
  const has = (f) => existsSync(join(dir, f));
  const staticDir = findStaticDir(dir);
  const hasRenderYaml = has('render.yaml') || has('render.yml');

  // ---- Docker (highest priority server signal) ----
  if (has('Dockerfile')) {
    reasons.push('Dockerfile present → docker runtime');
    return {
      kind: 'docker', staticDir, hasRenderYaml,
      server: { runtime: 'docker', dockerfilePath: './Dockerfile', healthCheckPath: '/health' },
      reasons,
    };
  }

  // ---- Python web service ----
  const procfile = read(join(dir, 'Procfile'));
  const hasReqs = has('requirements.txt') || has('pyproject.toml') || has('Pipfile');
  const webProc = procfile.match(/^web:\s*(.+)$/m)?.[1]?.trim();
  if (hasReqs || webProc) {
    const start = webProc
      || 'uvicorn app.main:app --host 0.0.0.0 --port $PORT';
    if (hasReqs) reasons.push('requirements.txt/pyproject → python runtime');
    if (webProc) reasons.push(`Procfile web: "${webProc}"`);
    return {
      kind: 'python', staticDir, hasRenderYaml,
      server: {
        runtime: 'python',
        buildCommand: 'pip install -r requirements.txt',
        startCommand: start,
        healthCheckPath: '/health',
      },
      reasons,
    };
  }

  // ---- Node web service ----
  let pkg = null;
  try { pkg = JSON.parse(read(join(dir, 'package.json')) || 'null'); } catch { /* */ }
  const serverFiles = ['server.js', 'server.mjs', 'index.js', 'app.mjs', 'main.js'];
  const foundServer = serverFiles.find((f) => has(f));
  const startScript = pkg?.scripts?.start;
  if (startScript || foundServer) {
    if (startScript) reasons.push(`package.json start: "${startScript}"`);
    if (foundServer) reasons.push(`server entry: ${foundServer}`);
    return {
      kind: 'node', staticDir, hasRenderYaml,
      server: {
        runtime: 'node',
        buildCommand: pkg?.scripts?.build ? 'npm install && npm run build' : 'npm install',
        startCommand: startScript ? 'npm start' : `node ${foundServer || 'server.js'}`,
        healthCheckPath: '/health',
      },
      reasons,
    };
  }

  // ---- Pure static ----
  reasons.push(staticDir ? `index.html in "${staticDir}", no server` : 'no server, no index.html (will upload root)');
  return { kind: 'static', staticDir: staticDir || '.', hasRenderYaml, server: null, reasons };
}
