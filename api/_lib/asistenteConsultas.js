// El acceso del Asistente IA a los datos del sistema.
//
// POR QUÉ EXISTE (Kevin, 2-dic-2026). El asistente tenía 35 reportes sueltos,
// hechos para pantallas, y contestaba mal:
//   · "¿cuánto vendí hoy?" mandaba las boletas enteras y se cortaban en 24.000
//     caracteres: con 120 ventas, la IA veía 28 y sumaba eso.
//   · Las cajas, mermas o devoluciones de un día no aparecían: se comparaba una
//     fecha suelta con una marca de tiempo en UTC.
//   · Las marcas de asistencia daban siempre cero (buscaba 'in', se guarda 'entry').
//   · No había forma de mirar un período largo ni de cruzar dos datos.
//
// CÓMO FUNCIONA. El modelo NO escribe SQL. Elige un TEMA de la lista, un período,
// cómo agrupar y qué filtrar, siempre por nombre. El SQL lo arma este archivo, con
// company_id de la sesión en todas las consultas. Un nombre que no está en la lista
// se rechaza.
//
// LO QUE ASEGURA QUE LAS CIFRAS ESTÉN BIEN:
//   · Los TOTALES los suma la base sobre todo lo que cumple el filtro, aunque solo
//     se muestren 60 filas. El modelo no tiene que sumar nada.
//   · El día es el de la empresa (su zona horaria), no el de UTC.
//   · Se informa desde qué día hay datos: si se pide "desde que empecé" y los datos
//     parten después, el modelo lo ve.
//
// LO QUE NUNCA ESTÁ: contraseñas, PIN, RUT, teléfonos, correos, direcciones, datos
// bancarios, certificados ni llaves. Además, todo pasa por limpiarParaIA().

import { getTimezoneOffset } from 'date-fns-tz';
import { SIN_TILDES, sinTildes } from './busquedaProductos.js';
import { limpiarParaIA } from './aiRedaccion.js';
import { obligacionesPendientes, loadFunds } from './financeActions.js';
import { saldosDeHoy, SinFondosV2 } from './fondosCuentas.js';

const TZ_DEFECTO = 'America/Santiago';
const MAX_FILAS = 60;
const MAX_GRUPOS = 100;
const MAX_CARACTERES = 20000;
const TOPE_MS = 25000;

// Un campo: su SQL y si es texto (t) o número (n). `h` es texto de fecha u hora: se
// compara tal cual. Pasarlo por SIN_TILDES (24 REPLACE anidados) no aporta nada y,
// sobre la conversión de hora, revienta el parser de SQLite.
const t = (sql) => ({ sql, tipo: 't' });
const h = (sql) => ({ sql, tipo: 't', simple: true });
const n = (sql) => ({ sql, tipo: 'n' });

// El proveedor está guardado DESPUÉS de la foto en `products` (columna 10; la foto,
// en base64, es la 6): leerlo fila por fila arrastra la foto de cada producto.
// Filtrar por proveedor leía el catálogo entero —7,5 s los totales de «productos» y
// 8,5 s la «utilidad» por producto de Coca Cola, medido el 13-dic-2026 contra la
// base— y una pregunta de VECI con dos de esas pasaba el límite de 60 s de Vercel.
// Ahora los filtros `igual` y `contiene` por proveedor se resuelven antes, en el
// índice (company_id, supplier, stock) de la migración 0016, que no tiene la foto
// (resolverProveedores), y la consulta lee solo esos productos. Se hace en una
// consulta aparte y no como subconsulta con SIN_TILDES adentro: 24 REPLACE dentro
// de un IN (SELECT …) dentro del COUNT de los grupos reventaba el parser de SQLite
// («parser stack overflow»). `distinto` no pasa por acá: con LEFT JOIN, un producto
// borrado (p nulo) dejaría de contar.
const claveFiltro = (f) => `${f?.campo}\u0000${f?.operador}\u0000${String(f?.valor ?? '')}`;
function proveedorEnIndice(x, c) {
    if (c?.sql !== 'p.supplier') return false;
    // Solo donde `p` es la tabla products (en todos los temas de hoy lo es).
    return x.desde === 'products p' || /\bJOIN products p ON\b/.test(x.joins?.p || '');
}

/** Los proveedores, tal como están guardados, que calzan con cada filtro `igual` o `contiene`. */
async function resolverProveedores(turso, companyId, params) {
    const mapa = new Map();
    const x = Object.hasOwn(TEMAS, params?.tema) ? TEMAS[params.tema] : null;
    if (!x || !Array.isArray(params?.filtros)) return mapa;
    for (const f of params.filtros.slice(0, 6)) {
        const c = f && Object.hasOwn(x.campos, f.campo) ? x.campos[f.campo] : null;
        if (!proveedorEnIndice(x, c) || !['igual', 'contiene'].includes(f.operador)) continue;
        if (f.valor == null || String(f.valor).trim() === '') continue;   // el error lo da armar()
        const conds = [];
        const args = [companyId];
        if (f.operador === 'contiene') {
            for (const palabra of sinTildes(f.valor).split(/\s+/).filter(Boolean).slice(0, 5)) {
                conds.push(`${SIN_TILDES('supplier')} LIKE ?`);
                args.push(`%${palabra}%`);
            }
        } else {
            conds.push(`${SIN_TILDES("COALESCE(supplier, '')")} = ?`);
            args.push(sinTildes(f.valor).trim());
        }
        if (!conds.length) continue;
        const r = await turso.execute({
            sql: `SELECT DISTINCT supplier FROM products WHERE company_id = ? AND supplier IS NOT NULL AND ${conds.join(' AND ')} LIMIT 500`,
            args,
        });
        mapa.set(claveFiltro(f), r.rows.map((row) => row.supplier));
    }
    return mapa;
}

const siNo = (cond) => `CASE WHEN ${cond} THEN 'Sí' ELSE 'No' END`;
const suma = (col) => `ROUND(COALESCE(SUM(${col}), 0), 2)`;

const JOIN_USUARIO = (alias, col) => `LEFT JOIN users u ON u.id = ${alias}.${col}`;
const ES_ABONO = "COALESCE(s.summary, '') LIKE 'Abono de Cliente%'";

// ── Los temas ────────────────────────────────────────────────────────────
//
//   que       para qué sirve (lo lee el modelo)
//   desde     tabla principal y su alias
//   joins     tablas que se agregan SOLO si se usa uno de sus campos
//   empresa   columna que amarra a la empresa
//   siempre   condición fija
//   fecha     [columna, 'dia' | 'utc']: 'dia' ya es la fecha local; 'utc' se convierte
//   campos    lo que se puede ver, filtrar y (los de texto) agrupar
//   metricas  lo que se suma o cuenta

