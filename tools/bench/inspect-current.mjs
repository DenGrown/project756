import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:4173/';
const credentials = JSON.parse(readFileSync('C:/Users/Den/AppData/Local/Temp/opencode/p756-perfaudit-session.json', 'utf8'));
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const login = await context.request.post(`${BASE}api/auth/login`, {
  data: { username: credentials.username, password: credentials.password },
});
if (!login.ok()) throw new Error(`login ${login.status()}`);
const response = await context.request.get(`${BASE}api/arbitrage?limit=2000&sort=roi&bankroll=100`);
const body = await response.json();
const rows = body.data;
const prematch = rows.filter((row) => row.isLive !== true);
const positive = prematch.filter((row) => (row.netRoiPercent ?? row.grossRoiPercent) >= 0);
const stale = positive.filter((row) => row.freshnessStatus !== 'fresh');
const bySport = rows.reduce((acc, row) => { acc[row.sport] = (acc[row.sport] ?? 0) + 1; return acc; }, {});
console.log(JSON.stringify({
  status: response.status(),
  total: rows.length,
  live: rows.filter((row) => row.isLive === true).length,
  prematch: prematch.length,
  prematchPositive: positive.length,
  prematchPositiveNotFresh: stale.length,
  bySport,
  roi: {
    min: Math.min(...rows.map((row) => row.netRoiPercent ?? row.grossRoiPercent)),
    max: Math.max(...rows.map((row) => row.netRoiPercent ?? row.grossRoiPercent)),
  },
}, null, 2));
await context.close();
await browser.close();
