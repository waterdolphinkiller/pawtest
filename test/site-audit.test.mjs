import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateSite, discoverSitemapUrls, runSiteAudit, selectPages, templateOf } from '../src/engine/site-audit.js';

const ORIGIN = 'https://shop.example';
const SITEMAPS = {
  [`${ORIGIN}/robots.txt`]: `User-agent: *\nSitemap: ${ORIGIN}/sitemap_index.xml\n`,
  [`${ORIGIN}/sitemap_index.xml`]: `<sitemapindex><sitemap><loc>${ORIGIN}/sitemap-pages.xml</loc></sitemap><sitemap><loc>${ORIGIN}/sitemap-blog.xml</loc></sitemap></sitemapindex>`,
  [`${ORIGIN}/sitemap-pages.xml`]: `<urlset><url><loc>${ORIGIN}/</loc></url><url><loc>${ORIGIN}/about</loc></url><url><loc>${ORIGIN}/products/123</loc></url><url><loc>${ORIGIN}/products/456</loc></url><url><loc>https://other.example/x</loc></url></urlset>`,
  [`${ORIGIN}/sitemap-blog.xml`]: `<urlset>${Array.from({ length: 40 }, (_, i) => `<url><loc>${ORIGIN}/blog/post-${i}</loc></url>`).join('')}</urlset>`,
};
const fetcher = async (url) => SITEMAPS[url] ?? null;

test('discovers same-origin URLs through robots.txt and a sitemap index', async () => {
  const { urls } = await discoverSitemapUrls(`${ORIGIN}/`, { fetcher });
  assert.equal(urls.length, 44);
  assert.ok(!urls.some((u) => u.includes('other.example')));
});

test('groups URLs into templates and samples every template before repeating', () => {
  assert.equal(templateOf(`${ORIGIN}/blog/hello-world`), '/blog/:slug');
  assert.equal(templateOf(`${ORIGIN}/products/123/reviews`), '/products/:id/:slug');
  assert.equal(templateOf(`${ORIGIN}/about`), '/about');
  const urls = [`${ORIGIN}/about`, ...Array.from({ length: 40 }, (_, i) => `${ORIGIN}/blog/p-${i}`), `${ORIGIN}/products/1`, `${ORIGIN}/products/2`];
  const { pages } = selectPages(`${ORIGIN}/`, urls, { maxPages: 6, perTemplate: 2 });
  assert.equal(pages[0], `${ORIGIN}/`);
  assert.equal(pages.filter((u) => u.includes('/blog/')).length, 2, 'blog posts do not crowd out other templates');
  assert.ok(pages.includes(`${ORIGIN}/about`) && pages.some((u) => u.includes('/products/')));
});

test('ranks issues by pages affected and reports templates and worst pages', async () => {
  const fakeAudit = async ({ url }) => ({
    targetUrl: url,
    scores: { human: { score: url.includes('/blog/') ? 60 : 90 }, agent: { score: 70 } },
    cats: [{ catId: 'robocat', findings: [{ title: 'Missing llms.txt', severity: 'medium', axis: 'agent' }, ...(url.includes('/blog/') ? [{ title: 'Images without alt text', severity: 'high', axis: 'human' }] : [])] }],
  });
  const r = await runSiteAudit({ url: `${ORIGIN}/`, fetcher, audit: fakeAudit, maxPages: 8, perTemplate: 2 });
  assert.equal(r.discovery.source, 'sitemap');
  assert.equal(r.discovery.discovered, 44);
  assert.equal(r.discovery.audited, 6);
  assert.equal(r.issues[0].title, 'Missing llms.txt');
  assert.equal(r.issues[0].pageCount, 6);
  assert.equal(r.issues.find((i) => i.title === 'Images without alt text').pageCount, 2);
  assert.equal(r.templates[0].template, '/blog/:slug', 'lowest-scoring template first');
  assert.equal(r.templates[0].pagesInSitemap, 40);
  assert.equal(r.pages[0].human, 60);
});

test('pages that fail to audit are reported, not fatal', () => {
  const r = aggregateSite(`${ORIGIN}/`, [{ url: `${ORIGIN}/`, report: { scores: { human: { score: 80 }, agent: { score: 80 } }, cats: [] } }, { url: `${ORIGIN}/x`, error: 'timeout' }], { discovered: 2 });
  assert.equal(r.discovery.audited, 1);
  assert.deepEqual(r.discovery.failed, [{ url: `${ORIGIN}/x`, error: 'timeout' }]);
});
