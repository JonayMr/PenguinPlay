import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('.', import.meta.url));
const publicRoot = resolve(root, 'public');
const port = Number(process.env.PORT ?? 4173);
const logs = [];
let receiver = null;
let lastExit = null;

function addLog(line) {
  const cleanLine = line.replace(/\u001b\[[0-9;]*m/g, '').trim();
  if (!cleanLine) return;
  logs.push({ time: new Date().toISOString(), text: cleanLine.slice(0, 500) });
  if (logs.length > 120) logs.shift();
}

async function findUxPlay() {
  const isWindows = process.platform === 'win32';
  const executableName = isWindows ? 'uxplay.exe' : 'uxplay';
  const candidates = [
    process.env.UXPLAY_BIN,
    ...(isWindows ? [
      join(process.env.MSYS2_ROOT ?? 'C:\\msys64', 'ucrt64', 'bin', executableName),
      join(process.env.MSYS2_ROOT ?? 'C:\\msys64', 'mingw64', 'bin', executableName),
      join(homedir(), 'AppData', 'Local', 'Programs', 'UxPlay', executableName),
    ] : []),
    join(homedir(), '.local', 'bin', 'uxplay'),
    '/usr/local/bin/uxplay',
    '/usr/bin/uxplay',
    ...((process.env.PATH ?? '').split(isWindows ? ';' : ':').flatMap((directory) => [
      join(directory, executableName),
      ...(isWindows ? [join(directory, 'uxplay')] : []),
    ])),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      await access(candidate, isWindows ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch {
      // Try the next known location.
    }
  }
  return null;
}

async function runCommand(command, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { timeout: 8000, ...options });
    return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error.stdout ?? ''),
      stderr: String(error.stderr ?? ''),
      code: typeof error.code === 'number' ? error.code : 1,
      error: error.message,
    };
  }
}

async function getDefaultNetwork() {
  if (process.platform === 'win32') return { interface: null, ipv4: null, ipv6: null };
  const route = await runCommand('ip', ['-4', 'route', 'show', 'default']);
  const iface = route.stdout.match(/\bdev\s+(\S+)/)?.[1] ?? null;
  if (!iface) return { interface: null, ipv4: null, ipv6: null };
  const addr = await runCommand('ip', ['-o', '-f', 'inet', 'addr', 'show', 'dev', iface, 'scope', 'global']);
  const ipv4Cidr = addr.stdout.match(/\binet\s+(\d+\.\d+\.\d+\.\d+\/\d+)/)?.[1] ?? null;
  let ipv4Subnet = null;
  if (ipv4Cidr) {
    const [ip, prefixStr] = ipv4Cidr.split('/');
    const prefix = Number(prefixStr);
    const parts = ip.split('.').map(Number);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const n = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
    const net = (n & mask) >>> 0;
    ipv4Subnet = `${[(net >>> 24) & 255, (net >>> 16) & 255, (net >>> 8) & 255, net & 255].join('.')}/${prefix}`;
  }
  const addr6 = await runCommand('ip', ['-o', '-f', 'inet6', 'addr', 'show', 'dev', iface, 'scope', 'global']);
  const ipv6 = addr6.stdout.match(/\binet6\s+([0-9a-f:]+\/\d+)/i)?.[1] ?? null;
  // Derive the /64 prefix for a typical LAN ULA/global address.
  let ipv6Subnet = null;
  if (ipv6) {
    const [ip6, pfx] = ipv6.split('/');
    const prefix = Number(pfx);
    if (prefix >= 64) {
      const parts = ip6.split('::')[0].split(':').filter(Boolean);
      // Best-effort: use the first 4 hextets as /64.
      const full = ip6.split(':');
      // Expand :: roughly by padding.
      const expanded = (() => {
        const halves = ip6.split('::');
        if (halves.length === 1) return halves[0].split(':');
        const left = halves[0] ? halves[0].split(':') : [];
        const right = halves[1] ? halves[1].split(':') : [];
        const fill = Array(8 - left.length - right.length).fill('0');
        return [...left, ...fill, ...right];
      })();
      if (expanded.length === 8) ipv6Subnet = `${expanded.slice(0, 4).map((x) => x || '0').join(':')}::/64`;
    } else {
      ipv6Subnet = ipv6;
    }
  }
  return { interface: iface, ipv4: ipv4Subnet, ipv6: ipv6Subnet };
}

