// Builds the documentation site: npm run site, then open _site/index.html through any web server.
// Fails on broken links, missing or duplicate titles and descriptions of the wrong length.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import hljs from 'highlight.js/lib/common';
import { Marked } from 'marked';
import config from './site.config.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', '_site');
const pkg = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8'));
const { url: base, name, repo } = config;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const slugOf = (text) => text.toLowerCase().replace(/<[^>]+>|&[a-z]+;|[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
const problems = [];

function lastChanged(file) {
  try {
    const date = execFileSync('git', ['log', '-1', '--format=%cs', '--', file], { cwd: here, encoding: 'utf8' }).trim();
    if (date) return date;
  } catch {}
  return new Date().toISOString().slice(0, 10);
}

const pages = readdirSync(join(here, 'pages')).map((file) => {
  const [, head, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(join(here, 'pages', file), 'utf8'));
  const meta = Object.fromEntries(head.split('\n').map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
  const slug = file === 'index.md' ? '' : file.replace(/\.md$/, '');
  return { ...meta, slug, body, order: Number(meta.order), path: slug ? `${slug}/` : '', url: base + (slug ? `${slug}/` : ''), changed: lastChanged(`pages/${file}`) };
}).sort((a, b) => a.order - b.order);

function render(page) {
  const toc = [];
  const used = new Set();
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth, text }) {
        let id = slugOf(text);
        while (used.has(id)) id += '-2';
        used.add(id);
        const html = this.parser.parseInline(tokens);
        if (depth === 1) problems.push(`${page.slug || 'index'}: put the main heading in the page settings, not the text`);
        if (depth === 2) toc.push({ id, html });
        return `<h${depth} id="${id}">${html} <a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${depth}>\n`;
      },
      code({ text, lang }) {
        const html = lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang }).value : esc(text);
        return `<div class="code"><button type="button" class="copy">Copy</button><pre tabindex="0"><code>${html}</code></pre></div>\n`;
      },
      table(token) {
        const cell = (c, tag) => `<${tag}${c.align ? ` class="${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</${tag}>`;
        return `<div class="table" tabindex="0"><table><thead><tr>${token.header.map((c) => cell(c, 'th')).join('')}</tr></thead><tbody>${token.rows.map((row) => `<tr>${row.map((c) => cell(c, 'td')).join('')}</tr>`).join('')}</tbody></table></div>\n`;
      },
    },
  });
  const root = page.slug ? '../' : '';
  // Links in pages are written from the site's root, such as (guide/).
  const html = marked.parse(page.body).replace(/href="(?!https?:|#|mailto:)([^"]*)"/g, (_, link) => `href="${root}${link}"`);
  return { html, toc, root };
}

function structuredData(page) {
  const author = { '@type': 'Person', name: 'Aman Kumar Keshri', url: 'https://github.com/aman5062' };
  const graph = [];
  if (!page.slug) {
    graph.push(
      { '@type': 'WebSite', url: base, name, description: config.tagline, inLanguage: 'en' },
      {
        '@type': 'SoftwareApplication', name, description: page.description, url: base, applicationCategory: 'DeveloperApplication', operatingSystem: config.runsOn,
        softwareVersion: pkg.version, downloadUrl: `https://www.npmjs.com/package/${pkg.name}`, license: 'https://opensource.org/licenses/MIT', isAccessibleForFree: true,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' }, author,
      },
      { '@type': 'SoftwareSourceCode', name, codeRepository: repo, programmingLanguage: 'TypeScript', license: 'https://opensource.org/licenses/MIT', author },
    );
  } else {
    graph.push(
      { '@type': 'TechArticle', headline: page.h1, description: page.description, url: page.url, dateModified: page.changed, image: `${base}assets/og.png`, inLanguage: 'en', author },
      { '@type': 'BreadcrumbList', itemListElement: [[name, base], [page.nav, page.url]].map(([n, item], i) => ({ '@type': 'ListItem', position: i + 1, name: n, item })) },
    );
  }
  if (page.slug === 'faq') {
    const questions = page.body.split(/^## /m).slice(1).map((part) => {
      const [question, ...answer] = part.split('\n');
      return { '@type': 'Question', name: question, acceptedAnswer: { '@type': 'Answer', text: new Marked().parse(answer.join('\n').replace(/\]\((?!http)([^)]*)\)/g, `](${base}$1)`)).trim() } };
    });
    graph.push({ '@type': 'FAQPage', mainEntity: questions });
  }
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

const mark = readFileSync(join(here, 'assets/favicon.svg'), 'utf8');

function layout(page, content, toc, root) {
  const title = page.title;
  const index = pages.indexOf(page);
  const [previous, next] = [pages[index - 1], pages[index + 1]];
  const groups = [...new Set(pages.map((p) => p.group))];
  const nav = groups.map((group) => `<p>${group}</p><ul>${pages.filter((p) => p.group === group).map((p) => `<li><a href="${root}${p.path || './'}"${p === page ? ' aria-current="page"' : ''}>${p.nav}</a></li>`).join('')}</ul>`).join('');
  const missing = index === -1;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(page.description)}">
