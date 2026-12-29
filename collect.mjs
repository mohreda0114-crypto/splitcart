// SplitCart price collector.
//
// Runs inside the repository, with no dependency on any external agent:
//   node scripts/collect.mjs            (in GitHub Actions: daily cron)
//
// Seoudi, Spinneys and Hyper One answer a plain GraphQL POST, so they need nothing but fetch.
// Carrefour and noon Now only answer a real browser, so they are collected through Playwright
// when it is installed; when it is not, or when the store refuses the runner, that store keeps
// its last good file and is marked stale in data/meta.json. Nothing is ever invented.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = import.meta.dirname;
const STORE_DIR = path.join(ROOT, 'data', 'stores');
const TODAY = new Date().toISOString().slice(0, 10);

const GRAPHQL_STORES = [
    { id: 'seoudi', name: 'سعودي', endpoint: 'https://mcprod.seoudisupermarket.com/graphql', base: 'https://www.seoudisupermarket.com/' },
    { id: 'spinneys', name: 'سبينيز', endpoint: 'https://mcprod.spinneys-egypt.com/graphql', base: 'https://www.spinneys-egypt.com/en/' },
    { id: 'hyperone', name: 'هايبر وان', endpoint: 'https://mcprod.hyperone.com.eg/graphql', base: 'https://www.hyperone.com.eg/en/' },
];

const PAGE_SIZE = Number(process.env.PAGE_SIZE ?? 500);
const MAX_PAGES = Number(process.env.MAX_PAGES ?? 60);
const QUERY =
    `{products(search:"",pageSize:${PAGE_SIZE},currentPage:%d){total_count ` +
    'items{name sku url_key stock_status price_range{minimum_price{final_price{value}}} categories{name}}}}';

