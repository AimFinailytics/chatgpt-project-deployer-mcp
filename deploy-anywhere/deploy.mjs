#!/usr/bin/env node
// deploy-anywhere — give a project name, get live URLs on Cloudflare Pages + Render.
//
//   node deploy.mjs <project>        full deploy (GitHub -> Cloudflare + Render)
//   node deploy.mjs detect <project> show how a project would be classified (no deploy)
//   node deploy.mjs list             list resolvable local projects
//   node deploy.mjs setup            validate config + token status
//
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, log, slugify } from './lib/util.mjs';
import { resolveLocal, resolveGithub } from './lib/resolve.mjs';
import { detect } from './lib/detect.mjs';
import { ensureRepoAndPush } from './lib/github.mjs';
import { deployCloudflare } from './lib/cloudflare.mjs';
import { deployRender } from './lib/render.mjs';
import { deployNetlify } from './lib/netlify.mjs';

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = argv.filter((a) => !a.startsWith('--'));
const cmd = positional[0];
const rest = positional.slice(1);
const opts = {
  netlify: flags.has('--netlify'),     // additive: also deploy static to Netlify
  cloudflare: flags.has('--cloudflare'), // override: force Cloudflare
  render: flags.has('--render'),         // override: force Render
  both: flags.has('--both'),             // override: Cloudflare + Render
};
const cfg = loadConfig();

function tokenStatus() {
  return {
    github: cfg.github.token ? 'token' : 'browser',
    cloudflare: cfg.cloudflare.apiToken && cfg.cloudflare.accountId ? 'token' : 'browser',
    render: cfg.render.apiKey ? 'token' : 'browser',
  };
}

async function findProject(nameOrPath) {
  const dir = resolveLocal(nameOrPath, cfg.projectRoots);
  // Always name the project after the resolved folder's base name — never the
  // full path (a path arg would otherwise slugify drive + every segment).
  if (dir) return { dir, name: slugify(dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop()) };
  // Not local — try GitHub (clone it so we can redeploy from a working copy).
  const repo = await resolveGithub(nameOrPath, cfg.github);
  if (repo) return { dir: null, name: slugify(repo.name), githubRepo: repo };
  return null;
}

async function cmdSetup() {
  log.step('deploy-anywhere — configuration');
  const s = tokenStatus();
  log.info(`GitHub:     ${s.github === 'token' ? 'API token set ✓' : 'no token (browser fallback)'}  owner=${cfg.github.owner} (${cfg.github.ownerType})`);
  log.info(`Cloudflare: ${s.cloudflare === 'token' ? 'API token + account set ✓' : 'missing token/account (browser fallback)'}  account=${cfg.cloudflare.accountId || '—'}`);
  log.info(`Render:     ${s.render === 'token' ? 'API key set ✓' : 'no key (browser fallback)'}`);
  log.info(`Project roots: ${cfg.projectRoots.join(', ')}`);
  const ready = s.github === 'token' && s.cloudflare === 'token' && s.render === 'token';
  if (ready) log.ok('Fully autonomous: a deploy will run end-to-end with zero clicks.');
  else log.warn('Some steps will need the browser runbook. See README / RUNBOOK-browser.md.');
}

function cmdList() {
  log.step('Resolvable local projects');
  for (const root of cfg.projectRoots) {
    if (!existsSync(root)) continue;
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const dir = join(root, e.name);
      let kind = '—';
      try { kind = detect(dir).kind; } catch { /* ignore */ }
      console.log(`  ${e.name.padEnd(48)} ${kind.padEnd(7)} ${dir}`);
    }
  }
}

// Decide hosting targets by type:
//   static site  -> Cloudflare   (Netlify optional via --netlify)
//   live/dynamic -> Render       (node / python / docker = a real server)
// Overrides: --cloudflare/--render force a target; --both = Cloudflare+Render;
//            --netlify is additive (also push the static build to Netlify).
function planTargets(d) {
  const targets = new Set();
  if (opts.both) { targets.add('cloudflare'); targets.add('render'); }
  else if (opts.cloudflare || opts.render) {
    if (opts.cloudflare) targets.add('cloudflare');
    if (opts.render) targets.add('render');
  } else {
    targets.add(d.kind === 'static' ? 'cloudflare' : 'render');
  }
  if (opts.netlify) targets.add('netlify');
  return targets;
}

async function cmdPlan(nameOrPath) {
  const found = await findProject(nameOrPath);
  if (!found?.dir) { log.err(`Could not resolve a local folder for "${nameOrPath}".`); process.exit(1); }
  const d = detect(found.dir);
  const targets = planTargets(d);
  log.step(`Plan — ${found.name}`);
  log.info(`Kind:    ${d.kind}${d.hasRenderYaml ? '  (+ render.yaml)' : ''}`);
  log.info(`Targets: ${[...targets].join(' + ')}`);
  log.dim(d.kind === 'static' ? '· static → Cloudflare (Netlify only with --netlify)' : '· live/dynamic → Render');
}

