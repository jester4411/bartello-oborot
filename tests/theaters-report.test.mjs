import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SOURCE_COLUMNS } from '../lib/mts-report.mjs';
import { queryForMonth, createMetabaseClient } from '../lib/metabase.mjs';
import { sourceOrderIds, venueLookupQuery, selectTheaterRows, theaterTurnoverQuery,
    calculateTheaterReport } from '../lib/theaters-report.mjs';

const source = (orderId, amount, extra = {}) => ({
    ...Object.fromEntries(SOURCE_COLUMNS.filter((_, i) => i !== 6).map(column => [column, null])),
    'дата закрытия заказа': '01.10.2026', 'номер заказа': orderId, 'название площадки': 'Театр',
    'Сумма заказа с учетом скидки': amount, 'первый заказ пользователя или нет (0 или 1)': 0, ...extra
});
const order = (orderId, amount, extra = {}) => ({ order_id: orderId, place_id: 1,
    completed_at: '2026-10-01 10:00:00', turnover_amount: amount, ...extra });
const venue = (orderId, placeId, extra = {}) => ({ order_id: orderId, place_id: placeId,
    is_ticketland: 1, is_train: 0, ...extra });
const rates = [{ place_id: 1, turnover: 0, percent: 10 }, { place_id: 1, turnover: 100_000, percent: 5 }];

