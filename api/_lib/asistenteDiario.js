// La revisión diaria del Asistente IA (Fase 1, pedida por Kevin el 2-dic-2026).
//
// El asistente deja de esperar la pregunta: la primera vez que el dueño o un
// administrador abre la app en el día, revisa el negocio y arma los avisos.
//
// REGLA PRINCIPAL: las cifras las calcula este archivo, con SQL y reglas fijas.
// La IA (api/ai/resumen.js) solo redacta un párrafo con los avisos ya hechos, y
// si escribe un número que no está en ellos, ese párrafo se descarta.
//
// LECTURAS DE TURSO. Es lo que se agota en el plan, así que las ventas salen de
// los resúmenes por día (sales_daily_summary, hourly_sales_stats,
// product_daily_profit) y nunca de recorrer `sales`. Cada consulta entra por un
// índice y está acotada por fecha. Medido en scripts/optim/medir-asistente.mjs.
//
// Cada regla corre por separado: si una falla, el resto de los avisos sale igual.

import { fromZonedTime } from 'date-fns-tz';
import { formatCurrency } from '../../src/utils/formatCurrency.js';
import { margenDesdePrecio } from '../../src/lib/impuestosProducto.js';
import { obligacionesPendientes } from './financeActions.js';
import { esDuenoOAdmin, tieneAppIA } from './aiGuards.js';
import { revisarAbono } from './asistenteAcciones.js';

const TZ_DEFECTO = 'America/Santiago';
const VENTANA = 28;        // días de historia para comparar
const RITMO = 14;          // días para calcular a qué ritmo se vende
const MAX_ITEMS = 5;       // renglones por aviso; el resto se resume en "y N más"
const DIAS_GUARDADOS = 90;
const MIN_ENTRE_REVISIONES = 5 * 60_000;

// ── Fechas (siempre AAAA-MM-DD en la zona de la empresa) ─────────────────
export const sumarDias = (dia, n) => {
    const [a, m, d] = dia.split('-').map(Number);
    return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10);
};
const diasEntre = (desde, hasta) => Math.round((Date.parse(hasta) - Date.parse(desde)) / 86400000);
const nombreDia = (dia) => new Intl.DateTimeFormat('es-CL', { weekday: 'long', timeZone: 'UTC' })
    .format(new Date(`${dia}T12:00:00Z`));
const enPlural = (nombre) => (nombre.endsWith('s') ? nombre : `${nombre}s`);   // los lunes, pero los sábados

export function diaEnZona(fecha, tz) {
    const fmt = (zona) => new Intl.DateTimeFormat('en-CA', { timeZone: zona }).format(fecha);
    try { return fmt(tz || TZ_DEFECTO); } catch { return fmt(TZ_DEFECTO); }
}
function inicioDelDia(dia, tz) {
    const fecha = fromZonedTime(`${dia}T00:00:00`, tz || TZ_DEFECTO);
    return (Number.isNaN(fecha.getTime()) ? fromZonedTime(`${dia}T00:00:00`, TZ_DEFECTO) : fecha).toISOString();
}

/** "hoy", "mañana", "el viernes 4", "hace 3 días" */
function cuando(dia, hoy) {
    const n = diasEntre(hoy, dia);
    if (n === 0) return 'hoy';
    if (n === 1) return 'mañana';
    if (n === -1) return 'ayer';
    if (n < 0) return `hace ${-n} días`;
    return `el ${nombreDia(dia)} ${Number(dia.slice(8))}`;
}

const num = (v) => Number(v) || 0;
const cantidad = (n) => new Intl.NumberFormat('es-CL', { maximumFractionDigits: 1 }).format(num(n));
const unidades = (n, unidad) => {
    const u = String(unidad || '').toLowerCase();
    if (u.startsWith('kg')) return `${cantidad(n)} kg`;
    if (u.startsWith('lt') || u === 'l') return `${cantidad(n)} L`;
    return cantidad(n);
};
const pct = (n) => `${Math.round(Math.abs(n) * 100)}%`;
const plural = (n, uno, varios) => (n === 1 ? `1 ${uno}` : `${cantidad(n)} ${varios}`);

/** Los primeros renglones y cuántos quedan afuera. */
function recortar(items) {
    if (items.length <= MAX_ITEMS) return items;
    return [...items.slice(0, MAX_ITEMS), `y ${items.length - MAX_ITEMS} más`];
}

const aviso = (tipo, nivel, titulo, detalle, items = [], ruta = null) => ({
    tipo, nivel, titulo, detalle, items: recortar(items), ruta,
});

// ── Reglas puras: reciben datos, devuelven un aviso o null ───────────────

