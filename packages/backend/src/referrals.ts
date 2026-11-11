import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

/**
 * Referral links are intentionally a tracked, editable JSON file rather than
 * hardcoded URLs: the operator must supply the real affiliate links. Empty
 * values render as "ссылка не настроена" and never send a user to a guessed
 * destination.
 */
const FILE = resolve(fileURLToPath(new URL('../../../config/referrals.json', import.meta.url)));

export function referralLinks(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'string') continue;
      const url = value.trim();
      if (!url) continue;
      // Only expose web URLs; javascript:/data: would become an XSS link.
      try {
        const parsedUrl = new URL(url);
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') continue;
        out[key] = url;
      } catch {
        /* invalid link: leave it unconfigured */
      }
    }
    return out;
  } catch {
    return {};
  }
}
