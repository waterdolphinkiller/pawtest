import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Whole-site audit (`pawtest site <url>`):
 *   1. discover pages from robots.txt Sitemap: lines / sitemap.xml (incl. sitemap indexes and .gz),
 *      falling back to same-origin links on the home page;
 *   2. group URLs by template (/blog/:slug, /products/:id …) and sample a few pages per template,
 *      so a 5,000-page shop is audited in minutes and every page type is still covered;
 *   3. audit each sampled page and aggregate: site scores, issues ranked by how many pages they hit,
 *      per-template scores and the worst pages.
 */

const SEVERITY_WEIGHT = { critical: 5, high: 4, medium: 2, low: 1, info: 0 };
const ID_LIKE = /^(?:\d+|[0-9a-f]{8,}|[0-9a-f-]{20,}|[A-Za-z0-9_-]{24,})$/i;

async function fetchText(url, { headers = null, timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'user-agent': 'PawTest-SiteAudit/1.0', ...(headers || {}) }, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    const gz = url.endsWith('.gz') || (buf[0] === 0x1f && buf[1] === 0x8b);
    return (gz ? zlib.gunzipSync(buf) : buf).toString('utf8');
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const locs = (xml) => [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)\s*(?:\]\]>)?\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));

/**
 * @returns {Promise<{ urls: string[], sitemaps: string[] }>} same-origin page URLs from the site's sitemaps
 */
export async function discoverSitemapUrls(entryUrl, { maxUrls = 5000, headers = null, fetcher = fetchText } = {}) {
  const origin = new URL(entryUrl).origin;
  const robots = (await fetcher(`${origin}/robots.txt`, { headers })) || '';
  const queue = [...robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]);
  if (!queue.length) queue.push(`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`);
  const seenMaps = new Set();
  const urls = new Set();
  while (queue.length && seenMaps.size < 50 && urls.size < maxUrls) {
    const mapUrl = queue.shift();
    if (seenMaps.has(mapUrl)) continue;
    seenMaps.add(mapUrl);
    const xml = await fetcher(mapUrl, { headers });
    if (!xml) continue;
    if (/<sitemapindex[\s>]/i.test(xml)) {
      queue.push(...locs(xml));
      continue;
    }
    for (const loc of locs(xml)) {
      try {
        const u = new URL(loc);
        if (u.origin === origin) urls.add(u.href);
      } catch { /* skip malformed loc */ }
      if (urls.size >= maxUrls) break;
    }
  }
  return { urls: [...urls], sitemaps: [...seenMaps] };
}

/** "/blog/how-we-ship" → "/blog/:slug", "/products/123/reviews" → "/products/:id/reviews". */
export function templateOf(url) {
  const { pathname } = new URL(url);
  const segs = pathname.split('/').filter(Boolean);
  if (!segs.length) return '/';
  return '/' + segs.map((s, i) => {
    if (ID_LIKE.test(s)) return ':id';
    if (i === segs.length - 1 && segs.length > 1) return ':slug';
    return s.toLowerCase();
  }).join('/');
}

/**
 * Pick at most maxPages URLs: the entry page first, then round-robin over templates
 * (up to perTemplate pages each), so every page type gets audited before any repeats.
 */
export function selectPages(entryUrl, urls, { maxPages = 25, perTemplate = 2 } = {}) {
  const groups = new Map();
  for (const u of urls) {
    const t = templateOf(u);
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(u);
  }
  const picked = [entryUrl];
  const taken = new Set([new URL(entryUrl).href]);
  for (let round = 0; round < perTemplate && picked.length < maxPages; round++) {
    for (const list of groups.values()) {
      const next = list.find((u) => !taken.has(u));
      if (!next) continue;
      picked.push(next);
      taken.add(next);
      if (picked.length >= maxPages) break;
    }
  }
  const templates = [...groups.entries()].map(([template, list]) => ({ template, pagesInSitemap: list.length }));
  return { pages: picked, templates };
}

const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

/**
 * Aggregate per-page reports into a site report.
 * @param {Array<{ url: string, report?: object, error?: string }>} results
 */