export const TEMAS = {
    // ── Ventas ──
    ventas: {
        que: 'Ventas por día: la cifra OFICIAL, la misma del Dashboard. Incluye los encargos entregados; no incluye los abonos de clientes. Para totales de cualquier período, desde que empezó la empresa.',
        desde: 'sales_daily_summary d', empresa: 'd.company_id', fecha: ['d.day', 'dia'],
        campos: { total: n('d.total_sales'), boletas: n('d.total_orders') },
        metricas: {
            total: suma('d.total_sales'), boletas: 'COALESCE(SUM(d.total_orders), 0)',
            ticket_promedio: 'ROUND(SUM(d.total_sales) * 1.0 / NULLIF(SUM(d.total_orders), 0), 2)',
            dias_con_ventas: 'COUNT(CASE WHEN d.total_orders > 0 THEN 1 END)',
            promedio_por_dia: 'ROUND(SUM(d.total_sales) * 1.0 / NULLIF(COUNT(CASE WHEN d.total_orders > 0 THEN 1 END), 0), 2)',
        },
    },
    utilidad: {
        que: 'Qué se vendió y cuánto se ganó, por producto: más y menos vendidos, utilidad, margen, por categoría o proveedor. Incluye encargos entregados.',
        desde: 'product_daily_profit d', empresa: 'd.company_id', fecha: ['d.day', 'dia'],
        joins: { p: 'LEFT JOIN products p ON p.id = d.product_id AND p.company_id = d.company_id' },
        campos: {
            producto: t('p.name'), producto_id: n('d.product_id'), categoria: t('p.category'), proveedor: t('p.supplier'),
            unidades: n('d.total_quantity'), vendido: n('d.total_revenue'), costo: n('d.total_cost'), utilidad: n('d.total_profit'),
        },
        metricas: {
            vendido: suma('d.total_revenue'), utilidad: suma('d.total_profit'), costo: suma('d.total_cost'),
            unidades: 'ROUND(COALESCE(SUM(d.total_quantity), 0), 3)',
            margen_sobre_costo_pct: 'ROUND(SUM(d.total_profit) * 100.0 / NULLIF(SUM(d.total_cost), 0), 1)',
            productos: 'COUNT(DISTINCT d.product_id)',
        },
    },
    boletas: {
        que: 'Cada boleta del mostrador: número, hora, total, medio de pago, vendedor, cliente. Sirve para medios de pago, ventas de un cliente, horas. No incluye anuladas, abonos ni encargos. Para cuánto pasó por cada datáfono usa ventasPorDatafono.',
        desde: 'sales s', empresa: 's.company_id', fecha: ['s.date', 'utc'],
        siempre: `s.status != 'cancelled' AND NOT (${ES_ABONO})`,
        joins: { u: JOIN_USUARIO('s', 'user_id') },
        campos: {
            boleta: n('s.id'), total: n('s.total'), medio_pago: t('s.payment_method'), vendedor: t('u.name'),
            cliente: t('s.client_name'), cliente_id: n('s.client_id'), estado: t('s.status'), caja_id: n('s.register_id'),
        },
        metricas: {
            total: suma('s.total'), boletas: 'COUNT(*)', ticket_promedio: 'ROUND(AVG(s.total), 2)',
            mayor: 'MAX(s.total)', menor: 'MIN(s.total)',
        },
    },
    detalle_boletas: {
        que: 'Los productos dentro de cada boleta: qué compró un cliente, a qué hora se vende un producto, quién lo vendió. Historia completa. No incluye encargos.',
        desde: 'sale_items i', empresa: 'i.company_id', fecha: ['i.sale_date', 'utc'],
        siempre: "s.status != 'cancelled'",
        joins: { s: 'JOIN sales s ON s.id = i.sale_id AND s.company_id = i.company_id', u: JOIN_USUARIO('s', 'user_id') },
        campos: {
            boleta: n('i.sale_id'), producto: t('i.name'), producto_id: n('i.product_id'), cantidad: n('i.quantity'),
            precio: n('i.price'), costo: n('i.cost'), total: n('i.line_total'),
            vendedor: t('u.name'), cliente: t('s.client_name'), medio_pago: t('s.payment_method'),
        },
        metricas: { total: suma('i.line_total'), unidades: 'ROUND(COALESCE(SUM(i.quantity), 0), 3)', boletas: 'COUNT(DISTINCT i.sale_id)' },
    },
    boletas_anuladas: {
        que: 'Boletas anuladas.',
        desde: 'sales s', empresa: 's.company_id', fecha: ['s.date', 'utc'], siempre: "s.status = 'cancelled'",
        joins: { u: JOIN_USUARIO('s', 'user_id') },
        campos: { boleta: n('s.id'), total: n('s.total'), medio_pago: t('s.payment_method'), vendedor: t('u.name'), cliente: t('s.client_name'), observacion: t('s.observation') },
        metricas: { total: suma('s.total'), boletas: 'COUNT(*)' },
    },
    devoluciones: {
        que: 'Devoluciones de venta y su motivo.',
        desde: 'sale_returns r', empresa: 'r.company_id', fecha: ['r.created_at', 'utc'],
        joins: { u: JOIN_USUARIO('r', 'user_id') },
        campos: { boleta: n('r.sale_id'), total: n('r.total'), motivo: t('r.reason'), usuario: t('u.name') },
        metricas: { total: suma('r.total'), devoluciones: 'COUNT(*)' },
    },
    vendedores: {
        que: 'Rendimiento de cada vendedor o cajero: ventas, utilidad, ticket. Incluye encargos.',
        desde: 'vendor_daily_performance v', empresa: 'v.company_id', fecha: ['v.date', 'dia'],
        campos: { vendedor: t('v.user_name'), ventas: n('v.total_sales'), total: n('v.total_amount') },
        metricas: {
            total: suma('v.total_amount'), ventas: 'COALESCE(SUM(v.total_sales), 0)', utilidad: suma('v.total_profit'),
            ticket_promedio: 'ROUND(SUM(v.total_amount) * 1.0 / NULLIF(SUM(v.total_sales), 0), 2)',
            productos: 'ROUND(COALESCE(SUM(v.total_items_sold), 0), 3)', dias_trabajados: 'COUNT(DISTINCT v.date)',
        },
    },
    horas: {
        que: 'Ventas por hora del día, para horas punta y turnos.',
        desde: 'hourly_sales_stats h', empresa: 'h.company_id', fecha: ['h.date', 'dia'],
        campos: { hora_del_dia: t("printf('%02d:00', h.hour)"), ventas: n('h.total_sales'), total: n('h.total_amount') },
        metricas: { total: suma('h.total_amount'), ventas: 'COALESCE(SUM(h.total_sales), 0)' },
    },

    // ── Clientes ──
    clientes: {
        que: 'Clientes: deuda actual, límite y días de crédito. Para buscar un cliente por nombre.',
        desde: 'clients c', empresa: 'c.company_id', fecha: ['c.created_at', 'utc'],
        campos: {
            cliente_id: n('c.id'), cliente: t('c.name'), deuda: n('COALESCE(c.total_debt, 0)'), limite_credito: n('c.credit_limit'),
            dias_credito: n('c.credit_period_days'), boletas_pendientes: n('c.pending_sales_count'), estado: t('c.client_status'), giro: t('c.giro'),
        },
        metricas: { clientes: 'COUNT(*)', deuda: suma('c.total_debt'), con_deuda: 'COUNT(CASE WHEN COALESCE(c.total_debt, 0) >= 1 THEN 1 END)' },
    },
    creditos: {
        que: 'Boletas a crédito que siguen sin pagar: cuánto falta de cada una y cuándo vence. El período es la fecha de la venta.',
        desde: 'sales s', empresa: 's.company_id', fecha: ['s.date', 'utc'],
        siempre: "s.payment_method = 'Crédito' AND s.client_id IS NOT NULL AND s.status NOT IN ('paid', 'cancelled') AND (s.total - COALESCE(s.amount_paid, 0)) >= 1",
        joins: { c: 'LEFT JOIN clients c ON c.id = s.client_id AND c.company_id = s.company_id' },
        campos: {
            boleta: n('s.id'), cliente: t('COALESCE(c.name, s.client_name)'), cliente_id: n('s.client_id'), total: n('s.total'),
            abonado: n('COALESCE(s.amount_paid, 0)'), saldo: n('ROUND(s.total - COALESCE(s.amount_paid, 0), 2)'),
            vence: h('substr(s.payment_due_date, 1, 10)'), vencida: t(siNo("s.payment_due_date < datetime('now')")),
        },
        metricas: {
            saldo: suma('s.total - COALESCE(s.amount_paid, 0)'), boletas: 'COUNT(*)', clientes: 'COUNT(DISTINCT s.client_id)',
            saldo_vencido: suma("CASE WHEN s.payment_due_date < datetime('now') THEN s.total - COALESCE(s.amount_paid, 0) ELSE 0 END"),
        },
    },
    abonos: {
        que: 'Pagos de deuda que hicieron los clientes.',
        desde: 'sales s', empresa: 's.company_id', fecha: ['s.date', 'utc'], siempre: `s.status != 'cancelled' AND ${ES_ABONO}`,
        joins: { u: JOIN_USUARIO('s', 'user_id') },
        campos: { cliente: t('s.client_name'), cliente_id: n('s.client_id'), monto: n('s.total'), medio_pago: t('s.payment_method'), recibio: t('u.name') },
        metricas: { monto: suma('s.total'), abonos: 'COUNT(*)' },
    },

    // ── Productos e inventario ──
    productos: {
        que: 'El catálogo HOY: stock, costo, precio, categoría, proveedor, ofertas, valor del inventario, sin stock, sin costo. El período es la fecha en que se creó el producto (null = todos). Para un producto puntual usa buscarProducto.',
        desde: 'products p', empresa: 'p.company_id', fecha: ['p.created_at', 'utc'],
        campos: {
            producto_id: n('p.id'), producto: t('p.name'), sku: t('p.sku'), categoria: t('p.category'), unidad: t('p.unit'),
            stock: n('p.stock'), costo: n('p.cost'), precio: n('p.price'), iva: n('p.tax_rate'), proveedor: t('p.supplier'),
            en_oferta: t(siNo('p.is_offer = 1')), precio_oferta: n('p.offer_price'),
        },
        metricas: {
            productos: 'COUNT(*)', unidades: 'ROUND(COALESCE(SUM(p.stock), 0), 3)',
            valor_al_costo: suma('CASE WHEN p.stock > 0 THEN p.stock * p.cost ELSE 0 END'),
            valor_a_precio_venta: suma('CASE WHEN p.stock > 0 THEN p.stock * p.price ELSE 0 END'),
            sin_stock: 'COUNT(CASE WHEN p.stock <= 0 THEN 1 END)', sin_costo: 'COUNT(CASE WHEN COALESCE(p.cost, 0) <= 0 THEN 1 END)',
        },
    },
    lotes: {
        que: 'Lotes con existencia y su vencimiento. El período es la fecha de VENCIMIENTO.',
        desde: 'product_lots l', empresa: 'l.company_id', fecha: ['l.expiry_date', 'dia'], siempre: 'l.quantity > 0',
        joins: { p: 'LEFT JOIN products p ON p.id = l.product_id AND p.company_id = l.company_id' },
        campos: {
            producto: t('p.name'), producto_id: n('l.product_id'), lote: t('l.batch_number'), vence: h('l.expiry_date'),
            cantidad: n('l.quantity'), costo: n('l.cost'), proveedor: t('l.supplier_name'),
        },
        metricas: { lotes: 'COUNT(*)', cantidad: 'ROUND(COALESCE(SUM(l.quantity), 0), 3)', valor_al_costo: suma('l.quantity * l.cost') },
    },
    mermas: {
        que: 'Productos perdidos: vencidos, rotos, robados. Cuánto y por qué.',
        desde: 'inventory_losses m', empresa: 'm.company_id', fecha: ['m.created_at', 'utc'],
        joins: { u: JOIN_USUARIO('m', 'user_id') },
        campos: { producto: t('m.product_name'), cantidad: n('m.quantity'), perdida: n('m.total_loss'), motivo: t('m.reason'), nota: t('m.notes'), usuario: t('u.name') },
        metricas: { perdida: suma('m.total_loss'), casos: 'COUNT(*)' },
    },
    ajustes_stock: {
        que: 'Correcciones de stock: quién, de cuánto a cuánto y por qué.',
        desde: 'stock_adjustments a', empresa: 'a.company_id', fecha: ['a.created_at', 'utc'],
        joins: { p: 'LEFT JOIN products p ON p.id = a.product_id AND p.company_id = a.company_id' },
        campos: { producto: t('p.name'), producto_id: n('a.product_id'), antes: n('a.old_stock'), despues: n('a.new_stock'), diferencia: n('a.difference'), motivo: t('a.reason'), usuario: t('a.user_name') },
        metricas: { ajustes: 'COUNT(*)', diferencia: 'ROUND(COALESCE(SUM(a.difference), 0), 3)' },
    },
    controles_inventario: {
        que: 'Controles de inventario (la cabecera de cada conteo): nombre, estado, quién lo hizo. «contados» = cuántos productos se contaron, NO cuántos cuadraron; «productos» = los que entraban en el control (en uno General, todo el catálogo). Qué productos cuadraron, faltaron o sobraron está en el tema conteos.',
        desde: 'inventory_controls k', empresa: 'k.company_id', fecha: ['k.created_at', 'utc'],
        campos: { control_id: n('k.id'), nombre: t('k.name'), tipo: t('k.type'), categoria: t('k.category'), estado: t('k.status'), contados: n('k.counted_products'), productos: n('k.total_products'), usuario: t('k.user_name') },
        metricas: { controles: 'COUNT(*)' },
    },
    // El renglón de cada producto contado: lo mismo que muestra el «Reporte» del
    // control. Faltaba (Kevin, 11-dic-2026): el asistente veía la cabecera y no
    // podía decir qué productos cuadraron. Los criterios son los de controlReport
    // (inventoryActions.js): cuadra si la diferencia no pasa de 0,001; el valor es
    // la diferencia por el costo guardado al contar.
    conteos: {
        que: 'Cada producto contado en un control de inventario, igual que el Reporte del control: stock del sistema, stock real contado, diferencia y su valor al costo. resultado = Cuadrado, Faltante o Sobrante. Para un control puntual filtra por control (su nombre) o control_id, del tema controles_inventario. El período es el día del control.',
        desde: 'inventory_control_items ci', empresa: 'k.company_id', fecha: ['k.created_at', 'utc'],
        joins: { k: 'JOIN inventory_controls k ON k.id = ci.control_id' },
        campos: {
            control_id: n('ci.control_id'), control: t('k.name'), producto: t('ci.product_name'), producto_id: n('ci.product_id'), sku: t('ci.product_sku'),
            sistema: n('ci.system_stock'), stock_real: n('ci.counted_stock'), diferencia: n('ci.difference'), costo: n('ci.cost'),
            valor_diferencia: n('ROUND(ci.difference * COALESCE(ci.cost, 0))'),
            resultado: t("CASE WHEN ABS(ci.difference) <= 0.001 THEN 'Cuadrado' WHEN ci.difference < 0 THEN 'Faltante' ELSE 'Sobrante' END"),
        },
        metricas: {
            contados: 'COUNT(*)',
            cuadrados: 'COUNT(CASE WHEN ABS(ci.difference) <= 0.001 THEN 1 END)',
            faltantes: 'COUNT(CASE WHEN ci.difference < -0.001 THEN 1 END)',
            sobrantes: 'COUNT(CASE WHEN ci.difference > 0.001 THEN 1 END)',
            valor_faltante: suma('CASE WHEN ci.difference < -0.001 THEN -ci.difference * COALESCE(ci.cost, 0) ELSE 0 END'),
            valor_sobrante: suma('CASE WHEN ci.difference > 0.001 THEN ci.difference * COALESCE(ci.cost, 0) ELSE 0 END'),
            valor_descuadre: suma('CASE WHEN ABS(ci.difference) > 0.001 THEN ABS(ci.difference) * COALESCE(ci.cost, 0) ELSE 0 END'),
        },
    },
    categorias: {
        que: 'Categorías y de cuál cuelgan.',
        desde: 'categories g', empresa: 'g.company_id', fecha: null,
        joins: { mg: 'LEFT JOIN categories mg ON mg.id = g.parent_id' },
        campos: { categoria: t('g.name'), categoria_madre: t('mg.name'), estado: t('g.status') },
        metricas: { categorias: 'COUNT(*)' },
    },
    combos: {
        que: 'Combos y packs.',
        desde: 'product_combos k', empresa: 'k.company_id', fecha: null,
        campos: { combo_id: n('k.id'), combo: t('k.name'), sku: t('k.sku'), precio: n('k.price'), costo: n('k.cost'), activo: t(siNo('k.is_active = 1')) },
        metricas: { combos: 'COUNT(*)' },
    },
    presentaciones: {
        que: 'Unidades de medida de los productos: cajas, displays, packs, con su precio.',
        desde: 'product_presentations k', empresa: 'k.company_id', fecha: null,
        joins: { p: 'LEFT JOIN products p ON p.id = k.product_id AND p.company_id = k.company_id' },
        campos: { producto: t('p.name'), producto_id: n('k.product_id'), presentacion: t('k.name'), unidades: n('k.units'), precio: n('k.price'), activa: t(siNo('k.is_active = 1')) },
        metricas: { presentaciones: 'COUNT(*)' },
    },
    produccion: {
        que: 'Qué productos son insumo o se fabrican con receta.',
        desde: 'product_production k', empresa: 'k.company_id', fecha: null,
        joins: { p: 'LEFT JOIN products p ON p.id = k.product_id AND p.company_id = k.company_id' },
        campos: { producto: t('p.name'), producto_id: n('k.product_id'), es_insumo: t(siNo('k.is_input = 1')), tiene_receta: t(siNo("COALESCE(k.recipe, '') NOT IN ('', 'null')")) },
        metricas: { productos: 'COUNT(*)' },
    },

    // ── Compras ──
    compras: {
        que: 'Facturas de compra a proveedores: total, crédito, saldo por pagar y vencimiento.',
        desde: 'purchases k', empresa: 'k.company_id', fecha: ['k.date', 'dia'],
        campos: {
            compra_id: n('k.id'), proveedor: t('k.supplier_name'), factura: t('k.invoice_number'), total: n('k.total'),
            a_credito: t(siNo('k.is_credit = 1')), estado: t("CASE WHEN k.is_credit = 1 AND COALESCE(k.status, '') != 'paid' THEN 'Por pagar' ELSE 'Pagada' END"),
            pagado: n('COALESCE(k.amount_paid, 0)'),
            saldo: n("CASE WHEN k.is_credit = 1 AND COALESCE(k.status, '') != 'paid' THEN ROUND(k.total - COALESCE(k.amount_paid, 0), 2) ELSE 0 END"),
            vence: h('substr(k.expiry_date, 1, 10)'), medio_pago: t('k.payment_method'),
        },
        metricas: {
            total: suma('k.total'), compras: 'COUNT(*)',
            saldo_por_pagar: suma("CASE WHEN k.is_credit = 1 AND COALESCE(k.status, '') != 'paid' THEN k.total - COALESCE(k.amount_paid, 0) ELSE 0 END"),
        },
    },
    detalle_compras: {
        que: 'Los productos dentro de cada compra: qué se compró, a cuánto y a quién. Costo histórico y proveedores de un producto.',
        desde: 'purchase_items i', empresa: 'i.company_id', fecha: ['i.purchase_date', 'dia'],
        joins: { k: 'LEFT JOIN purchases k ON k.id = i.purchase_id AND k.company_id = i.company_id' },
        campos: {
            compra_id: n('i.purchase_id'), producto: t('i.name'), producto_id: n('i.product_id'), cantidad: n('i.quantity'), costo: n('i.cost'),
            total: n('i.line_total'), iva: n('i.tax_rate'), proveedor: t('k.supplier_name'), factura: t('k.invoice_number'),
        },
        metricas: {
            total_neto: suma('i.quantity * i.cost'), unidades: 'ROUND(COALESCE(SUM(i.quantity), 0), 3)', compras: 'COUNT(DISTINCT i.purchase_id)',
            costo_promedio: 'ROUND(SUM(i.quantity * i.cost) / NULLIF(SUM(i.quantity), 0), 2)', costo_minimo: 'MIN(i.cost)', costo_maximo: 'MAX(i.cost)',
        },
    },
    pedidos: {
        que: 'Pedidos hechos a proveedores: pendientes, recibidos, cancelados. Para ver sus productos usa verDocumento.',
        desde: 'supplier_orders k', empresa: 'k.company_id', fecha: ['k.created_at', 'utc'],
        campos: {
            pedido_id: n('k.id'), proveedor: t('k.supplier_name'), vendedor: t('k.seller_name'), total: n('k.total_amount'), factura: t('k.invoice_number'),
            estado: t("CASE k.status WHEN 'pending' THEN 'Pendiente' WHEN 'received' THEN 'Recibido' WHEN 'cancelled' THEN 'Cancelado' ELSE k.status END"),
            llega: h('substr(k.expected_delivery_date, 1, 10)'),
        },
        metricas: { total: suma('k.total_amount'), pedidos: 'COUNT(*)' },
    },
    proveedores: {
        que: 'Proveedores: vendedor, días de pedido y de entrega.',
        desde: 'suppliers k', empresa: 'k.company_id', fecha: null,
        campos: { proveedor_id: n('k.id'), proveedor: t('k.name'), vendedor: t('k.seller_name'), dias_pedido: t('k.order_days'), dias_entrega: t('k.delivery_days'), estado: t('k.status') },
        metricas: { proveedores: 'COUNT(*)' },
    },

    // ── Caja ──
    cajas: {
        que: 'Cajas de cada cajero: apertura, cierre, monto inicial y final, diferencia (descuadre; negativa = faltó). El período es el día de apertura. Una caja es de UN usuario.',
        desde: 'cash_registers r', empresa: 'r.company_id', fecha: ['r.opening_time', 'utc'],
        joins: { u: JOIN_USUARIO('r', 'user_id') },
        campos: {
            caja_id: n('r.id'), cajero: t('u.name'), estado: t("CASE r.status WHEN 'open' THEN 'Abierta' ELSE 'Cerrada' END"),
            abre: h('@local(r.opening_time)'), cierra: h('@local(r.closing_time)'), monto_inicial: n('r.opening_amount'), monto_final: n('r.final_amount'),
            diferencia: n('r.difference'), observacion: t('r.observations'),
        },
        metricas: {
            cajas: 'COUNT(*)', abiertas: "COUNT(CASE WHEN r.status = 'open' THEN 1 END)", diferencia_total: suma('r.difference'),
            faltantes: suma('CASE WHEN r.difference < 0 THEN r.difference ELSE 0 END'), sobrantes: suma('CASE WHEN r.difference > 0 THEN r.difference ELSE 0 END'),
        },
    },
    movimientos_caja: {
        que: 'Ingresos y retiros de dinero de la caja, con su motivo.',
        desde: 'cash_movements m', empresa: 'm.company_id', fecha: ['m.date', 'utc'],
        joins: { r: 'LEFT JOIN cash_registers r ON r.id = m.register_id', u: JOIN_USUARIO('r', 'user_id') },
        campos: {
            tipo: t("CASE m.type WHEN 'IN' THEN 'Ingreso' WHEN 'OUT' THEN 'Retiro' ELSE m.type END"), monto: n('m.amount'), motivo: t('m.reason'),
            caja_id: n('m.register_id'), cajero: t('u.name'),
        },
        metricas: {
            movimientos: 'COUNT(*)', ingresos: suma("CASE WHEN m.type = 'IN' THEN m.amount ELSE 0 END"), retiros: suma("CASE WHEN m.type = 'OUT' THEN m.amount ELSE 0 END"),
        },
    },
    conciliaciones: {
        que: 'Depósitos de los datáfonos ya conciliados contra las ventas con tarjeta. Para cuánto se cobró por cada datáfono usa ventasPorDatafono.',
        desde: 'payment_reconciliations k', empresa: 'k.company_id', fecha: ['k.deposit_date', 'dia'],
        joins: { te: 'LEFT JOIN payment_terminals te ON te.id = k.terminal_id' },
        campos: { datafono: t('te.name'), depositado: n('k.deposit_amount'), esperado: n('k.expected_amount'), diferencia: n('k.difference'), nota: t('k.notes') },
        metricas: { depositado: suma('k.deposit_amount'), esperado: suma('k.expected_amount'), diferencia: suma('k.difference') },
    },

    // ── Gastos ──
    gastos: {
        que: 'Gastos del negocio (arriendo, luz, servicios): pagados y pendientes. Para lo que falta pagar usa porPagar.',
        desde: 'business_expenses e', empresa: 'e.company_id', fecha: ['e.expense_date', 'dia'], siempre: "e.status != 'cancelled'",
        joins: { ec: 'LEFT JOIN expense_categories ec ON ec.id = e.category_id', ff: 'LEFT JOIN finance_funds ff ON ff.id = e.fund_id' },
        campos: {
            gasto: t('e.description'), proveedor: t('e.supplier'), monto: n('e.amount'), categoria: t('ec.name'),
            estado: t("CASE e.status WHEN 'paid' THEN 'Pagado' ELSE 'Pendiente' END"), medio_pago: t('e.payment_method'),
            vence: h('e.due_date'), pagado_el: h('substr(e.paid_at, 1, 10)'), fondo: t('ff.name'),
        },
        metricas: {
            monto: suma('e.amount'), gastos: 'COUNT(*)', pagado: suma("CASE WHEN e.status = 'paid' THEN e.amount ELSE 0 END"),
            pendiente: suma("CASE WHEN e.status != 'paid' THEN e.amount ELSE 0 END"),
        },
    },
    cuentas_mensuales: {
        que: 'Cuentas que se repiten todos los meses y su monto estimado.',
        desde: 'recurring_expenses k', empresa: 'k.company_id', fecha: null,
        joins: { ec: 'LEFT JOIN expense_categories ec ON ec.id = k.category_id' },
        campos: { cuenta: t('k.description'), proveedor: t('k.supplier'), monto_estimado: n('k.amount'), dia_vencimiento: n('k.due_day'), categoria: t('ec.name'), activa: t(siNo('k.active = 1')) },
        metricas: { cuentas: 'COUNT(*)', monto_estimado: suma('CASE WHEN k.active = 1 THEN k.amount ELSE 0 END') },
    },
    movimientos_fondos: {
        que: 'Aportes y retiros de los fondos (caja chica, capital). Para los saldos usa porPagar.',
        desde: 'finance_fund_movements m', empresa: 'm.company_id', fecha: ['m.movement_date', 'dia'],
        joins: { ff: 'LEFT JOIN finance_funds ff ON ff.id = m.fund_id' },
        campos: { fondo: t('ff.name'), tipo: t("CASE m.kind WHEN 'deposit' THEN 'Aporte' ELSE 'Retiro' END"), monto: n('m.amount'), descripcion: t('m.description') },
        metricas: { aportes: suma("CASE WHEN m.kind = 'deposit' THEN m.amount ELSE 0 END"), retiros: suma("CASE WHEN m.kind != 'deposit' THEN m.amount ELSE 0 END") },
    },

    // ── Encargos y despacho ──
    encargos: {
        que: 'Encargos y pedidos de la tienda web. El período es la fecha de ENTREGA.',
        desde: 'preorders o', empresa: 'o.company_id', fecha: ['o.due_date', 'dia'],
        campos: {
            encargo_id: n('o.id'), cliente: t('o.client_name'), tipo: t("CASE COALESCE(o.order_kind, 'encargo') WHEN 'store' THEN 'Tienda web' ELSE 'Encargo' END"),
            estado: t('o.status'), hora: h('o.due_time'), total: n('o.total_amount'), abonado: n('o.deposit_amount'), saldo: n('o.remaining_amount'),
            entrega: t("CASE o.delivery_type WHEN 'delivery' THEN 'Despacho' ELSE 'Retiro' END"), nota: t('o.notes'),
        },
        metricas: { encargos: 'COUNT(*)', total: suma('o.total_amount'), abonado: suma('o.deposit_amount'), saldo: suma('o.remaining_amount') },
    },
    detalle_encargos: {
        que: 'Los productos pedidos en los encargos. El período es la fecha de entrega.',
        desde: 'preorder_items i', empresa: 'o.company_id', fecha: ['o.due_date', 'dia'],
        joinsFijos: 'JOIN preorders o ON o.id = i.preorder_id',
        campos: { encargo_id: n('i.preorder_id'), producto: t('i.product_name'), cantidad: n('i.qty'), unidad: t('i.unit'), total: n('i.line_total'), cliente: t('o.client_name'), estado: t('o.status'), nota: t('i.note') },
        metricas: { cantidad: 'ROUND(COALESCE(SUM(i.qty), 0), 3)', total: suma('i.line_total'), encargos: 'COUNT(DISTINCT i.preorder_id)' },
    },
    envios: {
        que: 'Despachos a domicilio: estado, repartidor, cobrado.',
        desde: 'deliveries e', empresa: 'e.company_id', fecha: ['e.created_at', 'utc'],
        joins: { co: 'LEFT JOIN couriers co ON co.id = e.courier_id' },
        campos: { envio_id: n('e.id'), cliente: t('e.client_name'), estado: t('e.status'), repartidor: t('co.name'), por_cobrar: n('e.amount_to_collect'), cobrado: n('e.collected_amount'), costo_envio: n('e.delivery_fee') },
        metricas: { envios: 'COUNT(*)', cobrado: suma('e.collected_amount'), costo_envio: suma('e.delivery_fee') },
    },

    // ── Personal ──
    personal: {
        que: 'Quiénes trabajan: cargo, sucursal, ingreso, tipo de pago, sueldo base. Para quién trabaja un día usa trabajoDelDia.',
        desde: 'users k', empresa: 'k.company_id', fecha: null, siempre: 'k.has_labor_profile = 1',
        campos: {
            persona: t('k.name'), cargo: t('k.labor_position'), sucursal: t('k.labor_branch'), ingreso: h('k.labor_start_date'),
            estado: t("CASE COALESCE(k.labor_status, 'active') WHEN 'active' THEN 'Activo' ELSE k.labor_status END"),
            tipo_pago: t('k.pay_type'), dia_pago: t('k.pay_day'), sueldo_base: n('k.pay_base_amount'), horas_semana: n('k.labor_weekly_hours'),
        },
        metricas: { personas: 'COUNT(*)', sueldo_base: suma('k.pay_base_amount') },
    },
    turnos: {
        que: 'Turnos programados.',
        desde: 'work_shifts k', empresa: 'k.company_id', fecha: ['k.shift_date', 'dia'],
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: {
            persona: t('u.name'), entra: h("CASE WHEN k.start_time LIKE '%Z' THEN substr(@local(k.start_time), 12, 5) ELSE substr(k.start_time, 12, 5) END"),
            sale: h("CASE WHEN k.end_time LIKE '%Z' THEN substr(@local(k.end_time), 12, 5) ELSE substr(k.end_time, 12, 5) END"), sucursal: t('k.branch'), nota: t('k.notes'),
        },
        metricas: { turnos: 'COUNT(*)', personas: 'COUNT(DISTINCT k.user_id)' },
    },
    marcas: {
        que: 'Marcas de asistencia: entradas y salidas con su hora.',
        desde: 'attendance_records k', empresa: 'k.company_id', fecha: ['k.date', 'dia'], siempre: 'COALESCE(k.is_corrected, 0) = 0 AND k.voided_at IS NULL',
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: {
            persona: t('COALESCE(u.name, k.user_name)'), tipo: t("CASE k.type WHEN 'entry' THEN 'Entrada' WHEN 'exit' THEN 'Salida' ELSE k.type END"),
            hora: h('substr(@local(k.recorded_at), 12, 5)'), origen: t('k.source'), nota: t('k.notes'),
        },
        metricas: {
            marcas: 'COUNT(*)', dias_trabajados: 'COUNT(DISTINCT k.user_id || k.date)', personas: 'COUNT(DISTINCT k.user_id)',
            entradas: "COUNT(CASE WHEN k.type = 'entry' THEN 1 END)", salidas: "COUNT(CASE WHEN k.type = 'exit' THEN 1 END)",
        },
    },
    ausencias: {
        que: 'Faltas, permisos y licencias.',
        desde: 'labor_absences k', empresa: 'k.company_id', fecha: ['k.absence_date', 'dia'],
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: {
            persona: t('u.name'), estado: t('k.status'), nota: t('k.notes'), medio_dia: t(siNo('k.half_day = 1')), horas: n('k.hours'),
            tipo: t("CASE k.type WHEN 'vacation' THEN 'Vacaciones' WHEN 'unjustified' THEN 'Injustificada' WHEN 'permission' THEN 'Permiso' WHEN 'medical' THEN 'Licencia médica' ELSE k.type END"),
        },
        metricas: { ausencias: 'COUNT(*)', personas: 'COUNT(DISTINCT k.user_id)' },
    },
    vacaciones: {
        que: 'Vacaciones pedidas y aprobadas. El período es la fecha de inicio.',
        desde: 'vacation_requests k', empresa: 'k.company_id', fecha: ['k.start_date', 'dia'],
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: { persona: t('u.name'), desde: h('k.start_date'), hasta: h('k.end_date'), dias: n('k.total_days'), estado: t("CASE k.status WHEN 'pending' THEN 'Por responder' WHEN 'approved' THEN 'Aprobada' WHEN 'rejected' THEN 'Rechazada' ELSE k.status END") },
        metricas: { solicitudes: 'COUNT(*)', dias: 'COALESCE(SUM(k.total_days), 0)' },
    },
    saldo_vacaciones: {
        que: 'Días de vacaciones acumulados y usados por persona.',
        desde: 'vacation_balances k', empresa: 'k.company_id', fecha: null,
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: { persona: t('u.name'), inicial: n('k.initial_balance'), acumulados: n('k.accrued_days'), usados: n('k.used_days'), saldo: n('COALESCE(k.initial_balance, 0) + COALESCE(k.accrued_days, 0) - COALESCE(k.used_days, 0)') },
        metricas: { personas: 'COUNT(*)' },
    },
    anticipos: {
        que: 'Adelantos de sueldo entregados.',
        desde: 'salary_advances k', empresa: 'k.company_id', fecha: ['k.advance_date', 'dia'],
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: { persona: t('u.name'), monto: n('k.amount'), motivo: t('k.reason'), medio_pago: t('k.pay_method'), estado: t('k.status') },
        metricas: { monto: suma('k.amount'), anticipos: 'COUNT(*)' },
    },
    liquidaciones: {
        que: 'Liquidaciones de sueldo: base, bonos, descuentos, atrasos y total a pagar. El período es el inicio de la liquidación.',
        desde: 'payroll_periods k', empresa: 'k.company_id', fecha: ['k.period_start', 'dia'],
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: {
            persona: t('u.name'), periodo: t('k.period_label'), hasta: h('k.period_end'), base: n('k.base_amount'), bono: n('k.manual_bonus'), descuento: n('k.manual_discount'),
            anticipos: n('k.advances_discounted'), dias_ausente: n('k.days_absent'), atrasos: n('k.late_count'), minutos_atraso: n('k.late_minutes'),
            horas_extra: n('k.extra_hours'), a_pagar: n('k.total_to_pay'), cerrada: t(siNo('k.is_closed = 1')),
        },
        metricas: { a_pagar: suma('k.total_to_pay'), liquidaciones: 'COUNT(*)' },
    },
    pagos_sueldo: {
        que: 'Sueldos pagados.',
        desde: 'payroll_payments k', empresa: 'k.company_id', fecha: ['k.payment_date', 'dia'],
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: { persona: t('u.name'), monto: n('k.amount_paid'), medio_pago: t('k.pay_method'), estado: t('k.status'), nota: t('k.notes') },
        metricas: { monto: suma('k.amount_paid'), pagos: 'COUNT(*)' },
    },

    // ── Documentos y sistema ──
    documentos: {
        que: 'Boletas y facturas electrónicas emitidas al SII: folio, tipo, total y estado.',
        desde: 'sii_dtes k', empresa: 'k.company_id', fecha: ['k.created_at', 'utc'],
        campos: {
            folio: n('k.folio'), tipo: t("CASE k.tipo_dte WHEN 33 THEN 'Factura' WHEN 34 THEN 'Factura exenta' WHEN 39 THEN 'Boleta' WHEN 41 THEN 'Boleta exenta' WHEN 61 THEN 'Nota de crédito' WHEN 56 THEN 'Nota de débito' ELSE CAST(k.tipo_dte AS TEXT) END"),
            total: n('k.monto_total'), estado: t('k.estado'), boleta: n('k.sale_id'),
        },
        metricas: { documentos: 'COUNT(*)', total: suma('k.monto_total') },
    },
    folios: {
        que: 'Folios del SII cargados y cuántos quedan.',
        desde: 'sii_cafs k', empresa: 'k.company_id', fecha: null,
        campos: {
            tipo: t("CASE k.tipo_dte WHEN 33 THEN 'Factura' WHEN 39 THEN 'Boleta' WHEN 61 THEN 'Nota de crédito' ELSE CAST(k.tipo_dte AS TEXT) END"),
            desde: n('k.folio_desde'), hasta: n('k.folio_hasta'), siguiente: n('k.folio_actual'), quedan: n('MAX(0, k.folio_hasta - k.folio_actual + 1)'), estado: t('k.estado'),
        },
        metricas: { quedan: "COALESCE(SUM(CASE WHEN k.estado = 'active' THEN MAX(0, k.folio_hasta - k.folio_actual + 1) ELSE 0 END), 0)" },
    },
    usuarios: {
        que: 'Usuarios con acceso al sistema y su rol.',
        desde: 'user_companies uc', empresa: 'uc.company_id', fecha: null,
        joinsFijos: 'JOIN users u ON u.id = uc.user_id',
        campos: { usuario: t('u.name'), rol: t('uc.role') },
        metricas: { usuarios: 'COUNT(*)' },
    },
    auditoria: {
        que: 'Quién hizo qué en el sistema: productos creados, cambiados o borrados, anulaciones, pagos.',
        desde: 'audit_logs k', empresa: 'k.company_id', fecha: ['k.created_at', 'utc'],
        joins: { u: JOIN_USUARIO('k', 'user_id') },
        campos: { usuario: t('u.name'), accion: t('k.action'), sobre: t('k.entity'), detalle: t('k.details') },
        metricas: { acciones: 'COUNT(*)' },
        json: ['detalle'],
    },
    complementos: {
        que: 'Complementos (Apps) contratados por la empresa.',
        desde: 'company_apps k', empresa: 'k.company_id', fecha: null,
        campos: { complemento: t('k.app_key'), estado: t('k.status'), vence: h('substr(COALESCE(k.period_end, k.trial_ends_at), 1, 10)') },
        metricas: { complementos: 'COUNT(*)' },
    },
};

