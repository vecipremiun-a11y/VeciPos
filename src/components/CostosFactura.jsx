import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { porQueCuesta } from '../lib/costoFactura';

// El costo real de cada producto de una factura (Facturas Fase 3a), con la
// cuenta de cada renglón a la vista: tocando el producto se abre el detalle,
// paso a paso, y la frase «cuesta esto porque…».
//
// Fase 3c: el costo de compra primero (con lo que se pagó, también un impuesto
// que no se sabe si la empresa recupera); el de si se recupera, en la nota.
//
// `calculo`: lo que devuelve calcularCostos (src/lib/costoFactura.js).
// En el celular la tabla se desplaza a lo ancho; el detalle ocupa todo el ancho.

const CostosFactura = ({ calculo, plata }) => {
    const [abierto, setAbierto] = useState(null);
    const filas = calculo?.filas || [];
    if (!filas.length) return null;
    const t = calculo.totales;
    const impuestosCosto = (f) => f.impuestos.filter((x) => x.recuperable !== 'si').reduce((s, x) => s + x.monto, 0);
    const conDescuento = filas.some((f) => f.descuento);
    const conCargos = filas.some((f) => f.cargos.length);

    return (
        <div className="space-y-2">
            <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
                <table className="w-full text-xs min-w-[720px]">
                    <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                        <tr>
                            <th className="p-2 text-left font-medium">Producto</th>
                            <th className="p-2 text-right font-medium">Cant.</th>
                            <th className="p-2 text-right font-medium">Precio original</th>
                            {conDescuento && <th className="p-2 text-right font-medium">Descuento</th>}
                            <th className="p-2 text-right font-medium">Neto</th>
                            {conCargos && <th className="p-2 text-right font-medium">Cargos</th>}
                            <th className="p-2 text-right font-medium">Impuestos</th>
                            <th className="p-2 text-right font-medium">Costo de compra</th>
                            <th className="p-2 text-right font-medium">Unidades</th>
                            <th className="p-2 text-right font-medium">Costo unitario</th>
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-border)]">
                        {filas.map((f) => {
                            const abiertoAca = abierto === f.renglon;
                            const cargos = f.cargos.filter((c) => c.esCosto).reduce((s, c) => s + c.monto, 0);
                            const imp = impuestosCosto(f);
                            return (
                                <React.Fragment key={f.renglon}>
                                    <tr
                                        className="cursor-pointer hover:bg-[var(--glass-bg)]"
                                        onClick={() => setAbierto(abiertoAca ? null : f.renglon)}
                                    >
                                        <td className="p-2">
                                            <span className="flex items-start gap-1">
                                                {abiertoAca
                                                    ? <ChevronDown size={14} className="shrink-0 mt-0.5 text-[var(--color-primary)]" />
                                                    : <ChevronRight size={14} className="shrink-0 mt-0.5 text-[var(--color-text-muted)]" />}
                                                <span className="break-words">{f.descripcion}</span>
                                            </span>
                                        </td>
                                        <td className="p-2 text-right whitespace-nowrap">
                                            {f.cantidad}{f.sueltas ? ` + ${f.sueltas}` : ''}{f.medida && ['kg', 'g', 'litro', 'metro'].includes(f.medida) ? ` ${f.medida}` : ''}
                                        </td>
                                        <td className="p-2 text-right whitespace-nowrap">{f.lista != null ? plata(f.lista) : '—'}</td>
                                        {conDescuento && <td className="p-2 text-right whitespace-nowrap">{f.descuento ? `−${plata(f.descuento)}` : '—'}</td>}
                                        <td className="p-2 text-right whitespace-nowrap">{f.neto != null ? plata(f.neto) : '—'}</td>
                                        {conCargos && <td className="p-2 text-right whitespace-nowrap">{cargos ? plata(cargos) : '—'}</td>}
                                        <td className="p-2 text-right whitespace-nowrap">
                                            {imp ? plata(imp) : '—'}
                                            {f.pendientes > 0 && <span className="block text-amber-400">{plata(f.pendientes)} sin saber si se recupera</span>}
                                        </td>
                                        <td className="p-2 text-right whitespace-nowrap font-medium">{(f.costoCompra ?? f.costo) != null ? plata(f.costoCompra ?? f.costo) : '—'}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{f.unidades ?? '—'}</td>
                                        <td className="p-2 text-right whitespace-nowrap font-bold">
                                            {(f.costoUnidadCompra ?? f.costoUnidad) != null ? plata(f.costoUnidadCompra ?? f.costoUnidad) : '—'}
                                        </td>
                                    </tr>
                                    {abiertoAca && (
                                        <tr className="bg-[var(--glass-bg)]">
                                            <td colSpan="10" className="p-3">
                                                <ol className="space-y-1 list-decimal list-inside text-[var(--color-text)]">
                                                    {f.pasos.map((p, i) => <li key={i} className="break-words">{p}</li>)}
                                                </ol>
                                                <p className="mt-2 text-[var(--color-text)] font-medium break-words">{porQueCuesta(f)}</p>
                                            </td>
                                        </tr>
                                    )}
                                </React.Fragment>
                            );
                        })}
                    </tbody>
                    <tfoot className="bg-[var(--glass-bg)]">
                        <tr>
                            <td className="p-2 font-bold" colSpan={4 + (conDescuento ? 1 : 0) + (conCargos ? 1 : 0)}>
                                Costo de compra de la factura
                            </td>
                            <td className="p-2 text-right font-bold whitespace-nowrap" colSpan="2">{plata(t.costoCompra ?? t.costo)}</td>
                            <td colSpan="2" />
                        </tr>
                    </tfoot>
                </table>
            </div>
            <p className="text-xs text-[var(--color-text-muted)]">
                Toca un producto para ver la cuenta completa.
                {t.recuperables > 0 && ` No suman al costo ${plata(t.recuperables)} de impuestos que se recuperan como crédito.`}
                {t.pendientes > 0 && ` Incluye ${plata(t.pendientes)} de impuestos que no sé si tu empresa recupera: si los recupera, el costo baja a ${plata(t.costo)}.`}
            </p>
        </div>
    );
};

export default CostosFactura;