/** Cómo fue el último día con ventas, contra el mismo día de las 4 semanas anteriores. */
export function reglaVentas({ dias, horas, utilidad, base, hoy, plata }) {
    const porDia = new Map(dias.map((d) => [d.day, d]));
    const fila = porDia.get(base);
    if (!(num(fila?.total_orders) > 0)) return null;

    const total = num(fila.total_sales);
    const cual = base === sumarDias(hoy, -1) ? 'Ayer' : `El ${nombreDia(base)}`;
    const partes = [plural(num(fila.total_orders), 'venta', 'ventas')];
    if (utilidad != null) partes.push(`utilidad ${plata(utilidad)}`);

    const previos = [7, 14, 21, 28].map((n) => sumarDias(base, -n))
        .filter((d) => num(porDia.get(d)?.total_orders) > 0);
    let nivel = 'info';
    let detalle = `${partes.join(', ')}.`;
    // Con un solo día para comparar, un feriado bastaría para dar una alarma falsa.
    if (previos.length >= 2) {
        const promedio = previos.reduce((s, d) => s + num(porDia.get(d).total_sales), 0) / previos.length;
        const cambio = promedio > 0 ? (total - promedio) / promedio : 0;
        const ultimos = `tus últimos ${previos.length} ${enPlural(nombreDia(base))}`;
        if (Math.abs(cambio) < 0.03) {
            detalle = `Parecido al promedio de ${ultimos} (${plata(promedio)}). ${detalle}`;
        } else {
            detalle = `${pct(cambio)} ${cambio < 0 ? 'menos' : 'más'} que el promedio de ${ultimos} (${plata(promedio)}). ${detalle}`;
            if (cambio <= -0.15) nivel = 'atencion';
            if (cambio >= 0.15) nivel = 'bueno';
        }
        if (cambio <= -0.1) {
            const bloque = dondeCayo({ horas, base, previos, caida: promedio - total });
            if (bloque) detalle += ` La baja se concentró entre las ${bloque[0]} y las ${bloque[1]} h.`;
        }
    }
    return aviso('ventas', nivel, `${cual} vendiste ${plata(total)}`, detalle, [], '/reports/sales-analytics');
}

/** El tramo de 3 horas que explica la baja. null si está repartida en todo el día. */
function dondeCayo({ horas, base, previos, caida }) {
    if (!(caida > 0)) return null;
    const falta = new Array(24).fill(0);
    for (const h of horas) {
        const hora = num(h.hour);
        if (hora < 0 || hora > 23) continue;
        if (h.date === base) falta[hora] -= num(h.total_amount);
        else if (previos.includes(h.date)) falta[hora] += num(h.total_amount) / previos.length;
    }
    let mejor = null;
    for (let i = 0; i + 3 <= 24; i++) {
        const suma = falta[i] + falta[i + 1] + falta[i + 2];
        if (!mejor || suma > mejor.suma) mejor = { i, suma };
    }
    return mejor && mejor.suma >= caida * 0.5 ? [mejor.i, mejor.i + 3] : null;
}

/**
 * Productos que se acaban, que se acabaron y que dejaron de venderse.
 * `abiertos`: días con ventas, en orden. Los días cerrados no cuentan: un local
 * que no abre el domingo no "dejó de vender" nada ese día.
 */
export function clasificarProductos({ productos, stockDe, abiertos, hoy }) {
    const desdeRitmo = sumarDias(hoy, -RITMO);
    const abiertosRitmo = abiertos.filter((d) => d >= desdeRitmo).length;
    const seAcaba = [];
    const agotados = [];
    const dejaron = [];
    if (abiertosRitmo < 5) return { seAcaba, agotados, dejaron };   // muy poca historia

    const haceDos = abiertos[abiertos.length - 2];
    const haceCuatro = abiertos[abiertos.length - 4];
    for (const p of productos) {
        const ficha = stockDe.get(Number(p.product_id));
        if (!ficha) continue;   // ya no existe
        const stock = num(ficha.stock);
        const ritmo = num(p.q14) / abiertosRitmo;
        const dato = { id: Number(p.product_id), nombre: ficha.name, stock, ritmo, ingreso: num(p.ingreso) };

        if (stock > 0 && num(p.dias14) >= 5 && ritmo > 0 && stock / ritmo <= 2) {
            seAcaba.push({ ...dato, alcanza: stock / ritmo });
        // Con stock en cero o negativo y ventas hasta ayer, el stock simplemente no
        // se lleva (pan, por ejemplo): avisarlo todos los días sería ruido.
        } else if (stock <= 0 && num(p.dias28) >= 8 && haceDos && p.ultimo < haceDos) {
            agotados.push({ ...dato, ultimo: p.ultimo });
        } else if (stock > 0 && num(p.dias28) >= 12 && haceCuatro && p.ultimo < haceCuatro) {
            dejaron.push({ ...dato, ultimo: p.ultimo });
        }
    }
    const porPlata = (a, b) => b.ingreso - a.ingreso;
    return { seAcaba: seAcaba.sort(porPlata), agotados: agotados.sort(porPlata), dejaron: dejaron.sort(porPlata) };
}

