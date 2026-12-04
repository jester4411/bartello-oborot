import { buildMtsWorkbook } from './mts-export.js?v=2';
import { reportApiBase } from './report-config.js';

const byId = id => document.getElementById(id);
const monthInput = byId('mtsMonth');
const generateButton = byId('mtsGenerate');
const downloadButton = byId('mtsDownload');
const loginForm = byId('mtsLogin');
const errorBox = byId('mtsError');
const status = byId('mtsStatus');
const sessionStorageKey = `bartello-oborot:${reportApiBase}:session`;
let accessToken = sessionStorage.getItem(sessionStorageKey) || '';
let report = null, page = 0, requiresPassword = false, busy = false;
let mode = 'mts', requestNumber = 0, currentRequest = null;
const modes = {
    mts: { heading: 'Ежемесячный отчёт МТС', title: 'Отчёт МТС', endpoint: '/api/mts-report',
        intro: 'Все заказы заведений МТС с рассчитанной комиссией, включая возвраты и депозиты.',
        rule: 'Ставка определяется оборотом всех заказов заведения с начала месяца. Новая ставка действует со следующего заказа после достижения порога.',
        filename: 'МТС_заведения', moneyColumns: [4, 5, 6, 8, 10] },
    theaters: { heading: 'Ежемесячный отчёт по театрам', title: 'Театры', endpoint: '/api/theaters-report',
        intro: 'Обычные и алкогольные заказы театральных площадок в одном файле. Алкогольные заказы отмечены буквой «А».',
        rule: 'Ставка определяется общим оборотом обычных и алкогольных заказов площадки с начала месяца. Новая ставка действует со следующего заказа после достижения порога.',
        filename: 'Театры', moneyColumns: [4, 5, 6, 9] }
};
const pageSize = 100;
const money = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 4 });

const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit' }).format(new Date());
const [year, month] = today.split('-').map(Number);
monthInput.value = `${month === 1 ? year - 1 : year}-${String(month === 1 ? 12 : month - 1).padStart(2, '0')}`;

function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = false;
}

async function api(path, options = {}) {
    let response;
    try {
        response = await fetch(`${reportApiBase}${path}`, { ...options,
            headers: { ...options.headers, ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
            credentials: 'same-origin', cache: 'no-store' });
    } catch (error) {
        if (error.name === 'AbortError') throw error;
        throw new Error('Не удалось подключиться к сервису отчётов. Повторите попытку.');
    }
    let data;
    try { data = await response.json(); }
    catch { throw new Error('Сервис отчётов недоступен. Проверьте, что открыта рабочая ссылка сервиса.'); }
    if (response.status === 401) {
        accessToken = '';
        sessionStorage.removeItem(sessionStorageKey);
        loginForm.hidden = false;
        byId('mtsPassword').focus();
    }
    if (!response.ok) throw new Error(data.error || 'Не удалось получить отчёт');
    return data;
}

async function checkSession() {
    try {
        const session = await api('/api/session');
        requiresPassword = session.requiresPassword;
        loginForm.hidden = session.authenticated;
        byId('mtsLogout').hidden = !requiresPassword || !session.authenticated;
    } catch (error) { showError(error.message); }
}

function selectSection(section) {
    const isReport = Object.hasOwn(modes, section);
    byId('turnoverPanel').hidden = isReport;
    byId('mtsPanel').hidden = !isReport;
    if (isReport) {
        if (mode !== section) clearReport();
        mode = section;
        byId('reportHeading').textContent = modes[mode].heading;
        byId('reportIntro').textContent = modes[mode].intro;
        byId('reportRule').textContent = modes[mode].rule;
        byId('mtsPanel').setAttribute('aria-label', modes[mode].title);
        byId('mtsTableWrapper').setAttribute('aria-label', `${modes[mode].title}, таблица с горизонтальной прокруткой`);
    }
    for (const button of document.querySelectorAll('[data-section]')) {
        button.setAttribute('aria-pressed', String(button.dataset.section === section));
    }
    if (isReport) checkSession();
}

for (const button of document.querySelectorAll('[data-section]')) {
    button.addEventListener('click', () => {
        const section = button.dataset.section;
        history.replaceState(null, '', `#${section}`);
        selectSection(section);
    });
}
if (Object.hasOwn(modes, location.hash.slice(1))) selectSection(location.hash.slice(1));

function setBusy(value) {
    busy = value;
    generateButton.disabled = value;
    monthInput.disabled = value;
    byId('mtsLogout').disabled = value;
    if (value) byId('mtsForm').setAttribute('aria-busy', 'true');
    else byId('mtsForm').removeAttribute('aria-busy');
}

function clearReport() {
    requestNumber++;
    currentRequest?.abort();
    currentRequest = null;
    setBusy(false);
    report = null;
    downloadButton.disabled = true;
    byId('mtsResults').hidden = true;
    byId('mtsWarnings').hidden = true;
    errorBox.hidden = true;
    status.textContent = '';
}
monthInput.addEventListener('change', clearReport);

loginForm.addEventListener('submit', async event => {
    event.preventDefault();
    const button = loginForm.querySelector('button');
    button.disabled = true;
    errorBox.hidden = true;
    try {
        const session = await api('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ password: byId('mtsPassword').value }) });
        accessToken = session.token || '';
        if (accessToken) sessionStorage.setItem(sessionStorageKey, accessToken);
        byId('mtsPassword').value = '';
        loginForm.hidden = true;
        byId('mtsLogout').hidden = !requiresPassword;
        status.textContent = 'Доступ открыт. Выберите месяц и сформируйте отчёт.';
    } catch (error) { showError(error.message); }
    finally { button.disabled = false; }
});

byId('mtsLogout').addEventListener('click', async () => {
    try {
        await api('/api/logout', { method: 'POST' });
        accessToken = '';
        sessionStorage.removeItem(sessionStorageKey);
        clearReport();
        await checkSession();
    }
    catch (error) { showError(error.message); }
});

byId('mtsForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const selectedMonth = monthInput.value;
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(selectedMonth)) { showError('Выберите отчётный месяц'); return; }
    clearReport();
    const selectedMode = mode, number = requestNumber;
    currentRequest = new AbortController();
    setBusy(true);
    status.textContent = 'Загружаем заказы и рассчитываем комиссию. Это может занять несколько минут…';
    try {
        const result = await api(`${modes[selectedMode].endpoint}?month=${encodeURIComponent(selectedMonth)}`, { signal: currentRequest.signal });
        if (number !== requestNumber || mode !== selectedMode) return;
        report = result;
        page = 0;
        renderReport();
        downloadButton.disabled = report.rows.length === 0;
        status.textContent = report.rows.length ? 'Отчёт готов.' : 'За выбранный месяц заказов нет.';
    } catch (error) {
        if (number === requestNumber && error.name !== 'AbortError') { status.textContent = ''; showError(error.message); }
    }
    finally {
        if (number === requestNumber) { currentRequest = null; setBusy(false); }
    }
});

