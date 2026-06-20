// Optional static host: Netlify. OFF by default — only runs with the --netlify
// flag. Cloudflare is the default static target. Uses the netlify CLI, which must
// be installed (`npm i -g netlify-cli`) and logged in (`netlify login`).
import { run, log, slugify } from './util.mjs';

export async function deployNetlify({ name, publishPath, cfg }) {
  const site = slugify(name);
  const url = `https://${site}.netlify.app`;

  const ver = await run('netlify', ['--version'], { quiet: true });
  if (ver.code !== 0) {
    log.warn('netlify CLI not found — `npm i -g netlify-cli` then `netlify login`. Skipping Netlify.');
    return { site, url, mode: 'unavailable' };
  }

  // Create the site if it doesn't exist yet (best-effort; ignore "name taken").
  log.info(`Ensuring Netlify site "${site}" …`);
  await run('netlify', ['sites:create', '--name', site, '--disable-linking'], { cwd: publishPath, quiet: true });

  log.info('Deploying to Netlify (prod) …');
  const dep = await run('netlify', ['deploy', '--prod', '--dir', publishPath, '--site', site], { cwd: publishPath });
  if (dep.code !== 0) {
    log.warn(`Netlify deploy failed:\n${(dep.stderr || dep.stdout).split('\n').slice(-6).join('\n')}`);
    return { site, url, mode: 'error' };
  }
  const m = (dep.stdout + dep.stderr).match(/https:\/\/[a-z0-9-]+\.netlify\.app/i);
  const live = m?.[0] || url;
  log.ok(`Netlify live: ${live}`);
  return { site, url: live, mode: 'token' };
}
