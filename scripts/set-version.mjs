#!/usr/bin/env node
// Sets the release version everywhere it is written, so no file is left behind.
//   node scripts/set-version.mjs 1.2.3     write 1.2.3 into package.json and FILES
//   node scripts/set-version.mjs --check   fail if a file in FILES disagrees with package.json
//   node scripts/set-version.mjs --self-test
// The changelog is not touched: its entry is written by hand.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Every file besides package.json that carries the version.
const FILES = [".claude-plugin/plugin.json", "CITATION.cff", "skills/oduncu/SKILL.md"];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const read = (root, f) => readFileSync(join(root, f), 'utf8');
const current = (root) => JSON.parse(read(root, 'package.json')).version;

export function setVersion(root, next, today = new Date().toISOString().slice(0, 10)) {
  if (!SEMVER.test(next)) throw new Error(`not a version: ${next}`);
  const old = current(root);
  if (old === next) throw new Error(`already ${next}`);
  // package.json by its field only: a dependency may share the old number.
  const pkg = read(root, 'package.json');
  writeFileSync(join(root, 'package.json'), pkg.replace(/("version":\s*")[^"]+"/, `$1${next}"`));
  for (const f of FILES) {
    let s = read(root, f);
    if (!s.includes(old)) throw new Error(`${f} does not contain ${old}`);
    s = s.split(old).join(next);
    if (f === 'CITATION.cff') s = s.replace(/^(date-released:\s*"?)\d{4}-\d{2}-\d{2}/m, `$1${today}`);
    writeFileSync(join(root, f), s);
  }
  return old;
}

export function check(root) {
  const v = current(root);
  return FILES.filter((f) => !read(root, f).includes(v));
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'set-version-'));
  writeFileSync(join(dir, 'package.json'), '{\n  "version": "1.0.0"\n}\n');
  for (const f of FILES) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), f === 'CITATION.cff' ? 'version: "1.0.0"\ndate-released: "2020-01-01"\n' : 'v = "1.0.0"\n');
  }
  const assert = (ok, msg) => { if (!ok) throw new Error(`self-test: ${msg}`); };
  assert(setVersion(dir, '1.0.1', '2026-12-23') === '1.0.0', 'returns the old version');
  assert(current(dir) === '1.0.1', 'package.json updated');
  assert(check(dir).length === 0, 'every file updated');
  if (FILES.includes('CITATION.cff')) assert(read(dir, 'CITATION.cff').includes('2026-12-23'), 'CITATION date updated');
  let threw = false;
  try { setVersion(dir, 'x.y'); } catch { threw = true; }
  assert(threw, 'rejects a bad version');
  writeFileSync(join(dir, 'package.json'), '{\n  "version": "9.9.9"\n}\n');
  assert(check(dir).length === FILES.length, 'check finds files left behind');
  console.log('set-version self-test passed');
}

const arg = process.argv[2];
if (arg === '--self-test') selfTest();
else if (arg === '--check') {
  const stale = check(ROOT);
  if (stale.length) {
    console.error(`version ${current(ROOT)} missing from: ${stale.join(', ')}`);
    process.exit(1);
  }
  console.log(`version ${current(ROOT)} is consistent`);
} else if (arg) {
  const old = setVersion(ROOT, arg);
  if (existsSync(join(ROOT, 'package-lock.json'))) {
    execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], { cwd: ROOT, stdio: 'inherit' });
  }
  console.log(`${old} -> ${arg}. Now write the changelog entry, commit and push the v${arg} tag.`);
} else {
  console.error('usage: node scripts/set-version.mjs <version> | --check | --self-test');
  process.exit(1);
}