function appendText(parent, tag, text, className) {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    parent.append(element);
    return element;
}

function renderReport() {
    const [year, month] = report.month.split('-').map(Number);
    const label = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' })
        .format(new Date(Date.UTC(year, month - 1, 15)));
    byId('mtsTitle').textContent = `${modes[mode].title} · ${label}`;
    byId('mtsSources').hidden = mode !== 'theaters';
    byId('mtsSources').textContent = mode === 'theaters'
        ? `Обычных заказов: ${report.summary.regularRows.toLocaleString('ru-RU')} · Алкогольных: ${report.summary.alcoholRows.toLocaleString('ru-RU')}` : '';
    byId('mtsGenerated').textContent = `Сформирован ${new Intl.DateTimeFormat('ru-RU', {
        dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Moscow'
    }).format(new Date(report.generatedAt))} МСК`;
    const summary = byId('mtsSummary');
    summary.replaceChildren();
    for (const [label, value] of [['Строк в отчёте', report.summary.rowCount], ['Заведений', report.summary.placeCount],
        ['Без комиссии', report.summary.missingRows]]) {
        const item = appendText(summary, 'div', '');
        appendText(item, 'dt', label);
        appendText(item, 'dd', value.toLocaleString('ru-RU'));
    }
    const warnings = byId('mtsWarnings');
    warnings.replaceChildren();
    warnings.hidden = report.warnings.length === 0;
    if (report.warnings.length) {
        appendText(warnings, 'h3', 'Комиссия рассчитана не для всех заказов');
        appendText(warnings, 'p', 'Эти заказы сохранены в отчёте с пустой комиссией. Файл можно скачать.');
        const list = appendText(warnings, 'ul', '');
        for (const warning of report.warnings) {
            appendText(list, 'li', `${warning.name}, place_id ${warning.placeId ?? 'не определён'}: ${warning.reason}. Строк: ${warning.rowCount}.`);
        }
    }
    const head = byId('mtsHead');
    head.replaceChildren();
    report.columns.forEach((column, index) => {
        const th = appendText(head, 'th', column, index >= 3 ? 'num' : '');
        th.scope = 'col';
    });
    byId('mtsResults').hidden = false;
    renderPage();
}

function renderPage() {
    const body = byId('mtsBody');
    body.replaceChildren();
    const start = page * pageSize;
    for (const row of report.rows.slice(start, start + pageSize)) {
        const tr = document.createElement('tr');
        if (row[6] === null || row[7] === null) tr.className = 'mts-missing';
        row.forEach((value, index) => {
            const text = value === null || value === undefined ? '' : index === 7 ? percent.format(value)
                : modes[mode].moneyColumns.includes(index) && typeof value === 'number' ? money.format(value) : String(value);
            appendText(tr, 'td', text, index >= 3 ? 'num' : '');
        });
        body.append(tr);
    }
    if (!report.rows.length) {
        const td = appendText(appendText(body, 'tr', ''), 'td', 'За выбранный месяц заказов нет.');
        td.colSpan = report.columns.length;
    }
    byId('mtsPageInfo').textContent = report.rows.length
        ? `Строки ${start + 1}–${Math.min(start + pageSize, report.rows.length)} из ${report.rows.length.toLocaleString('ru-RU')}` : '0 строк';
    byId('mtsPrevious').disabled = page === 0;
    byId('mtsNext').disabled = start + pageSize >= report.rows.length;
}
byId('mtsPrevious').addEventListener('click', () => { if (page > 0) { page--; renderPage(); } });
byId('mtsNext').addEventListener('click', () => { if ((page + 1) * pageSize < report.rows.length) { page++; renderPage(); } });

downloadButton.addEventListener('click', () => {
    if (!report) return;
    if (!window.XLSX) { showError('Не удалось загрузить компонент Excel. Обновите страницу и повторите скачивание.'); return; }
    try {
        const workbook = buildMtsWorkbook(report, window.XLSX);
        window.XLSX.writeFile(workbook, `${modes[mode].filename}_${report.month}.xlsx`);
    } catch { showError('Не удалось сохранить Excel. Повторите скачивание.'); }
});
