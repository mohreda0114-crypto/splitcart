// SplitCart price collector.
//
// Runs inside the repository, with no dependency on any external agent:
//   node collect.mjs            (in GitHub Actions: daily cron)
//
// Why a category walk instead of one big listing: an empty search caps at 10,000 and its
// pages drift, so products quietly go missing (Hero Citrus Honey was findable by search but
// absent from the listing). A single category is small enough to page through cleanly.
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
const PAGE = 100;
const STORE_BUDGET_MS = Number(process.env.STORE_BUDGET_MS ?? 9 * 60 * 1000);

const GRAPHQL_STORES = [
    { id: 'seoudi', name: 'سعودي', endpoint: 'https://mcprod.seoudisupermarket.com/graphql', base: 'https://www.seoudisupermarket.com/' },
    { id: 'spinneys', name: 'سبينيز', endpoint: 'https://mcprod.spinneys-egypt.com/graphql', base: 'https://www.spinneys-egypt.com/en/' },
    { id: 'hyperone', name: 'هايبر وان', endpoint: 'https://mcprod.hyperone.com.eg/graphql', base: 'https://www.hyperone.com.eg/en/' },
];

async function graphql(endpoint, query) {
    const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Store: 'default', 'User-Agent': 'SplitCart-collector/1.0' },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data.errors?.length) throw new Error(data.errors[0].message);
    return data.data;
}

// Every leaf category of the store's tree.
async function leafCategories(endpoint) {
    const data = await graphql(endpoint, '{categories{items{id name children{id name children{id name children{id name}}}}}}');
    const leaves = [];
    const walk = (nodes) => {
        for (const node of nodes ?? []) {
            const kids = node.children ?? [];
            if (kids.length) walk(kids);
            else leaves.push({ id: node.id, name: node.name });
        }
    };
    for (const root of data.categories?.items ?? []) walk([root]);
    return leaves;
}

async function graphqlStore(store) {
    const leaves = await leafCategories(store.endpoint);
    const seen = new Map();
    const started = Date.now();
    let pages = 0;
    let stopped = false;
    for (const leaf of leaves) {
        if (Date.now() - started > STORE_BUDGET_MS) {
            stopped = true;
            break;
        }
        for (let page = 1; ; page += 1) {
            const data = await graphql(
                store.endpoint,
                `{products(filter:{category_id:{eq:"${leaf.id}"}},pageSize:${PAGE},currentPage:${page})` +
                    '{total_count items{name url_key stock_status price_range{minimum_price{final_price{value}}}}}}',
            );
            const block = data.products;
            const items = block?.items ?? [];
            pages += 1;
            for (const it of items) {
                if (!it?.url_key || seen.has(it.url_key)) continue;
                const price = it.price_range?.minimum_price?.final_price?.value;
                if (typeof price !== 'number') continue;
                seen.set(it.url_key, {
                    name: it.name,
                    price,
                    stock: it.stock_status === 'IN_STOCK' ? 'in' : 'out',
                    url: store.base + it.url_key,
                    cats: [leaf.name],
                });
            }
            if (!items.length || page * PAGE >= (block?.total_count ?? 0)) break;
        }
        if (Date.now() - started > STORE_BUDGET_MS) {
            stopped = true;
            break;
        }
    }
    process.stdout.write(`  ${store.id}: ${leaves.length} categories, ${pages} pages, ${seen.size} products${stopped ? ' (time budget hit)' : ''}\n`);
    return [...seen.values()];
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
