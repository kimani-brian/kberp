// Browser smoke test for the F1 demo script. Drives the running stack with a
// real Chrome: sign in, open all five apps, exercise search/kanban, create a
// partner, create and confirm a quotation, and check for JS/console errors.
//
//   KB_BASE_URL=http://localhost:8069 npm run smoke
//
// CHROME_PATH overrides the browser binary when it is not in the usual place.
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';

const BASE = process.env.KB_BASE_URL || 'http://localhost:8069';
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(
  (path) => path && existsSync(path)
);
if (!CHROME) {
  console.error('No Chrome/Chromium found. Set CHROME_PATH to the browser binary.');
  process.exit(2);
}

const LOGIN = process.env.KB_ADMIN_LOGIN || 'admin';
const PASSWORD = process.env.KB_ADMIN_PASSWORD || 'admin';
const stamp = Date.now().toString(36);
let contactName = '';
let productName = '';
const results = [];
const errors = [];

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
page.setDefaultTimeout(15000);
page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('requestfailed', (r) => errors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText}`));

async function step(name, fn) {
  try { results.push({ name, status: 'PASS', detail: await fn() }); }
  catch (e) { results.push({ name, status: 'FAIL', detail: e.message }); }
}
const text = (sel) => page.$eval(sel, (e) => e.textContent.trim());
const href = (sel) => page.$eval(sel, (e) => e.getAttribute('href'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function mainText() {
  return (await page.$eval('#main-content', (e) => e.innerText)).trim();
}
async function goto(path) {
  const response = await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle2' });
  if (response.status() !== 200) throw new Error(`${path} returned ${response.status()}`);
}

// Action ids are assigned by XML metadata order, not by a fixed contract.
// Resolve them from the menubar so the smoke works on a clean database as well
// as on the demo database.
async function menuHref(appKey, label) {
  await goto(`/apps/${appKey}`);
  const href = await page.evaluate((wanted) => {
    const links = [...document.querySelectorAll('header.topbar .menubar a[href]')];
    const link = links.find((a) => a.textContent.trim() === wanted)
      || links.find((a) => a.textContent.includes(wanted));
    return link ? link.getAttribute('href') : null;
  }, label);
  if (!href) throw new Error(`no ${label} menu in ${appKey}`);
  return href;
}

async function menuAction(appKey, label) {
  return new URL(await menuHref(appKey, label), BASE).pathname;
}

try {
  await step('login page renders', async () => {
    await goto('/web/login');
    return text('h1');
  });

  await step('sign in', async () => {
    await page.type('input[name="login"]', LOGIN);
    await page.type('input[name="password"]', PASSWORD);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('button[type="submit"]')]);
    if (!page.url().endsWith('/apps')) throw new Error(`landed on ${page.url()}`);
    return page.url();
  });

  await step('build stamp matches running image', async () => {
    const ready = await fetch(`${BASE}/readyz`).then((r) => r.json());
    const stampText = await text('.build-stamp');
    if (stampText !== ready.build_id) {
      throw new Error(`UI shows ${stampText}, container is ${ready.build_id} — rebuild with make deploy`);
    }
    return stampText;
  });

  await step('create test product via UI', async () => {
    productName = `Smoke Product ${stamp}`;
    await goto(`${await menuAction('sales', 'Products')}/new`);
    await page.waitForSelector('form.record-form input[name="name"]');
    await page.type('input[name="name"]', productName);
    await page.type('input[name="list_price"]', '100');
    await page.type('input[name="standard_price"]', '60');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('form.record-form button[type="submit"]')]);
    const title = await text('h1');
    if (!title.includes(productName)) throw new Error(`h1 is ${JSON.stringify(title)}`);
    return title;
  });

  await step('create test contact via UI', async () => {
    contactName = `Browser Check ${stamp}`;
    await goto(`${await menuAction('contacts', 'Contacts')}/new`);
    await page.waitForSelector('form.record-form input[type="text"]');
    const fieldStyle = await page.$eval('form.record-form input[type="text"]', (el) => {
      const s = getComputedStyle(el);
      return { top: s.borderTopWidth, bottom: s.borderBottomWidth, radius: s.borderTopLeftRadius };
    });
    if (fieldStyle.top !== '0px' || fieldStyle.bottom !== '1px' || fieldStyle.radius !== '0px') {
      throw new Error(`form field is not an Odoo-style line: ${JSON.stringify(fieldStyle)}`);
    }
    await page.type('form.record-form input[type="text"]', contactName);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('form.record-form button[type="submit"]')]);
    const title = await text('h1');
    if (!title.includes(contactName)) throw new Error(`h1 is ${JSON.stringify(title)}`);
    await page.waitForSelector('aside.chatter-side .chatter');
    const rail = await page.evaluate(() => {
      const panel = document.querySelector('aside.chatter-side');
      const rect = panel.getBoundingClientRect();
      return { x: rect.x, width: rect.width };
    });
    if (rail.width < 350 || rail.x < 600) throw new Error(`chatter rail is too narrow or not on the right: ${JSON.stringify(rail)}`);
    return `${title} (chatter rail at x=${rail.x})`;
  });

  for (const key of ['contacts', 'sales', 'accounting', 'purchase', 'inventory']) {
    await step(`open ${key} on its first menu`, async () => {
      await goto(`/apps/${key}`);
      const landed = new URL(page.url()).pathname;
      if (!landed.includes('/action/')) throw new Error(`app did not open a menu: ${landed}`);
      await page.waitForSelector('#main-content h1');
      const body = await mainText();
      if (!body) throw new Error('blank screen');
      if (/at a glance|Available screens/.test(body)) throw new Error('dashboard still shown');
      return `${landed}: ${body.split('\n')[0]}`;
    });

    await step(`open another ${key} menu`, async () => {
      await goto(`/apps/${key}`);
      const target = await page.evaluate(() => {
        const current = location.pathname + location.search;
        const anchors = [...document.querySelectorAll('header.topbar .menubar a[href]')];
        const usable = (a) => {
          const h = a.getAttribute('href') || '';
          return h.includes('/action/') && h !== current;
        };
        const direct = anchors.find(usable);
        if (direct) return direct.getAttribute('href');
        for (const menu of document.querySelectorAll('header.topbar .menubar .menu')) {
          const candidate = [...menu.querySelectorAll('.menu-panel a[href]')].find(usable);
          if (candidate) return candidate.getAttribute('href');
        }
        return null;
      });
      if (!target) throw new Error('no second action menu');
      await page.evaluate((h) => {
        const link = [...document.querySelectorAll('header.topbar .menubar a[href]')].find(
          (e) => e.getAttribute('href') === h
        );
        link.click();
      }, target);
      await page.waitForFunction((h) => location.pathname + location.search === h, {}, target);
      await sleep(300);
      const body = await mainText();
      if (!body || body.includes('Access denied')) throw new Error('menu did not render');
      return `${target}: ${body.split('\n')[0]}`;
    });
  }

  await step('contacts search', async () => {
    await goto(await menuAction('contacts', 'Contacts'));
    await page.waitForSelector('input[name="q"]');
    await page.type('input[name="q"]', contactName);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('form.searchbar button[type="submit"]')]);
    if (!decodeURIComponent(page.url().replace(/\+/g, ' ')).includes(contactName)) throw new Error(`unexpected url ${page.url()}`);
    const body = await mainText();
    if (!body.includes(contactName)) throw new Error('search did not return the new contact');
    return `found ${contactName}`;
  });

  await step('contacts kanban toggle', async () => {
    const target = await page.$eval('a[href*="view=kanban"]', (e) => e.getAttribute('href'));
    await page.evaluate(() => document.querySelector('a[href*="view=kanban"]').click());
    await page.waitForFunction((h) => location.pathname + location.search === h, {}, target);
    await sleep(300);
    if (!(await mainText())) throw new Error('blank kanban');
    return target;
  });

  let quotationUrl = '';
  let quotationNumber = '';
  await step('create quotation via UI', async () => {
    const quotationAction = await menuAction('sales', 'Quotations');
    await goto(`${quotationAction}/new`);
    await page.waitForSelector('form.record-form');
    const partner = await page.evaluate((name) => {
      const select = document.querySelector('select[name="partner_id"]');
      const option = [...select.options].find((o) => o.textContent.includes(name));
      return option ? option.value : '';
    }, contactName);
    if (!partner) throw new Error(`partner ${contactName} not selectable`);
    await page.select('select[name="partner_id"]', partner);
    const product = await page.evaluate((name) => {
      const select = document.querySelector('select[name="order_line[new-0][product_id]"]');
      const option = [...select.options].find((o) => o.textContent.includes(name));
      return option ? option.value : '';
    }, productName);
    if (!product) throw new Error(`product ${productName} not selectable`);
    await page.select('select[name="order_line[new-0][product_id]"]', product);
    await page.type('input[name="order_line\\[new-0\\]\\[name\\]"]', 'Browser smoke line');
    await page.type('input[name="order_line\\[new-0\\]\\[qty\\]"]', '2');
    await page.type('input[name="order_line\\[new-0\\]\\[price_unit\\]"]', '100');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('form.record-form button[type="submit"]')]);
    quotationUrl = new URL(page.url()).pathname;
    quotationNumber = await text('h1');
    if (!quotationUrl.startsWith(`${quotationAction}/`)) throw new Error(`unexpected url ${quotationUrl}`);
    return `${quotationUrl} (${quotationNumber})`;
  });

  await step('confirm quotation with object button', async () => {
    await goto(quotationUrl);
    const clicked = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Confirm');
      if (!button) return false;
      button.click();
      return true;
    });
    if (!clicked) throw new Error('Confirm button not rendered');
    await page.waitForFunction(
      () => ![...document.querySelectorAll('button')].some((e) => e.textContent.trim() === 'Confirm'),
      { timeout: 10000 }
    );
    return 'state changed to Sales Order';
  });

  await step('create invoice from confirmed order', async () => {
    await goto(quotationUrl);
    const clicked = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Create Invoice');
      if (!button) return false;
      button.click();
      return true;
    });
    if (!clicked) throw new Error('Create Invoice button not rendered');
    // The RPC keeps us on the order; the next step verifies the invoice exists
    // by searching for it in Accounting.
    await sleep(600);
    return 'Create Invoice clicked';
  });

  await step('post the generated invoice', async () => {
    const invoiceAction = await menuAction('accounting', 'Invoices');
    await goto(invoiceAction);
    await page.waitForSelector('input[name="q"]');
    await page.type('input[name="q"]', quotationNumber);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('form.searchbar button[type="submit"]')]);
    await page.waitForSelector('.data-table tbody tr a', { visible: true });
    await sleep(300);
    await page.evaluate(() => {
      const link = [...document.querySelectorAll('.data-table tbody tr a')].find(
        (e) => e.getClientRects().length > 0
      );
      if (!link) throw new Error('no visible invoice row');
      link.click();
    });
    await page.waitForFunction(
      (prefix) => location.pathname.startsWith(prefix),
      {},
      `${invoiceAction}/`
    );
    await page.waitForSelector('form.record-form');
    const clicked = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Post');
      if (!button) return false;
      button.click();
      return true;
    });
    if (!clicked) throw new Error('Post button not rendered');
    await page.waitForFunction(
      () => ![...document.querySelectorAll('button')].some((e) => e.textContent.trim() === 'Post'),
      { timeout: 10000 }
    );
    return `${quotationNumber} posted`;
  });

  await step('app switcher', async () => {
    await page.click('#app-switcher-btn');
    await sleep(150);
    if ((await page.$eval('#app-switcher-btn', (e) => e.getAttribute('aria-expanded'))) !== 'true') {
      throw new Error('switcher did not open');
    }
    await page.click('#app-switcher-btn');
    return 'opens and closes';
  });
} finally {
  await browser.close();
}

console.log(JSON.stringify({ base: BASE, results, errors }, null, 2));
if (results.some((r) => r.status === 'FAIL') || errors.length) process.exitCode = 1;