async function graphqlStore(store) {
    const products = [];
    let page = 1;
    let total = null;
    for (;;) {
        const res = await fetch(store.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Store: 'default', 'User-Agent': 'SplitCart-collector/1.0' },
            body: JSON.stringify({ query: QUERY.replace('%d', page) }),
            signal: AbortSignal.timeout(60000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const block = data?.data?.products;
        if (!block) throw new Error(data?.errors?.[0]?.message ?? 'empty response');
        total = block.total_count ?? total;
        const items = block.items ?? [];
        for (const it of items) {
            const price = it?.price_range?.minimum_price?.final_price?.value;
            if (typeof price !== 'number') continue;
            products.push({
                name: it.name,
                price,
                stock: it.stock_status === 'IN_STOCK' ? 'in' : 'out',
                url: store.base + (it.url_key ?? ''),
                cats: (it.categories ?? []).map((c) => c.name).filter(Boolean),
            });
        }
        process.stdout.write(`  ${store.id} page ${page}: ${items.length} items (total ${total})\n`);
        if (!items.length || (total && page * PAGE_SIZE >= total)) break;
        page += 1;
        if (page > MAX_PAGES) break;
    }
    const seen = new Set();
    return products.filter((p) => (seen.has(p.name + p.price) ? false : (seen.add(p.name + p.price), true)));
}

// Carrefour and noon Now: a real browser, because their pages are rendered client-side.
async function browserStores() {
    let chromium;
    try {
        ({ chromium } = await import('playwright'));
    } catch {
        return { skipped: 'playwright not installed' };
    }
    const out = {};
    const browser = await chromium.launch({ args: ['--no-sandbox'] });
    const ctx = await browser.newContext({
        locale: 'en-EG',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        viewport: { width: 1366, height: 900 },
    });
    const page = await ctx.newPage();

    // noon Now: category pages list products with names and prices in the card text.
    try {
        const rows = [];
        for (const url of ['https://minutes.noon.com/egypt-en/chilled', 'https://minutes.noon.com/egypt-en/food']) {
            await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
            await page.waitForTimeout(6000);
            const cards = await page.evaluate(() =>
                [...document.querySelectorAll('a[href*="/now-product/"]')].map((a) => ({
                    name: (a.innerText || '').split('\n').filter(Boolean).slice(0, 1).join(' '),
                    price: (a.innerText || '').match(/EGP\s*([\d.,]+)/)?.[1] ?? null,
                    url: a.href,
                })),
            );
            rows.push(...cards);
        }
        out.noon = rows
            .filter((r) => r.name && r.price)
            .map((r) => ({ name: r.name.trim(), price: Number(r.price.replace(/,/g, '')), stock: 'in', url: r.url, cats: [] }));
    } catch (err) {
        out.noonError = String(err).slice(0, 200);
    }

    await browser.close();
    return out;
}

function normalizeName(s) {
    return (s || '')
        .replace(/[\u064B-\u0652\u0670]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

const UNITS = [
    [/(\d+(?:[.,]\d+)?)\s*(?:كجم|كيلوجرام|كيلو جرام|كج)\b/, 1000],
    [/(\d+(?:[.,]\d+)?)\s*(?:جم|جرام|غرام|جرامات|g|gm|gr)\b/, 1],
    [/(\d+(?:[.,]\d+)?)\s*(?:لتر|لترا|lt|ltr|l)\b/, 1000],
    [/(\d+(?:[.,]\d+)?)\s*(?:مل|ملي|مليلتر|ml)\b/, 1],
];

function sizeOf(name) {
    const n = normalizeName(name);
    for (const [re, factor] of UNITS) {
        const m = n.match(re);
        if (m) return Math.round(parseFloat(m[1].replace(',', '.')) * factor);
    }
    return null;
}

function brandOf(name) {
    const n = normalizeName(name)
        .replace(/[0-9.,]+\s*(كجم|كيلوجرام|كج|جم|جرام|غرام|لتر|مل|g|gm|gr|kg|ml|l|lt)\b/g, ' ')
        .replace(/[-–—|/\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const words = n.split(' ').filter((w) => w.length > 1 && !/^\d+$/.test(w));
    return words.slice(0, 2).join(' ');
}

async function main() {
    await mkdir(STORE_DIR, { recursive: true });
    const meta = { generatedAt: new Date().toISOString(), stores: {} };

    for (const store of GRAPHQL_STORES) {
        const file = path.join(STORE_DIR, `${store.id}.json`);
        try {
            const rows = await graphqlStore(store);
            if (!rows.length) throw new Error('zero rows');
            await writeFile(file, JSON.stringify({ store: store.id, checked: TODAY, rows }));
            meta.stores[store.id] = { name: store.name, status: 'ok', count: rows.length, checked: TODAY };
            process.stdout.write(`${store.id}: ${rows.length} products\n`);
        } catch (err) {
            const previous = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : null;
            meta.stores[store.id] = {
                name: store.name,
                status: 'failed',
                error: String(err).slice(0, 200),
                count: previous?.rows?.length ?? 0,
                checked: previous?.checked ?? null,
                stale: true,
            };
            process.stdout.write(`${store.id}: FAILED ${String(err).slice(0, 120)}\n`);
        }
    }

    const browser = await browserStores();
    for (const [id, name] of [['noon', 'نون']]) {
        const file = path.join(STORE_DIR, `${id}.json`);
        const rows = browser[id];
        if (Array.isArray(rows) && rows.length) {
            await writeFile(file, JSON.stringify({ store: id, checked: TODAY, rows }));
            meta.stores[id] = { name, status: 'ok', count: rows.length, checked: TODAY };
        } else {
            const previous = existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : null;
            meta.stores[id] = {
                name,
                status: 'failed',
                error: browser[id + 'Error'] ?? browser.skipped ?? 'no rows',
                count: previous?.rows?.length ?? 0,
                checked: previous?.checked ?? null,
                stale: true,
            };
        }
    }

    await writeFile(path.join(ROOT, 'data', 'meta.json'), JSON.stringify(meta, null, 2));
    process.stdout.write('meta: ' + JSON.stringify(meta.stores) + '\n');

    // Reprice the app's catalogue from today's rows (separate module, same run).
    const { merge } = await import('./merge.mjs');
    await merge();
}

main().catch((err) => {
    console.error('collector failed:', err);
    process.exit(1);
});
