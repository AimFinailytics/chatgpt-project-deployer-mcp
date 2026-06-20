// Ensure a GitHub repo exists for the project and push the current code to `main`.
// Token mode = fully autonomous. Without a token, returns a runbook flag so the
// orchestrator can fall back to the browser flow.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run, api, log, slugify } from './util.mjs';

async function repoExists(owner, repo, token) {
  const { ok } = await api(`https://api.github.com/repos/${owner}/${repo}`, { token });
  return ok;
}

// Decide which create endpoint to use by asking the API who the token belongs to.
// If `owner` is the authenticated user -> /user/repos; otherwise treat as an org.
async function resolveOwnerType({ owner, ownerType, token }) {
  if (ownerType === 'user' || ownerType === 'org') {
    // Trust an explicit config value, but verify the simple case.
  }
  const me = await api('https://api.github.com/user', { token });
  if (me.ok && me.json?.login?.toLowerCase() === owner.toLowerCase()) return 'user';
  // Confirm it's actually an org before assuming.
  const o = await api(`https://api.github.com/orgs/${owner}`, { token });
  return o.ok ? 'org' : 'user';
}

async function createRepo({ owner, ownerType, repo, token }) {
  const kind = await resolveOwnerType({ owner, ownerType, token });
  const url = kind === 'org'
    ? `https://api.github.com/orgs/${owner}/repos`
    : `https://api.github.com/user/repos`;
  const { ok, status, json } = await api(url, {
    method: 'POST', token,
    body: { name: repo, private: false, auto_init: false, description: 'Deployed via deploy-anywhere' },
  });
  if (!ok && status !== 422) throw new Error(`GitHub repo create failed (${status}, owner kind=${kind}): ${JSON.stringify(json)}`);
  return `https://github.com/${owner}/${repo}`;
}

// Initialise git in `dir` if needed, commit everything, set the origin remote, push main.
async function pushLocal(dir, remoteHttps, token, owner) {
  const gitDir = join(dir, '.git');
  if (!existsSync(gitDir)) {
    await run('git', ['init', '-b', 'main'], { cwd: dir, must: true });
  }
  // Make sure there's at least one commit.
  await run('git', ['add', '-A'], { cwd: dir, must: true });
  const status = await run('git', ['status', '--porcelain'], { cwd: dir, quiet: true });
  const head = await run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: dir, quiet: true });
  if (status.stdout.trim() || head.code !== 0) {
    await run('git', ['-c', 'user.name=deploy-anywhere', '-c', 'user.email=deploy@aimfiinsight.com',
      'commit', '-m', 'Deploy via deploy-anywhere'], { cwd: dir, must: true });
  }
  await run('git', ['branch', '-M', 'main'], { cwd: dir, quiet: true });
  // Auth-embedded remote so the push needs no interactive prompt.
  const authedRemote = token
    ? remoteHttps.replace('https://', `https://x-access-token:${token}@`)
    : remoteHttps;
  await run('git', ['remote', 'remove', 'origin'], { cwd: dir, quiet: true });
  await run('git', ['remote', 'add', 'origin', authedRemote], { cwd: dir, must: true });
  const push = await run('git', ['push', '-u', 'origin', 'main', '--force'], { cwd: dir });
  // Scrub the token back out of the stored remote.
  await run('git', ['remote', 'set-url', 'origin', remoteHttps], { cwd: dir, quiet: true });
  if (push.code !== 0) throw new Error(`git push failed:\n${push.stderr || push.stdout}`);
}

export async function ensureRepoAndPush({ dir, name, cfg }) {
  const { token, owner, ownerType } = cfg.github;
  const repo = slugify(name);
  const remoteHttps = `https://github.com/${owner}/${repo}.git`;
  const webUrl = `https://github.com/${owner}/${repo}`;

  if (!token) {
    log.warn('No GitHub token — falling back to browser/runbook for the GitHub step.');
    return { repo, owner, webUrl, remoteHttps, mode: 'browser' };
  }

  log.info(`Checking GitHub repo ${owner}/${repo} …`);
  if (await repoExists(owner, repo, token)) {
    log.ok(`Repo exists: ${webUrl}`);
  } else {
    await createRepo({ owner, ownerType, repo, token });
    log.ok(`Created repo: ${webUrl}`);
  }
  await pushLocal(dir, remoteHttps, token, owner);
  log.ok(`Pushed main → ${webUrl}`);
  return { repo, owner, webUrl, remoteHttps, mode: 'token' };
}
