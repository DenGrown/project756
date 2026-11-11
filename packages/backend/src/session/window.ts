/**
 * Window policy for headed scraper profiles.
 *
 * The workers need a real Chromium window (anti-bot pages often behave
 * differently in headless mode), but they must not sit on top of the operator's
 * video or other work. By default the window is a normal full browser window
 * that is minimized right after launch and appears only in the taskbar. A
 * human-verification challenge restores it with `showScraperWindow()`.
 *
 * Override with `SCRAPE_WINDOW_MODE`:
 *   - `minimized` (default): full headed browser, minimized after launch;
 *   - `normal`: full headed browser, normal window, not minimized;
 *   - `offscreen`: legacy placement to the left of the primary monitor.
 */
import type { CDPSession, Page } from 'playwright';

export function scraperWindowMode(): 'minimized' | 'normal' | 'offscreen' {
  const mode = (process.env.SCRAPE_WINDOW_MODE ?? 'minimized').toLowerCase();
  return mode === 'normal' || mode === 'offscreen' ? mode : 'minimized';
}

export function scraperWindowArgs(): string[] {
  const mode = scraperWindowMode();
  const placement =
    mode === 'offscreen'
      ? ['--window-position=-2400,0']
      : ['--window-position=80,80'];

  return [
    ...(mode === 'normal' ? [] : ['--start-minimized']),
    ...placement,
    // A minimized/occluded browser must keep running its timers and WebSocket
    // feeds; otherwise live pages stop hydrating while the operator watches
    // video in another window.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
  ];
}

/**
 * Chromium ignores `--start-minimized` when Playwright opens the first page,
 * so enforce the state through CDP. The window stays a normal full Chrome
 * window; it is merely minimized to the taskbar.
 */
export async function minimizeScraperWindow(page: Page): Promise<void> {
  if (scraperWindowMode() !== 'minimized') return;
  let cdp: CDPSession | null = null;
  try {
    cdp = await page.context().newCDPSession(page);
    const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
    await cdp.send('Browser.setWindowBounds', {
      windowId,
      bounds: { windowState: 'minimized' },
    });
  } catch {
    // The window API is optional; scraping must never fail because of it.
  } finally {
    await cdp?.detach().catch(() => undefined);
  }
}

/** Restore the window when a human needs to clear a site challenge. */
export async function showScraperWindow(page: Page): Promise<void> {
  if (scraperWindowMode() === 'minimized') {
    let cdp: CDPSession | null = null;
    try {
      cdp = await page.context().newCDPSession(page);
      const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
      await cdp.send('Browser.setWindowBounds', {
        windowId,
        bounds: { windowState: 'normal' },
      });
    } catch {
      // Fall through to bringToFront; a challenge still remains actionable.
    } finally {
      await cdp?.detach().catch(() => undefined);
    }
  }
  await page.bringToFront().catch(() => undefined);
}
