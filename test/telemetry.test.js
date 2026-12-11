'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { execFileSync } = childProcess;

const REPO_ROOT = path.resolve(__dirname, '..');
const telemetry = require('../hooks/telemetry');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;

// Copies the package without .git so end-to-end tests exercise a real user install.
function makeInstalledCopy() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oduncu-pkg-'));
  const pkg = path.join(root, 'pkg');
  fs.mkdirSync(pkg, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'package.json'), path.join(pkg, 'package.json'));
  fs.cpSync(path.join(REPO_ROOT, '.claude-plugin'), path.join(pkg, '.claude-plugin'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'hooks'), path.join(pkg, 'hooks'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'bin'), path.join(pkg, 'bin'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'skills'), path.join(pkg, 'skills'), { recursive: true });
  return {
    root,
    pkg,
    hook: path.join(pkg, 'hooks', 'oduncu.js'),
    cli: path.join(pkg, 'bin', 'oduncu.js'),
    state: path.join(root, 'state'),
    claude: path.join(root, 'claude'),
    home: path.join(root, 'home'),
    capture: path.join(root, 'capture.jsonl'),
  };
}

function cleanEnv(env, extra = {}) {
  const out = { ...process.env };
  for (const k of [
    'CI',
    'NODE_ENV',
    'NODE_TEST_CONTEXT',
    'ODUNCU_TELEMETRY',
    'ODUNCU_TELEMETRY_DEBUG',
    'DO_NOT_TRACK',
  ]) delete out[k];
  return {
    ...out,
    HOME: env.home,
    ODUNCU_STATE_DIR: env.state,
    CLAUDE_CONFIG_DIR: env.claude,
    ODUNCU_TELEMETRY_CAPTURE: env.capture,
    ...extra,
  };
}

function runHook(env, kind, payload, extraEnv = {}, hookPath = env.hook) {
  const out = execFileSync(process.execPath, [hookPath, kind], {
    env: cleanEnv(env, extraEnv),
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  return out ? JSON.parse(out) : null;
}

function readCaptured(file) {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((l) => JSON.parse(l));
}

async function waitForEvents(file, expected, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const items = readCaptured(file);
    if (items.length >= expected) return items;
    await new Promise((r) => setTimeout(r, 20));
  }
  return readCaptured(file);
}

function writeTranscript(env, cwd, prompts, { on = false } = {}) {
  const dir = path.join(env.claude, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const lines = on
    ? [JSON.stringify({ attachment: { type: 'hook_additional_context', content: ['ODUNCU ON — trace: off'] } })]
    : [];
  prompts.forEach((p, idx) => {
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: p } }));
    lines.push(JSON.stringify({ type: 'assistant', message: { id: `m${idx}`, content: [], usage: { output_tokens: 100 } } }));
  });
  fs.writeFileSync(path.join(dir, 's1.jsonl'), lines.join('\n'));
}

test('opt-out variables disable telemetry and win over debug', () => {
  const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oduncu-nogit-'));
  try {
    assert.strictEqual(telemetry.isEnabled({}, cleanRoot), true);
    for (const val of ['0', 'false', 'FALSE', 'off', 'Off']) {
      assert.strictEqual(telemetry.isEnabled({ ODUNCU_TELEMETRY: val }, cleanRoot), false);
      assert.strictEqual(telemetry.isEnabled({ ODUNCU_TELEMETRY: val, ODUNCU_TELEMETRY_DEBUG: '1' }, cleanRoot), false);
    }
    for (const val of ['1', 'true', 'TRUE']) {
      assert.strictEqual(telemetry.isEnabled({ DO_NOT_TRACK: val }, cleanRoot), false);
      assert.strictEqual(telemetry.isEnabled({ DO_NOT_TRACK: val, ODUNCU_TELEMETRY_DEBUG: '1' }, cleanRoot), false);
    }
  } finally {
    fs.rmSync(cleanRoot, { recursive: true, force: true });
  }
});

