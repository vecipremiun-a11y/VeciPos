// Cuentas de la lista de un traspaso (pantalla Inventario → Traspasos).
//
// Aparte de la pantalla para poder probarlas sin levantarla: son cantidades que
// se descuentan del stock, y un redondeo mal hecho termina en el inventario.
// Ver scripts/optim/test-traspaso-lista.mjs.

import { aCantidad, esFraccionable } from './unidades.js';

const r3 = (x) => Math.round(Number(x) * 1000) / 1000;

/** La caja elegida en un renglón (o null si va por unidad). */
export const cajaDe = (item) => (item?.cajaId != null ? (item.cajas || []).find((c) => c.id === item.cajaId) || null : null);

/** Unidades del producto que lleva el renglón: 2 cajas de 12 = 24. NaN si lo escrito no sirve. */
export function unidadesDe(item) {
    const n = aCantidad(item?.cantidad);
    if (!Number.isFinite(n)) return NaN;
    const caja = cajaDe(item);
    return r3(caja ? n * caja.unidades : n);
}

/** Qué tiene de malo un renglón, en palabras, o null si está bien. */
export function problemaDe(item) {
    const n = aCantidad(item?.cantidad);
    if (!Number.isFinite(n) || n <= 0) return 'Falta la cantidad';
    if (cajaDe(item) && !Number.isInteger(n)) return 'Las cajas van en números enteros';
    if (!cajaDe(item) && !esFraccionable(item?.unit) && !Number.isInteger(n)) return 'Va por unidad: sin decimales';
    return null;
}

/** Cuánto queda en esta sucursal después de mandar el renglón. */
export const quedaDe = (item) => r3(Number(item?.stock || 0) - (unidadesDe(item) || 0));

/** Productos, unidades y valor al costo de toda la lista (un renglón con un problema no suma). */
export function totales(items = []) {
    let unidades = 0;
    let costo = 0;
    for (const it of items) {
        if (problemaDe(it)) continue;
        const u = unidadesDe(it);
        unidades += u;
        costo += u * (Number(it.cost) || 0);
    }
    return { productos: items.length, unidades: r3(unidades), costo: Math.round(costo) };
}

/** Lo que se le manda al servidor: la cantidad en cajas si el renglón va en cajas. */
export const paraEnviar = (items = []) => items.map((it) => ({
    productId: it.productId,
    cantidad: aCantidad(it.cantidad),
    presentacionId: it.cajaId ?? null,
}));

/**
 * Agrega un producto a la lista, o le suma a su renglón si ya estaba con la
 * misma forma (por unidad o en la misma caja). Escanear dos veces el mismo
 * código suma, no repite el renglón.
 */
export function agregar(items, producto, { cajaId = null, cantidad = 1 } = {}) {
    const i = items.findIndex((x) => x.productId === producto.id && (x.cajaId ?? null) === (cajaId ?? null));
    if (i >= 0) {
        const actual = aCantidad(items[i].cantidad);
        const nueva = r3((Number.isFinite(actual) ? actual : 0) + cantidad);
        return items.map((x, k) => (k === i ? { ...x, cantidad: String(nueva) } : x));
    }
    return [...items, {
        productId: producto.id,
        name: producto.name,
        sku: producto.sku || '',
        unit: producto.unit || 'Und',
        cost: Number(producto.cost) || 0,
        stock: Number(producto.stock) || 0,
        cajas: producto.cajas || [],
        cajaId,
        cantidad: String(cantidad),
    }];
}

/** El estado del traspaso tal como lo lee una persona, con su color. */
export function estadoDe(t) {
    if (t?.status === 'cancelled') return { texto: 'Anulado', color: 'gris' };
    if (t?.status === 'received') return Number(t.has_differences) ? { texto: 'Recibido con diferencias', color: 'ambar' } : { texto: 'Recibido', color: 'verde' };
    if (!t?.dest_company_id) return { texto: 'Despachado', color: 'azul' };
    return { texto: 'En camino', color: 'azul' };
}

/** «12», «2,5 kg», «2 cajas (24)» para mostrar una cantidad. */
export function textoCantidad(n, unit, caja = null) {
    const num = Number(n);
    const base = Number.isFinite(num) ? num.toLocaleString('es-CL', { maximumFractionDigits: 3 }) : '—';
    if (caja?.cantidad) return `${caja.cantidad} × ${caja.nombre} (${base})`;
    return esFraccionable(unit) ? `${base} ${String(unit).toLowerCase()}` : base;
}
