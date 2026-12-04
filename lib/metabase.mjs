import { monthBounds, calculateReport } from './mts-report.mjs';
import https from 'node:https';
import http from 'node:http';
import { sourceOrderIds, venueLookupQuery, selectTheaterRows, theaterRatesQuery,
    theaterTurnoverQuery, calculateTheaterReport } from './theaters-report.mjs';

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 1, timeout: 180_000 });
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 1, timeout: 180_000 });

// Встроенный fetch обрывает установку соединения через 10 секунд независимо от
// общего тайм-аута. Для Metabase за VPN используем отдельный HTTPS-транспорт.
function nodeJsonRequest(address, options) {
    return new Promise((resolve, reject) => {
        const url = new URL(address);
        const transport = url.protocol === 'https:' ? https : http;
        const request = transport.request(url, {
            method: options.method || 'GET', headers: options.headers, signal: options.signal,
            agent: url.protocol === 'https:' ? httpsAgent : httpAgent
        }, response => {
            const chunks = [];
            let size = 0;
            response.on('data', chunk => {
                size += chunk.length;
                if (size > 64 * 1024 * 1024) {
                    request.destroy(new Error('Metabase вернул слишком большой отчёт')); return;
                }
                chunks.push(chunk);
            });
            response.on('error', reject);
            response.on('end', () => resolve({
                ok: response.statusCode >= 200 && response.statusCode < 300,
                status: response.statusCode,
                json: async () => {
                    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
                    catch { throw new Error('Metabase вернул данные в неожиданном формате'); }
                }
            }));
        });
        let connectTimer;
        request.on('socket', socket => {
            if (socket.connecting) {
                connectTimer = setTimeout(() => request.destroy(new Error('Не удалось установить соединение с Metabase')), 60_000);
                socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer));
            }
        });
        request.on('close', () => clearTimeout(connectTimer));
        request.on('error', reject);
        request.end(options.body);
    });
}

// Меняются только границы периода в копии SQL. Сохранённая карточка не редактируется.
export function queryForMonth(card, month, { dateAlias = 'o', cardId = 206 } = {}) {
    const { from, to } = monthBounds(month);
    const query = card.dataset_query;
    const sql = query.stages?.[0]?.native ?? query.native?.query;
    if (query.database !== 3 || typeof sql !== 'string' || (query.stages && query.stages.length !== 1)) {
        throw new Error(`Не удалось прочитать исходный запрос отчёта №${cardId}`);
    }
    if (!['o', 'o2'].includes(dateAlias)) throw new Error('Некорректный источник отчётной даты');
    let lower = 0, upper = 0;
    const result = sql.replace(new RegExp(`(${dateAlias}\\.\u0060?completed_at\u0060?\\s*>=\\s*)'\\d{4}-\\d{2}-\\d{2}'`, 'g'),
        (_, prefix) => { lower++; return `${prefix}'${from}'`; })
        .replace(new RegExp(`(${dateAlias}\\.\u0060?completed_at\u0060?\\s*<\\s*)'\\d{4}-\\d{2}-\\d{2}'`, 'g'),
            (_, prefix) => { upper++; return `${prefix}'${to}'`; });
    if (lower !== 1 || upper !== 1 || result.includes('{{')) {
        throw new Error(`Изменились фильтры периода отчёта №${cardId}. Требуется проверить исходный запрос.`);
    }
    return result;
}

export function turnoverQuery(month) {
    const { from, to } = monthBounds(month);
    return `SELECT o.id AS order_id, o.place_id AS place_id,
        CAST(o.completed_at AS CHAR) AS completed_at,
        ((SELECT SUM(IF(deal_payout_type = 1, (price * count) * (1 - discount / 100), price * count))
            FROM order_place_menu_map WHERE order_id = o.id)
         + COALESCE((SELECT SUM(amount) FROM order_partial_refund WHERE order_id = o.id), 0)) / 100 AS turnover_amount
        FROM \`order\` o
        WHERE EXISTS (SELECT 1 FROM place_app_name a WHERE a.place_id = o.place_id AND a.name = 'MTS-LIVE')
        AND ((o.is_payed = 1 AND o.is_completed = 1) OR o.refund_type = 1)
        AND o.completed_at >= '${from}' AND o.completed_at < '${to}'
        ORDER BY o.completed_at, o.id`;
}

