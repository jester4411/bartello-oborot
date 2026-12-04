import http from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createMetabaseClient } from './lib/metabase.mjs';
import { monthBounds } from './lib/mts-report.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

async function loadEnvironment() {
    const file = process.env.METABASE_ENV_FILE || path.join(root, '.env');
    let content;
    try { content = await readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT' && !process.env.METABASE_ENV_FILE) return; throw error; }
    for (const line of content.split(/\r?\n/)) {
        const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
        if (match && ['METABASE_URL', 'METABASE_API_KEY', 'REPORT_PASSWORD', 'HOST', 'PORT', 'PUBLIC_URL', 'ALLOWED_ORIGINS'].includes(match[1])) {
            process.env[match[1]] ??= match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
        }
    }
}

const staticFiles = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/index.html', ['index.html', 'text/html; charset=utf-8']],
    ['/style.css', ['style.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/mts.js', ['mts.js', 'text/javascript; charset=utf-8']],
    ['/mts-export.js', ['mts-export.js', 'text/javascript; charset=utf-8']],
    ['/report-config.js', ['report-config.js', 'text/javascript; charset=utf-8']]
]);

export function createApp({ metabase, password = '', secureCookies = false, allowedOrigins = [] } = {}) {
    const sessions = new Map(), attempts = new Map(), pending = new Map();
    const origins = new Set(allowedOrigins);
    function sessionToken(req) {
        return /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1]
            || /(?:^|;\s*)bartello_report=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    }
    function authenticated(req) {
        if (!password) return true;
        return (sessions.get(sessionToken(req)) || 0) > Date.now();
    }
    function json(res, status, value, headers = {}) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
        res.end(JSON.stringify(value));
    }
    return http.createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'same-origin');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' https://cdn.sheetjs.com; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
        let url;
        try { url = new URL(req.url, 'http://localhost'); }
        catch { json(res, 400, { error: 'Некорректный адрес запроса' }); return; }
        try {
            // Локальный запуск без пароля не должен быть доступен через подмену DNS или другой сайт.
            const host = new URL(`http://${req.headers.host || 'invalid'}`).hostname;
            if (!password && !['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
                json(res, 403, { error: 'Локальный отчёт доступен только на этом компьютере' }); return;
            }
            if (url.pathname.startsWith('/api/')) {
                const origin = req.headers.origin;
                const allowedOrigin = origin && origins.has(origin);
                if ((origin && new URL(origin).host !== req.headers.host && !allowedOrigin)
                    || (req.headers['sec-fetch-site'] === 'cross-site' && !allowedOrigin)) {
                    json(res, 403, { error: 'Запрос с другого сайта запрещён' }); return;
                }
                if (allowedOrigin) {
                    res.setHeader('Access-Control-Allow-Origin', origin);
                    res.setHeader('Vary', 'Origin');
                    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
                    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
                    res.setHeader('Access-Control-Max-Age', '600');
                }
                if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
                if (url.pathname === '/api/session' && req.method === 'GET') {
                    json(res, 200, { authenticated: authenticated(req), requiresPassword: Boolean(password) }); return;
                }
                if (url.pathname === '/api/login' && req.method === 'POST') {
                    const address = req.socket.remoteAddress;
                    const now = Date.now();
                    for (const [key, value] of attempts) if (value.until < now) attempts.delete(key);
                    const attempt = attempts.get(address) || { count: 0, until: now + 15 * 60_000 };
                    if (attempt.count >= 5) { json(res, 429, { error: 'Слишком много попыток входа. Повторите через 15 минут.' }); return; }
                    let body = '';
                    for await (const chunk of req) {
                        body += chunk;
                        if (Buffer.byteLength(body) > 1024) { json(res, 413, { error: 'Запрос слишком большой' }); return; }
                    }
                    let supplied;
                    try { supplied = JSON.parse(body).password; } catch { /* Ответ ниже одинаков для неверного ввода. */ }
                    const digest = value => createHash('sha256').update(String(value || '')).digest();
                    if (typeof supplied !== 'string' || !timingSafeEqual(digest(supplied), digest(password))) {
                        attempts.set(address, { ...attempt, count: attempt.count + 1 });
                        json(res, 401, { error: 'Неверный пароль' }); return;
                    }
                    attempts.delete(address);
                    for (const [key, expiry] of sessions) if (expiry < now) sessions.delete(key);
                    if (sessions.size >= 100) sessions.delete(sessions.keys().next().value);
                    const token = randomBytes(32).toString('hex');
                    sessions.set(token, now + 8 * 60 * 60_000);
                    json(res, 200, { authenticated: true, token }, { 'Set-Cookie': `bartello_report=${token}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=28800${secureCookies ? '; Secure' : ''}` });
                    return;
                }
                if (url.pathname === '/api/logout' && req.method === 'POST') {
                    sessions.delete(sessionToken(req));
                    json(res, 200, {}, { 'Set-Cookie': `bartello_report=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0${secureCookies ? '; Secure' : ''}` }); return;
                }
                if (!authenticated(req)) { json(res, 401, { error: 'Для формирования отчётов требуется вход' }); return; }
                if (['/api/mts-report', '/api/theaters-report'].includes(url.pathname) && req.method === 'GET') {
                    const kind = url.pathname === '/api/theaters-report' ? 'theaters' : 'mts';
                    const month = url.searchParams.get('month');
                    try { monthBounds(month); }
                    catch (error) { json(res, 400, { error: error.message }); return; }
                    if (!metabase) { json(res, 503, { error: 'На сервере не настроен доступ к Metabase' }); return; }
                    const key = `${kind}:${month}`;
                    if (!pending.has(key)) {
                        if (pending.size >= 2) { json(res, 429, { error: 'Уже формируются другие отчёты. Повторите немного позже.' }); return; }
                        const task = (kind === 'theaters' ? metabase.theatersReport(month) : metabase.report(month))
                            .finally(() => pending.delete(key));
                        pending.set(key, task);
                    }
                    json(res, 200, await pending.get(key)); return;
                }
                json(res, 404, { error: 'Запрос не найден' }); return;
            }
            const asset = staticFiles.get(url.pathname);
            if (!asset || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404); res.end(); return; }
            const bytes = await readFile(path.join(root, asset[0]));
            res.writeHead(200, { 'Content-Type': asset[1] });
            res.end(req.method === 'HEAD' ? undefined : bytes);
        } catch (error) {
            if (res.writableEnded || res.destroyed) return;
            const message = error.name === 'TimeoutError' ? 'Metabase не успел сформировать отчёт. Повторите попытку.'
                : /^(Metabase|Не удалось|Измени|В данных|В Metabase|Некоррект|Для Metabase)/.test(error.message)
                    ? error.message : 'Не удалось сформировать отчёт. Повторите попытку.';
            json(res, 502, { error: message });
        }
    });
}

const entryPath = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
if (entryPath === fileURLToPath(import.meta.url)) {
    await loadEnvironment();
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 8090);
    const password = process.env.REPORT_PASSWORD || '';
    if ((!['127.0.0.1', 'localhost', '::1'].includes(host) || process.env.PUBLIC_URL) && password.length < 12) {
        throw new Error('Для внешнего доступа задайте REPORT_PASSWORD длиной не менее 12 символов');
    }
    const metabase = process.env.METABASE_URL && process.env.METABASE_API_KEY
        ? createMetabaseClient({ url: process.env.METABASE_URL, apiKey: process.env.METABASE_API_KEY }) : null;
    const server = createApp({ metabase, password, secureCookies: process.env.PUBLIC_URL?.startsWith('https://'),
        allowedOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean) });
    server.requestTimeout = 240_000;
    server.listen(port, host, () => console.log(`Bartello: http://${host}:${server.address().port}`));
}