test('Обычные и алкогольные заказы увеличивают одну лесенку, строки сохраняются отдельно', () => {
    const regular = [source(1, 600), source(3, 100)], alcohol = [source(2, 500)];
    const result = calculateTheaterReport({ regular, alcohol }, [order(1, 600), order(2, 500), order(3, 100)], rates);
    assert.deepEqual(result.rows.map(row => row[1]), [1, 3, 2]);
    assert.deepEqual(result.rows.map(row => row[6]), [60, 5, 50]);
    assert.deepEqual(result.rows.map(row => row[7]), [.1, .05, .1]);
    assert.deepEqual(result.rows.map(row => row[2]), ['Театр', 'Театр', 'Театр А']);
    assert.equal(alcohol[0]['название площадки'], 'Театр');
    assert.equal(result.summary.regularRows, 2);
    assert.equal(result.summary.alcoholRows, 1);
    assert.equal(result.columns.length, 10);
    assert.ok(!result.columns.includes('эквайринг'));
});
test('Порядок алкогольного заказа определяется датой основного заказа', () => {
    const result = calculateTheaterReport({ regular: [source(1, 100)], alcohol: [source(2, 1000)] },
        [order(1, 100, { completed_at: '2026-10-02 10:00:00' }), order(2, 1000)], rates);
    assert.equal(result.rows[0][7], .05);
    assert.equal(result.rows[1][7], .1);
});
test('Общий оборот учитывает все подходящие заказы площадки, включая не попавшие в проекцию', () => {
    const result = calculateTheaterReport({ regular: [source(2, 100)], alcohol: [] }, [order(1, 1000), order(2, 100)], rates);
    assert.equal(result.rows[0][7], .05);
});
test('Отбор по признакам и ID не зависит от названия площадки', () => {
    const regular = [source(1, 10, { 'название площадки': 'Поезд только в названии' }),
        source(2, 10, { 'название площадки': 'Буфет' }), source(3, 10), source(4, 10)];
    const result = selectTheaterRows(regular, [source(5, 10)], [venue(1, 1), venue(2, 2, { is_train: 1 }),
        venue(3, 627), venue(4, 4, { is_ticketland: 0 }), venue(5, 5)]);
    assert.deepEqual(result.regular.map(row => row['номер заказа']), [1]);
    assert.deepEqual(result.alcohol.map(row => row['номер заказа']), [5]);
    assert.deepEqual(result.placeIds, ['1', '5']);
});
test('Неизвестная площадка останавливает отбор вместо скрытой потери записи', () => {
    assert.throws(() => selectTheaterRows([source(1, 100)], [], []), /Не удалось определить/);
    assert.throws(() => selectTheaterRows([source(1, 100)], [], [venue(1, 1, { is_train: null })]), /Не удалось определить/);
});
test('Повторные строки сохраняются, но одинаковые метаданные не удваивают оборот', () => {
    const result = calculateTheaterReport({ regular: [source(1, 600), source(1, 600), source(2, 100)], alcohol: [] },
        [order(1, 600), order(1, 600), order(2, 100)], rates);
    assert.equal(result.rows.length, 3);
    assert.equal(result.rows[2][7], .1);
    assert.throws(() => calculateTheaterReport({ regular: [], alcohol: [] }, [order(1, 1), order(1, 2)], rates), /В данных оборота/);
});
test('Точность ставки сохраняется до расчёта, первый заказ и остальные поля не изменяются', () => {
    const row = source(1, 3100, { 'сумма чаевых': 0, 'id пользователя': 42, 'сумма бонуса в рублях или баллах': null });
    const result = calculateTheaterReport({ regular: [], alcohol: [row] }, [order(1, 3100)],
        [{ place_id: 1, turnover: 0, percent: 6.123456 }]);
    assert.equal(result.rows[0][6], 189.83);
    assert.equal(result.rows[0][7], .06123456);
    assert.deepEqual(result.rows[0].slice(8), [0, null]);
    assert.equal(result.rows[0][5], 0);
    assert.equal(result.rows[0][3], 42);
});
test('Нет ставок: десять колонок, пустые комиссии и уведомление без удаления заказов', () => {
    const result = calculateTheaterReport({ regular: [source(1, 100)], alcohol: [source(2, 50)] },
        [order(1, 100), order(2, 50)], []);
    assert.equal(result.rows.length, 2);
    assert.ok(result.rows.every(row => row.length === 10 && row[6] === null && row[7] === null));
    assert.equal(result.summary.missingRows, 2);
    assert.equal(result.warnings.reduce((sum, item) => sum + item.rowCount, 0), 2);
});
test('Пустой месяц корректен, список ID проверяется до формирования SQL', () => {
    assert.equal(calculateTheaterReport({ regular: [], alcohol: [] }, [], []).rows.length, 0);
    assert.deepEqual(sourceOrderIds([source(1, 1), source(1, 1)], [source(2, 1)]), ['1', '2']);
    assert.throws(() => venueLookupQuery(['1 OR 1=1']), /Некорректный идентификатор/);
});
test('В 207 меняются только даты o, в 208 только даты o2, связь с основным заказом остаётся', async () => {
    for (const [cardId, suffix, dateAlias] of [[207, 'regular', 'o'], [208, 'alcohol', 'o2']]) {
        const sql = await readFile(new URL(`../sql/theaters-${suffix}-source.sql`, import.meta.url), 'utf8');
        const card = { dataset_query: { database: 3, stages: [{ native: sql }] } };
        const changed = queryForMonth(card, '2026-11', { cardId, dateAlias });
        assert.equal(changed, sql.replace('2026-11-01', '2026-12-01').replace('2026-10-01', '2026-11-01'));
        assert.equal(card.dataset_query.stages[0].native, sql);
        if (cardId === 208) assert.match(changed, /peo\.primary_order_id = peo1\.id/);
    }
    const sql = theaterTurnoverQuery('2026-10', ['1']);
    assert.match(sql, /parent_event\.id=child_event\.primary_order_id/);
    assert.match(sql, /THEN parent_order\.completed_at ELSE o\.completed_at/);
    assert.match(sql, /OR \(parent_order\.completed_at/);
});
test('Клиент объединяет два экспорта и берёт текущие настройки по place_id', async () => {
    const cards = await Promise.all(['regular', 'alcohol'].map(async suffix => ({ dataset_query: {
        database: 3, stages: [{ native: await readFile(new URL(`../sql/theaters-${suffix}-source.sql`, import.meta.url), 'utf8') }]
    } })));
    const calls = [];
    const client = createMetabaseClient({ url: 'https://metabase.example', apiKey: 'test', fetchImpl: async (url, options) => {
        calls.push({ url, options });
        let value;
        if (url.endsWith('/card/207')) value = cards[0];
        else if (url.endsWith('/card/208')) value = cards[1];
        else {
            const sql = JSON.parse(new URLSearchParams(options.body).get('query')).native.query;
            if (sql.includes('AS is_ticketland')) value = [venue(1, 1), venue(2, 1)];
            else if (sql.includes('CAST(CASE')) value = [order(1, 1000), order(2, 100)];
            else if (sql.includes('FROM place_bartello_percent')) value = rates;
            else if (sql.includes('DATE_FORMAT(o2.')) value = [source(2, 100)];
            else value = [source(1, 1000)];
        }
        return { ok: true, json: async () => value };
    } });
    const result = await client.theatersReport('2026-10');
    assert.equal(result.rows.length, 2);
    assert.deepEqual(result.rows.map(row => row[7]), [.1, .05]);
    assert.deepEqual(result.sourceCardIds, [207, 208]);
    assert.equal(calls.filter(call => call.url.endsWith('/dataset/json')).length, 5);
    assert.ok(calls.every(call => !['PUT', 'DELETE', 'PATCH'].includes(call.options.method)));
});
