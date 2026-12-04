export const SOURCE_COLUMNS = [
    'дата закрытия заказа', 'номер заказа', 'название площадки', 'id пользователя',
    'Сумма заказа с учетом скидки', 'сумма чаевых',
    'эквайринг (сумма заказа минус процент заведения)',
    'первый заказ пользователя или нет (0 или 1)', 'сумма бонуса в рублях или баллах'
];

export const REPORT_COLUMNS = [
    ...SOURCE_COLUMNS.slice(0, 6), 'комиссия заведения по заказу', 'комиссия в %%',
    'эквайринг', ...SOURCE_COLUMNS.slice(7)
];

// Десятичные значения складываются без погрешности двоичной арифметики.
function decimal(value) {
    if (value === null || value === undefined || value === '') throw new Error('Нет числового значения');
    const text = String(value);
    const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
    if (!match || text.length > 100) throw new Error('Некорректное числовое значение');
    const exponent = Number(match[4] || 0);
    if (Math.abs(exponent) > 30) throw new Error('Число вне допустимого диапазона');
    let coefficient = BigInt((match[1] || '') + match[2] + (match[3] || ''));
    let scale = (match[3] || '').length - exponent;
    if (scale < 0) { coefficient *= 10n ** BigInt(-scale); scale = 0; }
    return { coefficient, scale };
}

function align(a, b) {
    const scale = Math.max(a.scale, b.scale);
    return [a.coefficient * 10n ** BigInt(scale - a.scale),
        b.coefficient * 10n ** BigInt(scale - b.scale), scale];
}

function add(a, b) {
    const [x, y, scale] = align(a, b);
    return { coefficient: x + y, scale };
}

function compare(a, b) {
    const [x, y] = align(a, b);
    return x < y ? -1 : x > y ? 1 : 0;
}

function commission(amount, percent) {
    const a = decimal(amount), p = decimal(percent);
    const numerator = a.coefficient * p.coefficient;
    const denominator = 10n ** BigInt(a.scale + p.scale);
    const absolute = numerator < 0n ? -numerator : numerator;
    const cents = (absolute * 2n + denominator) / (denominator * 2n);
    if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Сумма вне допустимого диапазона');
    return Number(numerator < 0n ? -cents : cents) / 100;
}

function id(value) {
    const result = String(value);
    if (!/^[1-9]\d*$/.test(result)) throw new Error('Некорректный идентификатор заказа или заведения');
    return result;
}

export function monthBounds(month) {
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month || '')) throw new Error('Выберите месяц в формате ГГГГ-ММ');
    const [year, part] = month.split('-').map(Number);
    return { from: `${month}-01`, to: `${part === 12 ? year + 1 : year}-${String(part === 12 ? 1 : part + 1).padStart(2, '0')}-01` };
}

export function calculateReport(sourceRows, orders, rateRows, { includeAcquiring = true, cardLabel = '№206' } = {}) {
    const requiredColumns = includeAcquiring ? SOURCE_COLUMNS : SOURCE_COLUMNS.filter((_, index) => index !== 6);
    for (const row of sourceRows) {
        if (requiredColumns.some(column => !Object.hasOwn(row, column))) {
            throw new Error(`Изменилась структура исходного отчёта ${cardLabel}. Формирование остановлено, чтобы не потерять данные.`);
        }
    }
    const settings = new Map(), settingErrors = new Map();
    for (const row of rateRows) {
        const placeId = id(row.place_id);
        try {
            const threshold = decimal(row.turnover);
            threshold.scale += 2; // Пороги в настройках хранятся в копейках.
            const percent = decimal(row.percent);
            if (threshold.coefficient < 0n || percent.coefficient < 0n || compare(percent, decimal(100)) > 0) throw new Error();
            const list = settings.get(placeId) || [];
            if (list.some(item => compare(item.threshold, threshold) === 0)) throw new Error();
            list.push({ threshold, percent: Number(row.percent) });
            settings.set(placeId, list);
        } catch {
            settingErrors.set(placeId, 'некорректные или повторяющиеся настройки ставки/порогов');
        }
    }
    for (const list of settings.values()) list.sort((a, b) => compare(a.threshold, b.threshold));

    const orderMap = new Map(), venueErrors = new Map();
    for (const order of orders) {
        const orderId = id(order.order_id), placeId = id(order.place_id);
        if (orderMap.has(orderId)) throw new Error('В данных оборота повторяется номер заказа');
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(order.completed_at)) {
            throw new Error('В данных оборота отсутствует точное время закрытия заказа');
        }
        try { decimal(order.turnover_amount); }
        catch { venueErrors.set(placeId, 'нет суммы одного из заказов для определения накопленного оборота'); }
        orderMap.set(orderId, { ...order, orderId, placeId });
    }
    const sorted = [...orderMap.values()].sort((a, b) => {
        const time = a.completed_at.localeCompare(b.completed_at);
        return time || (BigInt(a.orderId) < BigInt(b.orderId) ? -1 : 1);
    });
    const totals = new Map(), decisions = new Map();
    for (const order of sorted) {
        const before = totals.get(order.placeId) || decimal(0);
        let reason = settingErrors.get(order.placeId) || venueErrors.get(order.placeId);
        const list = settings.get(order.placeId) || [];
        const tier = list.filter(item => compare(item.threshold, before) <= 0).at(-1);
        if (!reason && !list.length) reason = 'отсутствуют настройки ставки/порогов';
        if (!reason && !tier) reason = 'отсутствует ставка для накопленного оборота';
        decisions.set(order.orderId, { percent: reason ? null : tier.percent, reason });
        if (!venueErrors.has(order.placeId)) totals.set(order.placeId, add(before, decimal(order.turnover_amount)));
    }

    const warnings = new Map(), reportPlaces = new Set(), uniqueOrders = new Set();
    let calculatedRows = 0;
    const rows = sourceRows.map(row => {
        const orderId = id(row['номер заказа']);
        const order = orderMap.get(orderId);
        const decision = decisions.get(orderId);
        const placeId = order?.placeId || null;
        reportPlaces.add(placeId || row['название площадки']);
        uniqueOrders.add(orderId);
        let reason = decision?.reason || (!order ? 'не найдены сведения о заведении и обороте заказа' : null);
        let amount = null, percent = null;
        if (!reason) {
            try {
                amount = commission(row['Сумма заказа с учетом скидки'], decision.percent);
                const rate = decimal(decision.percent);
                percent = Number(`${rate.coefficient}e-${rate.scale + 2}`);
                calculatedRows++;
            } catch { reason = 'отсутствует корректная сумма заказа'; }
        }
        if (reason) {
            const key = `${placeId}|${row['название площадки']}|${reason}`;
            const warning = warnings.get(key) || { placeId, name: row['название площадки'], reason, rowCount: 0 };
            warning.rowCount++;
            warnings.set(key, warning);
        }
        return [...SOURCE_COLUMNS.slice(0, 6).map(column => row[column]), amount, percent,
            ...(includeAcquiring ? [row[SOURCE_COLUMNS[6]]] : []), ...SOURCE_COLUMNS.slice(7).map(column => row[column])];
    });
    return {
        columns: includeAcquiring ? REPORT_COLUMNS : REPORT_COLUMNS.filter(column => column !== 'эквайринг'),
        rows, warnings: [...warnings.values()],
        summary: { rowCount: rows.length, orderCount: uniqueOrders.size, placeCount: reportPlaces.size,
            calculatedRows, missingRows: rows.length - calculatedRows }
    };
}