const DIAS_SEMANA = "CASE strftime('%w', @D) WHEN '0' THEN 'domingo' WHEN '1' THEN 'lunes' WHEN '2' THEN 'martes' WHEN '3' THEN 'miércoles' WHEN '4' THEN 'jueves' WHEN '5' THEN 'viernes' ELSE 'sábado' END";
const TIEMPO = {
    dia: '@D', semana: "date(@D, '-6 days', 'weekday 1')", mes: 'substr(@D, 1, 7)', anio: 'substr(@D, 1, 4)',
    dia_semana: DIAS_SEMANA, hora: "strftime('%H:00', @L)",
};

/** Lo que el modelo lee para saber qué puede pedir. */
export function catalogoDeTemas() {
    return Object.entries(TEMAS).map(([nombre, x]) => {
        const texto = Object.entries(x.campos).filter(([, c]) => c.tipo === 't').map(([k]) => k);
        const numeros = Object.entries(x.campos).filter(([, c]) => c.tipo === 'n').map(([k]) => k);
        return `${nombre}: ${x.que} Texto: ${texto.join(', ') || '-'}. Números: ${numeros.join(', ') || '-'}. Totales: ${Object.keys(x.metricas).join(', ')}.`;
    }).join('\n');
}

// ── Fechas ───────────────────────────────────────────────────────────────

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const masDias = (dia, k) => {
    const [a, m, d] = dia.split('-').map(Number);
    return new Date(Date.UTC(a, m - 1, d + k)).toISOString().slice(0, 10);
};

