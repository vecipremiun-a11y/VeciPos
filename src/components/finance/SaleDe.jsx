// «Sale de» (Fondos, Fase 2 — Kevin, 7-dic-2026): de qué cuenta de Fondos sale un
// pago que no es un gasto: una factura de proveedor, una compra al contado o su
// abono inicial, un adelanto de sueldo. Y, en la caja, a qué cuenta va un retiro o
// de cuál viene un ingreso.
//
// Si la empresa ya cuadró sus fondos, hay que elegir (así todo cuadra). Si usa
// fondos pero todavía no cuadró, por defecto queda «Fuera de los fondos», como
// antes. Si no usa fondos, no se muestra nada.
//
// Las cuentas se filtran por el medio de pago (en efectivo no salen los bancos) y
// cada una muestra su saldo; la que no alcanza para el monto no se puede elegir.
// Las reglas y el valor que va al servidor: src/lib/saleDe.js.

import React, { useEffect } from 'react';
import { useStore } from '../../store/useStore';
import { formatCurrency } from '../../utils/formatCurrency';
import { revisarSaleDe } from '../../lib/saleDe';

/**
 * El selector de un pago.
 *   metodo:      el medio de pago elegido (filtra las cuentas); sin él, todas.
 *   monto:       lo que se paga (apaga las cuentas que no alcanzan); 0 = no revisa.
 *   conCaja:     ofrece «De mi caja abierta» (si quien paga tiene una).
 *   textoFuera:  cómo se lee la opción que no toca los fondos.
 *   placeholder: lo que se ve mientras no se elige (cuando es obligatorio).
 */
export default function SaleDe({
    opciones, value, onChange, metodo = null, monto = 0, conCaja = true, label = 'Sale de', className = '', selectClassName = '', labelClassName = '',
    textoFuera = 'Fuera de los fondos', placeholder = 'Elige de dónde sale la plata',
}) {
    const currency = useStore((s) => s.currentCurrency);
    const { lista, falta } = revisarSaleDe(opciones, value, { metodo, monto, conCaja, textoFuera });
    const fueraDeLista = Boolean(value) && lista.length > 0 && !lista.some((o) => o.valor === value);

    // Cambió el medio de pago y lo elegido ya no corresponde (un banco al pasar a
    // efectivo): se vuelve a elegir.
    useEffect(() => {
        if (fueraDeLista && opciones && !opciones.cargando) onChange(opciones.porDefecto);
    }, [fueraDeLista, opciones, onChange]);

    if (!opciones || opciones.cargando || !opciones.visible) return null;
    return (
        <label className={`block ${className}`}>
            <span className={labelClassName || 'text-sm text-[var(--color-text-muted)]'}>{label}</span>
            <select
                data-prueba="sale-de"
                value={fueraDeLista ? '' : value}
                onChange={(e) => onChange(e.target.value)}
                className={selectClassName || 'w-full mt-1 bg-[var(--color-surface)] border border-[var(--glass-border)] rounded-lg px-4 py-3 text-[var(--color-text)]'}
            >
                {(opciones.requerido || fueraDeLista) && <option value="" disabled>{placeholder}</option>}
                {lista.map((o) => (
                    <option key={o.valor} value={o.valor} disabled={!o.alcanza && o.valor !== value}>
                        {`${o.texto}${o.saldo !== null ? ` · ${formatCurrency(o.saldo, currency)}` : ''}${!o.alcanza ? ' · no alcanza' : ''}`}
                    </option>
                ))}
            </select>
            {falta && <span data-prueba="sale-de-falta" className="block mt-1 text-xs text-red-400">{falta}</span>}
        </label>
    );
}
