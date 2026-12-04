import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const adapter = fileURLToPath(new URL('../agent-writing-hook.mjs', import.meta.url));
const vale = spawnSync('vale', ['--version'], {encoding: 'utf8', timeout: 2_000});

function run(input, script = adapter, env = process.env) {
  const result = spawnSync(process.execPath, [script], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8', env, timeout: 8_000, maxBuffer: 32_768,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function fixture(t, reviewer) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'codex-writing-hook-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const script = path.join(root, 'codex_christi/scripts/agent-writing-hook.mjs');
  mkdirSync(path.dirname(script), {recursive: true});
  copyFileSync(adapter, script);
  if (reviewer !== undefined) {
    const target = path.join(root, 'jambo-finance/.agents/skills/jambo-language-review/scripts/reply-hook.mjs');
    mkdirSync(path.dirname(target), {recursive: true});
    writeFileSync(target, reviewer);
  }
  return script;
}

test('existing local Vale reviewer advises on main and subagent replies without quoting them', {
  skip: vale.error || vale.status !== 0 ? 'Existing local Vale is unavailable' : false,
}, () => {
  for (const [event, actor] of [['Stop', 'Codex'], ['SubagentStop', 'subagent']]) {
    const result = run({hook_event_name: event, last_assistant_message: 'The check check passed. PRIVATE-MARKER-731'});
    assert.match(result.systemMessage, new RegExp(`^Codex Christi writing suggestions for the ${actor} reply\\.`));
    assert.match(result.systemMessage, /On line 1, check for a repeated word\./);
    assert.ok(!JSON.stringify(result).includes('PRIVATE-MARKER-731'));
    assert.ok(!JSON.stringify(result).includes('The check check passed'));
  }
});

test('clear prose and Markdown code complete quietly through the actual reviewer', {
  skip: vale.error || vale.status !== 0 ? 'Existing local Vale is unavailable' : false,
}, () => {
  assert.deepEqual(run({hook_event_name: 'Stop', last_assistant_message: 'The checks passed.'}), {});
  assert.deepEqual(run({hook_event_name: 'SubagentStop', last_assistant_message: '```text\nThe check check passed.\n```'}), {});
});

test('malformed, unsupported, empty and oversized events complete without advice', () => {
  for (const event of ['not JSON', null, [], {},
    {hook_event_name: 'PreToolUse', last_assistant_message: 'The check check passed.'},
    {hook_event_name: 'toString', last_assistant_message: 'The check check passed.'},
    {hook_event_name: 'Stop', last_assistant_message: ''},
    {hook_event_name: 'Stop', last_assistant_message: 'a'.repeat(24_001)},
    'a'.repeat(256 * 1024 + 1)]) {
    assert.deepEqual(run(event), {});
  }
});

test('missing shared checkout or Vale leaves completion unchanged', (t) => {
  const isolated = fixture(t);
  assert.deepEqual(run({hook_event_name: 'Stop', last_assistant_message: 'The check check passed.'}, isolated), {});
  assert.deepEqual(run({hook_event_name: 'Stop', last_assistant_message: 'The check check passed.'}, adapter,
    {...process.env, JAMBO_VALE_BIN: '/nonexistent/codex-writing-vale'}), {});
});

test('delegation sends only the reply and event and accepts fixed bounded suggestions', (t) => {
  const isolated = fixture(t, `
let input='';for await(const chunk of process.stdin) input+=chunk;
const event=JSON.parse(input);
if(Object.keys(event).sort().join(',')!=='hook_event_name,last_assistant_message') process.exit(3);
if(event.hook_event_name!=='SubagentStop') process.exit(4);
console.log(JSON.stringify({systemMessage:'Jambo Finance writing suggestions for the subagent reply. On line 2, try a shorter phrase. On line 3, use familiar words.'}));
`);
  assert.deepEqual(run({hook_event_name: 'SubagentStop', last_assistant_message: 'A message.',
    credentials: 'must never be delegated'}, isolated), {
    systemMessage: 'Codex Christi writing suggestions for the subagent reply. On line 2, try a shorter phrase. On line 3, use familiar words.',
  });
});

test('unexpected child output cannot echo reply text or request continuation', (t) => {
  const event = {hook_event_name: 'Stop', last_assistant_message: 'Private customer message.'};
  const invalid = [
    {systemMessage: event.last_assistant_message},
    {systemMessage: 'Jambo Finance writing suggestions for the subagent reply. On line 1, check grammar and usage.'},
    {systemMessage: 'Jambo Finance writing suggestions for the Codex reply. On line 1, quote private content.'},
    {systemMessage: 'Jambo Finance writing suggestions for the Codex reply. On line 1, check grammar and usage.', decision: 'block'},
  ];
  for (const output of invalid) {
    const isolated = fixture(t, `console.log(${JSON.stringify(JSON.stringify(output))});`);
    assert.deepEqual(run(event, isolated), {});
  }
  const failed = fixture(t, 'process.stderr.write("private diagnostics");process.exit(1);');
  assert.deepEqual(run(event, failed), {});
});
