// Lo que el Asistente IA puede HACER: crear y borrar productos, pedidos a
// proveedor, compras, abonos de clientes y proveedores (Kevin, 2-dic-2026).
//
// EL MODELO NUNCA ESCRIBE. Cada herramienta de acá PREPARA la operación: valida,
// busca los datos reales y arma una propuesta con todo lo que va a pasar. La
// persona la ve en una tarjeta y la confirma (botón o un "sí" en el chat), y recién
// entonces la pantalla la ejecuta con LA MISMA acción que usan las pantallas de
// siempre (addProduct, addPurchase, registerClientPayment…). Así la tienda web, el
// stock, los lotes y la caja quedan igual que si se hiciera a mano.
//
// Si falta un dato, la herramienta responde qué falta y con qué opciones, para que
// el modelo lo pregunte en vez de inventarlo.

import { randomUUID } from 'node:crypto';
import { formatCurrency } from '../../src/utils/formatCurrency.js';
import { margenDesdePrecio, precioDesdeMargen } from '../../src/lib/impuestosProducto.js';
import { restoDeVenta, estaSaldada } from '../../src/utils/deuda.js';
import { tienePermiso } from './aiGuards.js';
import { SIN_TILDES, sinTildes } from './busquedaProductos.js';
import { resolverLinea, MODO_TOTAL } from '../../src/lib/calculoPedido.js';
import { cantidadValida, esFraccionable } from '../../src/lib/unidades.js';

const UNIDADES = ['Und', 'Kg', 'Caja', 'Lt', 'Mt'];
const MEDIOS_ABONO = ['Efectivo', 'Tarjeta', 'Transferencia'];
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const redondo = (v, d = 2) => Math.round((Number(v) || 0) * 10 ** d) / 10 ** d;
const texto = (v) => String(v ?? '').trim();

const falta = (faltan, extra = {}) => ({
    faltan, ...extra,
    instruccion: 'Todavía no hay propuesta. Pídele a la persona lo que falta, con las opciones si las hay, y vuelve a llamar con todo.',
});
const propuesta = (p) => ({
    propuesta: p,
    instruccion: 'Propuesta lista, todavía NO se hizo nada. Los datos que ves en la propuesta son los que se van a guardar: si alguno no es lo que pidió la persona, vuelve a llamar con el dato corregido antes de responder. Después dile en una o dos frases qué va a pasar, con los avisos, y pregúntale si está seguro. Lo confirma con el botón o respondiendo que sí.',
});

async function productosPorId(turso, companyId, ids) {
    const limpios = [...new Set(ids.map(Number).filter(Number.isFinite))];
    if (!limpios.length) return new Map();
    const r = await turso.execute({
        sql: `SELECT id, name, sku, unit, stock, cost, price, tax_rate, extra_taxes, category FROM products
              WHERE company_id = ? AND id IN (${limpios.map(() => '?').join(',')})`,
        args: [companyId, ...limpios],
    });
    return new Map(r.rows.map((p) => [Number(p.id), p]));
}

const proveedorPorId = async (turso, companyId, id) => (await turso.execute({
    sql: 'SELECT id, name, seller_name FROM suppliers WHERE id = ? AND company_id = ?', args: [Number(id), companyId],
})).rows[0];

const listaProveedores = async (turso, companyId) => (await turso.execute({
    sql: "SELECT id, name FROM suppliers WHERE company_id = ? AND COALESCE(status, 'active') = 'active' ORDER BY name LIMIT 80", args: [companyId],
})).rows.map((s) => ({ proveedor_id: Number(s.id), proveedor: s.name }));

// ── Productos ────────────────────────────────────────────────────────────

async function crearProducto(turso, companyId, session, p, { plata }) {
    const nombre = texto(p.nombre);
    const [cats, ivas] = await Promise.all([
        turso.execute({ sql: 'SELECT name FROM categories WHERE company_id = ? ORDER BY name', args: [companyId] }),
        turso.execute({ sql: 'SELECT name, rate, is_default FROM tax_rates WHERE company_id = ? ORDER BY is_default DESC, rate', args: [companyId] }),
    ]);
    const categorias = cats.rows.map((c) => c.name);
    const tasas = ivas.rows.map((i) => Number(i.rate));

    const faltan = [];
    const opciones = {};
    if (!nombre) faltan.push('nombre del producto');

    const categoria = categorias.find((c) => sinTildes(c) === sinTildes(p.categoria))
        || (texto(p.categoria) && categorias.filter((c) => sinTildes(c).includes(sinTildes(p.categoria))).length === 1
            ? categorias.find((c) => sinTildes(c).includes(sinTildes(p.categoria))) : null);
    if (!categoria) { faltan.push(texto(p.categoria) ? `categoría ("${p.categoria}" no existe)` : 'categoría'); opciones.categorias = categorias; }

    const unidad = UNIDADES.find((u) => u.toLowerCase() === texto(p.unidad).toLowerCase());
    if (!unidad) { faltan.push('unidad de venta'); opciones.unidades = UNIDADES; }

    let iva = num(p.iva);
    if (iva === null) iva = tasas.length ? tasas[0] : 0;
    else if (tasas.length && !tasas.includes(iva)) { faltan.push(`IVA (${iva}% no está creado)`); opciones.iva = tasas; }

    const costo = num(p.costo);
    const margen = num(p.margen);
    let precio = num(p.precio);
    if (!(precio > 0) && costo > 0 && margen !== null) precio = Math.round(precioDesdeMargen(costo, margen, iva, null));
    if (!(precio > 0)) faltan.push('precio de venta (o costo y % de utilidad)');
    if (costo === null) faltan.push('costo (0 si no se sabe)');
    const stock = num(p.stock);
    if (stock === null) faltan.push('stock inicial (puede ser 0)');
    let sku = texto(p.sku);
    if (!sku && p.sinCodigo === true) sku = `INT-${Date.now().toString(36).toUpperCase()}`;
    if (!sku) faltan.push('código de barras (si no tiene, se le pone uno interno)');
    if (faltan.length) return falta(faltan, { opciones });
    if (costo < 0 || precio < 0 || !Number.isFinite(stock)) return { error: 'El precio, el costo y el stock tienen que ser números válidos.' };

    const dup = await turso.execute({ sql: 'SELECT id, name FROM products WHERE company_id = ? AND sku = ? LIMIT 1', args: [companyId, sku] });
    if (dup.rows[0]) return { error: `Ya existe "${dup.rows[0].name}" con el código ${sku}. Si es el mismo producto no hace falta crearlo; si es otro, pide otro código.` };

    let proveedor = null;
    const avisos = [];
    if (texto(p.proveedor)) {
        const r = await turso.execute({
            sql: `SELECT name FROM suppliers WHERE company_id = ? AND ${SIN_TILDES('name')} LIKE ? ORDER BY LENGTH(name) LIMIT 1`,
            args: [companyId, `%${sinTildes(p.proveedor)}%`],
        });
        proveedor = r.rows[0]?.name || null;
        if (!proveedor) avisos.push(`El proveedor "${p.proveedor}" no está creado: el producto queda sin proveedor.`);
    }
    const parecido = await turso.execute({
        sql: `SELECT name FROM products WHERE company_id = ? AND ${SIN_TILDES('name')} = ? LIMIT 1`, args: [companyId, sinTildes(nombre)],
    });
    if (parecido.rows[0]) avisos.push(`Ya hay un producto llamado "${parecido.rows[0].name}".`);
    if (costo > 0 && precio / (1 + iva / 100) < costo) avisos.push('El precio sin IVA queda por debajo del costo.');

    const utilidad = margenDesdePrecio(precio, costo, iva, null);
    return propuesta({
        tipo: 'crear_producto', titulo: 'Crear producto', boton: 'Crear el producto',
        filas: [
            ['Nombre', nombre], ['Código', sku], ['Categoría', categoria], ['Unidad', unidad],
            ['Costo', plata(costo)], ['Precio de venta', plata(precio)], ['Utilidad', utilidad === null ? 'sin costo' : `${redondo(utilidad, 1)}%`],
            ['IVA', `${iva}%`], ['Stock inicial', String(stock)], ['Proveedor', proveedor || 'ninguno'],
        ],
        avisos,
        datos: {
            name: nombre, sku, category: categoria, unit: unidad, cost: costo, price: precio, tax_rate: iva, stock, supplier: proveedor,
            price_ranges: [], is_offer: false, offer_price: 0, sale_mode: 'sale_only',
        },
    });
}