async function checkRequirements() {
  const checks = [];
  const binary = await findUxPlay();
  checks.push({
    id: 'uxplay',
    ok: Boolean(binary),
    severity: 'error',
    title: 'UxPlay installed',
    detail: binary ? `Found: ${binary}` : 'UxPlay was not found. Install it (e.g. ./scripts/install-uxplay.sh or your package manager) and try again.',
    fix: null,
  });

  if (process.platform !== 'linux') {
    return { checks, network: null };
  }

  const avahi = await runCommand('systemctl', ['is-active', 'avahi-daemon']);
  const avahiActive = avahi.stdout.trim() === 'active';
  checks.push({
    id: 'avahi',
    ok: avahiActive,
    severity: 'warning',
    title: 'mDNS (Avahi) running',
    detail: avahiActive
      ? 'avahi-daemon is active (needed for AirPlay discovery).'
      : 'avahi-daemon is not active. AirPlay devices may not discover this receiver. Start/enable avahi-daemon.',
    fix: null,
  });

  const ufwActive = await runCommand('systemctl', ['is-active', 'ufw']);
  const isUfwActive = ufwActive.stdout.trim() === 'active';
  const network = await getDefaultNetwork();

  if (isUfwActive) {
    let userRules = '';
    try { userRules = await readFile('/etc/ufw/user.rules', 'utf8'); } catch { /* ignore */ }
    const hasTcpPort = /-p tcp\b.*--dports? 35000:35002\b|--dports? 35000:35002\b.*-p tcp\b/.test(userRules);
    const hasUdpPort = /-p udp\b.*--dports? 35000:35002\b|--dports? 35000:35002\b.*-p udp\b/.test(userRules);
    const ok = hasTcpPort && hasUdpPort;
    const fix = ok ? null : { id: 'ufw-ports', label: 'Open AirPlay ports' };
    const netHint = network.interface ? ` (detected ${network.interface}${network.ipv4 ? `, ${network.ipv4}` : ''})` : '';
    checks.push({
      id: 'ufw',
      ok,
      severity: 'error',
      title: 'Firewall allows AirPlay ports (UFW)',
      detail: ok
        ? 'UFW has rules allowing TCP/UDP 35000:35002.'
        : `UFW is active but TCP/UDP 35000:35002 are not allowed${netHint}. The iPhone can discover PenguinPlay (mDNS/5353) but the connection will fail ("Unable to connect").`,
      fix,
      meta: { interface: network.interface, ipv4: network.ipv4, ipv6: network.ipv6 },
    });
  } else {
    const firewalld = await runCommand('systemctl', ['is-active', 'firewalld']);
    if (firewalld.stdout.trim() === 'active') {
      checks.push({
        id: 'firewalld',
        ok: false,
        severity: 'warning',
        title: 'Firewall (firewalld) may block AirPlay',
        detail: 'firewalld is active. Make sure UDP 5353 (mDNS) and TCP/UDP 35000-35002 are allowed.',
        fix: null,
      });
    } else {
      checks.push({
        id: 'firewall',
        ok: true,
        severity: 'info',
        title: 'Firewall',
        detail: 'UFW is not active. No UFW port rule needed.',
        fix: null,
      });
    }
  }

  return { checks, network };
}