export function reglaLotes({ lotes, hoy, plata }) {
    if (!lotes.length) return null;
    const dia = (l) => String(l.expiry_date).slice(0, 10);
    const vencidos = lotes.filter((l) => dia(l) < hoy).length;
    const proximos = lotes.length - vencidos;
    const pronto = lotes.some((l) => dia(l) >= hoy && diasEntre(hoy, dia(l)) <= 2);
    const valor = lotes.reduce((s, l) => s + num(l.quantity) * num(l.cost), 0);
    const titulo = vencidos && proximos
        ? `${plural(vencidos, 'lote vencido', 'lotes vencidos')} y ${cantidad(proximos)} por vencer`
        : vencidos
            ? plural(vencidos, 'lote vencido', 'lotes vencidos')
            : plural(proximos, 'lote por vencer', 'lotes por vencer');
    const consejo = proximos
        ? 'Conviene poner adelante o en oferta lo que está por vencer.'
        : 'Conviene retirarlos y darlos de baja.';
    return aviso(
        'lotes', vencidos || pronto ? 'urgente' : 'atencion', titulo,
        valor > 0 ? `Son ${plata(valor)} al costo. ${consejo}` : consejo,
        lotes.map((l) => `${l.producto}: ${cantidad(l.quantity)}, ${dia(l) < hoy ? 'venció' : 'vence'} ${cuando(dia(l), hoy)}`),
        '/reports/expiring',
    );
}

const detalleVencimiento = (total, vencidas) => {
    if (!vencidas) return total === 1 ? 'Vence en los próximos días.' : 'Vencen en los próximos días.';
    if (vencidas === total) return total === 1 ? 'Ya está vencida.' : 'Todas están vencidas.';
    return `${plural(vencidas, 'ya está vencida', 'ya están vencidas')}.`;
};

export function reglaCuentas({ obligaciones, hoy, plata }) {
    const hasta = sumarDias(hoy, 3);
    const lista = obligaciones.filter((o) => o.dueDate && o.dueDate <= hasta);
    if (!lista.length) return null;
    const total = lista.reduce((s, o) => s + num(o.amount), 0);
    const vencidas = lista.filter((o) => o.dueDate < hoy).length;
    const urgente = lista.some((o) => o.dueDate <= sumarDias(hoy, 1));
    return aviso(
        'cuentas', urgente ? 'urgente' : 'atencion',
        `${plural(lista.length, 'cuenta por pagar', 'cuentas por pagar')}: ${plata(total)}`,
        detalleVencimiento(lista.length, vencidas),
        lista.map((o) => `${o.description}: ${plata(o.amount)}${o.kind === 'recurring' ? ' (estimado)' : ''}, ${o.dueDate < hoy ? 'venció' : 'vence'} ${cuando(o.dueDate, hoy)}`),
        '/administration',
    );
}

export function reglaFacturas({ facturas, hoy, plata }) {
    const lista = facturas
        .map((f) => ({ ...f, saldo: num(f.total) - num(f.amount_paid), vence: String(f.expiry_date).slice(0, 10) }))
        .filter((f) => f.saldo >= 1);
    if (!lista.length) return null;
    const total = lista.reduce((s, f) => s + f.saldo, 0);
    const urgente = lista.some((f) => f.vence <= sumarDias(hoy, 1));
    const vencidas = lista.filter((f) => f.vence < hoy).length;
    return aviso(
        'facturas', urgente ? 'urgente' : 'atencion',
        `${plural(lista.length, 'factura de proveedor por pagar', 'facturas de proveedor por pagar')}: ${plata(total)}`,
        detalleVencimiento(lista.length, vencidas),
        lista.map((f) => `${f.supplier_name || 'Proveedor'}${f.invoice_number ? `, factura ${f.invoice_number}` : ''}: ${plata(f.saldo)}, ${f.vence < hoy ? 'venció' : 'vence'} ${cuando(f.vence, hoy)}`),
        '/reports/invoice-payments',
    );
}

export function reglaDeudores({ deudores, hoy, tz, plata }) {
    if (!deudores.length) return null;
    const total = deudores.reduce((s, d) => s + num(d.deuda), 0);
    return aviso(
        'deudores', 'atencion',
        `${plural(deudores.length, 'cliente con deuda vencida', 'clientes con deuda vencida')}: ${plata(total)}`,
        'Un mensaje a tiempo ayuda a cobrar.',
        deudores.map((d) => {
            const n = diasEntre(diaEnZona(new Date(d.vence), tz), hoy);
            return `${d.nombre || 'Cliente'}: ${plata(d.deuda)}, vencida hace ${plural(Math.max(1, n), 'día', 'días')}`;
        }),
        '/clients',
    );
}