async function borrarProducto(turso, companyId, session, { productoId }, { plata }) {
    const id = Number(productoId);
    if (!(id > 0)) return falta(['qué producto (búscalo con buscarProducto y usa su id)']);
    const p = (await productosPorId(turso, companyId, [id])).get(id);
    if (!p) return { error: 'No hay un producto con ese id.' };
    const r = await turso.batch([
        { sql: "SELECT COUNT(*) AS n FROM product_combo_items ci JOIN product_combos k ON k.id = ci.combo_id WHERE k.company_id = ? AND ci.product_id = ? AND k.is_active = 1", args: [companyId, id] },
        { sql: 'SELECT COUNT(*) AS n FROM product_presentations WHERE company_id = ? AND product_id = ?', args: [companyId, id] },
        { sql: "SELECT COUNT(DISTINCT o.id) AS n FROM preorder_items i JOIN preorders o ON o.id = i.preorder_id WHERE o.company_id = ? AND i.product_id = ? AND o.status NOT IN ('delivered', 'cancelled')", args: [companyId, id] },
        { sql: 'SELECT COUNT(*) AS n FROM product_production WHERE company_id = ? AND (recipe LIKE ? OR recipe LIKE ?)', args: [companyId, `%"product_id":${id},%`, `%"product_id":${id}}%`] },
    ], 'read');
    const cuenta = r.map((x) => Number(x.rows[0]?.n || 0));
    const avisos = ['Se borra del inventario y no se puede deshacer. Las boletas y compras anteriores no cambian.'];
    if (Number(p.stock) > 0) avisos.push(`Todavía tiene stock: ${redondo(p.stock, 3)} (${plata(Number(p.stock) * Number(p.cost))} al costo).`);
    if (cuenta[0]) avisos.push(`Está en ${cuenta[0]} combo(s) activo(s).`);
    if (cuenta[1]) avisos.push(`Tiene ${cuenta[1]} unidad(es) de medida (caja, pack).`);
    if (cuenta[2]) avisos.push(`Está en ${cuenta[2]} encargo(s) sin entregar.`);
    if (cuenta[3]) avisos.push('Se usa en una receta de Producción.');
    return propuesta({
        tipo: 'borrar_producto', titulo: 'Borrar producto', boton: 'Sí, borrar el producto', peligro: true,
        filas: [['Producto', p.name], ['Código', p.sku || 'sin código'], ['Categoría', p.category || 'ninguna'], ['Precio', plata(p.price)], ['Stock', String(redondo(p.stock, 3))]],
        avisos,
        datos: { id, sku: p.sku, name: p.name },
    });
}

// ── Pedidos a proveedor ──────────────────────────────────────────────────

// Se puede armar de a poco, dictando mientras se compra (Kevin, 4-dic-2026: «estoy
// comprando y a medida que voy agregando te voy diciendo y me vas armando la lista»).
// VECI contestaba que no podía: había que darle el pedido entero de una vez, porque la
// tarjeta no traía los id de los productos y para sumar uno tenía que rehacer la lista
// sin esos datos. Ahora la pantalla manda la lista que se viene armando
// (`pedidoEnArmado`) y acá se le suma lo nuevo: el modelo solo dice lo nuevo.
//
//   lista 'nueva'     la lista es exactamente lo que viene
//   lista 'agregar'   se suma a la que hay; el mismo producto suma la cantidad y queda
//                     con el costo nuevo, igual que la pantalla Pedidos
//   lista 'corregir'  cambia los productos nombrados (cantidad 0 = sacarlo); el resto queda
//
// Cada renglón se cuenta como en la pantalla Pedidos (src/lib/calculoPedido.js): con el
// costo sin IVA, o con lo que se pagó por todo el renglón, que es el modo «Por caja»:
// «el saco de 25 kilos me costó $18.000» → 25 kg a $720 el kilo con IVA.
//
// Sin proveedor se puede seguir armando; la tarjeta no deja crearlo hasta saberlo.

const MAX_RENGLONES = 200;
const LISTAS = ['nueva', 'agregar', 'corregir'];
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const unidadCorta = (u) => (/^und$/i.test(texto(u) || 'Und') ? 'un.' : texto(u).toLowerCase());

/**
 * La lista que se viene armando, tal como la manda la pantalla. Viene del navegador:
 * se toman solo id, cantidad, costo e IVA, y el nombre, la unidad y la empresa se
 * vuelven a leer de la base.
 */