const cacheOffsets = new Map();

/**
 * De UTC a la hora de la empresa, dentro de SQL. SQLite no sabe de zonas horarias,
 * así que se buscan los cambios de hora de los últimos años y se arma un CASE.
 */
function horaLocalSQL(col, tz) {
    const anio = new Date().getUTCFullYear();
    const clave = `${tz}:${anio}`;
    if (!cacheOffsets.has(clave)) {
        const minutos = (ms) => Math.round((getTimezoneOffset(tz, new Date(ms)) || 0) / 60000);
        const cambios = [];
        const H = 3600000;
        const fin = Date.UTC(anio + 1, 11, 31);
        let previo = minutos(Date.UTC(anio - 8, 0, 1));
        const inicial = previo;
        for (let ms = Date.UTC(anio - 8, 0, 2); ms < fin; ms += 24 * H) {
            const ahora = minutos(ms);
            if (ahora === previo) continue;
            let lo = ms - 24 * H;
            let hi = ms;
            while (hi - lo > H / 4) { const mid = (lo + hi) / 2; if (minutos(mid) === previo) lo = mid; else hi = mid; }
            cambios.push({ hasta: new Date(Math.round(hi / (H / 4)) * (H / 4)).toISOString(), min: previo });
            previo = ahora;
        }
        cacheOffsets.set(clave, { cambios, ultimo: cambios.length ? previo : inicial });
    }
    const { cambios, ultimo } = cacheOffsets.get(clave);
    const iso = `replace(${col}, ' ', 'T')`;
    const casos = cambios.map((c) => `WHEN ${iso} < '${c.hasta}' THEN '${c.min} minutes'`).join(' ');
    return `datetime(${col}, ${casos ? `CASE ${casos} ELSE '${ultimo} minutes' END` : `'${ultimo} minutes'`})`;
}

