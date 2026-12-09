import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Prices live once, here, and the HTML, the sitemap, and the agent text all
// read them. Search engines get the HTML. Answer engines also get /llms.txt.

export const SITE = {
  updated: '2026-12-08',
  name: 'Gatelane',
  seller: 'Zelo LLC',
  owner: 'Gatelane is owned by Zelo LLC.',
  repo: 'https://github.com/sahil311289/gatelane',
  issues: 'https://github.com/sahil311289/gatelane/issues/new',
  calendar: 'https://calendar.app.google/6YbMgQQ2rw7WRaS39',
  definition: 'Gatelane is a free, MIT-licensed bridge from Telegram to the Cline coding agent.',
  bridge: 'A bridge is one Telegram bot, one repository, and one queue.',
};

export const SERVICES = [
  {
    name: 'Run it yourself',
    price: 'Free',
    amount: '0',
    detail: 'MIT license. The first bridge never calls home.',
    href: SITE.repo,
    cta: 'Get the source',
    points: [
      'You run it on your machine, in your repository.',
      'make wizard writes the setup and checks it as you go.',
      'You approve every merge from Telegram.',
    ],
  },
  {
    name: 'Managed bridge',
    price: '$200',
    amount: '200',
    detail: 'per bridge per month. Setup is included.',
    href: 'https://buy.stripe.com/dRm4gB63gebJaMrb436sw02',
    cta: 'Subscribe',
    billing: 'month',
    points: [
      'Zelo LLC runs the bridge on your bot.',
      'Setup, updates, a nightly check, and an answer when a task wedges are included.',
      'The quantity on the link is the number of bridges.',
    ],
  },
  {
    name: 'Setup only',
    price: '$600',
    amount: '600',
    detail: 'once per bridge. You keep running it.',
    href: 'https://buy.stripe.com/aFacN79fsaZx9In8VV6sw03',
    cta: 'Pay once',
    points: [
      'Zelo LLC installs it, wires your tracker, and writes your rules.',
      'You get a runbook and you keep running the bridge.',
      'The quantity on the link is the number of bridges.',
    ],
  },
  {
    name: 'Extra bridge',
    price: '$50',
    amount: '50',
    detail: 'per extra bridge per month. You run it.',
    href: 'https://buy.stripe.com/6oU00lbnA0kTaMr7RR6sw04',
    cta: 'Add a bridge',
    billing: 'month',
    points: [
      'The first bridge on a machine is free.',
      'The quantity on the link is how many extra bridges.',
      'Stopping payment stops new bridges. A bridge already running keeps running.',
    ],
  },
];

const FAQ = [
  ['What is Gatelane?', `${SITE.definition} You send a task from your phone. The agent works on a git branch. A gate runs before the commit. You decide when it merges.`],
  ['What is a bridge?', SITE.bridge],
  ['How much is a managed bridge?', 'A managed bridge is $200 per bridge per month. Gatelane is owned by Zelo LLC, and Zelo LLC runs it. Setup is included. The quantity on the payment link is the number of bridges.'],
  ['How much is setup only?', 'Setup only is $600 once per bridge. Zelo LLC installs it, wires the tracker, writes the rules, and hands over a runbook. You keep running it.'],
  ['How much is another bridge I run myself?', 'The first bridge is free. Each extra bridge is $50 per month. The quantity is how many extra bridges. Stopping payment stops new bridges. A bridge that is already running keeps running.'],
  ['Does my code get uploaded to Gatelane?', 'No. The bridge runs on your machine, in your repository. Your model account stays yours, and there is no markup on tokens. The first bridge never calls gatelane.net.'],
  ['What is not included?', 'A guaranteed response time, single sign-on, audit retention, and a signed DPA are not included. Gatelane is not a hosted coding agent, and it is not affiliated with Cline, Telegram, or OpenRouter.'],
];

const DOCS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs');

const LEGAL = {
  '/terms': {
    file: 'terms.md',
    title: 'Terms of Service — Zelo LLC',
    description: 'Terms of Service for Gatelane paid services. The party is Zelo LLC.',
  },
  '/privacy': {
    file: 'privacy.md',
    title: 'Privacy Policy — Zelo LLC',
    description: 'Privacy Policy for Gatelane. Zelo LLC is the party responsible.',
  },
};
const STEPS = [
  'You send a task in Telegram.',
  'Gatelane checks out a branch from your base branch.',
  'Cline does the work in your repository.',
  'Your gate command runs.',
  'You reply "ship it" to merge, or "rework" with a note to try again.',
];

