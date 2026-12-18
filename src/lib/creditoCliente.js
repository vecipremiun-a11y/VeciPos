// El cupo de crédito (fiado) de un cliente: cuánto le queda y si una venta cabe.
//
// Kevin, 18-dic-2026: un cliente con límite de $50.000 que ya debe $49.000
// pudo anotar $2.500. La caja tiene que decir «Saldo de crédito disponible:
// $1.000» y no dejar anotar más que eso (con la empresa en «Bloquear»). Y el
// aviso de que se acerca al tope va recién cuando le quedan $5.000 o menos,
// no desde la primera venta.
//
// Lo usan la ventana de cobro y el servidor, para que digan lo mismo. Es puro:
// sin base ni red.

/** Desde cuánto saldo se le avisa a la caja que el cliente se acerca a su tope. */
export const AVISO_CREDITO = 5000;

const pesosCL = (n) => '$' + new Intl.NumberFormat('es-CL', { maximumFractionDigits: 0 }).format(Math.round(Number(n) || 0));

/**
 * El cupo del cliente frente a una venta a crédito.
 *
 * `limite`: el límite de crédito del cliente (0 o nada = sin límite).
 * `deuda`: lo que debe hoy, ya descontados sus abonos.
 * `monto`: la venta que se quiere anotar.
 *
 * Devuelve null si el cliente no tiene límite. Si no: { limite, deuda,
 * disponible (lo que le queda antes de esta venta), alcanza, exceso (lo que se
 * pasaría), quedaria (lo que le quedaría después), aviso (le quedarían
 * AVISO_CREDITO o menos) }. Todo en pesos enteros: el CLP no tiene centavos, y
 * una venta por peso no tiene que pasarse del tope por una fracción.
 */
export function cupoCredito({ limite, deuda, monto }) {
    const tope = Math.round(Number(limite) || 0);
    if (!(tope > 0)) return null;
    const debe = Math.max(0, Math.round(Number(deuda) || 0));
    const venta = Math.max(0, Math.round(Number(monto) || 0));
    const disponible = Math.max(0, tope - debe);
    const alcanza = venta <= disponible;
    const quedaria = alcanza ? disponible - venta : 0;
    return {
        limite: tope,
        deuda: debe,
        disponible,
        alcanza,
        exceso: alcanza ? 0 : venta - disponible,
        quedaria,
        aviso: alcanza && quedaria <= AVISO_CREDITO,
    };
}

/** Lo que se le dice a la caja cuando la venta no cabe en el cupo. */
export function textoSinCupo(c, monto) {
    if (!c) return '';
    return `Saldo de crédito disponible: ${pesosCL(c.disponible)}. Esta venta es de ${pesosCL(monto)} y supera el límite de crédito de ${pesosCL(c.limite)} (debe ${pesosCL(c.deuda)}).`;
}

/** El aviso cuando la venta cabe pero el cliente queda cerca de su tope. */
export function textoCercaDelTope(c) {
    if (!c?.aviso) return '';
    return c.quedaria === 0
        ? `Con esta venta llega justo a su límite de crédito de ${pesosCL(c.limite)}.`
        : `Después de esta venta le quedan ${pesosCL(c.quedaria)} de crédito (límite ${pesosCL(c.limite)}).`;
}