// ── Armado de la consulta ────────────────────────────────────────────────

class Pedido extends Error {}
const exigir = (cond, mensaje) => { if (!cond) throw new Pedido(mensaje); };

/**
 * Lo que un modelo pide «a su manera» y se entiende sin dudas. Probando VECI con
 * Realtime (3-dic-2026), el modelo chico mandaba la fecha como filtro («fecha igual
 * 2026-12-03») y el orden con signo («-utilidad») o como objeto: cada error era una
 * vuelta más, y a veces terminaba diciendo que no había datos.
 */
function normalizar(params, x) {
    const p = { ...(params || {}) };
    if (p.ordenar && typeof p.ordenar === 'object') {
        if (typeof p.ordenar.ascendente === 'boolean') p.ascendente = p.ordenar.ascendente;
        p.ordenar = typeof p.ordenar.campo === 'string' ? p.ordenar.campo : null;
    }
    if (typeof p.ordenar === 'string' && /^[-+]/.test(p.ordenar)) {
        p.ascendente = p.ordenar.startsWith('+');
        p.ordenar = p.ordenar.slice(1);
    }
    // La fecha va en desde/hasta. Solo si el tema no tiene un campo con ese nombre.
    if (x.fecha && Array.isArray(p.filtros)) {
        const OP = { igual: (v) => { p.desde = v; p.hasta = v; }, mayor_igual: (v) => { p.desde = v; }, mayor: (v) => { p.desde = masDias(v, 1); }, menor_igual: (v) => { p.hasta = v; }, menor: (v) => { p.hasta = masDias(v, -1); } };
        p.filtros = p.filtros.filter((f) => {
            const v = String(f?.valor ?? '').slice(0, 10);
            if (!f || Object.hasOwn(x.campos, f.campo) || !/^(fecha|dia|day|date)/i.test(String(f.campo)) || !FECHA.test(v) || !Object.hasOwn(OP, f.operador)) return true;
            OP[f.operador](v);
            return false;
        });
    }
    return p;
}

