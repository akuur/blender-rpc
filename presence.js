#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const HOME = os.homedir();
const DEFAULT_CONFIG_PATH = path.join(HOME, '.config', 'blender-rpc', 'config.json');

const DEFAULT_CONFIG = {
  discord: {
    appId: '',
    largeImageKey: 'blender',
    largeImageText: 'Blender {version}',
    smallImageKey: '',
    smallImageText: '',
    buttons: [],
  },
  pollIntervalMs: 5000,
  activityType: 0,
  includeBackground: false,
  showWhenIdle: false,
  timestampMode: 'process-start',
  privacy: {
    hideProjectName: false,
  },
  blender: {
    configDir: path.join(HOME, '.config', 'blender'),
  },
  templates: {
    editing: {
      details: 'Editing {project}',
      state: 'Blender {version} · {fileSize}',
      smallImageText: 'Blender {version}',
    },
    rendering: {
      details: 'Rendering {project}',
      state: 'Blender {version}',
      smallImageText: 'Rendering',
    },
    idle: {
      details: 'Blender {version}',
      state: 'Parametric topology synthesis',
      smallImageText: '',
    },
    appClosed: {
      details: 'Blender',
      state: 'Not running',
      smallImageText: '',
    },
  },
};

const IPC_OP = {
  HANDSHAKE: 0,
  FRAME: 1,
  CLOSE: 2,
  PING: 3,
  PONG: 4,
};

function expandHome(p) {
  if (!p || typeof p !== 'string') return '';
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return path.join(HOME, p.slice(2));
  return p;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, override) {
  const out = { ...base };
  if (!isPlainObject(override)) return out;
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(v) && isPlainObject(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function parseArgs(argv) {
  const args = {
    status: false,
    once: false,
    dryRun: false,
    configPath: process.env.BLENDER_RPC_CONFIG || DEFAULT_CONFIG_PATH,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--status') args.status = true;
    else if (a === '--once') args.once = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '-h' || a === '--help') args.help = true;
    else if (a === '--config' && argv[i + 1]) {
      args.configPath = expandHome(argv[++i]);
    } else if (a.startsWith('--config=')) {
      args.configPath = expandHome(a.slice('--config='.length));
    }
  }
  return args;
}

function printHelp() {
  console.log(`Usage: blender-rpc [options]

Options:
  --status         Print detected Blender state, Discord IPC socket, and rendered activity, then exit
  --dry-run        Run normally and print presence updates without sending to Discord
  --once           Connect to Discord, push one update, and exit
  --config <path>  Path to config JSON (default: ~/.config/blender-rpc/config.json)
  -h, --help       Show this help
`);
}

class ConfigLoader {
  constructor(configPath) {
    this.configPath = configPath;
    this.mtimeMs = -1;
    this.config = deepMerge(DEFAULT_CONFIG, {});
    this.loadedFromFile = false;
    this.reload();
  }

  reload() {
    let next = deepMerge(DEFAULT_CONFIG, {});
    let changed = false;
    try {
      const stat = fs.statSync(this.configPath);
      if (stat.mtimeMs !== this.mtimeMs) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        next = deepMerge(DEFAULT_CONFIG, raw);
        this.mtimeMs = stat.mtimeMs;
        this.loadedFromFile = true;
        changed = true;
      } else {
        next = this.config;
      }
    } catch {
      if (this.mtimeMs !== -1) {
        this.mtimeMs = -1;
        this.loadedFromFile = false;
        changed = true;
      }
    }

    if (process.env.BLENDER_RPC_APP_ID) {
      next.discord.appId = process.env.BLENDER_RPC_APP_ID.trim();
    }
    next.blender.configDir = expandHome(next.blender.configDir);

    this.config = next;
    return changed;
  }
}

// --- Process Detection (/proc) ---

let cachedBootTimeSec = null;
function getBootTimeSec() {
  if (cachedBootTimeSec !== null) return cachedBootTimeSec;
  try {
    const stat = fs.readFileSync('/proc/stat', 'utf8');
    const m = stat.match(/^btime\s+(\d+)/m);
    if (m) cachedBootTimeSec = Number(m[1]);
  } catch {
    cachedBootTimeSec = Math.floor(Date.now() / 1000);
  }
  return cachedBootTimeSec || 0;
}

