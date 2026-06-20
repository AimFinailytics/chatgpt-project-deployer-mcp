// Deploy to Render via the REST API. Creates (or finds) a service wired to the
// GitHub repo with autoDeploy on, so every future `git push` redeploys.
import { api, log, slugify } from './util.mjs';

const BASE = 'https://api.render.com/v1';

async function getOwnerId(apiKey, configured) {
  if (configured) return configured;
  const { ok, json } = await api(`${BASE}/owners`, { bearer: apiKey });
  if (!ok || !json?.length) throw new Error('Could not list Render owners — set render.ownerId in config.');
  return json[0].owner.id;
}

async function findService(apiKey, name) {
  const { ok, json } = await api(`${BASE}/services?name=${encodeURIComponent(name)}&limit=20`, { bearer: apiKey });
  if (!ok || !Array.isArray(json)) return null;
  return json.find((s) => s.service?.name === name)?.service || null;
}

export async function deployRender({ name, repoUrl, detection, branch = 'main', cfg }) {
  const { apiKey, region, plan } = cfg.render;
  const service = slugify(name);
  if (!apiKey) {
    log.warn('No Render API key — falling back to browser/runbook for Render.');
    return { service, url: `https://${service}.onrender.com`, mode: 'browser' };
  }
  if (!repoUrl) throw new Error('Render needs a GitHub repo URL (the GitHub step must run first).');

  // Docker apps are best deployed through Render's Blueprint flow (render.yaml)
  // rather than a guessed docker API body. Node/Python/static use the API below.
  if (detection.kind === 'docker') {
    log.warn(`"${service}" is Docker-based → use Render Blueprint (one-click from render.yaml). See RUNBOOK-browser.md.`);
    return { service, url: `https://${service}.onrender.com`, mode: 'blueprint', repoUrl };
  }

  const ownerId = await getOwnerId(apiKey, cfg.render.ownerId);

  const existing = await findService(apiKey, service);
  if (existing) {
    log.ok(`Render service exists: ${service} — triggering deploy`);
    await api(`${BASE}/services/${existing.id}/deploys`, { method: 'POST', bearer: apiKey, body: { clearCache: 'do_not_clear' } });
    return { service, url: existing.serviceDetails?.url || `https://${service}.onrender.com`, id: existing.id, mode: 'token' };
  }

  const s = detection.server;
  const isWeb = Boolean(s); // node or python -> web_service; else static_site
  const body = isWeb
    ? {
        type: 'web_service', name: service, ownerId, repo: repoUrl, branch, autoDeploy: 'yes',
        serviceDetails: {
          env: s.runtime,                  // 'node' | 'python'
          region, plan,
          healthCheckPath: s.healthCheckPath || '/health',
          envSpecificDetails: { buildCommand: s.buildCommand, startCommand: s.startCommand },
        },
      }
    : {
        type: 'static_site', name: service, ownerId, repo: repoUrl, branch, autoDeploy: 'yes',
        serviceDetails: {
          buildCommand: '',
          publishPath: detection.staticDir && detection.staticDir !== '.' ? detection.staticDir : './',
        },
      };

  log.info(`Creating Render ${body.type} "${service}" (${s?.runtime || 'static'}) from ${repoUrl} …`);
  const { ok, status, json } = await api(`${BASE}/services`, { method: 'POST', bearer: apiKey, body });
  if (!ok) throw new Error(`Render create failed (${status}): ${JSON.stringify(json?.message || json)}`);
  const svc = json.service || json;
  const url = svc?.serviceDetails?.url || `https://${service}.onrender.com`;
  log.ok(`Render service created: ${url}  (first build running)`);
  return { service, url, id: svc?.id, mode: 'token' };
}
