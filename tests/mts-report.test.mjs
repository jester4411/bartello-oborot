import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateReport, SOURCE_COLUMNS, REPORT_COLUMNS, monthBounds } from '../lib/mts-report.mjs';
import { queryForMonth, createMetabaseClient } from '../lib/metabase.mjs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';

const source = (orderId, amount, extra = {}) => ({
    ...Object.fromEntries(SOURCE_COLUMNS.map(column => [column, null])),
    'дата закрытия заказа': '01.11.2026', 'номер заказа': orderId, 'название площадки': 'Заведение',
    'Сумма заказа с учетом скидки': amount, ...extra
});
const order = (orderId, amount, extra = {}) => ({ order_id: orderId, place_id: 1,
    completed_at: '2026-11-01 10:00:00', turnover_amount: amount, ...extra });
const rates = [{ place_id: 1, turnover: 0, percent: 6.5 },
    { place_id: 1, turnover: 50_000_000, percent: 5.5 },
    { place_id: 1, turnover: 100_000_000, percent: 5 }];

test('Порог действует со следующего заказа, сумма пересекающего заказа не делится', () => {
    const amounts = [499_999, 2, 500_000, 100];
    const result = calculateReport(amounts.map((amount, i) => source(i + 1, amount)),
        amounts.map((amount, i) => order(i + 1, amount)), rates);
    assert.deepEqual(result.rows.map(row => row[7]), [.065, .065, .055, .05]);
    assert.deepEqual(result.rows.map(row => row[6]), [32_499.94, .13, 27_500, 5]);
});
test('Ровно достигнутый порог и перескок нескольких порогов', () => {
    const result = calculateReport([source(1, 1_000_000), source(2, 100)],
        [order(1, 1_000_000), order(2, 100)], rates);
    assert.deepEqual(result.rows.map(row => row[7]), [.065, .05]);
});
test('Оборот идёт по времени закрытия, исходный порядок строк сохраняется', () => {
    const result = calculateReport([source(2, 100), source(1, 500_000)], [
        order(2, 100, { completed_at: '2026-11-02 10:00:00' }), order(1, 500_000)
    ], rates);
    assert.deepEqual(result.rows.map(row => row[1]), [2, 1]);
    assert.deepEqual(result.rows.map(row => row[7]), [.055, .065]);
});
test('Несколько строк отчёта по одному заказу не удваивают оборот', () => {
    const result = calculateReport([source(1, 300_000), source(1, 300_000, { 'сумма бонуса в рублях или баллах': 10 }), source(2, 100)],
        [order(1, 300_000), order(2, 100)], rates);
    assert.equal(result.rows.length, 3);
    assert.equal(result.summary.orderCount, 2);
    assert.deepEqual(result.rows.map(row => row[7]), [.065, .065, .065]);
});
test('Все заказы заведения влияют на порог, расчёт разделён по place_id', () => {
    const result = calculateReport([source(2, 100), source(3, 100)],
        [order(1, 500_000), order(2, 100), order(3, 100, { place_id: 2 })],
        [...rates, { place_id: 2, turnover: 0, percent: 4 }]);
    assert.deepEqual(result.rows.map(row => row[7]), [.055, .04]);
});
test('Десятичный оборот и округление комиссии до копейки', () => {
    const result = calculateReport([source(1, .1), source(2, .2), source(3, .5)],
        [order(1, .1), order(2, .2), order(3, .5)], [
            { place_id: 1, turnover: 0, percent: 3 }, { place_id: 1, turnover: 30, percent: 1 }
        ]);
    assert.deepEqual(result.rows.map(row => row[7]), [.03, .03, .01]);
    assert.equal(result.rows[2][6], .01);
});
test('Пример 3100 × 4% = 124 и допустимая нулевая ставка', () => {
    const result = calculateReport([source(1, 3100), source(2, 0)], [order(1, 3100), order(2, 0, { place_id: 2 })],
        [{ place_id: 1, turnover: 0, percent: 4 }, { place_id: 2, turnover: 0, percent: 0 }]);
    assert.equal(result.rows[0][6], 124);
    assert.deepEqual(result.rows[1].slice(6, 8), [0, 0]);
    assert.equal(result.warnings.length, 0);
});
test('Нет настройки: уведомление по place_id, строки остаются с пустой комиссией', () => {
    const result = calculateReport([source(1, 100), source(2, 200)], [order(1, 100), order(2, 200)], []);
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.rows.map(row => row.slice(6, 8)), [[null, null], [null, null]]);
    assert.equal(result.warnings.length, 1);
    assert.equal(result.warnings[0].placeId, '1');
    assert.equal(result.warnings[0].rowCount, 2);
});
test('Неполные, повторяющиеся, пустые настройки не превращаются в нулевую ставку', () => {
    for (const settings of [[{ place_id: 1, turnover: 1, percent: 4 }],
        [{ place_id: 1, turnover: 0, percent: null }], [rates[0], rates[0]]]) {
        const result = calculateReport([source(1, 100)], [order(1, 100)], settings);
        assert.deepEqual(result.rows[0].slice(6, 8), [null, null]);
        assert.equal(result.warnings.length, 1);
    }
});
test('Неизвестный оборот не позволяет незаметно посчитать дальнейшие заказы', () => {
    const result = calculateReport([source(2, 100)], [order(1, null), order(2, 100)], rates);
    assert.equal(result.summary.missingRows, 1);
    assert.match(result.warnings[0].reason, /нет суммы/);
});
test('Нет связи с заведением: запись и уведомление сохраняются', () => {
    const result = calculateReport([source(1, 100)], [], rates);
    assert.equal(result.rows.length, 1);
    assert.equal(result.warnings[0].placeId, null);
});
test('Возвраты, депозиты, пустые и нулевые значения не фильтруются и не пересчитываются', () => {
    const row = source(1, 3100, { 'полный возврат': 'Да', 'частичный возврат': 500, 'депозит': 1000,
        'сумма чаевых': 0, [SOURCE_COLUMNS[6]]: 12.3456, [SOURCE_COLUMNS[8]]: null });
    const result = calculateReport([row], [order(1, 3100)], [{ place_id: 1, turnover: 0, percent: 4 }]);
    assert.deepEqual(result.columns, REPORT_COLUMNS);
    assert.equal(result.columns.length, 11);
    assert.equal(result.rows[0][6], 124);
    assert.equal(result.rows[0][5], 0);
    assert.equal(result.rows[0][8], 12.3456);
    assert.equal(result.rows[0][10], null);
});
test('Новый расчёт месяца начинает накопление заново, декабрь переходит в январь', () => {
    assert.deepEqual(monthBounds('2026-12'), { from: '2026-12-01', to: '2027-01-01' });
    for (const invalid of ['2026-13', '2026-00', '2026-1', "2026-01' OR 1=1", null]) assert.throws(() => monthBounds(invalid));
    for (let month = 0; month < 2; month++) {
        assert.equal(calculateReport([source(1, 600_000)], [order(1, 600_000)], rates).rows[0][7], .065);
    }
});
test('Изменение структуры источника останавливает расчёт', () => {
    assert.throws(() => calculateReport([{}], [], []), /Изменилась структура/);
    assert.throws(() => calculateReport([], [order(1, 10), order(1, 10)], []), /повторяется/);
});
test('В исходном SQL заменяются только две даты, карточка не меняется', async () => {
    const sql = await readFile(new URL('../sql/mts-source.sql', import.meta.url), 'utf8');
    const card = { dataset_query: { database: 3, stages: [{ native: sql }] } };
    assert.equal(queryForMonth(card, '2026-10'), sql.replace('2026-11-01', '2026-10-01').replace('2026-12-01', '2026-11-01'));
    assert.equal(card.dataset_query.stages[0].native, sql);
    assert.throws(() => queryForMonth({ dataset_query: { database: 3, stages: [{ native: 'SELECT 1' }] } }, '2026-10'), /Изменились/);
});
test('Клиент использует только чтение карточки и полный экспорт, ошибки не маскируются пустым отчётом', async () => {
    const sql = await readFile(new URL('../sql/mts-source.sql', import.meta.url), 'utf8');
    const calls = [];
    const client = createMetabaseClient({ url: 'https://metabase.example', apiKey: 'test', fetchImpl: async (url, options) => {
        calls.push({ url, options });
        return { ok: true, json: async () => url.endsWith('/card/206')
            ? { dataset_query: { database: 3, stages: [{ native: sql }] } } : [] };
    } });
    const result = await client.report('2026-11');
    assert.equal(result.rows.length, 0);
    assert.equal(calls.length, 4);
    assert.equal(calls.filter(call => call.url.endsWith('/dataset/json')).length, 3);
    assert.ok(calls.every(call => !['PUT', 'DELETE', 'PATCH'].includes(call.options.method)));
    const broken = createMetabaseClient({ url: 'https://metabase.example', apiKey: 'test', fetchImpl: async () => ({ ok: false, status: 503 }) });
    await assert.rejects(() => broken.report('2026-11'), /HTTP 503/);
});

