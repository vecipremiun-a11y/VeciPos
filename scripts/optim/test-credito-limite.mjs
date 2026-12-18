// El límite de crédito (fiado) de un cliente, 18-dic-2026.
//
// Kevin: un cliente con límite de $50.000 que ya debe $49.000 pudo anotar
// $2.500. Tiene que salir «Saldo de crédito disponible: $1.000» y no dejar
// anotar más (con la empresa en «Bloquear»). El aviso de que se acerca al tope,
// recién cuando le quedan $5.000 o menos. Y el servidor tiene que contar la
// deuda como la caja: descontando lo que el cliente ya abonó.
//
// Prueba:
//   1) la cuenta del cupo y los textos;
//   2) el servidor (saleCommit) con «Bloquear» y con «Advertir», con abonos.
// Bases locales armadas con las migraciones; no toca ninguna real.
//
//   node scripts/optim/test-credito-limite.mjs

import { createClient } from '@libsql/client';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cupoCredito, textoSinCupo, textoCercaDelTope, AVISO_CREDITO } from '../../src/lib/creditoCliente.js';
import { saleCommit } from '../../api/_lib/salesActions.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const json = (x) => JSON.stringify(x);

// ── 1. La cuenta ────────────────────────────────────────────────────────────
console.log('1. El cupo del cliente');
{
    const c = cupoCredito({ limite: 50000, deuda: 49000, monto: 2500 });
    check('límite $50.000, debe $49.000: le queda $1.000', c.disponible === 1000);
    check('…anotar $2.500 no cabe: se pasa por $1.500', !c.alcanza && c.exceso === 1500 && !c.aviso, json(c));
    check('…el texto dice el saldo disponible', textoSinCupo(c, 2500).startsWith('Saldo de crédito disponible: $1.000.')
        && textoSinCupo(c, 2500).includes('$2.500') && textoSinCupo(c, 2500).includes('límite de crédito de $50.000'), textoSinCupo(c, 2500));
    const justo = cupoCredito({ limite: 50000, deuda: 49000, monto: 1000 });
    check('anotar justo lo que le queda ($1.000) sí cabe, y avisa que llega al tope', justo.alcanza && justo.quedaria === 0 && justo.aviso
        && textoCercaDelTope(justo).includes('llega justo a su límite'), json(justo));
    const lejos = cupoCredito({ limite: 50000, deuda: 10000, monto: 5000 });
    check('lejos del tope (le quedarían $35.000): no avisa nada', lejos.alcanza && !lejos.aviso && textoCercaDelTope(lejos) === '');
    const borde = cupoCredito({ limite: 50000, deuda: 40000, monto: 5000 });
    check(`le quedarían $${AVISO_CREDITO.toLocaleString('es-CL')} justo: recién ahí avisa`, borde.aviso && textoCercaDelTope(borde) === 'Después de esta venta le quedan $5.000 de crédito (límite $50.000).', textoCercaDelTope(borde));
    const casi = cupoCredito({ limite: 50000, deuda: 40000, monto: 4999 });
    check('…con $5.001 no', !casi.aviso);
    check('sin límite (0): no hay cupo que revisar', cupoCredito({ limite: 0, deuda: 99999, monto: 1 }) === null);
    check('ya pasado del límite (debe $85.956): le queda $0 y nada cabe', (() => { const x = cupoCredito({ limite: 50000, deuda: 85956, monto: 1 }); return x.disponible === 0 && !x.alcanza; })());
    check('una venta por peso no se pasa del tope por una fracción ($1.000,4 con $1.000 disponibles)', cupoCredito({ limite: 50000, deuda: 49000, monto: 1000.4 }).alcanza);
}

