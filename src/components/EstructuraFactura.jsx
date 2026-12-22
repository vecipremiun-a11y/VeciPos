import React from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { fichaDeColumna, fichaDePie, columnasDe, pieDe } from '../lib/columnasFactura';

// La estructura de la factura de un proveedor (Facturas Fase 3e).
//
// Todas sus columnas en el orden del papel, los datos generales y el resumen:
// qué trae cada uno, qué cuenta se hace con él, si va en el costo, si puede venir
// vacío y cuánto se sabe. Una columna vacía en la factura de ejemplo también
// está: otra factura del mismo proveedor puede traerla con valor.
//
// De un impuesto o un cargo, la persona puede confirmar si es parte del costo.

const ESTADO = {
    detectada: ['Detectada', 'bg-amber-500/15 text-amber-400'],
    interpretada: ['Interpretada', 'bg-[var(--glass-bg)] text-[var(--color-text-muted)]'],
    investigada: ['Investigada', 'bg-blue-500/15 text-blue-400'],
    verificada: ['Verificada', 'bg-green-500/15 text-green-400'],
    pendiente: ['Por confirmar', 'bg-amber-500/15 text-amber-400'],
};
const TONO = {
    base: 'text-[var(--color-primary)]', suma: 'text-green-400', duda: 'text-amber-400', credito: 'text-blue-400', dato: 'text-[var(--color-text-muted)]',
};
const fecha = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit', year: 'numeric' });
};

const Grupo = ({ titulo, nota, children }) => (
    <div className="space-y-1.5">
        <p className="text-xs font-bold text-[var(--color-text)]">{titulo}{nota && <span className="font-normal text-[var(--color-text-muted)]"> · {nota}</span>}</p>
        <div className="rounded-lg border border-[var(--glass-border)] divide-y divide-[var(--glass-border)]">{children}</div>
    </div>
);

const Costo = ({ valor, onCambiar, ocupado, etiqueta }) => (
    <span className="inline-flex items-center gap-1.5">
        <select
            value={valor}
            onChange={(e) => onCambiar(e.target.value)}
            disabled={ocupado}
            className="glass-input min-h-9 text-xs py-1 pr-7"
            aria-label={`¿${etiqueta} es parte del costo?`}
        >
            <option value="si">Es parte del costo</option>
            <option value="no">No es costo</option>
            <option value="depende">Por confirmar</option>
        </select>
        {ocupado && <Loader2 size={12} className="animate-spin text-[var(--color-text-muted)]" />}
    </span>
);

