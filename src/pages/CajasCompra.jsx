// Órdenes de Compra → Cajas de compra (migración 0048).
//
// Kevin, 13-dic-2026: el pedido sale en unidades y al proveedor se le pide en
// cajas (Coca Cola 1Lt de a 10, Sprite 1.5Lt de a 6). Escribir la caja a mano en
// 4.000 productos no es opción, así que esta pantalla la deduce de las compras
// de cada producto y la deja escrita como sugerencia: se revisa, se corrige la
// que no calce y se guarda todo con un botón. Nada se guarda solo.
//
// Pensada primero para el celular: tarjetas en vez de tabla, campos grandes y
// la barra de «Guardar» siempre a la vista abajo.

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Package, Truck, Search, RefreshCw, Check, Loader2, ChevronDown } from 'lucide-react';
import { useStore } from '../store/useStore';
import { dataApiCall } from '../lib/dataApi';
import { toast, avisoHecho } from '../lib/toast';
import { filtroDe } from '../lib/busquedaProductos';
import { EMPAQUES } from '../lib/cajasCompra';
import { cn } from '../lib/utils';

const num = (n) => Number(n || 0).toLocaleString('es-CL', { maximumFractionDigits: 3 });

/** Lo que la pantalla propone para un producto: lo guardado, o si no hay, lo deducido. */
const borradorDe = (p) => ({
    unidades: p.unidades >= 2 ? String(p.unidades) : (p.sugerida ? String(p.sugerida.unidades) : ''),
    empaque: p.empaque || '',
});
const unidadesDe = (texto) => {
    const n = parseInt(texto, 10);
    return Number.isFinite(n) && n >= 2 ? n : 0;
};
const cambio = (p, b) => unidadesDe(b?.unidades) !== (p.unidades >= 2 ? p.unidades : 0)
    || (unidadesDe(b?.unidades) > 0 && (b?.empaque || '') !== (p.empaque || ''));

function Fila({ p, b, disponible, onCambiar }) {
    const guardada = p.unidades >= 2;
    const sug = p.sugerida;
    const unidades = unidadesDe(b.unidades);
    const empaque = (b.empaque || 'Caja').toLowerCase();
    const distinta = sug && unidades !== sug.unidades;
    const editada = cambio(p, b);

    let estado;
    if (editada) estado = ['Sin guardar', 'border-amber-500/30 bg-amber-500/10 text-amber-300'];
    else if (guardada) estado = ['Guardada', 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'];
    else estado = ['Sin caja', 'border-white/15 bg-white/5 text-[var(--color-text-muted)]'];

    return (
        <div className={cn('rounded-xl border p-3 space-y-2', editada ? 'border-amber-500/30 bg-amber-500/[0.04]' : 'border-[var(--glass-border)] bg-[var(--glass-bg)]')}>
            <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                    <p className="font-bold text-sm text-[var(--color-text)] leading-snug break-words">{p.name}</p>
                    <p className="text-[11px] text-[var(--color-text-muted)] truncate">{p.sku || 'Sin SKU'} · stock {num(p.stock)}</p>
                </div>
                <span className={cn('shrink-0 text-[11px] font-bold px-2 py-0.5 rounded-full border whitespace-nowrap', estado[1])}>{estado[0]}</span>
            </div>

            <p className="text-xs text-[var(--color-text-muted)] leading-snug">
                {sug ? (
                    <>
                        Últimas compras: <span className="text-[var(--color-text-soft)] font-medium">{sug.ultimas.join(' · ')}</span>
                    </>
                ) : p.compras > 0 ? (
                    `${p.compras} ${p.compras === 1 ? 'compra' : 'compras'}: no se ve una caja fija`
                ) : 'Sin compras registradas'}
            </p>

            <div className={cn('grid gap-2', disponible ? 'grid-cols-2' : 'grid-cols-1')}>
                {disponible && (
                    <div className="relative">
                        <select
                            value={b.empaque || ''}
                            onChange={(e) => onCambiar(p.id, { empaque: e.target.value })}
                            aria-label={`Empaque de ${p.name}`}
                            className="w-full min-h-11 appearance-none bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-lg pl-3 pr-8 text-sm text-[var(--color-text)] focus:outline-none focus:border-[var(--color-primary)]"
                        >
                            {EMPAQUES.map((e) => <option key={e} value={e === 'Caja' ? '' : e} className="bg-[var(--color-surface)]">{e}</option>)}
                        </select>
                        <ChevronDown size={16} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] pointer-events-none" />
                    </div>
                )}
                <label className="flex items-center gap-2 min-h-11 bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-lg px-3 focus-within:border-[var(--color-primary)]">
                    <input
                        type="number"
                        inputMode="numeric"
                        min="0"
                        step="1"
                        value={b.unidades}
                        onChange={(e) => onCambiar(p.id, { unidades: e.target.value })}
                        placeholder="Ej: 10"
                        aria-label={`Unidades por ${empaque} de ${p.name}`}
                        className="w-full min-w-0 bg-transparent text-sm font-bold text-[var(--color-text)] focus:outline-none"
                    />
                    <span className="shrink-0 text-xs text-[var(--color-text-muted)]">unid.</span>
                </label>
            </div>

            {distinta && (
                <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="text-[var(--color-text-muted)]">Tus compras sugieren {empaque} de <b className="text-[var(--color-text)]">{sug.unidades}</b></span>
                    <button
                        type="button"
                        onClick={() => onCambiar(p.id, { unidades: String(sug.unidades) })}
                        className="shrink-0 min-h-9 px-3 rounded-lg text-xs font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30"
                    >
                        Usar {sug.unidades}
                    </button>
                </div>
            )}
        </div>
    );
}

