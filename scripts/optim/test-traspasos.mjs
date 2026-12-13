// Traspasos de mercadería entre sucursales (migración 0047, Fase 1: servidor).
//
// Kevin, 12-dic-2026: armar una lista como un pedido, descontar del stock de la
// sucursal que envía y sumar en la que recibe, en dos etapas (Enviado →
// Recibido); también despachar a un destino externo. Si el producto no existe
// en la sucursal que recibe, se crea solo copiando la ficha.
//
// Contra una base local armada con TODAS las migraciones. No toca ninguna base real.
//
//   node scripts/optim/test-traspasos.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transferActions as T, MAX_RENGLONES } from '../../api/_lib/transferActions.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const dir = mkdtempSync(join(tmpdir(), 'traspasos-'));
const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
const sentenciasDe = (f) => readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean);
for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
    for (const s of sentenciasDe(f)) {
        try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
    }
}
const q = (sql, args = []) => db.execute({ sql, args });
const fila = async (sql, args = []) => (await q(sql, args)).rows[0];
const n = async (sql, args = []) => Number(Object.values((await q(sql, args)).rows[0])[0]);
const stock = (id) => n('SELECT stock FROM products WHERE id = ?', [id]);
const foto = async () => {
    const tablas = (await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows.map((x) => x.name);
    const r = await db.batch(tablas.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM ${t}`), 'read');
    return JSON.stringify([r.map((x) => [x.rows[0].t, Number(x.rows[0].n)]),
        (await q('SELECT id, stock FROM products ORDER BY id')).rows, (await q('SELECT id, quantity FROM product_lots ORDER BY id')).rows]);
};
const KEVIN = { uid: 1 };
const BODEGA = { uid: 2 };
const CAJERO = { uid: 3 };
const RECEPTOR = { uid: 4 };
const CAJERO2 = { uid: 5 };

try {
    // ══ Datos ══
    // principal + veci2 (enlazada a principal) = una cuenta. «ajena» es de otro dueño.
    await q(`INSERT INTO companies (id, name, status, parent_company_id, created_at) VALUES
        ('principal', 'Empresa Principal', 'active', NULL, '2026-01-01'),
        ('veci2', 'veci 2', 'active', 'principal', '2026-12-12'),
        ('ajena', 'Otro negocio', 'active', NULL, '2026-02-01')`);
    await q("UPDATE companies SET fantasy_name = 'Bodega Centro' WHERE id = 'veci2'");
    await q(`INSERT INTO users (id, username, password, name, role, company_id) VALUES
        (1,'kevin','x','Kevin','user','principal'), (2,'bodega','x','Bodega','user','principal'),
        (3,'caja','x','Cajero','user','principal'), (4,'recibe','x','Receptor','user','veci2'), (5,'caja2','x','Caja 2','user','veci2')`);
    await q(`INSERT INTO user_companies VALUES (1,'principal','owner'), (1,'veci2','owner'), (2,'principal','Bodeguero'),
        (3,'principal','Caja'), (4,'veci2','Bodeguero'), (5,'veci2','Caja')`);
    // Una fila cualquiera por empresa, y se corren de nuevo los permisos de la
    // 0047: tienen que darle ver/enviar/recibir al Bodeguero de cada empresa.
    await q(`INSERT INTO role_permissions (company_id, role, permission, granted) VALUES
        ('principal','Caja','pos.access',1), ('veci2','Caja','pos.access',1)`);
    for (const s of sentenciasDe('0047_stock_transfers.sql').filter((x) => /^INSERT/i.test(x))) await q(s);
    check('la 0047 le da ver, enviar y recibir al Bodeguero (no anular) en cada empresa',
        await n("SELECT COUNT(*) FROM role_permissions WHERE role = 'Bodeguero' AND permission LIKE 'traspasos.%' AND granted = 1") === 6
        && await n("SELECT COUNT(*) FROM role_permissions WHERE permission = 'traspasos.cancel'") === 0);

    await q(`INSERT INTO categories (id, name, color, company_id, parent_id) VALUES
        (1, 'Líquidos', '#00f', 'principal', NULL), (2, 'Bebidas', '#f00', 'principal', 1), (3, 'Verduras', '#0f0', 'principal', NULL)`);
    await q(`INSERT INTO products (id, name, price, stock, cost, unit, supplier, category, company_id, sku, image, tax_rate, extra_taxes) VALUES
        (1, 'Coca Cola 3L', 3500, 20, 2000, 'Und', 'Coca Cola', 'Bebidas', 'principal', '780001', 'data:image/png;base64,AAA', 19, NULL),
        (2, 'Papa', 1200, 10.5, 700, 'Kg', 'Feria', 'Verduras', 'principal', '200002', 'data:image/png;base64,PAPA', 0, NULL),
        (3, 'Fanta 2Lt', 2200, 3, 1500, 'Und', 'Coca Cola', 'Bebidas', 'principal', '780003', NULL, 19, NULL),
        (4, 'Sin código', 500, 5, 100, 'Und', NULL, 'Bebidas', 'principal', '', NULL, 0, NULL),
        (5, 'Agua 1,5L', 900, 50, 300, 'Und', 'Cachantun', 'Líquidos', 'principal', '780005', NULL, 19, '[{"nombre":"ILA","tasa":10}]'),
        (6, 'Pan amasado', 2000, 8, 900, 'Kg', NULL, 'Panadería', 'principal', '780006', NULL, 0, NULL),
        (101, 'Coca 3 litros', 3600, 2, 0, 'Und', 'Coca Cola', 'Bebidas', 'veci2', '780001', NULL, 19, NULL),
        (106, 'Pan amasado', 2000, 1, 900, 'Und', NULL, 'Panadería', 'veci2', '780006', NULL, 0, NULL),
        (201, 'Coca de otro', 1, 99, 1, 'Und', NULL, 'X', 'ajena', '780001', NULL, 0, NULL)`);
    // Coca: 13 en lotes (8 vencen antes), 7 sueltos.
    await q(`INSERT INTO product_lots (id, product_id, batch_number, expiry_date, quantity, cost, supplier_name, company_id, initial_quantity, created_at) VALUES
        (1, 1, 'L-ENE', '2027-01-10', 5, 1900, 'Coca Cola', 'principal', 5, '2026-11-01'),
        (2, 1, 'L-DIC', '2026-12-20', 8, 1950, 'Coca Cola', 'principal', 8, '2026-11-01'),
        (3, 6, 'P-1', '2026-12-13', 8, 900, NULL, 'principal', 8, '2026-12-12')`);
    await q("INSERT INTO product_presentations (id, company_id, product_id, name, barcode, units, price, is_active) VALUES (1, 'principal', 5, 'Caja 12', 'CAJA780005', 12, 9000, 1)");
    await q("UPDATE companies SET inventory_adjustment_mode = 0 WHERE id IN ('principal', 'veci2')");

    // ══ 1. A quién se puede enviar ══
    let r = await T.inicio(db, 'principal', KEVIN);
    check('destinos: solo la sucursal de la cuenta, con su nombre de fantasía (ni la propia ni la ajena)',
        r.success && JSON.stringify(r.destinos) === '[{"id":"veci2","nombre":"Bodega Centro"}]', JSON.stringify(r));
    r = await T.inicio(db, 'veci2', KEVIN);
    check('desde la sucursal se puede devolver a la principal', r.destinos?.[0]?.id === 'principal');
    r = await T.inicio(db, 'principal', KEVIN);
    check('trae las categorías (con su árbol) y los proveedores de esta sucursal para los filtros',
        r.categorias.length === 3 && r.categorias.find((c) => c.name === 'Bebidas')?.parent_id === 1
        && JSON.stringify(r.proveedores) === '["Cachantun","Coca Cola","Feria"]', JSON.stringify([r.categorias, r.proveedores]));
    r = await T.inicio(db, 'principal', CAJERO);
    check('el cajero sin permiso no ve destinos', r.success === false && /permiso/.test(r.error));

    // ══ 2. Buscador ══
    r = await T.buscar(db, 'principal', KEVIN, { texto: 'coca' });
    check('buscar «coca» trae la Coca de esta sucursal y no la de otra', r.productos.length === 1 && r.productos[0].id === 1 && !('image' in r.productos[0]) && r.productos[0].has_image === 1);
    r = await T.buscar(db, 'principal', KEVIN, { categoria: 'Líquidos' });
    check('la categoría trae su rama entera (Líquidos incluye Bebidas)', r.productos.map((p) => p.id).sort().join() === '1,3,4,5', r.productos.map((p) => p.id).join());
    r = await T.buscar(db, 'principal', KEVIN, { proveedor: 'coca cola', conStock: true });
    check('proveedor sin mayúsculas + solo con stock', r.productos.map((p) => p.id).sort().join() === '1,3');
    r = await T.buscar(db, 'principal', KEVIN, { texto: 'CAJA780005', categoria: 'Verduras' });
    check('el código de la caja trae su producto con la caja elegida, sin mirar los otros filtros',
        r.porCaja?.presentacionId === 1 && r.productos[0]?.id === 5 && r.productos[0].cajas[0]?.unidades === 12, JSON.stringify(r));
    r = await T.stockDestino(db, 'principal', KEVIN, { destCompanyId: 'veci2', skus: ['780001', '200002'] });
    check('stock en destino por SKU (la papa allá no existe)', r.stock['780001']?.stock === 2 && !r.stock['200002']);
    r = await T.stockDestino(db, 'principal', KEVIN, { destCompanyId: 'ajena', skus: ['780001'] });
    check('no se puede mirar el stock de una empresa ajena', r.success === false);

    // ══ 3. Lo que no se deja enviar (y no cambia nada) ══
    const antes = await foto();
    const E = (items, extra = {}, ses = KEVIN, empresa = 'principal') => T.enviar(db, empresa, ses, { destCompanyId: 'veci2', items, ...extra });
    r = await E([{ productId: 1, cantidad: 1 }], {}, CAJERO);
    check('el cajero no puede enviar', r.success === false && /permiso/.test(r.error));
    r = await E([{ productId: 3, cantidad: 5 }]);
    check('sin el modo ajuste no se manda más de lo que hay', r.success === false && /No alcanza el stock: Fanta 2Lt \(hay 3, mandas 5\)/.test(r.error), r.error);
    r = await E([{ productId: 1, cantidad: 1.5 }]);
    check('por unidad no lleva decimales', r.success === false && /sin decimales/.test(r.error));
    r = await E([{ productId: 4, cantidad: 1 }]);
    check('sin SKU no se puede mandar a una sucursal (no habría cómo encontrarlo allá)', r.success === false && /no tiene código/.test(r.error));
    r = await E([{ productId: 1, cantidad: 1 }], { destCompanyId: 'ajena' });
    check('no se puede mandar a una empresa de otra cuenta', r.success === false && /no es de tu cuenta/.test(r.error));
    r = await E([{ productId: 1, cantidad: 1 }], { destCompanyId: 'principal' });
    check('ni a la misma sucursal', r.success === false && /misma sucursal/.test(r.error));
    r = await E([{ productId: 201, cantidad: 1 }]);
    check('un producto de otra empresa no se encuentra', r.success === false && /ya no existe/.test(r.error));
    r = await E([]);
    check('lista vacía', r.success === false && /vacía/.test(r.error));
    r = await E(Array.from({ length: MAX_RENGLONES + 1 }, (_, i) => ({ productId: 1000 + i, cantidad: 1 })));
    check(`más de ${MAX_RENGLONES} productos no`, r.success === false && /hasta 300/.test(r.error));
    r = await E([{ productId: 1, cantidad: 1 }], { destCompanyId: null, destExterno: { nombre: '' } });
    check('externo sin nombre no', r.success === false && /a quién se envía/.test(r.error));
    r = await E([{ productId: 1, cantidad: 1 }], { destCompanyId: null, destExterno: { nombre: 'Don Pepe', rut: '11.111.111-2' } });
    check('externo con RUT inválido no', r.success === false && /RUT/.test(r.error));
    check('nada de eso cambió la base', await foto() === antes);

    // ══ 4. Enviar a la sucursal ══
    r = await E([{ productId: 1, cantidad: 12 }, { productId: 2, cantidad: 2.5 }, { productId: 5, cantidad: 2, presentacionId: 1 }],
        { notas: 'Para el fin de semana', clientKey: 'clave-1' }, BODEGA);
    check('el Bodeguero envía: traspaso N° 1 en tránsito', r.success && r.transfer.number === 1 && r.transfer.status === 'sent' && r.transfer.destName === 'Bodega Centro', JSON.stringify(r));
    const t1 = r.transfer.id;
    check('totales: 3 productos, 38,5 unidades, $32.950 al costo (12×2.000 + 2,5×700 + 24×300)',
        r.transfer.itemsCount === 3 && r.transfer.totalUnits === 38.5 && r.transfer.totalCost === 32950, JSON.stringify(r.transfer));
    check('devuelve lo que se movió para la pantalla y la tienda', JSON.stringify(r.changes) === '[{"productId":1,"qty":12},{"productId":2,"qty":2.5},{"productId":5,"qty":24}]');
    check('origen descontado: Coca 20→8, Papa 10,5→8, Agua 50→26 (2 cajas de 12)', await stock(1) === 8 && await stock(2) === 8 && await stock(5) === 26);
    check('nada se sumó todavía en la sucursal que recibe', await stock(101) === 2);
    check('lotes: primero el que vence en diciembre (8→0) y después el de enero (5→1)',
        await n('SELECT quantity FROM product_lots WHERE id = 2') === 0 && await n('SELECT quantity FROM product_lots WHERE id = 1') === 1);
    const itCoca = await fila('SELECT * FROM stock_transfer_items WHERE transfer_id = ? AND product_id = 1', [t1]);
    const lotesCoca = JSON.parse(itCoca.lots);
    check('el renglón guarda los lotes que salieron, con su vencimiento',
        lotesCoca.length === 2 && lotesCoca[0].vence === '2026-12-20' && lotesCoca[0].cantidad === 8 && lotesCoca[1].cantidad === 4, itCoca.lots);
    const itAgua = await fila('SELECT * FROM stock_transfer_items WHERE transfer_id = ? AND product_id = 5', [t1]);
    check('el agua guarda la caja para el documento (2 × Caja 12 = 24)', itAgua.quantity === 24 && itAgua.presentation_name === 'Caja 12' && itAgua.presentation_qty === 2);
    const aj = (await q("SELECT product_id, old_stock, new_stock, difference, user_name FROM stock_adjustments WHERE reason = 'traspaso_salida' ORDER BY product_id")).rows;
    check('un ajuste «traspaso_salida» por producto, con el stock de antes y el de después',
        aj.length === 3 && aj[0].old_stock === 20 && aj[0].new_stock === 8 && aj[0].difference === -12 && aj[0].user_name === 'Bodega', JSON.stringify(aj));
    check('producto y lotes quedan marcados como cambiados (para las otras cajas)',
        !!(await fila('SELECT updated_at FROM products WHERE id = 1')).updated_at && !!(await fila('SELECT updated_at FROM product_lots WHERE id = 2')).updated_at);
    check('queda en la auditoría', await n("SELECT COUNT(*) FROM audit_logs WHERE action = 'TRANSFER_SENT' AND company_id = 'principal'") === 1);

    // Doble clic / reintento con la misma clave.
    r = await E([{ productId: 1, cantidad: 12 }], { clientKey: 'clave-1' }, BODEGA);
    check('reintento con la misma clave: devuelve el N° 1, no descuenta otra vez', r.success && r.duplicated && r.transfer.number === 1 && await stock(1) === 8);

    // ══ 5. Destino externo y modo ajuste ══
    r = await E([{ productId: 4, cantidad: 2 }], { destCompanyId: null, destExterno: { nombre: 'Restorán Don Pepe', rut: '11.111.111-1', direccion: 'Calle 1' } });
    check('a un externo: sin SKU se puede, y el RUT queda normalizado', r.success && r.transfer.number === 2 && r.transfer.destCompanyId === null && await stock(4) === 3, JSON.stringify(r));
    check('el externo guarda nombre, RUT y dirección', JSON.stringify(await fila('SELECT dest_name, dest_rut, dest_address FROM stock_transfers WHERE number = 2 AND company_id = ?', ['principal'])) === '{"dest_name":"Restorán Don Pepe","dest_rut":"11111111-1","dest_address":"Calle 1"}');
    await q("UPDATE companies SET inventory_adjustment_mode = 1 WHERE id = 'principal'");
    r = await E([{ productId: 3, cantidad: 5 }], { destCompanyId: null, destExterno: { nombre: 'Feria' } });
    check('con el modo ajuste sí se puede mandar más de lo que hay (queda en -2, como la venta)', r.success && await stock(3) === -2);
    await q("UPDATE companies SET inventory_adjustment_mode = 0 WHERE id = 'principal'");

    // ══ 6. Se adelantó una venta entre la lectura y el envío ══
    // Se simula que la lectura vio más stock del que hay al momento de escribir.
    const lenta = {
        execute: (s) => db.execute(s),
        transaction: (m) => db.transaction(m),
        batch: async (stmts, modo) => {
            const res = await db.batch(stmts, modo);
            if (modo === 'read') for (const row of res[0].rows) if (Number(row.id) === 2) row.stock = 50;
            return res;
        },
    };
    const antesCarrera = await foto();
    r = await T.enviar(lenta, 'principal', KEVIN, { destCompanyId: 'veci2', items: [{ productId: 5, cantidad: 1 }, { productId: 2, cantidad: 20 }] });
    check('la guarda de stock lo ataja y se deshace todo (ni el agua se descuenta)',
        r.success === false && /cambió mientras armabas/.test(r.error) && await foto() === antesCarrera, r.error);

    // ══ 7. Falla a mitad: no queda nada a medias ══
    await q(`CREATE TRIGGER falla_renglon BEFORE INSERT ON stock_transfer_items WHEN NEW.product_id = 3
             BEGIN SELECT RAISE(ABORT, 'falla simulada'); END`);
    const antesFalla = await foto();
    r = await E([{ productId: 5, cantidad: 1 }, { productId: 3, cantidad: 1 }], { destCompanyId: null, destExterno: { nombre: 'X' } });
    await q('DROP TRIGGER falla_renglon');
    check('si un renglón falla, no se guarda el traspaso ni se descuenta nada', r.success === false && await foto() === antesFalla, r.error);

    // ══ 8. Bandeja de la sucursal que recibe ══
    r = await T.porRecibir(db, 'veci2', RECEPTOR);
    check('veci 2 tiene 1 por recibir', r.cantidad === 1);
    check('el cajero de veci 2 no ve el número (sin permiso de recibir)', (await T.porRecibir(db, 'veci2', CAJERO2)).cantidad === 0);
    r = await T.listar(db, 'veci2', RECEPTOR, { bandeja: 'por_recibir' });
    check('la lista dice de dónde viene', r.traspasos.length === 1 && r.traspasos[0].origen_nombre === 'Empresa Principal' && r.traspasos[0].number === 1);
    r = await T.listar(db, 'principal', KEVIN, { bandeja: 'enviados' });
    check('enviados de la principal: 3 (los dos externos y el de veci 2)', r.traspasos.length === 3);
    r = await T.detalle(db, 'veci2', RECEPTOR, { transferId: t1 });
    check('el detalle en destino dice cuáles ya existen acá (Coca) y cuáles se van a crear', r.success && r.items.length === 3 && r.existentes.map((x) => x.sku).join() === '780001' && !r.soyOrigen);
    check('el detalle trae las dos empresas para la guía', r.empresaOrigen?.nombre === 'Empresa Principal' && r.empresaDestino?.nombre === 'Bodega Centro', JSON.stringify([r.empresaOrigen, r.empresaDestino]));
    r = await T.detalle(db, 'ajena', KEVIN, { transferId: t1 });
    check('otra empresa no lo ve', r.success === false);

    // ══ 9. Recibir ══
    r = await T.recibir(db, 'veci2', CAJERO2, { transferId: t1 });
    check('el cajero de veci 2 no puede recibir', r.success === false && /permiso/.test(r.error));
    r = await T.recibir(db, 'principal', KEVIN, { transferId: t1 });
    check('la que envió no puede recibirlo', r.success === false && /no es para esta sucursal/.test(r.error));
    const items1 = (await q('SELECT id, product_id FROM stock_transfer_items WHERE transfer_id = ?', [t1])).rows;
    const idAgua = items1.find((x) => x.product_id === 5).id;
    r = await T.recibir(db, 'veci2', RECEPTOR, { transferId: t1, lineas: [{ itemId: idAgua, recibido: 30 }] });
    check('no se recibe más de lo enviado', r.success === false && /no se puede recibir más/.test(r.error));
    r = await T.recibir(db, 'veci2', RECEPTOR, { transferId: t1, lineas: [{ itemId: idAgua, recibido: 20 }], notas: 'Llegaron 4 aguas rotas' });
    check('recibido con diferencias, 2 productos creados', r.success && r.creados === 2 && r.conDiferencias === true, JSON.stringify(r));
    check('Coca existente: 2 + 12 = 14 y toma el costo del origen porque tenía 0', await stock(101) === 14 && await n('SELECT cost FROM products WHERE id = 101') === 2000);
    const papa = await fila("SELECT * FROM products WHERE company_id = 'veci2' AND sku = '200002'");
    check('la Papa se creó con la ficha del origen: Kg, precio, costo, foto, proveedor y 2,5 kg',
        papa && papa.unit === 'Kg' && papa.price === 1200 && papa.cost === 700 && papa.image === 'data:image/png;base64,PAPA' && papa.supplier === 'Feria' && papa.stock === 2.5, JSON.stringify(papa && { ...papa, image: '…' }));
    const catVerduras = await fila("SELECT id, color FROM categories WHERE company_id = 'veci2' AND name = 'Verduras'");
    check('la categoría Verduras se creó en veci 2 con su color, y la Papa apunta a ella', catVerduras?.color === '#0f0' && papa.category_id === catVerduras.id);
    const agua = await fila("SELECT * FROM products WHERE company_id = 'veci2' AND sku = '780005'");
    check('el Agua se creó con 20 (llegaron 20 de 24) y conserva su impuesto adicional', agua?.stock === 20 && agua.extra_taxes === '[{"nombre":"ILA","tasa":10}]' && agua.tax_rate === 19);
    const lotesV2 = (await q("SELECT batch_number, expiry_date, quantity, cost FROM product_lots WHERE company_id = 'veci2' ORDER BY expiry_date")).rows;
    check('los lotes de la Coca llegaron con su vencimiento (8 de dic y 4 de ene)',
        lotesV2.length === 2 && lotesV2[0].batch_number === 'L-DIC' && lotesV2[0].quantity === 8 && lotesV2[1].quantity === 4 && lotesV2[1].expiry_date === '2027-01-10', JSON.stringify(lotesV2));
    const t1r = await fila('SELECT status, has_differences, received_by_name, receive_notes FROM stock_transfers WHERE id = ?', [t1]);
    check('el traspaso queda Recibido, con diferencias, quién y la nota', t1r.status === 'received' && t1r.has_differences === 1 && t1r.received_by_name === 'Receptor' && t1r.receive_notes === 'Llegaron 4 aguas rotas');
    const itR = (await q('SELECT product_id, received_qty, dest_product_id, created_in_dest FROM stock_transfer_items WHERE transfer_id = ? ORDER BY seq', [t1])).rows;
    check('cada renglón sabe lo recibido, su producto acá y si se creó',
        itR[0].received_qty === 12 && itR[0].dest_product_id === 101 && itR[0].created_in_dest === 0 && itR[2].received_qty === 20 && itR[2].created_in_dest === 1, JSON.stringify(itR));
    check('ajustes «traspaso_entrada» en veci 2 (3)', await n("SELECT COUNT(*) FROM stock_adjustments WHERE company_id = 'veci2' AND reason = 'traspaso_entrada'") === 3);
    check('devuelve los productos de ACÁ para la pantalla y la tienda', r.changes.find((c) => c.sku === '780001')?.productId === 101 && r.changes.find((c) => c.sku === '780005')?.qty === 20);
    check('la empresa ajena no se tocó', await stock(201) === 99 && await n("SELECT COUNT(*) FROM products WHERE company_id = 'ajena'") === 1);
    r = await T.recibir(db, 'veci2', RECEPTOR, { transferId: t1 });
    check('recibir dos veces no se puede', r.success === false && /ya se recibió/.test(r.error));
    r = await T.anular(db, 'principal', KEVIN, { transferId: t1 });
    check('anular uno ya recibido no se puede (se hace un traspaso de vuelta)', r.success === false && /traspaso de vuelta/.test(r.error));
    check('el Bodeguero no puede anular (no tiene ese permiso)', (await T.anular(db, 'principal', BODEGA, { transferId: t1 })).success === false);

    // ══ 10. Unidad distinta y anulación ══
    r = await E([{ productId: 6, cantidad: 1.5 }], { clientKey: 'pan' });
    const tPan = r.transfer?.id;
    check('Pan por Kg sale de la principal (8 → 6,5)', r.success && await stock(6) === 6.5 && await n('SELECT quantity FROM product_lots WHERE id = 3') === 6.5);
    const antesPan = await foto();
    r = await T.recibir(db, 'veci2', RECEPTOR, { transferId: tPan });
    check('en veci 2 el Pan es por unidad: no se recibe y se explica', r.success === false && /por Kg en la sucursal que envía y por Und acá/.test(r.error) && await foto() === antesPan, r.error);
    r = await T.anular(db, 'principal', KEVIN, { transferId: tPan, motivo: 'Unidad distinta' });
    check('la principal lo anula: vuelve el stock y el lote', r.success && await stock(6) === 8 && await n('SELECT quantity FROM product_lots WHERE id = 3') === 8);
    check('queda anulado, con el motivo y el ajuste «traspaso_anulado»',
        (await fila('SELECT status, cancel_reason FROM stock_transfers WHERE id = ?', [tPan])).cancel_reason === 'Unidad distinta'
        && await n("SELECT COUNT(*) FROM stock_adjustments WHERE reason = 'traspaso_anulado' AND product_id = 6") === 1);
    r = await T.recibir(db, 'veci2', RECEPTOR, { transferId: tPan });
    check('uno anulado ya no se puede recibir', r.success === false && /anulado/.test(r.error));
    check('ni anular dos veces', (await T.anular(db, 'principal', KEVIN, { transferId: tPan })).success === false);

    // ══ 11. De vuelta, numeración y tiempo ══
    r = await T.enviar(db, 'veci2', KEVIN, { destCompanyId: 'principal', items: [{ productId: 101, cantidad: 2 }] });
    check('veci 2 devuelve a la principal: su propio N° 1', r.success && r.transfer.number === 1);
    check('la principal sigue su numeración (el de vuelta no la mueve)', await n("SELECT MAX(number) FROM stock_transfers WHERE company_id = 'principal'") === 4);

    const valores = Array.from({ length: 300 }, (_, i) => `(${1000 + i}, 'Prod ${i}', 1000, 100, 500, 'Und', 'Bebidas', 'principal', 'M${i}')`).join(',');
    await q(`INSERT INTO products (id, name, price, stock, cost, unit, category, company_id, sku) VALUES ${valores}`);
    const t0 = Date.now();
    r = await E(Array.from({ length: 300 }, (_, i) => ({ productId: 1000 + i, cantidad: 3 })));
    const msEnviar = Date.now() - t0;
    const t2 = Date.now();
    const rr = await T.recibir(db, 'veci2', RECEPTOR, { transferId: r.transfer?.id });
    const msRecibir = Date.now() - t2;
    check(`300 productos: enviar ${msEnviar} ms y recibir (creándolos todos) ${msRecibir} ms, en base local`,
        r.success && rr.success && rr.creados === 300 && await n("SELECT COUNT(*) FROM products WHERE company_id = 'veci2' AND sku LIKE 'M%' AND stock = 3") === 300);
} catch (e) {
    console.error(e);
    fallas++;
}
console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
