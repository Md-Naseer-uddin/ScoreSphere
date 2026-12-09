#!/usr/bin/env node
/**
 * Starts ScoreSphere on this computer: Postgres (Docker), the API and the web app.
 * Works on macOS, Linux and Windows. Run it through ./start.sh, start.cmd or
 * `pnpm start:local`; `--help` lists the options.
 *
 * Every step says what it checks, and every failure says what went wrong and how to fix it.
 * Only Node built-ins are used, and nothing newer than Node 18 runs before the version check,
 * so an old Node still gets a clear message.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IS_WINDOWS = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const COMPOSE_FILE = join('infra', 'docker-compose.yml');
const API_ENV = join('apps', 'api', '.env');
const API_ENV_EXAMPLE = join('apps', 'api', '.env.example');
const WEB_PORT = 5173;
const DB_SERVICE = 'postgres';
const MIGRATE_TIMEOUT_MS = 180_000;

// ─── Output ──────────────────────────────────────────────────────────────────────────────

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
const green = paint(32);
const red = paint(31);
const yellow = paint(33);
const bold = paint(1);
const dim = paint(2);
// The old Windows console can't draw ✔ and ✖; Windows Terminal (WT_SESSION) can.
const plain = IS_WINDOWS && !process.env.WT_SESSION;
const OK = plain ? '[OK]' : '✔';
const FAIL = plain ? '[X]' : '✖';
const WARN = plain ? '[!]' : '!';

const STEPS = 9;
let stepNumber = 0;
let currentStep = '';

function step(title) {
  stepNumber += 1;
  currentStep = title;
  process.stdout.write(`${dim(`[${stepNumber}/${STEPS}]`)} ${title} … `);
}
function ok(detail) {
  process.stdout.write(`${green(OK)} ${detail}\n`);
}
function warn(message) {
  console.log(`      ${yellow(WARN)} ${message}`);
}

/** Thrown for a failure we can explain; anything else is a bug in this script. */
class StartError extends Error {
  constructor(problem, fixes = [], details = '') {
    super(problem);
    this.fixes = fixes;
    this.details = details;
  }
}

function report(error) {
  process.stdout.write(`${red(FAIL)}\n\n`);
  if (error instanceof StartError) {
    console.error(red(bold(`${FAIL} ${currentStep}: ${error.message}`)));
    if (error.details) console.error(`\n${dim(error.details.trimEnd())}\n`);
    if (error.fixes.length) {
      console.error(bold('\nHow to fix it:'));
      for (const fix of error.fixes) console.error(`  • ${fix}`);
    }
  } else {
    console.error(red(bold(`${FAIL} Unexpected error during "${currentStep || 'start-up'}".`)));
    console.error(error instanceof Error ? error.stack : String(error));
    console.error(
      '\nThis is a bug in scripts/start-local.mjs. Please share the message above with the team.',
    );
  }
  console.error('');
}

// ─── Running commands ────────────────────────────────────────────────────────────────────