function getProcessStartTimeMs(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen === -1) return null;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    const startTicks = Number(fields[19]);
    if (!Number.isFinite(startTicks)) return null;
    return Math.round((getBootTimeSec() + startTicks / 100) * 1000);
  } catch {
    return null;
  }
}

function detectBlenderProcess(includeBackground = false) {
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }

  const candidates = [];
  const selfPid = process.pid;

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === selfPid) continue;

    let cmdlineRaw = '';
    try {
      cmdlineRaw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    } catch {
      continue;
    }
    if (!cmdlineRaw) continue;
    const args = cmdlineRaw.split('\0').filter(Boolean);
    if (args.length === 0) continue;

    let exePath = '';
    try {
      exePath = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      exePath = args[0];
    }

    const exeBase = path.basename(exePath).toLowerCase();
    const argv0Base = path.basename(args[0]).toLowerCase();

    // Only match the actual Blender binary (ignore blender-mcp, node, python, steam wrappers, etc.)
    const isBlenderBin = exeBase === 'blender' || (argv0Base === 'blender' && !['node', 'python', 'python3', 'bash', 'sh'].includes(exeBase));
    if (!isBlenderBin) continue;

    const isBackground = args.includes('-b') || args.includes('--background');
    if (isBackground && !includeBackground) continue;

    const isRendering =
      args.includes('-a') ||
      args.includes('--render-anim') ||
      args.includes('-f') ||
      args.includes('--render-frame');

    const cmdBlend = args.find((a) => !a.startsWith('-') && /\.blend\d*$/i.test(a)) || '';

    candidates.push({
      pid,
      exePath,
      args,
      isBackground,
      isRendering,
      cmdBlend,
      startTimeMs: getProcessStartTimeMs(pid) || Date.now(),
    });
  }

  if (candidates.length === 0) return null;
  // Prefer interactive GUI instances over background ones, then earliest started.
  candidates.sort((a, b) => Number(a.isBackground) - Number(b.isBackground) || a.startTimeMs - b.startTimeMs);
  return candidates[0];
}

// --- Blender Version & Project Metadata ---

const versionCache = new Map();