async function cmdDetect(nameOrPath) {
  const found = await findProject(nameOrPath);
  if (!found?.dir) { log.err(`Could not resolve a local folder for "${nameOrPath}".`); process.exit(1); }
  const d = detect(found.dir);
  log.step(`Detection — ${found.name}`);
  log.info(`Path:  ${found.dir}`);
  log.info(`Kind:  ${d.kind}${d.hasRenderYaml ? '  (+ render.yaml blueprint)' : ''}`);
  if (d.server) { log.info(`Build: ${d.server.buildCommand || '(none)'}`); log.info(`Start: ${d.server.startCommand || d.server.runtime}`); }
  log.info(`Static dir for Cloudflare: ${d.staticDir ?? '(none — server-only)'}`);
  d.reasons.forEach((r) => log.dim('· ' + r));
}

async function cmdDeploy(nameOrPath) {
  log.step(`Deploying "${nameOrPath}"`);
  const found = await findProject(nameOrPath);
  if (!found) { log.err(`Could not find "${nameOrPath}" locally or on GitHub (${cfg.github.owner}).`); process.exit(1); }
  if (!found.dir) {
    log.err(`Found GitHub repo ${found.githubRepo.full_name} but no local copy. Clone it first, then re-run with the path.`);
    log.dim(`git clone ${found.githubRepo.clone_url}`);
    process.exit(1);
  }

  const { dir, name } = found;
  const d = detect(dir);
  log.ok(`Resolved ${name} → ${dir}  (${d.kind})`);

  const targets = planTargets(d);
  log.info(`Routing: ${d.kind} → ${[...targets].join(' + ')}`);

  // 1) GitHub: ensure repo + push (source of truth; required for Render auto-deploy).
  const gh = await ensureRepoAndPush({ dir, name, cfg });

  const results = { GitHub: { url: gh.webUrl, mode: gh.mode } };

  // 2) Static hosts (Cloudflare / Netlify) — need a static directory.
  if (targets.has('cloudflare')) {
    if (d.staticDir) results.Cloudflare = await deployCloudflare({ name, publishPath: join(dir, d.staticDir), branch: 'main', cfg });
    else { log.warn(`No static front-end for "${name}" — can't deploy to Cloudflare. Did you mean Render?`); results.Cloudflare = { url: '(skipped — no static front-end)', mode: 'skipped' }; }
  }
  if (targets.has('netlify')) {
    if (d.staticDir) results.Netlify = await deployNetlify({ name, publishPath: join(dir, d.staticDir), cfg });
    else log.warn(`No static front-end for "${name}" — skipping Netlify.`);
  }

  // 3) Dynamic host (Render) — runs the real server / live-data app.
  if (targets.has('render')) {
    results.Render = await deployRender({ name, repoUrl: gh.webUrl, detection: d, branch: 'main', cfg });
  }

  // Summary
  log.step('Live URLs');
  const tag = (m) => m === 'browser' ? '   (needs browser runbook)' : m === 'blueprint' ? '   (finish via Render Blueprint — see runbook)' : m === 'unavailable' ? '   (CLI not available)' : m === 'error' ? '   (failed — see log)' : '';
  for (const [k, v] of Object.entries(results)) console.log(`  ${(k + ':').padEnd(12)} ${v.url}${tag(v.mode)}`);
  const pending = Object.values(results).filter((x) => x.mode === 'browser' || x.mode === 'blueprint' || x.mode === 'error');
  if (pending.length) log.warn(`${pending.length} step(s) need attention — see RUNBOOK-browser.md / the log above.`);
  else log.ok(`Deployed autonomously to ${[...targets].join(' + ')}.${targets.has('render') ? ' Render finishes its first build in ~1-2 min.' : ''}`);
}

(async () => {
  try {
    if (!cmd || cmd === 'help' || cmd === '--help') {
      console.log(`deploy-anywhere — routes by type:  static → Cloudflare   |   live/dynamic → Render

  node deploy.mjs <project>          deploy (auto-routed by detected type)
  node deploy.mjs plan <project>     show where it WOULD deploy (no deploy)
  node deploy.mjs detect <project>   show classification only
  node deploy.mjs list               list local projects
  node deploy.mjs setup              show config / token status

  flags:
    --netlify       also publish the static build to Netlify (additive)
    --cloudflare    force Cloudflare (override auto-route)
    --render        force Render (override auto-route)
    --both          force Cloudflare + Render`);
      return;
    }
    if (cmd === 'setup') return await cmdSetup();
    if (cmd === 'list') return cmdList();
    if (cmd === 'detect') return await cmdDetect(rest[0]);
    if (cmd === 'plan') return await cmdPlan(rest[0]);
    // default: treat cmd as the project name/path
    return await cmdDeploy(cmd);
  } catch (e) {
    log.err(e.message || String(e));
    process.exit(1);
  }
})();
