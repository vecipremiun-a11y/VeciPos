// Cajas de compra: cuántas unidades trae el bulto en que se le compra cada
// producto al proveedor (Coca Cola 1Lt viene de a 10, Sprite 1.5Lt de a 6).
//
// Por qué existe: Kevin (13-dic-2026) pidió que el sistema lo sepa, porque el
// pedido sale en unidades y al proveedor se le pide en cajas. Escribirlo a mano
// en 4.000 productos no es opción, pero las compras ya lo dicen: si la Coca Cola
// de 1 litro siempre entra de a 30, 20 o 40, la caja es de 10.
//
// La deducción es una SUGERENCIA. Se guarda solo cuando una persona la confirma:
// "siempre compro 24" no distingue una caja de 24 de dos cajas de 12, y eso
// solo lo sabe quien compra.

/** Cómo se llama el bulto. El primero es el que se ofrece si no se eligió otro. */
export const EMPAQUES = ['Caja', 'Display', 'Pack', 'Fardo', 'Bandeja', 'Bolsa', 'Saco'];

/** La caja más grande que se intenta deducir. Los huevos vienen en cajas de 180. */
const MAYOR_CAJA = 240;
/** Compras que hacen falta para sugerir algo. Con dos, cualquier número calza. */
const MIN_COMPRAS = 3;
/** Se mira lo último: si el proveedor cambió de caja, manda lo reciente. */
const ULTIMAS = 20;
/** Parte de las compras que tiene que ser múltiplo de la caja (tolera un error de tipeo). */
const COBERTURA = 0.85;
/**
 * Cuánto menos puede cubrir una caja más grande que la que mejor calza. Sin
 * esto, ocho compras de 30, 30, 20, 30… daban caja de 30 (7 de 8 = 88%) y la
 * de 20 —dos cajas de 10, una compra de verdad— quedaba como error de tipeo.
 * Con 20 compras, una sola fuera de lugar (5%) sí se tolera.
 */
const TOLERANCIA = 0.05;

const entero = (x) => Number.isFinite(x) && x > 0 && Math.abs(x - Math.round(x)) < 1e-6;
const mcd = (a, b) => (b ? mcd(b, a % b) : a);

/**
 * Deduce la caja a partir de las cantidades compradas, de la más nueva a la más vieja.
 *
 * Devuelve null si no hay datos suficientes o si las compras no muestran un
 * bulto (se compra de a una, o en cantidades sueltas). Si no:
 *   unidades   la caja sugerida
 *   compras    cuántas compras se miraron
 *   cubre      porcentaje de esas compras que son cajas completas
 *   segura     true si hay dos cantidades distintas que la fijan (30 y 20 → 10);
 *              false si siempre se compró lo mismo (24, 24, 24 puede ser una
 *              caja de 24 o dos de 12)
 *   ultimas    las últimas cantidades, para mostrarlas como prueba
 */
export function deducirCaja(cantidades) {
    const v = (cantidades || []).map(Number).filter(entero).map(Math.round).slice(0, ULTIMAS);
    if (v.length < MIN_COMPRAS) return null;
    const cuenta = (d) => v.filter((x) => x % d === 0).length;
    let mejor = 0;
    for (let d = 2; d <= MAYOR_CAJA; d++) mejor = Math.max(mejor, cuenta(d));
    // La caja más grande que cubre casi tanto como la que mejor calza.
    const piso = Math.max(COBERTURA * v.length, mejor - TOLERANCIA * v.length) - 1e-9;
    for (let d = MAYOR_CAJA; d >= 2; d--) {
        if (cuenta(d) < piso) continue;
        const multiplos = v.filter((x) => x % d === 0);
        const distintas = [...new Set(multiplos)];
        return {
            unidades: d,
            compras: v.length,
            cubre: Math.round((multiplos.length / v.length) * 100),
            segura: distintas.length >= 2 && distintas.reduce(mcd) === d,
            ultimas: v.slice(0, 8),
        };
    }
    return null;
}
