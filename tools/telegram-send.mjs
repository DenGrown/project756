#!/usr/bin/env node
/**
 * Send a Telegram message to the operator's chat.
 *
 * Reads TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID from the environment and falls
 * back to the untracked `.env.local.cmd`, so no secret is ever committed and
 * nothing has to be exported by hand.
 *
 *   node tools/telegram-send.mjs "готово, тесты 210/210"
 *   type report.txt | node tools/telegram-send.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fromLocalFile(name) {
  try {
    const text = readFileSync(resolve(root, '.env.local.cmd'), 'utf8');
    const match = new RegExp(`set\\s+"?${name}=([^"\\r\\n]+?)"?\\s*$`, 'im').exec(text);
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

const token = process.env.TELEGRAM_BOT_TOKEN ?? fromLocalFile('TELEGRAM_BOT_TOKEN');
const chatId = process.env.TELEGRAM_CHAT_ID ?? fromLocalFile('TELEGRAM_CHAT_ID');
if (!token || !chatId) {
  console.error('TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not found (env or .env.local.cmd)');
  process.exit(1);
}

let text = process.argv.slice(2).join(' ').trim();
if (!text) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  text = Buffer.concat(chunks).toString('utf8').trim();
}
if (!text) {
  console.error('nothing to send');
  process.exit(1);
}

// Telegram rejects messages longer than 4096 characters.
if (text.length > 4000) text = `${text.slice(0, 3990)}\n…(обрезано)`;

const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  signal: AbortSignal.timeout(15_000),
}).catch((error) => ({ json: async () => ({ ok: false, description: error.message }) }));

const body = await response.json();
console.log(body.ok ? `sent (message_id ${body.result.message_id})` : `failed: ${JSON.stringify(body)}`);
process.exit(body.ok ? 0 : 1);