/** `desde`: el último día con ventas; se miran los cierres desde ahí. */
export function reglaCajas({ cajas, hoy, tz, desde, moneda, plata }) {
    const avisos = [];
    const inicioHoy = new Date(inicioDelDia(hoy, tz));
    const abiertas = cajas.filter((c) => c.status === 'open' && c.opening_time && new Date(c.opening_time) < inicioHoy);
    if (abiertas.length) {
        avisos.push(aviso(
            'caja_abierta', 'urgente',
            abiertas.length === 1 ? 'Quedó una caja abierta' : `Quedaron ${abiertas.length} cajas abiertas`,
            'Conviene cerrarla para que las ventas de hoy no se mezclen con las anteriores.',
            abiertas.map((c) => `${c.cajero || 'Cajero'}: abierta desde ${cuando(diaEnZona(new Date(c.opening_time), tz), hoy)}`),
            '/reports/closures',
        ));
    }
    const minimo = moneda === 'CLP' ? 1000 : 1;
    const inicio = new Date(inicioDelDia(desde, tz));
    const malCerradas = cajas.filter((c) => c.status === 'closed' && c.closing_time
        && new Date(c.closing_time) >= inicio && Math.abs(num(c.difference)) >= minimo);
    if (malCerradas.length) {
        const falta = malCerradas.filter((c) => num(c.difference) < 0).reduce((s, c) => s - num(c.difference), 0);
        avisos.push(aviso(
            'caja_descuadre', falta > 0 ? 'atencion' : 'info',
            falta > 0 ? `Faltaron ${plata(falta)} al cerrar caja` : 'Sobró dinero al cerrar caja',
            `${plural(malCerradas.length, 'cierre no cuadró', 'cierres no cuadraron')}.`,
            malCerradas.map((c) => `${c.cajero || 'Cajero'}: ${num(c.difference) < 0 ? 'faltaron' : 'sobraron'} ${plata(Math.abs(num(c.difference)))}`),
            '/reports/closures',
        ));
    }
    return avisos;
}

/**
 * El costo subió en la última compra y el precio sigue igual.
 *
 * Se exige que la ficha tenga el mismo costo que la compra: si no coincide, la
 * compra vino en otra unidad (caja contra unidad) o el costo se corrigió después,
 * y compararlos daría una "subida" que no existe.
 */
export function reglaCostos({ compras, fichas, precioAntes, plata }) {
    const lista = [];
    for (const c of compras) {
        const f = fichas.get(Number(c.product_id));
        const antes = num(c.costo_anterior);
        const ahora = num(c.cost);
        if (!f || antes <= 0 || ahora <= 0) continue;
        const subida = (ahora - antes) / antes;
        if (subida < 0.03 || subida > 0.6) continue;
        if (Math.abs(num(f.cost) - ahora) > ahora * 0.01) continue;
        const precio = Number(f.is_offer) === 1 && num(f.offer_price) > 0 ? num(f.offer_price) : num(f.price);
        const vendidoA = num(precioAntes.get(Number(c.product_id)));
        if (vendidoA <= 0 || precio > vendidoA * 1.005) continue;   // ya lo ajustó, o no se sabe
        const utilAntes = margenDesdePrecio(precio, antes, f.tax_rate, f.extra_taxes);
        const utilAhora = margenDesdePrecio(precio, ahora, f.tax_rate, f.extra_taxes);
        if (utilAntes == null || utilAhora == null || utilAntes - utilAhora < 2) continue;
        lista.push({ nombre: f.name, antes, ahora, subida, utilAntes, utilAhora });
    }
    if (!lista.length) return null;
    lista.sort((a, b) => (b.utilAntes - b.utilAhora) - (a.utilAntes - a.utilAhora));
    return aviso(
        'costos', 'atencion',
        plural(lista.length, 'producto subió de costo y sigue al mismo precio', 'productos subieron de costo y siguen al mismo precio'),
        'Revisa si corresponde subir el precio.',
        lista.map((x) => `${x.nombre}: costo de ${plata(x.antes)} a ${plata(x.ahora)} (+${pct(x.subida)}), utilidad de ${Math.round(x.utilAntes)}% a ${Math.round(x.utilAhora)}%`),
        '/inventory',
    );
}

export function reglaPerdida({ delDia, nombres, plata }) {
    const lista = delDia
        .filter((p) => num(p.total_revenue) > 0 && num(p.total_profit) < -1)
        .sort((a, b) => num(a.total_profit) - num(b.total_profit));
    if (!lista.length) return null;
    const total = lista.reduce((s, p) => s - num(p.total_profit), 0);
    return aviso(
        'perdida', 'atencion',
        plural(lista.length, 'producto se vendió bajo el costo', 'productos se vendieron bajo el costo'),
        `Perdiste ${plata(total)}. Revisa el precio o el costo de la ficha.`,
        lista.map((p) => `${nombres.get(Number(p.product_id)) || 'Producto'}: ${plata(-num(p.total_profit))} de pérdida`),
        '/inventory',
    );
}

