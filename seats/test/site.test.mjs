import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createHandler } from '../src/server.mjs';

const ORIGIN = 'https://gatelane.net';

async function serve() {
  const server = createServer(createHandler({
    config: { publicUrl: ORIGIN, storePath: '/tmp/gatelane-site-none.json' },
    stripe: null,
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    get(path, headers = {}) {
      return new Promise((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({
            status: res.statusCode,
            type: res.headers['content-type'] || '',
            location: res.headers.location || '',
            text: Buffer.concat(chunks).toString('utf8'),
          }));
        });
        req.on('error', reject);
        req.end();
      });
    },
  };
}

test('the homepage states the services and is readable without a script', async () => {
  const app = await serve();
  try {
    const page = await app.get('/');
    assert.equal(page.status, 200);
    assert.match(page.type, /text\/html/);
    assert.match(page.text, /A coding agent you drive from Telegram/);
    assert.match(page.text, /\$200/);
    assert.match(page.text, /\$600/);
    assert.match(page.text, /\$50/);
    assert.match(page.text, /buy\.stripe\.com\/dRm4gB63gebJaMrb436sw02/);
    assert.match(page.text, /buy\.stripe\.com\/aFacN79fsaZx9In8VV6sw03/);
    assert.match(page.text, /buy\.stripe\.com\/6oU00lbnA0kTaMr7RR6sw04/);
    assert.match(page.text, /calendar\.app\.google\/6YbMgQQ2rw7WRaS39/);
    assert.match(page.text, /rel="canonical" href="https:\/\/gatelane\.net\/"/);
    assert.match(page.text, /name="robots" content="index, follow/);
    const jsonLd = page.text.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    const data = JSON.parse(jsonLd[1]);
    assert.equal(data['@context'], 'https://schema.org');
    assert.ok(data['@graph'].some((node) => node['@type'] === 'FAQPage'));
    assert.ok(data['@graph'].some((node) => node['@type'] === 'Offer' && node.price === '200'));
    assert.doesNotMatch(page.text, /<script(?! type="application\/ld\+json")/);
  } finally {
    await app.close();
  }
});

test('robots, the sitemap, and the agent text name the same offers', async () => {
  const app = await serve();
  try {
    const robots = await app.get('/robots.txt');
    assert.match(robots.text, /User-agent: GPTBot/);
    assert.match(robots.text, /User-agent: ClaudeBot/);
    assert.match(robots.text, /User-agent: PerplexityBot/);
    assert.match(robots.text, /Allow: \//);
    assert.match(robots.text, /Disallow: \/webhook/);
    assert.match(robots.text, /Sitemap: https:\/\/gatelane\.net\/sitemap\.xml/);

    const sitemap = await app.get('/sitemap.xml');
    assert.match(sitemap.type, /application\/xml/);
    assert.match(sitemap.text, /https:\/\/gatelane\.net\/</);
    assert.match(sitemap.text, /https:\/\/gatelane\.net\/index\.md/);
    assert.match(sitemap.text, /https:\/\/gatelane\.net\/llms\.txt/);

    const brief = await app.get('/llms.txt');
    assert.match(brief.type, /text\/plain/);
    assert.match(brief.text, /^# Gatelane/);
    assert.match(brief.text, /\$200 per bridge per month/);
    assert.match(brief.text, /\$600 once per bridge/);
    assert.match(brief.text, /\$50 per extra bridge per month/);

    const full = await app.get('/index.md');
    assert.match(full.type, /text\/markdown/);
    assert.match(full.text, /ship it/);
    assert.match(full.text, /Zelo LLC/);

    const negotiated = await app.get('/', { accept: 'text/markdown' });
    assert.match(negotiated.type, /text\/markdown/);
    assert.match(negotiated.text, /# Gatelane/);
  } finally {
    await app.close();
  }
});

test('payment result pages stay out of the index, and unknown paths stay JSON', async () => {
  const app = await serve();
  try {
    const paid = await app.get('/paid');
    assert.match(paid.text, /Payment received/);
    assert.match(paid.text, /noindex/);
    const missing = await app.get('/no-such-page');
    assert.equal(missing.status, 404);
    assert.equal(JSON.parse(missing.text).error, 'not found');
    const home = await app.get('/index.html');
    assert.equal(home.status, 301);
    assert.equal(home.location, 'https://gatelane.net/');

    const terms = await app.get('/terms');
    assert.equal(terms.status, 200);
    assert.match(terms.text, /Zelo LLC/);
    assert.match(terms.text, /business bank account/);
    const privacy = await app.get('/privacy');
    assert.match(privacy.text, /Zelo LLC is the party responsible|Zelo LLC owns Gatelane/);
  } finally {
    await app.close();
  }
});