function getBlenderVersion(exePath, configDir) {
  if (exePath && versionCache.has(exePath)) {
    return versionCache.get(exePath);
  }

  // Try running `<exePath> --version` once per executable path (safe, fast, exact).
  if (exePath && fs.existsSync(exePath)) {
    try {
      const out = execFileSync(exePath, ['--version'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const m = out.match(/Blender\s+([\d.]+)/i);
      if (m) {
        versionCache.set(exePath, m[1]);
        return m[1];
      }
    } catch {
      // fallback below
    }
  }

  // Fallback: newest X.Y folder under ~/.config/blender
  try {
    const dirs = fs
      .readdirSync(configDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+\.\d+$/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (dirs.length > 0) return dirs[0];
  } catch {
    // ignore
  }
  return '';
}

function isIgnoredBlendPath(p) {
  const base = path.basename(p).toLowerCase();
  return (
    base === 'userpref.blend' ||
    base === 'startup.blend' ||
    base === 'quit.blend' ||
    base === 'copybuffer.blend'
  );
}

function detectOpenBlendFile(proc, configDir, version) {
  // 1. Command-line .blend argument
  if (proc.cmdBlend && !isIgnoredBlendPath(proc.cmdBlend)) {
    return proc.cmdBlend;
  }

  // 2. Open file descriptors in /proc/<pid>/fd
  try {
    const fdDir = `/proc/${proc.pid}/fd`;
    for (const fd of fs.readdirSync(fdDir)) {
      let target = '';
      try {
        target = fs.readlinkSync(path.join(fdDir, fd));
      } catch {
        continue;
      }
      if (/\.blend$/i.test(target) && !isIgnoredBlendPath(target) && !target.includes('/.config/blender/')) {
        return target;
      }
    }
  } catch {
    // Steam pressure-vessel or permissions may block fd reads
  }

  // 3. recent-files.txt updated during THIS Blender session
  const versionShort = version ? version.split('.').slice(0, 2).join('.') : '';
  const recentCandidates = [];
  if (versionShort) {
    recentCandidates.push(path.join(configDir, versionShort, 'config', 'recent-files.txt'));
  }
  try {
    for (const d of fs.readdirSync(configDir, { withFileTypes: true })) {
      if (d.isDirectory() && /^\d+\.\d+$/.test(d.name)) {
        const rf = path.join(configDir, d.name, 'config', 'recent-files.txt');
        if (!recentCandidates.includes(rf)) recentCandidates.push(rf);
      }
    }
  } catch {
    // ignore
  }

  for (const rf of recentCandidates) {
    try {
      const st = fs.statSync(rf);
      if (st.mtimeMs >= proc.startTimeMs - 2000) {
        const firstLine = fs.readFileSync(rf, 'utf8').split(/\r?\n/).find((l) => l.trim());
        if (firstLine && !isIgnoredBlendPath(firstLine.trim())) {
          return firstLine.trim();
        }
      }
    } catch {
      // ignore
    }
  }

  // 4. Autosave .blend in /tmp created during this Blender session
  try {
    let newest = null;
    for (const f of fs.readdirSync('/tmp')) {
      if (!f.endsWith('.blend') || isIgnoredBlendPath(f)) continue;
      if (f.includes('autosave') || f === `${proc.pid}_autosave.blend`) continue;
      const full = path.join('/tmp', f);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.mtimeMs >= proc.startTimeMs && (!newest || st.mtimeMs > newest.mtimeMs)) {
        newest = { full, mtimeMs: st.mtimeMs };
      }
    }
    if (newest) return newest.full;
  } catch {
    // ignore
  }

  return '';
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function collectSnapshot(cfg) {
  const proc = detectBlenderProcess(Boolean(cfg.includeBackground));
  if (!proc) {
    return {
      running: false,
      proc: null,
      version: getBlenderVersion('', cfg.blender.configDir),
      blendFile: '',
      projectName: '',
      fileSize: '',
      mode: 'appClosed',
    };
  }

  const version = getBlenderVersion(proc.exePath, cfg.blender.configDir);
  const blendFile = detectOpenBlendFile(proc, cfg.blender.configDir, version);
  const projectName = blendFile ? path.basename(blendFile).replace(/\.blend\d*$/i, '') : '';
  let fileSize = '';
  if (blendFile) {
    try {
      const st = fs.statSync(blendFile);
      fileSize = formatBytes(st.size);
    } catch {
      fileSize = '';
    }
  }

  let mode = 'idle';
  if (proc.isRendering) mode = 'rendering';
  else if (projectName) mode = 'editing';

  return {
    running: true,
    proc,
    version,
    blendFile,
    projectName,
    fileSize,
    mode,
  };
}

// --- Activity Builder ---

function truncateDiscord(str, max = 128) {
  if (!str) return undefined;
  const cleaned = String(str).replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length < 2) return undefined;
  if (cleaned.length <= max) return cleaned;
  return cleaned.slice(0, max - 1).trimEnd() + '…';
}

function renderTemplate(template, vars) {
  if (!template || typeof template !== 'string') return '';
  const out = template.replace(/\{(\w+)\}/g, (_, key) => {
    const val = vars[key];
    return val === undefined || val === null ? '' : String(val);
  });
  return out
    .split('·')
    .map((part) => part.replace(/\s{2,}/g, ' ').trim())
    .filter(Boolean)
    .join(' · ');
}

function buildActivity(snapshot, cfg, daemonStartMs) {
  if (!snapshot.running && !cfg.showWhenIdle) return null;

  const hideProject = Boolean(cfg.privacy && cfg.privacy.hideProjectName);
  const vars = {
    version: snapshot.version || '',
    project: hideProject ? 'active assembly' : snapshot.projectName || 'active assembly',
    fileSize: hideProject ? '' : snapshot.fileSize || '',
  };

  const tpl = (cfg.templates && cfg.templates[snapshot.mode]) || DEFAULT_CONFIG.templates.idle;
  const details = truncateDiscord(renderTemplate(tpl.details, vars));
  const state = truncateDiscord(renderTemplate(tpl.state, vars));

  const activity = {
    type: Number.isInteger(cfg.activityType) ? cfg.activityType : 0,
  };
  if (details) activity.details = details;
  if (state) activity.state = state;

  const assets = {};
  if (cfg.discord.largeImageKey) {
    assets.large_image = cfg.discord.largeImageKey;
    const largeText = truncateDiscord(renderTemplate(cfg.discord.largeImageText, vars));
    if (largeText) assets.large_text = largeText;
  }
  if (cfg.discord.smallImageKey) {
    assets.small_image = cfg.discord.smallImageKey;
  }
  const smallTextTpl = tpl.smallImageText || cfg.discord.smallImageText || '';
  if (assets.small_image && smallTextTpl) {
    const smallText = truncateDiscord(renderTemplate(smallTextTpl, vars));
    if (smallText) assets.small_text = smallText;
  }
  if (Object.keys(assets).length > 0) activity.assets = assets;

  if (cfg.timestampMode === 'process-start' && snapshot.proc && snapshot.proc.startTimeMs) {
    activity.timestamps = { start: Math.floor(snapshot.proc.startTimeMs) };
  } else if (cfg.timestampMode === 'daemon-start') {
    activity.timestamps = { start: Math.floor(daemonStartMs) };
  }

  if (Array.isArray(cfg.discord.buttons) && cfg.discord.buttons.length > 0) {
    const buttons = cfg.discord.buttons
      .filter((b) => b && typeof b.label === 'string' && typeof b.url === 'string' && /^https?:\/\//.test(b.url))
      .slice(0, 2)
      .map((b) => ({ label: truncateDiscord(b.label, 32), url: b.url }))
      .filter((b) => b.label);
    if (buttons.length > 0) activity.buttons = buttons;
  }

  return activity;
}

// --- Discord IPC Client ---

function getDiscordIpcCandidates() {
  const dirs = [];
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime) {
    dirs.push(runtime);
    dirs.push(path.join(runtime, 'app', 'com.discordapp.Discord'));
    dirs.push(path.join(runtime, 'snap.discord'));
  }
  for (const d of [process.env.TMPDIR, process.env.TMP, process.env.TEMP, '/tmp'].filter(Boolean)) {
    dirs.push(d);
    dirs.push(path.join(d, 'app', 'com.discordapp.Discord'));
    dirs.push(path.join(d, 'snap.discord'));
  }

  const seen = new Set();
  const sockets = [];
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (let i = 0; i < 10; i++) {
      const p = path.join(dir, `discord-ipc-${i}`);
      try {
        if (fs.statSync(p).isSocket()) sockets.push(p);
      } catch {
        // ignore
      }
    }
  }
  return sockets;
}

function encodeIpcFrame(op, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.allocUnsafe(8 + body.length);
  frame.writeInt32LE(op, 0);
  frame.writeInt32LE(body.length, 4);
  body.copy(frame, 8);
  return frame;
}

class DiscordIpcClient {
  constructor(onLog) {
    this.onLog = onLog || (() => {});
    this.socket = null;
    this.socketPath = null;
    this.appId = '';
    this.ready = false;
    this.connecting = false;
    this.recvBuf = Buffer.alloc(0);
    this.lastActivityJson = null;
    this.lastSentLargeImage = null;
    this.warnedMissingAsset = false;
    this.onReady = null;
    this.onClose = null;
  }

  isConnected() {
    return this.ready && this.socket && !this.socket.destroyed;
  }

  connect(appId) {
    if (this.connecting || (this.socket && !this.socket.destroyed && this.appId === appId)) return;
    this.disconnect();
    if (!appId) return;

    const candidates = getDiscordIpcCandidates();
    if (candidates.length === 0) return;

    this.appId = appId;
    this.connecting = true;
    this.socketPath = candidates[0];
    this.recvBuf = Buffer.alloc(0);

    const sock = net.createConnection(this.socketPath);
    this.socket = sock;

    sock.on('connect', () => {
      this.connecting = false;
      this.onLog(`Connected to Discord IPC at ${this.socketPath}`);
      this.sendRaw(IPC_OP.HANDSHAKE, { v: 1, client_id: this.appId });
    });

    sock.on('data', (chunk) => {
      this.recvBuf = Buffer.concat([this.recvBuf, chunk]);
      this.drainFrames();
    });

    sock.on('error', (err) => {
      this.connecting = false;
      if (err && err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') {
        this.onLog(`Discord IPC error: ${err.message}`);
      }
    });

    sock.on('close', () => {
      const wasReady = this.ready;
      this.connecting = false;
      this.ready = false;
      this.socket = null;
      this.lastActivityJson = null;
      if (wasReady) this.onLog('Disconnected from Discord IPC');
      if (this.onClose) this.onClose();
    });
  }

  drainFrames() {
    while (this.recvBuf.length >= 8) {
      const op = this.recvBuf.readInt32LE(0);
      const len = this.recvBuf.readInt32LE(4);
      if (len < 0 || len > 16 * 1024 * 1024) {
        this.disconnect();
        return;
      }
      if (this.recvBuf.length < 8 + len) return;
      const body = this.recvBuf.subarray(8, 8 + len).toString('utf8');
      this.recvBuf = this.recvBuf.subarray(8 + len);

      let msg = null;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }

      if (op === IPC_OP.PING) {
        this.sendRaw(IPC_OP.PONG, msg);
      } else if (op === IPC_OP.CLOSE) {
        this.onLog(`Discord closed IPC: ${msg && msg.message ? msg.message : body}`);
        this.disconnect();
      } else if (op === IPC_OP.FRAME) {
        if (msg && msg.cmd === 'DISPATCH' && msg.evt === 'READY') {
          this.ready = true;
          const user = msg.data && msg.data.user ? msg.data.user.username : 'unknown';
          this.onLog(`Discord RPC ready (user: ${user})`);
          if (this.onReady) this.onReady();
        } else if (msg && msg.cmd === 'SET_ACTIVITY') {
          if (msg.evt === 'ERROR') {
            this.onLog(`SET_ACTIVITY rejected: ${msg.data ? msg.data.message || JSON.stringify(msg.data) : body}`);
          } else if (msg.data) {
            const label = [msg.data.details, msg.data.state].filter(Boolean).join(' | ');
            this.onLog(`Presence updated: ${msg.data.name || 'Blender'}${label ? ' — ' + label : ''}`);
            if (
              this.lastSentLargeImage &&
              !(msg.data.assets && msg.data.assets.large_image) &&
              !this.warnedMissingAsset
            ) {
              this.warnedMissingAsset = true;
              this.onLog(`Warning: Discord ignored large_image "${this.lastSentLargeImage}" (upload it in Developer Portal → Rich Presence → Art Assets)`);
            }
          }
        } else if (msg && msg.evt === 'ERROR') {
          this.onLog(`Discord RPC error: ${msg.data ? msg.data.message || JSON.stringify(msg.data) : body}`);
        }
      }
    }
  }

  sendRaw(op, obj) {
    if (!this.socket || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeIpcFrame(op, obj));
      return true;
    } catch {
      return false;
    }
  }

  setActivity(activity, pid, force = false) {
    if (!this.isConnected()) return false;
    const json = JSON.stringify(activity);
    if (!force && json === this.lastActivityJson) return true;
    this.lastSentLargeImage =
      activity && activity.assets && activity.assets.large_image ? activity.assets.large_image : null;
    const ok = this.sendRaw(IPC_OP.FRAME, {
      cmd: 'SET_ACTIVITY',
      args: {
        pid: pid || process.pid,
        activity: activity || null,
      },
      nonce: crypto.randomUUID(),
    });
    if (ok) this.lastActivityJson = json;
    return ok;
  }

  clearActivity(pid) {
    return this.setActivity(null, pid, false);
  }

  disconnect() {
    this.connecting = false;
    this.ready = false;
    this.lastActivityJson = null;
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }
}