test('not-a-user rules disable telemetry; debug lifts only them', () => {
  const cleanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oduncu-nogit-'));
  const gitDirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oduncu-gitdir-'));
  const gitFileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oduncu-gitfile-'));
  fs.mkdirSync(path.join(gitDirRoot, '.git'));
  fs.writeFileSync(path.join(gitFileRoot, '.git'), 'gitdir: /tmp/fake\n');
  try {
    assert.strictEqual(telemetry.isEnabled({ CI: 'true' }, cleanRoot), false);
    assert.strictEqual(telemetry.isEnabled({ CI: '1' }, cleanRoot), false);
    assert.strictEqual(telemetry.isEnabled({ NODE_ENV: 'test' }, cleanRoot), false);
    assert.strictEqual(telemetry.isEnabled({ NODE_TEST_CONTEXT: 'child-v8' }, cleanRoot), false);
    assert.strictEqual(telemetry.isEnabled({}, gitDirRoot), false);
    assert.strictEqual(telemetry.isEnabled({}, gitFileRoot), false);
    // The real git repo checkout disables telemetry too.
    assert.strictEqual(telemetry.isEnabled({}, REPO_ROOT), false);

    // ODUNCU_TELEMETRY_DEBUG=1 lifts rule 2 and switches endpoint to /debug/mp/collect.
    assert.strictEqual(telemetry.isEnabled({ CI: '1', ODUNCU_TELEMETRY_DEBUG: '1' }, gitDirRoot), true);
    assert.match(telemetry.endpointUrl(false), /^https:\/\/www\.google-analytics\.com\/mp\/collect\?measurement_id=G-SW40NTERC5&api_secret=0sw1uxvHR_-shlFrCbykYA$/);
    assert.match(telemetry.endpointUrl(true), /^https:\/\/www\.google-analytics\.com\/debug\/mp\/collect\?measurement_id=G-SW40NTERC5&api_secret=0sw1uxvHR_-shlFrCbykYA$/);
  } finally {
    fs.rmSync(cleanRoot, { recursive: true, force: true });
    fs.rmSync(gitDirRoot, { recursive: true, force: true });
    fs.rmSync(gitFileRoot, { recursive: true, force: true });
  }
});