${missing ? `<meta name="robots" content="noindex">\n<base href="${base}">` : `<link rel="canonical" href="${page.url}">
<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">
<meta name="google-site-verification" content="${config.googleVerification}">
<meta property="og:type" content="${page.slug ? 'article' : 'website'}">
<meta property="og:site_name" content="${name}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(page.description)}">
<meta property="og:url" content="${page.url}">
<meta property="og:image" content="${base}assets/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(`${name}: ${config.tagline}`)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="sitemap" type="application/xml" href="${root}sitemap.xml">
<script type="application/ld+json">${structuredData(page)}</script>`}
<link rel="icon" href="${root}assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${root}assets/site.css">
<style>:root{--accent:${config.accent[0]};--on-accent:#fff}@media(prefers-color-scheme:dark){:root{--accent:${config.accent[1]};--on-accent:#0c0f14}}</style>
<script type="module" src="${root}assets/site.js"></script>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header><a class="brand" href="${root || './'}">${mark}<span>${name}</span></a><span class="version">v${pkg.version}</span><nav aria-label="Project"><a href="https://www.npmjs.com/package/${pkg.name}">npm</a><a href="${repo}">GitHub</a></nav></header>
<div class="shell">
<details class="side"><summary>Menu</summary><nav aria-label="Documentation">${nav}</nav></details>
<main id="main"><article>
<h1>${esc(page.h1)}</h1>
${page.lead ? `<p class="lead">${esc(page.lead)}</p>` : ''}
${toc.length > 2 && page.slug ? `<nav class="toc" aria-label="On this page"><p>On this page</p><ul>${toc.map((t) => `<li><a href="#${t.id}">${t.html}</a></li>`).join('')}</ul></nav>` : ''}
${content}
</article>
${missing ? '' : `<nav class="pager" aria-label="More pages">${previous ? `<a href="${root}${previous.path || './'}"><small>Previous</small>${previous.nav}</a>` : '<span></span>'}${next ? `<a class="next" href="${root}${next.path}"><small>Next</small>${next.nav}</a>` : ''}</nav>`}
<footer><p>${name} is free and open source under the MIT license. Made by <a href="https://github.com/aman5062">Aman Kumar Keshri</a>.</p><p>Also by Aman: ${config.siblings.map(([n, link]) => `<a href="${link}">${n}</a>`).join(' · ')}</p><p>${missing ? '' : `Updated ${page.changed}. <a href="${repo}/edit/main/site/pages/${page.slug || 'index'}.md">Improve this page</a> or <a href="${repo}/issues">report a problem</a>.`}</p></footer>
</main></div>
</body>
</html>
`;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(join(here, 'assets'), join(out, 'assets'), { recursive: true });
await build({ entryPoints: [join(here, 'site.css')], outfile: join(out, 'assets/site.css'), minify: true, logLevel: 'error' });
await build({ entryPoints: [join(here, 'site.js')], outdir: join(out, 'assets'), bundle: true, splitting: true, format: 'esm', target: 'es2022', minify: true, logLevel: 'error' });

const written = new Map();
for (const page of pages) {
  const { html, toc, root } = render(page);
  const file = layout(page, html, toc, root);
  mkdirSync(join(out, page.path), { recursive: true });
  writeFileSync(join(out, page.path, 'index.html'), file);
  written.set(page.path, file);

  const label = page.slug || 'index';
  if (!page.title || page.title.length > 65) problems.push(`${label}: the title should be 1 to 65 characters, not ${page.title?.length}`);
  if (!page.description || page.description.length < 70 || page.description.length > 160) problems.push(`${label}: the description should be 70 to 160 characters, not ${page.description?.length}`);
  for (const key of ['title', 'description', 'h1']) if (pages.some((p) => p !== page && p[key] === page[key])) problems.push(`${label}: another page has the same ${key}`);
}
writeFileSync(join(out, '404.html'), layout({ slug: '404', title: `Page not found | ${name}`, description: 'This page does not exist.', h1: 'Page not found', lead: 'This page does not exist, or it has moved.' }, `<p><a href="${base}">Go to the ${name} home page</a></p>`, [], ''));

writeFileSync(join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map((p) => `<url><loc>${p.url}</loc><lastmod>${p.changed}</lastmod></url>`).join('\n')}\n</urlset>\n`);

for (const [path, html] of written) {
  for (const [, link] of html.replace(/<script[\s\S]*?<\/script>/g, '').matchAll(/(?:href|src)="([^"]+)"/g)) {
    if (/^(https?:|mailto:)/.test(link)) continue;
    const target = new URL(link, `http://x/${path}`);
    const wanted = decodeURIComponent(target.pathname.slice(1));
    const isPage = wanted === '' || wanted.endsWith('/');
    if (isPage ? !written.has(wanted) : !existsSync(join(out, wanted))) problems.push(`${path || 'index'}: broken link ${link}`);
    else if (isPage && target.hash && !written.get(wanted).includes(`id="${target.hash.slice(1)}"`)) problems.push(`${path || 'index'}: no section for ${link}`);
  }
}

const strip = (body) => body.replace(/<div class="demo"[\s\S]*?<\/div>\n/g, '').replace(/\]\((?!http|#)([^)]*)\)/g, `](${base}$1)`).trim();
writeFileSync(join(out, 'llms.txt'), `# ${name}\n\n> ${config.tagline}\n\nInstall: \`${config.install}\`\n\n## Docs\n\n${pages.map((p) => `- [${p.h1}](${p.url}): ${p.description}`).join('\n')}\n\n## Full text\n\n- [All pages in one file](${base}llms-full.txt)\n`);
writeFileSync(join(out, 'llms-full.txt'), pages.map((p) => `# ${p.h1}\n\nSource: ${p.url}\n\n${strip(p.body)}\n`).join('\n---\n\n'));
writeFileSync(join(out, '.nojekyll'), '');

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`Built ${pages.length} pages`);
