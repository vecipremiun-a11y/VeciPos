// VECI cuadra inventario (Kevin, 11-dic-2026: «cuádrame en 0 los demás productos de
// Coca Cola, menos los 30 que ya cuadré a mano en el control General»).
//
// Prueba la herramienta cuadrarInventario (prepara, no escribe) y controlBulk (lo que
// corre al confirmar): que deje el mismo rastro que el control hecho a mano, que no
// toque lo ya contado ni otra empresa, y que no se salte permisos.
//
// Contra una base local con las migraciones. No toca ninguna base real ni OpenAI.
//
//   node scripts/optim/test-cuadrar-inventario.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepararAccion } from '../../api/_lib/asistenteAcciones.js';
import { inventoryActions } from '../../api/_lib/inventoryActions.js';
import { consultar } from '../../api/_lib/asistenteConsultas.js';
import { definirHerramientas } from '../../api/ai/consultar.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const dir = mkdtempSync(join(tmpdir(), 'cuadrar-'));
const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
    for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
        try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
    }
}
const q = (sql, args = []) => db.execute({ sql, args });
const fila = async (sql, args = []) => (await q(sql, args)).rows[0];
const n = async (sql, args = []) => Number(Object.values((await q(sql, args)).rows[0])[0]);
const KEVIN = { uid: 1, username: 'kevin' };
const BODEGA = { uid: 2, username: 'bodega' };
const P = (params, ses = KEVIN) => prepararAccion('cuadrarInventario', db, 'acme', ses, {
    nombre: null, productos: [], proveedorId: null, categoria: null, contadoParaTodos: null, excluirControles: [], excluirProductos: [], ...params,
}, { moneda: 'CLP', hoy: '2026-12-11' });
const foto = async () => {
    const tablas = (await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows.map((x) => x.name);
    const r = await db.batch(tablas.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM ${t}`), 'read');
    return JSON.stringify([r.map((x) => [x.rows[0].t, Number(x.rows[0].n)]), (await q('SELECT id, stock FROM products ORDER BY id')).rows]);
};

try {
    await q("INSERT INTO companies (id, name) VALUES ('acme','Acme'),('otra','Otra')");
    await q("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'kevin','x','Kevin','user','acme'),(2,'bodega','x','Bodega','user','acme')");
    await q("INSERT INTO user_companies VALUES (1,'acme','owner'),(2,'acme','Bodeguero')");
    await q("INSERT INTO role_permissions (company_id, role, permission, granted) VALUES ('acme','Bodeguero','ai.use',1),('acme','Bodeguero','inventory_control.view',1)");
    await q("INSERT INTO suppliers (id, name, status, company_id) VALUES (1,'Coca Cola','active','acme'),(2,'Coca Cola','active','otra'),(3,'Soprole','active','acme')");
    // 6 de Coca Cola: 2 ya contados en «General» (id 1 y 2), 4 por cuadrar en 0
    // (uno ya está en 0 y uno tiene stock negativo). Más uno de otro proveedor y uno
    // de Coca Cola de OTRA empresa.
    await q(`INSERT INTO products (id, name, price, stock, cost, unit, supplier, category, company_id, sku) VALUES
        (1, 'Coca Cola 591cc', 1300, 13, 1083, 'Und', 'Coca Cola', 'Bebidas', 'acme', 'SKU1'),
        (2, 'Coca Cola 1Lt', 1100, 33, 833, 'Und', 'Coca Cola', 'Bebidas', 'acme', 'SKU2'),
        (3, 'Fanta 2Lt', 2200, 12, 1500, 'Und', 'Coca Cola', 'Bebidas', 'acme', 'SKU3'),
        (4, 'Sprite 3Lt', 2900, 5, 2000, 'Und', 'Coca Cola', 'Bebidas', 'acme', 'SKU4'),
        (5, 'Andina Del Valle 1.75lt', 2000, 0, 1389, 'Und', 'Coca Cola', 'Bebidas', 'acme', 'SKU5'),
        (6, 'Vital con Gas 1.6lt', 1500, -2, 1017, 'Und', 'coca cola', 'Bebidas', 'acme', 'SKU6'),
        (7, 'Yogur', 450, 40, 280, 'Und', 'Soprole', 'Lácteos', 'acme', 'SKU7'),
        (8, 'Papa', 1200, 3.5, 700, 'Kg', 'Soprole', 'Verduras', 'acme', 'SKU8'),
        (9, 'Coca Cola de otra', 1, 99, 1, 'Und', 'Coca Cola', 'Bebidas', 'otra', 'SKU9')`);
    await q("INSERT INTO inventory_controls (id, company_id, user_id, user_name, name, type, status, total_products, counted_products, started_at, created_at) VALUES (58, 'acme', 1, 'kevin', 'General', 'complete', 'completed', 9, 2, '2026-12-11T18:29:00Z', '2026-12-11T18:29:00Z'), (70, 'otra', 1, 'x', 'De otra', 'free', 'completed', 1, 1, '2026-12-11T18:29:00Z', '2026-12-11T18:29:00Z')");
    await q("INSERT INTO inventory_control_items (control_id, product_id, product_name, system_stock, counted_stock, difference, cost, counted_at) VALUES (58, 1, 'Coca Cola 591cc', 14, 13, -1, 1083, '2026-12-11T18:30:00Z'), (58, 2, 'Coca Cola 1Lt', 255, 33, -222, 833, '2026-12-11T18:31:00Z')");
    const antes = await foto();

    // ══ 1. Lo que pidió Kevin ══
    let r = await P({ proveedorId: 1, contadoParaTodos: 0, excluirControles: [58] });
    const p = r.propuesta;
    const fil = (k) => p?.filas.find(([x]) => x === k)?.[1];
    check('propuesta: 4 productos, 2 afuera por el control General', fil('Productos') === '4' && /^2, ya contados en «General»/.test(fil('Quedan afuera')), JSON.stringify(p?.filas || r));
    check('cambian 3 (Fanta, Sprite y Vital negativo); Andina ya estaba en 0', fil('Cambian de stock') === '3' && fil('Ya estaban bien') === '1');
    check('faltante = 12×1.500 + 5×2.000 = $28.000; sobrante = 2×1.017 = $2.034', fil('Faltante al costo') === '$28.000' && fil('Sobrante al costo') === '$2.034', `${fil('Faltante al costo')} / ${fil('Sobrante al costo')}`);
    check('la tarjeta lista solo los que cambian, del que más plata mueve', JSON.stringify(p.items.map((i) => i.nombre)) === '["Fanta 2Lt","Sprite 3Lt","Vital con Gas 1.6lt"]' && p.items[0].cambio === '12 → 0 (-12)' && p.items[2].cambio === '-2 → 0 (+2)', JSON.stringify(p.items));
    check('el proveedor se compara sin mayúsculas («coca cola» entra)', p.datos.items.some((i) => i.productId === 6));
    check('avisa del stock negativo y de que toma el proveedor de la ficha', p.avisos.some((a) => /1 producto tenía stock negativo/.test(a)) && p.avisos.some((a) => /como proveedor a Coca Cola/.test(a)), JSON.stringify(p.avisos));
    check('nombre automático y tipo «por proveedor»', p.datos.name === 'Coca Cola (VECI, 2026-12-11)' && p.datos.type === 'supplier' && p.datos.category === 'Coca Cola');
    check('nada de otra empresa ni de otro proveedor', !p.datos.items.some((i) => [7, 8, 9].includes(i.productId)));
    check('preparar no escribe NADA en la base', await foto() === antes, 'cambió');

    // ══ 2. Lo que falta se pregunta ══
    check('sin productos ni grupo: pregunta qué contar', /qué productos contar/.test((await P({})).faltan?.[0] || ''));
    check('grupo sin lo contado: pregunta cuánto', /cuánto quedó contado/.test((await P({ proveedorId: 1 })).faltan?.[0] || ''));
    check('proveedor que no existe (o de otra empresa): ofrece la lista', (await P({ proveedorId: 2, contadoParaTodos: 0 })).opciones?.proveedores?.length === 2);
    check('control para dejar afuera que no existe (o de otra empresa): lo dice', /no existe/.test((await P({ proveedorId: 1, contadoParaTodos: 0, excluirControles: [70] })).error || ''));
    check('producto por unidad con decimales: pregunta', /sin decimales/.test((await P({ productos: [{ productoId: 7, contado: 2.5 }] })).faltan?.[0] || ''));
    check('por kilo sí acepta decimales', (await P({ productos: [{ productoId: 8, contado: 2.75 }] })).propuesta?.datos.items[0].countedStock === 2.75);
    check('producto de otra empresa: no', /No existe/.test((await P({ productos: [{ productoId: 9, contado: 0 }] })).error || ''));
    check('negativo: no', Boolean((await P({ productos: [{ productoId: 7, contado: -1 }] })).faltan));
    check('sin lo contado de un producto: pregunta', /cuánto se contó de "Yogur"/.test((await P({ productos: [{ productoId: 7, contado: null }] })).faltan?.[0] || ''));
    r = await P({ proveedorId: 1, contadoParaTodos: 0, excluirControles: [58], excluirProductos: [4] });
    check('«menos Sprite»: queda fuera del conteo y se informa', !r.propuesta.datos.items.some((i) => i.productId === 4) && r.propuesta.filas.find(([k]) => k === 'Sacados a pedido')?.[1] === '1' && r.propuesta.filas.find(([k]) => k === 'Productos')[1] === '3', JSON.stringify(r.propuesta?.filas));
    check('si no queda nada por contar: lo dice', /No queda ningún producto/.test((await P({ proveedorId: 1, contadoParaTodos: 0, excluirControles: [58], excluirProductos: [3, 4, 5, 6] })).error || ''));
    r = await P({ productos: [{ productoId: 3, contado: 4 }], proveedorId: 1, contadoParaTodos: 0, excluirControles: [58] });
    check('lo nombrado uno por uno manda sobre el grupo', r.propuesta.datos.items.find((i) => i.productId === 3).countedStock === 4 && r.propuesta.datos.type === 'free');
    check('sin permiso de control de inventario: no prepara', /no tiene permiso/.test((await P({ proveedorId: 1, contadoParaTodos: 0 }, BODEGA)).error || ''));

    // ══ 3. Confirmar: el mismo rastro que el control a mano ══
    check('controlBulk sin permiso: no', (await inventoryActions.controlBulk(db, 'acme', BODEGA, p.datos)).success === false && await foto() === antes);
    // Entre la propuesta y el «sí» se vendieron 2 Sprite: la diferencia sale contra el stock de ese momento.
    await q('UPDATE products SET stock = 3 WHERE id = 4');
    r = await inventoryActions.controlBulk(db, 'acme', KEVIN, { ...p.datos, items: [...p.datos.items, { productId: 9, countedStock: 0 }] });
    check('se guarda', r.success === true, JSON.stringify(r));
    const ctl = await fila('SELECT * FROM inventory_controls WHERE id = ?', [r.controlId]);
    check('control terminado, con su nombre y 4 productos', ctl.status === 'completed' && ctl.name === p.datos.name && Number(ctl.counted_products) === 4 && Number(ctl.total_products) === 4 && ctl.completed_at, JSON.stringify(ctl));
    check('stock en 0 de los 4; los ya contados, otro proveedor y otra empresa, intactos',
        JSON.stringify((await q('SELECT id, stock FROM products ORDER BY id')).rows.map((x) => [Number(x.id), Number(x.stock)])) === '[[1,13],[2,33],[3,0],[4,0],[5,0],[6,0],[7,40],[8,3.5],[9,99]]');
    const sprite = await fila('SELECT system_stock, difference FROM inventory_control_items WHERE control_id = ? AND product_id = 4', [r.controlId]);
    check('Sprite: la diferencia es contra el stock al confirmar (3), no el de la propuesta (5)', Number(sprite.system_stock) === 3 && Number(sprite.difference) === -3, JSON.stringify(sprite));
    check('ajustes de stock solo de los que cambiaron, con motivo control_inventario', await n("SELECT COUNT(*) FROM stock_adjustments WHERE reason = 'control_inventario'") === 3);
    check('auditoría: uno por producto, marcado VECI', await n("SELECT COUNT(*) FROM audit_logs WHERE action = 'INVENTORY_CONTROL' AND json_extract(details, '$.via') = 'VECI'") === 4);
    check('el Reporte del control da lo mismo: 1 cuadrado, 2 faltantes, 1 sobrante', r.stats.matched === 1 && r.stats.missing === 2 && r.stats.surplus === 1 && r.stats.missingValue === 12 * 1500 + 3 * 2000, JSON.stringify(r.stats));
    const lee = await consultar(db, 'acme', { tema: 'conteos', desde: null, hasta: null, agrupar: [], filtros: [{ campo: 'control_id', operador: 'igual', valor: String(r.controlId) }], ordenar: null, ascendente: false, limite: null }, { tz: 'America/Santiago' });
    check('VECI lo puede leer después en «conteos»', lee.totales?.contados === 4 && lee.totales.cuadrados === 1, JSON.stringify(lee.totales || lee));
    check('pending_adjustment se apaga al contar', await n('SELECT COUNT(*) FROM products WHERE id IN (3,4,5,6) AND pending_adjustment = 1') === 0);

    // ══ 4. Bordes de controlBulk ══
    check('sin productos: no crea nada', (await inventoryActions.controlBulk(db, 'acme', KEVIN, { name: 'x', items: [] })).success === false);
    const ctlAntes = await n('SELECT COUNT(*) FROM inventory_controls');
    check('solo productos de otra empresa: no crea nada', (await inventoryActions.controlBulk(db, 'acme', KEVIN, { name: 'x', items: [{ productId: 9, countedStock: 0 }] })).success === false && await n('SELECT COUNT(*) FROM inventory_controls') === ctlAntes);
    check('más de 500: no', /hasta 500/.test((await inventoryActions.controlBulk(db, 'acme', KEVIN, { name: 'x', items: Array.from({ length: 501 }, (_, i) => ({ productId: i + 1, countedStock: 0 })) })).error || ''));
    // Un producto con un renglón ya en este control (UNIQUE control_id+product_id) no puede pasar: se fuerza un fallo a mitad.
    await q('CREATE TRIGGER falla_a_mitad BEFORE UPDATE OF stock ON products WHEN NEW.id = 8 BEGIN SELECT RAISE(ABORT, \'falla de prueba\'); END');
    const antesFalla = (await q('SELECT id, stock FROM products ORDER BY id')).rows.map((x) => Number(x.stock)).join();
    r = await inventoryActions.controlBulk(db, 'acme', KEVIN, { name: 'Con falla', items: [{ productId: 7, countedStock: 10 }, { productId: 8, countedStock: 1 }] });
    const anulado = await fila("SELECT status, counted_products FROM inventory_controls WHERE name = 'Con falla'");
    check('si falla a mitad: ningún stock cambia y el control queda anulado', r.success === false && (await q('SELECT id, stock FROM products ORDER BY id')).rows.map((x) => Number(x.stock)).join() === antesFalla && anulado.status === 'cancelled' && Number(anulado.counted_products) === 0 && await n("SELECT COUNT(*) FROM inventory_control_items ci JOIN inventory_controls k ON k.id = ci.control_id WHERE k.name = 'Con falla'") === 0, JSON.stringify({ r, anulado }));
    await q('DROP TRIGGER falla_a_mitad');

    // ══ 5. VECI la tiene, con esquema estricto ══
    const h = definirHerramientas().find((x) => x.name === 'cuadrarInventario');
    check('VECI tiene la herramienta, con todos sus parámetros obligatorios', h && h.strict && JSON.stringify(h.parameters.required) === JSON.stringify(Object.keys(h.parameters.properties)), JSON.stringify(h?.parameters?.required));
} finally {
    db.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows la suelta después */ }
}
console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
