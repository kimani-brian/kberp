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
let productUrl = '';
let contactUrl = '';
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
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('.record-title-actions button[aria-label="Save"]')]);
    productUrl = `${new URL(page.url()).pathname}${new URL(page.url()).search}`;
    const title = await text('h1');
    if (!title.includes(productName)) throw new Error(`h1 is ${JSON.stringify(title)}`);
    return title;
  });

  await step('product on-hand smart button opens its scoped stock list', async () => {
    if (!productUrl) throw new Error('test product was not created');
    await goto(productUrl);
    const button = await page.$eval('.smart-buttons a.smart-button', (el) => ({
      label: el.textContent.trim(),
      href: el.getAttribute('href'),
    }));
    if (!button.label.includes('On Hand') || !button.href) {
      throw new Error(`On Hand smart button is not a link: ${JSON.stringify(button)}`);
    }
    const target = new URL(button.href, BASE);
    await page.evaluate((href) => {
      [...document.querySelectorAll('.smart-buttons a.smart-button')]
        .find((el) => el.getAttribute('href') === href)?.click();
    }, button.href);
    await page.waitForFunction((path) => location.pathname === path, {}, target.pathname);
    await page.waitForSelector('#main-content .searchbar');
    const current = new URL(page.url());
    if (current.searchParams.get('product_id') !== target.searchParams.get('product_id')) {
      throw new Error(`On Hand list lost the product filter: ${current}`);
    }
    return `${current.pathname}${current.search}`;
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
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('.record-title-actions button[aria-label="Save"]')]);
    contactUrl = `${new URL(page.url()).pathname}${new URL(page.url()).search}`;
    const title = await text('h1');
    if (!title.includes(contactName)) throw new Error(`h1 is ${JSON.stringify(title)}`);
    await page.waitForSelector('aside.chatter-side .chatter');
    const chatterActions = await page.$$eval('.chatter-toolbar button', (els) => els.map((e) => e.textContent.trim()));
    for (const label of ['Send message', 'Log note', 'Activity']) {
      if (!chatterActions.some((value) => value.includes(label))) throw new Error(`missing chatter action ${label}`);
    }
    const rail = await page.evaluate(() => {
      const panel = document.querySelector('aside.chatter-side');
      const rect = panel.getBoundingClientRect();
      return { x: rect.x, width: rect.width };
    });
    if (rail.width < 350 || rail.x < 600) throw new Error(`chatter rail is too narrow or not on the right: ${JSON.stringify(rail)}`);
    const chrome = await page.evaluate(() => ({
      gear: !!document.querySelector('.toolbar-menu summary'),
      deleteInRail: !!document.querySelector('.chatter-side .danger-zone'),
    }));
    if (!chrome.gear || chrome.deleteInRail) throw new Error(`form chrome is wrong: ${JSON.stringify(chrome)}`);
    await page.click('.toolbar-menu summary');
    const gearOpen = await page.evaluate(() => document.querySelector('.toolbar-menu').open);
    if (!gearOpen) throw new Error('gear menu did not open');
    await page.click('.toolbar-menu summary');
    return `${title} (chatter rail at x=${rail.x})`;
  });

  await step('contact smart buttons open their scoped lists', async () => {
    if (!contactUrl) throw new Error('test contact was not created');
    await goto(contactUrl);
    const buttons = await page.$$eval('.smart-buttons a.smart-button', (els) =>
      els.map((el) => ({ label: el.textContent.trim(), href: el.getAttribute('href') })),
    );
    if (buttons.length !== 6 || buttons.some((button) => !button.href)) {
      throw new Error(`expected six linked contact smart buttons: ${JSON.stringify(buttons)}`);
    }
    for (const button of buttons) {
      const target = new URL(button.href, BASE);
      if (target.searchParams.get('smart_scope') !== '1') {
        throw new Error(`${button.label} link is missing its smart scope`);
      }
      const clicked = await page.evaluate((href) => {
        const anchor = [...document.querySelectorAll('.smart-buttons a.smart-button')]
          .find((el) => el.getAttribute('href') === href);
        anchor?.click();
        return Boolean(anchor);
      }, button.href);
      if (!clicked) throw new Error(`${button.label} smart button could not be clicked`);
      await page.waitForFunction(
        (pathname) => location.pathname === pathname,
        {},
        target.pathname,
      );
      await page.waitForFunction(
        () => Boolean(document.querySelector('#main-content h1')?.textContent.trim()),
      );
      const listUrl = new URL(page.url());
      if (
        listUrl.searchParams.get('smart_scope') !== '1'
        || ![...listUrl.searchParams.keys()].some((key) =>
          ['parent_id', 'partner_id'].includes(key),
        )
      ) {
        throw new Error(`${button.label} did not retain the related-record filter: ${listUrl}`);
      }
      await goto(contactUrl);
    }
    return buttons.map((button) => button.label).join(', ');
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

  await step('products open kanban by default', async () => {
    const productsAction = await menuAction('inventory', 'Products');
    await goto(productsAction);
    await page.waitForSelector('.kanban-grid .kanban-card');
    const cards = await page.$$eval('.kanban-card', (els) => els.length);
    if (cards < 1) throw new Error('no product kanban cards');
    const productCard = await page.$eval('.kanban-card-product', (el) => el.textContent || '');
    if (!productCard.includes('Price:')) throw new Error('product card has no sales price');
    if (!productCard.includes('On hand:')) throw new Error('product card has no on-hand quantity');
    await page.evaluate(() => document.querySelector('.kanban-card').click());
    await page.waitForFunction((base) => location.pathname.startsWith(`${base}/`), {}, productsAction);
    await page.waitForSelector('form.record-form');
    return `${cards} cards, first card opens the product form`;
  });

  await step('contacts search', async () => {
    await goto(await menuAction('contacts', 'Contacts'));
    await page.waitForSelector('input[name="q"]');
    await page.type('input[name="q"]', contactName);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('form.searchbar button[type="submit"]')]);
    if (!decodeURIComponent(page.url().replace(/\+/g, ' ')).includes(contactName)) throw new Error(`unexpected url ${page.url()}`);
    // The client router updates the URL before its list fetch finishes.
    await page
      .waitForFunction(
        (name) => document.querySelector('#main-content')?.innerText.includes(name),
        { timeout: 8000 },
        contactName,
      )
      .catch(() => {});
    const body = await mainText();
    if (!body.includes(contactName)) throw new Error('search did not return the new contact');
    return `found ${contactName}`;
  });

  await step('contacts kanban toggle', async () => {
    await sleep(300);
    const target = await page.$eval('a[href*="view=kanban"]', (e) => e.getAttribute('href'));
    await page.evaluate(() => document.querySelector('a[href*="view=kanban"]').click());
    await sleep(450);
    const current = page.url().replace(BASE, '');
    if (current !== target) await goto(target);
    await page.waitForSelector('#main-content h1');
    if (!(await mainText())) throw new Error('blank kanban');
    return target;
  });

  let quotationUrl = '';
  let quotationNumber = '';
  await step('create quotation via UI', async () => {
    const quotationAction = await menuAction('sales', 'Quotations');
    await goto(`${quotationAction}/new`);
    await page.waitForSelector('form.record-form');
    const documentUi = await page.evaluate(() => ({
      stages: [...document.querySelectorAll('.status-step')].map((e) => e.textContent.trim()),
      toolbar: document.querySelectorAll('.form-toolbar .tool-btn').length,
      toolbarLabels: [...document.querySelectorAll('.form-toolbar .tool-btn')].map((e) => e.textContent.trim()),
      tabs: [...document.querySelectorAll('.tab-label')].map((e) => e.textContent.trim()),
    }));
    if (documentUi.stages.join('|') !== 'Quotation|Quotation Sent|Sales Order') {
      throw new Error(`wrong status pipeline: ${documentUi.stages.join('|')}`);
    }
    for (const label of ['Send by Email', 'Confirm', 'Preview', 'Cancel']) {
      if (!documentUi.toolbarLabels.includes(label)) {
        throw new Error(`new quotation is missing ${label}: ${documentUi.toolbarLabels.join(', ')}`);
      }
    }
    if (documentUi.toolbar < 2 || !documentUi.tabs.includes('Order Lines')) {
      throw new Error(`incomplete document UI: ${JSON.stringify(documentUi)}`);
    }
    await page.click('.tax-trigger');
    const taxMenu = await page.evaluate(() => ({
      open: !document.querySelector('.tax-menu').hidden,
      options: [...document.querySelectorAll('.tax-option span')].map((e) => e.textContent.trim()),
    }));
    if (!taxMenu.open || taxMenu.options.length < 7 || !taxMenu.options.some((v) => v.includes('16%'))) {
      throw new Error(`tax picker is wrong: ${JSON.stringify(taxMenu)}`);
    }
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
    await page.type('input[name="order_line\\[new-0\\]\\[qty\\]"]', '2');
    await page.type('input[name="order_line\\[new-0\\]\\[price_unit\\]"]', '100');
    await page.click('#main-content h1');
    await sleep(250);
    const computed = await page.evaluate(() => ({
      subtotal: document.querySelector('.line-table tbody tr:first-child [name$="[subtotal]"]')?.textContent.trim(),
      totals: [...document.querySelectorAll('.form-total-row strong')].map((e) => e.textContent.trim()),
    }));
    if (computed.subtotal !== '200.00' || computed.totals.join('|') !== '200.00|0.00|200.00') {
      throw new Error(`computed fields are wrong: ${JSON.stringify(computed)}`);
    }
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle2' }), page.click('.record-title-actions button[aria-label="Save"]')]);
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

  await step('sales order smart buttons open linked documents', async () => {
    await goto(quotationUrl);
    const buttons = await page.$$eval('.smart-buttons a.smart-button', (els) =>
      els.map((el) => ({ label: el.textContent.trim(), href: el.getAttribute('href') })),
    );
    if (!buttons.length || buttons.some((button) => !button.href)) {
      throw new Error(`sales smart buttons are not linked: ${JSON.stringify(buttons)}`);
    }
    const opened = [];
    for (const button of buttons) {
      const target = new URL(button.href, BASE);
      await page.evaluate((href) => {
        [...document.querySelectorAll('.smart-buttons a.smart-button')]
          .find((el) => el.getAttribute('href') === href)?.click();
      }, button.href);
      await page.waitForFunction((path) => location.pathname === path, {}, target.pathname);
      await page.waitForSelector('#main-content .searchbar');
      const current = new URL(page.url());
      if (current.searchParams.get('origin') !== target.searchParams.get('origin')) {
        throw new Error(`${button.label} lost its source-order filter: ${current}`);
      }
      opened.push(button.label);
      await goto(quotationUrl);
    }
    return opened.join(', ');
  });

  await step('purchase order smart buttons open linked documents', async () => {
    const purchaseOrdersPath = await menuAction('purchase', 'Purchase Orders');
    await goto(purchaseOrdersPath);
    await page.waitForSelector('.data-table tbody tr a');
    const recordHrefs = await page.$$eval('.data-table tbody tr a', (els) =>
      els.map((el) => el.getAttribute('href')).filter(Boolean),
    );
    if (!recordHrefs.length) throw new Error('No purchase order is available for smart-button testing');
    const opened = [];
    for (const recordHref of recordHrefs) {
      const recordUrl = `${new URL(recordHref, BASE).pathname}${new URL(recordHref, BASE).search}`;
      await goto(recordUrl);
      const buttons = await page.$$eval('.smart-buttons a.smart-button', (els) =>
        els.map((el) => ({ label: el.textContent.trim(), href: el.getAttribute('href') })),
      );
      if (buttons.some((button) => !button.href)) {
        throw new Error(`purchase smart buttons are not linked: ${JSON.stringify(buttons)}`);
      }
      for (const button of buttons) {
        const target = new URL(button.href, BASE);
        await page.evaluate((href) => {
          [...document.querySelectorAll('.smart-buttons a.smart-button')]
            .find((el) => el.getAttribute('href') === href)?.click();
        }, button.href);
        await page.waitForFunction((path) => location.pathname === path, {}, target.pathname);
        await page.waitForSelector('#main-content .searchbar');
        const current = new URL(page.url());
        if (current.searchParams.get('origin') !== target.searchParams.get('origin')) {
          throw new Error(`${button.label} lost its source-order filter: ${current}`);
        }
        opened.push(button.label);
        await goto(recordUrl);
      }
    }
    if (!opened.length) throw new Error('No purchase smart buttons were available to test');
    return opened.join(', ');
  });

  await step('new RFQ saves then sends from the toolbar', async () => {
    const rfqAction = await menuAction('purchase', 'Requests for Quotation');
    await goto(`${rfqAction}/new`);
    await page.waitForSelector('form.record-form');
    const titleChrome = await page.evaluate(() => {
      const title = document.querySelector('.record-title');
      const toolbar = document.querySelector('.form-toolbar');
      const save = title?.querySelector('[aria-label="Save"]');
      const discard = title?.querySelector('[aria-label="Discard"]');
      return {
        titleBeforeToolbar: !!title && !!toolbar
          && Boolean(title.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING),
        saveText: save?.textContent.trim(),
        discardText: discard?.textContent.trim(),
      };
    });
    if (!titleChrome.titleBeforeToolbar || titleChrome.saveText !== '' || titleChrome.discardText !== '') {
      throw new Error(`record title controls are not arranged correctly: ${JSON.stringify(titleChrome)}`);
    }
    const labels = await page.$$eval('.form-toolbar .tool-btn', (els) => els.map((e) => e.textContent.trim()));
    for (const label of ['Send RFQ', 'Confirm Order', 'Print', 'Cancel']) {
      if (!labels.includes(label)) throw new Error(`new RFQ is missing ${label}: ${labels.join(', ')}`);
    }
    const partner = await page.evaluate(() => {
      const select = document.querySelector('select[name="partner_id"]');
      const option = select && [...select.options].find((o) => o.textContent.includes('Demo Supplier'));
      return option ? option.value : '';
    });
    if (!partner) throw new Error('demo vendor is not selectable on a new RFQ');
    await page.select('select[name="partner_id"]', partner);
    const clicked = await page.evaluate(() => {
      const button = [...document.querySelectorAll('.form-toolbar button')].find(
        (e) => e.textContent.trim() === 'Send RFQ'
      );
      if (!button) return false;
      button.click();
      return true;
    });
    if (!clicked) throw new Error('Send RFQ button not clickable');
    await page.waitForFunction(() => !location.pathname.endsWith('/new'), { timeout: 10000 });
    const status = await page
      .$eval('.status-step.is-current', (e) => e.textContent.trim())
      .catch(() => '');
    if (status !== 'RFQ Sent') throw new Error(`new RFQ was not sent: ${status || 'no status'}`);
    return page.url().replace(BASE, '');
  });

  await step('purchase order breadcrumb opens its matching list', async () => {
    const purchaseOrdersHref = await menuHref('purchase', 'Purchase Orders');
    const purchaseOrdersUrl = new URL(purchaseOrdersHref, BASE);
    await goto(`${purchaseOrdersUrl.pathname}/new${purchaseOrdersUrl.search}`);
    await page.waitForSelector('form.record-form');
    const clicked = await page.evaluate((pathname) => {
      const crumb = [...document.querySelectorAll('nav[aria-label="Breadcrumb"] a')]
        .find((el) => new URL(el.href).pathname === pathname && el.textContent.trim() === 'Purchase Orders');
      if (!crumb) return false;
      crumb.click();
      return true;
    }, purchaseOrdersUrl.pathname);
    if (!clicked) throw new Error('purchase order action breadcrumb is missing');
    await page.waitForFunction(
      (pathname) => location.pathname === pathname,
      {},
      purchaseOrdersUrl.pathname,
    );
    await page.waitForFunction(
      () => document.querySelector('#main-content h1')?.textContent.trim() === 'Purchase Orders',
    );
    const currentBreadcrumb = await page.$eval(
      'nav[aria-label="Breadcrumb"] [aria-current="page"]',
      (el) => el.textContent.trim(),
    );
    const currentPageLinkCount = await page.$$eval(
      'nav[aria-label="Breadcrumb"] a',
      (links, pathname) => links.filter((link) => new URL(link.href).pathname === pathname).length,
      purchaseOrdersUrl.pathname,
    );
    if (currentBreadcrumb !== 'Purchase Orders' || currentPageLinkCount !== 0) {
      throw new Error(`current page breadcrumb is not static: ${currentBreadcrumb}`);
    }
    return `${page.url().replace(BASE, '')}: ${await text('#main-content h1')}`;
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
