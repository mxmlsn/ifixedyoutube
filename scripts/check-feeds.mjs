// Live check of the unpacked extension on real YouTube, signed out.
// YouTube shows guests no home or subscriptions feed, so real video cards from a
// public channel are put into those pages' data; YouTube's own components render them.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const extension = fileURLToPath(new URL('../', import.meta.url));
const shots = process.env.SCREENSHOT_DIR;
const DATA = /(var ytInitialData = )(\{.*?\})(;<\/script>)/s;
const readData = html => {
  const match = html.match(DATA);
  assert.ok(match, 'ytInitialData not found: YouTube changed its page data, or served a consent/bot page');
  return JSON.parse(match[2]);
};
const writeData = (html, data) =>
  html.replace(DATA, (_, a, b, c) => a + JSON.stringify(data).replaceAll('<', '\\u003c') + c);
const findGrid = node => {
  if (!node || typeof node !== 'object') return null;
  if (node.richGridRenderer) return node.richGridRenderer;
  for (const value of Object.values(node)) {
    const found = findGrid(value);
    if (found) return found;
  }
  return null;
};

const profile = await mkdtemp(join(tmpdir(), 'ifixedyoutube-'));
if (shots) await mkdir(shots, { recursive: true });
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, locale: 'en-US', serviceWorkers: 'block',
  viewport: { width: 1440, height: 900 },
  args: ['--mute-audio', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
});

let failed = 0;
const check = async (name, run) => {
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  try {
    await run(page);
    console.log(`PASS live: ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL live: ${name}\n  ${error.message}`);
  } finally {
    if (shots) await page.screenshot({ path: join(shots, `${name.split(':')[0]}.png`) }).catch(e => console.error(e.message));
    await page.close();
  }
};
const visibleCards = page => page.evaluate(() =>
  [...document.querySelectorAll('ytd-rich-grid-renderer > #contents > *')]
    .map(e => ({ rect: e.getBoundingClientRect(), tag: e.tagName, href: e.querySelector('a[href^="/watch"]')?.getAttribute('href') }))
    .filter(({ rect }) => rect.width > 0 && rect.height > 0)
    .map(({ rect, tag, href }) => ({ tag, href, x: Math.round(rect.x), right: Math.round(rect.right), y: Math.round(rect.y) })));
const assertGrid = (cards, columns) => {
  const rows = Map.groupBy(cards, card => card.y);
  const first = [...rows.values()][0].map(card => card.x);
  assert.equal(first.length, columns, `expected ${columns} columns: ${JSON.stringify(cards.slice(0, 6))}`);
  for (const row of rows.values()) assert.deepEqual(row.map(card => card.x), first.slice(0, row.length), 'rows are misaligned');
  assert.ok(cards.every(card => card.x >= 0 && card.right <= 1440), 'cards leave the viewport');
};

