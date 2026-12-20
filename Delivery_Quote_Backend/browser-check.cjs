'use strict';
const { chromium } = require('./node_modules/xn-tools/node_modules/playwright-core');
const assert = require('node:assert/strict');

module.exports = async (http, input) => {
  const browser = await chromium.launch({
    executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true,
  });
  try {
    for (const width of [390, 1366]) {
      const page = await browser.newPage({ viewport: { width, height: 850 } });
      const errors = [];
      page.on('pageerror', (e) => {
        errors.push(e.message);
        console.log(e.message);
      });
      await page.route('**/*', async (r) => {
        const url = new URL(r.request().url());
        if (url.origin === 'http://localhost:3000') {
          const file = url.pathname.slice(1);
          if (
            [
              'runtime.js',
              'index.html',
              'admin-vehicles.html',
              'payment-success.html',
              'logo2026.png',
            ].includes(file)
          )
            return r.fulfill({ path: '../Delivery_Quote_Frontend/' + file });
        }
        if (url.origin === 'http://127.0.0.1:10000') {
          const req = r.request();
          const res = await http('http://127.0.0.1:10000' + url.pathname + url.search, {
            method: req.method(),
            headers: {
              'Content-Type': 'application/json',
              Authorization: req.headers().authorization || '',
            },
            body: req.postData() || undefined,
          });
          return r.fulfill({
            status: res.status,
            headers: {
              'access-control-allow-origin': '*',
              'access-control-allow-headers': '*',
              'content-type': 'application/json',
            },
            body: await res.text(),
          });
        }
        return r.abort();
      });
      await page.goto('http://localhost:3000/index.html');
      await page.evaluate(async () => {
        document.querySelector('#stopAddr1').value = 'Tampa';
        document.querySelector('#stopAddr2').value = 'outside';
        document.querySelector('#loadUnload1').value = 'customer';
        document.querySelector('#loadUnload2').value = 'customer';
        await goToNextStep(1);
      });
      assert.match(
        await page.locator('#formMessage').textContent(),
        /delivery address is outside our service area.*stop 2/,
      );
      await page.evaluate(async (d) => {
        const set = (s, x) => {
          document.querySelector(s).value = x;
        };
        set('#stopAddr1', 'Tampa');
        set('#stopAddr2', 'Brandon');
        set('#loadUnload1', 'customer');
        set('#loadUnload2', 'customer');
        await goToNextStep(1);
        for (const key of ['qty', 'weight', 'length', 'width', 'height', 'desc'])
          set('.pkg-' + key, d.packagesData[0][key]);
        await goToNextStep(2);
        for (const key of ['pickupDate', 'pickupTime', 'deliveryDate', 'deliveryTime'])
          set('#' + key, d.serviceDetails[key]);
        await goToNextStep(3);
        set('#contactName', 'Test');
        set('#contactEmail', 'test@example.com');
      }, input);
      await page.evaluate(() => calculateQuote());
      const result = await page.locator('#quoteResult').textContent();
      console.log(width, result, await page.locator('#formMessage').textContent());
      assert.match(result, /75\.00/);
      assert.equal(await page.locator('#bookNowBtn').isVisible(), true);
      assert.equal(await page.locator('option[value=box_truck]').isDisabled(), true);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.evaluate(() =>
        document.querySelector('.pkg-width').dispatchEvent(new Event('input', { bubbles: true })),
      );
      assert.equal(await page.locator('#bookNowBtn').isVisible(), false);
      await page.evaluate(() => {
        addPackage();
        addAddress();
      });
      assert.equal(await page.locator('.orientation').count(), 2);
      assert.equal(await page.locator('.stop-addr').count(), 3);
      await page.goto('http://localhost:3000/admin-vehicles.html');
      await page.fill('#adminKey', 'test');
      await page.click('button[type=submit]');
      await page.waitForSelector('#rates input', { timeout: 3000 });
      assert.equal(await page.locator('#rates fieldset').count(), 5);
      await page.fill('#blockStart', '08:00');
      await page.fill('#blockEnd', '10:00');
      await page.click('#addBlock');
      assert.equal(await page.locator('#blocks li').count(), 1);
      await page.click('#blocks button');
      assert.equal(await page.locator('#blocks li').count(), 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('Browser checks passed');
  } finally {
    await browser.close();
  }
};
