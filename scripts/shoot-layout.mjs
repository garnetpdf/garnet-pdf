#!/usr/bin/env node
/**
 * Pictures of the real application at the window sizes of the layout frames, with the frame checks:
 * no row wider than its space, no control off the window, no cut label.
 *
 *   xvfb-run -a node scripts/shoot-layout.mjs <sample.pdf> <out-dir> [state,state] [WxH,WxH] [light,dark]
 *
 * States: start open edit edittext picture pages comment sign protect convert filemenu search panel
 * more-edit more-pages more-comment more-sign more-protect view findbar find-empty tabs.
 * Run `npm run build` first.
 */
/* global document, innerWidth, innerHeight, getComputedStyle, window, HTMLElement -- the parts handed to the app's window run there */
import console from 'node:console';
import process from 'node:process';
import { _electron as electron } from '@playwright/test';
import { mkdir, mkdtemp, copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [sample, out, statesArg, sizesArg, themesArg] = process.argv.slice(2);
if (!sample || !out) {
  console.error('usage: shoot-layout.mjs <sample.pdf> <out-dir> [states] [sizes] [themes]');
  process.exit(2);
}
const ALL = [
  'start',
  'open',
  'edit',
  'edittext',
  'picture',
  'pages',
  'comment',
  'sign',
  'protect',
  'convert',
  'filemenu',
  'search',
  'panel',
  'more-edit',
  'more-pages',
  'more-comment',
  'more-sign',
  'more-protect',
  'view',
  'findbar',
  'find-empty',
  'tabs',
];
const states = statesArg && statesArg !== 'all' ? statesArg.split(',') : ALL;
const sizes = (
  sizesArg && sizesArg !== 'all'
    ? sizesArg.split(',')
    : ['1440x900', '1536x816', '1366x728', '1280x672', '820x600']
).map((s) => s.split('x').map(Number));
const themes = themesArg ? themesArg.split(',') : ['light'];
if (
  states.some((state) => !ALL.includes(state)) ||
  themes.some((theme) => !['light', 'dark'].includes(theme)) ||
  sizes.some(([width, height]) => !(width >= 820 && height >= 600))
) {
  console.error('Unknown state, colour or window size.');
  process.exit(2);
}

await mkdir(out, { recursive: true });
await mkdir('test-results', { recursive: true });
const work = await mkdtemp(resolve('test-results/garnet-shoot-'));
const file = join(work, 'Riverside proposal.pdf');
await copyFile(resolve(sample), file);
const second = join(work, 'Lease 2026.pdf');
await copyFile(resolve(sample), second);
const third = join(work, 'Stage 2027.pdf');
await copyFile(resolve(sample), third);

const app = await electron.launch({
  args: [
    '--no-sandbox',
    '--disable-gpu',
    `--user-data-dir=${join(work, 'profile')}`,
    resolve('out/main/index.js'),
  ],
  env: {
    ...process.env,
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    GARNET_TEST_PLATFORM: process.env.GARNET_TEST_PLATFORM || 'win32',
    // the application as people get it: without the sample extension of a copy run from source
    GARNET_NO_SAMPLE: '1',
  },
  timeout: 45000,
});
const page = await app.firstWindow();
await page.waitForLoadState('domcontentloaded');
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

const size = (w, h) =>
  app.evaluate(
    ({ BrowserWindow }, [w, h]) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setMinimumSize(400, 300);
      win.setContentSize(w, h);
    },
    [w, h],
  );
const settle = (ms = 350) => page.waitForTimeout(ms);
const job = async (name) => {
  const button = page
    .getByRole('group', { name: 'Jobs' })
    .getByRole('button', { name, exact: true });
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
};
const reading = async () => {
  const on = page.locator('.jobs .job[aria-pressed=true]');
  if (await on.count()) await on.click();
  await page.keyboard.press('Escape');
};
const openDoc = async () => {
  if (await page.getByRole('tab').count()) return;
  await app.evaluate(
    ({ dialog }, files) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files });
    },
    [second, file],
  );
  await page.getByRole('button', { name: 'Open a PDF', exact: true }).click();
  await page
    .locator('[data-testid=page-canvas][data-painted=true]')
    .first()
    .waitFor({ timeout: 30000 });
  await page.getByRole('spinbutton', { name: 'Page number' }).fill('4');
  await settle(900);
};
/** Middle of a run of words on the page, in window coordinates. */
const wordsAt = (needle) =>
  page.evaluate((needle) => {
    for (const span of document.querySelectorAll('.text-layer span')) {
      if (!span.textContent.includes(needle)) continue;
      const r = span.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight) continue;
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }
    return null;
  }, needle);

