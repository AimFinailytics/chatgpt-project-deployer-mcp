// Deploy to Cloudflare Pages via wrangler (direct upload — no GitHub App needed).
// Produces a https://<project>.pages.dev URL. Always-on, unlimited deploys (free).
import { run, api, log, slugify } from './util.mjs';

const WRANGLER = ['wrangler@latest'];

// Returns the project's real assigned subdomain (e.g. "calculator-e90.pages.dev")
// or null if the project doesn't exist. Cloudflare suffixes the subdomain when
// the bare <name>.pages.dev is already taken globally, so never assume it.
async function getProject({ accountId, apiToken, project }) {
  const { ok, json } = await api(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${project}`,
    { bearer: apiToken });
  return ok && json?.success ? json.result : null;
}

async function createProject({ accountId, apiToken, project, branch }) {
  const { ok, status, json } = await api(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects`,
    { method: 'POST', bearer: apiToken,
      body: { name: project, production_branch: branch } });
  if (!ok && status !== 409) throw new Error(`Cloudflare project create failed (${status}): ${JSON.stringify(json?.errors || json)}`);
}

// publishPath = absolute path to the static directory to upload.
export async function deployCloudflare({ name, publishPath, branch = 'main', cfg }) {
  const { apiToken, accountId } = cfg.cloudflare;
  const project = slugify(name);
  if (!apiToken || !accountId) {
    log.warn('No Cloudflare API token / account id — falling back to browser/runbook for Cloudflare.');
    return { project, url: `https://${project}.pages.dev`, mode: 'browser' };
  }

  const env = { ...process.env, CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: accountId };
  log.info(`Ensuring Cloudflare Pages project "${project}" …`);
  if (!(await getProject({ accountId, apiToken, project }))) {
    await createProject({ accountId, apiToken, project, branch });
    log.ok(`Created Pages project ${project}`);
  } else {
    log.ok(`Pages project ${project} exists`);
  }

  log.info('Uploading static assets via wrangler …');
  const res = await runWrangler(
    ['pages', 'deploy', publishPath, `--project-name=${project}`, `--branch=${branch}`, '--commit-dirty=true'],
    env);
  if (res.code !== 0) throw new Error(`wrangler pages deploy failed:\n${res.stderr || res.stdout}`);

  // Read the REAL assigned subdomain from the API — Cloudflare suffixes it when
  // the bare <name>.pages.dev is already taken, so we must not assume the URL.
  const proj = await getProject({ accountId, apiToken, project });
  const prodUrl = proj?.subdomain ? `https://${proj.subdomain}` : `https://${project}.pages.dev`;
  const preview = (res.stdout + res.stderr).match(/https:\/\/[a-z0-9]+\.[a-z0-9-]+\.pages\.dev/i)?.[0] || null;
  log.ok(`Cloudflare live: ${prodUrl}${preview ? `  (this deploy: ${preview})` : ''}`);
  return { project, url: prodUrl, previewUrl: preview, mode: 'token' };
}

function runWrangler(args, env) {
  // Use npx so wrangler need not be globally installed.
  return run('npx', ['--yes', ...WRANGLER, ...args], { env });
}