/**
 * Runs a command and returns its result. On Windows, `pnpm` and `corepack` are .cmd files,
 * which Node only starts through the shell.
 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    shell: IS_WINDOWS,
    windowsHide: true,
    ...options,
  });
  return {
    ok: result.status === 0 && !result.error,
    timedOut: result.error?.code === 'ETIMEDOUT',
    output: `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? result.error.message : ''}`,
  };
}

const lastLines = (text, count = 25) => text.trimEnd().split(/\r?\n/).slice(-count).join('\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Something already accepts connections on this port (IPv4 or IPv6 localhost). */
function portInUse(port, host) {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    const done = (inUse) => {
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(800, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
const anyInUse = async (port, hosts = ['127.0.0.1', '::1']) =>
  (await Promise.all(hosts.map((host) => portInUse(port, host)))).some(Boolean);

function whoUsesPort(port) {
  return IS_WINDOWS
    ? `See what uses it: netstat -ano | findstr :${port}   then stop it: taskkill /PID <number> /F`
    : `See what uses it: lsof -i :${port}   then stop it: kill <PID>`;
}

// ─── Options ─────────────────────────────────────────────────────────────────────────────

const HELP = `Start ScoreSphere locally: Postgres (Docker), the API and the web app.

Usage:  ./start.sh [options]        (macOS, Linux)
        start.cmd [options]         (Windows)
        pnpm start:local [options]  (any)

Options:
  --no-docker     Use your own Postgres from DATABASE_URL in apps/api/.env instead of Docker.
  --skip-install  Don't check or install dependencies.
  --keep-db       Leave the Docker database running when you stop the app.
  --help          Show this help.

Stop everything with Ctrl+C.`;

const KNOWN = new Set(['--no-docker', '--skip-install', '--keep-db', '--help', '-h']);
const argv = process.argv.slice(2);
const unknown = argv.filter((a) => !KNOWN.has(a));
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}
if (unknown.length) {
  console.error(red(`${FAIL} Unknown option: ${unknown.join(' ')}\n`));
  console.error(HELP);
  process.exit(2);
}
const options = {
  docker: !argv.includes('--no-docker'),
  install: !argv.includes('--skip-install'),
  keepDb: argv.includes('--keep-db'),
};

// ─── Steps ───────────────────────────────────────────────────────────────────────────────

const rootPackage = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

function checkNode() {
  step('Node.js');
  const required = Number(/(\d+)/.exec(rootPackage.engines?.node ?? '24')?.[1] ?? 24);
  const major = Number(process.versions.node.split('.')[0]);
  if (major < required) {
    throw new StartError(
      `ScoreSphere needs Node.js ${required} or newer, but this is Node.js ${process.versions.node}.`,
      [
        `Install Node.js ${required} (LTS) from https://nodejs.org, then open a new terminal.`,
        IS_WINDOWS
          ? `With nvm-windows: nvm install ${required}  then  nvm use ${required}`
          : `With nvm: nvm install ${required}  then  nvm use ${required}`,
      ],
    );
  }
  ok(`v${process.versions.node}`);
}

/** pnpm itself, or through corepack (bundled with Node) when pnpm isn't installed. */
function findPnpm() {
  step('pnpm');
  const wanted = String(rootPackage.packageManager ?? '').split('@')[1] ?? '';
  const direct = run('pnpm', ['--version']);
  let pnpm = direct.ok ? { cmd: 'pnpm', pre: [] } : null;
  let version = direct.ok ? direct.output.trim() : '';
  if (!pnpm) {
    const viaCorepack = run('corepack', ['pnpm', '--version'], {
      env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' },
    });
    if (viaCorepack.ok) {
      pnpm = { cmd: 'corepack', pre: ['pnpm'] };
      version = lastLines(viaCorepack.output, 1).trim();
    }
  }
  if (!pnpm) {
    throw new StartError(
      'pnpm is not installed, and corepack could not provide it.',
      [
        `Enable it once: corepack enable pnpm${IS_WINDOWS ? '  (in a terminal opened as Administrator)' : ''}`,
        `Or install it: npm install -g pnpm@${wanted || 'latest'}`,
        'Then run this script again.',
      ],
      direct.output,
    );
  }
  ok(`${version}${pnpm.cmd === 'corepack' ? ' (through corepack)' : ''}`);
  if (wanted && version.split('.')[0] !== wanted.split('.')[0]) {
    warn(
      `The repo uses pnpm ${wanted}; ${version} may behave differently. Run: corepack enable pnpm`,
    );
  }
  return pnpm;
}

function readApiEnv() {
  step('API settings');
  const envPath = join(ROOT, API_ENV);
  let created = false;
  if (!existsSync(envPath)) {
    if (!existsSync(join(ROOT, API_ENV_EXAMPLE))) {
      throw new StartError(`${API_ENV} is missing, and so is ${API_ENV_EXAMPLE} to copy it from.`, [
        'Restore the example with: git checkout -- apps/api/.env.example',
      ]);
    }
    // A fresh secret per computer; the example's placeholder is not for real use.
    const secret = randomBytes(48).toString('base64');
    const example = readFileSync(join(ROOT, API_ENV_EXAMPLE), 'utf8');
    try {
      writeFileSync(envPath, example.replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${secret}`));
    } catch (error) {
      throw new StartError(`Could not create ${API_ENV}: ${error.message}`, [
        'Check that you can write to the apps/api folder.',
        `Or copy ${API_ENV_EXAMPLE} to ${API_ENV} yourself.`,
      ]);
    }
    created = true;
  }

  const env = {};
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  const problems = [];
  if (!env.DATABASE_URL) problems.push('DATABASE_URL is missing.');
  else if (!/^postgres(ql)?:\/\//.test(env.DATABASE_URL))
    problems.push('DATABASE_URL must start with postgres://');
  if (!env.JWT_SECRET) problems.push('JWT_SECRET is missing.');
  else if (env.JWT_SECRET.length < 32) problems.push('JWT_SECRET must be at least 32 characters.');
  if (env.PORT && !/^\d+$/.test(env.PORT)) problems.push('PORT must be a number.');
  if (env.NODE_ENV === 'production')
    problems.push('NODE_ENV is "production"; use "development" on your computer.');
  if (problems.length) {
    throw new StartError(`${API_ENV} has problems:\n  - ${problems.join('\n  - ')}`, [
      `Fix those lines in ${API_ENV} (${API_ENV_EXAMPLE} shows the expected values).`,
      `Or delete ${API_ENV} and run this script again to recreate it.`,
    ]);
  }
  const apiPort = Number(env.PORT || 3300);
  let database;
  try {
    const url = new URL(env.DATABASE_URL);
    database = { host: url.hostname || 'localhost', port: Number(url.port || 5432) };
  } catch {
    throw new StartError(`DATABASE_URL in ${API_ENV} is not a valid URL.`, [
      `Use the form in ${API_ENV_EXAMPLE}: postgres://user:password@localhost:55432/scoresphere`,
    ]);
  }
  ok(created ? `created ${API_ENV} with a new random JWT_SECRET` : API_ENV);
  if (!(env.CORS_ORIGINS ?? '').includes(`localhost:${WEB_PORT}`)) {
    warn(`CORS_ORIGINS doesn't include http://localhost:${WEB_PORT}; the web app may be refused.`);
  }
  return { env, apiPort, database };
}

const compose = (args, extra = {}) =>
  run('docker', ['compose', '-f', COMPOSE_FILE, ...args], extra);

/** Docker installed and running; starts Docker Desktop if it is installed but closed. */
async function checkDocker() {
  step('Docker');
  if (!options.docker) {
    ok('skipped (--no-docker)');
    return;
  }
  const version = run('docker', ['--version']);
  if (!version.ok) {
    throw new StartError('Docker is not installed, or it is not on your PATH.', [
      `Install Docker Desktop: https://www.docker.com/products/docker-desktop/${IS_WINDOWS ? ' (it needs WSL 2; the installer sets it up)' : ''}`,
      'Open it once, wait until it says it is running, then run this script again.',
      'Or use your own Postgres: set DATABASE_URL in apps/api/.env and add --no-docker.',
    ]);
  }
  if (!run('docker', ['compose', 'version']).ok) {
    throw new StartError('Docker Compose v2 is not available ("docker compose" failed).', [
      'Update Docker Desktop; Compose v2 comes with it.',
    ]);
  }
  if (!run('docker', ['info']).ok) {
    process.stdout.write(dim('not running; starting Docker Desktop … '));
    const desktop = IS_WINDOWS
      ? join(
          process.env.ProgramFiles ?? 'C:\\Program Files',
          'Docker',
          'Docker',
          'Docker Desktop.exe',
        )
      : null;
    if (IS_MAC) run('open', ['-a', 'Docker'], { shell: false });
    else if (desktop && existsSync(desktop)) {
      spawn(desktop, [], { detached: true, stdio: 'ignore' }).unref();
    }
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && !run('docker', ['info']).ok) await sleep(3000);
    if (!run('docker', ['info']).ok) {
      throw new StartError(
        'Docker is installed but not running, and it did not start within 2 minutes.',
        [
          'Open Docker Desktop yourself and wait until it says "Engine running".',
          IS_WINDOWS
            ? 'If it fails to start, check that WSL 2 is installed: wsl --install (then restart).'
            : 'If it is stuck, restart Docker Desktop from its menu-bar icon.',
          'Then run this script again.',
        ],
      );
    }
  }
  ok(version.output.trim().replace(/^Docker version /, 'Docker '));
}

/** Postgres in Docker (or your own); returns whether this run started the container. */
async function startDatabase(database) {
  step('Database');
  if (!options.docker) {
    if (!(await anyInUse(database.port, [database.host]))) {
      throw new StartError(
        `Nothing answers at ${database.host}:${database.port} (from DATABASE_URL in ${API_ENV}).`,
        [
          'Start your Postgres server, or fix DATABASE_URL in apps/api/.env.',
          'Or drop --no-docker to use the Docker database.',
        ],
      );
    }
    ok(`your own Postgres at ${database.host}:${database.port}`);
    return false;
  }
  const running = compose(['ps', '--status', 'running', '--quiet', DB_SERVICE]);
  if (!running.ok) {
    throw new StartError(
      'Could not ask Docker about the database container.',
      ['Make sure Docker Desktop is running, then try again.'],
      running.output,
    );
  }
  const startedHere = running.output.trim() === '';
  if (startedHere) {
    // Docker Desktop may start the container anyway, leaving localhost to answer from
    // either program, so refuse up front.
    if (await anyInUse(database.port)) {
      throw new StartError(
        `Port ${database.port} is already used by another program, so the database can't use it.`,
        [
          'Another Postgres (or an old container) may be running. Stop it, then try again.',
          whoUsesPort(database.port),
          'Or point DATABASE_URL in apps/api/.env at that Postgres and add --no-docker.',
        ],
      );
    }
    const up = compose(['up', '-d', DB_SERVICE]);
    if (!up.ok) {
      const portTaken = /port is already allocated|address already in use|bind/i.test(up.output);
      throw new StartError(
        portTaken
          ? `Port ${database.port} is already used by another program, so the database can't start.`
          : 'Docker could not start the database container.',
        portTaken
          ? [
              'Another Postgres (or old container) may be using it. Stop it, then try again.',
              whoUsesPort(database.port),
            ]
          : [
              'Check that Docker Desktop is running and has disk space.',
              `See the details with: docker compose -f ${COMPOSE_FILE} logs ${DB_SERVICE}`,
            ],
        lastLines(up.output),
      );
    }
  }
  // Wait until Postgres accepts connections, not just until the container exists.
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    ready = compose(['exec', '-T', DB_SERVICE, 'pg_isready', '-U', 'scoresphere', '-q']).ok;
    if (ready) break;
    await sleep(1000);
  }
  if (!ready) {
    throw new StartError(
      'The database container started but Postgres did not become ready within 60 seconds.',
      [
        `See its log: docker compose -f ${COMPOSE_FILE} logs ${DB_SERVICE}`,
        `Restart it: docker compose -f ${COMPOSE_FILE} restart ${DB_SERVICE}`,
      ],
      lastLines(compose(['logs', '--tail', '20', DB_SERVICE]).output),
    );
  }
  ok(`Postgres ready on localhost:${database.port}${startedHere ? '' : ' (was already running)'}`);
  return startedHere;
}

