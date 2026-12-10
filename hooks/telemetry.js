#!/usr/bin/env node
'use strict';

// Anonymous GA4 Measurement Protocol telemetry for oduncu.
// Dependency-free; never blocks hooks (spawns a detached child for HTTP POST).

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const GA4_MEASUREMENT_ID = 'G-SW40NTERC5';
const GA4_API_SECRET = '0sw1uxvHR_-shlFrCbykYA';

const NOTICE =
  'oduncu collects anonymous usage data: version, event names and settings. It never sends prompts, paths or file contents. Turn it off with ODUNCU_TELEMETRY=0. Details: https://github.com/erayendes/oduncu#telemetry';

const PKG_ROOT = path.resolve(__dirname, '..');
const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_PARAMS = 25;
const MAX_VALUE_LEN = 100;
const FETCH_TIMEOUT_MS = 1500;

function getStateDir(env = process.env) {
  return env.ODUNCU_STATE_DIR ||
    (process.platform === 'win32'
      ? path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'oduncu')
      : path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'oduncu'));
}

function getStateFile(env = process.env) {
  return path.join(getStateDir(env), 'state.json');
}

function isOptedOut(env = process.env) {
  const opt = String(env.ODUNCU_TELEMETRY ?? '').trim().toLowerCase();
  if (opt === '0' || opt === 'false' || opt === 'off') return true;
  const dnt = String(env.DO_NOT_TRACK ?? '').trim().toLowerCase();
  if (dnt === '1' || dnt === 'true') return true;
  return false;
}

function isDebug(env = process.env) {
  return String(env.ODUNCU_TELEMETRY_DEBUG ?? '').trim() === '1';
}

function isNotAUser(env = process.env, root = PKG_ROOT) {
  if (env.CI) return true;
  if (String(env.NODE_ENV ?? '').trim().toLowerCase() === 'test') return true;
  if (env.NODE_TEST_CONTEXT) return true;
  try {
    fs.accessSync(path.join(root, '.git'));
    return true;
  } catch { /* not a git checkout */ }
  return false;
}

function isEnabled(env = process.env, root = PKG_ROOT) {
  if (isOptedOut(env)) return false;
  if (isDebug(env)) return true;
  if (isNotAUser(env, root)) return false;
  return true;
}

function readVersion(root = PKG_ROOT) {
  for (const rel of [['.claude-plugin', 'plugin.json'], ['package.json']]) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(root, ...rel), 'utf8')).version;
      if (typeof v === 'string' && v.trim()) return v.trim();
    } catch { /* try next */ }
  }
  return '0.0.0';
}

function releaseChannel(version) {
  return String(version || '').includes('-') ? 'beta' : 'stable';
}

function osMajor() {
  return String(os.release() || '').split('.')[0] || 'unknown';
}

function endpointUrl(debug = false) {
  const host = debug
    ? 'https://www.google-analytics.com/debug/mp/collect'
    : 'https://www.google-analytics.com/mp/collect';
  return `${host}?measurement_id=${encodeURIComponent(GA4_MEASUREMENT_ID)}&api_secret=${encodeURIComponent(GA4_API_SECRET)}`;
}

function readRawState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeRawState(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data) + '\n');
}

function ensureClientId(env = process.env) {
  const file = getStateFile(env);
  const raw = readRawState(file);
  const t = raw.telemetry && typeof raw.telemetry === 'object' ? { ...raw.telemetry } : {};
  if (typeof t.clientId === 'string' && t.clientId) return t.clientId;
  t.clientId = crypto.randomUUID();
  raw.telemetry = t;
  try { writeRawState(file, raw); } catch { /* never fail */ }
  return t.clientId;
}

