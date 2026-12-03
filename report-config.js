// GitHub Pages обслуживает интерфейс, а закрытый API работает на Timeweb.
export const reportApiBase = location.origin === 'https://jester4411.github.io'
    ? 'https://gw.linkmesh.ru/bartello-oborot'
    : new URL('.', import.meta.url).pathname.replace(/\/$/, '');
