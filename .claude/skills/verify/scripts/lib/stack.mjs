// The local stack: start and stop services, doctor, seed, read-only SQL, host page.

import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ARTIFACTS,
  CREDS_FILE,
  CliError,
  API_PORT,
  ENTRY,
  HOST_PORT,
  LOG_DIR,
  MODE_FILE,
  PG_CONTAINER,
  PG_PORT,
  PIDS_FILE,
  REPO,
  STATE_FILE,
  URLS,
  WEB_PORT,
  WIDGET_PORT,
  readJson,
  writeJson,
} from './core.mjs';
import {
  httpStatus,
  killTree,
  localDatabaseUrl,
  owns,
  pids,
  requireExecutable,
  startDetached,
  waitFor,
} from './proc.mjs';

// Each app learns the verify ports from env, so its own .env files stay on the
// everyday ports and are never edited.
const API_ENV = {
  PORT: String(API_PORT),
  CORS_ORIGIN: URLS.web,
  DASHBOARD_URL: URLS.web,
  // Keep verification off Upstash: the local Docker Redis serves this run.
  REDIS_URL: 'redis://localhost:6379',
};
const WEB_ENV = { NEXT_PUBLIC_API_URL: URLS.apiRoot, NEXT_PUBLIC_WIDGET_URL: URLS.widget };
const WIDGET_ENV = { VITE_API_BASE_URL: URLS.apiRoot };

const API = {
  cwd: 'apps/api',
  cmd: ['bun', 'run', 'dev'],
  port: API_PORT,
  ready: `${URLS.apiRoot}/health`,
  env: API_ENV,
};

