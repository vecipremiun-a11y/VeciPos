// Cajas de compra (migración 0048): en qué bulto llega cada producto.
//
// Kevin, 13-dic-2026: el pedido sale en unidades y al proveedor se le pide en
// cajas — Coca Cola 1Lt de a 10, Sprite 1.5Lt de a 6. Prueba:
//   1) la deducción con compras reales de su base (copiadas a mano);
//   2) la pantalla «Cajas de compra»: sugerencias por proveedor y guardado;
//   3) la ficha: empaque y mínimo al crear y al editar, sin pisar lo demás;
//   4) sin la migración: todo sigue funcionando con solo units_per_box.
//
// Corre contra bases locales armadas con las migraciones. No toca ninguna real.
//
//   node scripts/optim/test-cajas-compra.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deducirCaja } from '../../src/lib/cajasCompra.js';
import { cajasCompraActions } from '../../api/_lib/cajasCompraActions.js';
import { productCreate, productUpdate } from '../../api/data/actions.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};

// Base local con las migraciones hasta `hasta` (sin incluirla, para probar sin 0048).
async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'cajas-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    // Base descartable: sin esperar al disco en cada sentencia (diez veces más rápido).
    await db.execute('PRAGMA synchronous=OFF');
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < hasta).sort()) {
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute("INSERT INTO companies (id, name) VALUES ('acme','Acme')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner')");
    // Una cajera sin permiso de editar productos.
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (2,'c','x','Cajera','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (2,'acme','cashier')");
    return db;
}
const KEVIN = { uid: 1, username: 'Kevin' };
const CAJERA = { uid: 2, username: 'Cajera' };

async function producto(db, nombre, proveedor, { unit = 'Und', caja = 0 } = {}) {
    const r = await db.execute({
        sql: `INSERT INTO products (company_id, name, sku, price, cost, stock, supplier, category, unit, units_per_box)
              VALUES ('acme', ?, ?, 1000, 700, 5, ?, 'Bebidas', ?, ?) RETURNING id`,
        args: [nombre, `sku-${nombre}`, proveedor, unit, caja],
    });
    return Number(r.rows[0].id);
}
// Compras de la más vieja a la más nueva (la fecha sube con cada una).
async function compras(db, id, cantidades) {
    let dia = 1;
    for (const q of cantidades) {
        const fecha = `2026-${String(Math.ceil(dia / 28)).padStart(2, '0')}-${String(((dia - 1) % 28) + 1).padStart(2, '0')}`;
        await db.execute({
            sql: `INSERT INTO purchase_items (purchase_id, company_id, product_id, name, quantity, cost, purchase_date, created_at)
                  VALUES (?, 'acme', ?, 'x', ?, 700, ?, ?)`,
            args: [1000 + dia, id, q, fecha, fecha],
        });
        dia++;
    }
}

// ── 1. La deducción ────────────────────────────────────────────────────────
console.log('1. La caja sale de las compras (datos reales de Kevin, de la más nueva a la más vieja)');
const cc1 = deducirCaja([30, 30, 30, 30, 20, 30, 30, 30]);
check('Coca Cola 1Lt (30, 20, 30…) → caja de 10, segura', cc1?.unidades === 10 && cc1.segura, JSON.stringify(cc1));
const cc2 = deducirCaja([32, 24, 24, 32, 32, 24, 24, 24]);
check('Coca Cola 2Lt (32 y 24) → caja de 8', cc2?.unidades === 8 && cc2.segura, JSON.stringify(cc2));
const sprite = deducirCaja([6, 6, 6, 6, 6, 6]);
check('Sprite 1.5Lt (siempre 6) → 6, pero no segura (puede ser más de una caja)', sprite?.unidades === 6 && !sprite.segura, JSON.stringify(sprite));
const cc25 = deducirCaja([18, 24, 18, 24, 24, 18]);
check('Coca Cola 2.5Lt (18 y 24) → 6', cc25?.unidades === 6, JSON.stringify(cc25));
const huevo = deducirCaja([720, 720, 900, 900, 540, 540, 540, 540]);
check('Huevos (720, 900, 540) → 180, la caja que ya tenía guardada', huevo?.unidades === 180, JSON.stringify(huevo));
check('un error de tipeo entre 10 compras no cambia la caja', deducirCaja([30, 30, 20, 30, 31, 30, 30, 20, 30, 30])?.unidades === 10);
check('con 2 compras no sugiere nada', deducirCaja([30, 20]) === null);
check('de a una no hay caja', deducirCaja([1, 1, 2, 1, 1, 3, 1]) === null);
check('cantidades sueltas (7, 3, 5, 11) no dan caja', deducirCaja([7, 3, 5, 11, 4]) === null);
check('kilos con decimales no cuentan', deducirCaja([2.5, 3.2, 1.75, 4.1]) === null);
const vieja = deducirCaja([...Array(20).fill(24), ...Array(30).fill(12)]);
check('manda lo reciente: 20 compras de 24 después de 30 de 12 → 24', vieja?.unidades === 24 && vieja.compras === 20, JSON.stringify(vieja));
check('muestra solo las últimas 8 como prueba', deducirCaja(Array(15).fill(10))?.ultimas.length === 8);

// ── 2. La pantalla ─────────────────────────────────────────────────────────
console.log('\n2. Pantalla «Cajas de compra»');
const db = await base();
const coca1 = await producto(db, 'Coca Cola 1Lt', 'Coca Cola');
const coca2 = await producto(db, 'Coca Cola 2Lt', 'Coca Cola');
const brownie = await producto(db, 'Benedictino 500cc', 'Coca Cola', { caja: 2 }); // guardada mal por el lector
const nuevo = await producto(db, 'Fanta Nueva', 'Coca Cola');
const granel = await producto(db, 'Azúcar granel', 'Coca Cola', { unit: 'Kg' });
const otro = await producto(db, 'Cachantun 1.6Lt', 'CCU');
await compras(db, coca1, [30, 30, 20, 30, 30].reverse());
await compras(db, coca2, [24, 32, 24, 24].reverse());
await compras(db, brownie, [12, 12, 24, 12, 12]);
await compras(db, nuevo, [6]);
await compras(db, granel, [25, 50, 25, 25]);
await compras(db, otro, [6, 6, 6]);

const s = await cajasCompraActions.sugeridas(db, 'acme', KEVIN, { supplierName: 'Coca Cola' });
check('responde con la migración puesta', s.success && s.disponible === true, JSON.stringify(s).slice(0, 200));
const fila = (id) => s.productos.find((p) => p.id === id);
check('trae solo los 5 productos de Coca Cola', s.productos.length === 5, s.productos.map((p) => p.name).join(', '));
check('ordenados por nombre', s.productos.map((p) => p.name).join('|') === 'Azúcar granel|Benedictino 500cc|Coca Cola 1Lt|Coca Cola 2Lt|Fanta Nueva');
check('Coca Cola 1Lt sugiere 10', fila(coca1).sugerida?.unidades === 10);
check('Coca Cola 2Lt sugiere 8', fila(coca2).sugerida?.unidades === 8);
check('lo guardado se ve aparte de lo sugerido (2 guardado, sugiere 12)', fila(brownie).unidades === 2 && fila(brownie).sugerida?.unidades === 12);
check('con una sola compra no sugiere, pero dice cuántas hay', fila(nuevo).sugerida === null && fila(nuevo).compras === 1);
check('lo que va por kilo no sugiere caja', fila(granel).sugerida === null);
check('sin proveedor: error claro', (await cajasCompraActions.sugeridas(db, 'acme', KEVIN, {})).success === false);
check('otra empresa no ve nada', (await cajasCompraActions.sugeridas(db, 'otra', KEVIN, { supplierName: 'Coca Cola' })).productos.length === 0);

const stockAntes = (await db.execute(`SELECT id, stock, price, cost, name FROM products ORDER BY id`)).rows.map((r) => JSON.stringify(r)).join();
const g = await cajasCompraActions.guardar(db, 'acme', KEVIN, { items: [
    { id: coca1, unidades: 10, empaque: 'Caja' },
    { id: coca2, unidades: 8, empaque: null },
    { id: brownie, unidades: 12, empaque: 'Display' },
    { id: otro, unidades: 1, empaque: 'Pack' },          // 1 no es caja: queda sin
    { id: nuevo, unidades: 6, empaque: 'Cualquiera' },   // empaque fuera de la lista → Caja
] });
check('guarda las 5', g.success && g.guardados === 5, JSON.stringify(g));
const leer = async (id) => (await db.execute({ sql: 'SELECT units_per_box, purchase_pack, purchase_min_packs, updated_at FROM products WHERE id = ?', args: [id] })).rows[0];
check('Coca Cola 1Lt: caja de 10', (await leer(coca1)).units_per_box === 10 && (await leer(coca1)).purchase_pack === 'Caja');
check('Benedictino: display de 12 (corrige el 2 del lector)', (await leer(brownie)).units_per_box === 12 && (await leer(brownie)).purchase_pack === 'Display');
check('1 unidad no es caja: queda en 0 y sin empaque', (await leer(otro)).units_per_box === 0 && (await leer(otro)).purchase_pack === null);
check('un empaque inventado no se guarda', (await leer(nuevo)).purchase_pack === null);
check('marca updated_at para que las otras cajas lo bajen', !!(await leer(coca1)).updated_at);
const stockDespues = (await db.execute(`SELECT id, stock, price, cost, name FROM products ORDER BY id`)).rows.map((r) => JSON.stringify(r)).join();
check('no toca stock, precio, costo ni nombre', stockAntes === stockDespues);
check('queda en el registro de auditoría', (await db.execute(`SELECT COUNT(*) n FROM audit_logs WHERE details LIKE '%cajas%'`)).rows[0].n === 1);
const s2 = await cajasCompraActions.sugeridas(db, 'acme', KEVIN, { supplierName: 'Coca Cola' });
check('al volver a abrir se ve lo guardado', s2.productos.find((p) => p.id === coca1).unidades === 10 && s2.productos.find((p) => p.id === brownie).empaque === 'Display');
const sinPermiso = await cajasCompraActions.guardar(db, 'acme', CAJERA, { items: [{ id: coca1, unidades: 99 }] });
check('una cajera sin «editar productos» no puede guardar', sinPermiso.success === false && (await leer(coca1)).units_per_box === 10, JSON.stringify(sinPermiso));
check('no se puede tocar un producto de otra empresa', (await cajasCompraActions.guardar(db, 'otra', KEVIN, { items: [{ id: coca1, unidades: 99 }] })).guardados === 0
    || (await leer(coca1)).units_per_box === 10);
const borrar = await cajasCompraActions.guardar(db, 'acme', KEVIN, { items: [{ id: coca2, unidades: 0 }] });
check('0 borra la caja', borrar.success && (await leer(coca2)).units_per_box === 0);

// ── 3. La ficha del producto ───────────────────────────────────────────────
console.log('\n3. Ficha del producto');
const f1 = await cajasCompraActions.ficha(db, 'acme', KEVIN, { productId: coca1 });
check('la ficha lee lo guardado y la sugerencia', f1.success && f1.disponible && f1.compra.unidades === 10 && f1.compra.empaque === 'Caja' && f1.sugerida?.unidades === 10, JSON.stringify(f1));
check('producto de otra empresa: no encontrado', (await cajasCompraActions.ficha(db, 'otra', KEVIN, { productId: coca1 })).success === false);

const alta = await productCreate(db, 'acme', KEVIN, {
    name: 'Sprite 1.5Lt', sku: 'spr15', price: 1500, cost: 1000, stock: 0, category: 'Bebidas', supplier: 'Coca Cola',
    units_per_box: 6, purchase_pack: 'Display', purchase_min_packs: 2,
});
check('al crear, guarda unidades, empaque y mínimo', alta.success && JSON.stringify(await leer(alta.product.id)).includes('"units_per_box":6,"purchase_pack":"Display","purchase_min_packs":2'), JSON.stringify(await leer(alta.product.id)));
const alta2 = await productCreate(db, 'acme', KEVIN, { name: 'Sin caja', sku: 'sc', price: 100, cost: 50, stock: 0, category: 'Bebidas' });
check('crear sin caja sigue igual que antes', alta2.success && (await leer(alta2.product.id)).units_per_box === 0 && (await leer(alta2.product.id)).purchase_min_packs === 0);

await db.execute({ sql: 'UPDATE products SET stock = 40 WHERE id = ?', args: [alta.product.id] });
const ed = await productUpdate(db, 'acme', KEVIN, alta.product.id, { _parcial: true, purchase_pack: 'Pack', purchase_min_packs: 0 });
const tras = await leer(alta.product.id);
check('editar solo el empaque y el mínimo', ed.success && tras.purchase_pack === 'Pack' && tras.purchase_min_packs === 0 && tras.units_per_box === 6, JSON.stringify(tras));
check('…sin pisar el stock que cambió mientras tanto', (await db.execute({ sql: 'SELECT stock FROM products WHERE id = ?', args: [alta.product.id] })).rows[0].stock === 40);
const ed2 = await productUpdate(db, 'acme', KEVIN, alta.product.id, { _parcial: true, name: 'Sprite 1.5 Lt' });
check('editar otra cosa no toca la caja', ed2.success && (await leer(alta.product.id)).purchase_pack === 'Pack');

// ── 4. Sin la migración 0048 ───────────────────────────────────────────────
console.log('\n4. Sin la migración 0048 (el código sube antes que la migración)');
const vieja48 = await base('0048');
const v1 = await producto(vieja48, 'Coca Cola 1Lt', 'Coca Cola');
await compras(vieja48, v1, [30, 20, 30]);
const sv = await cajasCompraActions.sugeridas(vieja48, 'acme', KEVIN, { supplierName: 'Coca Cola' });
check('la pantalla funciona y avisa que no hay empaque', sv.success && sv.disponible === false && sv.productos[0].sugerida?.unidades === 10, JSON.stringify(sv).slice(0, 200));
const gv = await cajasCompraActions.guardar(vieja48, 'acme', KEVIN, { items: [{ id: v1, unidades: 10, empaque: 'Display' }] });
check('guarda las unidades igual', gv.success && (await vieja48.execute({ sql: 'SELECT units_per_box FROM products WHERE id = ?', args: [v1] })).rows[0].units_per_box === 10, JSON.stringify(gv));
const fv = await cajasCompraActions.ficha(vieja48, 'acme', KEVIN, { productId: v1 });
check('la ficha funciona sin empaque', fv.success && fv.disponible === false && fv.compra.unidades === 10);
const av = await productCreate(vieja48, 'acme', KEVIN, { name: 'X', sku: 'x', price: 1, cost: 1, stock: 0, category: 'Bebidas', purchase_pack: 'Display', purchase_min_packs: 3 });
check('crear un producto con empaque no falla', av.success, JSON.stringify(av).slice(0, 200));
const ev = await productUpdate(vieja48, 'acme', KEVIN, v1, { _parcial: true, purchase_pack: 'Display', price: 1234 });
check('editar con empaque no falla y guarda el resto', ev.success && (await vieja48.execute({ sql: 'SELECT price FROM products WHERE id = ?', args: [v1] })).rows[0].price === 1234, JSON.stringify(ev));

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
