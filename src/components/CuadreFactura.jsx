import React from 'react';
import { AlertTriangle, BadgeCheck, Check, X } from 'lucide-react';
import { NOMBRE_CONTROL } from '../lib/cuadreFactura';

// ¿La lectura cuadra con los totales de la factura? (Facturas Fase 2b)
//
// La IA copia cada número del renglón y el sistema los suma: si la suma da
// los totales del pie, la factura está bien leída. Si no da, se dice qué total
// y qué renglón, para mirarlo en el papel antes de pasar el pedido a compra.

const problema = (r, plata) => {
    if (r.tipo === 'sin_neto') return 'no se leyó el neto del renglón';
    if (r.tipo === 'iva') return `el IVA impreso (${plata(r.impreso)}) no es el 19 % del renglón (${plata(r.esperado)})`;
    return `${plata(r.precio)} × ${r.cantidad}${r.descuento ? ` − ${r.descuento} %` : ''} da ${plata(r.esperado)}, pero el neto impreso es ${plata(r.impreso)}`;
};

const CuadreFactura = ({ cuadre, plata, titulo = true }) => {
    if (!cuadre || cuadre.estado === 'sin_datos') return null;
    const ok = cuadre.estado === 'ok';
    const malos = (cuadre.controles || []).filter((c) => !c.ok);
    // Si lo único que no da es el total a pagar, casi siempre es un cargo que
    // no es producto (depósito de envases, cuota).
    const soloTotal = malos.length === 1 && malos[0].clave === 'total' && !cuadre.renglones?.length;

    return (
        <div className={`rounded-xl p-4 border text-sm space-y-2 ${ok ? 'bg-green-500/10 border-green-500/30' : 'bg-amber-500/10 border-amber-500/30'}`}>
            {titulo && (
                <p className={`font-bold flex items-center gap-2 ${ok ? 'text-green-400' : 'text-amber-400'}`}>
                    {ok ? <BadgeCheck size={16} className="shrink-0" /> : <AlertTriangle size={16} className="shrink-0" />}
                    {ok ? 'La lectura cuadra con los totales de la factura' : 'La lectura no cuadra con los totales de la factura'}
                </p>
            )}

            {cuadre.fleteSinSumar && (
                <p className="text-[var(--color-text)]">
                    Esta factura trae flete en cada renglón ({plata(cuadre.fletes)} en total) y el costo no lo está sumando.
                    Crea un modelo para este proveedor con «Neto + flete» en Proveedores → Editar → Modelos de factura.
                </p>
            )}

            <div className="overflow-x-auto">
                <table className="w-full text-xs min-w-[320px]">
                    <thead className="text-[var(--color-text-muted)]">
                        <tr>
                            <th className="py-1 pr-2 text-left font-medium">Control</th>
                            <th className="py-1 px-2 text-right font-medium">Factura</th>
                            <th className="py-1 px-2 text-right font-medium">Leído</th>
                            <th className="py-1 pl-2 w-6" />
                        </tr>
                    </thead>
                    <tbody>
                        {(cuadre.controles || []).map((c) => (
                            <tr key={c.clave} className={c.ok ? '' : 'text-amber-300'}>
                                <td className="py-1 pr-2">{NOMBRE_CONTROL[c.clave] || c.clave}</td>
                                <td className="py-1 px-2 text-right whitespace-nowrap">{plata(c.factura)}</td>
                                <td className="py-1 px-2 text-right whitespace-nowrap">{plata(c.leido)}</td>
                                <td className="py-1 pl-2">
                                    {c.ok
                                        ? <Check size={14} className="text-green-400" aria-label="Cuadra" />
                                        : <X size={14} className="text-amber-400" aria-label="No cuadra" />}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>

            {cuadre.renglones?.length > 0 && (
                <div className="space-y-1">
                    {cuadre.renglones.map((r) => (
                        <p key={`${r.renglon}-${r.tipo}`} className="text-[var(--color-text)] break-words">
                            · Renglón {r.renglon} ({r.descripcion}): {problema(r, plata)}
                        </p>
                    ))}
                </div>
            )}

            {!ok && (
                <p className="text-xs text-[var(--color-text-muted)]">
                    {soloTotal
                        ? 'El total a pagar trae algo más que productos e impuestos (por ejemplo, depósito de envases).'
                        : 'Compara esos números con el papel antes de pasar el pedido a compra.'}
                </p>
            )}
        </div>
    );
};

export default CuadreFactura;
