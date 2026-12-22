import React, { useMemo } from 'react';
import { Sparkles } from 'lucide-react';
import { efectoDe } from '../lib/columnasFactura';

// La factura tal como está en el papel (Facturas Fase 3e).
//
// Kevin, 21-dic-2026: «que se arme la factura con cada número en su columna,
// porque ahora todas traen costo, cantidad y total. La de Coca Cola trae nueve
// columnas; si otra solo tiene cinco, entonces esas». Cada proveedor con las
// suyas, en su orden, y las que hoy van vacías también: se ven, no desaparecen.
//
// Con `items` (los productos del pedido) agrega al final a qué producto fue cada
// renglón, cuántas unidades y a qué costo: se revisa con el papel en la mano.

const NUMERICAS = new Set(['cantidad', 'precio', 'descuento_pct', 'descuento_monto', 'neto', 'flete', 'iva', 'adicional', 'cargo', 'total_con_impuestos']);
const TONO = {
    base: 'text-[var(--color-primary)]',
    suma: 'text-green-400',
    duda: 'text-amber-400',
    credito: 'text-blue-400',
    dato: 'text-[var(--color-text-muted)]',
};
/** Corto, para el encabezado de la tabla. */
const CORTO = { base: 'Base del costo', suma: 'Se suma al costo', credito: 'Crédito, no es costo', duda: 'Por confirmar' };
const vacia = (t) => { const s = String(t ?? '').trim(); return s === '' || s === '-'; };

const FacturaReconstruida = ({ factura, items = null, sinEmparejar = [], plata, conFuncion = true }) => {
    const columnas = factura?.columnas || [];
    const filas = factura?.filas || [];
    const conDatos = useMemo(() => (factura?.columnas || []).map((_, k) => (factura?.filas || []).some((f) => !vacia(f.celdas?.[k]))), [factura]);
    const porRenglon = useMemo(() => new Map((items || []).filter((i) => Number(i.renglon) > 0).map((i) => [Number(i.renglon), i])), [items]);
    const afuera = useMemo(() => new Map((sinEmparejar || []).map((s) => [Number(s.renglon), s])), [sinEmparejar]);
    if (!columnas.length || !filas.length) return null;
    // Lo que se destaca: una columna que no estaba en el modelo o que hasta hoy venía vacía.
    const nueva = (c, k) => conDatos[k] && (c.nueva || c.eraVacia);
    const pie = factura.pie || [];

    return (
        <div className="space-y-3">
            {columnas.length > 4 && <p className="sm:hidden text-xs text-[var(--color-text-muted)]">Desliza la tabla hacia el lado para ver todas las columnas.</p>}
            <div className="overflow-x-auto rounded-xl border border-[var(--glass-border)]">
                <table className="w-full text-xs" style={{ minWidth: `${Math.max(420, columnas.length * 78 + (items ? 220 : 60))}px` }}>
                    <thead className="bg-[var(--glass-bg)] align-bottom">
                        <tr>
                            {columnas.map((c, k) => {
                                const e = efectoDe(c);
                                return (
                                    <th key={k} className={`p-2 font-medium ${NUMERICAS.has(c.campo) ? 'text-right' : 'text-left'} ${nueva(c, k) ? 'bg-violet-500/15' : ''}`}>
                                        {nueva(c, k) && (
                                            <span className="inline-flex items-center gap-1 text-[10px] text-violet-300 font-bold"><Sparkles size={10} />Nuevo valor</span>
                                        )}
                                        <span className="block text-[var(--color-text)]">{c.encabezado}</span>
                                        {!conDatos[k]
                                            ? <span className="block text-[10px] font-normal text-[var(--color-text-muted)]">Sin valor en esta factura</span>
                                            : conFuncion && e.tono !== 'dato' && <span className={`block text-[10px] font-normal ${TONO[e.tono]}`}>{CORTO[e.tono]}</span>}
                                    </th>
                                );
                            })}
                            {items && <th className="p-2 text-left font-medium border-l border-[var(--glass-border)] text-[var(--color-text)]">En tu inventario</th>}
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-border)]">
                        {filas.map((f) => {
                            const it = porRenglon.get(Number(f.renglon));
                            const s = afuera.get(Number(f.renglon));
                            return (
                                <tr key={f.renglon} className="align-top">
                                    {columnas.map((c, k) => {
                                        const t = f.celdas?.[k];
                                        return (
                                            <td
                                                key={k}
                                                className={`p-2 ${NUMERICAS.has(c.campo) ? 'text-right tabular-nums whitespace-nowrap' : c.campo === 'descripcion' ? 'min-w-[150px] break-words' : 'break-words'} ${vacia(t) ? 'text-[var(--color-text-muted)]' : 'text-[var(--color-text)]'} ${nueva(c, k) && !vacia(t) ? 'bg-violet-500/15 font-bold' : ''}`}
                                            >
                                                {vacia(t) ? '—' : t}
                                            </td>
                                        );
                                    })}
                                    {items && (
                                        <td className="p-2 border-l border-[var(--glass-border)] min-w-[170px]">
                                            {it ? (
                                                <>
                                                    <p className="font-medium text-[var(--color-text)] break-words">{it.producto || it.name}</p>
                                                    <p className="text-[var(--color-text-muted)] whitespace-nowrap">
                                                        {it.cantidad ?? it.quantity} × <strong className="text-[var(--color-text)]">{plata(it.costo ?? it.cost)}</strong>
                                                    </p>
                                                </>
                                            ) : (
                                                <span className="text-amber-400">{s ? 'Falta elegir el producto' : 'No está en el pedido'}</span>
                                            )}
                                        </td>
                                    )}
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>

            {pie.length > 0 && (
                <div className="rounded-xl border border-[var(--glass-border)] p-3 sm:ml-auto sm:max-w-sm">
                    <dl className="text-xs space-y-1">
                        {pie.map((x, k) => (
                            <div key={k} className={`flex justify-between gap-4 ${x.clave === 'total' ? 'font-bold text-sm border-t border-[var(--glass-border)] pt-1' : ''}`}>
                                <dt className={`min-w-0 break-words ${vacia(x.texto) ? 'text-[var(--color-text-muted)]' : 'text-[var(--color-text)]'}`}>
                                    {x.etiqueta}
                                    {x.clave === 'base' && !vacia(x.texto) && <span className="block text-[10px] font-normal text-[var(--color-text-muted)]">Base del impuesto, no es un cobro</span>}
                                </dt>
                                <dd className={`tabular-nums whitespace-nowrap ${vacia(x.texto) ? 'text-[var(--color-text-muted)]' : 'text-[var(--color-text)]'}`}>{vacia(x.texto) ? '—' : x.texto}</dd>
                            </div>
                        ))}
                    </dl>
                </div>
            )}
        </div>
    );
};

/** «Como en la factura» o «Productos y costo»: las dos formas de ver un pedido que nació de una factura. */
export const VistasDelPedido = ({ vista, onCambiar }) => (
    <div className="inline-flex rounded-lg border border-[var(--glass-border)] p-0.5 bg-[var(--glass-bg)]" role="tablist">
        {[['factura', 'Como en la factura'], ['productos', 'Productos y costo']].map(([clave, texto]) => (
            <button
                key={clave}
                type="button"
                role="tab"
                aria-selected={vista === clave}
                onClick={() => onCambiar(clave)}
                className={`min-h-9 px-3 rounded-md text-xs font-bold transition-colors ${vista === clave
                    ? 'bg-[var(--color-primary)]/20 text-[var(--color-primary)]'
                    : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]'}`}
            >
                {texto}
            </button>
        ))}
    </div>
);

export default FacturaReconstruida;
