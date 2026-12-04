import { calculateReport, monthBounds } from './mts-report.mjs';

function numericId(value) {
    const result = String(value);
    if (!/^[1-9]\d*$/.test(result)) throw new Error('Некорректный идентификатор заказа или площадки');
    return result;
}

export function sourceOrderIds(regular, alcohol) {
    return [...new Set([...regular, ...alcohol].map(row => numericId(row['номер заказа'])))];
}

export function venueLookupQuery(orderIds) {
    if (!orderIds.length) throw new Error('Не удалось определить заказы для проверки площадок');
    return `SELECT o.id AS order_id, o.place_id AS place_id,
        EXISTS(SELECT 1 FROM place_app_name a WHERE a.place_id=o.place_id AND a.name='TICKETLAND_APP') AS is_ticketland,
        EXISTS(SELECT 1 FROM place_place_tag pt JOIN place_tag t ON t.id=pt.place_tag_id
            WHERE pt.place_id=o.place_id AND t.name='POEZDA_FRONT') AS is_train
        FROM \`order\` o WHERE o.id IN (${orderIds.map(numericId).join(',')})`;
}

// Оба источника используют площадки Ticketland; поезда исключаются по тегу,
// Pulsar по стабильному ID. Название площадки не участвует в отборе.
export function selectTheaterRows(regular, alcohol, lookupRows) {
    const lookup = new Map(lookupRows.map(row => [numericId(row.order_id), row]));
    const placeIds = new Set();
    const select = rows => rows.filter(row => {
        const venue = lookup.get(numericId(row['номер заказа']));
        if (!venue || venue.is_ticketland == null || venue.is_train == null
            || ![0, 1].includes(Number(venue.is_ticketland)) || ![0, 1].includes(Number(venue.is_train))) {
            throw new Error('Не удалось определить принадлежность части площадок к театрам. Повторите формирование.');
        }
        const placeId = numericId(venue.place_id);
        const keep = Number(venue.is_ticketland) === 1 && Number(venue.is_train) === 0 && placeId !== '627';
        if (keep) placeIds.add(placeId);
        return keep;
    });
    return { regular: select(regular), alcohol: select(alcohol), placeIds: [...placeIds] };
}

export function theaterRatesQuery(placeIds) {
    if (!placeIds.length) throw new Error('Не удалось определить площадки отчёта');
    return `SELECT place_id AS place_id, percent AS percent, turnover AS turnover
        FROM place_bartello_percent WHERE place_id IN (${placeIds.map(numericId).join(',')}) ORDER BY place_id,turnover`;
}

export function theaterTurnoverQuery(month, placeIds) {
    const { from, to } = monthBounds(month);
    if (!placeIds.length) throw new Error('Не удалось определить площадки отчёта');
    const parentInPeriod = `parent_order.completed_at >= '${from}' AND parent_order.completed_at < '${to}'`;
    return `SELECT DISTINCT o.id AS order_id, o.place_id AS place_id,
        CAST(CASE WHEN ${parentInPeriod} THEN parent_order.completed_at ELSE o.completed_at END AS CHAR) AS completed_at,
        ((SELECT SUM(IF(deal_payout_type=1,(price*count)*(1-discount/100),price*count))
            FROM order_place_menu_map WHERE order_id=o.id)
            + COALESCE((SELECT SUM(amount) FROM order_partial_refund WHERE order_id=o.id),0))/100 AS turnover_amount
        FROM \`order\` o
        LEFT JOIN place_event_order child_event ON child_event.order_id=o.id AND child_event.primary_order_id IS NOT NULL
        LEFT JOIN place_event_order parent_event ON parent_event.id=child_event.primary_order_id
        LEFT JOIN \`order\` parent_order ON parent_order.id=parent_event.order_id
            AND (parent_order.is_payed=1 OR parent_order.refund_type=1)
        WHERE o.place_id IN (${placeIds.map(numericId).join(',')})
        AND EXISTS(SELECT 1 FROM order_place_menu_map positions WHERE positions.order_id=o.id)
        AND ((((o.is_payed=1 AND o.is_completed=1) OR o.refund_type=1)
            AND o.completed_at >= '${from}' AND o.completed_at < '${to}')
            OR (${parentInPeriod}))
        ORDER BY completed_at,order_id`;
}

export function calculateTheaterReport(selected, turnoverRows, rates) {
    // Повторные соединения с одинаковой бронью не должны увеличивать оборот.
    const unique = new Map();
    for (const order of turnoverRows) {
        const key = numericId(order.order_id);
        const previous = unique.get(key);
        if (previous && (String(previous.place_id) !== String(order.place_id)
            || previous.completed_at !== order.completed_at || String(previous.turnover_amount) !== String(order.turnover_amount))) {
            throw new Error('В данных оборота одного заказа найдены разные даты или суммы. Требуется проверить связь с основным заказом.');
        }
        unique.set(key, order);
    }
    const rows = [...selected.regular, ...selected.alcohol.map(row => ({
        ...row, 'название площадки': `${row['название площадки']} А`
    }))];
    const result = calculateReport(rows, [...unique.values()], rates, { includeAcquiring: false, cardLabel: '№207/208' });
    return { ...result, kind: 'theaters', summary: { ...result.summary,
        regularRows: selected.regular.length, alcoholRows: selected.alcohol.length } };
}