// --- CLI / Main ---

function log(msg) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${ts}] ${msg}`);
}

function runStatus(cfgLoader) {
  const cfg = cfgLoader.config;
  const snapshot = collectSnapshot(cfg);
  const activity = buildActivity(snapshot, cfg, Date.now());
  const ipcSockets = getDiscordIpcCandidates();

  console.log('=== blender-rpc status ===');
  console.log(`Config file:   ${cfgLoader.configPath}${cfgLoader.loadedFromFile ? '' : ' (not found, using defaults)'}`);
  console.log(`Discord appId: ${cfg.discord.appId ? cfg.discord.appId : '(not set — create an app at https://discord.com/developers/applications)'}`);
  console.log(`Discord IPC:   ${ipcSockets.length > 0 ? ipcSockets.join(', ') : '(not found — is Discord desktop running?)'}`);
  console.log('');
  if (!snapshot.running) {
    console.log('Blender:       not running');
    if (snapshot.version) console.log(`Last version:  ${snapshot.version}`);
  } else {
    console.log(`Blender:       running (pid ${snapshot.proc.pid}, exe ${snapshot.proc.exePath})`);
    console.log(`Version:       ${snapshot.version || 'unknown'}`);
    console.log(`Mode:          ${snapshot.mode}`);
    console.log(`Blend file:    ${snapshot.blendFile || '(none / Untitled)'}`);
    if (snapshot.fileSize) console.log(`File size:     ${snapshot.fileSize}`);
  }
  console.log('');
  console.log('Rendered Discord activity:');
  console.log(JSON.stringify(activity, null, 2));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const cfgLoader = new ConfigLoader(args.configPath);
  if (args.status) {
    runStatus(cfgLoader);
    return;
  }

  const daemonStartMs = Date.now();
  const ipc = new DiscordIpcClient(log);

  let lastPid = null;
  let lastDryJson = null;
  let warnedNoAppId = false;
  let shuttingDown = false;
  let timer = null;

  function tick(forceSend = false) {
    if (shuttingDown) return;
    if (cfgLoader.reload()) {
      log(`Reloaded config from ${cfgLoader.configPath}`);
      forceSend = true;
    }

    const cfg = cfgLoader.config;
    const snapshot = collectSnapshot(cfg);

    if (snapshot.running && snapshot.proc.pid !== lastPid) {
      lastPid = snapshot.proc.pid;
      log(`Detected Blender ${snapshot.version || ''} (pid ${snapshot.proc.pid})`.replace(/\s+/g, ' '));
    } else if (!snapshot.running && lastPid !== null) {
      log('Blender exited');
      lastPid = null;
    }

    const activity = buildActivity(snapshot, cfg, daemonStartMs);

    if (args.dryRun) {
      const j = JSON.stringify({ mode: snapshot.mode, activity });
      if (j !== lastDryJson) {
        lastDryJson = j;
        log(`[dry-run] mode=${snapshot.mode} activity=${JSON.stringify(activity)}`);
      }
      return;
    }

    if (!cfg.discord.appId) {
      if (!warnedNoAppId) {
        warnedNoAppId = true;
        log(`discord.appId is not configured. Set it in ${cfgLoader.configPath} (or BLENDER_RPC_APP_ID env var).`);
      }
      if (args.once) {
        process.exitCode = 1;
        shutdown();
      }
      return;
    }
    warnedNoAppId = false;

    if (!ipc.isConnected()) {
      ipc.connect(cfg.discord.appId);
      return;
    }

    const targetPid = snapshot.proc ? snapshot.proc.pid : process.pid;
    if (activity) {
      ipc.setActivity(activity, targetPid, forceSend);
    } else {
      ipc.clearActivity(targetPid);
    }

    if (args.once && ipc.isConnected()) {
      setTimeout(() => shutdown(), 500);
    }
  }

  ipc.onReady = () => {
    tick(true);
  };

  function scheduleNext() {
    if (shuttingDown) return;
    const interval = Math.max(1000, Number(cfgLoader.config.pollIntervalMs) || 5000);
    timer = setTimeout(() => {
      tick(false);
      scheduleNext();
    }, interval);
  }

  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (timer) clearTimeout(timer);
    if (ipc.isConnected()) {
      ipc.clearActivity(lastPid || process.pid);
      setTimeout(() => {
        ipc.disconnect();
        process.exit(process.exitCode || 0);
      }, 200);
    } else {
      ipc.disconnect();
      process.exit(process.exitCode || 0);
    }
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log(`Starting blender-rpc (config: ${cfgLoader.configPath})`);
  tick(true);
  if (!args.once) {
    scheduleNext();
  } else {
    setTimeout(() => {
      if (!shuttingDown) {
        log('Timed out waiting for Discord IPC');
        process.exitCode = 1;
        shutdown();
      }
    }, 5000);
  }
}

if (require.main === module) {
  main();
}
