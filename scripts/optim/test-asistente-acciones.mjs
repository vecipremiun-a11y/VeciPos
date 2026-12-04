// Lo que el Asistente IA puede hacer (Kevin, 2-dic-2026): crear y borrar productos,
// pedidos, compras, pagos de clientes y proveedores.
//
// Lo principal: PREPARAR no escribe nada (se compara la base antes y después), cada
// cosa pide lo que le falta en vez de inventarlo, nada sale de la empresa ni se
// salta un permiso, y lo que se confirma deja la base igual que la pantalla.
//
// Contra una base local con las migraciones. No toca ninguna base real ni OpenAI.
//
//   node scripts/optim/test-asistente-acciones.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepararAccion, revisarAbono, ACCIONES, leerPedidoEnArmado } from '../../api/_lib/asistenteAcciones.js';
import { proponerCambiosProducto } from '../../api/_lib/aiPropuestaProducto.js';
import { ejecutarHerramienta, numerosFueraDePropuesta } from '../../api/ai/consultar.js';
import { purchaseActions } from '../../api/_lib/purchaseActions.js';
import { productCreate, productUpdate, productDelete } from '../../api/data/actions.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const dir = mkdtempSync(join(tmpdir(), 'acciones-'));
const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x)).sort()) {
    for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
        try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
    }
}
const q = (sql, args = []) => db.execute({ sql, args });
const fila = async (sql, args = []) => (await q(sql, args)).rows[0];
const HOY = '2026-12-02';
const KEVIN = { uid: 1, username: 'kevin' };
const P = (nombre, params, ses = KEVIN, emp = 'acme', pedidoEnArmado = null) => prepararAccion(nombre, db, emp, ses, params, { moneda: 'CLP', hoy: HOY, pedidoEnArmado });
const foto = async () => {
    const tablas = (await q("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).rows.map((x) => x.name);
    const r = await db.batch(tablas.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM ${t}`), 'read');
    const prod = (await q('SELECT id, stock, cost, price FROM products ORDER BY id')).rows;
    const ven = (await q('SELECT id, status, amount_paid FROM sales ORDER BY id')).rows;
    return JSON.stringify([r.map((x) => [x.rows[0].t, Number(x.rows[0].n)]), prod, ven]);
};

try {
    await q("INSERT INTO companies (id, name) VALUES ('acme','Acme'),('otra','Otra')");
    await q("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme'),(2,'b','x','Bodega','user','acme'),(3,'z','x','Otro','user','otra')");
    await q("INSERT INTO user_companies VALUES (1,'acme','owner'),(2,'acme','Bodeguero'),(3,'otra','owner')");
    await q("INSERT INTO role_permissions (company_id, role, permission, granted) VALUES ('acme','Bodeguero','ai.use',1),('acme','Bodeguero','products.create',1)");
    await q("INSERT INTO categories (id, name, company_id) VALUES (1,'Lácteos','acme'),(2,'Bebidas','acme'),(3,'Bebidas Alcohólicas','acme')");
    await q("INSERT INTO tax_rates (name, rate, is_default, company_id) VALUES ('IVA',19,1,'acme'),('Exento',0,0,'acme')");
    await q("INSERT INTO suppliers (id, name, seller_name, status, company_id) VALUES (1,'Distribuidora Sur','Juan','active','acme'),(2,'De otra',NULL,'active','otra')");
    await q("INSERT INTO products (id,name,price,stock,category,sku,cost,tax_rate,unit,company_id) VALUES (1,'Yogur frutilla',450,40,'Lácteos','111',280,19,'Und','acme'),(2,'Coca-Cola 3 L',2690,6,'Bebidas','222',1500,19,'Und','acme'),(3,'Pan',1800,0,'x','333',0,19,'Kg','acme'),(9,'De otra',1,1,'x','999',1,19,'Und','otra')");
    await q("INSERT INTO clients (id, name, company_id) VALUES (1,'Don Pedro','acme'),(2,'Sin deuda','acme'),(3,'De otra','otra')");
    await q("INSERT INTO sales (id,date,total,items,payment_method,status,client_id,company_id,amount_paid) VALUES (1,'2026-10-01T12:00:00Z',20000,'[]','Crédito','completed',1,'acme',5000),(2,'2026-11-01T12:00:00Z',30000.4,'[]','Crédito','completed',1,'acme',0),(3,'2026-09-01T12:00:00Z',9000,'[]','Crédito','paid',1,'acme',9000),(4,'2026-09-01T12:00:00Z',7000,'[]','Crédito','cancelled',1,'acme',0),(5,'2026-09-01T12:00:00Z',50000,'[]','Crédito','completed',3,'otra',0)");
    const antes = await foto();

    // ── Crear producto ──
    const base = { nombre: null, sku: null, categoria: null, unidad: null, costo: null, precio: null, margen: null, iva: null, stock: null, proveedor: null };
    let r = await P('crearProducto', { ...base, nombre: 'Leche entera 1 L' });
    check('crear producto: pide todo lo que falta, con las opciones', ['categoría', 'unidad de venta', 'precio', 'costo', 'stock', 'código'].every((x) => r.faltan?.some((f) => f.includes(x))) && r.opciones.categorias.length === 3 && r.opciones.unidades.includes('Kg'), JSON.stringify(r));
    const leche = { ...base, nombre: 'Leche entera 1 L', sku: '780', categoria: 'lacteos', unidad: 'und', costo: 800, precio: 1190, stock: 12, proveedor: 'sur' };
    r = await P('crearProducto', leche);
    check('con todo: propuesta con la utilidad y el IVA por defecto', r.propuesta?.tipo === 'crear_producto' && r.propuesta.datos.category === 'Lácteos' && r.propuesta.datos.tax_rate === 19 && r.propuesta.datos.supplier === 'Distribuidora Sur' && r.propuesta.filas.some(([k, v]) => k === 'Utilidad' && v === '25%'), JSON.stringify(r));
    const propLeche = r.propuesta;
    r = await P('crearProducto', { ...leche, precio: null, margen: 50 });
    check('con % de utilidad en vez de precio: lo calcula', r.propuesta?.datos.price === 1428, JSON.stringify(r.propuesta?.datos));
    check('categoría que no existe: no la inventa', (await P('crearProducto', { ...leche, categoria: 'Congelados' })).faltan?.[0].includes('no existe'));
    check('categoría ambigua ("bebidas a"): la encuentra; "beb": pregunta', (await P('crearProducto', { ...leche, categoria: 'bebidas a' })).propuesta?.datos.category === 'Bebidas Alcohólicas' && Boolean((await P('crearProducto', { ...leche, categoria: 'beb' })).faltan));
    check('IVA que no está creado: pregunta', (await P('crearProducto', { ...leche, iva: 10 })).opciones?.iva?.length === 2);
    check('IVA 0 (exento) vale', (await P('crearProducto', { ...leche, iva: 0 })).propuesta?.datos.tax_rate === 0);
    check('sin código de barras: le pone uno interno, solo si lo dijo', /^INT-/.test((await P('crearProducto', { ...leche, sku: null, sinCodigo: true })).propuesta?.datos.sku) && Boolean((await P('crearProducto', { ...leche, sku: null, sinCodigo: false })).faltan));
    check('código repetido: no deja', /Ya existe "Yogur frutilla"/.test((await P('crearProducto', { ...leche, sku: '111' })).error));
    check('nombre repetido y precio bajo el costo: avisa', (await P('crearProducto', { ...leche, nombre: 'yogur FRUTILLA', precio: 900 })).propuesta?.avisos.length === 2);

    // ── Borrar producto ──
    r = await P('borrarProducto', { productoId: 1 });
    check('borrar: muestra cuál es y avisa del stock', r.propuesta?.peligro && r.propuesta.filas[0][1] === 'Yogur frutilla' && r.propuesta.avisos.some((a) => /Todavía tiene stock: 40 \(\$11\.200/.test(a)), JSON.stringify(r));
    const propBorrar = r.propuesta;
    check('borrar sin decir cuál: pregunta', Boolean((await P('borrarProducto', { productoId: null })).faltan));
    check('borrar uno de otra empresa: no existe', /No hay un producto/.test((await P('borrarProducto', { productoId: 9 })).error));
    await q("INSERT INTO product_production (product_id, company_id, is_input, recipe) VALUES (3,'acme',0,'{\"yield\":1,\"items\":[{\"product_id\":1,\"qty\":2}]}'),(2,'acme',0,'{\"items\":[{\"product_id\":12,\"qty\":2}]}')");
    check('borrar un insumo: avisa que está en una receta (y 12 no es 1)', (await P('borrarProducto', { productoId: 1 })).propuesta.avisos.some((a) => /receta/.test(a)) && !(await P('borrarProducto', { productoId: 2 })).propuesta.avisos.some((a) => /receta/.test(a)));
    await q('DELETE FROM product_production');

    // ── Pedido ──
    r = await P('crearPedido', { proveedorId: null, productos: [], llega: null });
    check('pedido: pide proveedor (con la lista) y productos', r.faltan?.length === 2 && JSON.stringify(r.opciones.proveedores) === '[{"proveedor_id":1,"proveedor":"Distribuidora Sur"}]', JSON.stringify(r));
    r = await P('crearPedido', { proveedorId: 1, productos: [{ productoId: 2, cantidad: 12, costo: null }, { productoId: 1, cantidad: 10, costo: 300 }], llega: '2026-12-05' });
    check('pedido: costo de la ficha y total con IVA', r.propuesta?.datos.total_amount === 12 * 1500 * 1.19 + 10 * 300 * 1.19 && r.propuesta.datos.items[0].costWithTax === 1785 && r.propuesta.datos.seller_name === 'Juan', JSON.stringify(r.propuesta?.datos));
    const propPedido = r.propuesta;
    check('producto sin costo en la ficha: lo pide', /costo de "Pan"/.test((await P('crearPedido', { proveedorId: 1, productos: [{ productoId: 3, cantidad: 1, costo: null }], llega: null })).faltan?.[0]));

    // ── Pedido armado de a poco, dictando (Kevin, 4-dic-2026) ──
    const papa = { productoId: 3, cantidad: 25, costo: null, total: 18000 };
    const enArmado = (prop) => leerPedidoEnArmado({ proveedorId: prop.datos.supplier_id, llega: prop.datos.expected_delivery_date, items: prop.datos.items });
    r = await P('crearPedido', { lista: 'agregar', proveedorId: null, productos: [papa], llega: null });
    let it = r.propuesta?.datos.items[0];
    check('«un saco de papa de 25 kilos me costó $18.000»: 25 kg a $720 el kilo con IVA, como el modo Por caja', it?.quantity === 25 && it.costWithTax === 720 && it.cost === 605.04 && r.propuesta.datos.total_amount === 18000, JSON.stringify(it));
    check('sin proveedor: se arma igual, pero no deja crearlo', r.propuesta.titulo === 'Pedido en armado' && /Falta el proveedor/.test(r.propuesta.bloqueada) && r.propuesta.armando === true && r.propuesta.datos.supplier_id === null && /pregúntalo cuando termine/.test(r.instruccion), JSON.stringify(r.propuesta));
    check('la tarjeta dice kilos, costo y total', JSON.stringify(r.propuesta.items[0]) === JSON.stringify({ nombre: 'Pan', cantidad: '25 kg', costo: '$605 + IVA', costo_con_iva: '$720', total: '$18.000' }), JSON.stringify(r.propuesta.items[0]));
    let armado = enArmado(r.propuesta);
    r = await P('crearPedido', { lista: 'agregar', proveedorId: null, productos: [{ productoId: 2, cantidad: 6, costo: null, total: null }], llega: null }, KEVIN, 'acme', armado);
    check('agregar: solo lo nuevo, y la lista queda entera', r.propuesta?.datos.items.length === 2 && r.propuesta.datos.items[0].costWithTax === 720 && r.propuesta.datos.items[1].cost === 1500 && r.propuesta.datos.total_amount === 18000 + 6 * 1500 * 1.19, JSON.stringify(r.propuesta?.datos));
    armado = enArmado(r.propuesta);
    r = await P('crearPedido', { lista: 'agregar', proveedorId: null, productos: [papa], llega: null }, KEVIN, 'acme', armado);
    check('otro saco de papa: suma los kilos, como la pantalla Pedidos', r.propuesta.datos.items[0].quantity === 50 && r.propuesta.datos.items[0].total === 36000);
    check('el mensaje puede decir lo recién agregado ($18.000) aunque la papa ya vaya en $36.000', numerosFueraDePropuesta('Agregué otro saco de papa por $18.000: van 50 kg, $36.000.', r.propuesta).length === 0 && r.propuesta.filas.some(([k, v]) => k === 'Recién agregado' && v === 'Pan 25 kg por $18.000'), JSON.stringify(r.propuesta.filas));
    r = await P('crearPedido', { lista: 'corregir', proveedorId: null, productos: [{ productoId: 2, cantidad: 0, costo: null, total: null }, { productoId: 3, cantidad: 30, costo: null, total: null }], llega: null }, KEVIN, 'acme', armado);
    check('corregir: saca la coca y deja la papa en 30 kg al mismo precio', r.propuesta.datos.items.length === 1 && r.propuesta.datos.items[0].quantity === 30 && r.propuesta.datos.items[0].costWithTax === 720, JSON.stringify(r.propuesta.datos.items));
    r = await P('crearPedido', { lista: 'agregar', proveedorId: 1, productos: [], llega: '2026-12-05' }, KEVIN, 'acme', armado);
    check('al final el proveedor: ahora sí se puede crear', !r.propuesta.bloqueada && r.propuesta.datos.supplier_id === 1 && r.propuesta.datos.items.length === 2 && r.propuesta.titulo === 'Crear pedido a proveedor', JSON.stringify(r.propuesta));
    check('el pedido completo pasa el control de cifras del mensaje', numerosFueraDePropuesta('Anoté la papa: 25 kg a $720 el kilo ($605 + IVA), total $18.000.', r.propuesta).length === 0);
    r = await P('crearPedido', { lista: 'nueva', proveedorId: 1, productos: [{ productoId: 1, cantidad: 2.6, costo: 300, total: null }], llega: null }, KEVIN, 'acme', armado);
    check('nueva: empieza de cero (y por unidad no hay 2,6 yogures)', r.propuesta.datos.items.length === 1 && r.propuesta.datos.items[0].quantity === 3 && !r.propuesta.armando);
    const ajeno = leerPedidoEnArmado({ proveedorId: 2, items: [{ id: 9, quantity: 1, cost: 1, taxRate: 19 }, { id: 1, quantity: -3, cost: 300, taxRate: 19 }, { id: 2, quantity: 1, cost: 1500, taxRate: 19, costWithTax: 99999 }] });
    r = await P('crearPedido', { lista: 'agregar', proveedorId: null, productos: [], llega: null }, KEVIN, 'acme', { ...ajeno, proveedorId: null });
    check('la lista viene del navegador: un producto de otra empresa se saca, lo inválido no entra y el costo con IVA se recalcula', r.propuesta?.datos.items.length === 1 && r.propuesta.datos.items[0].costWithTax === 1785 && r.propuesta.avisos.some((a) => /ya no existe/.test(a)), JSON.stringify(r));
    check('y un proveedor de otra empresa en la lista: no', Boolean((await P('crearPedido', { lista: 'agregar', proveedorId: null, productos: [], llega: null }, KEVIN, 'acme', ajeno)).faltan));
    const ctxP = { turso: db, companyId: 'acme', session: KEVIN, moneda: 'CLP', hoy: HOY, tz: 'America/Santiago', pedidoEnArmado: null };
    check('crearPedido sigue por ejecutarHerramienta con la lista del contexto', (await ejecutarHerramienta({ ...ctxP, pedidoEnArmado: armado }, 'crearPedido', { lista: 'agregar', proveedorId: null, productos: [], llega: null })).propuesta?.datos.items.length === 2);

    check('proveedor o producto de otra empresa: no', Boolean((await P('crearPedido', { proveedorId: 2, productos: [{ productoId: 2, cantidad: 1, costo: 1 }], llega: null })).faltan) && Boolean((await P('crearPedido', { proveedorId: 1, productos: [{ productoId: 9, cantidad: 1, costo: 1 }], llega: null })).error));

    // ── Abono ──
    r = await P('abonoCliente', { clienteId: 1, monto: 25000, medioPago: 'Efectivo' });
    check('abono: de la más vieja a la más nueva', JSON.stringify(r.propuesta?.datos.distribution) === JSON.stringify([{ saleId: 1, amount: 15000, fullyPaid: true, newTotalPaid: 20000 }, { saleId: 2, amount: 10000, fullyPaid: false, newTotalPaid: 10000 }]), JSON.stringify(r));
    check('dice cuánto debe y cuánto queda; avisa que no hay caja abierta', r.propuesta.filas.some(([k, v]) => k === 'Queda debiendo' && v === '$20.000') && r.propuesta.avisos.some((a) => /caja abierta/.test(a)));
    const propAbono = r.propuesta;
    r = await P('abonoCliente', { clienteId: 1, monto: 60000, medioPago: 'Transferencia' });
    check('paga de más: se aplica solo la deuda', Math.round(r.propuesta.datos.amount) === 45000 && r.propuesta.avisos.length === 1 && r.propuesta.datos.distribution.every((d) => d.fullyPaid), JSON.stringify(r.propuesta));
    check('sin medio de pago: pregunta con opciones', (await P('abonoCliente', { clienteId: 1, monto: 1000, medioPago: null })).opciones.medios.length === 3);
    check('cliente sin deuda o de otra empresa', /no tiene boletas/.test((await P('abonoCliente', { clienteId: 2, monto: 1000, medioPago: 'Efectivo' })).error) && /No hay un cliente/.test((await P('abonoCliente', { clienteId: 3, monto: 1000, medioPago: 'Efectivo' })).error));

    // ── Proveedor ──
    check('proveedor repetido: no', /ya existe/.test((await P('crearProveedor', { nombre: 'distribuidora SUR', vendedor: null, diasPedido: null, diasEntrega: null })).error));
    check('proveedor nuevo', (await P('crearProveedor', { nombre: 'Panadería Lo Valle', vendedor: 'Ana', diasPedido: 'lunes', diasEntrega: null })).propuesta?.datos.name === 'Panadería Lo Valle');

    // ── Compra ──
    const compra = { pedidoId: null, proveedorId: 1, productos: [{ productoId: 2, cantidad: 12, costo: 1700, precioVenta: null, vencimiento: null }], factura: '8841', sinFactura: false, fecha: null, esCredito: true, diasCredito: 30, medioPago: null };
    r = await P('ingresarCompra', { ...compra, factura: null, esCredito: null, diasCredito: null, productos: [] });
    check('compra: pide productos, factura y forma de pago', r.faltan?.length === 3, JSON.stringify(r));
    check('crédito sin días y contado sin medio: pregunta', (await P('ingresarCompra', { ...compra, diasCredito: null })).faltan[0] === 'días de crédito' && (await P('ingresarCompra', { ...compra, esCredito: false })).opciones.medios.length === 3);
    r = await P('ingresarCompra', compra);
    check('compra a crédito: total con IVA y vencimiento', r.propuesta?.datos.purchase.total === 12 * 1700 * 1.19 && r.propuesta.datos.purchase.expiryDate === '2027-01-01', JSON.stringify(r.propuesta?.datos));
    check('no cambia el precio de venta y avisa que subió el costo', r.propuesta.datos.purchase.items[0].price === 2690 && r.propuesta.avisos.some((a) => /sube de costo \(\$1\.500 a \$1\.700\)/.test(a)), JSON.stringify(r.propuesta.avisos));
    check('producto de otra empresa: no', Boolean((await P('ingresarCompra', { ...compra, productos: [{ ...compra.productos[0], productoId: 9 }] })).error));

    // ── Nada de lo anterior escribió ──
    check('preparar no escribe NADA en la base', await foto() === antes, 'cambió');

    // ── Permisos ──
    const BODEGA = { uid: 2, username: 'bodega' };
    for (const n of Object.keys(ACCIONES).filter((x) => x !== 'crearProducto')) {
        r = await P(n, {}, BODEGA);
        if (!/no tiene permiso/.test(r.error || '')) check(`${n}: sin permiso no prepara`, false, JSON.stringify(r));
    }
    check('un rol sin permiso no puede preparar nada más que lo suyo', !(await P('crearProducto', leche, BODEGA)).error);
    check('usuario de otra empresa: no', /no tiene permiso/.test((await P('borrarProducto', { productoId: 1 }, { uid: 3 })).error));
    check('abono al confirmar: sin permiso no', (await revisarAbono(db, 'acme', BODEGA, { clienteId: 1, monto: 1, deuda: 45000.4 })).success === false);
    const ctx = { turso: db, companyId: 'acme', session: KEVIN, moneda: 'CLP', hoy: HOY, tz: 'America/Santiago' };
    check('de a una: con una propuesta pendiente no arma otra', /Ya hay una propuesta/.test((await ejecutarHerramienta(ctx, 'borrarProducto', { productoId: 1 }, true)).error) && /Ya hay una propuesta/.test((await ejecutarHerramienta(ctx, 'proponerCambioProducto', { productoId: 1, precio: 500 }, true)).error));

    // ── Confirmar: lo mismo que hacen las pantallas ──
    r = await productCreate(db, 'acme', KEVIN, propLeche.datos);
    check('se crea el producto tal cual la propuesta', r.success && Number(r.product.price) === 1190 && Number(r.product.stock) === 12 && Number((await fila('SELECT category_id FROM products WHERE sku = ?', ['780'])).category_id) === 1, JSON.stringify(r));
    r = await purchaseActions.supplierOrderCreate(db, 'acme', KEVIN, { orderData: propPedido.datos });
    check('se crea el pedido', r.success && r.order.status === 'pending');
    const idPedido = Number(r.order.id);
    r = await P('ingresarCompra', { ...compra, pedidoId: idPedido, proveedorId: null, productos: [], factura: '9001' });
    check('pasar el pedido a compra: toma proveedor, productos y costos del pedido', r.propuesta?.datos.purchase.items.length === 2 && r.propuesta.datos.purchase.supplierId === 1 && r.propuesta.datos.pedidoId === idPedido && r.propuesta.datos.purchase.items[0].cost === 1500, JSON.stringify(r));
    const propCompra = r.propuesta;
    const cambia = await P('ingresarCompra', { ...compra, pedidoId: idPedido, proveedorId: null, factura: '9001', productos: [{ productoId: 2, cantidad: null, costo: 1600, precioVenta: null, vencimiento: null }] });
    const lin = cambia.propuesta.datos.purchase.items;
    check('"la coca vino a 1.600": cambia solo esa, el resto queda como se pidió', lin.length === 2 && lin[0].cost === 1600 && lin[0].quantity === 12 && lin[1].cost === 300 && lin[1].quantity === 10, JSON.stringify(lin));
    const noLlego = await P('ingresarCompra', { ...compra, pedidoId: idPedido, proveedorId: null, factura: '9001', productos: [{ productoId: 1, cantidad: 0, costo: null, precioVenta: null, vencimiento: null }] });
    check('"el yogur no llegó": queda afuera', noLlego.propuesta.datos.purchase.items.length === 1 && noLlego.propuesta.datos.purchase.items[0].id === 2);
    check('mensaje que dice $1.600 con la propuesta en $1.500: se detecta', numerosFueraDePropuesta('24 Coca-Cola a $1.600 c/u, factura 9001', propCompra).join() === '1.600');
    check('mensaje que calza: pasa', numerosFueraDePropuesta(`Factura 9001, 12 a $1.500, total ${propCompra.filas.find(([k]) => k === 'Total')[1]}, hoy 2 de diciembre de 2026`, propCompra).length === 0, numerosFueraDePropuesta(`Factura 9001, 12 a $1.500, total ${propCompra.filas.find(([k]) => k === 'Total')[1]}`, propCompra).join());
    r = await purchaseActions.purchaseCreate(db, 'acme', KEVIN, { purchase: propCompra.datos.purchase });
    check('se ingresa la compra: suma stock y deja lotes', r.success && Number((await fila('SELECT stock FROM products WHERE id = 2')).stock) === 18 && Number((await fila('SELECT COUNT(*) n FROM product_lots WHERE purchase_id = ?', [r.purchaseId])).n) === 2, JSON.stringify(r));
    r = await purchaseActions.purchaseCreate(db, 'acme', KEVIN, { purchase: propCompra.datos.purchase });
    check('confirmar dos veces no la duplica', r.repetida === true && Number((await fila('SELECT stock FROM products WHERE id = 2')).stock) === 18);
    await purchaseActions.supplierOrderSetStatus(db, 'acme', KEVIN, { id: idPedido, status: 'received' });
    check('pedido ya recibido: no se ingresa dos veces', /ya fue recibido/.test((await P('ingresarCompra', { ...compra, pedidoId: idPedido, productos: [], factura: '9002' })).error));
    check('misma factura del mismo proveedor: no', /ya está ingresada/.test((await P('ingresarCompra', { ...compra, factura: '9001' })).error));
    r = await revisarAbono(db, 'acme', KEVIN, { clienteId: 1, monto: propAbono.datos.amount, deuda: propAbono.datos.deuda });
    check('abono: al confirmar recalcula el mismo reparto', r.success && JSON.stringify(r.distribution) === JSON.stringify(propAbono.datos.distribution), JSON.stringify(r));
    await q('UPDATE sales SET amount_paid = 12000 WHERE id = 1');
    check('si otro cajero recibió un pago mientras tanto: no lo pisa', /cambió/.test((await revisarAbono(db, 'acme', KEVIN, { clienteId: 1, monto: 25000, deuda: propAbono.datos.deuda })).error));
    r = await productDelete(db, 'acme', KEVIN, propBorrar.datos.id);
    check('se borra ese producto y ningún otro', r.success && !(await fila('SELECT 1 x FROM products WHERE id = 1')) && Number((await fila("SELECT COUNT(*) n FROM products WHERE company_id = 'acme'")).n) === 3);
    r = await P('borrarPedido', { pedidoId: idPedido });
    check('borrar pedido: avisa que la compra queda', /su compra queda igual/.test(r.propuesta?.avisos[0]));

    // ── Cambio de precio: solo viaja lo que cambió ──
    r = await proponerCambiosProducto(db, 'acme', { productoId: 2, precio: 2990, costo: null, margen: null, iva: null, categoria: null, oferta: null, precioOferta: null });
    check('cambiar precio: solo viaja el precio', JSON.stringify(r.propuesta?.datos) === '{"price":2990}' && r.propuesta.sku === '222' && r.propuesta.permiso === 'products.edit', JSON.stringify(r));
    await q('UPDATE products SET stock = 7 WHERE id = 2');
    r = await productUpdate(db, 'acme', KEVIN, 2, { ...r.propuesta.datos, _parcial: true });
    const coca = await fila('SELECT price, stock, cost, category FROM products WHERE id = 2');
    check('y no pisa el stock ni nada más', r.success && Number(coca.price) === 2990 && Number(coca.stock) === 7 && Number(coca.cost) === 1500 && coca.category === 'Bebidas', JSON.stringify(coca));
    r = await proponerCambiosProducto(db, 'acme', { productoId: 2, precio: null, costo: null, margen: null, iva: null, categoria: null, oferta: true, precioOferta: 2500 });
    check('oferta: viaja entera (precio, sin reglas viejas)', r.propuesta?.datos.is_offer === true && r.propuesta.datos.offer_price === 2500 && r.propuesta.datos.offer_until === null && r.propuesta.datos.price === undefined, JSON.stringify(r.propuesta?.datos));
} finally {
    db.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows la suelta después */ }
}
console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
