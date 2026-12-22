// Facturas por proveedor, Fase 1 (migración 0049): el RUT del proveedor y la
// memoria de códigos separada por proveedor.
//
// Kevin, 15-dic-2026: que el lector de facturas no confunda un proveedor con
// otro. Prueba:
//   1) de quién es la factura: por RUT, por nombre, y cuándo no se adivina;
//   2) el RUT en la ficha del proveedor: validación, repetidos, el de la empresa;
//   3) la memoria por proveedor: el mismo código en dos proveedores, las viejas
//      sin proveedor, corregir, escribir a mano y guardar la compra;
//   4) «esta factura es de…»: guardar el RUT desde la pantalla de la factura;
//   5) sin la migración: todo sigue como antes.
//
// Corre contra bases locales armadas con las migraciones. No toca ninguna real.
//
//   node scripts/optim/test-factura-proveedor.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identificarProveedor, recordarAlias, rutsDe } from '../../api/_lib/proveedorFactura.js';
import { purchaseActions, supplierOrderFromInvoice, buscarProducto } from '../../api/_lib/purchaseActions.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const json = (x) => JSON.stringify(x);

// Un RUT válido para un número dado (dígito verificador módulo 11).
function rut(cuerpo) {
    let s = 0, m = 2;
    const d = String(cuerpo);
    for (let i = d.length - 1; i >= 0; i--) { s += Number(d[i]) * m; m = m === 7 ? 2 : m + 1; }
    const r = 11 - (s % 11);
    return `${d}-${r === 11 ? '0' : r === 10 ? 'K' : r}`;
}
const conPuntos = (r) => r.replace(/^(\d+)-/, (_, c) => c.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + '-');
const RUT_COCA = rut(96100200);
const RUT_COCA_2 = rut(76300400);
const RUT_CCU = rut(90500600);
const RUT_EMPRESA = rut(77777777);