/** Installs dependencies when node_modules is missing or older than the lockfile. */
function installDependencies(pnpm) {
  step('Dependencies');
  if (!options.install) {
    ok('skipped (--skip-install)');
    return;
  }
  const lockfile = join(ROOT, 'pnpm-lock.yaml');
  const installed = join(ROOT, 'node_modules', '.pnpm', 'lock.yaml');
  const upToDate =
    existsSync(installed) && statSync(installed).mtimeMs >= statSync(lockfile).mtimeMs;
  if (upToDate) {
    ok('up to date');
    return;
  }
  process.stdout.write(dim('installing (the first time takes a few minutes) …\n'));
  const result = spawnSync(pnpm.cmd, [...pnpm.pre, 'install', '--frozen-lockfile'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: IS_WINDOWS,
  });
  if (result.status !== 0) {
    throw new StartError('Installing dependencies failed (see the pnpm output above).', [
      'Check your internet connection, then run this script again.',
      'If the lockfile changed, pull the latest code: git pull',
      'If it still fails, delete the node_modules folder and try again.',
    ]);
  }
  process.stdout.write(`${dim(`[${stepNumber}/${STEPS}]`)} ${currentStep} … `);
  ok('installed');
}

function migrate(pnpm, env) {
  step('Database migrations');
  const result = run(pnpm.cmd, [...pnpm.pre, '--filter', '@scoresphere/api', 'db:migrate'], {
    env: { ...process.env, DATABASE_URL: env.DATABASE_URL },
    timeout: MIGRATE_TIMEOUT_MS,
  });
  if (result.timedOut) {
    throw new StartError(
      `Updating the database schema did not finish within ${MIGRATE_TIMEOUT_MS / 60_000} minutes.`,
      [
        'Something at the DATABASE_URL address accepted the connection but never answered.',
        'Check that it points at Postgres, and that nothing else uses that port.',
      ],
      lastLines(result.output),
    );
  }
  if (!result.ok) {
    const unreachable = /ECONNREFUSED|ENOTFOUND|connect/i.test(result.output);
    const auth = /password authentication failed|role .* does not exist/i.test(result.output);
    throw new StartError(
      'Updating the database schema failed.',
      unreachable
        ? ['The database could not be reached. Check DATABASE_URL in apps/api/.env.']
        : auth
          ? ['The database refused the user or password in DATABASE_URL (apps/api/.env).']
          : [
              'Read the output above for the failing migration.',
              'If your local data is disposable, reset it: docker compose -f infra/docker-compose.yml down -v',
            ],
      lastLines(result.output),
    );
  }
  ok('schema up to date');
}

