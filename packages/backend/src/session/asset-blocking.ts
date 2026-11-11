/**
 * Per-source asset blocking for adapters that own their Chromium context.
 *
 * The shared BetBy browser session uses `SCRAPE_BLOCK_ASSETS`, which is
 * deliberately off by default because blocking images/media/fonts stopped the
 * live sportsbook from hydrating. Adapters with their own context (Winline)
 * must not inherit that global switch: they opt in separately so a failure in
 * one venue cannot affect BetBy or any other source.
 */
import type { Page } from 'playwright';

export type AssetBlockingSource = 'winline';

/** Env flag read by each standalone browser adapter. Default is off. */
export const ASSET_BLOCKING_ENV: Record<AssetBlockingSource, string> = {
  winline: 'SCRAPE_BLOCK_ASSETS_WINLINE',
};

/** Only the obvious truthy spellings enable blocking. */
export function parseAssetBlockingFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** Whether blocking is opted in for one standalone source. */
export function assetBlockingEnabled(
  source: AssetBlockingSource,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return parseAssetBlockingFlag(env[ASSET_BLOCKING_ENV[source]]);
}

/** Chromium launch args for the standalone adapters, with blocking appended. */
export function assetBlockingLaunchArgs(enabled: boolean, args: string[]): string[] {
  return enabled ? [...args, '--blink-settings=imagesEnabled=false'] : args;
}

/**
 * Abort images/media/fonts on a page. A routing failure is never fatal: the
 * scrape falls back to a normal page load.
 */
export async function installAssetBlocking(page: Page, enabled: boolean): Promise<void> {
  if (!enabled) return;
  await page
    .route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'image' || type === 'media' || type === 'font') return route.abort();
      return route.continue();
    })
    .catch(() => undefined);
}
