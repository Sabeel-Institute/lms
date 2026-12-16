/**
 * Keep the page's evidence when a browser suite dies.
 *
 * A suite's planned screenshots only happen at the points it reaches. When a
 * step times out — the case where what the page was showing IS the evidence —
 * an uncaught Playwright error used to end the process with an error message
 * and no picture, leaving CI's `browser-*` artifact empty for the failure.
 *
 * `installFailureHook` is the process-level safety net for errors thrown
 * outside a suite's own try/catch; `captureFailure` is also called from a
 * suite's catch BEFORE its `finally { await browser.close() }`, because the
 * browser is gone by the time an uncaught error reaches Node's process hook.
 * Either way it writes `shots/<suite>-FAIL[-<label>].png` and `.txt` with the
 * visible text, and prints the text to the log as well.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const SHOTS = resolve(import.meta.dirname, '..', '..', 'shots');

const safe = (value) =>
  String(value)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'page';

let suite = 'suite';
let shotsDir = SHOTS;
const watched = [];
let armed = false;
const capturedReasons = new Set();

function formatReason(reason) {
  return reason instanceof Error ? reason.stack ?? String(reason) : String(reason);
}

/**
 * Remember a page for failure capture. The label distinguishes pages when a
 * suite has more than one open at once; a single open page gets no suffix.
 */
export function watchPage(page, label) {
  if (!page) return page;
  const existing = watched.find((entry) => entry.page === page);
  if (existing) {
    if (label) existing.label = safe(label);
    return page;
  }
  watched.push({ page, label: label ? safe(label) : null });
  return page;
}

function isLive(page) {
  try {
    return typeof page.isClosed === 'function' ? !page.isClosed() : true;
  } catch {
    return false;
  }
}

/**
 * Save a full-page screenshot and visible text for every open watched page.
 * Never throws: it runs on the failure path, where masking the real error is
 * the one thing it must not do.
 */
export async function captureFailure(reason, { shotsDir: override } = {}) {
  const dir = override ?? shotsDir;
  if (reason && typeof reason === 'object') {
    if (capturedReasons.has(reason)) return;
    capturedReasons.add(reason);
  }
  // Log the real failure HERE, before a suite's finally closes the browser. If
  // browser.close() itself then throws, it must not replace the only record of
  // what actually went wrong.
  if (reason !== undefined && reason !== null) console.error(formatReason(reason));

  try {
    await mkdir(dir, { recursive: true });
  } catch (e) {
    console.error(`failure: cannot create ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  const live = [];
  const seen = new Set();
  for (const entry of watched) {
    if (seen.has(entry.page) || !isLive(entry.page)) continue;
    seen.add(entry.page);
    live.push(entry);
  }
  if (live.length === 0) {
    console.error(`failure: no open page to capture for ${suite}`);
    return;
  }

  const multiple = live.length > 1;
  const usedStems = new Set();
  for (let i = 0; i < live.length; i += 1) {
    const { page, label } = live[i];
    const tag = multiple ? label ?? `page-${i + 1}` : null;
    const base = tag ? `${suite}-FAIL-${tag}` : `${suite}-FAIL`;
    let stem = base;
    for (let n = 2; usedStems.has(stem); n += 1) stem = `${base}-${n}`;
    usedStems.add(stem);
    try {
      const text = await page.locator('body').innerText({ timeout: 5000 });
      await writeFile(join(dir, `${stem}.txt`), text, 'utf8');
      console.error(`\n--- ${stem} showed ---\n${text}\n---`);
    } catch (e) {
      console.error(
        `failure: could not read visible text for ${stem}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    try {
      await page.screenshot({
        path: join(dir, `${stem}.png`),
        fullPage: true,
        timeout: 10000,
      });
    } catch (e) {
      console.error(
        `failure: could not screenshot ${stem}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/** Wire the process-level hook for uncaught errors and unhandled rejections. */
export function installFailureHook(name, { shotsDir: dir = SHOTS } = {}) {
  suite = safe(name);
  shotsDir = dir;
  if (armed) return;
  armed = true;
  const onError = (error) => {
    void (async () => {
      try {
        await captureFailure(error);
      } catch (e) {
        console.error(formatReason(error));
        console.error(`failure: capture itself failed: ${formatReason(e)}`);
      } finally {
        process.exit(1);
      }
    })();
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);
}
