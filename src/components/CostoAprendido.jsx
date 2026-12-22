import React from 'react';
import { AlertTriangle, BadgeCheck, Info } from 'lucide-react';

// El costo armado con lo que el modelo aprendió con Luna (Facturas Fase 3b).
//
// Al cargar una factura con un modelo aprendido, cada producto lleva su
// impuesto con su propia tasa (Inca Kola 18 %, Coca Cola Zero 10 %) y el
// reparto se compara con el total impreso. Lo que no cierra —un producto que no
// estaba en la factura de ejemplo, un impuesto que el modelo no conoce, un
// reparto que no da— se muestra como duda: hay que revisarlo antes de pasar el
// pedido a compra, porque cambia el costo.

const pct = (t) => `${String(t).replace('.', ',')} %`;

const CostoAprendido = ({ info, plata }) => {
    if (!info) return null;
    const impuestos = info.impuestos || [];
    const avisos = info.avisos || [];
    const enFicha = info.enFicha || [];
    // La misma duda puede tocar varios productos: va una vez, con todos ellos.
    const porTexto = new Map();
    for (const d of info.dudas || []) {
        if (!porTexto.has(d.texto)) porTexto.set(d.texto, []);
        if (d.descripcion) porTexto.get(d.texto).push(d.descripcion);
    }
    const dudas = [...porTexto];
    const productosConDuda = new Set((info.dudas || []).filter((d) => d.renglon).map((d) => d.renglon)).size;
    if (!impuestos.length && !dudas.length && !avisos.length && !enFicha.length) return null;

    return (
        <div className="space-y-3">
            {impuestos.map((i) => (
                <p key={(i.claves || []).join('+')} className={`flex items-start gap-1.5 text-xs ${i.ok ? 'text-green-400' : 'text-amber-400'}`}>
                    {i.ok ? <BadgeCheck size={14} className="shrink-0 mt-0.5" /> : <AlertTriangle size={14} className="shrink-0 mt-0.5" />}
                    <span className="break-words">
                        {i.nombre}{i.metodo === 'impreso' ? ', impreso en el renglón de cada producto' : ' repartido por producto con lo aprendido'}
                        {i.tasas?.length > 0 && !i.nombre.includes('%') && ` (${i.tasas.map(pct).join(' y ')})`}: {plata(i.repartido)}
                        {i.impreso == null
                            ? ' · la factura no muestra el total'
                            : i.ok ? ` · igual al total impreso` : ` · la factura dice ${plata(i.impreso)}`}
                    </span>
                </p>
            ))}

            {dudas.length > 0 && (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 text-sm space-y-2">
                    <p className="font-bold text-amber-400 flex items-start gap-2">
                        <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                        {productosConDuda > 1
                            ? `${productosConDuda} productos con el costo en duda`
                            : productosConDuda === 1 ? 'Un producto con el costo en duda' : 'El costo de esta factura está en duda'}
                    </p>
                    {dudas.map(([texto, productos]) => (
                        <div key={texto} className="text-[var(--color-text)] break-words">
                            <p>· {texto}</p>
                            {productos.length > 1 && (
                                <p className="text-xs text-[var(--color-text-muted)] pl-3">{productos.join(' · ')}</p>
                            )}
                        </div>
                    ))}
                    <p className="text-xs text-[var(--color-text-muted)]">
                        Revísalo con la factura en la mano. Al pasar el pedido a compra se pide confirmar que lo revisaste.
                    </p>
                </div>
            )}

            {(avisos.length > 0 || enFicha.length > 0) && (
                <div className="flex gap-3 p-3 rounded-xl bg-blue-500/10 border border-blue-500/30 text-sm">
                    <Info size={16} className="text-blue-400 shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1">
                        {avisos.map((t) => <p key={t} className="text-[var(--color-text)] break-words">{t}</p>)}
                        {enFicha.map((f) => (
                            <p key={f.producto} className="text-[var(--color-text)] break-words">
                                {f.producto}: su ficha ya suma sus impuestos en «Otros impuestos», así que los {plata(f.impuesto)} de
                                la factura no se sumaron al costo, para no contarlos dos veces.
                            </p>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
};

/** Bajo el nombre del producto: el impuesto que entró a su costo y si quedó con duda. */
export const ImpuestosDelItem = ({ item, plata }) => (
    <>
        {(item?.impuestos || []).map((x) => (
            <p key={`${x.nombre}-${x.tasa}`} className="text-xs text-[var(--color-text-muted)] break-words">
                incluye {x.nombre}{x.tasa != null && !x.nombre.includes('%') ? ` ${pct(x.tasa)}` : ''} ({plata(x.monto)}){x.deducida ? ' · tasa deducida' : ''}
            </p>
        ))}
        {item?.dudaCosto && <p className="text-xs text-amber-400">Costo en duda: revísalo</p>}
    </>
);

export default CostoAprendido;
