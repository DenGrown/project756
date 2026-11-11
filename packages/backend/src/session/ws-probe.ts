/**
 * Diagnostic: connect to the sports provider websocket and log the frames that
 * carry prices. Run: npx tsx src/session/ws-probe.ts riobet
 */
import { VENUE_PROFILES, type VenueKey } from './venues.js';

const key = (process.argv[2] ?? 'riobet') as VenueKey;
const profile = VENUE_PROFILES[key];
const brandId = process.argv[3] ?? '2446333828839645188';
const lang = profile.language;

const wsUrl = `wss://rbt-sprt-400.com/api/v1/ws_new?brand_id=${brandId}&lang=${lang}`;
console.log('connecting', wsUrl);

const ws = new WebSocket(wsUrl);
let frames = 0;
const samples: string[] = [];

ws.addEventListener('open', () => console.log('OPEN'));
ws.addEventListener('error', (e) => console.log('ERROR', (e as { message?: string }).message ?? ''));
ws.addEventListener('close', (e) => console.log('CLOSE', e.code, e.reason));

ws.addEventListener('message', (ev: MessageEvent) => {
  frames += 1;
  const data = typeof ev.data === 'string' ? ev.data : String(ev.data);
  if (samples.length < 6) samples.push(data.slice(0, 900));
  if (frames === 200) {
    console.log('\n--- sample frames ---');
    samples.forEach((s, i) => console.log(`\n[${i}] ${s}`));
    ws.close();
  }
});

setTimeout(() => {
  console.log(`\nframes received: ${frames}`);
  if (samples.length && frames < 200) {
    console.log('\n--- samples ---');
    samples.forEach((s, i) => console.log(`\n[${i}] ${s}`));
  }
  process.exit(0);
}, 25_000);