const checks = () =>
  page.evaluate(() => {
    const out = [];
    const vw = innerWidth,
      vh = innerHeight;
    const shown = (e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden';
    };
    // 1. rows whose content is wider than the row (something is cut off)
    for (const e of document.querySelectorAll(
      '.titlebar,.quick-actions,.jobbar,.jobs,.tool-row,.statusbar,.statusbar > div,.side-tabs',
    ))
      if (shown(e) && e.scrollWidth > e.clientWidth + 1)
        out.push(`cut-x ${e.className} ${e.scrollWidth}>${e.clientWidth}`);
    // 2. the start screen content must fit inside its area
    const st = document.querySelector('.start'),
      inn = document.querySelector('.start-inner');
    if (st && inn) {
      const a = st.getBoundingClientRect(),
        b = inn.getBoundingClientRect();
      if (b.top < a.top - 1 || b.bottom > a.bottom + 1 || b.left < 0 || b.right > vw)
        out.push(
          `start-content-outside ${Math.round(b.top)}..${Math.round(b.bottom)} in ${Math.round(a.top)}..${Math.round(a.bottom)}`,
        );
    }
    // 3. no control off the window, none under another row
    const controls = document.querySelectorAll(
      '.quick-button,.file-menu-button,.job,.find-tool,.tool,.tool-unit > *,.panel-picker,.statusbar button,.statusbar select,.statusbar input,.start-tile,.recent-file,.open-primary,.open-second,.document-tab,.selection-bar,.text-edit-bar button,.objects-pill button,.options-toggle,.document-tab.active .icon-button,.side-close',
    );
    for (const e of controls) {
      if (!shown(e)) continue;
      const r = e.getBoundingClientRect();
      // a tab that is not in front may be scrolled out of its strip, which scrolls: only what is in
      // the strip is looked at
      if (e.classList.contains('document-tab') && !e.classList.contains('active')) {
        const strip = e.parentElement.getBoundingClientRect();
        if (r.left < strip.left - 1 || r.right > strip.right + 1) continue;
      }
      if (r.right > vw + 1 || r.left < -1 || r.bottom > vh + 1 || r.top < -1)
        out.push(
          `off-window ${e.className} "${(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 24)}" ${Math.round(r.left)}..${Math.round(r.right)} x ${Math.round(r.top)}..${Math.round(r.bottom)}`,
        );
      // can it be clicked where it is? (the thing on top at its middle must be it, or inside it)
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (
        top &&
        !e.contains(top) &&
        !top.contains(e) &&
        !top.closest('.shell-menu, .dialog-backdrop, .find-panel')
      )
        out.push(
          `covered ${e.className} "${(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 24)}" by ${top.className || top.tagName}`,
        );
      // the whole of it is in sight, not only its middle (a tab that is not in front may be scrolled
      // out of its strip, which scrolls)
      for (let box = e.parentElement; box; box = box.parentElement) {
        const style = getComputedStyle(box);
        if (!/hidden|auto|scroll|clip/.test(style.overflowX + style.overflowY)) continue;
        const b = box.getBoundingClientRect();
        if (
          r.left < b.left - 1 ||
          r.right > b.right + 1 ||
          r.top < b.top - 1 ||
          r.bottom > b.bottom + 1
        )
          out.push(
            `cut by ${String(box.className).split(' ')[0]}: ${e.className} "${(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 24)}"`,
          );
        break;
      }
    }
    // 4. labels must not be cut
    for (const e of document.querySelectorAll(
      '.file-menu-button > span,.job-name,.tool > span,.start-tile b,.panel-picker,.status-button > span,.save-state,.job-hint',
    ))
      if (shown(e) && e.scrollWidth > e.clientWidth + 1)
        out.push(`label-cut "${e.textContent.trim().slice(0, 30)}"`);
    // 5. the Done and Cancel of the text being changed stay in the window and on screen
    const bar = document.querySelector('.text-edit-bar');
    if (bar && shown(bar)) {
      const b = bar.getBoundingClientRect();
      if (b.left < 0 || b.right > vw || b.top < 0 || b.bottom > vh) out.push('edit-bar-off-window');
    }
    // 6. one simple frame, with the same paint under each bar and no tip strip
    const frames = [
      ...document.querySelectorAll(
        '.titlebar,.jobbar,.tool-row,.side-tabs,.sidebar-scroll,.statusbar,.start',
      ),
    ];
    const colour =
      document.documentElement.dataset.theme === 'dark' ? 'rgb(38, 42, 50)' : 'rgb(233, 236, 241)';
    for (const frame of frames) {
      const style = getComputedStyle(frame);
      if (style.backgroundColor !== colour || style.backgroundImage !== 'none')
        out.push(
          `frame paint ${frame.className}: ${style.backgroundColor} / ${style.backgroundImage}`,
        );
    }
    const workspace = document.querySelector('.workspace');
    const withTools = !!document.querySelector('.tool-row');
    if (workspace && workspace.getBoundingClientRect().top > (withTools ? 124 : 82))
      out.push('workspace begins too low');
    if (document.querySelector('[data-testid=tip]')) out.push('tip strip is present');
    return out;
  });