export function leerPedidoEnArmado(v) {
    if (!v || typeof v !== 'object' || !Array.isArray(v.items)) return null;
    const items = v.items.slice(0, MAX_RENGLONES).map((i) => {
        const cost = Number(i?.cost);
        const taxRate = Number(i?.taxRate);
        const conIva = Number(i?.costWithTax);
        // El costo con IVA se respeta si calza con el neto (en el modo «Por caja» sale
        // de lo pagado y es exacto); si no, se recalcula.
        const costWithTax = conIva > 0 && Math.abs(conIva - cost * (1 + taxRate / 100)) <= Math.max(0.05, conIva * 0.001) ? conIva : cost * (1 + taxRate / 100);
        return { id: Number(i?.id), quantity: Number(i?.quantity), cost, taxRate, costWithTax };
    }).filter((i) => i.id > 0 && i.quantity > 0 && i.cost > 0 && Number.isFinite(i.taxRate) && i.taxRate >= 0 && i.taxRate <= 100);
    return {
        proveedorId: Number(v.proveedorId) > 0 ? Number(v.proveedorId) : null,
        llega: FECHA.test(texto(v.llega)) ? texto(v.llega) : null,
        items,
    };
}

async function crearPedido(turso, companyId, session, p, { plata, pedidoEnArmado = null }) {
    const lista = LISTAS.includes(p.lista) ? p.lista : 'nueva';
    const previo = lista === 'nueva' ? null : pedidoEnArmado;
    const nuevas = Array.isArray(p.productos) ? p.productos : [];
    const proveedorId = p.proveedorId || previo?.proveedorId || null;

    if (!nuevas.length && !previo?.items?.length) {
        const faltan = [];
        const extra = {};
        if (!proveedorId) { faltan.push('proveedor'); extra.opciones = { proveedores: await listaProveedores(turso, companyId) }; }
        faltan.push('productos y cantidades');
        return falta(faltan, extra);
    }
    const proveedor = proveedorId ? await proveedorPorId(turso, companyId, proveedorId) : null;
    if (proveedorId && !proveedor) return falta(['proveedor (ese no existe)'], { opciones: { proveedores: await listaProveedores(turso, companyId) } });

    const fichas = await productosPorId(turso, companyId, [...(previo?.items || []).map((i) => i.id), ...nuevas.map((l) => l.productoId)]);
    const renglones = new Map();
    const avisos = [];
    for (const i of previo?.items || []) {
        const f = fichas.get(i.id);
        if (!f) { avisos.push(`Un producto de la lista ya no existe (id ${i.id}): se sacó.`); continue; }
        renglones.set(i.id, { f, cantidad: i.quantity, costo: i.cost, conIva: i.costWithTax, tasa: i.taxRate });
    }
    for (const l of nuevas) {
        const f = fichas.get(Number(l.productoId));
        if (!f) return { error: `No existe el producto con id ${l.productoId}. Búscalo con buscarProducto.` };
        const id = Number(f.id);
        const ya = renglones.get(id);
        if (lista === 'corregir' && num(l.cantidad) === 0) { renglones.delete(id); continue; }
        const cantidad = cantidadValida(num(l.cantidad) ?? (lista === 'corregir' ? ya?.cantidad : null), f.unit);
        if (!cantidad) return falta([`cantidad de "${f.name}"`]);
        const tasa = lista === 'corregir' && ya ? ya.tasa : Number(f.tax_rate) || 0;
        const pagado = num(l.total);
        let costo;
        let conIva;
        if (pagado > 0) {
            const r = resolverLinea({ modo: MODO_TOTAL, cantidad, total: pagado, tasa });
            costo = r.neto;
            conIva = r.bruto;
        } else {
            costo = num(l.costo) ?? (lista === 'corregir' && ya ? ya.costo : null) ?? (Number(f.cost) || null);
            conIva = lista === 'corregir' && ya && num(l.costo) === null ? ya.conIva : costo * (1 + tasa / 100);
        }
        if (!(costo > 0)) return falta([`costo de "${f.name}": lo que se pagó por todo (con IVA) o el costo unitario sin IVA (la ficha no lo tiene)`]);
        // Como la pantalla Pedidos: el mismo producto suma la cantidad y queda con el costo nuevo.
        renglones.set(id, { f, cantidad: lista === 'agregar' && ya ? ya.cantidad + cantidad : cantidad, costo, conIva, tasa });
    }
    if (renglones.size > MAX_RENGLONES) return { error: `Un pedido puede tener hasta ${MAX_RENGLONES} productos.` };
    if (!renglones.size) return falta(['productos y cantidades (la lista quedó vacía)']);

    const items = [...renglones.values()].map(({ f, cantidad, costo, conIva, tasa }) => ({
        id: Number(f.id), name: f.name, sku: f.sku, unit: f.unit || 'Und', cost: costo, costWithTax: conIva, quantity: cantidad, taxRate: tasa, total: conIva * cantidad,
    }));
    const total = items.reduce((s, i) => s + i.total, 0);
    const llega = texto(p.llega) || previo?.llega || null;
    const bloqueada = proveedor ? null : 'Falta el proveedor: dime a quién es el pedido para poder crearlo.';
    const armando = lista !== 'nueva' || !proveedor;
    return {
        propuesta: {
            tipo: 'crear_pedido', titulo: proveedor ? 'Crear pedido a proveedor' : 'Pedido en armado', boton: 'Crear el pedido',
            // armando: la pantalla no toma un «no» a secas como «bórralo» (suele ser «nada más»).
            ...(bloqueada ? { bloqueada } : {}), ...(armando ? { armando: true } : {}),
            filas: [
                ['Proveedor', proveedor?.name || 'falta'], ['Productos', String(items.length)], ['Total con IVA', plata(total)], ...(llega ? [['Llega', llega]] : []),
                // Lo de este mensaje, tal como se dijo: «otro saco a $18.000» con la papa ya en
                // $36.000. Sin esto el control de cifras rechazaba el mensaje (prueba real, 4-dic).
                ...(lista !== 'nueva' && nuevas.length ? [[lista === 'agregar' ? 'Recién agregado' : 'Recién cambiado', nuevas.map((l) => {
                    const f = fichas.get(Number(l.productoId));
                    if (num(l.cantidad) === 0) return `${f.name}: se saca`;
                    const q = num(l.cantidad);
                    return `${f.name}${q ? ` ${redondo(q, 3)} ${unidadCorta(f.unit)}` : ''}${num(l.total) > 0 ? ` por ${plata(l.total)}` : num(l.costo) > 0 ? ` a ${plata(l.costo)} + IVA` : ''}`;
                }).join('; ')]] : []),
            ],
            items: items.map((i) => ({
                nombre: i.name, cantidad: `${redondo(i.quantity, 3)} ${unidadCorta(i.unit)}`,
                costo: `${plata(i.cost)}${i.taxRate ? ' + IVA' : ''}`, costo_con_iva: plata(i.costWithTax), total: plata(i.total),
            })),
            avisos: ['No mueve stock ni plata hasta que se ingrese la compra.', ...avisos],
            datos: {
                supplier_id: proveedor ? Number(proveedor.id) : null, supplier_name: proveedor?.name || null, seller_name: proveedor?.seller_name || null,
                total_amount: total, items, expected_delivery_date: llega,
            },
        },
        instruccion: armando
            ? `Lista actualizada en la pantalla, todavía NO se creó nada. Dile en una frase qué quedó anotado y cómo va (productos y total) y pregunta «¿qué más?», con una pregunta abierta: un «sí» lo crearía. Cuando diga que terminó, pregúntale si lo crea.${proveedor ? '' : ' Falta el proveedor: pregúntalo cuando termine de dictar (búscalo en el tema proveedores) y vuelve a llamar con lista "agregar", productos vacío y su proveedorId.'}`
            : propuesta({}).instruccion,
    };
}