export function aggregateSite(entryUrl, results, { discovered = 0, source = 'sitemap', templates = [] } = {}) {
  const ok = results.filter((r) => r.report);
  const pages = ok.map(({ url, report }) => ({
    url,
    template: templateOf(url),
    human: report.scores?.human?.score ?? null,
    agent: report.scores?.agent?.score ?? null,
    humanGrade: report.scores?.human?.grade ?? null,
    agentGrade: report.scores?.agent?.grade ?? null,
    findings: (report.cats || []).flatMap((c) => (c.findings || []).map((f) => ({ cat: c.catId, ...f }))),
  }));

  const issues = new Map();
  for (const p of pages) {
    const seenOnPage = new Set();
    for (const f of p.findings) {
      const key = `${f.cat}::${f.title}`;
      if (seenOnPage.has(key)) continue;
      seenOnPage.add(key);
      if (!issues.has(key)) issues.set(key, { cat: f.cat, title: f.title, severity: f.severity, axis: f.axis, pages: [] });
      issues.get(key).pages.push(p.url);
    }
  }
  const rankedIssues = [...issues.values()]
    .map((i) => ({ ...i, pageCount: i.pages.length, share: pages.length ? Math.round((100 * i.pages.length) / pages.length) : 0 }))
    .sort((a, b) => b.pageCount * (SEVERITY_WEIGHT[b.severity] ?? 1) - a.pageCount * (SEVERITY_WEIGHT[a.severity] ?? 1) || b.pageCount - a.pageCount);

  const byTemplate = new Map();
  for (const p of pages) {
    if (!byTemplate.has(p.template)) byTemplate.set(p.template, []);
    byTemplate.get(p.template).push(p);
  }
  const sitemapCounts = new Map(templates.map((t) => [t.template, t.pagesInSitemap]));
  const templateRows = [...byTemplate.entries()].map(([template, ps]) => ({
    template,
    pagesInSitemap: sitemapCounts.get(template) ?? ps.length,
    audited: ps.length,
    human: avg(ps.map((p) => p.human).filter((x) => x != null)),
    agent: avg(ps.map((p) => p.agent).filter((x) => x != null)),
  })).sort((a, b) => (a.human ?? 0) + (a.agent ?? 0) - (b.human ?? 0) - (b.agent ?? 0));

  return {
    site: new URL(entryUrl).origin,
    generatedAt: new Date().toISOString(),
    discovery: { source, discovered, audited: pages.length, failed: results.filter((r) => r.error).map((r) => ({ url: r.url, error: r.error })) },
    scores: {
      human: avg(pages.map((p) => p.human).filter((x) => x != null)),
      agent: avg(pages.map((p) => p.agent).filter((x) => x != null)),
      worstHuman: Math.min(...pages.map((p) => p.human ?? 100)),
      worstAgent: Math.min(...pages.map((p) => p.agent ?? 100)),
    },
    issues: rankedIssues,
    templates: templateRows,
    pages: pages.map(({ findings, ...rest }) => ({ ...rest, findingCount: findings.length }))
      .sort((a, b) => (a.human ?? 0) + (a.agent ?? 0) - (b.human ?? 0) - (b.agent ?? 0)),
  };
}

/**
 * @param {object} options runAudit options plus { maxPages, perTemplate, audit?, fetcher?, onPage? }
 */