export function renderSite(pathname, { publicUrl = 'https://gatelane.net', accept = '' } = {}) {
  const origin = String(publicUrl || 'https://gatelane.net').replace(/\/$/, '');
  const path = pathname || '/';
  if (path === '/index.html') return redirect(`${origin}/`);
  if (path === '/' && wantsMarkdown(accept)) return text(markdownFull(origin), 'text/markdown; charset=utf-8', { vary: 'Accept' });
  if (path === '/') return htmlPage(homeHtml(origin), origin);
  if (path === '/index.md') return text(markdownFull(origin), 'text/markdown; charset=utf-8');
  if (path === '/llms.txt') return text(llmsTxt(origin), 'text/plain; charset=utf-8');
  if (path === '/llms-full.txt') return text(markdownFull(origin), 'text/markdown; charset=utf-8');
  if (path === '/robots.txt') return text(robotsTxt(origin), 'text/plain; charset=utf-8');
  if (path === '/sitemap.xml') return text(sitemapXml(origin), 'application/xml; charset=utf-8');
  if (path === '/favicon.svg') return text(FAVICON, 'image/svg+xml');
  if (LEGAL[path]) return legalPage(LEGAL[path], origin, path);
  if (path === '/paid') return htmlPage(noteHtml('Payment received', 'Payment received. Go back to the terminal. The wizard continues when Stripe confirms it.'), origin, { robots: 'noindex' });
  if (path === '/cancelled') return htmlPage(noteHtml('No payment', 'No payment was made. The terminal is waiting, and nothing new was created.'), origin, { robots: 'noindex' });
  return null;
}

function wantsMarkdown(accept) {
  const header = String(accept).toLowerCase();
  return header.includes('text/markdown') && !header.includes('text/html');
}

function legalPage(page, origin, path) {
  let markdown;
  try {
    markdown = readFileSync(join(DOCS, page.file), 'utf8');
  } catch {
    return null;
  }
  return htmlPage(markdownToHtml(markdown), origin, {
    path,
    title: page.title,
    description: page.description,
    jsonLd: false,
  });
}