test('Одиночный обрыв соединения повторяется, постоянная сетевая ошибка видна пользователю', async () => {
    const sql = await readFile(new URL('../sql/mts-source.sql', import.meta.url), 'utf8');
    let attempts = 0;
    const client = createMetabaseClient({ url: 'https://metabase.example', apiKey: 'test', fetchImpl: async url => {
        if (++attempts === 1) throw new TypeError('fetch failed');
        return { ok: true, json: async () => url.endsWith('/card/206')
            ? { dataset_query: { database: 3, stages: [{ native: sql }] } } : [] };
    } });
    assert.equal((await client.report('2026-11')).rows.length, 0);
    assert.equal(attempts, 5);
    const broken = createMetabaseClient({ url: 'https://metabase.example', apiKey: 'test', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    await assert.rejects(() => broken.report('2026-11'), /не удалось установить соединение/);
});

test('Серверный транспорт читает JSON и отправляет полный экспорт в form-urlencoded', async t => {
    const sql = await readFile(new URL('../sql/mts-source.sql', import.meta.url), 'utf8');
    let exports = 0;
    const server = http.createServer(async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        assert.equal(req.headers['x-api-key'], 'test');
        if (req.url === '/api/card/206') {
            res.end(JSON.stringify({ dataset_query: { database: 3, stages: [{ native: sql }] } }));
        } else {
            assert.equal(req.url, '/api/dataset/json');
            let body = '';
            for await (const chunk of req) body += chunk;
            assert.equal(JSON.parse(new URLSearchParams(body).get('query')).database, 3);
            exports++;
            res.end('[]');
        }
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const client = createMetabaseClient({ url: `http://127.0.0.1:${server.address().port}`, apiKey: 'test' });
    assert.equal((await client.report('2026-11')).rows.length, 0);
    assert.equal(exports, 3);
});