export async function runSiteAudit(options) {
  const { maxPages = 25, perTemplate = 2, onPage = null } = options;
  const audit = options.audit || (await import('./runner.js')).runAudit;
  const entry = new URL(options.url).href;

  let { urls } = await discoverSitemapUrls(entry, { headers: options.extraHeaders || null, fetcher: options.fetcher || fetchText });
  let source = 'sitemap';
  if (!urls.length) {
    const { discoverSameOriginLinks } = await import('./runner.js');
    urls = await discoverSameOriginLinks(entry, Math.max(maxPages, 50), options.extraHeaders || null);
    source = 'links';
  }
  const { pages, templates } = selectPages(entry, urls, { maxPages, perTemplate });

  const results = [];
  for (const [i, url] of pages.entries()) {
    try {
      const report = await audit({ ...options, url, baselinePath: null, onCatComplete: null });
      results.push({ url, report });
      onPage?.({ index: i + 1, total: pages.length, url, human: report.scores?.human?.score, agent: report.scores?.agent?.score });
    } catch (err) {
      results.push({ url, error: err.message });
      onPage?.({ index: i + 1, total: pages.length, url, error: err.message });
    }
  }
  return aggregateSite(entry, results, { discovered: urls.length, source, templates });
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function siteReportMarkdown(r, { topIssues = 15 } = {}) {
  const lines = [
    `# PawTest site report: ${r.site}`,
    '',
    `- **Site scores:** Human UX **${r.scores.human ?? '–'}**/100 · AI Agent Readiness **${r.scores.agent ?? '–'}**/100 (worst page: ${r.scores.worstHuman} / ${r.scores.worstAgent})`,
    `- **Pages:** audited ${r.discovery.audited} of ${r.discovery.discovered} discovered via ${r.discovery.source}, across ${r.templates.length} page templates${r.discovery.failed.length ? ` · ${r.discovery.failed.length} failed` : ''}`,
    '',
    '## Fix these first',
    '',
    '| Issue | Severity | Pages | Example |',
    '|---|---|---|---|',
    ...r.issues.slice(0, topIssues).map((i) => `| ${i.title} (${i.cat}) | ${i.severity} | ${i.pageCount}/${r.discovery.audited} (${i.share}%) | ${i.pages[0]} |`),
    '',
    '## Page templates (lowest first)',
    '',
    '| Template | Pages in sitemap | Audited | Human | Agent |',
    '|---|---|---|---|---|',
    ...r.templates.map((t) => `| \`${t.template}\` | ${t.pagesInSitemap} | ${t.audited} | ${t.human ?? '–'} | ${t.agent ?? '–'} |`),
    '',
    '## Lowest-scoring pages',
    '',
    '| Page | Human | Agent | Findings |',
    '|---|---|---|---|',
    ...r.pages.slice(0, 10).map((p) => `| ${p.url} | ${p.human ?? '–'} | ${p.agent ?? '–'} | ${p.findingCount} |`),
  ];
  if (r.discovery.failed.length) lines.push('', '## Pages that could not be audited', '', ...r.discovery.failed.map((f) => `- ${f.url}: ${f.error}`));
  return lines.join('\n') + '\n';
}

export function siteReportHtml(r) {
  const row = (cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}</tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PawTest site report · ${esc(r.site)}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.55 system-ui,sans-serif;max-width:1000px;margin:0 auto;padding:24px 16px}
table{border-collapse:collapse;width:100%;margin:8px 0 24px}td,th{border-bottom:1px solid #8884;padding:6px 8px;text-align:left;vertical-align:top}
th{font-size:12px;opacity:.7}.big{font-size:32px;font-weight:700}.cards{display:flex;gap:24px;flex-wrap:wrap}.wrap{overflow-x:auto}td{overflow-wrap:anywhere}</style></head><body>
<h1>Site report: ${esc(r.site)}</h1>
<div class="cards"><div><div class="big">${r.scores.human ?? '–'}</div>Human UX</div><div><div class="big">${r.scores.agent ?? '–'}</div>AI Agent Readiness</div>
<div><div class="big">${r.discovery.audited}/${r.discovery.discovered}</div>pages audited (${esc(r.discovery.source)})</div></div>
<h2>Fix these first</h2><div class="wrap"><table><tr><th>Issue</th><th>Severity</th><th>Pages</th><th>Example</th></tr>
${r.issues.slice(0, 25).map((i) => row([`${esc(i.title)} <small>(${esc(i.cat)})</small>`, esc(i.severity), `${i.pageCount} (${i.share}%)`, `<a href="${esc(i.pages[0])}">${esc(i.pages[0])}</a>`])).join('\n')}</table></div>
<h2>Page templates</h2><div class="wrap"><table><tr><th>Template</th><th>In sitemap</th><th>Audited</th><th>Human</th><th>Agent</th></tr>
${r.templates.map((t) => row([`<code>${esc(t.template)}</code>`, t.pagesInSitemap, t.audited, t.human ?? '–', t.agent ?? '–'])).join('\n')}</table></div>
<h2>Pages</h2><div class="wrap"><table><tr><th>Page</th><th>Human</th><th>Agent</th><th>Findings</th></tr>
${r.pages.map((p) => row([`<a href="${esc(p.url)}">${esc(p.url)}</a>`, p.human ?? '–', p.agent ?? '–', p.findingCount])).join('\n')}</table></div>
<p><small>Generated ${esc(r.generatedAt)} by PawTest.</small></p></body></html>
`;
}

export function writeSiteReport(r, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const json = path.join(outDir, 'site-report.json');
  const md = path.join(outDir, 'site-report.md');
  const html = path.join(outDir, 'site-report.html');
  fs.writeFileSync(json, JSON.stringify(r, null, 2));
  fs.writeFileSync(md, siteReportMarkdown(r));
  fs.writeFileSync(html, siteReportHtml(r));
  return { json, md, html };
}
