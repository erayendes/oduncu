# Analytics (`oduncu`)

`oduncu` sends anonymous usage events to Google Analytics 4 via the Measurement Protocol (`hooks/telemetry.js`).

## Transport & Configuration

- **Module:** `hooks/telemetry.js` (zero dependencies, CommonJS, Node >= 18).
- **Endpoint:** `POST https://www.google-analytics.com/mp/collect?measurement_id=<GA4_MEASUREMENT_ID>&api_secret=<GA4_API_SECRET>`
  - `GA4_MEASUREMENT_ID = 'G-SW40NTERC5'`
  - `GA4_API_SECRET`: the constant in `hooks/telemetry.js`
- **Non-blocking delivery:** `track(name, params)` builds the JSON payload and spawns a detached child process (`node hooks/telemetry.js send <base64-json>`, `stdio: 'ignore'`, `detached: true`, `child.unref()`). The child performs one `fetch` POST with `AbortSignal.timeout(1500)`, swallows all errors, and exits 0.
- **Identity & first-run notice:** Stored in the existing `state.json` (in `ODUNCU_STATE_DIR` or `$XDG_CONFIG_HOME/oduncu` / `%APPDATA%\oduncu`) under `telemetry: { clientId, noticeShown }`. No second directory is created.
  - `clientId`: random UUID v4 (`crypto.randomUUID()`).
  - `noticeShown`: shown once per machine — in `systemMessage` on the first Claude Code `SessionStart` hook that sends an event, or on `stdout` on the first `oduncu install`. Never shown when telemetry is off.

## Environment Variables & Gating Rules

1. **User opt-out (highest priority, overrides everything including debug):**
   - `ODUNCU_TELEMETRY` set to `0`, `false`, or `off` (case-insensitive)
   - `DO_NOT_TRACK` set to `1` or `true` (case-insensitive)
   - When opted out, `track()` sends nothing, spawns nothing, writes no telemetry state, and suppresses the notice.
2. **Non-user environments (disabled by default):**
   - `CI` is set (non-empty)
   - `NODE_ENV=test`
   - `NODE_TEST_CONTEXT` is set (`node --test`)
   - A `.git` entry exists next to `package.json` (git checkout / worktree)
3. **Debug validation (`ODUNCU_TELEMETRY_DEBUG=1`):**
   - Lifts rule 2 only (never overrides user opt-out).
   - Sends synchronously to `https://www.google-analytics.com/debug/mp/collect` and prints `validationMessages` to `stderr`.
4. **Offline test capture (`ODUNCU_TELEMETRY_CAPTURE=<file>`):**
   - Used by automated tests so the detached child (`hooks/telemetry.js send`) appends JSON lines `{ "url": "...", "payload": { ... } }` to `<file>` instead of calling `fetch`.
   - Does not bypass opt-out or non-user rules.

## Common Payload Fields

Payload body: `{ client_id, user_properties, events: [{ name, params }] }`.

- **`user_properties`** (each wrapped in `{ value }`): `app_version`, `release_channel`, `platform`, `os_major`.
- **Common event `params`** (attached to every event):

| Parameter | Type | Allowed values / format |
|---|---|---|
| `app_version` | string | Version read from `.claude-plugin/plugin.json` (fallback `package.json`), e.g. `0.2.0` |
| `release_channel` | string | `beta` if `app_version` contains `-`, else `stable` |
| `platform` | string | `process.platform` (`darwin`, `linux`, `win32`, etc.) |
| `os_major` | string | Major version from `os.release()` (first `.`-delimited segment) |
| `session_id` | string | Unix timestamp in seconds as a string |
| `engagement_time_msec` | number | `1` |

- **GA4 limits enforced in `hooks/telemetry.js`:** event and parameter names must match `^[a-z][a-z0-9_]{0,39}$`; parameter values are strings (truncated to 100 chars) or finite numbers; maximum 25 parameters per event.

## Event Dictionary

| Event | Trigger / Call Site | Purpose | Parameters (allowed values) | Funnel / Metric |
|---|---|---|---|---|
| `session_started` | `hooks/oduncu.js` (`SessionStart` with `source === "startup"` and `state.on === true`; never on `resume`, `clear`, `compact`, or when mode is off) | Measure active plugin sessions and active configuration | `on`: `"true"`<br>`trace`: `"true"` \| `"false"`<br>`lang`: `"tr"` \| `"en"` \| `"de"` \| `"es"` \| `"other"` | Weekly active sessions, retention (weekly `session_started`), setting adoption (`trace`, `lang`) |
| `mode_changed` | `hooks/oduncu.js` (`UserPromptSubmit` when an `/oduncu` command updates state; `/oduncu help` and normal prompts send nothing) | Track mode toggles and setting changes | `to`: `"kalk"` \| `"yat"` \| `"talk"` \| `"hush"` \| `"lang"` | Churn signal (`to: "yat"`), reactivation (`to: "kalk"`), trace/language feature usage |
| `nudge_shown` | `hooks/oduncu.js` (`SessionStart` with `source === "startup"`, `state.on === false`, when the weekly `/oduncu kalk` learn nudge is emitted) | Measure how often inactive users are nudged to re-enable oduncu | *(common parameters only)* | Reactivation funnel: `nudge_shown` → `mode_changed { to: "kalk" }` |
| `installed` | `bin/oduncu.js` (`install` command, non-`--dry-run`, once per installed target) | Measure CLI installations by target agent | `target`: `"claude"` \| `"codex"` \| `"antigravity"` \| `"gemini"` \| `"cursor"` \| `"agents"` | Acquisition / install funnel by agent target |

## Privacy Guarantees

Never sent under any event or parameter: user prompts, Claude Code transcripts (`learn` / `savings` stay strictly local), file paths, working directories, project/app names, raw `/oduncu lang` arguments outside the known code list (`tr`, `en`, `de`, `es` → otherwise `other`), or any personal data.