// Services `stack up` starts. Each is stopped by its recorded pid, never by name.
// dev: hot-reloading servers, for driving features while code changes.
// prod: the built dashboard (`next start`) and the built widget bundle served by
// the host page, for performance numbers. Dev-mode timings are not the product's.
// web runs `next` directly: its `dev` script pins --port 3000.
export const MODES = {
  dev: {
    api: API,
    web: {
      cwd: 'apps/web',
      cmd: ['bun', 'run', 'next', 'dev', '--port', String(WEB_PORT)],
      port: WEB_PORT,
      ready: `${URLS.web}/sign-in`,
      env: { ...WEB_ENV, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=4096`.trim() },
    },
    widget: {
      cwd: 'apps/widget',
      cmd: ['bun', 'run', 'dev', '--port', String(WIDGET_PORT), '--strictPort'],
      port: WIDGET_PORT,
      ready: `${URLS.widget}/src/main.tsx`,
      env: WIDGET_ENV,
    },
    host: { internal: true, port: HOST_PORT, ready: `${URLS.host}/health`, args: [] },
  },
  prod: {
    // The compiled API (`nest build` output), run without the file watcher.
    api: { ...API, cmd: ['bun', 'run', 'start:prod'] },
    web: {
      cwd: 'apps/web',
      cmd: ['bun', 'run', 'next', 'start', '--port', String(WEB_PORT)],
      port: WEB_PORT,
      ready: `${URLS.web}/sign-in`,
      env: WEB_ENV,
    },
    host: { internal: true, port: HOST_PORT, ready: `${URLS.host}/widget.js`, args: ['--prod'] },
  },
};

// The builds prod mode needs before it starts anything.
// Next and Vite inline the public URLs at build time, so builds get the same env.
const PROD_BUILDS = [
  { name: 'api', cwd: 'apps/api', env: {} },
  { name: 'web', cwd: 'apps/web', env: WEB_ENV },
  { name: 'widget', cwd: 'apps/widget', env: WIDGET_ENV },
];

export function modeInfo() {
  return readJson(MODE_FILE, { mode: 'dev' });
}

export function currentMode() {
  return modeInfo().mode;
}

function gitHead() {
  try {
    const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--', 'apps', 'packages'], { cwd: REPO, encoding: 'utf8' }).trim();
    return dirty ? `${head}+uncommitted` : head;
  } catch {
    return 'unknown';
  }
}

function build(target) {
  const logFile = join(LOG_DIR, `build-${target.name}.log`);
  mkdirSync(LOG_DIR, { recursive: true });
  const start = Date.now();
  try {
    const output = execFileSync('bun', ['run', 'build'], {
      cwd: join(REPO, target.cwd),
      env: { ...process.env, ...target.env },
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    writeFileSync(logFile, output);
  } catch (err) {
    writeFileSync(logFile, `${err.stdout ?? ''}${err.stderr ?? ''}`);
    throw new CliError(`${target.name} build failed`, `see ${logFile}`);
  }
  return `${Math.round((Date.now() - start) / 1000)}s`;
}

export async function stackUp({ only, reuse = false, prod = false } = {}) {
  const mode = prod ? 'prod' : 'dev';
  const services = MODES[mode];
  // Performance numbers must come from this run's own build, never from a
  // server someone else started.
  if (prod && reuse) throw new CliError('--reuse is not allowed with --prod', 'stop the other server, then start the prod stack');
  // Chrome serves both modes, so only app services count as a running stack.
  const running = Object.entries(pids()).filter(([name, entry]) => name !== 'browser' && owns(entry));
  if (running.length && currentMode() !== mode) {
    throw new CliError(`a ${currentMode()} stack is running`, 'run: cw-verify stack down, then start the other mode');
  }
  const databaseUrl = localDatabaseUrl();
  requireExecutable('docker');
  requireExecutable('bun');
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', windowsHide: true });
  } catch {
    throw new CliError('Docker is not running', 'start Docker Desktop, wait until it reports running, then retry');
  }
  execFileSync('docker', ['compose', 'up', '-d', '--wait'], { cwd: REPO, stdio: 'ignore' });
  const builds = {};
  let info = modeInfo();
  if (prod && !running.length) {
    for (const target of PROD_BUILDS) builds[target.name] = build(target);
    info = { mode, builtFrom: gitHead(), builtAt: new Date().toISOString() };
  } else if (prod) {
    // Already running: say so plainly. Rebuilding needs a restart.
    builds.note = `serving the build from ${info.builtAt} (${info.builtFrom}); run stack down, then stack up --prod to rebuild`;
  } else {
    info = { mode };
  }
  writeJson(MODE_FILE, info);
  const recorded = pids();
  const started = {};
  for (const name of only ?? Object.keys(services)) {
    const svc = services[name];
    if (!svc) throw new CliError(`unknown service ${name} in ${mode} mode`, `one of: ${Object.keys(services).join(', ')}`);
    const ours = owns(recorded[name]);
    if (!ours && (await httpStatus(svc.ready)) > 0) {
      if (!reuse) {
        throw new CliError(
          `port ${svc.port} (${name}) is served by a process this run did not start`,
          'stop it, or pass --reuse to drive it as-is (doctor then reports it as foreign)',
        );
      }
      started[name] = 'foreign';
      continue;
    }
    if (!ours) {
      if (svc.internal) {
        startDetached(name, process.execPath, [ENTRY, '__host', ...svc.args], { cwd: REPO }, 'cw-verify');
      } else {
        // Pin the database the guard checked, so the API cannot pick up another.
        const env = { ...process.env, ...svc.env, DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl };
        startDetached(name, svc.cmd[0], svc.cmd.slice(1), { cwd: join(REPO, svc.cwd), env }, svc.cmd[0]);
      }
    }
    const ms = await waitFor(async () => (await httpStatus(svc.ready, 5000)) === 200, 180_000, name);
    started[name] = ours ? 'already-running' : `started (${Math.round(ms / 1000)}s)`;
  }
  return { mode, build: prod ? { from: info.builtFrom, at: info.builtAt } : null, database: `localhost:${PG_PORT}`, builds, services: started, logs: LOG_DIR };
}

export function stackDown({ dryRun = false } = {}) {
  const plan = Object.entries(pids()).map(([name, entry]) => ({ name, entry, ours: owns(entry) }));
  if (dryRun) {
    return { dryRun: true, wouldKill: plan.filter((p) => p.ours).map((p) => ({ name: p.name, pid: p.entry.pid })) };
  }
  const stopped = plan.map((p) => ({ name: p.name, pid: p.entry?.pid ?? null, killed: killTree(p.entry) }));
  writeJson(PIDS_FILE, {});
  return { stopped, evidenceKept: ARTIFACTS };
}

export async function doctor() {
  const checks = {};
  try {
    localDatabaseUrl();
    checks.database = { ok: true, target: `localhost:${PG_PORT}` };
  } catch (e) {
    checks.database = { ok: false, error: e.message };
  }
  try {
    const status = execFileSync('docker', ['inspect', '-f', '{{.State.Health.Status}}', PG_CONTAINER], {
      encoding: 'utf8',
      // Keep Docker's own error text out of doctor's JSON output.
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    checks.postgres = { ok: status === 'healthy', status };
  } catch {
    checks.postgres = { ok: false, error: 'container not running', hint: 'start Docker Desktop, then cw-verify stack up' };
  }
  const recorded = pids();
  const info = modeInfo();
  const mode = info.mode;
  checks.mode = { ok: true, mode };
  if (mode === 'prod') {
    checks.mode.builtFrom = info.builtFrom;
    checks.mode.builtAt = info.builtAt;
    const now = gitHead();
    // A build older than the code under test measures the wrong thing.
    if (now !== info.builtFrom || now.endsWith('+uncommitted')) {
      checks.mode.warning = `the prod build is from ${info.builtFrom}, the tree is now ${now}; rebuild before measuring a change`;
    }
  }
  for (const [name, svc] of Object.entries(MODES[mode])) {
    const status = await httpStatus(svc.ready);
    const owner = owns(recorded[name]) ? 'this-run' : status ? 'foreign' : 'none';
    checks[name] = { ok: status === 200 && owner === 'this-run', http: status, owner };
    if (owner === 'foreign') checks[name].hint = 'not started by this run; stop it or start the stack with --reuse on purpose';
  }
  if (checks.api.http === 200) {
    try {
      const health = await (await fetch(`${URLS.apiRoot}/health`)).json();
      checks.api.commit = health.commit ?? null;
      checks.api.headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).trim();
      const ready = await (await fetch(`${URLS.apiRoot}/health/ready`)).json();
      checks.api.ready = ready;
      if (ready.status !== 'ok') checks.api.ok = false;
    } catch (e) {
      checks.api.ok = false;
      checks.api.detail = e.message;
    }
  }
  checks.browser = { ok: (await httpStatus(`${URLS.cdp}/json/version`)) === 200 };
  const s = readJson(STATE_FILE, null);
  checks.seed = s
    ? { ok: true, org: s.org.slug, chat: s.agents.chat.publicId, voice: s.agents.voice.publicId, owner: s.owner.email }
    : { ok: false, hint: 'cw-verify seed' };
  checks.credentials = { ok: existsSync(CREDS_FILE) };
  return { healthy: Object.values(checks).every((c) => c.ok), checks };
}

export async function requireHealthy(services) {
  const report = await doctor();
  const relevant = ['database', 'postgres', 'browser', 'seed', 'credentials', ...services];
  const bad = relevant.filter((k) => !report.checks[k]?.ok);
  if (bad.length) {
    throw new CliError(`doctor: not healthy (${bad.join(', ')})`, 'run cw-verify doctor for details', { checks: report.checks });
  }
}

export function seed() {
  const databaseUrl = localDatabaseUrl();
  // bun runs TypeScript natively; no unpinned tsx download with secrets in env.
  const stdout = execFileSync('bun', ['run', 'prisma/seed-verify.ts'], {
    cwd: join(REPO, 'apps/api'),
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl },
  });
  return { state: JSON.parse(stdout.trim().split(/\r?\n/).pop()), stateFile: STATE_FILE };
}

export function dbQuery(sql) {
  const trimmed = String(sql).trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(trimmed) || trimmed.includes(';')) {
    throw new CliError('db query is read-only: one SELECT or WITH statement', 'mutate state through the app, not the database');
  }
  // Query the database the API uses, not a hard-coded name.
  const target = new URL(localDatabaseUrl());
  const database = decodeURIComponent(target.pathname.slice(1)) || 'postgres';
  const user = decodeURIComponent(target.username) || 'postgres';
  const wrapped = `select coalesce(json_agg(t), '[]'::json) from (${trimmed}) t`;
  // The regex above is a courtesy. Postgres enforces read-only: a SELECT that
  // calls a writing function (setval, lo_import...) fails in a read-only transaction.
  const raw = execFileSync(
    'docker',
    [
      'exec',
      '-e',
      'PGOPTIONS=-c default_transaction_read_only=on',
      PG_CONTAINER,
      'psql',
      '-U',
      user,
      '-d',
      database,
      '-v',
      'ON_ERROR_STOP=1',
      '-tA',
      '-c',
      wrapped,
    ],
    { encoding: 'utf8' },
  );
  return JSON.parse(raw.trim() || '[]');
}

const WIDGET_BUNDLE = join(REPO, 'apps/widget/dist/klivo-widget.js');

function hostPage(agent, prod) {
  const safe = agent.replace(/[^A-Za-z0-9_-]/g, '');
  // prod embeds the built bundle the way a customer site does; dev loads Vite's
  // unbundled source so code changes show without a rebuild.
  const script = prod
    ? `<script src="${URLS.host}/widget.js" data-agent-id="${safe}"></script>`
    : `<script type="module" src="${URLS.widget}/src/main.tsx" data-agent-id="${safe}"></script>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Verify host page (agent ${safe})</title></head>
<body style="font-family:system-ui;margin:40px">
<h1>Verify host page</h1><p>Agent <code>${safe}</code>. Widget: ${prod ? 'built bundle' : 'Vite dev server'}.</p>
${script}
</body></html>`;
}

export function runHost({ prod = false } = {}) {
  createServer((req, res) => {
    const url = new URL(req.url, URLS.host);
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
      return;
    }
    if (url.pathname === '/widget.js') {
      if (!prod || !existsSync(WIDGET_BUNDLE)) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('widget bundle not built');
        return;
      }
      res
        .writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-cache' })
        .end(readFileSync(WIDGET_BUNDLE));
      return;
    }
    const agent = url.searchParams.get('agent');
    if (!agent) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('missing ?agent=<publicId>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(hostPage(agent, prod));
  }).listen(HOST_PORT);
}