function markdownToHtml(markdown) {
  const lines = String(markdown).replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let list = false;
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${inline(para.join(' '))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    out.push('</ul>');
    list = false;
  };
  for (const line of lines) {
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const heading = /^(#{1,3}) (.+)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    if (line.startsWith('- ')) {
      flushPara();
      if (!list) {
        out.push('<ul>');
        list = true;
      }
      out.push(`<li>${inline(line.slice(2))}</li>`);
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushPara();
  flushList();
  return out.join('\n');
}

function inline(value) {
  return esc(value)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function redirect(location) {
  return packed(301, '', 'text/plain; charset=utf-8', { location });
}

function text(body, contentType, extra = {}) {
  return packed(200, body, contentType, extra);
}

function htmlPage(main, origin, { robots = 'index, follow, max-snippet:-1, max-image-preview:large', path = '/', title = 'Gatelane — a coding agent you drive from Telegram', description = 'Gatelane connects Telegram to the Cline coding agent. The software is free and MIT-licensed. A managed bridge is $200 per month, setup is $600 once, and each extra self-hosted bridge is $50 per month.', jsonLd: withJsonLd = true } = {}) {
  const canonical = `${origin}${path}`;
  const structured = withJsonLd ? `<script type="application/ld+json">${jsonLd(origin)}</script>` : '';
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="author" content="${esc(SITE.seller)}">
<meta name="robots" content="${esc(robots)}">
<link rel="canonical" href="${esc(canonical)}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="alternate" type="text/plain" href="${esc(origin)}/llms.txt" title="Short text for answer engines">
<link rel="alternate" type="text/markdown" href="${esc(origin)}/index.md" title="Full text for agents">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Gatelane">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${esc(canonical)}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(description)}">
${structured}
<style>${CSS}</style>
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<div class="wrap">
<header>
<a href="/"><strong>Gatelane</strong></a>
<nav aria-label="Sections">
<a href="#services">Services</a>
<a href="#start">Start</a>
<a href="${esc(SITE.repo)}">Source</a>
</nav>
</header>
<main id="content">${main}</main>
<footer>
<p>${esc(SITE.owner)} The software is <a href="${esc(SITE.repo)}">MIT licensed</a>.</p>
<p><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/llms.txt">Short text for answer engines</a> · <a href="/sitemap.xml">Sitemap</a></p>
</footer>
</div>
</body>
</html>
`;
  return packed(200, body, 'text/html; charset=utf-8', { vary: 'Accept' });
}

function homeHtml(origin) {
  const cards = SERVICES.map((service) => `<article>
<h3>${esc(service.name)}</h3>
<p class="price">${esc(service.price)}</p>
<p class="detail">${esc(service.detail)}</p>
<ul>${service.points.map((point) => `<li>${esc(point)}</li>`).join('')}</ul>
<p><a href="${esc(service.href)}">${esc(service.cta)}</a></p>
</article>`).join('\n');
  const steps = STEPS.map((step) => `<li>${esc(step)}</li>`).join('');
  const faq = FAQ.map(([q, a]) => `<h3>${esc(q)}</h3><p>${esc(a)}</p>`).join('\n');
  return `<h1>A coding agent you drive from Telegram</h1>
<p class="lede">${esc(SITE.owner)} ${esc(SITE.definition)} You text a task. Cline does the work on a git branch on your machine. A gate runs. Nothing merges until you say so.</p>
<p>${esc(SITE.bridge)}</p>
<section id="services" aria-labelledby="services-title">
<h2 id="services-title">Services</h2>
<p>The software is free. Three paid shapes sit next to it. Zelo LLC runs a managed bridge and does one-time setup. An extra bridge is permission to run another one yourself.</p>
${cards}
</section>
<section id="task" aria-labelledby="task-title">
<h2 id="task-title">How a task runs</h2>
<ol>${steps}</ol>
</section>
<section id="yours" aria-labelledby="yours-title">
<h2 id="yours-title">What stays yours</h2>
<ul>
<li>Your repository. The bridge runs where the code already is.</li>
<li>Your model account. You pay the provider. There is no markup on tokens.</li>
<li>Your git history. Branches, gates, and merges stay in your git.</li>
<li>A way out. Stopping payment leaves a bridge that is already running in place. The software is not locked.</li>
</ul>
</section>
<section id="start" aria-labelledby="start-title">
<h2 id="start-title">How to start</h2>
<p>To run it yourself:</p>
<pre><code>git clone ${esc(SITE.repo)}.git
cd gatelane
make wizard</code></pre>
<p>For a managed bridge or setup, pay for the shape you want, then <a href="${esc(SITE.issues)}">open an issue</a> titled "managed" with the repository, the command that proves a change is good, and where your tasks live today.</p>
<p>Not sure it fits? <a href="${esc(SITE.calendar)}">Book a 20-minute call</a>. The prices above are the prices on the call.</p>
<p>The site is <a href="${esc(origin)}/">${esc(origin.replace(/^https:\/\//, ''))}</a>. Source and license: <a href="${esc(SITE.repo)}">${esc(SITE.repo)}</a>.</p>
</section>
<section id="faq" aria-labelledby="faq-title">
<h2 id="faq-title">Questions</h2>
${faq}
</section>`;
}

function noteHtml(heading, text) {
  return `<h1>${esc(heading)}</h1><p>${esc(text)}</p><p><a href="/">Gatelane</a></p>`;
}

function jsonLd(origin) {
  const graph = [
    {
      '@type': 'Organization',
      '@id': `${origin}/#seller`,
      name: SITE.seller,
      url: origin,
      brand: { '@type': 'Brand', name: SITE.name },
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${origin}/#software`,
      name: SITE.name,
      url: `${origin}/`,
      publisher: { '@id': `${origin}/#seller` },
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'macOS, Linux',
      description: SITE.definition,
      license: 'https://opensource.org/licenses/MIT',
      codeRepository: SITE.repo,
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'USD',
        url: SITE.repo,
      },
    },
    ...SERVICES.filter((service) => service.amount !== '0').map((service) => ({
      '@type': 'Offer',
      name: service.name,
      url: service.href,
      price: service.amount,
      priceCurrency: 'USD',
      description: service.detail,
      seller: { '@id': `${origin}/#seller` },
      ...(service.billing ? {
        priceSpecification: {
          '@type': 'UnitPriceSpecification',
          price: service.amount,
          priceCurrency: 'USD',
          unitText: 'bridge',
          referenceQuantity: { '@type': 'QuantitativeValue', value: '1', unitCode: service.billing === 'month' ? 'MON' : 'C62' },
        },
      } : {}),
    })),
    {
      '@type': 'FAQPage',
      mainEntity: FAQ.map(([name, text]) => ({
        '@type': 'Question',
        name,
        acceptedAnswer: { '@type': 'Answer', text },
      })),
    },
  ];
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

export function llmsTxt(origin) {
  const links = [
    `- [Run it yourself](${SITE.repo}): free MIT-licensed software. The first bridge never calls home.`,
    ...SERVICES.filter((service) => service.amount !== '0').map((service) => `- [${service.name}](${service.href}): ${service.price} ${service.detail}`),
    `- [Book a 20-minute call](${SITE.calendar}): talk through whether a managed bridge or setup fits.`,
    `- [Terms of Service](${origin}/terms): the paid services are a contract with Zelo LLC.`,
    `- [Privacy Policy](${origin}/privacy): Zelo LLC is the party responsible.`,
    `- [This page](${origin}/): the same facts in HTML.`,
    `- [Full text](${origin}/index.md): the whole page in Markdown for agents.`,
  ];
  return `# ${SITE.name}

> ${SITE.owner} ${SITE.definition} You text a task, the agent works on a git branch, a gate runs, and you approve the merge.

${SITE.bridge} The first bridge on a machine is free. A managed bridge is $200 per bridge per month. Setup only is $600 once per bridge. Each extra self-hosted bridge is $50 per month.

## Services

${links.join('\n')}
`;
}

export function markdownFull(origin) {
  const services = SERVICES.map((service) => `## ${service.name}

${service.price}. ${service.detail}

${service.points.map((point) => `- ${point}`).join('\n')}

${service.cta}: ${service.href}
`).join('\n');
  const faq = FAQ.map(([q, a]) => `### ${q}\n\n${a}\n`).join('\n');
  return `# ${SITE.name}

> ${SITE.definition}

You text a task. Cline does the work on a git branch on your machine. A gate runs. Nothing merges until you say so.

${SITE.bridge}

${SITE.owner} The software is MIT licensed: ${SITE.repo}

${services}
## How a task runs

${STEPS.map((step, i) => `${i + 1}. ${step}`).join('\n')}

## What stays yours

- Your repository. The bridge runs where the code already is.
- Your model account. You pay the provider. There is no markup on tokens.
- Your git history. Branches, gates, and merges stay in your git.
- A way out. Stopping payment leaves a bridge that is already running in place. The software is not locked.

## How to start

\`\`\`
git clone ${SITE.repo}.git
cd gatelane
make wizard
\`\`\`

For a managed bridge or setup, pay for the shape you want, then open an issue titled "managed": ${SITE.issues}

Book a 20-minute call: ${SITE.calendar}

This site: ${origin}/

## Questions

${faq}`;
}

export function robotsTxt(origin) {
  return `# Search engines and answer-engine crawlers may read this site.
# Short text: ${origin}/llms.txt
# Full text: ${origin}/index.md

User-agent: *
User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: PerplexityBot
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: Amazonbot
User-agent: Bytespider
User-agent: CCBot
Allow: /
Disallow: /v1/
Disallow: /webhook
Disallow: /health
Disallow: /paid
Disallow: /cancelled

Sitemap: ${origin}/sitemap.xml
`;
}

function sitemapXml(origin) {
  const urls = ['/', '/terms', '/privacy', '/index.md', '/llms.txt'];
  const body = urls.map((path) => `  <url><loc>${esc(origin + path)}</loc><lastmod>${SITE.updated}</lastmod></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${body}
</urlset>
`;
}

function packed(status, body, contentType, extra = {}) {
  const headers = {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
    'cache-control': 'public, max-age=300',
    ...extra,
  };
  return { status, body, headers };
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

const CSS = `
:root { color-scheme: light; --ink: #1c1915; --muted: #5e584e; --line: #e4ddd2; --paper: #f6f3ec; --card: #fffcf7; --green: #1d5c43; }
* { box-sizing: border-box; }
body { margin: 0; font: 18px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--paper); }
a { color: var(--green); }
.wrap { max-width: 44rem; margin: 0 auto; padding: 1.25rem 1.25rem 4rem; }
header { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; padding-bottom: 1rem; border-bottom: 1px solid var(--line); }
header a { color: inherit; text-decoration: none; font-size: 1.15rem; letter-spacing: -0.03em; }
nav { display: flex; flex-wrap: wrap; gap: 0.9rem; font-size: 0.95rem; }
h1 { font-size: clamp(2rem, 5vw, 2.7rem); line-height: 1.1; letter-spacing: -0.04em; margin: 1.6rem 0 0.7rem; }
h2 { margin-top: 2.2rem; letter-spacing: -0.03em; }
h3 { margin: 0; font-size: 1.15rem; }
.lede { font-size: 1.15rem; }
.price { font-size: 1.7rem; letter-spacing: -0.03em; margin: 0.35rem 0 0; }
.detail { color: var(--muted); margin-top: 0.2rem; }
article { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem 1.15rem 0.4rem; margin: 0.85rem 0; }
ul, ol { padding-left: 1.2rem; }
pre { background: var(--ink); color: var(--paper); padding: 0.9rem 1rem; border-radius: 10px; overflow: auto; font-size: 0.92rem; line-height: 1.45; }
footer { margin-top: 2.6rem; padding-top: 1rem; border-top: 1px solid var(--line); color: var(--muted); font-size: 0.92rem; }
.skip { position: absolute; left: -999px; }
.skip:focus { left: 1rem; top: 1rem; background: white; padding: 0.3rem 0.6rem; z-index: 1; }
`;

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1d5c43"/><path fill="none" stroke="#f6f3ec" stroke-width="2" d="M9 7v18M23 7v18M9 13h14"/></svg>`;