const RATES_QUERY = `SELECT b.place_id AS place_id, b.percent AS percent, b.turnover AS turnover
    FROM place_bartello_percent b
    WHERE EXISTS (SELECT 1 FROM place_app_name a WHERE a.place_id = b.place_id AND a.name = 'MTS-LIVE')
    ORDER BY b.place_id, b.turnover`;

export function createMetabaseClient({ url, apiKey, fetchImpl = nodeJsonRequest }) {
    if (!url || !apiKey) throw new Error('На сервере не настроен доступ к Metabase');
    const base = new URL(url);
    if (base.protocol !== 'https:' && base.hostname !== '127.0.0.1' && base.hostname !== 'localhost') {
        throw new Error('Для Metabase требуется HTTPS');
    }
    async function request(path, options = {}) {
        let response;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                response = await fetchImpl(`${url.replace(/\/$/, '')}/api${path}`, {
                    ...options, redirect: 'error', signal: AbortSignal.timeout(180_000),
                    headers: { 'x-api-key': apiKey, ...options.headers }
                });
                break;
            } catch (error) {
                console.warn('Соединение с Metabase:', path, error.name, error.cause?.code || error.code || error.message);
                if (error.name === 'TimeoutError') throw error;
                if (error.cause?.name === 'TimeoutError') throw error.cause;
                if (attempt === 1) throw new Error('Metabase недоступен: не удалось установить соединение. Повторите попытку.');
            }
        }
        if (!response.ok) throw new Error(`Metabase недоступен (HTTP ${response.status}). Повторите попытку.`);
        const value = await response.json();
        if (value?.error || value?.status === 'failed') throw new Error('Metabase не смог выполнить запрос отчёта.');
        return value;
    }
    async function exportRows(sql) {
        const value = await request('/dataset/json', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ query: JSON.stringify({ database: 3, type: 'native', native: { query: sql } }) }).toString()
        });
        if (!Array.isArray(value)) throw new Error('Metabase вернул данные в неожиданном формате');
        return value;
    }
    return {
        async report(month) {
            monthBounds(month);
            const card = await request('/card/206');
            const sourceSql = queryForMonth(card, month);
            const [sourceRows, orders, rates] = await Promise.all([
                exportRows(sourceSql), exportRows(turnoverQuery(month)), exportRows(RATES_QUERY)
            ]);
            return { ...calculateReport(sourceRows, orders, rates), month,
                generatedAt: new Date().toISOString(), sourceCardId: 206 };
        },
        async theatersReport(month) {
            monthBounds(month);
            const [regularCard, alcoholCard] = await Promise.all([request('/card/207'), request('/card/208')]);
            const [regular, alcohol] = await Promise.all([
                exportRows(queryForMonth(regularCard, month, { cardId: 207 })),
                exportRows(queryForMonth(alcoholCard, month, { cardId: 208, dateAlias: 'o2' }))
            ]);
            const ids = sourceOrderIds(regular, alcohol);
            const lookup = ids.length ? await exportRows(venueLookupQuery(ids)) : [];
            const selected = selectTheaterRows(regular, alcohol, lookup);
            const [turnover, rates] = selected.placeIds.length ? await Promise.all([
                exportRows(theaterTurnoverQuery(month, selected.placeIds)), exportRows(theaterRatesQuery(selected.placeIds))
            ]) : [[], []];
            return { ...calculateTheaterReport(selected, turnover, rates), month,
                generatedAt: new Date().toISOString(), sourceCardIds: [207, 208] };
        }
    };
}