export function reglaSinCosto({ productos }) {
    const n = productos.filter((p) => num(p.ingreso) > 0 && num(p.costo) <= 0).length;
    if (!n) return null;
    return aviso(
        'sin_costo', 'info',
        plural(n, 'producto que vendes no tiene costo', 'productos que vendes no tienen costo'),
        'Sin el costo no se puede calcular cuánto ganas con ellos.', [], '/inventory',
    );
}

export function reglaVacaciones({ filas, hoy }) {
    if (!filas.length) return null;
    const pendientes = filas.filter((f) => f.status === 'pending');
    const otras = filas.filter((f) => f.status !== 'pending');
    const corta = (d) => `${d.slice(8, 10)}-${d.slice(5, 7)}`;
    const rango = (f) => `del ${corta(f.start_date)} al ${corta(f.end_date)}`;
    return aviso(
        'vacaciones', pendientes.length ? 'atencion' : 'info',
        pendientes.length
            ? plural(pendientes.length, 'solicitud de vacaciones por responder', 'solicitudes de vacaciones por responder')
            : plural(otras.length, 'persona de vacaciones', 'personas de vacaciones'),
        'Tenlo en cuenta para armar los turnos.',
        [
            ...pendientes.map((f) => `${f.nombre}: pide ${rango(f)}`),
            ...otras.map((f) => `${f.nombre}: ${f.start_date <= hoy ? 'está de vacaciones' : 'sale de vacaciones'}, ${rango(f)}`),
        ],
        '/personal',
    );
}

// ── La revisión completa ─────────────────────────────────────────────────

const trozos = (lista, n) => Array.from({ length: Math.ceil(lista.length / n) }, (_, i) => lista.slice(i * n, i * n + n));

async function fichasMinimas(turso, companyId, ids) {
    // Solo columnas que están ANTES de la foto en la fila: pedir una de las que
    // están después obliga a leer la foto entera de cada producto.
    const mapa = new Map();
    if (!ids.length) return mapa;
    const r = await turso.batch(trozos(ids, 400).map((lote) => ({
        sql: `SELECT id, name, stock FROM products WHERE company_id = ? AND id IN (${lote.map(() => '?').join(',')})`,
        args: [companyId, ...lote],
    })), 'read');
    for (const x of r.flatMap((y) => y.rows)) mapa.set(Number(x.id), x);
    return mapa;
}

/** Corre una regla sin dejar que su error bote las demás. */
async function intentar(nombre, fn) {
    try { return await fn(); } catch (e) {
        console.warn(`[asistente] la regla ${nombre} falló:`, e?.message);
        return null;
    }
}

const ORDEN_NIVEL = { urgente: 0, atencion: 1, bueno: 2, info: 3 };