async function applyFix(fixId) {
  if (fixId !== 'ufw-ports') {
    return { ok: false, error: 'Unknown fix.' };
  }
  if (process.platform !== 'linux') {
    return { ok: false, error: 'This fix is only available on Linux.' };
  }
  const ufwActive = await runCommand('systemctl', ['is-active', 'ufw']);
  if (ufwActive.stdout.trim() !== 'active') {
    return { ok: false, error: 'UFW is not active.' };
  }
  const network = await getDefaultNetwork();
  if (!network.interface || !network.ipv4) {
    return { ok: false, error: 'Could not detect the local network interface/subnet. Add the UFW rules manually (see README).' };
  }

  const script = [
    'set -e',
    `ufw allow in on ${shQuote(network.interface)} from ${shQuote(network.ipv4)} to any port 35000:35002 proto tcp comment 'PenguinPlay AirPlay'`,
    `ufw allow in on ${shQuote(network.interface)} from ${shQuote(network.ipv4)} to any port 35000:35002 proto udp comment 'PenguinPlay AirPlay'`,
    network.ipv6 ? `ufw allow in on ${shQuote(network.interface)} from ${shQuote(network.ipv6)} to any port 35000:35002 proto tcp comment 'PenguinPlay AirPlay v6'` : '',
    network.ipv6 ? `ufw allow in on ${shQuote(network.interface)} from ${shQuote(network.ipv6)} to any port 35000:35002 proto udp comment 'PenguinPlay AirPlay v6'` : '',
    `ufw allow in on ${shQuote(network.interface)} from fe80::/10 to any port 35000:35002 proto tcp comment 'PenguinPlay AirPlay link-local'`,
    `ufw allow in on ${shQuote(network.interface)} from fe80::/10 to any port 35000:35002 proto udp comment 'PenguinPlay AirPlay link-local'`,
  ].filter(Boolean).join('\n');

  // Prefer pkexec for a desktop password prompt; fall back to sudo -n.
  const pkexec = await runCommand('sh', ['-c', 'command -v pkexec']);
  let result;
  if (pkexec.ok && pkexec.stdout.trim()) {
    result = await runCommand('pkexec', ['bash', '-c', script], { timeout: 120000 });
  } else {
    result = await runCommand('sudo', ['-n', 'bash', '-c', script], { timeout: 120000 });
  }
  if (!result.ok) {
    const msg = (result.stderr || result.error || 'Failed to apply firewall rules.').trim();
    return { ok: false, error: msg };
  }
  return { ok: true, message: `Opened TCP/UDP 35000-35002 on ${network.interface} (${network.ipv4}${network.ipv6 ? `, ${network.ipv6}` : ''}).` };
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

function currentStatus() {
  return {
    running: Boolean(receiver && receiver.exitCode === null && receiver.signalCode === null),
    pid: receiver?.pid ?? null,
    binary: receiver?.binary ?? null,
    lastExit,
    logs,
  };
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) throw new Error('Request body is too large.');
  }
  return JSON.parse(body || '{}');
}