try {
  const start = context.pages()[0];
  await start.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded' });
  const reject = start.getByRole('button', { name: /reject (all|the use)/i }).first();
  // The consent dialog is shown only in some regions.
  if (await reject.waitFor({ timeout: 8000 }).then(() => true, () => false)) {
    await reject.click();
    await reject.waitFor({ state: 'hidden' });
  }
  const channel = await start.evaluate(async () => (await fetch('/@mkbhd/videos')).text());
  const videos = findGrid(readData(channel)).contents.filter(item => item.richItemRenderer).slice(0, 12);
  assert.equal(videos.length, 12, 'the public channel returned too few videos');
  const mix = JSON.parse(JSON.stringify(videos[0]).replaceAll(/"\/watch\?v=([\w-]+)[^"]*"/g, '"/watch?v=$1&list=RD$1&start_radio=1"'));
  const watched = structuredClone(videos);
  watched[0].richItemRenderer.content.lockupViewModel.contentImage.thumbnailViewModel.overlays
    .find(overlay => overlay.thumbnailBottomOverlayViewModel).thumbnailBottomOverlayViewModel.progressBar =
      { thumbnailOverlayProgressBarViewModel: { startPercent: 100 } };

  const serve = (page, url, change) => page.route(url, async route => {
    if (route.request().resourceType() !== 'document') return route.continue();
    let response;
    let html;
    // YouTube now and then answers with a page that has no embedded data.
    for (let attempt = 0; attempt < 3 && !DATA.test(html ?? ''); attempt += 1) {
      response = await route.fetch();
      html = await response.text();
    }
    if (!DATA.test(html)) {
      console.error(`${url}: no ytInitialData, HTTP ${response.status()}, ${html.length} characters: ${html.slice(0, 200)}`);
      return route.abort();
    }
    const data = readData(html);
    change(data);
    await route.fulfill({ response, body: writeData(html, data) });
  });

  await Promise.all([
    check('home: Show recommendations reveals only ordinary videos', async page => {
      await serve(page, 'https://www.youtube.com/', data => {
        const grid = findGrid(data);
        grid.contents = [...grid.contents.filter(item => item.richSectionRenderer), mix, ...videos];
      });
      await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded' });
      const button = page.locator('.yt-focus-home__recommendations-button');
      await button.waitFor();
      await page.waitForTimeout(1500);
      assert.equal((await visibleCards(page)).length, 0, 'recommendations are visible before the click');
      await button.click();
      await page.locator('ytd-rich-item-renderer').nth(12).waitFor({ state: 'attached' });
      await page.locator('ytd-rich-item-renderer:visible').first().waitFor();
      await page.waitForTimeout(1000);
      const cards = await visibleCards(page);
      assert.equal(cards.length, 12, `expected 12 videos: ${JSON.stringify(cards)}`);
      assert.ok(cards.every(card => card.tag === 'YTD-RICH-ITEM-RENDERER' && !card.href.includes('start_radio')));
      assertGrid(cards, 3);
      const controls = await button.boundingBox();
      assert.ok(cards[0].y > controls.y + controls.height, 'the feed overlaps the home controls');
      if (shots) await page.screenshot({ path: join(shots, 'home-open.png') });
      await button.click();
      assert.equal((await visibleCards(page)).length, 0, 'recommendations stay visible after hiding');
    }),
    check('subscriptions: four columns, watched videos and preview button', async page => {
      await serve(page, 'https://www.youtube.com/feed/subscriptions', data => {
        data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content =
          { richGridRenderer: { contents: watched, targetId: 'browse-feedFEsubscriptions' } };
      });
      await page.goto('https://www.youtube.com/feed/subscriptions', { waitUntil: 'domcontentloaded' });
      await page.locator('ytd-rich-item-renderer').nth(11).waitFor();
      await page.waitForTimeout(1000);
      assertGrid(await visibleCards(page), 4);
      assert.equal(await page.locator('[data-yt-focus-fully-watched]').count(), 1, 'watched video is not dimmed');
      const card = page.locator('ytd-rich-item-renderer').nth(1);
      assert.equal(await card.locator('button[aria-label="More actions"], button[aria-label="Action menu"]').count(), 1, 'video menu button not found');
      // Guests get no inline preview on hover, so only the button's presence is checked.
      await page.locator('ytd-video-preview .yt-focus-preview__watch-later').waitFor({ state: 'attached' });
    }),
    check('search: videos stay, Shorts shelves and ads are hidden', async page => {
      await page.goto('https://www.youtube.com/results?search_query=paris+walk', { waitUntil: 'domcontentloaded' });
      await page.locator('ytd-search ytd-video-renderer').nth(4).waitFor();
      for (const selector of ['ytd-search ytd-ad-slot-renderer', 'ytd-search grid-shelf-view-model']) {
        assert.equal(await page.locator(`${selector}:visible`).count(), 0, `${selector} is visible`);
      }
      // YouTube moves the focus once the results are in; suggestions must not cover them.
      await page.waitForTimeout(3000);
      assert.equal(await page.evaluate(() => document.activeElement?.name === 'search_query'), false, 'the search box took the focus');
      assert.equal(await page.locator('[role="listbox"] [role="option"]:visible').count(), 0, 'search suggestions cover the results');
      assert.equal(await page.locator('ytd-masthead #start').evaluate(e => getComputedStyle(e).opacity), '0', 'the hidden menu button is visible');
    }),
    check('watch: description and comments open on demand, no recommendations', async page => {
      await page.goto('https://www.youtube.com/watch?v=0QxKD3d_MsU', { waitUntil: 'domcontentloaded' });
      const button = page.locator('.yt-focus-watch__comments-toggle');
      const rail = page.locator('yt-side-rail-view-model [role="tablist"]');
      await button.or(rail).first().waitFor();
      await page.waitForTimeout(1500);
      // Ads are served at random, so the advertiser's panel is opened by hand.
      await page.evaluate(() => {
        let panel = document.querySelector('[target-id="engagement-panel-ads"]');
        if (!panel) {
          panel = document.createElement('ytd-engagement-panel-section-list-renderer');
          panel.setAttribute('target-id', 'engagement-panel-ads');
        }
        document.querySelector('ytd-watch-flexy #secondary-inner').append(panel);
        panel.setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED');
      });
      assert.equal(await page.locator('[target-id="engagement-panel-ads"]:visible, ytd-watch-flexy #secondary:visible').count(), 0, 'the advertiser panel is visible');
      await page.evaluate(() => document.querySelector('[target-id="engagement-panel-ads"]').setAttribute('visibility', 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN'));
      // YouTube serves some guests a side rail with its own Description and Comments tabs.
      if (await rail.isVisible()) {
        console.log('watch: side rail layout');
        const tabs = rail.locator('[role="tab"]');
        assert.match(await tabs.first().getAttribute('aria-label') ?? '', /^More videos/, 'the first rail tab is not recommendations');
        assert.equal(await tabs.first().isVisible(), false, 'the recommendations tab is visible');
        assert.equal(await page.locator('#related:visible, #comments:visible').count(), 0, 'recommendations or comments are visible');
        for (const [name, panel] of [['Description', 'structured-description'], ['Comments', 'comments-section']]) {
          const tab = rail.getByRole('tab', { name });
          const content = page.locator(`ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-${panel}"]`);
          assert.equal(await content.isVisible(), false, `${name} is open before the click`);
          await tab.click();
          await content.waitFor();
          assert.equal(await page.locator('#related:visible').count(), 0, `recommendations are visible beside ${name}`);
          await tab.click();
          await content.waitFor({ state: 'hidden' });
        }
        return;
      }
      const description = await page.locator('ytd-watch-metadata #description.item').boundingBox();
      const box = await button.boundingBox();
      assert.ok(box.y >= description.y + description.height, `button is beside the description: ${JSON.stringify({ box, description })}`);
      assert.ok(box.height < 60 && box.x + box.width <= 1424, `button is stretched or leaves the page: ${JSON.stringify(box)}`);
      assert.equal(await page.locator('#related:visible, #comments:visible').count(), 0, 'recommendations or comments are visible');
      await button.click();
      await page.locator('ytd-watch-flexy #comments').waitFor();
    })
  ]);
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