async function borrarPedido(turso, companyId, session, { pedidoId }, { plata }) {
    const id = Number(pedidoId);
    if (!(id > 0)) return falta(['número del pedido']);
    const k = (await turso.execute({ sql: 'SELECT id, supplier_name, total_amount, status FROM supplier_orders WHERE id = ? AND company_id = ?', args: [id, companyId] })).rows[0];
    if (!k) return { error: `No existe el pedido #${id}.` };
    return propuesta({
        tipo: 'borrar_pedido', titulo: `Borrar pedido #${id}`, boton: 'Sí, borrar el pedido', peligro: true,
        filas: [['Pedido', `#${id}`], ['Proveedor', k.supplier_name], ['Total', plata(k.total_amount)], ['Estado', k.status === 'received' ? 'Recibido' : k.status === 'cancelled' ? 'Cancelado' : 'Pendiente']],
        avisos: k.status === 'received' ? ['Este pedido ya se recibió: su compra queda igual, solo se borra el pedido.'] : ['No se puede deshacer.'],
        datos: { id },
    });
}

// ── Compras ──────────────────────────────────────────────────────────────

async function crearCompra(turso, companyId, session, p, { plata, hoy }) {
    let pedido = null;
    let lineas = Array.isArray(p.productos) ? p.productos : [];
    if (p.pedidoId) {
        pedido = (await turso.execute({ sql: 'SELECT id, supplier_id, supplier_name, status, items, invoice_number FROM supplier_orders WHERE id = ? AND company_id = ?', args: [Number(p.pedidoId), companyId] })).rows[0];
        if (!pedido) return { error: `No existe el pedido #${p.pedidoId}.` };
        if (pedido.status === 'received') return { error: `El pedido #${p.pedidoId} ya fue recibido y cargado como compra: no se puede ingresar dos veces.` };
        // Los renglones del pedido, con lo que cambió al llegar. Lo que no se nombra
        // queda como se pidió: pedirle al modelo la lista entera era la forma de que
        // se le olvidara un cambio.
        let guardados = [];
        try { guardados = JSON.parse(pedido.items) || []; } catch { /* pedido sin renglones legibles */ }
        const cambios = new Map(lineas.map((l) => [Number(l.productoId), l]));
        const delPedido = guardados.map((i) => {
            const c = cambios.get(Number(i.id));
            cambios.delete(Number(i.id));
            return {
                ...c, productoId: i.id, cantidad: num(c?.cantidad) ?? i.quantity, costo: num(c?.costo) ?? i.cost,
                iva: i.taxRate, codigo: i.codigoProveedor,
            };
        });
        lineas = [...delPedido, ...cambios.values()].filter((l) => num(l.cantidad) !== 0);
    }
    const faltan = [];
    const extra = {};
    const idProveedor = p.proveedorId || pedido?.supplier_id;
    const proveedor = idProveedor ? await proveedorPorId(turso, companyId, idProveedor) : null;
    if (!proveedor) { faltan.push('proveedor'); extra.opciones = { proveedores: await listaProveedores(turso, companyId) }; }
    if (!lineas.length) faltan.push('productos, cantidades y costos');
    const factura = p.factura === null || p.factura === undefined ? texto(pedido?.invoice_number) : texto(p.factura);
    if (!factura && p.sinFactura !== true) faltan.push('número de factura (o si es sin factura)');
    if (p.esCredito === null || p.esCredito === undefined) faltan.push('si se pagó al contado o es a crédito');
    if (p.esCredito === true && !(num(p.diasCredito) > 0)) faltan.push('días de crédito');
    if (p.esCredito === false && !MEDIOS_COMPRA.includes(p.medioPago)) { faltan.push('medio de pago'); extra.opciones = { ...(extra.opciones || {}), medios: MEDIOS_COMPRA }; }
    if (faltan.length) return falta(faltan, extra);

    const fecha = /^\d{4}-\d{2}-\d{2}$/.test(texto(p.fecha)) ? texto(p.fecha) : hoy;
    const fichas = await productosPorId(turso, companyId, lineas.map((l) => l.productoId));
    const items = [];
    const avisos = [];
    for (const l of lineas) {
        const f = fichas.get(Number(l.productoId));
        if (!f) return { error: `No existe el producto con id ${l.productoId}. Búscalo con buscarProducto, o créalo primero.` };
        const cantidad = num(l.cantidad);
        const costo = num(l.costo) ?? Number(f.cost);
        if (!(cantidad > 0)) return falta([`cantidad de "${f.name}"`]);
        if (!(costo > 0)) return falta([`costo sin IVA de "${f.name}"`]);
        const tasa = num(l.iva) ?? (Number(f.tax_rate) || 0);
        const precio = num(l.precioVenta) > 0 ? num(l.precioVenta) : Number(f.price) || 0;
        items.push({
            id: Number(f.id), name: f.name, sku: f.sku || '', quantity: cantidad, cost: costo, price: precio, tax: tasa, total: cantidad * costo,
            expiryDate: /^\d{4}-\d{2}-\d{2}$/.test(texto(l.vencimiento)) ? texto(l.vencimiento) : null, batchNumber: null, codigoProveedor: l.codigo || null,
        });
        const antes = Number(f.cost) || 0;
        const util = margenDesdePrecio(precio, costo, tasa, f.extra_taxes);
        if (util !== null && util < 0) avisos.push(`"${f.name}" quedaría vendiéndose bajo el costo (${plata(precio)}).`);
        else if (antes > 0 && costo > antes * 1.03 && util !== null) {
            avisos.push(`"${f.name}" sube de costo (${plata(antes)} a ${plata(costo)}) y queda con ${redondo(util, 1)}% de utilidad al precio de ${plata(precio)}.`);
        }
    }
    if (factura) {
        const rep = await turso.execute({ sql: 'SELECT id FROM purchases WHERE company_id = ? AND supplier_id = ? AND invoice_number = ? LIMIT 1', args: [companyId, Number(proveedor.id), factura] });
        if (rep.rows[0]) return { error: `La factura ${factura} de ${proveedor.name} ya está ingresada (compra #${rep.rows[0].id}). No la ingreses dos veces.` };
    }
    const neto = items.reduce((s, i) => s + i.total, 0);
    const iva = items.reduce((s, i) => s + i.total * (i.tax / 100), 0);
    const dias = p.esCredito ? Math.round(num(p.diasCredito)) : null;
    const vence = dias ? new Date(Date.parse(`${fecha}T12:00:00Z`) + dias * 86400000).toISOString().slice(0, 10) : '';
    return propuesta({
        tipo: 'crear_compra', titulo: pedido ? `Ingresar la compra del pedido #${pedido.id}` : 'Ingresar compra', boton: 'Ingresar la compra',
        filas: [
            ['Proveedor', proveedor.name], ['Factura', factura || 'sin factura'], ['Fecha', fecha],
            ['Pago', p.esCredito ? `Crédito a ${dias} días (vence ${vence})` : p.medioPago],
            ['Neto', plata(neto)], ['IVA', plata(iva)], ['Total', plata(neto + iva)],
        ],
        items: items.map((i) => ({ nombre: i.name, cantidad: redondo(i.quantity, 3), costo: plata(i.cost) })),
        avisos: ['Suma el stock y actualiza el costo de cada producto.', ...avisos],
        datos: {
            purchase: {
                supplierId: Number(proveedor.id), supplierName: proveedor.name, invoiceNumber: factura, date: fecha, total: neto + iva, items,
                isCredit: Boolean(p.esCredito), creditDays: dias, expiryDate: vence, deposit: 0, paymentMethod: p.esCredito ? 'Efectivo' : p.medioPago,
                observation: null, document: null, claveCliente: `asistente-${randomUUID()}`,
            },
            pedidoId: pedido ? Number(pedido.id) : null,
        },
    });
}