function armar(params, companyId, tz, proveedores = new Map()) {
    const x = Object.hasOwn(TEMAS, params?.tema) ? TEMAS[params.tema] : null;
    exigir(x, `No existe el tema "${params?.tema}". Los temas son: ${Object.keys(TEMAS).join(', ')}.`);
    const p = normalizar(params, x);
    const { tema, desde = null, hasta = null, agrupar = [], filtros = [], ordenar = null, ascendente = false, limite = null, saltar = null } = p;
    exigir(!desde || FECHA.test(desde), 'La fecha "desde" va como AAAA-MM-DD o null.');
    exigir(!hasta || FECHA.test(hasta), 'La fecha "hasta" va como AAAA-MM-DD o null.');
    exigir(!desde || !hasta || desde <= hasta, 'La fecha "desde" es posterior a "hasta".');

    const [colFecha, tipoFecha] = x.fecha || [];
    const L = colFecha ? (tipoFecha === 'utc' ? horaLocalSQL(colFecha, tz) : colFecha) : null;
    const D = colFecha ? (tipoFecha === 'utc' ? `date(${L})` : `substr(${colFecha}, 1, 10)`) : null;
    const pintar = (sql) => sql.replaceAll('@D', D).replaceAll('@L', L)
        .replace(/@local\(([^)]+)\)/g, (_, col) => horaLocalSQL(col, tz));

    const campo = (nombre) => {
        const c = Object.hasOwn(x.campos, nombre) ? x.campos[nombre] : null;
        exigir(c, `El tema ${tema} no tiene el campo "${nombre}". Tiene: ${Object.keys(x.campos).join(', ')}.`);
        return { ...c, sql: pintar(c.sql) };
    };

    // ── Condiciones ──
    const donde = [`${x.empresa} = ?`];
    const args = [companyId];
    if (x.siempre) donde.push(`(${x.siempre})`);
    const usaFecha = Boolean(colFecha && (desde || hasta));
    if (usaFecha) {
        // Primero el rango ancho sobre la columna pelada, para entrar por el índice;
        // después el día exacto de la empresa.
        const margen = tipoFecha === 'utc' ? 1 : 0;
        if (desde) { donde.push(`${colFecha} >= ?`); args.push(masDias(desde, -margen)); }
        if (hasta) { donde.push(`${colFecha} < ?`); args.push(masDias(hasta, 1 + margen)); }
        if (tipoFecha === 'utc') {
            if (desde) { donde.push(`${D} >= ?`); args.push(desde); }
            if (hasta) { donde.push(`${D} <= ?`); args.push(hasta); }
        }
    }
    exigir(Array.isArray(filtros) && filtros.length <= 6, 'Hasta 6 filtros.');
    for (const f of filtros) {
        const c = campo(f.campo);
        const valor = f.valor;
        if (f.operador === 'vacio') { donde.push(`(${c.sql} IS NULL OR ${c.sql} = '')`); continue; }
        exigir(valor !== null && valor !== undefined && String(valor).trim() !== '', `Falta el valor del filtro por ${f.campo}.`);
        if (c.tipo === 'n') {
            const num = Number(valor);
            exigir(Number.isFinite(num), `El filtro por ${f.campo} necesita un número.`);
            const op = { igual: '=', distinto: '!=', mayor: '>', menor: '<', mayor_igual: '>=', menor_igual: '<=' }[f.operador];
            exigir(op, `Para ${f.campo} (número) usa: igual, distinto, mayor, menor, mayor_igual, menor_igual, vacio.`);
            donde.push(`${c.sql} ${op} ?`);
            args.push(num);
        } else if (proveedores.has(claveFiltro(f))) {
            // Ya resuelto en el índice (ver resolverProveedores): los nombres tal como
            // están guardados. Sin ninguno que calce, no hay filas.
            const nombres = proveedores.get(claveFiltro(f));
            if (nombres.length) {
                donde.push(`p.id IN (SELECT ps.id FROM products ps WHERE ps.company_id = ? AND ps.supplier IN (${nombres.map(() => '?').join(', ')}))`);
                args.push(companyId, ...nombres);
            } else {
                donde.push('0');
            }
        } else if (f.operador === 'contiene') {
            const col = c.simple ? c.sql : SIN_TILDES(c.sql);
            for (const palabra of sinTildes(valor).split(/\s+/).filter(Boolean).slice(0, 5)) {
                donde.push(`${col} LIKE ?`);
                args.push(`%${palabra}%`);
            }
        } else if (f.operador === 'igual' || f.operador === 'distinto') {
            const col = `COALESCE(${c.sql}, '')`;
            donde.push(`${c.simple ? col : SIN_TILDES(col)} ${f.operador === 'igual' ? '=' : '!='} ?`);
            args.push(c.simple ? String(valor).trim() : sinTildes(valor).trim());
        } else {
            // Texto con mayor/menor: sirve para fechas como "vence".
            const op = { mayor: '>', menor: '<', mayor_igual: '>=', menor_igual: '<=' }[f.operador];
            exigir(op, `Operador no válido para ${f.campo}.`);
            donde.push(`${c.sql} ${op} ?`);
            args.push(String(valor).trim());
        }
    }

    // ── Qué se devuelve ──
    const metricas = Object.entries(x.metricas).map(([k, sql]) => `${sql} AS "${k}"`);
    const grupos = (Array.isArray(agrupar) ? agrupar : []).slice(0, 2).map((g) => {
        if (Object.hasOwn(TIEMPO, g) && !x.campos[g]) {
            exigir(colFecha, `El tema ${tema} no tiene fecha: no se puede agrupar por ${g}.`);
            exigir(g !== 'hora' || tipoFecha === 'utc', `El tema ${tema} no guarda la hora. Para horas usa el tema horas o boletas.`);
            return { nombre: g, sql: pintar(TIEMPO[g]) };
        }
        return { nombre: g, sql: campo(g).sql };
    });

    let columnas;
    let tope;
    // Paginar: sin esto un listado largo se veía solo hasta la fila 60 (Kevin, 3-dic-2026:
    // «que tenga acceso a todo»). Los totales siempre son sobre todo, con o sin páginas.
    const salto = Math.min(Math.max(parseInt(saltar, 10) || 0, 0), 1_000_000);
    if (grupos.length) {
        columnas = [...grupos.map((g) => `${g.sql} AS "${g.nombre}"`), ...metricas];
        tope = Math.min(Math.max(parseInt(limite, 10) || 30, 1), MAX_GRUPOS);
    } else {
        columnas = [
            ...(colFecha ? [`${D} AS "fecha"`] : []),
            ...(tipoFecha === 'utc' ? [`substr(${L}, 12, 5) AS "hora"`] : []),
            ...Object.keys(x.campos).map((k) => `${campo(k).sql} AS "${k}"`),
        ];
        tope = Math.min(Math.max(parseInt(limite, 10) || 30, 1), MAX_FILAS);
    }

    // ── Orden ──
    const direccion = ascendente ? 'ASC' : 'DESC';
    let orden;
    if (ordenar) {
        const posibles = grupos.length ? [...grupos.map((g) => g.nombre), ...Object.keys(x.metricas)] : ['fecha', ...Object.keys(x.campos)];
        exigir(posibles.includes(ordenar), `No se puede ordenar por "${ordenar}". Opciones: ${posibles.join(', ')}.`);
        exigir(grupos.length || ordenar !== 'fecha' || colFecha, `El tema ${tema} no tiene fecha.`);
        orden = `"${ordenar}" ${direccion}`;
    } else if (grupos.length) {
        // Por tiempo, en orden; si no, de mayor a menor por el primer total.
        orden = TIEMPO[grupos[0].nombre] && grupos[0].nombre !== 'dia_semana' && !x.campos[grupos[0].nombre]
            ? `"${grupos[0].nombre}" ASC` : `"${Object.keys(x.metricas)[0]}" DESC`;
    } else {
        orden = colFecha ? `${colFecha} DESC` : `"${Object.keys(x.campos)[0]}" ASC`;
    }

    // ── Los JOIN que hagan falta, y los que esos necesiten ──
    const armarDesde = (piezas) => {
        const usados = new Set();
        const mirar = (sql) => {
            for (const alias of Object.keys(x.joins || {})) {
                if (!usados.has(alias) && new RegExp(`\\b${alias}\\.`).test(sql)) { usados.add(alias); mirar(x.joins[alias].replace(/^.*? ON /, '')); }
            }
        };
        piezas.forEach(mirar);
        return [x.desde, x.joinsFijos, ...Object.keys(x.joins || {}).filter((a) => usados.has(a)).map((a) => x.joins[a])].filter(Boolean).join(' ');
    };
    const W = donde.join(' AND ');
    const desdeFilas = armarDesde([...columnas, W]);
    const desdeTotal = armarDesde([...metricas, W]);
    const porGrupo = grupos.length ? ` GROUP BY ${grupos.map((_, i) => i + 1).join(', ')}` : '';

    const consultas = [
        { sql: `SELECT ${columnas.join(', ')} FROM ${desdeFilas} WHERE ${W}${porGrupo} ORDER BY ${orden} LIMIT ${tope}${salto ? ` OFFSET ${salto}` : ''}`, args },
        {
            sql: `SELECT COUNT(*) AS registros, ${metricas.join(', ')}${D ? `, MIN(${D}) AS primer_dia, MAX(${D}) AS ultimo_dia` : ''} FROM ${desdeTotal} WHERE ${W}`,
            args,
        },
    ];
    if (grupos.length) {
        consultas.push({ sql: `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${desdeFilas} WHERE ${W} GROUP BY ${grupos.map((g) => g.sql).join(', ')})`, args });
    }
    return { x, consultas, grupos, tope, usaFecha, salto, p };
}

const conTope = (promesa, ms = TOPE_MS) => {
    let reloj;
    return Promise.race([
        promesa,
        new Promise((_, no) => { reloj = setTimeout(() => no(new Pedido('La consulta tardó demasiado. Prueba con un período más corto o un filtro.')), ms); }),
    ]).finally(() => clearTimeout(reloj));
};

/**
 * Pesos sin centavos: 146596.64 → 146597. Probando VECI con Realtime (3-dic-2026) el
 * modelo chico leyó «146596.64» como «146.596.640 pesos». En CLP no hay centavos, y
 * así es como hay que decirlo igual. Solo números de 100 para arriba con decimales:
 * 1,5 kg y un 23,4 % quedan como están.
 */
export function redondearPesos(valor) {
    if (Array.isArray(valor)) return valor.map(redondearPesos);
    if (valor && typeof valor === 'object') return Object.fromEntries(Object.entries(valor).map(([k, v]) => [k, redondearPesos(v)]));
    return typeof valor === 'number' && !Number.isInteger(valor) && Math.abs(valor) >= 100 ? Math.round(valor) : valor;
}

