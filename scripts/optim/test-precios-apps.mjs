// Cada complemento que se puede contratar tiene que estar en las tres tablas del
// servidor: la prueba (appActions), el precio (billing: admin, cobro, mensual) y
// el nombre del cobro (subscribe). Publicidad IA faltaba en las dos últimas: el
// panel de admin no podía ponerla Gratis y el cliente no podía pagarla.
// Uso: node scripts/optim/test-precios-apps.mjs
import fs from 'node:fs';
import { ALL_APPS } from '../../src/constants/apps.js';
import { APP_PRICES } from '../../api/_lib/billing.js';

let fallas = 0;
const check = (t, c, extra = '') => { console.log(`${c ? '  OK  ' : ' FALLA'} ${t}${extra ? ' -> ' + extra : ''}`); if (!c) fallas++; };
const claves = (archivo, nombreTabla) => {
    const src = fs.readFileSync(archivo, 'utf8');
    const i = src.indexOf(`const ${nombreTabla} = {`);
    const cuerpo = src.slice(i, src.indexOf('};', i));
    return [...cuerpo.matchAll(/^\s*(\w+):/gm), ...cuerpo.matchAll(/[{,]\s*(\w+):\s*'/g)].map((m) => m[1]);
};
const prueba = claves('api/_lib/appActions.js', 'AVAILABLE_APPS');
const nombres = claves('api/subscribe.js', 'APP_NAMES');
const vendibles = ALL_APPS.filter((a) => a.status === 'available');

for (const app of vendibles) {
    check(`${app.key}: tiene prueba`, prueba.includes(app.key));
    check(`${app.key}: tiene precio en el servidor`, !!APP_PRICES[app.key]);
    check(`${app.key}: mismo precio que el Marketplace`, APP_PRICES[app.key]?.CLP === app.priceClp && APP_PRICES[app.key]?.USD === app.priceUsd,
        `${APP_PRICES[app.key]?.CLP}/${APP_PRICES[app.key]?.USD} vs ${app.priceClp}/${app.priceUsd}`);
    check(`${app.key}: tiene nombre para el cobro`, nombres.includes(app.key));
}
for (const k of Object.keys(APP_PRICES)) check(`${k}: con precio y en el Marketplace`, vendibles.some((a) => a.key === k));

console.log(fallas ? `\n${fallas} falla(s)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
