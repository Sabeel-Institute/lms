/**
 * THE LMS'S HELP FILMS, as `sabeel-ci films` reads them (ci-tools.json
 * `films.module`; ci-tools' README, "Help films"). The catalogue is the shared
 * package's `HELP_VIDEOS`, which More → Help lists; the scripts are in
 * `tutorials.mjs`. ci-tools records, narrates and publishes them (to the
 * media bucket, under `help/`); what is the LMS's own is here.
 *
 * Filmed against the emulator suite (`npm run emulators`) and a dev server
 * for it on the `web` port, never an export (see "The help films" in
 * docs/DEV-TOOLING.md):
 *   cd app && EXPO_PUBLIC_USE_EMULATORS=1 npx expo start --web --port "$(npx sabeel-ci ports web)"
 * Every film starts from a freshly seeded guide world (`seed-guide.mjs`), so
 * what one film changes, a register submitted or an assignment posted, is not
 * in the next.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { config } from '@sabeel-institute/ci-tools/lib/config.mjs';
import { emulatorProject, ports } from '@sabeel-institute/ci-tools/lib/ports.mjs';
import { HELP_VARIANTS, HELP_VIDEOS, helpFilmFile, helpVariantsFor } from '@sabeel/shared';
import { backButton } from '../lib/seed-world.mjs';
import { TUTORIALS } from './tutorials.mjs';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const SETTINGS = config(REPO);
const PORTS = ports(SETTINGS);
const PROJECT = emulatorProject(SETTINGS);
const WEB = `http://127.0.0.1:${PORTS.web}/`;

/**
 * Films only the DEV SERVER, against the emulators. A production export
 * reports to the live Sentry project and draws no staff sign-in here, and a
 * development export reloads the page under the first formatting editor.
 * Metro answers `/status`; the emulator's staff sign-in is drawn only by a
 * development build pointed at the emulators.
 */
async function assertDevServer() {
  const status = await fetch(new URL('status', WEB)).then((r) => r.text(), () => '');
  const { chromium } = createRequire(import.meta.url)('playwright');
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const page = await browser.newPage();
    await page.goto(WEB, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const emulators = await page.getByTestId('dev-signin-first-admin').filter({ visible: true }).first()
      .waitFor({ timeout: 60000 }).then(() => true, () => false);
    if (status !== 'packager-status:running' || !emulators) {
      throw new Error(`${WEB} is not the dev server against the emulators; see "The help films" in docs/DEV-TOOLING.md`);
    }
  } finally {
    await browser.close();
  }
}

/**
 * A fresh guide world: empty emulators, then the guide seed. Tried twice: the
 * auth triggers of the world just emptied can still be running when the seed
 * starts, and the seed then meets an account half gone.
 */