export async function revisarNegocio(turso, companyId, { hoy, tz = TZ_DEFECTO, moneda = 'CLP' }) {
    const plata = (n) => formatCurrency(num(n), moneda);
    const ayer = sumarDias(hoy, -1);
    const desde = sumarDias(hoy, -VENTANA);
    const desdeRitmo = sumarDias(hoy, -RITMO);

    // El `+` en el GROUP BY es a propósito: sin él SQLite puede recorrer por la
    // clave (company_id, product_id, day) para ahorrarse ordenar, y leer TODA la
    // historia de la empresa en vez de los últimos 28 días.
    const [rDias, rProductos] = await turso.batch([
        {
            sql: `SELECT day, total_sales, total_orders FROM sales_daily_summary
                  WHERE company_id = ? AND day BETWEEN ? AND ? ORDER BY day`,
            args: [companyId, sumarDias(hoy, -VENTANA - 7), ayer],
        },
        {
            sql: `SELECT product_id,
                         SUM(CASE WHEN day >= ? THEN total_quantity ELSE 0 END) AS q14,
                         COUNT(CASE WHEN day >= ? AND total_quantity > 0 THEN 1 END) AS dias14,
                         COUNT(CASE WHEN total_quantity > 0 THEN 1 END) AS dias28,
                         MAX(CASE WHEN total_quantity > 0 THEN day END) AS ultimo,
                         SUM(total_revenue) AS ingreso, SUM(total_cost) AS costo
                  FROM product_daily_profit
                  WHERE company_id = ? AND day BETWEEN ? AND ?
                  GROUP BY +product_id`,
            args: [desdeRitmo, desdeRitmo, companyId, desde, ayer],
        },
    ], 'read');
    const dias = rDias.rows;
    const productos = rProductos.rows;
    const abiertos = dias.filter((d) => num(d.total_orders) > 0 && d.day >= desde).map((d) => d.day);
    // El último día con ventas de la semana: si ayer no se abrió, es el que se cuenta.
    const base = abiertos.filter((d) => d >= sumarDias(hoy, -7)).at(-1) || ayer;

    const tareas = [
        intentar('ventas', async () => {
            const semanas = [0, 7, 14, 21, 28].map((n) => sumarDias(base, -n));
            const [rHoras, rDelDia] = await turso.batch([
                {
                    sql: `SELECT date, hour, total_amount FROM hourly_sales_stats
                          WHERE company_id = ? AND date IN (?, ?, ?, ?, ?)`,
                    args: [companyId, ...semanas],
                },
                {
                    sql: `SELECT product_id, total_revenue, total_profit FROM product_daily_profit
                          WHERE company_id = ? AND day = ?`,
                    args: [companyId, base],
                },
            ], 'read');
            const delDia = rDelDia.rows;
            const utilidad = delDia.length ? delDia.reduce((s, p) => s + num(p.total_profit), 0) : null;
            const conPerdida = delDia.filter((p) => num(p.total_profit) < -1).map((p) => Number(p.product_id));
            const fichas = await fichasMinimas(turso, companyId, conPerdida);
            const nombres = new Map([...fichas].map(([id, f]) => [id, f.name]));
            return [
                reglaVentas({ dias, horas: rHoras.rows, utilidad, base, hoy, plata }),
                reglaPerdida({ delDia, nombres, plata }),
            ];
        }),

        intentar('stock', async () => {
            const ids = productos.filter((p) => num(p.dias14) >= 5 || num(p.dias28) >= 8).map((p) => Number(p.product_id));
            const stockDe = await fichasMinimas(turso, companyId, ids);
            const { seAcaba, agotados, dejaron } = clasificarProductos({ productos, stockDe, abiertos, hoy });

            // A quién se le compró la última vez y en qué unidad se vende: solo de
            // los que se van a mostrar.
            const ver = [...seAcaba.slice(0, MAX_ITEMS), ...agotados.slice(0, MAX_ITEMS)];
            const extra = ver.length ? await turso.batch(ver.map((p) => ({
                sql: `SELECT pr.unit,
                             (SELECT pu.supplier_name FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
                               WHERE pi.company_id = ? AND pi.product_id = ? ORDER BY pi.purchase_date DESC LIMIT 1) AS proveedor
                      FROM products pr WHERE pr.id = ? AND pr.company_id = ?`,
                args: [companyId, p.id, p.id, companyId],
            })), 'read') : [];
            const mas = new Map(ver.map((p, i) => [p.id, extra[i]?.rows[0] || {}]));
            const unidad = (p) => mas.get(p.id)?.unit;
            const quien = (p) => (mas.get(p.id)?.proveedor ? ` Última compra: ${mas.get(p.id).proveedor}.` : '');
            const cuanto = (p) => (p.alcanza < 1 ? 'se acaba hoy' : p.alcanza < 2 ? 'se acaba mañana' : 'alcanza para 2 días');

            return [
                seAcaba.length ? aviso(
                    'se_acaba', 'urgente',
                    plural(seAcaba.length, 'producto se está por acabar', 'productos se están por acabar'),
                    'Según lo que vendiste en los últimos 14 días.',
                    seAcaba.map((p) => `${p.nombre}: quedan ${unidades(p.stock, unidad(p))}, vendes ${unidades(p.ritmo, unidad(p))} al día; ${cuanto(p)}.${quien(p)}`),
                    '/orders',
                ) : null,
                agotados.length ? aviso(
                    'agotados', 'atencion',
                    plural(agotados.length, 'producto que se vendía seguido está agotado', 'productos que se vendían seguido están agotados'),
                    'Sin stock y sin ventas en los últimos días.',
                    agotados.map((p) => `${p.nombre}: última venta ${cuando(p.ultimo, hoy)}.${quien(p)}`),
                    '/orders',
                ) : null,
                dejaron.length ? aviso(
                    'dejaron', 'atencion',
                    plural(dejaron.length, 'producto dejó de venderse', 'productos dejaron de venderse'),
                    'Se vendían seguido, hay stock y llevan días sin una venta.',
                    dejaron.map((p) => `${p.nombre}: última venta ${cuando(p.ultimo, hoy)}, quedan ${cantidad(p.stock)}`),
                    '/inventory',
                ) : null,
                reglaSinCosto({ productos }),
            ];
        }),

        intentar('lotes', async () => {
            // Vencidos hace más de una semana: casi siempre lotes que nadie dio de
            // baja. Repetirlos cada día sería ruido; están en Vencimientos.
            const r = await turso.execute({
                sql: `SELECT p.name AS producto, pl.expiry_date, pl.quantity, pl.cost
                      FROM product_lots pl JOIN products p ON p.id = pl.product_id AND p.company_id = pl.company_id
                      WHERE pl.company_id = ? AND pl.quantity > 0 AND pl.expiry_date IS NOT NULL
                        AND pl.expiry_date BETWEEN ? AND ? AND p.stock > 0
                      ORDER BY pl.expiry_date LIMIT 60`,
                args: [companyId, sumarDias(hoy, -7), sumarDias(hoy, 7)],
            });
            return [reglaLotes({ lotes: r.rows, hoy, plata })];
        }),

        intentar('cuentas', async () => [
            reglaCuentas({ obligaciones: await obligacionesPendientes(turso, companyId, hoy), hoy, plata }),
        ]),

        intentar('facturas', async () => {
            const r = await turso.execute({
                sql: `SELECT supplier_name, invoice_number, total, amount_paid, expiry_date FROM purchases
                      WHERE company_id = ? AND date >= ? AND is_credit = 1 AND COALESCE(status, '') != 'paid'
                        AND expiry_date BETWEEN ? AND ?
                      ORDER BY expiry_date LIMIT 50`,
                args: [companyId, sumarDias(hoy, -150), sumarDias(hoy, -60), sumarDias(hoy, 3)],
            });
            return [reglaFacturas({ facturas: r.rows, hoy, plata })];
        }),

        intentar('deudores', async () => {
            // La condición calca la del índice parcial idx_sales_credit_client_pending:
            // así solo se leen las ventas a crédito que siguen abiertas.
            const r = await turso.execute({
                sql: `SELECT s.client_id, COALESCE(c.name, s.client_name) AS nombre,
                             SUM(s.total - COALESCE(s.amount_paid, 0)) AS deuda, MIN(s.payment_due_date) AS vence
                      FROM sales s INDEXED BY idx_sales_credit_client_pending
                      LEFT JOIN clients c ON c.id = s.client_id AND c.company_id = s.company_id
                      WHERE s.company_id = ? AND s.payment_method = 'Crédito' AND s.client_id IS NOT NULL
                        AND s.status NOT IN ('paid', 'cancelled')
                        AND s.payment_due_date IS NOT NULL AND s.payment_due_date < ?
                        AND (s.total - COALESCE(s.amount_paid, 0)) >= 1
                      GROUP BY s.client_id ORDER BY deuda DESC LIMIT 30`,
                args: [companyId, inicioDelDia(hoy, tz)],
            });
            return [reglaDeudores({ deudores: r.rows, hoy, tz, plata })];
        }),

        intentar('cajas', async () => {
            const r = await turso.execute({
                sql: `SELECT cr.status, cr.opening_time, cr.closing_time, cr.difference, u.name AS cajero
                      FROM cash_registers cr LEFT JOIN users u ON u.id = cr.user_id
                      WHERE cr.company_id = ? ORDER BY cr.id DESC LIMIT 30`,
                args: [companyId],
            });
            return reglaCajas({ cajas: r.rows, hoy, tz, desde: base, moneda, plata });
        }),

        intentar('costos', async () => {
            const r = await turso.execute({
                sql: `SELECT pi.product_id, pi.cost, pi.purchase_date,
                             (SELECT b.cost FROM purchase_items b
                               WHERE b.company_id = pi.company_id AND b.product_id = pi.product_id
                                 AND b.purchase_date < pi.purchase_date
                               ORDER BY b.purchase_date DESC LIMIT 1) AS costo_anterior
                      FROM purchase_items pi
                      WHERE pi.company_id = ? AND pi.purchase_date >= ? AND pi.product_id IS NOT NULL
                      ORDER BY pi.purchase_date DESC LIMIT 600`,
                args: [companyId, sumarDias(hoy, -7)],
            });
            // La compra más nueva de cada producto, y solo si el costo subió.
            const ultima = new Map();
            for (const c of r.rows) if (!ultima.has(Number(c.product_id))) ultima.set(Number(c.product_id), c);
            const compras = [...ultima.values()]
                .filter((c) => num(c.costo_anterior) > 0 && num(c.cost) >= num(c.costo_anterior) * 1.03)
                .slice(0, 40);
            if (!compras.length) return [];
            const ids = compras.map((c) => Number(c.product_id));
            const [rFichas, ...rPrecios] = await turso.batch([
                {
                    sql: `SELECT id, name, price, cost, tax_rate, is_offer, offer_price, extra_taxes
                          FROM products WHERE company_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
                    args: [companyId, ...ids],
                },
                // A cuánto se vendía antes de esa compra.
                ...compras.map((c) => ({
                    sql: `SELECT SUM(total_revenue) / NULLIF(SUM(total_quantity), 0) AS precio
                          FROM product_daily_profit
                          WHERE company_id = ? AND product_id = ? AND day >= ? AND day < ?`,
                    args: [companyId, Number(c.product_id), sumarDias(hoy, -VENTANA - 7), String(c.purchase_date).slice(0, 10)],
                })),
            ], 'read');
            const fichas = new Map(rFichas.rows.map((f) => [Number(f.id), f]));
            const precioAntes = new Map(ids.map((id, i) => [id, rPrecios[i]?.rows[0]?.precio]));
            return [reglaCostos({ compras, fichas, precioAntes, plata })];
        }),

        intentar('vacaciones', async () => {
            const r = await turso.execute({
                sql: `SELECT v.start_date, v.end_date, v.status, u.name AS nombre
                      FROM vacation_requests v JOIN users u ON u.id = v.user_id
                      WHERE v.company_id = ? AND v.start_date >= ? AND v.end_date >= ?
                        AND (v.status = 'pending' OR (v.status = 'approved' AND v.start_date <= ?))
                      ORDER BY v.start_date LIMIT 20`,
                args: [companyId, sumarDias(hoy, -45), hoy, sumarDias(hoy, 3)],
            });
            return [reglaVacaciones({ filas: r.rows, hoy })];
        }),
    ];

    const avisos = (await Promise.all(tareas)).flat().filter(Boolean);
    // Las ventas van siempre primero; el resto, por urgencia.
    const lugar = (a) => (a.tipo === 'ventas' ? -1 : ORDEN_NIVEL[a.nivel]);
    return avisos.sort((a, b) => lugar(a) - lugar(b));
}

// ── Guardado y acción ────────────────────────────────────────────────────

const sinTabla = (e) => /no such table/i.test(String(e?.message || ''));

/** La revisión guardada del día. undefined = la base todavía no tiene la tabla (0042). */
export async function leerRevision(turso, companyId, dia) {
    try {
        const r = await turso.execute({
            sql: 'SELECT findings, summary, reviewed_at FROM assistant_daily WHERE company_id = ? AND day = ?',
            args: [companyId, dia],
        });
        const f = r.rows[0];
        return f ? { hallazgos: JSON.parse(f.findings), resumen: f.summary, revisado: f.reviewed_at } : null;
    } catch (e) {
        if (sinTabla(e)) return undefined;
        throw e;
    }
}

async function guardarRevision(turso, companyId, dia, hallazgos, revisado) {
    await turso.batch([
        {
            sql: `INSERT INTO assistant_daily (company_id, day, findings, summary, reviewed_at) VALUES (?, ?, ?, NULL, ?)
                  ON CONFLICT(company_id, day) DO UPDATE SET
                    findings = excluded.findings, summary = NULL, reviewed_at = excluded.reviewed_at`,
            args: [companyId, dia, JSON.stringify(hallazgos), revisado],
        },
        {
            sql: 'DELETE FROM assistant_daily WHERE company_id = ? AND day < ?',
            args: [companyId, sumarDias(dia, -DIAS_GUARDADOS)],
        },
    ]);
}

/** Zona, moneda y día de hoy de la empresa. */
export async function datosDeEmpresa(turso, companyId, ahora = new Date()) {
    const r = await turso.execute({ sql: 'SELECT timezone, currency FROM companies WHERE id = ?', args: [companyId] });
    const tz = r.rows[0]?.timezone || TZ_DEFECTO;
    return { tz, moneda: r.rows[0]?.currency || 'CLP', hoy: diaEnZona(ahora, tz) };
}

async function hoy(turso, companyId, session, { forzar = false } = {}) {
    // Muestra utilidad, deudas y descuadres: solo el dueño y los administradores
    // (Kevin, 2-dic-2026), aunque otro rol tenga permiso para preguntarle.
    if (!(await esDuenoOAdmin(turso, session.uid, companyId))) return { success: false, error: 'SIN_ROL' };
    if (!(await tieneAppIA(turso, companyId))) return { success: false, error: 'SIN_APP' };

    const { tz, moneda, hoy: dia } = await datosDeEmpresa(turso, companyId);
    const guardada = await leerRevision(turso, companyId, dia);
    const reciente = guardada && Date.now() - Date.parse(guardada.revisado) < MIN_ENTRE_REVISIONES;
    if (guardada && (!forzar || reciente)) return { success: true, dia, ...guardada, guardada: true };

    const hallazgos = await revisarNegocio(turso, companyId, { hoy: dia, tz, moneda });
    const revisado = new Date().toISOString();
    if (guardada !== undefined) await guardarRevision(turso, companyId, dia, hallazgos, revisado);
    return { success: true, dia, hallazgos, resumen: null, revisado, guardada: guardada !== undefined };
}

export const asistenteActions = { hoy, revisarAbono };