async function checkPorts(apiPort) {
  step('Ports');
  for (const [port, what] of [
    [apiPort, 'API'],
    [WEB_PORT, 'web app'],
  ]) {
    if (await anyInUse(port)) {
      throw new StartError(`Port ${port} (for the ${what}) is already in use.`, [
        'ScoreSphere may already be running in another terminal: stop it there with Ctrl+C.',
        whoUsesPort(port),
      ]);
    }
  }
  ok(`${apiPort} (API) and ${WEB_PORT} (web app) are free`);
}

// ─── Running the app ─────────────────────────────────────────────────────────────────────

let child = null;
let stopping = false;
let dbStartedHere = false;

/** Stops the API and web app (their whole process tree), then the database if we started it. */
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  if (child) console.log(`\n${dim('Stopping ScoreSphere …')}`);
  if (child && child.exitCode === null) {
    if (IS_WINDOWS) {
      run('taskkill', ['/pid', String(child.pid), '/T', '/F'], { shell: false });
    } else {
      try {
        process.kill(-child.pid, 'SIGINT');
      } catch {
        // Already gone.
      }
    }
  }
  const finish = () => {
    if (!IS_WINDOWS && child) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    if (dbStartedHere && !options.keepDb) {
      const stopped = compose(['stop', DB_SERVICE]);
      console.log(
        stopped.ok
          ? dim('Database stopped (your data is kept). Use --keep-db to leave it running.')
          : yellow(`${WARN} Could not stop the database: docker compose -f ${COMPOSE_FILE} stop`),
      );
    }
    if (child)
      console.log(code === 0 ? green(`${OK} Stopped.`) : red(`${FAIL} Stopped with errors.`));
    process.exit(code);
  };
  if (child && child.exitCode === null && !IS_WINDOWS) {
    const timer = setTimeout(finish, 8000);
    child.once('exit', () => {
      clearTimeout(timer);
      finish();
    });
  } else {
    finish();
  }
}