async function reseed() {
  const fs = `http://127.0.0.1:${PORTS.firestore}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`;
  const auth = `http://127.0.0.1:${PORTS.auth}/emulator/v1/projects/${PROJECT}/accounts`;
  for (let attempt = 1; ; attempt++) {
    for (const url of [fs, auth]) {
      const r = await fetch(url, { method: 'DELETE' });
      if (!r.ok) throw new Error(`could not empty ${url}: ${r.status}`);
    }
    await new Promise((r) => setTimeout(r, 1500));
    try {
      execFileSync('node', ['scripts/seed-guide.mjs'], { cwd: REPO, stdio: 'pipe' });
      return {};
    } catch (e) {
      const why = `${e.stderr ?? ''}`.trim().split('\n').slice(-3).join(' | ');
      if (attempt >= 2) throw new Error(`the guide seed failed twice: ${why}`);
      console.log(`(seed failed, once: ${why.slice(0, 160)})`);
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

/** The tab a signed-in film starts on, or the sign-in screen. */
const homeOf = (as) => (as === 'student' ? 'tab-todo' : as ? 'tab-today' : 'signin-email');

export default {
  catalogue: HELP_VIDEOS,
  variants: HELP_VARIANTS,
  variantsFor(id) {
    const film = HELP_VIDEOS.find((v) => v.id === id);
    if (!film) throw new Error(`no help film called ${id}`);
    return helpVariantsFor(film);
  },
  fileName: helpFilmFile,
  films: TUTORIALS,
  // The browser's own answer, as on a new phone: the app offers to turn
  // notifications on, and the sign-in film shows it.
  permission: 'default',

  async stack() {
    await assertDevServer();
    return { web: WEB, stop: async () => {} };
  },

  world: reseed,

  /** Signed in as the film needs, on a page of its own whose video is discarded. */
  async signIn(context, as, web) {
    const page = await context.newPage();
    await page.goto(web, { waitUntil: 'domcontentloaded' });
    if (as === 'student') {
      await page.getByTestId('signin-email').filter({ visible: true }).first().fill('fatima.ahmed@example.com');
      await page.getByTestId('signin-password').filter({ visible: true }).first().fill('HikamStudent1');
      await page.getByTestId('signin-student').filter({ visible: true }).first().click();
    } else {
      // The dev row is moved off screen in every page of the context: pressed
      // where it is, as the browser suites press it.
      await page.getByTestId('dev-signin-first-admin').first().evaluate((e) => e.click());
    }
    await page.getByTestId(homeOf(as)).filter({ visible: true }).first().waitFor({ timeout: 30000 });
    // The push nudge is a one-time question for each account on each device;
    // answered here, it is not in the film. It is the sign-in film's to show.
    const notNow = page.getByText('Not now', { exact: true }).filter({ visible: true }).first();
    await notNow.waitFor({ timeout: 8000 }).then(() => notNow.click(), () => {});
    await page.close();
  },

  ready: (page, film) => page.getByTestId(homeOf(film.as)).filter({ visible: true }).first(),

  /** The LMS's moves, by testID, for a script's `do(t)` and `open(t)`. */
  helpers: (page, variant, _world, base) => {
    const visible = (loc) => loc.filter({ visible: true }).first();
    const byId = (id) => visible(page.getByTestId(id));
    const byPrefix = (prefix) => visible(page.locator(`[data-testid^="${prefix}"]`));
    const typed = (text) => page.keyboard.type(text, { delay: 45 });
    const t = {
      waitFor: (id, timeout = 20000) => byId(id).waitFor({ timeout }),
      waitTitle: (title) =>
        visible(page.getByTestId('screen-title').filter({ hasText: new RegExp(`^${title}$`) })).waitFor({ timeout: 25000 }),
      tap: (id) => base.tap(byId(id)),
      tapFirst: (prefix) => base.tap(byPrefix(prefix)),
      tapText: (text) => base.tap(base.text(text)),
      tapIfShown: (id) => base.tapIfShown(byId(id)),
      highlight: (id) => base.highlight(byId(id)),
      /** Outline what has no id of its own, by its words: a confirmation, say. */
      highlightText: (text) => base.highlight(base.text(text, false)),
      /** Until the element shows this text: the result of an action, not its start. */
      waitText: (id, text, timeout = 20000) => byId(id).getByText(text, { exact: true }).waitFor({ timeout }),
      /** Until the control can be used: the player, for one, once its file is ready. */
      waitEnabled: (id, timeout = 30000) =>
        visible(page.locator(`[data-testid="${id}"]:not([aria-disabled="true"])`)).waitFor({ timeout }),
      type: (id, text) => base.type(byId(id), text),
      typeFirst: (prefix, text) => base.type(byPrefix(prefix), text),
      replace: (id, text) => base.replace(byId(id), text),
      // Adds to what a field already holds: the caret goes after it, and a
      // space keeps the two apart.
      append: async (id, text) => {
        await base.tap(byId(id));
        await page.keyboard.press('Control+End');
        await typed(` ${text}`);
      },
      /** An option of a <select>, by its value. */
      select: async (id, value) => {
        const loc = byId(id);
        await base.scrollTo(loc);
        if (variant !== 'phone') await loc.hover();
        await loc.selectOption(value);
        await base.wait(600);
      },
      scrollTo: (id) => base.scrollTo(byId(id)),
      // On a phone the paperclip asks where from (choose files, or take a
      // photo); on a computer it opens the file chooser itself.
      attach: async (addId, sheetOption, files) => {
        const chooser = page.waitForEvent('filechooser', { timeout: 15000 });
        await base.tap(byId(addId));
        if (await byId(sheetOption).isVisible().catch(() => false)) await base.tap(byId(sheetOption));
        await (await chooser).setFiles(files);
        await base.wait(1500);
      },
      chooseFiles: (id, files) => base.chooseFile(byId(id), files),
      closeSheet: () => base.tap(visible(page.getByTestId('sheet-panel').getByRole('button', { name: 'Close' }))),
      goBack: async () => {
        await base.tap(visible(backButton(page)));
        await base.wait(500);
      },
      openCourse: async (name) => {
        await t.tap('tab-courses');
        await t.tap('cohort-open-Autumn 2026');
        await t.tapFirst(`course-open-${name}`);
      },
      openCourseNav: async (navId) => {
        await t.openCourse('Hikam Foundations');
        await t.tap(navId);
      },
      openSession: async (title) => {
        await t.openCourseNav('nav-sessions');
        await t.tap(`session-open-${title}`);
      },
    };
    return t;
  },

  hide: ['[data-testid="dev-sign-in"]', '[data-testid="more-tokens"]'],
  // "v0.9.0 · dev" on the sign-in screen and at the foot of More.
  buildStamp: /(^|· )v\d+\.\d+\.\d+ · [0-9a-f]+\+?$/,
};