// ── Abonos de clientes ───────────────────────────────────────────────────

/** El reparto de un abono, de la boleta más vieja a la más nueva (igual que la pantalla de Clientes). */
async function repartirAbono(turso, companyId, clienteId, monto) {
    const r = await turso.execute({
        sql: `SELECT id, date, total, amount_paid FROM sales
              WHERE company_id = ? AND client_id = ? AND payment_method = 'Crédito' AND status NOT IN ('paid', 'cancelled')
              ORDER BY date ASC`,
        args: [companyId, Number(clienteId)],
    });
    const abiertas = r.rows.filter((s) => !estaSaldada(s));
    const deuda = abiertas.reduce((s, x) => s + restoDeVenta(x), 0);
    let queda = Math.min(monto, deuda);
    const aplicado = queda;
    const distribution = [];
    for (const s of abiertas) {
        if (queda <= 0) break;
        const resto = restoDeVenta(s);
        const abono = Math.min(queda, resto);
        queda -= abono;
        distribution.push({ saleId: Number(s.id), amount: abono, fullyPaid: resto - abono < 1, newTotalPaid: (Number(s.amount_paid) || 0) + abono });
    }
    return { deuda, aplicado, distribution };
}

async function abonoCliente(turso, companyId, session, p, { plata }) {
    const faltan = [];
    if (!Number.isFinite(Number(p.clienteId)) || !p.clienteId) faltan.push('qué cliente (búscalo en el tema clientes y usa su cliente_id)');
    const monto = num(p.monto);
    if (!(monto > 0)) faltan.push('monto del abono');
    if (!MEDIOS_ABONO.includes(p.medioPago)) faltan.push('medio de pago');
    if (faltan.length) return falta(faltan, { opciones: { medios: MEDIOS_ABONO } });

    const c = (await turso.execute({ sql: 'SELECT id, name FROM clients WHERE id = ? AND company_id = ?', args: [Number(p.clienteId), companyId] })).rows[0];
    if (!c) return { error: 'No hay un cliente con ese id.' };
    const { deuda, aplicado, distribution } = await repartirAbono(turso, companyId, c.id, monto);
    if (!distribution.length) return { error: `${c.name} no tiene boletas pendientes de pago.` };

    const avisos = [];
    if (monto > deuda) avisos.push(`Debe ${plata(deuda)}: se aplica solo eso, sobran ${plata(monto - deuda)}.`);
    if (p.medioPago === 'Efectivo') {
        const caja = await turso.execute({ sql: "SELECT id FROM cash_registers WHERE company_id = ? AND user_id = ? AND status = 'open' LIMIT 1", args: [companyId, session?.uid ?? null] });
        if (!caja.rows[0]) avisos.push('No tienes una caja abierta: el abono queda registrado, pero el efectivo no entra a ninguna caja.');
    }
    const pagadas = distribution.filter((d) => d.fullyPaid).length;
    return propuesta({
        tipo: 'abono_cliente', titulo: 'Registrar pago de cliente', boton: 'Registrar el pago',
        filas: [
            ['Cliente', c.name], ['Abono', plata(aplicado)], ['Medio de pago', p.medioPago], ['Debe ahora', plata(deuda)], ['Queda debiendo', plata(deuda - aplicado)],
            ['Boletas', `${pagadas} pagada(s)${distribution.length > pagadas ? `, ${distribution.length - pagadas} con abono parcial` : ''}`],
        ],
        avisos,
        datos: { client: { id: Number(c.id), name: c.name }, amount: aplicado, distribution, paymentMethod: p.medioPago, deuda: redondo(deuda) },
    });
}

/**
 * Al confirmar, se vuelve a calcular el reparto: entre la propuesta y el "sí" otro
 * cajero pudo recibir un pago del mismo cliente, y el reparto viejo lo pisaría.
 */