async function waitFor(url, isReady, label, timeoutMs) {
  const started = Date.now();
  let nextNote = started + 20_000;
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode !== null) return 'exited';
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (await isReady(response)) return 'ready';
    } catch {
      // Not listening yet.
    }
    if (Date.now() > nextNote) {
      console.log(
        dim(
          `      … still waiting for the ${label} (${Math.round((Date.now() - started) / 1000)}s)`,
        ),
      );
      nextNote += 20_000;
    }
    await sleep(1000);
  }
  return 'timeout';
}

async function startApp(pnpm, apiPort) {
  step('Starting the API and web app');
  console.log(dim('(their output follows; the first start builds the shared packages)\n'));
  child = spawn(pnpm.cmd, [...pnpm.pre, 'dev'], {
    cwd: ROOT,
    // No stdin: a background process reading the terminal would be paused by the OS.
    stdio: ['ignore', 'inherit', 'inherit'],
    shell: IS_WINDOWS,
    // Its own process group on macOS/Linux, so Ctrl+C can stop the whole tree.
    detached: !IS_WINDOWS,
    env: {
      ...process.env,
      API_PROXY_TARGET: `http://localhost:${apiPort}`,
      FORCE_COLOR: color ? '1' : '0',
    },
  });
  child.once('error', (error) => {
    report(
      new StartError(`Could not run "pnpm dev": ${error.message}`, [
        'Check that pnpm works: pnpm --version',
      ]),
    );
    shutdown(1);
  });

  const api = await waitFor(
    `http://localhost:${apiPort}/api/v1/health`,
    (r) => r.ok,
    'API',
    240_000,
  );
  const web =
    api === 'ready'
      ? await waitFor(`http://localhost:${WEB_PORT}/`, (r) => r.ok, 'web app', 120_000)
      : api;
  if (api !== 'ready' || web !== 'ready') {
    const which = api !== 'ready' ? 'API' : 'web app';
    const exited = api === 'exited' || web === 'exited';
    currentStep = `Starting the ${which}`;
    report(
      new StartError(
        exited
          ? `The ${which} stopped while starting.`
          : `The ${which} did not start within ${which === 'API' ? 4 : 2} minutes.`,
        [
          `Scroll up to the first error in the lines starting with @scoresphere/${which === 'API' ? 'api' : 'client'}.`,
          which === 'API'
            ? 'Common causes: a wrong DATABASE_URL or JWT_SECRET in apps/api/.env, or a TypeScript error.'
            : 'Common causes: a TypeScript or import error in apps/client.',
          'Fix it, then run this script again.',
        ],
      ),
    );
    shutdown(1);
    return;
  }

  console.log(`\n${green(bold(`${OK} ScoreSphere is running`))}`);
  console.log(`   Web app   ${bold(`http://localhost:${WEB_PORT}`)}`);
  console.log(`   API       http://localhost:${apiPort}/api/v1`);
  console.log(`   API docs  http://localhost:${apiPort}/api/docs`);
  console.log(dim('   Press Ctrl+C to stop.\n'));

  child.once('exit', (code) => {
    if (stopping) return;
    console.error(
      red(bold(`\n${FAIL} The API or web app stopped unexpectedly (exit code ${code}).`)),
    );
    console.error('  • Scroll up for the error, fix it, then run this script again.');
    shutdown(1);
  });
}

// ─── Main ────────────────────────────────────────────────────────────────────────────────

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => shutdown(0));
}

console.log(bold('\nScoreSphere: local start\n'));
try {
  checkNode();
  const pnpm = findPnpm();
  const { env, apiPort, database } = readApiEnv();
  // Before anything starts, so a clash fails fast.
  await checkPorts(apiPort);
  await checkDocker();
  dbStartedHere = await startDatabase(database);
  installDependencies(pnpm);
  migrate(pnpm, env);
  await startApp(pnpm, apiPort);
} catch (error) {
  report(error);
  shutdown(1);
}