/** Recorta por FILAS completas (nunca a mitad de un dato) y dice cuántas quedaron. */
function recortar(filas, tope = MAX_CARACTERES) {
    let largo = 0;
    const salida = [];
    for (const f of filas) {
        largo += JSON.stringify(f).length + 1;
        if (largo > tope) break;
        salida.push(f);
    }
    return salida;
}

export async function consultar(turso, companyId, params, { tz = TZ_DEFECTO, moneda = 'CLP' } = {}) {
    let plan;
    // Si esto falla, se filtra por proveedor como antes (más lento, mismo resultado).
    const proveedores = await resolverProveedores(turso, companyId, params).catch((e) => {
        console.warn('[asistenteConsultas] proveedores por índice:', e?.message);
        return new Map();
    });
    try {
        plan = armar(params, companyId, tz, proveedores);
    } catch (e) {
        if (e instanceof Pedido) return { error: e.message };
        throw e;
    }
    let r;
    try {
        r = await conTope(turso.batch(plan.consultas, 'read'));
    } catch (e) {
        if (e instanceof Pedido) return { error: e.message };
        throw e;
    }
    let filas = r[0].rows.map((f) => ({ ...f }));
    for (const k of plan.x.json || []) {
        for (const f of filas) { try { f[k] = JSON.parse(f[k]); } catch { f[k] = null; } }
    }
    const pesos = moneda === 'CLP' ? redondearPesos : (x) => x;
    filas = recortar(pesos(limpiarParaIA(filas).datos));
    const totales = pesos({ ...r[1].rows[0] });
    const disponibles = plan.grupos.length ? Number(r[2].rows[0]?.n || 0) : Number(totales.registros || 0);
    return {
        tema: params.tema,
        periodo: plan.usaFecha ? { desde: plan.p.desde || 'el inicio', hasta: plan.p.hasta || 'hoy' } : 'todo lo que hay',
        totales,
        filas,
        mostrando: plan.salto ? `de la ${plan.salto + 1} a la ${plan.salto + filas.length}, de ${disponibles}`
            : filas.length < disponibles ? `${filas.length} de ${disponibles}` : `las ${disponibles}`,
        ...(plan.salto + filas.length < disponibles ? { siguiente_pagina: { saltar: plan.salto + filas.length } } : {}),
    };
}

// ── Consultas armadas ────────────────────────────────────────────────────

/** Todo lo de un producto: ficha, unidades de medida, lotes, códigos, compras y ventas. */
export async function fichaProducto(turso, companyId, { productoId }, { hoy }) {
    if (!productoId) return { error: 'Falta el id del producto: sácalo de buscarProducto.' };
    const id = Number(productoId);
    const a = [companyId, id];
    const r = await turso.batch([
        {
            sql: `SELECT id AS producto_id, name AS producto, sku, category AS categoria, unit AS unidad, stock, cost AS costo, price AS precio, tax_rate AS iva,
                         extra_taxes AS otros_impuestos, supplier AS proveedor, is_offer AS en_oferta, offer_price AS precio_oferta, price_ranges AS escala,
                         sale_mode AS modo, units_per_box AS unidades_por_caja, substr(created_at, 1, 10) AS creado
                  FROM products WHERE company_id = ? AND id = ?`, args: a,
        },
        { sql: 'SELECT name AS presentacion, units AS unidades, price AS precio, is_active AS activa FROM product_presentations WHERE company_id = ? AND product_id = ?', args: a },
        { sql: 'SELECT batch_number AS lote, expiry_date AS vence, quantity AS cantidad, cost AS costo FROM product_lots WHERE company_id = ? AND product_id = ? AND quantity > 0 ORDER BY expiry_date LIMIT 10', args: a },
        {
            sql: `SELECT i.purchase_date AS fecha, i.quantity AS cantidad, i.cost AS costo, k.supplier_name AS proveedor, k.invoice_number AS factura
                  FROM purchase_items i LEFT JOIN purchases k ON k.id = i.purchase_id
                  WHERE i.company_id = ? AND i.product_id = ? ORDER BY i.purchase_date DESC LIMIT 5`, args: a,
        },
        {
            sql: `SELECT ROUND(SUM(CASE WHEN day >= ? THEN total_quantity ELSE 0 END), 3) AS unidades_30_dias,
                         ROUND(SUM(CASE WHEN day >= ? THEN total_revenue ELSE 0 END)) AS vendido_30_dias,
                         ROUND(SUM(CASE WHEN day >= ? THEN total_profit ELSE 0 END)) AS utilidad_30_dias,
                         ROUND(SUM(total_quantity), 3) AS unidades_desde_el_inicio, ROUND(SUM(total_revenue)) AS vendido_desde_el_inicio,
                         ROUND(SUM(total_profit)) AS utilidad_desde_el_inicio,
                         MIN(CASE WHEN total_quantity > 0 THEN day END) AS primera_venta, MAX(CASE WHEN total_quantity > 0 THEN day END) AS ultima_venta
                  FROM product_daily_profit WHERE company_id = ? AND product_id = ?`,
            // Toda la historia del producto, no solo 90 días (Kevin, 3-dic-2026). Es un
            // resumen por día: un producto tiene a lo más una fila por día vendido.
            args: [masDias(hoy, -30), masDias(hoy, -30), masDias(hoy, -30), companyId, id],
        },
        { sql: 'SELECT COALESCE(alias_code, alias_text) AS codigo FROM product_supplier_aliases WHERE company_id = ? AND product_id = ? LIMIT 10', args: a },
    ], 'read');
    if (!r[0].rows.length) return { error: 'No hay un producto con ese id.' };
    return {
        ...r[0].rows[0], presentaciones: r[1].rows, lotes: r[2].rows, ultimas_compras: r[3].rows,
        ventas: r[4].rows[0], codigos_proveedor: r[5].rows.map((x) => x.codigo),
    };
}

const leerItems = (json) => { try { const v = JSON.parse(json); return Array.isArray(v) ? v : []; } catch { return []; } };

/** El contenido de una boleta, compra, pedido a proveedor o encargo. */
export async function verDocumento(turso, companyId, { tipo, numero }, { tz = TZ_DEFECTO } = {}) {
    const id = Number(numero);
    if (!Number.isFinite(id)) return { error: 'Falta el número del documento.' };
    const a = [id, companyId];
    if (tipo === 'boleta') {
        const r = await turso.batch([
            { sql: `SELECT s.id AS boleta, ${horaLocalSQL('s.date', tz)} AS fecha, s.total, s.payment_method AS medio_pago, s.status AS estado, s.client_name AS cliente, s.amount_paid AS abonado, u.name AS vendedor, s.observation AS observacion, s.items FROM sales s ${JOIN_USUARIO('s', 'user_id')} WHERE s.id = ? AND s.company_id = ?`, args: a },
            { sql: 'SELECT reason AS motivo, total, created_at AS fecha FROM sale_returns WHERE sale_id = ? AND company_id = ?', args: a },
            { sql: 'SELECT folio, tipo_dte AS tipo, estado FROM sii_dtes WHERE sale_id = ? AND company_id = ?', args: a },
        ], 'read');
        const s = r[0].rows[0];
        if (!s) return { error: `No existe la boleta ${id}.` };
        return limpiarParaIA({
            ...s, items: leerItems(s.items).slice(0, 80).map((i) => ({ producto: i.name, cantidad: i.quantity, precio: i.price })),
            devoluciones: r[1].rows, documentos_sii: r[2].rows,
        }).datos;
    }
    if (tipo === 'compra') {
        const r = await turso.execute({ sql: 'SELECT id AS compra, supplier_name AS proveedor, invoice_number AS factura, date AS fecha, total, is_credit AS a_credito, status AS estado, amount_paid AS pagado, expiry_date AS vence, items FROM purchases WHERE id = ? AND company_id = ?', args: a });
        const k = r.rows[0];
        if (!k) return { error: `No existe la compra ${id}.` };
        return { ...k, items: leerItems(k.items).slice(0, 120).map((i) => ({ producto_id: i.id, producto: i.name, cantidad: i.quantity, costo: i.cost, iva: i.tax, precio_venta: i.price })) };
    }
    if (tipo === 'pedido') {
        const r = await turso.execute({ sql: 'SELECT id AS pedido, supplier_name AS proveedor, status AS estado, total_amount AS total, invoice_number AS factura, created_at AS fecha, expected_delivery_date AS llega, items FROM supplier_orders WHERE id = ? AND company_id = ?', args: a });
        const k = r.rows[0];
        if (!k) return { error: `No existe el pedido ${id}.` };
        return { ...k, items: leerItems(k.items).slice(0, 120).map((i) => ({ producto_id: i.id, producto: i.name, cantidad: i.quantity, costo: i.cost, iva: i.taxRate })) };
    }
    if (tipo === 'encargo') {
        const r = await turso.batch([
            { sql: "SELECT id AS encargo, client_name AS cliente, due_date AS fecha_entrega, due_time AS hora, status AS estado, total_amount AS total, deposit_amount AS abonado, remaining_amount AS saldo, delivery_type AS entrega, notes AS nota FROM preorders WHERE id = ? AND company_id = ?", args: a },
            { sql: 'SELECT i.product_name AS producto, i.qty AS cantidad, i.unit AS unidad, i.line_total AS total, i.note AS nota FROM preorder_items i JOIN preorders o ON o.id = i.preorder_id WHERE o.id = ? AND o.company_id = ?', args: a },
        ], 'read');
        if (!r[0].rows[0]) return { error: `No existe el encargo ${id}.` };
        return { ...r[0].rows[0], items: r[1].rows };
    }
    return { error: 'El tipo tiene que ser boleta, compra, pedido o encargo.' };
}