async function serveStatic(pathname, response) {
  const relativePath = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const filePath = resolve(publicRoot, relativePath);
  if (!filePath.startsWith(`${publicRoot}${sep}`)) {
    sendJson(response, 404, { error: 'Not found.' });
    return;
  }

  try {
    const content = await readFile(filePath);
    const contentTypes = {
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.svg': 'image/svg+xml',
    };
    response.writeHead(200, {
      'Content-Type': contentTypes[extname(filePath)] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(content);
  } catch {
    sendJson(response, 404, { error: 'Not found.' });
  }
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host ?? '127.0.0.1'}`);

  if (request.method === 'GET' && url.pathname === '/api/status') {
    sendJson(response, 200, currentStatus());
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/check') {
    try {
      sendJson(response, 200, await checkRequirements());
    } catch (error) {
      sendJson(response, 500, { error: error.message || 'Could not check requirements.' });
    }
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/fix') {
    if (request.headers.origin && request.headers.origin !== `http://127.0.0.1:${port}` && request.headers.origin !== `http://localhost:${port}`) {
      sendJson(response, 403, { error: 'Origin not allowed.' });
      return;
    }
    try {
      const body = await readJson(request);
      const result = await applyFix(String(body.fix ?? ''));
      sendJson(response, result.ok ? 200 : 400, result);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message });
    }
    return;
  }

  if (request.method === 'POST' && ['/api/start', '/api/stop'].includes(url.pathname)) {
    if (request.headers.origin && request.headers.origin !== `http://127.0.0.1:${port}` && request.headers.origin !== `http://localhost:${port}`) {
      sendJson(response, 403, { error: 'Origin not allowed.' });
      return;
    }

    if (url.pathname === '/api/stop') {
      if (receiver && receiver.exitCode === null && receiver.signalCode === null && !receiver.killed) receiver.kill('SIGTERM');
      sendJson(response, 200, currentStatus());
      return;
    }

    if (receiver && receiver.exitCode === null && receiver.signalCode === null) {
      sendJson(response, 409, { error: 'The receiver is already running.' });
      return;
    }

    try {
      const body = await readJson(request);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!/^[\p{L}\p{N} _.-]{1,40}$/u.test(name)) {
        sendJson(response, 400, { error: 'Use a name with 1–40 letters, numbers, spaces, periods, hyphens, or underscores.' });
        return;
      }

      const binary = await findUxPlay();
      if (!binary) {
        sendJson(response, 503, { error: 'UxPlay was not found. Run ./scripts/install-uxplay.sh or see the README.' });
        return;
      }

      logs.length = 0;
      lastExit = null;
      const args = ['-n', name, '-nh', '-p', '35000', '-fps', '60'];
      addLog('Starting UxPlay with automatic decoder and video output selection.');
      addLog('Requesting up to 60 FPS; audio/video synchronization is enabled.');
      const command = process.platform === 'win32' ? binary : 'stdbuf';
      const commandArgs = process.platform === 'win32' ? args : ['-oL', '-eL', binary, ...args];
      const childEnv = { ...process.env };
      if (process.platform === 'win32') {
        const mingwPrefix = resolve(binary, '..', '..');
        const mingwBin = resolve(binary, '..');
        const gstPluginDir = join(mingwPrefix, 'lib', 'gstreamer-1.0');
        const gstScanner = join(mingwPrefix, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner.exe');
        childEnv.PATH = [mingwBin, childEnv.PATH].filter(Boolean).join(';');
        childEnv.GST_PLUGIN_PATH = childEnv.GST_PLUGIN_PATH
          ? `${gstPluginDir};${childEnv.GST_PLUGIN_PATH}`
          : gstPluginDir;
        childEnv.GST_PLUGIN_SCANNER = childEnv.GST_PLUGIN_SCANNER ?? gstScanner;
      }
      const child = spawn(command, commandArgs, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
      receiver = Object.assign(child, { binary });
      addLog(`Process started: ${name} (${binary}).`);
      child.stdout.setEncoding('utf8').on('data', (text) => text.split(/\r?\n/).forEach(addLog));
      child.stderr.setEncoding('utf8').on('data', (text) => text.split(/\r?\n/).forEach(addLog));
      child.on('error', (error) => {
        addLog(`Could not start UxPlay: ${error.message}`);
        lastExit = { code: null, signal: null };
      });
      child.on('exit', (code, signal) => {
        lastExit = { code, signal };
        addLog(`UxPlay exited (${signal ?? `code ${code}`}).`);
      });
      sendJson(response, 202, currentStatus());
    } catch (error) {
      sendJson(response, 400, { error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message });
    }
    return;
  }

  if (request.method === 'GET') {
    await serveStatic(url.pathname, response);
    return;
  }

  sendJson(response, 405, { error: 'Method not allowed.' });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`PenguinPlay is ready at http://127.0.0.1:${port}`);
});

export function stopReceiver() {
  if (receiver && receiver.exitCode === null && receiver.signalCode === null && !receiver.killed) receiver.kill('SIGTERM');
  if (!receiver || receiver.exitCode !== null || receiver.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => receiver.once('exit', resolve));
}

export async function closeServer() {
  await stopReceiver();
  if (!server.listening) return;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

if (process.env.PENGUINPLAY_DESKTOP !== '1') {
  const shutDown = () => {
    closeServer().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 3000).unref();
  };
  process.on('SIGINT', shutDown);
  process.on('SIGTERM', shutDown);
}