async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'factprov-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    // Base descartable: sin esperar al disco en cada sentencia (diez veces más rápido).
    await db.execute('PRAGMA synchronous=OFF');
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < hasta).sort()) {
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute({ sql: "INSERT INTO companies (id, name, receipt_tax_id) VALUES ('acme','Acme', ?)", args: [conPuntos(RUT_EMPRESA)] });
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (2,'c','x','Cajera','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (2,'acme','cashier')");
    return db;
}
const KEVIN = { uid: 1, username: 'Kevin' };
const CAJERA = { uid: 2, username: 'Cajera' };

async function proveedor(db, nombre, ruts = null) {
    const r = await db.execute({
        sql: `INSERT INTO suppliers (name, company_id, status${ruts !== null ? ', rut' : ''}) VALUES (?, 'acme', 'active'${ruts !== null ? ', ?' : ''}) RETURNING id`,
        args: ruts !== null ? [nombre, ruts] : [nombre],
    });
    return Number(r.rows[0].id);
}
async function producto(db, nombre, costo = 700) {
    const r = await db.execute({
        sql: `INSERT INTO products (company_id, name, sku, price, cost, stock, unit, tax_rate, category)
              VALUES ('acme', ?, ?, 1000, ?, 5, 'Und', 19, 'Bebidas') RETURNING id`,
        args: [nombre, `sku-${nombre}`, costo],
    });
    return Number(r.rows[0].id);
}
const alias = async (db, where, args) => (await db.execute({
    sql: `SELECT product_id, supplier_id, alias_code, alias_text, source FROM product_supplier_aliases WHERE company_id = 'acme' AND ${where}`,
    args,
})).rows.map((r) => ({ ...r }));

// ── 1. De quién es la factura ──────────────────────────────────────────────
console.log('1. De quién es la factura');
{
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    const ccu = await proveedor(db, 'CCU', RUT_CCU);
    const lucchetti = await proveedor(db, 'Lucchetti');
    await proveedor(db, 'Ideal');
    const frigo = await proveedor(db, 'Frigoríficos Ideal ');
    await proveedor(db, 'Distribuidora San Jose');
    await proveedor(db, 'Distribuidora A&J Limitada');
    await proveedor(db, 'Comercializadora Lopez Cabrera Limitada');
    const friex = await proveedor(db, 'Friex Spa');

    let q = await identificarProveedor(db, 'acme', { nombre: 'COMERCIAL SANTA ELENA S.A.' });
    check('«COMERCIAL SANTA ELENA S.A.» ya no cae en «Comercializadora Lopez Cabrera» (pasaba en la base real)', q.id === null, json(q));
    q = await identificarProveedor(db, 'acme', { nombre: 'COMERCIALIZADORA Y TRANSPORTES TRANSER LTDA' });
    check('«COMERCIALIZADORA Y TRANSPORTES TRANSER» tampoco', q.id === null, json(q));
    q = await identificarProveedor(db, 'acme', { nombre: 'FRIEX S.A.' });
    check('«FRIEX S.A.» → Friex Spa (sin la forma legal son iguales)', q.id === friex, json(q));
    q = await identificarProveedor(db, 'acme', { rut: conPuntos(RUT_COCA), nombre: 'EMBOTELLADORA XYZ' });
    check('el RUT impreso manda, aunque el nombre no se parezca', q.id === coca && q.por === 'rut', json(q));
    q = await identificarProveedor(db, 'acme', { rut: conPuntos(RUT_CCU), nombre: 'COCA COLA' });
    check('RUT de CCU con nombre de Coca Cola → CCU (el RUT gana)', q.id === ccu && q.por === 'rut', json(q));
    q = await identificarProveedor(db, 'acme', { nombre: 'TRESMONTES LUCCHETTI SERVICIOS S.A.' });
    check('«TRESMONTES LUCCHETTI SERVICIOS S.A.» → Lucchetti (antes quedaba suelto)', q.id === lucchetti && q.por === 'nombre', json(q));
    q = await identificarProveedor(db, 'acme', { nombre: 'FRIGORIFICOS IDEAL S.A.' });
    check('«FRIGORIFICOS IDEAL S.A.» → Frigoríficos Ideal, no Ideal', q.id === frigo, json(q));
    q = await identificarProveedor(db, 'acme', { nombre: 'DISTRIBUIDORA PEREZ LTDA' });
    check('«DISTRIBUIDORA PEREZ» no se pega al primer «Distribuidora …»', q.id === null && q.por === null, json(q));
    q = await identificarProveedor(db, 'acme', { rut: conPuntos(RUT_EMPRESA), nombre: 'Lucchetti' });
    check('si copió el RUT de la empresa (el del cliente), se ignora', q.rut === null && q.id === lucchetti, json(q));
    q = await identificarProveedor(db, 'acme', { rut: '96.100.200-5', nombre: 'COCA COLA' });
    check('RUT con dígito verificador malo → no cuenta, va por nombre', q.rut === null && q.id === coca && q.por === 'nombre', json(q));
    q = await identificarProveedor(db, 'acme', { rut: conPuntos(RUT_COCA_2), nombre: 'COCA COLA EMBONOR S.A.' });
    check('otro RUT con nombre de Coca Cola (que ya tiene RUT) → no se da por hecho, se sugiere',
        q.id === null && q.por === null && q.sugerido?.id === coca && q.rut === RUT_COCA_2, json(q));
    q = await identificarProveedor(db, 'acme', { rut: conPuntos(RUT_COCA_2), nombre: 'TRESMONTES LUCCHETTI' });
    check('RUT nuevo con nombre de un proveedor SIN RUT → por nombre, y el RUT se ofrece guardar',
        q.id === lucchetti && q.por === 'nombre' && q.rut === RUT_COCA_2, json(q));
    const rs = rutsDe(`${conPuntos(RUT_COCA)}, ${RUT_COCA_2}; 12.345.678-0`);
    check('varios RUT en un texto: válidos normalizados y el malo aparte',
        json(rs.validos) === json([RUT_COCA, RUT_COCA_2]) && json(rs.invalidos) === json(['12.345.678-0']), json(rs));
}

// ── 2. El RUT en la ficha del proveedor ────────────────────────────────────
console.log('2. El RUT en la ficha del proveedor');
{
    const db = await base();
    let r = await purchaseActions.supplierCreate(db, 'acme', KEVIN, { supplier: { name: 'Coca Cola', rut: conPuntos(RUT_COCA) } });
    check('crear con RUT con puntos → se guarda sin puntos', r.success && r.supplier.rut === RUT_COCA, json(r));
    const coca = Number(r.supplier.id);
    r = await purchaseActions.supplierCreate(db, 'acme', KEVIN, { supplier: { name: 'Otro', rut: '12.345.678-0' } });
    check('RUT con dígito malo → no se guarda y se dice por qué', !r.success && /no es válido/.test(r.error), json(r));
    r = await purchaseActions.supplierCreate(db, 'acme', KEVIN, { supplier: { name: 'Copia', rut: RUT_COCA } });
    check('el mismo RUT en otro proveedor → no', !r.success && /ya está en el proveedor Coca Cola/.test(r.error), json(r));
    r = await purchaseActions.supplierCreate(db, 'acme', KEVIN, { supplier: { name: 'Mía', rut: RUT_EMPRESA } });
    check('el RUT de la propia empresa → no', !r.success && /RUT de tu empresa/.test(r.error), json(r));
    r = await purchaseActions.supplierCreate(db, 'acme', KEVIN, { supplier: { name: 'Sin RUT' } });
    check('crear sin RUT (pantalla vieja) → igual que antes', r.success && r.supplier.rut == null, json(r));

    r = await purchaseActions.supplierUpdate(db, 'acme', KEVIN, { id: coca, supplier: { name: 'Coca Cola', status: 'active', rut: `${conPuntos(RUT_COCA)}, ${conPuntos(RUT_COCA_2)}` } });
    let fila = (await db.execute({ sql: 'SELECT rut FROM suppliers WHERE id = ?', args: [coca] })).rows[0];
    check('editar con dos RUT → quedan los dos', r.success && fila.rut === `${RUT_COCA},${RUT_COCA_2}`, json({ r, fila }));
    r = await purchaseActions.supplierUpdate(db, 'acme', KEVIN, { id: coca, supplier: { name: 'Coca Cola', phone: '123', status: 'active' } });
    fila = (await db.execute({ sql: 'SELECT rut, phone FROM suppliers WHERE id = ?', args: [coca] })).rows[0];
    check('editar sin mandar el RUT (app vieja) → no lo borra', r.success && fila.rut === `${RUT_COCA},${RUT_COCA_2}` && fila.phone === '123', json(fila));
    r = await purchaseActions.supplierUpdate(db, 'acme', KEVIN, { id: coca, supplier: { name: 'Coca Cola', status: 'active', rut: RUT_COCA } });
    check('volver a guardar su propio RUT no choca consigo mismo', r.success, json(r));
}

// ── 3. La memoria por proveedor ────────────────────────────────────────────
console.log('3. La memoria de códigos, por proveedor');
{
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    const ccu = await proveedor(db, 'CCU', RUT_CCU);
    const cola1 = await producto(db, 'Coca Cola 1Lt');
    const cerveza = await producto(db, 'Cristal Lata 350');
    const sprite = await producto(db, 'Sprite 1.5Lt');
    const fanta = await producto(db, 'Fanta 2Lt');

    await purchaseActions.productAliasLearn(db, 'acme', KEVIN, { productId: cola1, codigo: '1001', texto: 'CC 1LT RET', supplierId: coca });
    await purchaseActions.productAliasLearn(db, 'acme', KEVIN, { productId: cerveza, codigo: '1001', texto: 'CRISTAL LAT', supplierId: ccu });
    const dos = await alias(db, "alias_code = '1001'", []);
    check('el mismo código 1001 en Coca Cola y en CCU → quedan los dos', dos.length === 2, json(dos));

    let p = await buscarProducto(db, 'acme', 'CC 1LT', '1001', coca);
    check('factura de Coca Cola con 1001 → Coca Cola 1Lt', Number(p?.id) === cola1 && p.aprendido === 'código', json(p));
    p = await buscarProducto(db, 'acme', 'XX', '1001', ccu);
    check('factura de CCU con 1001 → Cristal (no la Coca Cola)', Number(p?.id) === cerveza, json(p));
    p = await buscarProducto(db, 'acme', 'XX', '1001', null);
    check('sin saber el proveedor, 1001 → no se elige: pregunta entre los dos',
        p?.ambiguo && p.candidatos.length === 2 && /dos proveedores/.test(p.motivo), json(p));

    // Una vieja, aprendida antes de saber el proveedor.
    await db.execute({ sql: "INSERT INTO product_supplier_aliases (company_id, product_id, supplier_id, alias_code, source, created_at) VALUES ('acme', ?, NULL, '2002', 'aprendido', 'x')", args: [sprite] });
    p = await buscarProducto(db, 'acme', 'SPRITE', '2002', coca);
    check('una vieja sin proveedor sigue sirviendo con el proveedor sabido', Number(p?.id) === sprite && p.aliasSinProveedor > 0, json(p));
    p = await buscarProducto(db, 'acme', 'SPRITE', '1001', null);
    check('…y 1001 sin proveedor sigue preguntando', p?.ambiguo, json(p));

    // Factura de Coca Cola reconocida por RUT: la vieja pasa a Coca Cola.
    let r = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA EMBONOR', rut: conPuntos(RUT_COCA),
        lineas: [{ codigo: '2002', descripcion: 'SPRITE 1.5', cantidad: 6, costo: 700, totalLinea: 4200, empaque: '', iva: 19 },
            { codigo: '1001', descripcion: 'CC 1LT RET', cantidad: 10, costo: 700, totalLinea: 7000, empaque: '', iva: 19 }],
    });
    let filas = await alias(db, "alias_code = '2002'", []);
    check('pedido desde factura de Coca Cola (por RUT): entran los dos, cada uno a su producto',
        r.success && r.supplierId === coca && r.emparejados === 2 && r.proveedorFactura.por === 'rut' && !r.proveedorFactura.preguntar, json(r.proveedorFactura));
    const cocaEnPedido = (await db.execute({ sql: 'SELECT items FROM supplier_orders WHERE id = ?', args: [r.pedidoId] })).rows[0];
    check('el 1001 de esa factura es la Coca Cola, no la Cristal', JSON.parse(cocaEnPedido.items).some((i) => i.id === cola1) && !JSON.parse(cocaEnPedido.items).some((i) => i.id === cerveza));
    check('la vieja 2002 pasó a ser de Coca Cola', filas.length === 1 && Number(filas[0].supplier_id) === coca, json(filas));

    // Por nombre solamente: se usa, pero no se muda de lugar.
    await db.execute({ sql: "INSERT INTO product_supplier_aliases (company_id, product_id, supplier_id, alias_code, source, created_at) VALUES ('acme', ?, NULL, '3003', 'aprendido', 'x')", args: [fanta] });
    r = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA', lineas: [{ codigo: '3003', descripcion: 'FANTA 2', cantidad: 8, costo: 700, totalLinea: 5600, empaque: '', iva: 19 }],
    });
    filas = await alias(db, "alias_code = '3003'", []);
    check('reconocida solo por nombre: la vieja se usa pero sigue sin proveedor', r.success && r.emparejados === 1 && filas[0].supplier_id == null, json(filas));

    // Escribirlo a mano en la ficha.
    r = await purchaseActions.productAliasAdd(db, 'acme', KEVIN, { productId: fanta, codigo: '1001', supplierId: ccu });
    check('a mano: 1001 de CCU a la Fanta → se MUEVE desde la Cristal (mismo proveedor) y avisa', r.success && r.movidoDe === 'Cristal Lata 350', json(r));
    filas = await alias(db, "alias_code = '1001'", []);
    check('…y el 1001 de Coca Cola no se tocó', filas.some((f) => Number(f.supplier_id) === coca && Number(f.product_id) === cola1), json(filas));
    r = await purchaseActions.productAliasAdd(db, 'acme', KEVIN, { productId: fanta, codigo: '1001', supplierId: ccu });
    check('a mano el mismo código otra vez → «ya tiene ese código»', !r.success && /ya tiene ese código/.test(r.error), json(r));
    r = await purchaseActions.productAliasAdd(db, 'acme', KEVIN, { productId: fanta, codigo: '4004', supplierId: 99999 });
    filas = await alias(db, "alias_code = '4004'", []);
    check('un proveedor de otra empresa no se guarda (queda sin proveedor)', r.success && filas[0].supplier_id == null, json(filas));

    // Guardar la compra: no pisa lo que alguien corrigió.
    r = await recordarAlias(db, 'acme', KEVIN, { productId: sprite, supplierId: coca, campo: 'alias_code', valor: '1001', siChoca: 'respetar' });
    check('compra: 1001 de Coca Cola ya es la Coca Cola 1Lt → no se pisa, conflicto', r.conflicto && r.yaEsDe === 'Coca Cola 1Lt', json(r));
    await db.execute({ sql: "INSERT INTO product_supplier_aliases (company_id, product_id, supplier_id, alias_code, source, created_at) VALUES ('acme', ?, NULL, '5005', 'aprendido', 'x')", args: [fanta] });
    r = await recordarAlias(db, 'acme', KEVIN, { productId: sprite, supplierId: coca, campo: 'alias_code', valor: '5005', siChoca: 'respetar' });
    filas = await alias(db, "alias_code = '5005'", []);
    check('compra: choca con una vieja sin proveedor → la de Coca Cola va aparte, la vieja queda',
        r.nuevo && filas.length === 2 && filas.some((f) => f.supplier_id == null && Number(f.product_id) === fanta), json(filas));
    p = await buscarProducto(db, 'acme', 'X', '5005', coca);
    check('…y en las facturas de Coca Cola manda la suya', Number(p?.id) === sprite, json(p));
    r = await recordarAlias(db, 'acme', KEVIN, { productId: fanta, supplierId: coca, campo: 'alias_code', valor: '3003', siChoca: 'respetar' });
    filas = await alias(db, "alias_code = '3003'", []);
    check('compra: vieja sin proveedor y mismo producto → se adopta, sin copia', r.mismo && filas.length === 1 && Number(filas[0].supplier_id) === coca, json(filas));

    // Corregir un renglón cuando había una vieja que apuntaba mal.
    await db.execute({ sql: "INSERT INTO product_supplier_aliases (company_id, product_id, supplier_id, alias_text, source, created_at) VALUES ('acme', ?, NULL, 'fanta2lt', 'aprendido', 'x')", args: [sprite] });
    await purchaseActions.productAliasLearn(db, 'acme', KEVIN, { productId: fanta, texto: 'FANTA 2LT', supplierId: coca });
    filas = await alias(db, "alias_text = 'fanta2lt'", []);
    check('corregir: la vieja que apuntaba mal se corrige y pasa al proveedor', filas.length === 1 && Number(filas[0].product_id) === fanta && Number(filas[0].supplier_id) === coca, json(filas));
}

