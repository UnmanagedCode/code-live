// Pins that the live protocol's catalogs are documented where clients read
// them: every client frame type, server frame type, error code, end reason and
// close code in src/liveProtocol.js (and the server frame types the hub sends)
// appears in docs/protocol.md's "Live endpoint" section; and that the README
// states the single-session rules and cites CONTROLLER_GRACE_MS by name, not
// by value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CLIENT_FRAME_TYPES, ERROR_CODES, END_REASONS, CLOSE } from '../src/liveProtocol.js';
import { CONTROLLER_GRACE_MS, FRESH_SESSION_NOTE } from '../src/liveHub.js';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const protocol = read('docs/protocol.md');
const readme = read('README.md');
// The doc's Live endpoint section: from its heading to the next level-2 heading.
const start = protocol.indexOf('## Live endpoint: `/api/live`');
const rest = protocol.slice(start + 1);
const section = start < 0 ? '' : protocol.slice(start, start + 1 + (rest.search(/\n## /) < 0 ? rest.length : rest.search(/\n## /)));
// Every `type` the hub sends, read from its source so a new one cannot slip by.
const SERVER_TYPES = [...new Set([...read('src/liveHub.js').matchAll(/type: '([a-z_]+)'/g)].map((m) => m[1]))];

test('every live frame type, error code, end reason and close code is documented', () => {
  assert.ok(section.length > 0, 'docs/protocol.md has a Live endpoint section');
  assert.ok(SERVER_TYPES.length >= 10, `the scan sees the hub's frame types: ${SERVER_TYPES}`);
  for (const t of [...CLIENT_FRAME_TYPES, ...SERVER_TYPES]) assert.ok(section.includes(`"type":"${t}"`), `frame type ${t}`);
  for (const c of ERROR_CODES) assert.match(section, new RegExp(`\\| \`${c}\` \\|`), `error code ${c}`);
  for (const r of END_REASONS) assert.ok(section.includes(`\`${r}\``), `end reason ${r}`);
  for (const [name, code] of Object.entries(CLOSE)) assert.ok(section.includes(String(code)) && section.includes(`\`${name}\``), `close ${code} ${name}`);
});

test('the README states the single-session rules and cites CONTROLLER_GRACE_MS by name', () => {
  const at = readme.indexOf('## Sessions and devices');
  assert.ok(at >= 0, 'the README has a Sessions and devices section');
  const body = readme.slice(at, readme.indexOf('\n## ', at + 1));
  assert.match(body, /`CONTROLLER_GRACE_MS` \(`src\/liveHub\.js`\)/);
  for (const rule of ['One session', 'One controller', 'Takeover with confirmation', 'compare-and-set', 'Grace on an unexpected loss', 'Explicit ends are immediate']) assert.ok(body.includes(rule), rule);
  const seconds = CONTROLLER_GRACE_MS / 1000;
  assert.equal(new RegExp(`\\b${seconds}\\s*(s\\b|seconds)|\\b${CONTROLLER_GRACE_MS}\\b|90_000`).test(readme), false, 'the README does not restate the grace value');
});

test('the fresh-session memory values are documented', () => {
  const values = [...new Set(Object.values(FRESH_SESSION_NOTE).map((n) => n.memory))].sort();
  assert.deepEqual(values, ['reset', 'restored']);
  assert.ok(section.includes('`"memory"`') || section.includes('"memory"'), 'the memory field');
  for (const v of values) assert.ok(section.includes(`\`"${v}"\``), `memory value ${v}`);
});
