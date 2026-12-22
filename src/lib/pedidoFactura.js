// Las cuentas de un pedido que nació de una factura (Facturas Fase 3e).
//
// El costo de un producto lleva lo que de verdad cuesta (neto + flete + el
// impuesto adicional), y el IVA se cobra solo sobre lo afecto. Kevin,
// 21-dic-2026, con la 2390512 de Coca Cola: el pedido tiene que dar $71.774,
// como el papel, y para eso cada concepto va por separado.
//
// Cada renglón del pedido puede traer:
//   · impuestosEnCosto: [{ nombre, tasa, monto, porConfirmar }] — están DENTRO
//     de `cost`, pero no llevan IVA;
//   · aparte: [{ nombre, monto, columna, porConfirmar }] — se pagan y NO están en
//     `cost`: un depósito de envases, un impuesto que se recupera, un cargo que
//     falta confirmar.
// Los pedidos de antes, o hechos a mano, no los traen y se calculan como siempre.

const monto = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const suma = (lista) => (Array.isArray(lista) ? lista : []).reduce((s, x) => s + monto(x?.monto), 0);

/** Los impuestos que van dentro del costo del renglón, en pesos. */
export const impuestosEnCostoDe = (item) => suma(item?.impuestosEnCosto);
/** Lo que se paga por el renglón y no está en su costo, en pesos. */
export const aparteDe = (item) => suma(item?.aparte);

/**
 * El neto de un renglón: la plata sin impuestos. Los pedidos viejos pueden no
 * tener `cost`: ahí sale del total, quitándole la tasa.
 */
export function netoDelRenglon(item) {
    const cantidad = monto(item?.quantity), costo = monto(item?.cost);
    if (costo > 0) return costo * cantidad - impuestosEnCostoDe(item);
    return monto(item?.total) / (1 + monto(item?.taxRate) / 100);
}

/** Suma por concepto, para mostrarlos por separado: [{ nombre, monto, porConfirmar }]. */
function porConcepto(items, campo) {
    const m = new Map();
    for (const i of items) {
        for (const x of Array.isArray(i?.[campo]) ? i[campo] : []) {
            if (!(monto(x?.monto) > 0)) continue;
            const k = x.nombre || 'Otro';
            const p = m.get(k) || { nombre: k, monto: 0 };
            m.set(k, { ...p, monto: p.monto + monto(x.monto), ...(x.porConfirmar ? { porConfirmar: true } : {}) });
        }
    }
    return [...m.values()];
}

/**
 * El resumen de un pedido: { neto, impuestos, aparte, iva, total }. El IVA sale
 * de la diferencia contra el total guardado, así el cuadro siempre cierra.
 */
export function resumenDelPedido(items, totalGuardado) {
    const ls = Array.isArray(items) ? items : [];
    const neto = Math.round(ls.reduce((s, i) => s + netoDelRenglon(i), 0));
    const impuestos = porConcepto(ls, 'impuestosEnCosto');
    const aparte = porConcepto(ls, 'aparte');
    const total = monto(totalGuardado);
    const otros = [...impuestos, ...aparte].reduce((s, x) => s + x.monto, 0);
    return { neto, impuestos, aparte, iva: Math.max(0, Math.round(total - neto - otros)), total };
}

/**
 * Lo que un renglón del pedido le pasa a la compra, por unidad: el impuesto que
 * va dentro del costo y lo que se paga aparte (con su IVA, si lo lleva), y el
 * total exacto de ese renglón. Un pedido hecho a mano o de antes devuelve {}: la
 * compra se calcula como siempre.
 */
export function paraLaCompra(item) {
    const q = monto(item?.quantity);
    const imp = impuestosEnCostoDe(item);
    if (!(q > 0)) return {};
    const conIva = netoDelRenglon(item) * (1 + monto(item?.taxRate) / 100) + imp;
    const aparte = aparteDe(item) > 0 ? Math.max(0, monto(item?.total) - conIva) : 0;
    return {
        ...(imp > 0 ? { impuestoUnidad: imp / q } : {}),
        ...(aparte > 0 ? { aparteUnidad: aparte / q } : {}),
        // El total exacto de la factura: el costo por unidad está redondeado y al
        // multiplicarlo se corre unos pesos. Vale mientras no se cambie el renglón.
        // Los pedidos de antes guardaban el total redondeado por unidad: ahí no sirve.
        ...((item.desglose || item.totalExacto) && monto(item.total) > 0 ? { deFactura: { total: monto(item.total), clave: claveDelRenglon({ quantity: q, cost: item.cost, tax: item.taxRate }) } } : {}),
    };
}
/** Con esto se sabe si el renglón de la compra sigue como venía de la factura. */
const claveDelRenglon = (i) => [i?.quantity, i?.cost, i?.tax].map(monto).join('|');

/**
 * Los totales de una compra que se está cargando: { subtotal, impuestos, aparte,
 * iva, total }. Cada renglón trae `total` (cantidad × costo), `tax` y, si vino de
 * una factura, por unidad: `impuestoUnidad` (dentro del costo, sin IVA) y
 * `aparteUnidad` (se paga y no es costo).
 */
export function totalesDeCompra(renglones) {
    const r = { subtotal: 0, impuestos: 0, aparte: 0, iva: 0, total: 0 };
    for (const i of Array.isArray(renglones) ? renglones : []) {
        const q = monto(i?.quantity), total = monto(i?.total);
        const imp = Math.min(total, monto(i?.impuestoUnidad) * q);
        r.subtotal += total - imp;
        r.impuestos += imp;
        // `aparteUnidad` ya trae su IVA (ver paraLaCompra).
        const aparte = monto(i?.aparteUnidad) * q;
        r.aparte += aparte;
        r.iva += i?.deFactura && i.deFactura.clave === claveDelRenglon(i)
            ? i.deFactura.total - total - aparte
            : (total - imp) * (monto(i?.tax) / 100);
    }
    r.total = r.subtotal + r.impuestos + r.aparte + r.iva;
    return r;
}
