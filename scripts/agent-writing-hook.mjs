/**
 * Local reply suggestions, shared with the sibling Jambo Finance checkout.
 * Requires its maintained language-review hook and local Vale installation.
 * Nothing is downloaded or copied; a missing dependency leaves replies alone.
 */
import {spawnSync} from 'node:child_process';
import {lstatSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const source = fileURLToPath(new URL(
  '../../jambo-finance/.agents/skills/jambo-language-review/scripts/reply-hook.mjs',
  import.meta.url,
));
const maxInputBytes = 256 * 1024;
const maxReplyLength = 24_000;
const actors = {Stop: 'Codex', SubagentStop: 'subagent'};
const hint = 'On line [1-9][0-9]{0,4}, (?:check for a repeated word|use a specific phrase|try a shorter phrase|check grammar and usage|use familiar words)\\.';

async function readEvent() {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxInputBytes) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function review(event) {
  const actor = Object.hasOwn(actors, event?.hook_event_name)
    ? actors[event.hook_event_name] : null;
  const reply = event?.last_assistant_message;
  if (!actor || typeof reply !== 'string' || !reply.trim()
    || reply.length > maxReplyLength) return {};
  const metadata = lstatSync(source);
  if (!metadata.isFile() || metadata.isSymbolicLink()) return {};
  // Pass only the two fields the shared reviewer needs, never the whole event.
  const result = spawnSync(process.execPath, [source], {
    input: JSON.stringify({hook_event_name: event.hook_event_name, last_assistant_message: reply}),
    encoding: 'utf8', timeout: 5_000, maxBuffer: 8_192,
  });
  if (result.error || result.status !== 0) return {};
  const value = JSON.parse(result.stdout);
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== 1 || typeof value.systemMessage !== 'string'
    || value.systemMessage.length > 600) return {};
  // The known reviewer emits fixed suggestions and line numbers, not reply text.
  const permitted = new RegExp(
    `^Jambo Finance writing suggestions for the ${actor} reply\\.(?: ${hint}){1,3}$`,
  );
  if (!permitted.test(value.systemMessage)) return {};
  return {systemMessage: value.systemMessage.replace(/^Jambo Finance /, 'Codex Christi ')};
}

let output = {};
try {
  output = review(await readEvent());
} catch {
  // Failed or unavailable advice must not delay completion or disclose text.
}
process.stdout.write(JSON.stringify(output) + '\n');
