import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORT = Number(process.env.PORT || 8788);
const APP_ROOT = process.cwd();
const WORKSPACE_ROOT = process.env.DEPLOY_WORKSPACE_ROOT || path.join(os.tmpdir(), 'project-deployer-workspace');
const DEPLOY_ANYWHERE = process.env.DEPLOY_ANYWHERE || path.join(APP_ROOT, 'deploy-anywhere', 'deploy.mjs');
const MAX_FILES = 80;
const MAX_FILE_BYTES = 2_500_000;
const MAX_TOTAL_BYTES = 10_000_000;

function slugify(value) {
  return String(value || 'chatgpt-site')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50) || 'chatgpt-site';
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

function safeRelativePath(rawPath) {
  const normalized = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) throw new Error(`Invalid file path: ${rawPath}`);
  const clean = path.posix.normalize(normalized);
  if (clean.startsWith('../') || clean === '..' || path.isAbsolute(clean)) {
    throw new Error(`Unsafe file path: ${rawPath}`);
  }
  return clean;
}

function runNode(args, options = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, {
      cwd: WORKSPACE_ROOT,
      timeout: 240_000,
      maxBuffer: 80 * 1024 * 1024,
      windowsHide: true,
      ...options,
    }, (error, stdout, stderr) => {
      resolve({
        code: error?.code ?? 0,
        signal: error?.signal,
        stdout: stdout || '',
        stderr: stderr || '',
        error: error?.message || '',
      });
    });
  });
}

async function ensureWorkspaceRoot() {
  await mkdir(WORKSPACE_ROOT, { recursive: true });
}

async function writeSiteFiles(projectDir, files) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('files must contain at least index.html');
  if (files.length > MAX_FILES) throw new Error(`Too many files: ${files.length} > ${MAX_FILES}`);

  let totalBytes = 0;
  let hasIndex = false;

  for (const file of files) {
    const rel = safeRelativePath(file.path);
    if (rel.toLowerCase() === 'index.html') hasIndex = true;

    const encoding = file.encoding || 'utf8';
    let data;
    if (encoding === 'base64') {
      data = Buffer.from(String(file.content || ''), 'base64');
    } else {
      data = Buffer.from(String(file.content || ''), 'utf8');
    }

    if (data.length > MAX_FILE_BYTES) throw new Error(`${rel} is too large (${data.length} bytes)`);
    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`Site payload is too large (${totalBytes} bytes)`);

    const dest = path.join(projectDir, rel);
    const resolvedDest = path.resolve(dest);
    const resolvedRoot = path.resolve(projectDir);
    if (!resolvedDest.startsWith(resolvedRoot + path.sep) && resolvedDest !== resolvedRoot) {
      throw new Error(`Unsafe file path escaped project folder: ${rel}`);
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, data);
  }

  if (!hasIndex) throw new Error('Static site deployment requires index.html at the project root');
  await writeFile(path.join(projectDir, '.project-deployer-mcp.json'), JSON.stringify({
    createdBy: 'chatgpt-deployer-mcp',
    createdAt: new Date().toISOString(),
  }, null, 2));
}

async function prepareProjectDir(projectSlug, files) {
  const slug = slugify(projectSlug);
  let projectDir = path.join(WORKSPACE_ROOT, slug);

  if (existsSync(projectDir)) {
    const marker = path.join(projectDir, '.project-deployer-mcp.json');
    if (existsSync(marker)) {
      await rm(projectDir, { recursive: true, force: true });
    } else {
      projectDir = path.join(WORKSPACE_ROOT, `${slug}-${Date.now().toString(36)}`);
    }
  }

  await mkdir(projectDir, { recursive: true });
  await writeSiteFiles(projectDir, files);
  return { slug: path.basename(projectDir), projectDir };
}

function parseUrls(output) {
  const clean = stripAnsi(output);
  const github = clean.match(/GitHub:\s+(https:\/\/\S+)/i)?.[1] || clean.match(/Pushed main .*?(https:\/\/github\.com\/\S+)/i)?.[1] || '';
  const cloudflare = clean.match(/Cloudflare:\s+(https:\/\/\S+)/i)?.[1] || clean.match(/Cloudflare live:\s+(https:\/\/\S+)/i)?.[1] || '';
  const render = clean.match(/Render:\s+(https:\/\/\S+)/i)?.[1] || '';
  return {
    github: github.replace(/[)\].,]+$/, ''),
    cloudflare: cloudflare.replace(/[)\].,]+$/, ''),
    render: render.replace(/[)\].,]+$/, ''),
    cleanLog: clean,
  };
}