let bad = 0;
const shoot = async (name, w, h, theme) => {
  // A picture of the application at rest: no message of an earlier step still fading, the pointer on
  // nothing, and no button left with the keyboard on it by the steps that set the scene.
  if (name !== 'protect')
    await page
      .locator('.toast')
      .waitFor({ state: 'detached', timeout: 9000 })
      .catch(() => {});
  await page.mouse.move(Math.round(w / 2), 2);
  await page.evaluate(() => {
    const el = document.activeElement;
    if (el instanceof HTMLElement && el.matches('button, input[type=number], select')) el.blur();
  });
  await settle();
  const problems = await checks();
  const tag = `${name}${theme === 'dark' ? '-dark' : ''}-${w}x${h}`;
  await page.screenshot({ path: join(out, `${tag}.png`) });
  if (problems.length) bad++;
  console.log(tag, problems.length ? 'PROBLEMS:\n   ' + problems.join('\n   ') : 'ok');
};

for (const theme of themes) {
  await page.evaluate((theme) => window.garnet.settings.set({ theme }), theme);
  await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
  // the start screen first, at every size: it is only there before a file is open
  if (states.includes('start') && !(await page.getByRole('tab').count()))
    for (const [w, h] of sizes) {
      await size(w, h);
      await settle(500);
      await shoot('start', w, h, theme);
    }
  for (const [w, h] of sizes) {
    await size(w, h);
    await settle(500);
    for (const state of states) {
      try {
        if (state === 'start') continue;
        await openDoc();
        await reading();
        await page.getByRole('combobox', { name: 'Zoom' }).selectOption('fit-width');
        await settle(700);
        if (state === 'open') await shoot('open', w, h, theme);
        if (state === 'edit' || state === 'edittext') {
          await job('Edit');
          await settle(600);
          if (state === 'edittext') {
            const line = page
              .locator('.text-layer span')
              .filter({ hasText: 'Fees are fixed' })
              .first();
            await line.scrollIntoViewIfNeeded({ timeout: 15000 });
            const at = await wordsAt('Fees are fixed');
            if (!at) throw new Error('Could not put the sample text in view');
            await page.mouse.click(at.x + at.w * 0.6, at.y + at.h / 2);
            await page.getByTestId('text-edit-bar').waitFor({ timeout: 15000 });
            await settle(900);
          }
          await shoot(state, w, h, theme);
          if (state === 'edittext')
            await page
              .getByTestId('text-edit-bar')
              .getByRole('button', { name: 'Cancel', exact: true })
              .click();
        }
        if (state === 'picture') {
          await page.getByRole('spinbutton', { name: 'Page number' }).fill('1');
          await settle(900);
          await job('Edit');
          await settle(900);
          const target = page.getByTestId('object-target').first();
          await target.waitFor({ timeout: 15000 });
          const box = await target.boundingBox();
          await page.mouse.click(box.x + box.width / 2, box.y + Math.min(box.height / 2, 160));
          await page.getByTestId('object-pill').waitFor({ timeout: 15000 });
          await settle(700);
          await shoot('picture', w, h, theme);
          await page.keyboard.press('Escape');
          await reading();
          await page.getByRole('spinbutton', { name: 'Page number' }).fill('4');
          await settle(700);
        }
        if (state === 'pages') {
          await job('Pages');
          await settle(900);
          await shoot('pages', w, h, theme);
        }
        if (state === 'comment') {
          await job('Comment');
          await settle(700);
          await shoot('comment', w, h, theme);
        }
        if (state === 'sign') {
          await job('Fill & Sign');
          await settle(700);
          await shoot('sign', w, h, theme);
        }
        if (state === 'protect') {
          await job('Protect');
          await settle(500);
          await page
            .getByRole('toolbar', { name: 'Protect tools' })
            .getByRole('button', { name: 'Black out an area', exact: true })
            .click();
          const at = await wordsAt('£38,500.00');
          if (at) {
            await page.mouse.move(at.x - 3, at.y - 2);
            await page.mouse.down();
            await page.mouse.move(at.x + at.w + 3, at.y + at.h + 2, { steps: 6 });
            await page.mouse.up();
          }
          await settle(900);
          await shoot('protect', w, h, theme);
          await page.keyboard.press('Escape');
          await page.keyboard.press('Control+z');
          await settle(500);
        }
        if (state === 'convert') {
          await job('Convert');
          await settle(500);
          await shoot('convert', w, h, theme);
        }
        if (state === 'filemenu') {
          await page.getByRole('button', { name: 'File', exact: true }).click();
          await page.getByRole('menu', { name: 'File', exact: true }).waitFor();
          await shoot(state, w, h, theme);
          await page.keyboard.press('Escape');
        }
        if (state === 'search') {
          await page.getByRole('button', { name: 'Find a word or a tool', exact: true }).click();
          const dialog = page.getByRole('dialog', { name: 'Find', exact: true });
          await dialog.getByRole('textbox').fill('sign');
          await dialog
            .getByTestId('tool-results')
            .getByText('Signature', { exact: true })
            .waitFor();
          await shoot(state, w, h, theme);
          await page.keyboard.press('Escape');
        }
        if (state === 'panel') {
          const picker = page.locator('.panel-picker');
          await picker.click();
          await page.getByRole('menuitemcheckbox', { name: 'Bookmarks', exact: true }).waitFor();
          await shoot(state, w, h, theme);
          await page.keyboard.press('Escape');
        }
        const moreJobs = {
          'more-edit': 'Edit',
          'more-pages': 'Pages',
          'more-comment': 'Comment',
          'more-sign': 'Fill & Sign',
          'more-protect': 'Protect',
        };
        if (moreJobs[state]) {
          await job(moreJobs[state]);
          await page.getByRole('button', { name: 'More', exact: true }).click();
          await page.getByRole('menu').waitFor();
          await shoot(state, w, h, theme);
          await page.keyboard.press('Escape');
        }
        if (state === 'view') {
          await page.getByRole('button', { name: 'View', exact: true }).click();
          await page.getByRole('menu', { name: 'View', exact: true }).waitFor();
          await shoot(state, w, h, theme);
          await page.keyboard.press('Escape');
        }
        if (state === 'findbar') {
          await page.getByRole('button', { name: 'Find a word or a tool', exact: true }).click();
          const dialog = page.getByRole('dialog', { name: 'Find', exact: true });
          await dialog.getByRole('textbox').fill('stage');
          await dialog.getByTestId('find-in-document').waitFor();
          await dialog.getByTestId('find-in-document').click();
          await page.locator('.findbar').waitFor();
          await page.waitForFunction(() => {
            const current = document.querySelector('[data-testid=search-highlight][data-current=true]');
            const viewer = document.querySelector('.viewer');
            const bar = document.querySelector('.findbar');
            if (!current || !viewer || !bar) return false;
            const index = Number(current.getAttribute('data-hit-index'));
            const count = bar.querySelector('.muted')?.textContent ?? '';
            const m = current.getBoundingClientRect(), v = viewer.getBoundingClientRect(), f = bar.getBoundingClientRect();
            return new RegExp(`^${index + 1} of [1-9]\\d*$`).test(count) &&
              m.top >= v.top && m.bottom <= v.bottom && m.left >= v.left && m.right <= v.right &&
              !(m.left < f.right && m.right > f.left && m.top < f.bottom && m.bottom > f.top);
          });
          await shoot(state, w, h, theme);
          await page.getByRole('button', { name: 'Close find', exact: true }).click();
          await page.getByRole('spinbutton', { name: 'Page number' }).fill('4');
        }
        if (state === 'find-empty') {
          await page.getByRole('button', { name: 'Find a word or a tool', exact: true }).click();
          await page.getByRole('dialog', { name: 'Find', exact: true }).waitFor();
          await shoot(state, w, h, theme);
          await page.keyboard.press('Escape');
        }
        if (state === 'tabs') {
          await app.evaluate(
            ({ dialog }, files) => {
              dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files });
            },
            [third],
          );
          await page.getByRole('button', { name: 'File', exact: true }).click();
          await page
            .getByRole('menu', { name: 'File', exact: true })
            .getByRole('menuitem', { name: 'Open', exact: true })
            .click();
          await page.getByRole('tab', { name: 'Stage 2027.pdf' }).waitFor();
          if ((await page.getByRole('tab').count()) !== 3)
            throw new Error('Expected three open file tabs');
          await settle(500);
          await shoot(state, w, h, theme);
          await page.getByRole('button', { name: 'Close Stage 2027.pdf', exact: true }).click();
          await page.getByRole('tab', { name: 'Riverside proposal.pdf', exact: true }).click();
          await page.getByRole('spinbutton', { name: 'Page number' }).fill('4');
        }
      } catch (error) {
        bad++;
        console.log(`${state}-${w}x${h} FAILED: ${String(error).split('\n')[0]}`);
        await page.screenshot({ path: join(out, `FAILED-${state}-${w}x${h}.png`) }).catch(() => {});
      }
    }
  }
}
if (errors.length)
  console.log('RENDERER ERRORS:\n   ' + [...new Set(errors)].slice(0, 12).join('\n   '));
await page.evaluate(() => window.garnet.window.close()).catch(() => {});
await app.close().catch(() => {});
console.log(bad ? `${bad} picture(s) with problems` : 'all pictures clean');
process.exit(bad || errors.length ? 1 : 0);
