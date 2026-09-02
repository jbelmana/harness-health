const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const { renderReport, notifyLines, tally, short, extras, localDate, TOP_CHANGES } = require('../lib/report.js');

const result = (check, status, inspected, findings) => ({ check, status, inspected, findings, ms: 4 });
const f = (severity, p, symptom, more) => ({ severity, path: p, symptom, ...more });

test('localDate names the day the operator lived through, not the UTC one', () => {
  // The fixture date is arbitrary; what it encodes is not. An evening local timestamp is ALREADY
  // tomorrow in UTC anywhere west of Greenwich — which is how the first live run's session report
  // landed in the next day's file.
  const d = new Date(2030, 0, 13, 18, 9, 55);
  assert.equal(localDate(d), '2030-01-13');
  assert.equal(localDate(new Date(2030, 0, 5, 23, 59)), '2030-01-05'); // zero-padded month and day
  assert.match(localDate(), /^\d{4}-\d{2}-\d{2}$/);
});

test('the notifier speaks every run, even when there is nothing to say', () => {
  // Silence is indistinguishable from a dead sentinel — that is the whole reason for a heartbeat line.
  const quiet = notifyLines({ leg: 'launchd', date: '2030-01-13', red: 0, yellow: 0, inspected: 1542, appeared: [], resolved: [] });
  assert.deepEqual(quiet, ['HH launchd 2030-01-13: 0R/0Y over 1542 items']);
});

test('state changes are appended only when the world moved, and capped at five', () => {
  const appeared = Array.from({ length: 7 }, (_, i) => f('red', `/p/${i}`, `symptom ${i}`));
  const resolved = [{ path: '/p/old', symptom: 'gone now', state: 'open', ts: 'first-seen' }];
  const lines = notifyLines({ leg: 'session', date: '2030-01-13', red: 7, yellow: 0, inspected: 9, appeared, resolved });
  assert.equal(lines[0], 'HH session 2030-01-13: 7R/0Y over 9 items');
  assert.equal(lines.length, 1 + TOP_CHANGES + 1, JSON.stringify(lines, null, 1));
  assert.match(lines[1], /^\+ RED \/p\/0 — symptom 0$/);
  assert.match(lines[lines.length - 1], /and 3 more state changes/);
  // a resolved row's ts is when it FIRST APPEARED (lib/registry.js) — never rendered as a date here
  assert.ok(!lines.some(l => /first-seen/.test(l)));
  const cleared = notifyLines({ leg: 's', date: 'd', red: 0, yellow: 0, inspected: 1, appeared: [], resolved });
  assert.deepEqual(cleared[1], '- CLEARED /p/old — gone now');
});

test('home-relative paths keep the 1900-char notifier budget for content', () => {
  assert.equal(short(`${os.homedir()}/.claude/settings.json`), '~/.claude/settings.json');
  assert.equal(short(os.homedir()), '~');
  assert.equal(short('/opt/homebrew/bin/node'), '/opt/homebrew/bin/node');
  assert.equal(short(`${os.homedir()}x/elsewhere`), `${os.homedir()}x/elsewhere`); // prefix, not parent
  assert.equal(short(undefined), '');
});

test('non-hashed extras are rendered — they hold the number kept out of the symptom', () => {
  // The counts were moved out of the hashed text so the registry id would stop churning; the report
  // is now the ONLY place the operator can read them, so dropping one here loses it entirely.
  assert.equal(extras(f('red', 'p', 's', { ahead: 24 })), ' (ahead=24)');
  assert.equal(extras(f('red', 'p', 's', { registered: 0, disk: 17, priority: 1 })), ' (registered=0, disk=17, priority=1)');
  assert.equal(extras(f('red', 'p', 's')), '');
  assert.equal(extras({ ...f('red', 'p', 's'), id: 'abc', check: 'repos', count: undefined }), '');
});

test('the report renders the table, both severities, extras and the exemption list', () => {
  const results = [
    result('harness-git', 'FAIL', 213, [f('red', '/h/x', 'tracked in git but missing on disk'), f('yellow', '/h', 'unpushed backup commits', { ahead: 3 })]),
    result('manifest', 'PASS', 213, []),
  ];
  const md = renderReport({
    leg: 'launchd', ts: '2030-01-13T09:00:00.000Z', results,
    config: { dirtyExempt: ['rules/generated-example.md'] },
    appeared: [f('red', '/h/x', 'tracked in git but missing on disk', { check: 'harness-git' })],
    resolved: [{ path: '/h/y', symptom: 'was broken', state: 'open', ts: 'earlier' }],
  });
  assert.match(md, /^# harness-health — launchd leg$/m);
  assert.match(md, /\*\*1R \/ 1Y\*\* over \*\*426\*\* inspected items in 8ms/);
  assert.match(md, /\| harness-git \| FAIL \| 213 \| 4 \|/);
  assert.match(md, /\| manifest \| PASS \| 213 \| 4 \|/);
  assert.match(md, /## Red \(1\)/);
  assert.match(md, /## Yellow \(1\)/);
  assert.match(md, /\(ahead=3\)/);
  assert.match(md, /- \*\*NEW\*\* \*\*harness-git\*\*/);
  assert.match(md, /- \*\*CLEARED\*\* `\/h\/y` — was broken/);
  assert.match(md, /## Dirty-exempt paths[\s\S]*rules\/generated-example\.md/);
  assert.ok(md.endsWith('\n'));
});

test('a clean run and an unknown severity are both stated, never silently dropped', () => {
  const clean = renderReport({ leg: 'launchd', ts: 't', results: [result('manifest', 'PASS', 9, [])], config: {}, appeared: [], resolved: [] });
  assert.match(clean, /No findings\./);
  assert.match(clean, /_none — same world as the previous run\._/);
  assert.ok(!/## Dirty-exempt/.test(clean), 'an empty exemption list must not print an empty section');

  const odd = renderReport({ leg: 'launchd', ts: 't', results: [result('x', 'WARN', 1, [f('orange', '/p', 'novel severity')])], config: {}, appeared: [], resolved: [] });
  assert.match(odd, /## Unclassified severity \(1\)/);
  assert.match(odd, /orange: \*\*x\*\* `\/p` — novel severity/);
});

test('tally sums what the heartbeat records', () => {
  const t = tally([
    result('a', 'FAIL', 10, [f('red', 'p', 's'), f('yellow', 'p', 's')]),
    result('b', 'PASS', 5, []),
  ]);
  assert.deepEqual(t, { red: 1, yellow: 1, inspected: 15, ms: 8 });
});