// ── 2. En el servidor ───────────────────────────────────────────────────────
console.log('2. El servidor (saleCommit)');
async function base(modo) {
    const dir = mkdtempSync(join(tmpdir(), 'credito-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    await db.executeMultiple(readFileSync('migrations/0000_base_schema.sql', 'utf8'));
    for (const m of ['0012_sales_register_id.sql', '0021_sales_client_sale_id.sql']) {
        try { await db.executeMultiple(readFileSync('migrations/' + m, 'utf8')); } catch { /* ya existe */ }
    }
    await db.executeMultiple(`
        INSERT INTO companies (id, name, inventory_adjustment_mode, credit_block_mode) VALUES ('acme', 'Acme', 0, '${modo}');
        INSERT INTO users (id, username, password, name, role, company_id) VALUES (7, 'caja1', 'x', 'Caja Uno', 'Caja', 'acme');
        INSERT INTO products (id, company_id, name, sku, price, cost, stock, tax_rate, unit, category)
          VALUES (1, 'acme', 'Pan', 'PAN', 500, 300, 1000, 19, 'Und', 'General');
        INSERT INTO clients (id, name, company_id, credit_limit, credit_enabled, client_status) VALUES (1, 'Cliente', 'acme', 50000, 1, 'active');
    `);
    return db;
}
const session = { uid: 7, username: 'caja1' };
const deuda = (db, total, abonado = 0, status = 'pending') => db.execute({
    sql: `INSERT INTO sales (date, total, items, payment_method, status, client_id, company_id, amount_paid)
          VALUES (?, ?, '[]', 'Crédito', ?, 1, 'acme', ?)`,
    args: [new Date().toISOString(), total, status, abonado],
});
let n = 0;
const fiado = (db, monto) => saleCommit(db, 'acme', session, {
    sale: {
        items: [{ id: 1, name: 'Pan', quantity: monto / 500, price: 500, cost: 300, tax_rate: 19, discountPercent: 0 }],
        total: monto, summary: 'test', paymentMethod: 'Crédito', paymentDetails: {},
        client: { id: 1, name: 'Cliente' }, clientSaleId: `c${++n}`,
    },
});
{
    const db = await base('block');
    await deuda(db, 49000);
    const r = await fiado(db, 2500);
    check('«Bloquear»: debe $49.000 y anota $2.500 → no entra', r.success === false && r.error === 'CREDIT_LIMIT_EXCEEDED', json(r));
    check('…y dice «Saldo de crédito disponible: $1.000»', /^Saldo de crédito disponible: \$1\.000\./.test(r.message || ''), r.message);
    check('…el mensaje lo sigue entendiendo la pantalla de ventas sin sincronizar', /límite de crédito/i.test(r.message || ''));
    const ok = await fiado(db, 1000);
    check('…anotar justo $1.000 sí entra', ok.success === true, json(ok));
    const otra = await fiado(db, 500);
    check('…y ya en el tope, nada más', otra.success === false && /disponible: \$0\./.test(otra.message || ''), otra.message);
}
{
    const db = await base('block');
    await deuda(db, 49000, 10000);   // abonó $10.000: debe $39.000
    const r = await fiado(db, 2500);
    check('con abonos: debe $39.000 de verdad, así que $2.500 entra (antes contaba $49.000 y lo frenaba)', r.success === true, json(r));
    await deuda(db, 8000, 8000, 'pending');   // pagada entera pero sin marcar: no es deuda
    await deuda(db, 9000, 0, 'paid');
    await deuda(db, 9000, 0, 'cancelled');
    const r2 = await fiado(db, 8500);
    check('…lo pagado o anulado no cuenta: le quedan $8.500 y caben', r2.success === true, json(r2));
    const r3 = await fiado(db, 500);
    check('…y con eso llegó al tope', r3.success === false && /disponible: \$0\./.test(r3.message || ''), r3.message);
}
{
    const db = await base('warn');
    await deuda(db, 49000);
    const r = await fiado(db, 2500);
    check('«Advertir»: entra igual (como lo eligió la empresa)', r.success === true, json(r));
    check('…con el aviso del saldo disponible', /^Saldo de crédito disponible: \$1\.000\./.test(r.creditWarning || ''), r.creditWarning);
}

console.log(fallas ? `\n${fallas} FALLAS` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
