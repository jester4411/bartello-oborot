import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createApp } from '../server.mjs';

async function app(t, options) {
    const server = createApp(options);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
}

test('Отчёт защищён паролем, вход и выход используют закрытую cookie', async t => {
    const base = await app(t, { password: 'a-test-password', secureCookies: true,
        metabase: { report: async month => ({ month, rows: [] }) } });
    assert.equal((await fetch(`${base}/api/mts-report?month=2026-11`)).status, 401);
    const wrong = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ password: 'wrong' }) });
    assert.equal(wrong.status, 401);
    const login = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ password: 'a-test-password' }) });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly; SameSite=Strict; Path=\/api; Max-Age=28800; Secure/);
    const cookie = setCookie.split(';')[0];
    const result = await fetch(`${base}/api/mts-report?month=2026-11`, { headers: { cookie } });
    assert.equal(result.status, 200);
    assert.equal((await result.json()).month, '2026-11');
    await fetch(`${base}/api/logout`, { method: 'POST', headers: { cookie } });
    assert.equal((await fetch(`${base}/api/mts-report?month=2026-11`, { headers: { cookie } })).status, 401);
});
test('Секреты, серверный код и файлы данных не выдаются статическим сервером', async t => {
    const base = await app(t);
    for (const file of ['/.env', '/.git/config', '/server.mjs', '/lib/metabase.mjs', '/.runtime/mts-2026-11.json', '/sql/mts-source.sql']) {
        assert.equal((await fetch(base + file)).status, 404);
    }
    assert.equal((await fetch(base + '/')).status, 200);
    assert.equal((await fetch(base + '/mts.js')).status, 200);
});
test('Запросы с другого сайта и подмена Host отклоняются', async t => {
    const base = await app(t);
    assert.equal((await fetch(base + '/api/session', { headers: { origin: 'https://other.example' } })).status, 403);
    const status = await new Promise((resolve, reject) => {
        const request = http.get(base + '/api/session', { headers: { Host: 'evil.example' } }, response => {
            response.resume(); resolve(response.statusCode);
        });
        request.on('error', reject);
    });
    assert.equal(status, 403);
});
test('Неверный месяц и отсутствие подключения явно возвращают ошибку', async t => {
    const base = await app(t);
    assert.equal((await fetch(base + '/api/mts-report?month=2026-13')).status, 400);
    assert.equal((await fetch(base + '/api/mts-report?month=2026-11')).status, 503);
});
test('Ошибка Metabase не выдаёт SQL, доступы или успешный пустой отчёт', async t => {
    const base = await app(t, { metabase: { report: async () => { throw new Error('test-private-upstream-detail'); } } });
    const result = await fetch(base + '/api/mts-report?month=2026-11');
    assert.equal(result.status, 502);
    assert.doesNotMatch(await result.text(), /test-private/);
});
test('Уведомления не препятствуют получению всех строк отчёта', async t => {
    const report = { rows: [[1, null, null]], warnings: [{ placeId: 7, name: 'Заведение', reason: 'нет настроек' }] };
    const base = await app(t, { metabase: { report: async () => report } });
    const result = await fetch(base + '/api/mts-report?month=2026-11');
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), report);
});

test('GitHub Pages получает доступ только после входа, preflight разрешён лишь заданному сайту', async t => {
    const origin = 'https://jester4411.github.io';
    const base = await app(t, { password: 'a-test-password', allowedOrigins: [origin],
        metabase: { report: async month => ({ month, rows: [] }) } });
    const headers = { origin, 'sec-fetch-site': 'cross-site' };
    const preflight = await fetch(base + '/api/mts-report', { method: 'OPTIONS', headers: {
        ...headers, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization'
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
    assert.equal((await fetch(base + '/api/mts-report?month=2026-11', { headers })).status, 401);
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'a-test-password' }) });
    const { token } = await login.json();
    assert.match(token, /^[a-f0-9]{64}$/);
    const auth = { ...headers, authorization: `Bearer ${token}` };
    const result = await fetch(base + '/api/mts-report?month=2026-11', { headers: auth });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('access-control-allow-origin'), origin);
    const denied = await fetch(base + '/api/mts-report?month=2026-11', { headers: { ...auth, origin: 'https://other.example' } });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    await fetch(base + '/api/logout', { method: 'POST', headers: auth });
    assert.equal((await fetch(base + '/api/mts-report?month=2026-11', { headers: auth })).status, 401);
});

test('Служба запускается через символьную ссылку current на релиз', async t => {
    const directory = await mkdtemp(path.join(tmpdir(), 'bartello-oborot-'));
    const entry = path.join(directory, 'server.mjs');
    await symlink(fileURLToPath(new URL('../server.mjs', import.meta.url)), entry);
    const child = spawn(process.execPath, [entry], { env: { ...process.env, HOST: '127.0.0.1', PORT: '0', PUBLIC_URL: '', METABASE_ENV_FILE: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => { child.kill(); await rm(directory, { recursive: true, force: true }); });
    const url = await new Promise((resolve, reject) => {
        child.stdout.once('data', data => {
            const match = /http:\/\/127\.0\.0\.1:\d+/.exec(data.toString());
            if (match) resolve(match[0]); else reject(new Error('Не получен адрес службы'));
        });
        child.once('error', reject);
        child.once('exit', () => reject(new Error('Служба завершилась до запуска')));
    });
    assert.equal((await fetch(url + '/api/session')).status, 200);
});

test('Театры защищены тем же входом, месяцы разных отчётов не смешиваются', async t => {
    const protectedBase = await app(t, { password: 'a-test-password' });
    assert.equal((await fetch(protectedBase + '/api/theaters-report?month=2026-10')).status, 401);
    const base = await app(t, { metabase: {
        report: async month => ({ kind: 'mts', month }), theatersReport: async month => ({ kind: 'theaters', month })
    } });
    const responses = await Promise.all(['/api/mts-report', '/api/theaters-report'].map(async route =>
        (await fetch(base + route + '?month=2026-10')).json()));
    assert.deepEqual(responses.map(value => value.kind), ['mts', 'theaters']);
    assert.equal((await fetch(base + '/api/theaters-report?month=2026-13')).status, 400);
});