/** Quién trabaja un día: turno, marcas, ausencias y vacaciones de cada persona. */
export async function trabajoDelDia(turso, companyId, { fecha }, { tz = TZ_DEFECTO, hoy }) {
    const dia = FECHA.test(fecha || '') ? fecha : hoy;
    const c = [companyId, dia];
    const r = await turso.batch([
        { sql: "SELECT id, name, labor_position FROM users WHERE company_id = ? AND has_labor_profile = 1 AND COALESCE(labor_status, 'active') = 'active' ORDER BY name", args: [companyId] },
        { sql: 'SELECT user_id, start_time, end_time, notes, branch FROM work_shifts WHERE company_id = ? AND shift_date = ?', args: c },
        { sql: 'SELECT user_id, type, recorded_at FROM attendance_records WHERE company_id = ? AND date = ? AND COALESCE(is_corrected, 0) = 0 AND voided_at IS NULL ORDER BY recorded_at', args: c },
        { sql: "SELECT user_id, type FROM labor_absences WHERE company_id = ? AND absence_date = ? AND COALESCE(status, 'approved') != 'rejected'", args: c },
        { sql: "SELECT user_id FROM vacation_requests WHERE company_id = ? AND status = 'approved' AND start_date <= ? AND end_date >= ?", args: [companyId, dia, dia] },
    ], 'read');
    const hora = (v) => {
        if (!v) return null;
        const s = String(v);
        if (!/Z$|[+-]\d\d:?\d\d$/.test(s)) return s.slice(11, 16);
        return new Intl.DateTimeFormat('es-CL', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(s));
    };
    const TIPOS = { vacation: 'vacaciones', unjustified: 'falta injustificada', permission: 'permiso', medical: 'licencia médica' };
    const de = (lista, id) => lista.filter((y) => Number(y.user_id) === Number(id));
    const personas = r[0].rows.map((p) => {
        const turnos = de(r[1].rows, p.id);
        const libre = turnos.some((y) => y.notes === 'LIBRE' || (hora(y.start_time) === '00:00' && hora(y.end_time) === '00:00'));
        const marcas = de(r[2].rows, p.id);
        const ausencia = de(r[3].rows, p.id)[0];
        const vacaciones = de(r[4].rows, p.id).length > 0;
        const turno = libre ? 'libre' : turnos.map((y) => `${hora(y.start_time)} a ${hora(y.end_time)}`).join(' y ') || null;
        return {
            persona: p.name, cargo: p.labor_position || null, turno: turno || 'sin turno programado',
            viene: Boolean(turno && !libre && !ausencia && !vacaciones),
            ...(ausencia ? { ausencia: TIPOS[ausencia.type] || ausencia.type } : {}), ...(vacaciones ? { vacaciones: true } : {}),
            marcas: marcas.map((m) => `${m.type === 'entry' ? 'entró' : 'salió'} ${hora(m.recorded_at)}`),
        };
    });
    return {
        fecha: dia,
        con_turno: personas.filter((p) => p.viene).map((p) => p.persona),
        ya_marcaron_entrada: personas.filter((p) => p.marcas.some((m) => m.startsWith('entró'))).map((p) => p.persona),
        personas,
        ...(r[1].rows.length ? {} : { nota: 'Ese día no hay turnos programados en el sistema: solo se puede saber quién marcó asistencia.' }),
    };
}

/** Lo que falta pagar (cuentas y facturas) y cuánto hay en los fondos. */
export async function porPagar(turso, companyId, { hoy }) {
    const [obligaciones, facturas, fondos] = await Promise.all([
        obligacionesPendientes(turso, companyId, hoy),
        turso.execute({
            sql: `SELECT id AS compra_id, supplier_name AS proveedor, invoice_number AS factura, date AS fecha, substr(expiry_date, 1, 10) AS vence,
                         ROUND(total - COALESCE(amount_paid, 0), 2) AS saldo
                  FROM purchases WHERE company_id = ? AND is_credit = 1 AND COALESCE(status, '') != 'paid' AND (total - COALESCE(amount_paid, 0)) >= 1
                  ORDER BY expiry_date LIMIT 100`,
            args: [companyId],
        }),
        fondosParaVeci(turso, companyId),
    ]);
    const cuentas = obligaciones.map((o) => ({ cuenta: o.description, monto: o.amount, estimado: o.kind === 'recurring', vence: o.dueDate, vencida: o.dueDate < hoy }));
    const total = (l, k) => Math.round(l.reduce((s, y) => s + (Number(y[k]) || 0), 0) * 100) / 100;
    return {
        cuentas: recortar(cuentas, 8000), total_cuentas: total(cuentas, 'monto'),
        facturas: recortar(facturas.rows.map((f) => ({ ...f, vencida: Boolean(f.vence && f.vence < hoy) })), 8000), total_facturas: total(facturas.rows, 'saldo'),
        ...fondos,
    };
}

// Fondos v2 (migración 0045): si la empresa ya cuadró sus fondos, el saldo de hoy
// de cada cuenta (efectivo, bancos, datáfonos por cobrar). Si no, los fondos a
// mano como antes.
async function fondosParaVeci(turso, companyId) {
    try {
        const r = await saldosDeHoy(turso, companyId);
        if (r.iniciado) {
            return {
                fondos: r.cuentas.map((c) => ({
                    fondo: c.cuenta, saldo: c.saldo,
                    ...(c.porCobrar ? { por_cobrar: true } : {}),
                    ...(c.sinCuadrar ? { sin_cuadrar: true } : {}),
                })),
                fondos_disponible: r.disponible,
                fondos_por_cobrar_datafonos: r.porCobrar,
                fondos_total: r.total,
            };
        }
    } catch (e) {
        if (!(e instanceof SinFondosV2) && !/no such table|no such column/i.test(String(e?.message || ''))) throw e;
    }
    const fondos = await loadFunds(turso, companyId);
    return { fondos: (fondos || []).map((f) => ({ fondo: f.name, saldo: f.balance, activo: f.active })) };
}

// ── Datáfonos ────────────────────────────────────────────────────────────
//
// Kevin, 4-dic-2026: «de lo que es en débito, ¿cuánto fue por máquina TU y cuánto por
// Compraquí?», y VECI contestó que el sistema no lo identificaba. Sí lo guarda: al
// cobrar con tarjeta se elige el datáfono, pero queda dentro de payment_details (un
// JSON, con el nombre o, en ventas viejas, el id), no en una columna, y ningún tema lo
// leía. Se suma con el mismo criterio que la pantalla de Conciliación
// (registerActions.js, terminalCardSales): boletas con tarjeta, la parte con tarjeta de
// los pagos mixtos y los abonos de encargos con tarjeta.

const MAX_DIAS_DATAFONO = 366;
const SIN_DATAFONO = 'Sin datáfono marcado';
const leerJSON = (v) => { try { const x = JSON.parse(v || '{}'); return x && typeof x === 'object' ? x : {}; } catch { return {}; } };

/** Cuánto pasó por cada datáfono en un período, día de la empresa. */
export async function ventasPorDatafono(turso, companyId, { desde, hasta } = {}, { tz = TZ_DEFECTO, hoy, moneda = 'CLP' } = {}) {
    const d = FECHA.test(desde || '') ? desde : hoy;
    const h = FECHA.test(hasta || '') ? hasta : hoy;
    if (d > h) return { error: 'La fecha "desde" es posterior a "hasta".' };
    if ((Date.parse(h) - Date.parse(d)) / 86400000 > MAX_DIAS_DATAFONO) return { error: 'Hasta un año por consulta: pídelo por partes.' };
    // Primero el rango ancho sobre la columna pelada (entra por el índice); después el día exacto de la empresa.
    const rango = (col) => ({ sql: `${col} >= ? AND ${col} < ? AND date(${horaLocalSQL(col, tz)}) BETWEEN ? AND ?`, args: [masDias(d, -1), masDias(h, 2), d, h] });
    const v = rango('s.date');
    const e = rango('pp.created_at');
    const [ventas, encargos, maquinas] = await turso.batch([
        {
            sql: `SELECT s.total, s.payment_method AS medio, s.payment_details AS detalle, CASE WHEN ${ES_ABONO} THEN 1 ELSE 0 END AS abono
                  FROM sales s WHERE s.company_id = ? AND ${v.sql} AND s.status != 'cancelled' AND s.payment_method IN ('Tarjeta', 'Mixto')`,
            args: [companyId, ...v.args],
        },
        {
            sql: `SELECT pp.amount, pp.terminal_id FROM preorder_payments pp JOIN preorders po ON po.id = pp.preorder_id
                  WHERE po.company_id = ? AND ${e.sql} AND pp.method = 'Tarjeta' AND po.status != 'canceled'`,
            args: [companyId, ...e.args],
        },
        { sql: 'SELECT id, name FROM payment_terminals WHERE company_id = ?', args: [companyId] },
    ], 'read');

    const porId = new Map(maquinas.rows.map((m) => [Number(m.id), m.name]));
    const nombres = new Set(maquinas.rows.map((m) => m.name));
    // El datáfono se guarda con su nombre; en ventas viejas, con su id.
    const cual = (t) => {
        if (t === null || t === undefined || t === '') return SIN_DATAFONO;
        if (nombres.has(t)) return t;
        const id = Number(t);
        return (Number.isFinite(id) && porId.get(id)) || String(t);
    };
    const grupos = new Map();
    const sumar = (datafono, monto, tipo) => {
        if (!(monto > 0)) return;
        const g = grupos.get(datafono) || { datafono, total: 0, operaciones: 0, boletas: 0, abonos_de_clientes: 0, encargos: 0 };
        g.total += monto;
        g.operaciones += 1;
        g[tipo] += monto;
        grupos.set(datafono, g);
    };
    for (const s of ventas.rows) {
        const det = leerJSON(s.detalle);
        const tipo = Number(s.abono) ? 'abonos_de_clientes' : 'boletas';
        if (s.medio === 'Tarjeta') sumar(cual(det.terminal), Number(s.total) || 0, tipo);
        else {
            const partes = Array.isArray(det.mixedPayments) ? det.mixedPayments : Array.isArray(det.methods) ? det.methods : [];
            for (const m of partes) if (m?.method === 'Tarjeta') sumar(cual(m.terminal), Number(m.amount) || 0, tipo);
        }
    }
    for (const p of encargos.rows) sumar(cual(p.terminal_id), Number(p.amount) || 0, 'encargos');

    const plata = (x) => Math.round(x * 100) / 100;
    const lista = [...grupos.values()].sort((a, b) => b.total - a.total)
        .map((g) => ({ ...g, total: plata(g.total), boletas: plata(g.boletas), abonos_de_clientes: plata(g.abonos_de_clientes), encargos: plata(g.encargos) }));
    const pesos = moneda === 'CLP' ? redondearPesos : (x) => x;
    return pesos({
        periodo: { desde: d, hasta: h },
        total_tarjeta: plata(lista.reduce((s, g) => s + g.total, 0)),
        operaciones: lista.reduce((s, g) => s + g.operaciones, 0),
        por_datafono: lista,
        nota: 'El sistema no separa débito de crédito: todo es tarjeta. «boletas» incluye la parte con tarjeta de los pagos mixtos.',
    });
}
