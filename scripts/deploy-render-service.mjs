import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const localConfigPath = 'C:/Users/ManasKotrru/Claude/deploy-anywhere/deploy.config.json';
const serviceName = 'chatgpt-project-deployer-mcp';
const branch = 'main';

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: root, maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error && options.must !== false) {
        reject(new Error(`${cmd} ${args.join(' ')} failed\n${stderr || stdout || error.message}`));
        return;
      }
      resolve({ code: error?.code ?? 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

async function api(url, { method = 'GET', token, body } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: response.ok, status: response.status, json };
}

function loadConfig() {
  if (!existsSync(localConfigPath)) throw new Error(`Missing local deploy config: ${localConfigPath}`);
  const cfg = JSON.parse(readFileSync(localConfigPath, 'utf8'));
  const githubToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || cfg.github?.token;
  const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN || cfg.cloudflare?.apiToken;
  const cloudflareAccountId = process.env.CLOUDFLARE_ACCOUNT_ID || cfg.cloudflare?.accountId;
  const renderKey = process.env.RENDER_API_KEY || cfg.render?.apiKey;
  if (!githubToken || !cloudflareToken || !cloudflareAccountId || !renderKey) {
    throw new Error('Missing one or more required deployment tokens.');
  }
  return {
    githubToken,
    githubOwner: cfg.github?.owner || 'AimFinailytics',
    githubOwnerType: cfg.github?.ownerType || 'org',
    cloudflareToken,
    cloudflareAccountId,
    renderKey,
    renderRegion: cfg.render?.region || 'oregon',
    renderPlan: cfg.render?.plan || 'free',
    renderOwnerId: cfg.render?.ownerId || '',
  };
}

async function githubApi(url, { method = 'GET', token, body } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      Authorization: `token ${token}`,
      'User-Agent': 'project-deployer-mcp',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: response.ok, status: response.status, json };
}

async function ensureGithubRepo(cfg) {
  const repoUrl = `https://github.com/${cfg.githubOwner}/${serviceName}`;
  const repoGitUrl = `${repoUrl}.git`;
  const exists = await githubApi(`https://api.github.com/repos/${cfg.githubOwner}/${serviceName}`, { token: cfg.githubToken });
  if (!exists.ok) {
    const endpoint = cfg.githubOwnerType === 'org'
      ? `https://api.github.com/orgs/${cfg.githubOwner}/repos`
      : 'https://api.github.com/user/repos';
    const created = await githubApi(endpoint, {
      method: 'POST',
      token: cfg.githubToken,
      body: { name: serviceName, private: false, auto_init: false, description: 'ChatGPT Project Deployer MCP backend' },
    });
    if (!created.ok && created.status !== 422) {
      throw new Error(`GitHub repo create failed (${created.status}): ${JSON.stringify(created.json)}`);
    }
  }

  if (!existsSync(join(root, '.git'))) await run('git', ['init', '-b', branch]);
  await run('git', ['add', '-A']);
  const status = await run('git', ['status', '--porcelain'], { must: false });
  const head = await run('git', ['rev-parse', '--verify', 'HEAD'], { must: false });
  if (status.stdout.trim() || head.code !== 0) {
    await run('git', ['-c', 'user.name=project-deployer-mcp', '-c', 'user.email=deploy@aimfiinsight.com', 'commit', '-m', 'Deploy project deployer MCP backend']);
  }
  await run('git', ['branch', '-M', branch], { must: false });
  await run('git', ['remote', 'remove', 'origin'], { must: false });
  const authed = repoGitUrl.replace('https://', `https://x-access-token:${cfg.githubToken}@`);
  await run('git', ['remote', 'add', 'origin', authed]);
  await run('git', ['push', '-u', 'origin', branch, '--force']);
  await run('git', ['remote', 'set-url', 'origin', repoGitUrl], { must: false });
  return repoUrl;
}

async function getRenderOwnerId(cfg) {
  if (cfg.renderOwnerId) return cfg.renderOwnerId;
  const owners = await api('https://api.render.com/v1/owners', { token: cfg.renderKey });
  if (!owners.ok || !Array.isArray(owners.json) || owners.json.length === 0) {
    throw new Error(`Could not resolve Render owner (${owners.status}).`);
  }
  return owners.json[0].owner.id;
}

async function findRenderService(cfg) {
  const found = await api(`https://api.render.com/v1/services?name=${encodeURIComponent(serviceName)}&limit=20`, { token: cfg.renderKey });
  if (!found.ok || !Array.isArray(found.json)) return null;
  return found.json.find((entry) => entry.service?.name === serviceName)?.service || null;
}

async function upsertEnvVar(cfg, serviceId, key, value) {
  const result = await api(`https://api.render.com/v1/services/${serviceId}/env-vars/${encodeURIComponent(key)}`, {
    method: 'PUT',
    token: cfg.renderKey,
    body: { value },
  });
  if (!result.ok) throw new Error(`Render env var ${key} failed (${result.status}): ${JSON.stringify(result.json)}`);
}

async function ensureRenderService(cfg, repoUrl) {
  const envVars = [
    { key: 'GITHUB_TOKEN', value: cfg.githubToken },
    { key: 'CLOUDFLARE_API_TOKEN', value: cfg.cloudflareToken },
    { key: 'CLOUDFLARE_ACCOUNT_ID', value: cfg.cloudflareAccountId },
    { key: 'RENDER_API_KEY', value: cfg.renderKey },
  ];

  let service = await findRenderService(cfg);
  if (!service) {
    const ownerId = await getRenderOwnerId(cfg);
    const created = await api('https://api.render.com/v1/services', {
      method: 'POST',
      token: cfg.renderKey,
      body: {
        type: 'web_service',
        name: serviceName,
        ownerId,
        repo: repoUrl,
        branch,
        autoDeploy: 'yes',
        envVars,
        serviceDetails: {
          runtime: 'node',
          env: 'node',
          region: cfg.renderRegion,
          plan: cfg.renderPlan,
          healthCheckPath: '/health',
          envSpecificDetails: {
            buildCommand: 'npm install',
            startCommand: 'npm start',
          },
        },
      },
    });
    if (!created.ok) throw new Error(`Render service create failed (${created.status}): ${JSON.stringify(created.json)}`);
    service = created.json.service || created.json;
  } else {
    for (const item of envVars) await upsertEnvVar(cfg, service.id, item.key, item.value);
    await api(`https://api.render.com/v1/services/${service.id}/deploys`, {
      method: 'POST',
      token: cfg.renderKey,
      body: { clearCache: 'do_not_clear' },
    });
  }

  return {
    id: service.id,
    name: service.name,
    url: service.serviceDetails?.url || `https://${serviceName}.onrender.com`,
  };
}

const cfg = loadConfig();
const repoUrl = await ensureGithubRepo(cfg);
const render = await ensureRenderService(cfg, repoUrl);
console.log(JSON.stringify({
  repoUrl,
  renderUrl: render.url,
  mcpUrl: `${render.url.replace(/\/+$/, '')}/mcp`,
  healthUrl: `${render.url.replace(/\/+$/, '')}/health`,
}, null, 2));