async function verifyUrl(url, expectedTitle) {
  if (!url) return { ok: false, status: 0, title: '', error: 'No URL returned' };
  try {
    const res = await fetch(url, { redirect: 'follow' });
    const text = await res.text();
    const title = text.match(/<title[^>]*>(.*?)<\/title>/is)?.[1]?.trim() || '';
    return {
      ok: res.ok && (!expectedTitle || title.toLowerCase().includes(expectedTitle.toLowerCase()) || text.toLowerCase().includes(expectedTitle.toLowerCase())),
      status: res.status,
      title,
      error: '',
    };
  } catch (error) {
    return { ok: false, status: 0, title: '', error: error.message };
  }
}

function makeServer() {
  const server = new McpServer({
    name: 'project-deployer',
    version: '1.0.0',
  });

  server.registerTool('deploy_static_site', {
    title: 'Deploy static site',
    description: [
      'Deploy a complete static website to Cloudflare Pages and return the verified public URL.',
      'Use only after the user explicitly says "deploy project" or asks for project-deployer.',
      'Pass every file needed by the site. Text files should use utf8; binary assets should use base64.',
      'Requires index.html at the root.'
    ].join(' '),
    inputSchema: {
      project_slug: z.string().min(3).max(60).describe('URL-safe project name, such as valuation-launchpad'),
      expected_title: z.string().optional().describe('Expected homepage title or distinctive phrase for verification'),
      files: z.array(z.object({
        path: z.string().describe('Relative path, for example index.html or assets/styles.css'),
        content: z.string().describe('File content as utf8 text or base64'),
        encoding: z.enum(['utf8', 'base64']).default('utf8'),
      })).min(1).max(MAX_FILES),
    },
    outputSchema: {
      success: z.boolean(),
      project_slug: z.string(),
      public_url: z.string(),
      github_url: z.string(),
      local_path: z.string(),
      verification: z.object({
        ok: z.boolean(),
        status: z.number(),
        title: z.string(),
        error: z.string(),
      }),
      log_excerpt: z.string(),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
      idempotentHint: false,
    },
  }, async ({ project_slug, expected_title, files }) => {
    await ensureWorkspaceRoot();
    const { slug, projectDir } = await prepareProjectDir(project_slug, files);
    const deploy = await runNode([DEPLOY_ANYWHERE, projectDir]);
    const combined = `${deploy.stdout}\n${deploy.stderr}`;
    const parsed = parseUrls(combined);
    const publicUrl = parsed.cloudflare || parsed.render;
    const verification = await verifyUrl(publicUrl, expected_title || '');
    const success = deploy.code === 0 && verification.ok && Boolean(publicUrl);
    const structuredContent = {
      success,
      project_slug: slug,
      public_url: publicUrl,
      github_url: parsed.github,
      local_path: projectDir,
      verification,
      log_excerpt: parsed.cleanLog.split('\n').slice(-30).join('\n'),
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
      isError: !success,
    };
  });

  server.registerTool('deployment_backend_status', {
    title: 'Deployment backend status',
    description: 'Check whether the deployment backend is configured and can run deploy-anywhere.',
    inputSchema: {},
    outputSchema: {
      ok: z.boolean(),
      deploy_anywhere_path: z.string(),
      workspace_root: z.string(),
      setup_excerpt: z.string(),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
      idempotentHint: true,
    },
  }, async () => {
    await ensureWorkspaceRoot();
    const setup = await runNode([DEPLOY_ANYWHERE, 'setup']);
    const structuredContent = {
      ok: setup.code === 0,
      deploy_anywhere_path: DEPLOY_ANYWHERE,
      workspace_root: WORKSPACE_ROOT,
      setup_excerpt: stripAnsi(`${setup.stdout}\n${setup.stderr}`).trim(),
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent,
      isError: !structuredContent.ok,
    };
  });

  return server;
}

const app = createMcpExpressApp({ host: '0.0.0.0' });

app.get('/health', (_req, res) => {
  res.json({ ok: true, name: 'project-deployer', endpoint: '/mcp' });
});

app.post('/mcp', async (req, res) => {
  const server = makeServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error('MCP request failed:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: error.message || 'Internal server error' },
        id: null,
      });
    }
  } finally {
    res.on('close', async () => {
      await transport.close();
      await server.close();
    });
  }
});

app.get('/mcp', (_req, res) => {
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST /mcp' }, id: null });
});

app.listen(PORT, (error) => {
  if (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
  console.log(`project-deployer MCP server listening on http://localhost:${PORT}/mcp`);
});