export async function revisarAbono(turso, companyId, session, { clienteId, monto, deuda }) {
    if (!(await tienePermiso(turso, session.uid, companyId, 'clients.manage_payments'))) return { success: false, error: 'No tienes permiso para registrar pagos de clientes.' };
    const r = await repartirAbono(turso, companyId, clienteId, Number(monto));
    if (Math.abs(redondo(r.deuda) - Number(deuda)) >= 1) return { success: false, error: 'La deuda de este cliente cambió mientras tanto. Pide el abono de nuevo.' };
    return { success: true, distribution: r.distribution, amount: r.aplicado };
}

// ── Proveedores ──────────────────────────────────────────────────────────

async function crearProveedor(turso, companyId, session, p) {
    const nombre = texto(p.nombre);
    if (!nombre) return falta(['nombre del proveedor']);
    const ya = await turso.execute({ sql: `SELECT id, name FROM suppliers WHERE company_id = ? AND ${SIN_TILDES('name')} = ? LIMIT 1`, args: [companyId, sinTildes(nombre)] });
    if (ya.rows[0]) return { error: `El proveedor "${ya.rows[0].name}" ya existe (proveedor_id ${ya.rows[0].id}).` };
    const datos = { name: nombre, seller_name: texto(p.vendedor), order_days: texto(p.diasPedido), delivery_days: texto(p.diasEntrega), status: 'active' };
    return propuesta({
        tipo: 'crear_proveedor', titulo: 'Crear proveedor', boton: 'Crear el proveedor',
        filas: [['Nombre', nombre], ['Vendedor', datos.seller_name || '-'], ['Días de pedido', datos.order_days || '-'], ['Días de entrega', datos.delivery_days || '-']],
        avisos: [], datos,
    });
}

// ── Control de inventario ───────────────────────────────────────────────
//
// Kevin, 11-dic-2026: «cuádrame los demás productos de Coca Cola en 0, menos los 30
// que ya cuadré a mano». VECI no podía: solo leía los controles. Esto PREPARA un
// control de inventario entero; al confirmar se guarda con controlBulk
// (inventoryActions.js), que deja el mismo rastro que el control hecho a mano.

const MAX_CONTEO = 500;
const cifra = (v) => new Intl.NumberFormat('es-CL', { maximumFractionDigits: 3 }).format(Number(v) || 0);

async function cuadrarInventario(turso, companyId, session, p, { plata, hoy }) {
    const sueltos = Array.isArray(p.productos) ? p.productos : [];
    const excluir = [...new Set((Array.isArray(p.excluirControles) ? p.excluirControles : []).map(Number).filter((n) => n > 0))];
    // «menos Monster»: productos del grupo que la persona saca a mano de la lista.
    const sacados = new Set((Array.isArray(p.excluirProductos) ? p.excluirProductos : []).map(Number).filter((n) => n > 0));
    const proveedor = p.proveedorId ? await proveedorPorId(turso, companyId, p.proveedorId) : null;
    if (p.proveedorId && !proveedor) return falta(['proveedor (ese no existe)'], { opciones: { proveedores: await listaProveedores(turso, companyId) } });
    const categoria = texto(p.categoria);
    const hayGrupo = Boolean(proveedor || categoria);
    if (!sueltos.length && !hayGrupo) return falta(['qué productos contar: uno por uno con lo que se contó, o todos los de un proveedor o una categoría con lo que quedó en cada uno']);
    const paraTodos = num(p.contadoParaTodos);
    // Ojo: null >= 0 da true en JavaScript; un dato que no vino tiene que preguntarse.
    if (hayGrupo && !(paraTodos !== null && paraTodos >= 0)) return falta(['cuánto quedó contado en cada producto del grupo (por ejemplo 0)']);

    // Todos los del grupo, según la ficha de cada producto (es lo mismo que usa el
    // control «por proveedor» de la pantalla).
    let grupo = [];
    if (hayGrupo) {
        const conds = ['company_id = ?'];
        const args = [companyId];
        if (proveedor) { conds.push(`${SIN_TILDES('supplier')} = ?`); args.push(sinTildes(proveedor.name)); }
        if (categoria) { conds.push(`${SIN_TILDES('category')} = ?`); args.push(sinTildes(categoria)); }
        const r = await turso.execute({ sql: `SELECT id, name, sku, unit, stock, cost FROM products WHERE ${conds.join(' AND ')} ORDER BY name LIMIT ${MAX_CONTEO + 1}`, args });
        grupo = r.rows;
        if (!grupo.length) return { error: `No hay productos ${proveedor ? `con el proveedor ${proveedor.name}` : ''}${proveedor && categoria ? ' y' : ''}${categoria ? ` en la categoría ${categoria}` : ''}.` };
    }

    // Los que ya se contaron en otro control y no se tocan.
    const excluidos = new Set();
    let nombresControles = [];
    if (excluir.length) {
        const marcas = excluir.map(() => '?').join(',');
        const [items, controles] = await turso.batch([
            { sql: `SELECT ci.product_id FROM inventory_control_items ci JOIN inventory_controls k ON k.id = ci.control_id WHERE k.company_id = ? AND ci.control_id IN (${marcas})`, args: [companyId, ...excluir] },
            { sql: `SELECT id, name FROM inventory_controls WHERE company_id = ? AND id IN (${marcas})`, args: [companyId, ...excluir] },
        ], 'read');
        if (controles.rows.length !== excluir.length) return { error: 'Uno de los controles para dejar afuera no existe: busca su control_id en el tema controles_inventario.' };
        items.rows.forEach((x) => excluidos.add(Number(x.product_id)));
        nombresControles = controles.rows.map((k) => `«${k.name}»`);
    }

    const fichas = await productosPorId(turso, companyId, sueltos.map((l) => l.productoId));
    const renglones = new Map();
    let afuera = 0;
    let sacadosDelGrupo = 0;
    for (const f of grupo) {
        if (excluidos.has(Number(f.id))) { afuera++; continue; }
        if (sacados.has(Number(f.id))) { sacadosDelGrupo++; continue; }
        renglones.set(Number(f.id), { f, contado: paraTodos });
    }
    // Lo que se nombró uno por uno manda sobre el grupo.
    for (const l of sueltos) {
        const f = fichas.get(Number(l.productoId));
        if (!f) return { error: `No existe el producto con id ${l.productoId}. Búscalo con buscarProducto.` };
        const contado = num(l.contado);
        if (!(contado !== null && contado >= 0)) return falta([`cuánto se contó de "${f.name}"`]);
        if (!esFraccionable(f.unit) && !Number.isInteger(contado)) return falta([`cuánto se contó de "${f.name}" (se cuenta por unidad, sin decimales)`]);
        renglones.set(Number(f.id), { f, contado });
    }
    if (renglones.size > MAX_CONTEO) return { error: `Son más de ${MAX_CONTEO} productos: divídelo en partes (por categoría, por ejemplo).` };
    if (!renglones.size) return { error: 'No queda ningún producto por contar con lo que se dejó afuera.' };

    const filasConteo = [...renglones.values()].map(({ f, contado }) => {
        const sistema = Number(f.stock) || 0;
        const dif = redondo(contado - sistema, 3);
        return { id: Number(f.id), nombre: f.name, sistema, contado, dif, valor: dif * (Number(f.cost) || 0) };
    });
    const cambian = filasConteo.filter((r) => Math.abs(r.dif) >= 0.001).sort((a, b) => Math.abs(b.valor) - Math.abs(a.valor));
    const faltante = cambian.filter((r) => r.dif < 0).reduce((s, r) => s - r.valor, 0);
    const sobrante = cambian.filter((r) => r.dif > 0).reduce((s, r) => s + r.valor, 0);
    const negativos = filasConteo.filter((r) => r.sistema < 0).length;
    const nombre = texto(p.nombre).slice(0, 120)
        || `${proveedor ? proveedor.name : categoria || 'Conteo'}${sueltos.length && hayGrupo ? ' y otros' : ''} (VECI, ${hoy || 'hoy'})`;
    const tipo = sueltos.length ? 'free' : proveedor && !categoria ? 'supplier' : categoria && !proveedor ? 'category' : 'free';

    const avisos = ['Queda como un control de inventario más, con su Reporte, y cada cambio en el historial de ajustes de stock.'];
    if (hayGrupo) avisos.push(`Toma los productos ${proveedor ? `que en su ficha tienen como proveedor a ${proveedor.name}` : ''}${proveedor && categoria ? ' y ' : ''}${categoria ? `de la categoría ${categoria}` : ''}: revisa la lista antes de confirmar.`);
    if (negativos) avisos.push(`${negativos} ${negativos === 1 ? 'producto tenía' : 'productos tenían'} stock negativo: queda${negativos === 1 ? '' : 'n'} en lo contado.`);
    return propuesta({
        tipo: 'control_inventario', titulo: 'Cuadrar inventario', boton: 'Aplicar el conteo',
        peligro: cambian.length >= 10,
        filas: [
            ['Control', nombre], ['Productos', String(filasConteo.length)],
            ...(afuera ? [['Quedan afuera', `${afuera}, ya contados en ${nombresControles.join(' y ')}`]] : []),
            ...(sacadosDelGrupo ? [['Sacados a pedido', String(sacadosDelGrupo)]] : []),
            ['Cambian de stock', String(cambian.length)], ['Ya estaban bien', String(filasConteo.length - cambian.length)],
            ['Faltante al costo', plata(faltante)], ['Sobrante al costo', plata(sobrante)],
        ],
        // Solo los que cambian, del que más plata mueve al que menos.
        items: cambian.map((r) => ({ nombre: r.nombre, cambio: `${cifra(r.sistema)} → ${cifra(r.contado)} (${r.dif > 0 ? '+' : ''}${cifra(r.dif)})` })),
        avisos,
        datos: { name: nombre, type: tipo, category: tipo === 'supplier' ? proveedor.name : tipo === 'category' ? categoria : null, items: filasConteo.map((r) => ({ productId: r.id, countedStock: r.contado })) },
    });
}