// ── 4. «Esta factura es de…» ───────────────────────────────────────────────
console.log('4. Guardar el RUT desde la pantalla de la factura');
{
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola', RUT_COCA);
    const ccu = await proveedor(db, 'CCU', RUT_CCU);
    await producto(db, 'Fanta Zero 3Lt');
    const r0 = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA ZONA FRANCA', rut: conPuntos(RUT_COCA_2),
        lineas: [{ codigo: null, descripcion: 'Fanta Zero 3Lt', cantidad: 4, costo: 700, totalLinea: 2800, empaque: '', iva: 0 }],
    });
    check('factura con un RUT que no es de nadie → pedido suelto y se pregunta, sugiriendo Coca Cola',
        r0.success && r0.supplierId === null && r0.proveedorFactura.preguntar && r0.proveedorFactura.sugerido?.id === coca && r0.proveedorFactura.rut === RUT_COCA_2,
        json(r0.proveedorFactura));

    let r = await purchaseActions.supplierRutAgregar(db, 'acme', CAJERA, { supplierId: coca, rut: RUT_COCA_2, pedidoId: r0.pedidoId });
    check('una cajera sin permiso de proveedores no puede', !r.success && /no puede editar proveedores/.test(r.error), json(r));
    r = await purchaseActions.supplierRutAgregar(db, 'acme', KEVIN, { supplierId: ccu, rut: RUT_COCA, pedidoId: null });
    check('un RUT que ya es de Coca Cola no se le pone a CCU', !r.success && /ya está en el proveedor Coca Cola/.test(r.error), json(r));
    r = await purchaseActions.supplierRutAgregar(db, 'acme', KEVIN, { supplierId: coca, rut: conPuntos(RUT_COCA_2), pedidoId: r0.pedidoId });
    const fila = (await db.execute({ sql: 'SELECT rut FROM suppliers WHERE id = ?', args: [coca] })).rows[0];
    const pedido = (await db.execute({ sql: 'SELECT supplier_id, supplier_name FROM supplier_orders WHERE id = ?', args: [r0.pedidoId] })).rows[0];
    check('Kevin: «es de Coca Cola» → se SUMA el segundo RUT', r.success && fila.rut === `${RUT_COCA},${RUT_COCA_2}`, json(fila));
    check('…y el pedido queda vinculado a Coca Cola', r.pedidoVinculado && Number(pedido.supplier_id) === coca && pedido.supplier_name === 'Coca Cola', json(pedido));
    const q = await identificarProveedor(db, 'acme', { rut: RUT_COCA_2, nombre: 'cualquier cosa' });
    check('la próxima factura con ese RUT se reconoce sola', q.id === coca && q.por === 'rut', json(q));
    await db.execute({ sql: "UPDATE supplier_orders SET status = 'received' WHERE id = ?", args: [r0.pedidoId] });
    r = await purchaseActions.supplierRutAgregar(db, 'acme', KEVIN, { supplierId: ccu, rut: rut(70800900), pedidoId: r0.pedidoId });
    const despues = (await db.execute({ sql: 'SELECT supplier_id FROM supplier_orders WHERE id = ?', args: [r0.pedidoId] })).rows[0];
    check('un pedido ya recibido no se cambia de proveedor', r.success && !r.pedidoVinculado && Number(despues.supplier_id) === coca, json({ r, despues }));
}