const CajasCompra = () => {
    const activeCompanyId = useStore((s) => s.activeCompanyId);
    const suppliers = useStore((s) => s.suppliers) || [];
    const claveProveedor = `cajasProveedor:${activeCompanyId}`;

    const [proveedor, setProveedor] = useState(() => {
        try { return localStorage.getItem(`cajasProveedor:${activeCompanyId}`) || ''; } catch { return ''; }
    });
    const [productos, setProductos] = useState([]);
    const [borradores, setBorradores] = useState({});
    const [disponible, setDisponible] = useState(true);
    const [cargando, setCargando] = useState(false);
    const [error, setError] = useState('');
    const [guardando, setGuardando] = useState(false);
    const [busqueda, setBusqueda] = useState('');
    const [filtro, setFiltro] = useState('revisar');
    const [refresco, setRefresco] = useState(0);
    // Lo que entra en «Por revisar» se fija al cargar: si se calculara en vivo,
    // borrar el número para escribir otro haría desaparecer la tarjeta a medio editar.
    const [aRevisar, setARevisar] = useState(() => new Set());

    useEffect(() => { try { localStorage.setItem(claveProveedor, proveedor); } catch { /* sin espacio */ } }, [proveedor, claveProveedor]);

    useEffect(() => {
        setProductos([]); setBorradores({}); setError('');
        if (!proveedor || !activeCompanyId) return;
        let vigente = true;
        setCargando(true);
        dataApiCall('cajas.sugeridas', { companyId: activeCompanyId, supplierName: proveedor }).then((r) => {
            if (!vigente) return;
            setCargando(false);
            if (!r?.success) { setError(r?.error || 'No se pudieron leer los productos.'); return; }
            setDisponible(r.disponible !== false);
            setProductos(r.productos || []);
            setARevisar(new Set((r.productos || [])
                .filter((p) => p.sugerida && p.sugerida.unidades !== (p.unidades >= 2 ? p.unidades : 0))
                .map((p) => p.id)));
            setBorradores(Object.fromEntries((r.productos || []).map((p) => [p.id, borradorDe(p)])));
        });
        return () => { vigente = false; };
    }, [proveedor, activeCompanyId, refresco]);

    const onCambiar = useCallback((id, parte) => {
        setBorradores((prev) => ({ ...prev, [id]: { ...prev[id], ...parte } }));
    }, []);

    const cambiados = useMemo(() => productos.filter((p) => cambio(p, borradores[p.id])), [productos, borradores]);
    // «Por revisar»: sin caja guardada pero con sugerencia, lo guardado que no
    // calza con las compras, y lo que se esté cambiando.
    const porRevisar = (p) => aRevisar.has(p.id) || cambio(p, borradores[p.id]);
    const cuentas = useMemo(() => ({
        revisar: productos.filter(porRevisar).length,
        guardadas: productos.filter((p) => p.unidades >= 2).length,
        todos: productos.length,
    }), [productos, borradores, aRevisar]); // eslint-disable-line react-hooks/exhaustive-deps

    const visibles = useMemo(() => {
        const pasa = filtroDe(busqueda);
        return productos.filter((p) => pasa(p.name, p.sku) && (
            filtro === 'todos' ? true : filtro === 'guardadas' ? p.unidades >= 2 : porRevisar(p)
        ));
    }, [productos, borradores, aRevisar, busqueda, filtro]); // eslint-disable-line react-hooks/exhaustive-deps

    const cambiarProveedor = (nombre) => {
        if (cambiados.length && !window.confirm(`Hay ${cambiados.length} cajas sin guardar. ¿Cambiar de proveedor igual?`)) return;
        setBusqueda('');
        setFiltro('revisar');
        setProveedor(nombre);
    };

    const guardar = async () => {
        if (!cambiados.length || guardando) return;
        setGuardando(true);
        const items = cambiados.map((p) => ({ id: p.id, unidades: unidadesDe(borradores[p.id]?.unidades), empaque: borradores[p.id]?.empaque || null }));
        const r = await dataApiCall('cajas.guardar', { companyId: activeCompanyId, items });
        setGuardando(false);
        if (!r?.success) { toast(r?.error || 'No se pudieron guardar las cajas.', 'error'); return; }
        avisoHecho(`${r.guardados} ${r.guardados === 1 ? 'caja guardada' : 'cajas guardadas'}`);
        setRefresco((x) => x + 1);
    };

    const descartar = () => setBorradores(Object.fromEntries(productos.map((p) => [p.id, borradorDe(p)])));

    const FILTROS = [['revisar', 'Por revisar'], ['guardadas', 'Guardadas'], ['todos', 'Todos']];

    return (
        <div className="space-y-4 max-w-3xl">
            <div className="flex items-start justify-between gap-3">
                <div>
                    <h1 className="text-xl lg:text-3xl font-bold text-[var(--color-text)] neon-text flex items-center gap-2">
                        <Package className="text-[var(--color-primary)]" /> Cajas de compra
                    </h1>
                    <p className="text-xs lg:text-base text-[var(--color-text-muted)]">Cuántas unidades trae cada caja que le compras al proveedor.</p>
                </div>
                <button type="button" onClick={() => setRefresco((x) => x + 1)} disabled={!proveedor || cargando}
                    className="min-h-10 min-w-10 rounded-lg border border-[var(--glass-border)] inline-flex items-center justify-center text-[var(--color-text)] disabled:opacity-40" aria-label="Actualizar">
                    <RefreshCw size={16} className={cargando ? 'animate-spin' : ''} />
                </button>
            </div>

            <div className="space-y-2">
                <div className="relative">
                    <Truck size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-primary)] pointer-events-none" />
                    <select
                        value={proveedor}
                        onChange={(e) => cambiarProveedor(e.target.value)}
                        aria-label="Proveedor"
                        className="w-full min-h-12 appearance-none bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-xl pl-9 pr-9 text-sm font-medium text-[var(--color-text)] focus:outline-none focus:border-[var(--color-primary)]"
                    >
                        <option value="">Elige un proveedor</option>
                        {suppliers.map((s) => <option key={s.id} value={s.name} className="bg-[var(--color-surface)]">{s.name}</option>)}
                    </select>
                    <ChevronDown size={18} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] pointer-events-none" />
                </div>
                {productos.length > 0 && (
                    <div className="relative">
                        <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] pointer-events-none" />
                        <input
                            type="search"
                            value={busqueda}
                            onChange={(e) => setBusqueda(e.target.value)}
                            placeholder="Buscar por nombre o SKU"
                            className="w-full min-h-11 bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-lg pl-9 pr-3 text-sm text-[var(--color-text)] focus:outline-none focus:border-[var(--color-primary)]"
                        />
                    </div>
                )}
            </div>

            {!proveedor ? (
                <p className="text-sm text-[var(--color-text-muted)] text-center py-10">Elige un proveedor para ver sus productos y la caja que sugieren tus compras.</p>
            ) : cargando ? (
                <p className="text-sm text-[var(--color-text-muted)] text-center py-10 inline-flex items-center justify-center gap-2 w-full"><Loader2 size={16} className="animate-spin" /> Revisando tus compras…</p>
            ) : error ? (
                <div className="text-center py-8 space-y-3">
                    <p className="text-sm text-red-300">{error}</p>
                    <button type="button" onClick={() => setRefresco((x) => x + 1)} className="min-h-10 px-4 rounded-lg border border-[var(--glass-border)] text-sm font-bold text-[var(--color-text)]">Reintentar</button>
                </div>
            ) : !productos.length ? (
                <p className="text-sm text-[var(--color-text-muted)] text-center py-10">Ningún producto tiene a «{proveedor}» como proveedor en su ficha.</p>
            ) : (
                <>
                    <div className="flex gap-1 overflow-x-auto border-b border-[var(--glass-border)]" role="tablist">
                        {FILTROS.map(([id, txt]) => (
                            <button key={id} type="button" role="tab" aria-selected={filtro === id} onClick={() => setFiltro(id)}
                                className={cn('min-h-11 px-3 text-sm font-bold whitespace-nowrap border-b-2 -mb-px',
                                    filtro === id ? 'border-[var(--color-primary)] text-[var(--color-text)]' : 'border-transparent text-[var(--color-text-muted)]')}>
                                {txt} ({cuentas[id]})
                            </button>
                        ))}
                    </div>

                    {visibles.length ? (
                        <div className="grid gap-2 lg:grid-cols-2">
                            {visibles.map((p) => (
                                <Fila key={p.id} p={p} b={borradores[p.id] || borradorDe(p)} disponible={disponible} onCambiar={onCambiar} />
                            ))}
                        </div>
                    ) : (
                        <p className="text-sm text-[var(--color-text-muted)] text-center py-8">
                            {busqueda ? 'Ningún producto coincide con la búsqueda.' : filtro === 'revisar' ? 'Nada por revisar: todas las cajas de este proveedor están guardadas.' : 'Todavía no hay cajas guardadas.'}
                        </p>
                    )}
                </>
            )}

            {cambiados.length > 0 && (
                <div className="sticky bottom-2 z-20">
                    <div className="rounded-xl border border-[var(--glass-border)] bg-[var(--color-surface,#18181b)] shadow-xl p-3 flex items-center gap-2">
                        <button type="button" onClick={descartar} disabled={guardando}
                            className="min-h-12 px-4 rounded-xl border border-[var(--glass-border)] text-sm font-bold text-[var(--color-text-muted)] disabled:opacity-40">
                            Descartar
                        </button>
                        <button type="button" onClick={guardar} disabled={guardando}
                            className="flex-1 min-h-12 px-5 rounded-xl bg-[var(--color-primary)] text-white text-sm font-bold inline-flex items-center justify-center gap-2 disabled:opacity-60">
                            {guardando ? <Loader2 size={18} className="animate-spin" /> : <Check size={18} />}
                            Guardar {cambiados.length} {cambiados.length === 1 ? 'caja' : 'cajas'}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default CajasCompra;