// ── Registro ─────────────────────────────────────────────────────────────

const MEDIOS_COMPRA = ['Efectivo', 'Transferencia', 'Tarjeta'];
const nulo = (tipo) => [tipo, 'null'];
const LINEA_PEDIDO = {
    type: 'array',
    description: 'Los productos de este mensaje, uno por renglón.',
    items: {
        type: 'object',
        properties: {
            productoId: { type: 'number', description: 'id del producto, de buscarProducto' },
            cantidad: { type: nulo('number'), description: 'En la unidad del producto: kilos si se vende por kilo (2 sacos de 25 kg = 50), unidades si es por unidad (3 cajas de 12 = 36). 0 con lista "corregir" = sacarlo.' },
            costo: { type: nulo('number'), description: 'Costo unitario SIN IVA, si lo dio así. null = el de la ficha, o el que se calcula con total.' },
            total: { type: nulo('number'), description: 'Lo que se pagó por todo el renglón, CON IVA: «el saco de 25 kilos me costó $18.000» → 18000. null si dio el costo unitario.' },
        },
        required: ['productoId', 'cantidad', 'costo', 'total'],
        additionalProperties: false,
    },
};
const LINEA = (conVenta) => ({
    type: 'array',
    description: conVenta
        ? 'Un renglón por producto. Si viene de un pedido: SOLO los que llegaron distinto de lo pedido (cantidad 0 = no llegó), o vacío si llegó todo igual.'
        : 'Un renglón por producto.',
    items: {
        type: 'object',
        properties: {
            productoId: { type: 'number', description: 'id del producto, de buscarProducto' },
            cantidad: conVenta ? { type: nulo('number'), description: 'null = la del pedido' } : { type: 'number' },
            costo: { type: nulo('number'), description: `Costo unitario SIN IVA. null = el ${conVenta ? 'del pedido o el de la ficha' : 'de la ficha'}.` },
            ...(conVenta ? {
                precioVenta: { type: nulo('number'), description: 'Nuevo precio de venta. null = no se cambia.' },
                vencimiento: { type: nulo('string'), description: 'AAAA-MM-DD o null' },
            } : {}),
        },
        required: ['productoId', 'cantidad', 'costo', ...(conVenta ? ['precioVenta', 'vencimiento'] : [])],
        additionalProperties: false,
    },
});