/** `onCosto(encabezado, enCosto, resumen)`: guarda si es costo. Sin ella, solo se mira. */
const EstructuraFactura = ({ aprendizaje, columnasTexto = '', onCosto = null, ocupado = null }) => {
    const columnas = columnasDe(aprendizaje, columnasTexto);
    const pie = pieDe(aprendizaje);
    const encabezado = aprendizaje?.encabezado || [];
    const cambios = [...(aprendizaje?.cambios || [])].reverse();
    if (!columnas.length) return null;
    // Un impuesto que solo viene en el resumen se confirma ahí; con columna propia, en su columna.
    const enElPie = columnas.some((c) => c.campo === 'adicional') ? [] : (aprendizaje?.impuestos || []).filter((i) => !i.esIva);
    const delPie = (x) => (x.clave === 'adicional' && !x.vacio
        ? enElPie.find((i) => String(i.etiquetaTotal || '').trim().toLowerCase() === x.etiqueta.toLowerCase()) || (enElPie.length === 1 ? enElPie[0] : null) : null);

    return (
        <div className="space-y-3">
            <Grupo titulo="Por producto" nota={`${columnas.length} columnas, en el orden de la factura`}>
                {columnas.map((c, i) => {
                    const f = fichaDeColumna(c);
                    const [estado, color] = ESTADO[c.estado] || ESTADO.interpretada;
                    return (
                        <div key={`${c.encabezado}-${i}`} className="p-2.5 text-xs grid gap-1 sm:grid-cols-[1.25rem_9rem_minmax(0,1fr)_11rem] sm:gap-3 sm:items-start">
                            <span className="hidden sm:block text-[var(--color-text-muted)] tabular-nums">{i + 1}</span>
                            <div className="min-w-0">
                                <p className="font-bold text-sm text-[var(--color-text)] break-words"><span className="sm:hidden text-[var(--color-text-muted)] font-normal">{i + 1}. </span>{c.encabezado}</p>
                                <p className="text-[var(--color-text-muted)]">{f.tipo} · {f.naturaleza}</p>
                            </div>
                            <div className="min-w-0 space-y-0.5">
                                <p className="text-[var(--color-text)] break-words">{c.nombre || c.contiene || f.operacion}</p>
                                <p className="text-[var(--color-text-muted)] break-words">{c.explicacion || f.operacion}</p>
                                <p className="text-[var(--color-text-muted)]">
                                    {f.puedeVacia ? 'Puede venir vacía' : 'Siempre trae valor'}
                                    {c.vacia ? ' · Sin valor en las facturas vistas' : ''}
                                    {c.evidencia?.factura && !c.vacia ? ` · Vista en la factura ${c.evidencia.factura}` : ''}
                                </p>
                            </div>
                            <div className="flex sm:flex-col items-center sm:items-end gap-1.5 flex-wrap">
                                <span className={`px-2 py-0.5 rounded-full whitespace-nowrap ${color}`}>{estado}</span>
                                {onCosto && f.editable
                                    ? <Costo valor={c.enCosto} etiqueta={c.encabezado} ocupado={ocupado === c.encabezado} onCambiar={(v) => onCosto(c.encabezado, v, false)} />
                                    : <span className={`sm:text-right break-words ${TONO[f.efecto.tono]}`}>{f.efecto.texto}</span>}
                            </div>
                        </div>
                    );
                })}
            </Grupo>

            {pie.length > 0 && (
                <Grupo titulo="Resumen de la factura" nota="los recuadros del final">
                    {pie.map((x, i) => {
                        const f = fichaDePie(x);
                        const imp = delPie(x);
                        return (
                            <div key={`${x.etiqueta}-${i}`} className="p-2.5 text-xs flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
                                <div className="min-w-0 flex-1 basis-48">
                                    <p className="font-bold text-[var(--color-text)] break-words">{x.etiqueta}</p>
                                    <p className="text-[var(--color-text-muted)] break-words">{f.naturaleza} · {x.explicacion || f.operacion}</p>
                                </div>
                                {onCosto && imp
                                    ? <Costo valor={{ no: 'si', si: 'no' }[imp.recuperable] || 'depende'} etiqueta={x.etiqueta} ocupado={ocupado === x.etiqueta} onCambiar={(v) => onCosto(x.etiqueta, v, true)} />
                                    : x.vacio && <span className="text-[var(--color-text-muted)]">Sin monto en las facturas vistas</span>}
                            </div>
                        );
                    })}
                </Grupo>
            )}

            {encabezado.length > 0 && (
                <Grupo titulo="Datos del documento">
                    {encabezado.map((x, i) => (
                        <p key={i} className="p-2.5 text-xs text-[var(--color-text)] break-words"><strong>{x.etiqueta}</strong>{x.contiene ? `: ${x.contiene}` : ''}</p>
                    ))}
                </Grupo>
            )}

            {cambios.length > 0 && (
                <details className="group text-xs">
                    <summary className="min-h-9 cursor-pointer list-none [&::-webkit-details-marker]:hidden flex items-center gap-1.5 text-[var(--color-text-muted)]">
                        Historial de la estructura · versión {aprendizaje.versionEstructura || 1}
                        <ChevronDown size={14} className="transition-transform group-open:rotate-180" />
                    </summary>
                    <ul className="mt-1 space-y-1">
                        {cambios.map((c, i) => (
                            <li key={i} className="text-[var(--color-text)] break-words">
                                <span className="text-[var(--color-text-muted)]">v{c.version} · {fecha(c.fecha)} · </span>{c.texto}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
};

export default EstructuraFactura;