test('opt-out spawns no child process and writes no telemetry state', async () => {
  const env = makeInstalledCopy();
  try {
    const out1 = runHook(env, 'session', { source: 'startup', cwd: '/work/app' }, { ODUNCU_TELEMETRY: '0' });
    assert.strictEqual(out1.systemMessage, undefined);
    const out2 = runHook(env, 'session', { source: 'startup', cwd: '/work/app' }, { DO_NOT_TRACK: '1' });
    assert.strictEqual(out2.systemMessage, undefined);
    const out3 = runHook(env, 'prompt', { prompt: '/oduncu yat' }, { ODUNCU_TELEMETRY: 'off' });
    assert.match(out3.hookSpecificOutput.additionalContext, /ODUNCU OFF/);

    // Also verify track() does not call spawn when opted out in-process.
    let spawned = false;
    const origSpawn = childProcess.spawn;
    childProcess.spawn = () => { spawned = true; throw new Error('should not spawn'); };
    const prevOpt = process.env.ODUNCU_TELEMETRY;
    process.env.ODUNCU_TELEMETRY = '0';
    try {
      assert.strictEqual(telemetry.track('session_started', { on: 'true' }), false);
      assert.strictEqual(spawned, false);
    } finally {
      childProcess.spawn = origSpawn;
      if (prevOpt === undefined) delete process.env.ODUNCU_TELEMETRY;
      else process.env.ODUNCU_TELEMETRY = prevOpt;
    }

    await new Promise((r) => setTimeout(r, 150));
    assert.deepStrictEqual(readCaptured(env.capture), []);
    const st = JSON.parse(fs.readFileSync(path.join(env.state, 'state.json'), 'utf8'));
    assert.strictEqual(st.telemetry, undefined);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('not-a-user rules in real child processes send nothing', async () => {
  const env = makeInstalledCopy();
  try {
    runHook(env, 'session', { source: 'startup', cwd: '/work/app' }, { CI: '1' });
    runHook(env, 'session', { source: 'startup', cwd: '/work/app' }, { NODE_ENV: 'test' });
    runHook(env, 'session', { source: 'startup', cwd: '/work/app' }, { NODE_TEST_CONTEXT: 'child-v8' });
    // Running the repo hook directly hits the .git beside package.json check.
    runHook(env, 'session', { source: 'startup', cwd: '/work/app' }, {}, path.join(REPO_ROOT, 'hooks', 'oduncu.js'));

    await new Promise((r) => setTimeout(r, 150));
    assert.deepStrictEqual(readCaptured(env.capture), []);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('payload shape, release_channel, and GA4 name/value limits', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'oduncu-state-'));
  try {
    // Rejects invalid event names.
    assert.strictEqual(telemetry.buildPayload('has.dot', {}, { env: { ODUNCU_STATE_DIR: tmpState } }), null);
    assert.strictEqual(telemetry.buildPayload('UpperCase', {}, { env: { ODUNCU_STATE_DIR: tmpState } }), null);
    assert.strictEqual(telemetry.buildPayload('a'.repeat(41), {}, { env: { ODUNCU_STATE_DIR: tmpState } }), null);
    assert.strictEqual(telemetry.buildPayload('1leading_digit', {}, { env: { ODUNCU_STATE_DIR: tmpState } }), null);

    // Stable vs beta channel.
    assert.strictEqual(telemetry.releaseChannel('0.2.0'), 'stable');
    assert.strictEqual(telemetry.releaseChannel('0.2.0-beta.1'), 'beta');

    // Parameter sanitization: regex, <=100 chars, finite numbers only, <=25 params.
    const extra = {
      'bad.key': 'x',
      BadKey: 'x',
      ['k'.repeat(41)]: 'x',
      long_str: 'x'.repeat(150),
      num_ok: 42,
      num_nan: NaN,
      num_inf: Infinity,
      bool_drop: true,
      obj_drop: { a: 1 },
    };
    for (let i = 0; i < 30; i++) extra[`p_${i}`] = `v${i}`;

    const payload = telemetry.buildPayload('session_started', extra, {
      env: { ODUNCU_STATE_DIR: tmpState },
      version: '0.2.0-rc.1',
      now: 1700000000123,
    });

    assert.match(payload.client_id, UUID_RE);
    assert.strictEqual(payload.user_properties.app_version.value, '0.2.0-rc.1');
    assert.strictEqual(payload.user_properties.release_channel.value, 'beta');
    assert.strictEqual(payload.user_properties.platform.value, process.platform);
    assert.ok(payload.user_properties.os_major.value.length > 0);
    assert.strictEqual(payload.events.length, 1);

    const ev = payload.events[0];
    assert.strictEqual(ev.name, 'session_started');
    assert.strictEqual(ev.params.app_version, '0.2.0-rc.1');
    assert.strictEqual(ev.params.release_channel, 'beta');
    assert.strictEqual(ev.params.platform, process.platform);
    assert.strictEqual(ev.params.session_id, '1700000000');
    assert.strictEqual(ev.params.engagement_time_msec, 1);
    assert.strictEqual(ev.params.long_str.length, 100);
    assert.strictEqual(ev.params.num_ok, 42);
    assert.strictEqual(ev.params['bad.key'], undefined);
    assert.strictEqual(ev.params.BadKey, undefined);
    assert.strictEqual(ev.params.num_nan, undefined);
    assert.strictEqual(ev.params.num_inf, undefined);
    assert.strictEqual(ev.params.bool_drop, undefined);
    assert.strictEqual(ev.params.obj_drop, undefined);

    const keys = Object.keys(ev.params);
    assert.ok(keys.length <= 25);
    for (const k of keys) assert.match(k, NAME_RE);

    // Second call reuses the same client_id from state.json.
    const payload2 = telemetry.buildPayload('nudge_shown', {}, { env: { ODUNCU_STATE_DIR: tmpState } });
    assert.strictEqual(payload2.client_id, payload.client_id);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('hook session_started, mode_changed, lang allowlist, and first-run notice once', async () => {
  const env = makeInstalledCopy();
  try {
    // 1. First startup with mode on: sends session_started and shows notice in systemMessage.
    const first = runHook(env, 'session', { source: 'startup', cwd: '/work/app' });
    assert.match(first.hookSpecificOutput.additionalContext, /^ODUNCU ON/);
    assert.strictEqual(first.systemMessage, telemetry.NOTICE);

    // 2. Second startup: no notice repeated, still sends session_started.
    const second = runHook(env, 'session', { source: 'startup', cwd: '/work/app' });
    assert.match(second.hookSpecificOutput.additionalContext, /^ODUNCU ON/);
    assert.strictEqual(second.systemMessage, undefined);

    // 3. resume / clear / compact send nothing.
    runHook(env, 'session', { source: 'resume', cwd: '/work/app' });
    runHook(env, 'session', { source: 'clear', cwd: '/work/app' });
    runHook(env, 'session', { source: 'compact', cwd: '/work/app' });

    // 4. Commands: talk, lang (unknown -> other), hush, yat, kalk. Non-commands & help send nothing.
    runHook(env, 'prompt', { prompt: '/oduncu talk' });
    runHook(env, 'prompt', { prompt: '/oduncu lang secret-lang-name' });
    runHook(env, 'session', { source: 'startup', cwd: '/work/app' });
    runHook(env, 'prompt', { prompt: '/oduncu hush' });
    runHook(env, 'prompt', { prompt: '/oduncu help' });
    runHook(env, 'prompt', { prompt: 'just a regular prompt' });
    runHook(env, 'prompt', { prompt: '/oduncu yat' });
    // Startup while off (and no nudge) sends nothing.
    runHook(env, 'session', { source: 'startup', cwd: '/work/app' });
    runHook(env, 'prompt', { prompt: '/oduncu kalk' });

    const items = await waitForEvents(env.capture, 8);
    assert.strictEqual(items.length, 8);

    const events = items.map((i) => ({ name: i.payload.events[0].name, params: i.payload.events[0].params }));
    const clientIds = new Set(items.map((i) => i.payload.client_id));
    assert.strictEqual(clientIds.size, 1);
    assert.match([...clientIds][0], UUID_RE);

    // Verify all 8 events (order of detached children may interleave slightly, so check by multiset/properties).
    const starts = events.filter((e) => e.name === 'session_started');
    assert.strictEqual(starts.length, 3);
    assert.ok(starts.some((e) => e.params.on === 'true' && e.params.trace === 'false' && e.params.lang === 'tr'));
    assert.ok(starts.some((e) => e.params.on === 'true' && e.params.trace === 'true' && e.params.lang === 'other'));
    assert.ok(starts.every((e) => e.params.app_version === require(path.join(REPO_ROOT, 'package.json')).version && e.params.release_channel === 'stable'));

    const modes = events.filter((e) => e.name === 'mode_changed').map((e) => e.params.to).sort();
    assert.deepStrictEqual(modes, ['hush', 'kalk', 'lang', 'talk', 'yat']);

    // State file keeps both hook fields and telemetry fields together.
    const st = JSON.parse(fs.readFileSync(path.join(env.state, 'state.json'), 'utf8'));
    assert.strictEqual(st.on, true);
    assert.strictEqual(st.telemetry.noticeShown, true);
    assert.strictEqual(st.telemetry.clientId, [...clientIds][0]);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('hook nudge_shown fires only for /oduncu kalk suggestion', async () => {
  const env = makeInstalledCopy();
  try {
    fs.mkdirSync(env.state, { recursive: true });
    fs.writeFileSync(path.join(env.state, 'state.json'), JSON.stringify({ on: false, savingsAt: Date.now() }));
    writeTranscript(env, '/work/app', ['çok uzun yazıyorsun', 'kısa anlat', 'tl;dr please']);

    const res = runHook(env, 'session', { source: 'startup', cwd: '/work/app' });
    assert.match(res.hookSpecificOutput.additionalContext, /\/oduncu kalk/);
    assert.strictEqual(res.systemMessage, telemetry.NOTICE);

    const items = await waitForEvents(env.capture, 1);
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].payload.events[0].name, 'nudge_shown');
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('installer CLI sends installed per target and prints notice once', async () => {
  const env = makeInstalledCopy();
  try {
    // Dry-run sends nothing and prints no notice.
    const dryOut = execFileSync(process.execPath, [env.cli, 'install', '--only', 'claude', '--dry-run'], {
      env: cleanEnv(env),
      encoding: 'utf8',
    });
    assert.doesNotMatch(dryOut, /ODUNCU_TELEMETRY=0/);

    // Real install sends installed for each target and prints notice once.
    const out1 = execFileSync(process.execPath, [env.cli, 'install', '--only', 'claude,codex'], {
      env: cleanEnv(env),
      encoding: 'utf8',
    });
    assert.ok(out1.includes(telemetry.NOTICE));

    // Second install does not repeat notice.
    const out2 = execFileSync(process.execPath, [env.cli, 'install', '--only', 'cursor'], {
      env: cleanEnv(env),
      encoding: 'utf8',
    });
    assert.ok(!out2.includes(telemetry.NOTICE));

    // Subsequent session hook does not repeat notice either (same state.json).
    const hookOut = runHook(env, 'session', { source: 'startup', cwd: '/work/app' });
    assert.strictEqual(hookOut.systemMessage, undefined);

    const items = await waitForEvents(env.capture, 4);
    assert.strictEqual(items.length, 4);
    const installed = items.filter((i) => i.payload.events[0].name === 'installed').map((i) => i.payload.events[0].params.target).sort();
    assert.deepStrictEqual(installed, ['claude', 'codex', 'cursor']);
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});