export const ACCIONES = {
    crearProducto: {
        permiso: 'products.create', preparar: crearProducto,
        que: 'PREPARA la creación de un producto. Si falta algo, te dice qué preguntar. No inventes ningún dato: lo que la persona no dijo va null.',
        params: {
            nombre: { type: nulo('string') }, sku: { type: nulo('string'), description: 'Código de barras o código interno' },
            sinCodigo: { type: 'boolean', description: 'true solo si la persona dijo que no tiene código' }, categoria: { type: nulo('string') },
            unidad: { type: nulo('string'), description: UNIDADES.join(', ') }, costo: { type: nulo('number'), description: 'Sin IVA' }, precio: { type: nulo('number'), description: 'De venta, con IVA' },
            margen: { type: nulo('number'), description: '% de utilidad sobre el costo, si no dio el precio' }, iva: { type: nulo('number'), description: 'null = el que usa la empresa por defecto' },
            stock: { type: nulo('number') }, proveedor: { type: nulo('string') },
        },
    },
    borrarProducto: {
        permiso: 'products.delete', preparar: borrarProducto,
        que: 'PREPARA el borrado de UN producto. Si hay varios parecidos, pregunta cuál antes.',
        params: { productoId: { type: nulo('number') } },
    },
    crearPedido: {
        permiso: 'supplier_orders.create', preparar: crearPedido,
        que: 'PREPARA un pedido a proveedor, también de a poco mientras la persona dicta lo que va comprando. Con lista "agregar" mandas SOLO lo nuevo y se suma a la lista que se viene armando (la tarjeta la muestra entera); "corregir" cambia los productos que nombres (cantidad 0 = sacarlo); "nueva" empieza de cero. Se puede armar sin proveedor y preguntarlo al final. El proveedor_id sale del tema proveedores.',
        params: {
            lista: { type: 'string', enum: LISTAS, description: 'nueva = empezar de cero; agregar = sumar a lo que se viene armando; corregir = cambiar lo nombrado' },
            proveedorId: { type: nulo('number'), description: 'null = el que ya tenía la lista, o ninguno todavía' },
            productos: LINEA_PEDIDO,
            llega: { type: nulo('string'), description: 'Fecha de llegada AAAA-MM-DD' },
        },
    },
    borrarPedido: {
        permiso: 'supplier_orders.delete', preparar: borrarPedido,
        que: 'PREPARA el borrado de un pedido a proveedor.',
        params: { pedidoId: { type: nulo('number') } },
    },
    ingresarCompra: {
        permiso: 'purchases.create', preparar: crearCompra,
        que: 'PREPARA el ingreso de una compra (factura): suma stock y actualiza costos. Para pasar un pedido a compra manda pedidoId (toma su proveedor y sus productos) y en productos lo que llegó distinto: otro costo, otra cantidad. Incluye TODO lo que la persona haya dicho en la conversación, también en mensajes anteriores.',
        params: {
            pedidoId: { type: nulo('number') }, proveedorId: { type: nulo('number') }, productos: LINEA(true),
            factura: { type: nulo('string'), description: 'Número de factura' }, sinFactura: { type: 'boolean', description: 'true solo si la persona dijo que no hay factura' },
            fecha: { type: nulo('string'), description: 'AAAA-MM-DD. null = hoy' }, esCredito: { type: nulo('boolean'), description: 'true = a crédito, false = pagada. null si no lo dijo.' },
            diasCredito: { type: nulo('number') }, medioPago: { type: nulo('string'), description: `Si es al contado: ${MEDIOS_COMPRA.join(', ')}` },
        },
    },
    abonoCliente: {
        permiso: 'clients.manage_payments', preparar: abonoCliente,
        que: 'PREPARA el pago de deuda (abono) de un cliente. Se reparte de la boleta más vieja a la más nueva.',
        params: { clienteId: { type: nulo('number') }, monto: { type: nulo('number') }, medioPago: { type: nulo('string'), description: MEDIOS_ABONO.join(', ') } },
    },
    cuadrarInventario: {
        permiso: 'inventory_control.create', preparar: cuadrarInventario,
        que: 'PREPARA un control de inventario (cuadrar el stock con lo contado). Productos sueltos con lo que se contó de cada uno, y/o todos los de un proveedor o una categoría con lo que quedó en cada uno (contadoParaTodos, por ejemplo 0). excluirControles deja afuera lo ya contado en esos controles (su control_id sale del tema controles_inventario); excluirProductos saca del grupo los que la persona nombre («menos Monster»: búscalos con buscarProducto). Úsalo para «cuádrame», «déjalos en 0», «conté 12 de…».',
        params: {
            nombre: { type: nulo('string'), description: 'Nombre del control. null = uno automático' },
            productos: {
                type: 'array', description: 'Productos sueltos con lo contado. Vacío si es solo un grupo.',
                items: { type: 'object', properties: { productoId: { type: 'number', description: 'id del producto, de buscarProducto' }, contado: { type: 'number', description: 'Stock real contado, en la unidad del producto' } }, required: ['productoId', 'contado'], additionalProperties: false },
            },
            proveedorId: { type: nulo('number'), description: 'Todos los productos de este proveedor (según su ficha). null = ninguno' },
            categoria: { type: nulo('string'), description: 'Todos los productos de esta categoría. null = ninguna' },
            contadoParaTodos: { type: nulo('number'), description: 'Lo contado en cada producto del proveedor o la categoría. null si son solo sueltos' },
            excluirControles: { type: 'array', items: { type: 'number' }, description: 'control_id de controles ya hechos: sus productos no se tocan. Vacío = ninguno' },
            excluirProductos: { type: 'array', items: { type: 'number' }, description: 'id de productos del grupo que no se tocan. Vacío = ninguno' },
        },
    },
    crearProveedor: {
        permiso: 'suppliers.create', preparar: crearProveedor,
        que: 'PREPARA la creación de un proveedor. Solo el nombre es obligatorio: lo que no te dijeron va null. Llámala apenas te lo pidan.',
        params: { nombre: { type: nulo('string') }, vendedor: { type: nulo('string') }, diasPedido: { type: nulo('string') }, diasEntrega: { type: nulo('string') } },
    },
};

export async function prepararAccion(nombre, turso, companyId, session, params, { moneda = 'CLP', hoy, pedidoEnArmado = null }) {
    const accion = ACCIONES[nombre];
    if (!accion) return { error: 'Acción no disponible' };
    if (!(await tienePermiso(turso, session.uid, companyId, accion.permiso))) {
        return { error: 'Este usuario no tiene permiso para hacer esto. Díselo: lo puede activar el dueño en Roles y permisos.' };
    }
    const r = await accion.preparar(turso, companyId, session, params || {}, { plata: (v) => formatCurrency(Number(v) || 0, moneda), hoy, pedidoEnArmado });
    if (r.propuesta) r.propuesta.permiso = accion.permiso;
    return r;
}
