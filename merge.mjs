// Rebuilds data.json from the per-store catalogues in data/stores/.
//
// It never invents a price and never pairs two different products:
//   - a store that collected fresh rows today keeps only the items found in that catalogue,
//     with today's price and today's date;
//   - a store that failed keeps its previous prices untouched, with their old date, and stays
//     marked stale in data/meta.json;
//   - an item left with fewer than two stores drops out of the comparison instead of showing
//     one price as if it were a comparison.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = import.meta.dirname;
const today = new Date().toISOString().slice(0, 10);
const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const arDate = (iso) => {
    const [y, m, d] = iso.split('-');
    return `${Number(d)} ${AR_MONTHS[Number(m) - 1]} ${y}`;
};

const slug = (u) => (u ?? '').split('?')[0].replace(/\/+$/, '').split('/').pop().toLowerCase();

const norm = (s) =>
    (s ?? '')
        .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ى/g, 'ي')
        .replace(/ة/g, 'ه')
        .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();

async function readJson(p, fallback = null) {
    try {
        return JSON.parse(await readFile(p, 'utf8'));
    } catch {
        return fallback;
    }
}

export async function merge() {
    const data = await readJson(path.join(ROOT, 'data.json'));
    const meta = (await readJson(path.join(ROOT, 'data', 'meta.json'), { stores: {} })) ?? { stores: {} };
    if (!data) throw new Error('data.json missing: this merge only reprices an existing catalogue');

    const indexes = {};
    for (const [id, info] of Object.entries(meta.stores ?? {})) {
        if (info.status !== 'ok') continue;
        const file = await readJson(path.join(ROOT, 'data', 'stores', `${id}.json`));
        if (!file?.rows?.length) continue;
        const byName = new Map();
        const bySlug = new Map();
        for (const row of file.rows) {
            const key = norm(row.name);
            const seen = byName.get(key);
            if (!seen || row.price < seen.price) byName.set(key, row);
            bySlug.set(slug(row.url), row);
        }
        indexes[id] = { byName, bySlug, checked: file.checked ?? today };
        process.stdout.write(`${id}: index of ${byName.size} names\n`);
    }

    let repriced = 0;
    let dropped = 0;
    let unmatched = 0;
    const keptStoreIds = new Set();

    for (const item of data.items ?? []) {
        const nextPrices = {};
        for (const [storeId, price] of Object.entries(item.prices ?? {})) {
            const idx = indexes[storeId];
            if (!idx) {
                // That store did not collect today: keep the old price and its old date.
                nextPrices[storeId] = price;
                keptStoreIds.add(storeId);
                continue;
            }
            const hit = idx.byName.get(norm(price.name)) ?? idx.bySlug.get(slug(price.url));
            if (!hit) {
                // Not found in today's catalogue: keep the old price and its old date rather
                // than delete a product he may still want, and let the date tell the truth.
                nextPrices[storeId] = price;
                keptStoreIds.add(storeId);
                unmatched += 1;
                continue;
            }
            if (hit.stock === 'out') {
                dropped += 1;
                continue; // out of stock is not a price
            }
            nextPrices[storeId] = {
                price: hit.price,
                url: hit.url,
                name: hit.name,
                stock: hit.stock,
                checked: idx.checked,
            };
            keptStoreIds.add(storeId);
            repriced += 1;
        }
        item.prices = nextPrices;
    }

    const before = (data.items ?? []).length;
    data.items = (data.items ?? []).filter((it) => Object.keys(it.prices ?? {}).length >= 2);

    // Singles: one-store items, re-checked the same way against their own store.
    let singlesDropped = 0;
    data.singles = (data.singles ?? []).filter((s) => {
        const idx = indexes[s.st];
        if (!idx) return true;
        const hit = idx.byName.get(norm(s.n));
        if (!hit || hit.stock === 'out') {
            singlesDropped += 1;
            return false;
        }
        s.p = hit.price;
        s.u = hit.url;
        return true;
    });

    data.stores = (data.stores ?? []).filter((s) => keptStoreIds.has(s.id));
    // The header carries the newest successful collection date, and the coverage line says how
    // much of the page is actually from that day. The old behaviour (oldest price) made a fresh
    // run look four days stale.
    const okDates = Object.entries(meta.stores ?? {})
        .filter(([, info]) => info.status === 'ok' && info.checked)
        .map(([, info]) => info.checked)
        .sort();
    if (okDates.length) data.checked = okDates[okDates.length - 1];

    let fresh = 0;
    let total = 0;
    for (const it of data.items) {
        for (const p of Object.values(it.prices ?? {})) {
            if (!p?.checked) continue;
            total += 1;
            if (p.checked === data.checked) fresh += 1;
        }
    }
    data.coverage = { fresh, total, date: data.checked };
    data.updated = arDate(data.checked);

    // A store whose prices are on the page but which has no collector of its own still has to
    // appear in the sources strip, with the date of its newest price, or the page hides where
    // a fifth of its prices came from.
    const perStore = {};
    for (const it of data.items) {
        for (const [id, p] of Object.entries(it.prices ?? {})) {
            const rec = (perStore[id] ??= { count: 0, checked: null });
            rec.count += 1;
            if (p?.checked && (!rec.checked || p.checked > rec.checked)) rec.checked = p.checked;
        }
    }
    for (const s of data.singles ?? []) {
        const rec = (perStore[s.st] ??= { count: 0, checked: null });
        rec.count += 1;
    }
    meta.stores = meta.stores ?? {};
    let metaChanged = false;
    for (const st of data.stores) {
        const rec = perStore[st.id];
        if (!rec || meta.stores[st.id]) continue;
        meta.stores[st.id] = { status: 'no-collector', count: rec.count, checked: rec.checked };
        metaChanged = true;
    }
    if (metaChanged) await writeFile(path.join(ROOT, 'data', 'meta.json'), JSON.stringify(meta, null, 2));

    await writeFile(path.join(ROOT, 'data.json'), JSON.stringify(data));
    process.stdout.write(
        `items ${before} -> ${data.items.length} (repriced ${repriced}, unmatched ${unmatched}, out-of-stock ${dropped}), ` +
            `singles dropped ${singlesDropped}, stores ${data.stores.map((s) => s.id).join(',')}, checked ${data.checked}\n`,
    );
}

// Run directly (node merge.mjs) or imported by the collector; only exit on a direct run.
if (process.argv[1] && process.argv[1].endsWith('merge.mjs')) {
    merge().catch((err) => {
        console.error('merge failed:', err);
        process.exit(1);
    });
}