// ── 5. Sin la migración 0049 ───────────────────────────────────────────────
console.log('5. Sin la migración 0049 (lo que hay hoy en producción)');
{
    const db = await base('0049');
    const coca = await proveedor(db, 'Coca Cola');
    const ccu = await proveedor(db, 'CCU');
    const cola1 = await producto(db, 'Coca Cola 1Lt');
    const cerveza = await producto(db, 'Cristal Lata 350');

    let q = await identificarProveedor(db, 'acme', { rut: RUT_COCA, nombre: 'COCA COLA EMBONOR' });
    check('sin columna rut: se reconoce por nombre y no se ofrece guardar el RUT', q.id === coca && q.por === 'nombre' && !q.conRut, json(q));
    let r = await purchaseActions.supplierCreate(db, 'acme', KEVIN, { supplier: { name: 'Nuevo', rut: RUT_CCU } });
    check('crear proveedor con RUT → se crea igual, sin el RUT', r.success && r.supplier.rut === undefined, json(r));
    r = await purchaseActions.supplierUpdate(db, 'acme', KEVIN, { id: coca, supplier: { name: 'Coca Cola', status: 'active', rut: RUT_COCA } });
    check('editar proveedor con RUT → se guarda lo demás', r.success, json(r));
    r = await purchaseActions.supplierRutAgregar(db, 'acme', KEVIN, { supplierId: coca, rut: RUT_COCA });
    check('guardar RUT desde la factura → avisa que falta la actualización', !r.success && /migración 0049/.test(r.error), json(r));

    await purchaseActions.productAliasLearn(db, 'acme', KEVIN, { productId: cola1, codigo: '1001', texto: 'CC 1LT', supplierId: coca });
    await purchaseActions.productAliasLearn(db, 'acme', KEVIN, { productId: cerveza, codigo: '1001', supplierId: ccu });
    let filas = await alias(db, "alias_code = '1001'", []);
    check('corregir con índices viejos: el código se mueve (como antes), una sola fila', filas.length === 1 && Number(filas[0].product_id) === cerveza, json(filas));
    r = await recordarAlias(db, 'acme', KEVIN, { productId: cola1, supplierId: coca, campo: 'alias_code', valor: '1001', siChoca: 'respetar' });
    check('guardar compra con índices viejos: choca y se respeta', r.conflicto && r.yaEsDe === 'Cristal Lata 350', json(r));
    r = await purchaseActions.productAliasAdd(db, 'acme', KEVIN, { productId: cola1, codigo: '1001', supplierId: coca });
    check('a mano con índices viejos: se mueve y avisa de dónde', r.success && r.movidoDe === 'Cristal Lata 350', json(r));
    const p = await buscarProducto(db, 'acme', 'XX', '1001', ccu);
    check('buscar con índices viejos funciona (lo de Coca Cola no cae en CCU)', p == null || Number(p.id) !== cola1, json(p));
    r = await supplierOrderFromInvoice(db, 'acme', KEVIN, {
        proveedor: 'COCA COLA', rut: RUT_COCA, lineas: [{ codigo: '1001', descripcion: 'CC 1LT', cantidad: 10, costo: 700, totalLinea: 7000, empaque: '', iva: 19 }],
    });
    check('pedido desde factura sin la migración: entra y no pregunta por el RUT', r.success && r.emparejados === 1 && !r.proveedorFactura.preguntar, json(r.proveedorFactura));
}

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