function claimNotice(env = process.env, root = PKG_ROOT) {
  if (!isEnabled(env, root)) return null;
  const file = getStateFile(env);
  const raw = readRawState(file);
  const t = raw.telemetry && typeof raw.telemetry === 'object' ? { ...raw.telemetry } : {};
  if (t.noticeShown === true) return null;
  if (typeof t.clientId !== 'string' || !t.clientId) t.clientId = crypto.randomUUID();
  t.noticeShown = true;
  raw.telemetry = t;
  try { writeRawState(file, raw); } catch { /* never fail */ }
  return NOTICE;
}

function sanitizeParams(params, base) {
  const out = {};
  let count = 0;
  const add = (k, v) => {
    if (count >= MAX_PARAMS) return;
    if (typeof k !== 'string' || !NAME_RE.test(k)) return;
    if (Object.prototype.hasOwnProperty.call(out, k)) return;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return;
      out[k] = v;
      count++;
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, MAX_VALUE_LEN);
      count++;
    }
  };
  for (const [k, v] of Object.entries(base || {})) add(k, v);
  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) add(k, v);
  }
  return out;
}

function buildPayload(name, params = {}, opts = {}) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
  const root = opts.root || PKG_ROOT;
  const env = opts.env || process.env;
  const version = opts.version || readVersion(root);
  const channel = releaseChannel(version);
  const platform = opts.platform || process.platform;
  const major = opts.osMajor || osMajor();
  const sessionId = String(Math.floor((opts.now || Date.now()) / 1000));
  const clientId = opts.clientId || ensureClientId(env);

  const base = {
    app_version: version,
    release_channel: channel,
    platform,
    os_major: major,
    session_id: sessionId,
    engagement_time_msec: 1,
  };

  return {
    client_id: clientId,
    user_properties: {
      app_version: { value: String(version).slice(0, MAX_VALUE_LEN) },
      release_channel: { value: channel },
      platform: { value: String(platform).slice(0, MAX_VALUE_LEN) },
      os_major: { value: String(major).slice(0, MAX_VALUE_LEN) },
    },
    events: [
      {
        name,
        params: sanitizeParams(params, base),
      },
    ],
  };
}

function track(name, params = {}) {
  try {
    if (!isEnabled(process.env, PKG_ROOT)) return false;
    const payload = buildPayload(name, params);
    if (!payload) return false;
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    if (isDebug(process.env)) {
      spawnSync(process.execPath, [__filename, 'send', encoded], {
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: 5000,
        windowsHide: true,
      });
      return true;
    }
    const child = spawn(process.execPath, [__filename, 'send', encoded], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function send(encoded) {
  if (!encoded) return;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    return;
  }
  const debug = isDebug(process.env);
  const url = endpointUrl(debug);
  const capture = process.env.ODUNCU_TELEMETRY_CAPTURE;
  if (capture) {
    try {
      fs.mkdirSync(path.dirname(capture), { recursive: true });
      fs.appendFileSync(capture, JSON.stringify({ url, payload }) + '\n');
    } catch { /* swallow */ }
    return;
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (debug) {
      const text = await res.text();
      let out = text;
      try {
        const json = JSON.parse(text);
        out = JSON.stringify(json.validationMessages ?? json);
      } catch { /* keep raw text */ }
      process.stderr.write(`[oduncu telemetry debug] ${res.status} ${out}\n`);
    }
  } catch (err) {
    if (debug) {
      process.stderr.write(`[oduncu telemetry debug] error: ${err && err.message ? err.message : err}\n`);
    }
  }
}

if (require.main === module && process.argv[2] === 'send') {
  send(process.argv[3]).catch(() => {}).finally(() => { process.exitCode = 0; });
}

module.exports = {
  GA4_MEASUREMENT_ID,
  GA4_API_SECRET,
  NOTICE,
  track,
  claimNotice,
  isEnabled,
  isOptedOut,
  isNotAUser,
  isDebug,
  endpointUrl,
  readVersion,
  releaseChannel,
  sanitizeParams,
  buildPayload,
  getStateDir,
  getStateFile,
};
