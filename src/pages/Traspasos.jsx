// Inventario → Traspasos (migración 0047).
//
// Kevin, 12-dic-2026: armar una lista de productos «como una factura o un
// pedido» y mandarla a otra sucursal de la cuenta, o despacharla a un destino
// externo. Lo enviado se descuenta acá al tiro; la sucursal que recibe confirma
// lo que llegó y recién ahí se le suma (dos etapas: En camino → Recibido).
//
// Tres pestañas: Nuevo (armar y enviar), Por recibir (lo que viene en camino a
// esta sucursal) e Historial (enviados y recibidos, con su guía en PDF).
//
// Pensada primero para el celular: tarjetas en vez de tabla, botones grandes y
// la barra con el total y «Revisar y enviar» siempre a la vista abajo.

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
    ArrowLeftRight, Search, ScanBarcode, Camera, X, Plus, Minus, Trash2, Truck, Store, PackageCheck,
    History, Loader2, AlertTriangle, CheckCircle2, Download, ChevronLeft, Ban, Inbox, RefreshCw, PackagePlus,
} from 'lucide-react';
import { useStore } from '../store/useStore';
import { usePermissions } from '../hooks/usePermissions';
import { useBarcodeScanner } from '../hooks/useBarcodeScanner';
import { dataApiCall } from '../lib/dataApi';
import { toast, avisoHecho } from '../lib/toast';
import { formatCurrency } from '../utils/formatCurrency';
import { guardarPdf } from '../lib/descargas';
import { opcionesCategorias } from '../lib/arbolCategorias';
import { esFraccionable, CANTIDAD_TECLEABLE, aCantidad } from '../lib/unidades';
import {
    agregar, cajaDe, unidadesDe, problemaDe, quedaDe, totales, paraEnviar, estadoDe, textoCantidad,
} from '../lib/traspaso';

const nuevaClave = () => (globalThis.crypto?.randomUUID?.() || `t-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const borradorVacio = () => ({ modo: 'sucursal', destId: '', externo: { nombre: '', rut: '', direccion: '' }, items: [], notas: '', clientKey: nuevaClave() });
const fechaCorta = (iso) => (iso ? new Date(iso).toLocaleString('es-CL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const num = (n) => Number(n || 0).toLocaleString('es-CL', { maximumFractionDigits: 3 });

const COLOR_ESTADO = {
    azul: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
    verde: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    ambar: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
    gris: 'border-white/15 bg-white/5 text-[var(--color-text-muted)]',
};
const Estado = ({ t }) => {
    const e = estadoDe(t);
    return <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full border whitespace-nowrap ${COLOR_ESTADO[e.color]}`}>{e.texto}</span>;
};

const Tarjeta = ({ children, className = '', ...resto }) => (
    <div {...resto} className={`rounded-xl border border-[var(--glass-border)] bg-[var(--glass-bg)] ${className}`}>{children}</div>
);

// ── Guía en PDF ─────────────────────────────────────────────────────────────
async function descargarGuia(companyId, transferId, conCostos) {
    const r = await dataApiCall('traspaso.detalle', { companyId, transferId });
    if (!r?.success) { toast(r?.error || 'No se pudo leer el traspaso', 'error'); return; }
    const [{ default: jsPDF }, { default: autoTable }, { armarGuia }] = await Promise.all([
        import('jspdf'), import('jspdf-autotable'), import('../lib/guiaTraspaso'),
    ]);
    const { doc, nombre } = armarGuia({
        jsPDF, autoTable, traspaso: r.traspaso, items: r.items,
        empresaOrigen: r.empresaOrigen, empresaDestino: r.empresaDestino, conCostos,
    });
    await guardarPdf(doc, nombre);
}

// ── Escáner con la cámara (mismo que Control de Inventario) ─────────────────
function CamaraEscaner({ onCodigo, onCerrar }) {
    const ref = useRef(null);
    useEffect(() => {
        let vivo = true;
        (async () => {
            try {
                const { Html5Qrcode, Html5QrcodeSupportedFormats: F } = await import('html5-qrcode');
                if (!vivo) return;
                const s = new Html5Qrcode('traspaso-camara', {
                    formatsToSupport: [F.EAN_13, F.EAN_8, F.CODE_128, F.CODE_39, F.UPC_A, F.UPC_E, F.ITF, F.CODABAR],
                    verbose: false,
                });
                ref.current = s;
                await s.start({ facingMode: 'environment' }, { fps: 15, qrbox: { width: 260, height: 140 }, disableFlip: true },
                    (codigo) => { try { navigator.vibrate?.(80); } catch { /* sin vibración */ } onCodigo(codigo); }, () => {});
            } catch (e) {
                toast('No se pudo abrir la cámara: ' + (e?.message || e), 'error');
                onCerrar();
            }
        })();
        return () => {
            vivo = false;
            const s = ref.current;
            if (s) s.stop().then(() => s.clear()).catch(() => {});
        };
    }, [onCodigo, onCerrar]);
    return (
        <div className="fixed inset-0 z-[80] bg-black/80 flex items-center justify-center p-4" onClick={onCerrar}>
            <div className="w-full max-w-sm rounded-2xl overflow-hidden bg-[#111] border border-white/10" onClick={(e) => e.stopPropagation()}>
                <div className="flex items-center justify-between px-4 py-3 text-white">
                    <span className="font-bold text-sm">Apunta al código de barras</span>
                    <button type="button" onClick={onCerrar} className="p-2 -m-2" aria-label="Cerrar cámara"><X size={20} /></button>
                </div>
                <div id="traspaso-camara" className="w-full min-h-[240px]" />
            </div>
        </div>
    );
}

// ═════════════════════════════════════════════════════════════════════════════
//  Nuevo traspaso
// ═════════════════════════════════════════════════════════════════════════════
function NuevoTraspaso({ companyId, moneda, verCostos, alEnviar }) {
    const claveBorrador = `traspasoBorrador:${companyId}`;
    const [base, setBase] = useState(null); // { origen, destinos, categorias, proveedores }
    const [errorBase, setErrorBase] = useState('');
    const [b, setB] = useState(() => {
        // El borrador vive en el dispositivo: una recarga (o tirar hacia abajo en
        // el celular) no borra la lista a medio armar. Pasó con los pedidos.
        try { const g = JSON.parse(localStorage.getItem(`traspasoBorrador:${companyId}`) || 'null'); if (g?.items) return { ...borradorVacio(), ...g }; } catch { /* sin borrador */ }
        return borradorVacio();
    });
    useEffect(() => { try { localStorage.setItem(claveBorrador, JSON.stringify(b)); } catch { /* sin espacio */ } }, [b, claveBorrador]);

    const cargarBase = useCallback(async () => {
        setErrorBase('');
        const r = await dataApiCall('traspaso.inicio', { companyId });
        if (r?.success) setBase(r); else setErrorBase(r?.error || 'No se pudo cargar');
    }, [companyId]);
    useEffect(() => { cargarBase(); }, [cargarBase]);
    // Con una sola sucursal a la que mandar, queda elegida.
    useEffect(() => {
        if (base?.destinos.length === 1 && b.modo === 'sucursal' && !b.destId) setB((x) => ({ ...x, destId: base.destinos[0].id }));
    }, [base, b.modo, b.destId]);

    // ── Buscador ──
    const [texto, setTexto] = useState('');
    const [categoria, setCategoria] = useState('');
    const [proveedor, setProveedor] = useState('');
    const [conStock, setConStock] = useState(false);
    const [resultados, setResultados] = useState([]);
    const [buscando, setBuscando] = useState(false);
    const [camara, setCamara] = useState(false);
    const hayFiltro = texto.trim() || categoria || proveedor;
    useEffect(() => {
        if (!hayFiltro) { setResultados([]); return undefined; }
        let vigente = true;
        const t = setTimeout(async () => {
            setBuscando(true);
            const r = await dataApiCall('traspaso.buscar', { companyId, texto, categoria, proveedor, conStock, limite: 60 });
            if (!vigente) return;
            setBuscando(false);
            if (r?.success) setResultados(r.productos); else toast(r?.error || 'No se pudo buscar', 'error');
        }, 300);
        return () => { vigente = false; clearTimeout(t); };
    }, [companyId, texto, categoria, proveedor, conStock, hayFiltro]);

    const sumar = useCallback((producto, opciones) => setB((x) => ({ ...x, items: agregar(x.items, producto, opciones) })), []);

    // Lector de barras o cámara: si el código es de un producto (o de su caja),
    // se suma directo a la lista. Si no, queda escrito en el buscador.
    const porCodigo = useCallback(async (codigo) => {
        const limpio = String(codigo || '').trim();
        if (!limpio) return;
        setCamara(false);
        const r = await dataApiCall('traspaso.buscar', { companyId, texto: limpio, limite: 5 });
        const exacto = r?.porCaja
            ? r.productos.find((p) => p.id === r.porCaja.productId)
            : r?.productos?.find((p) => String(p.sku) === limpio);
        if (exacto) {
            sumar(exacto, { cajaId: r.porCaja?.presentacionId ?? null });
            const caja = r.porCaja ? exacto.cajas.find((c) => c.id === r.porCaja.presentacionId) : null;
            toast(`+1 ${caja ? `${caja.nombre} de ` : ''}${exacto.name}`, 'success', { ms: 1500 });
            setTexto('');
        } else {
            setTexto(limpio);
            toast(`No hay un producto con el código ${limpio} en esta sucursal`, 'warning');
        }
    }, [companyId, sumar]);
    useBarcodeScanner(porCodigo);
    const cerrarCamara = useCallback(() => setCamara(false), []);

    // ── Stock de la sucursal que recibe, para decidir cuánto mandar ──
    const [stockAlla, setStockAlla] = useState({});
    const skus = useMemo(() => b.items.map((i) => i.sku).filter(Boolean).sort().join('|'), [b.items]);
    useEffect(() => {
        if (b.modo !== 'sucursal' || !b.destId || !skus) { setStockAlla({}); return undefined; }
        const t = setTimeout(async () => {
            const r = await dataApiCall('traspaso.stockDestino', { companyId, destCompanyId: b.destId, skus: skus.split('|') });
            if (r?.success) setStockAlla(r.stock);
        }, 500);
        return () => clearTimeout(t);
    }, [companyId, b.modo, b.destId, skus]);

    const cambiarItem = (i, cambios) => setB((x) => ({ ...x, items: x.items.map((it, k) => (k === i ? { ...it, ...cambios } : it)) }));
    const quitarItem = (i) => setB((x) => ({ ...x, items: x.items.filter((_, k) => k !== i) }));
    const pasito = (i, d) => {
        const it = b.items[i];
        const actual = aCantidad(it.cantidad);
        const paso = !cajaDe(it) && esFraccionable(it.unit) ? 0.5 : 1;
        const nueva = Math.max(paso, Math.round(((Number.isFinite(actual) ? actual : 0) + d * paso) * 1000) / 1000);
        cambiarItem(i, { cantidad: String(nueva) });
    };

    const tot = totales(b.items);
    const destino = b.modo === 'sucursal' ? base?.destinos.find((d) => d.id === b.destId) : null;
    const problemas = b.items.map(problemaDe);
    const faltaDestino = b.modo === 'sucursal' ? !destino : !b.externo.nombre.trim();
    const listo = b.items.length > 0 && !faltaDestino && problemas.every((p) => !p);
    const negativos = b.items.filter((it) => quedaDe(it) < 0);
    const nuevosAlla = b.modo === 'sucursal' && destino ? b.items.filter((it) => it.sku && !stockAlla[it.sku]) : [];

    const [revisando, setRevisando] = useState(false);
    const [enviando, setEnviando] = useState(false);
    const [hecho, setHecho] = useState(null);

    const enviar = async () => {
        setEnviando(true);
        const r = await dataApiCall('traspaso.enviar', {
            companyId,
            destCompanyId: b.modo === 'sucursal' ? b.destId : null,
            destExterno: b.modo === 'externo' ? b.externo : null,
            items: paraEnviar(b.items),
            notas: b.notas,
            clientKey: b.clientKey,
        });
        setEnviando(false);
        if (!r?.success) {
            toast(r?._network
                ? 'No se pudo confirmar el envío. Vuelve a apretar «Enviar traspaso»: si ya había llegado, no se descuenta dos veces.'
                : (r?.error || 'No se pudo enviar'), 'error', { fuerte: true });
            return;
        }
        // El stock en pantalla y en la tienda web, con la función de siempre.
        const S = useStore.getState();
        S._moverStockLocal?.(r.changes, -1);
        S.checkInventoryAlerts?.(r.changes.map((c) => c.productId));
        setRevisando(false);
        setHecho({ ...r.transfer, destino: b.modo === 'sucursal' ? destino?.nombre : b.externo.nombre });
        setB(borradorVacio());
        setResultados([]);
        avisoHecho(`Traspaso N° ${r.transfer.number} enviado${r.duplicated ? ' (ya había llegado)' : ''}.`);
        alEnviar?.();
    };

    if (hecho) {
        return (
            <Tarjeta className="p-5 space-y-4" data-prueba="traspaso-hecho">
                <div className="flex items-start gap-3">
                    <CheckCircle2 className="text-emerald-400 shrink-0" size={28} />
                    <div>
                        <p className="text-lg font-bold text-[var(--color-text)]">Traspaso N° {hecho.number} enviado</p>
                        <p className="text-sm text-[var(--color-text-muted)]">
                            {num(hecho.totalUnits)} unidades de {hecho.itemsCount} {hecho.itemsCount === 1 ? 'producto' : 'productos'} a {hecho.destino}.
                            {' '}Ya se descontaron de esta sucursal.
                            {hecho.destCompanyId ? ' Se suman allá cuando lo reciban.' : ''}
                        </p>
                    </div>
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                    <button type="button" onClick={() => descargarGuia(companyId, hecho.id, verCostos && !!hecho.destCompanyId)}
                        className="min-h-11 px-4 rounded-lg bg-[var(--color-primary)] text-white font-bold inline-flex items-center justify-center gap-2">
                        <Download size={16} /> Descargar guía
                    </button>
                    <button type="button" onClick={() => setHecho(null)}
                        className="min-h-11 px-4 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] inline-flex items-center justify-center gap-2">
                        <Plus size={16} /> Armar otro
                    </button>
                </div>
            </Tarjeta>
        );
    }

    return (
        <div className="space-y-4 pb-28">
            {errorBase && (
                <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300 flex items-center justify-between gap-2">
                    <span>No se pudo cargar: {errorBase}</span>
                    <button type="button" onClick={cargarBase} className="underline shrink-0">Reintentar</button>
                </div>
            )}

            {/* ── Destino ── */}
            <Tarjeta className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-bold text-[var(--color-text)]">¿A dónde va?</p>
                    {base?.origen && <p className="text-xs text-[var(--color-text-muted)] truncate">Sale de: <b>{base.origen.nombre}</b></p>}
                </div>
                <div className="grid grid-cols-2 gap-2" role="tablist">
                    {[['sucursal', Store, 'Otra sucursal'], ['externo', Truck, 'Otro destino']].map((opcion) => { const [m, Icono, txt] = opcion; return (
                        <button key={m} type="button" role="tab" aria-selected={b.modo === m} onClick={() => setB((x) => ({ ...x, modo: m }))}
                            className={`min-h-11 rounded-lg border text-sm font-bold inline-flex items-center justify-center gap-2 ${b.modo === m ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-text)]' : 'border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}>
                            <Icono size={16} /> {txt}
                        </button>
                    ); })}
                </div>
                {b.modo === 'sucursal' ? (
                    base && !base.destinos.length ? (
                        <p className="text-sm text-[var(--color-text-muted)]">Tu cuenta no tiene otra sucursal activa. Para mandar a alguien de afuera, usa «Otro destino».</p>
                    ) : (
                        <select value={b.destId} onChange={(e) => setB((x) => ({ ...x, destId: e.target.value }))} className="glass-input w-full min-h-11" aria-label="Sucursal de destino">
                            <option value="">Elige la sucursal…</option>
                            {(base?.destinos || []).map((d) => <option key={d.id} value={d.id}>{d.nombre}</option>)}
                        </select>
                    )
                ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input value={b.externo.nombre} onChange={(e) => setB((x) => ({ ...x, externo: { ...x.externo, nombre: e.target.value } }))}
                            placeholder="Nombre o negocio *" maxLength={120} className="glass-input w-full min-h-11" aria-label="Nombre del destino" />
                        <input value={b.externo.rut} onChange={(e) => setB((x) => ({ ...x, externo: { ...x.externo, rut: e.target.value } }))}
                            placeholder="RUT (opcional)" maxLength={14} className="glass-input w-full min-h-11" aria-label="RUT del destino" />
                        <input value={b.externo.direccion} onChange={(e) => setB((x) => ({ ...x, externo: { ...x.externo, direccion: e.target.value } }))}
                            placeholder="Dirección (opcional)" maxLength={200} className="glass-input w-full min-h-11" aria-label="Dirección del destino" />
                        <p className="sm:col-span-3 text-[11px] text-[var(--color-text-muted)]">Se descuenta de esta sucursal y queda el comprobante de despacho.</p>
                    </div>
                )}
            </Tarjeta>

            {/* ── Buscador ── */}
            <Tarjeta className="p-4 space-y-3">
                <p className="text-sm font-bold text-[var(--color-text)]">Agregar productos</p>
                <div className="flex gap-2">
                    <div className="relative flex-1 min-w-0">
                        <Search size={16} className="absolute z-10 left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] pointer-events-none" />
                        <input type="search" value={texto} onChange={(e) => setTexto(e.target.value)} placeholder="Nombre o código…"
                            // El lector de barras escribe acá y termina con Enter: ese código se suma directo.
                            onKeyDown={(e) => { if (e.key === 'Enter' && texto.trim() && !/\s/.test(texto.trim())) { e.preventDefault(); porCodigo(texto); } }}
                            className="glass-input w-full !pl-9 min-h-11" aria-label="Buscar producto" data-prueba="buscar-traspaso" />
                    </div>
                    <button type="button" onClick={() => setCamara(true)} className="min-h-11 min-w-11 px-3 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] inline-flex items-center justify-center" aria-label="Escanear con la cámara">
                        <Camera size={18} />
                    </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select value={categoria} onChange={(e) => setCategoria(e.target.value)} className="glass-input w-full min-h-11" aria-label="Categoría">
                        <option value="">Todas las categorías</option>
                        {opcionesCategorias(base?.categorias || []).map((c) => <option key={c.id} value={c.value}>{c.etiqueta}</option>)}
                    </select>
                    <select value={proveedor} onChange={(e) => setProveedor(e.target.value)} className="glass-input w-full min-h-11" aria-label="Proveedor">
                        <option value="">Todos los proveedores</option>
                        {(base?.proveedores || []).map((p) => <option key={p} value={p}>{p}</option>)}
                    </select>
                    <label className="min-h-11 px-3 rounded-lg border border-[var(--glass-border)] text-sm text-[var(--color-text)] inline-flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={conStock} onChange={(e) => setConStock(e.target.checked)} className="w-4 h-4" /> Solo con stock
                    </label>
                </div>
                {!hayFiltro && (
                    <p className="text-xs text-[var(--color-text-muted)] flex items-center gap-1.5"><ScanBarcode size={14} /> Escribe, escanea un código o elige una categoría o un proveedor.</p>
                )}
                {hayFiltro && (
                    <div className="space-y-1.5 max-h-80 overflow-y-auto -mx-1 px-1" data-prueba="resultados-traspaso">
                        {buscando && !resultados.length && <p className="text-sm text-[var(--color-text-muted)] animate-pulse">Buscando…</p>}
                        {!buscando && !resultados.length && <p className="text-sm text-[var(--color-text-muted)]">Nada con eso en esta sucursal.</p>}
                        {resultados.map((p) => {
                            const enLista = b.items.filter((i) => i.productId === p.id).reduce((s, i) => s + (unidadesDe(i) || 0), 0);
                            return (
                                <div key={p.id} className="flex items-center gap-2 rounded-lg border border-[var(--glass-border)] p-2">
                                    <button type="button" onClick={() => sumar(p)} className="flex-1 min-w-0 text-left min-h-11">
                                        <p className="text-sm font-bold text-[var(--color-text)] truncate">{p.name}</p>
                                        <p className="text-[11px] text-[var(--color-text-muted)] truncate">
                                            {p.sku || 'sin código'} · hay <b className={Number(p.stock) <= 0 ? 'text-red-400' : ''}>{textoCantidad(p.stock, p.unit)}</b>
                                            {enLista > 0 ? ` · en la lista ${num(enLista)}` : ''}
                                        </p>
                                    </button>
                                    {p.cajas.map((c) => (
                                        <button key={c.id} type="button" onClick={() => sumar(p, { cajaId: c.id })}
                                            className="min-h-11 px-2 rounded-lg border border-[var(--glass-border)] text-[11px] font-bold text-[var(--color-text)] shrink-0" title={`Agregar 1 ${c.nombre} (${c.unidades})`}>
                                            +{c.nombre}
                                        </button>
                                    ))}
                                    <button type="button" onClick={() => sumar(p)} className="min-h-11 min-w-11 rounded-lg bg-[var(--color-primary)] text-white inline-flex items-center justify-center shrink-0" aria-label={`Agregar ${p.name}`}>
                                        <Plus size={18} />
                                    </button>
                                </div>
                            );
                        })}
                        {resultados.length >= 60 && <p className="text-[11px] text-[var(--color-text-muted)]">Se muestran los primeros 60. Afina la búsqueda para ver otros.</p>}
                    </div>
                )}
            </Tarjeta>

            {/* ── La lista ── */}
            <Tarjeta className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-bold text-[var(--color-text)]">Lista {b.items.length > 0 && <span className="text-[var(--color-text-muted)] font-normal">({b.items.length})</span>}</p>
                    {b.items.length > 0 && (
                        <button type="button" onClick={() => { if (window.confirm('¿Vaciar la lista?')) setB((x) => ({ ...x, items: [] })); }} className="text-xs text-red-400 underline">Vaciar</button>
                    )}
                </div>
                {!b.items.length && <p className="text-sm text-[var(--color-text-muted)]">Todavía no agregas productos.</p>}
                <div className="space-y-2" data-prueba="lista-traspaso">
                    {b.items.map((it, i) => {
                        const caja = cajaDe(it);
                        const queda = quedaDe(it);
                        const destinoStock = it.sku ? stockAlla[it.sku] : null;
                        return (
                            <div key={`${it.productId}-${it.cajaId ?? 'u'}`} className="rounded-lg border border-[var(--glass-border)] p-3 space-y-2">
                                <div className="flex items-start gap-2">
                                    <div className="flex-1 min-w-0">
                                        <p className="text-sm font-bold text-[var(--color-text)] break-words">{it.name}</p>
                                        <p className="text-[11px] text-[var(--color-text-muted)]">
                                            {it.sku || 'sin código'}
                                            {' · '}quedan <b className={queda < 0 ? 'text-red-400' : ''}>{textoCantidad(queda, it.unit)}</b> acá
                                            {b.modo === 'sucursal' && destino && (destinoStock
                                                ? <> · allá hay {textoCantidad(destinoStock.stock, destinoStock.unit)}</>
                                                : it.sku ? <> · <span className="text-sky-300">nuevo allá</span></> : null)}
                                        </p>
                                    </div>
                                    <button type="button" onClick={() => quitarItem(i)} className="min-h-10 min-w-10 -m-1 inline-flex items-center justify-center text-[var(--color-text-muted)] hover:text-red-400" aria-label={`Quitar ${it.name}`}>
                                        <Trash2 size={16} />
                                    </button>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    <div className="inline-flex items-center rounded-lg border border-[var(--glass-border)] overflow-hidden">
                                        <button type="button" onClick={() => pasito(i, -1)} className="min-h-11 min-w-11 inline-flex items-center justify-center text-[var(--color-text)]" aria-label="Menos"><Minus size={16} /></button>
                                        <input inputMode="decimal" value={it.cantidad} aria-label={`Cantidad de ${it.name}`}
                                            onChange={(e) => { if (CANTIDAD_TECLEABLE.test(e.target.value)) cambiarItem(i, { cantidad: e.target.value }); }}
                                            className="w-16 min-h-11 bg-transparent text-center font-bold text-[var(--color-text)] outline-none" />
                                        <button type="button" onClick={() => pasito(i, 1)} className="min-h-11 min-w-11 inline-flex items-center justify-center text-[var(--color-text)]" aria-label="Más"><Plus size={16} /></button>
                                    </div>
                                    {it.cajas?.length > 0 ? (
                                        <select value={it.cajaId ?? ''} onChange={(e) => cambiarItem(i, { cajaId: e.target.value === '' ? null : Number(e.target.value) })}
                                            className="glass-input min-h-11 !w-auto" aria-label="Unidad o caja">
                                            <option value="">{esFraccionable(it.unit) ? it.unit : 'unidades'}</option>
                                            {it.cajas.map((c) => <option key={c.id} value={c.id}>{c.nombre} ({c.unidades})</option>)}
                                        </select>
                                    ) : (
                                        <span className="text-xs text-[var(--color-text-muted)]">{esFraccionable(it.unit) ? it.unit : 'unidades'}</span>
                                    )}
                                    {caja && Number.isFinite(unidadesDe(it)) && <span className="text-xs text-[var(--color-text-muted)]">= {num(unidadesDe(it))}</span>}
                                    {verCostos && Number.isFinite(unidadesDe(it)) && (
                                        <span className="ml-auto text-sm font-mono text-[var(--color-text)]">{formatCurrency(unidadesDe(it) * it.cost, moneda)}</span>
                                    )}
                                </div>
                                {problemas[i] && <p className="text-xs text-red-400">{problemas[i]}</p>}
                                {b.modo === 'sucursal' && !it.sku && <p className="text-xs text-red-400">Sin código (SKU): ponle uno en su ficha para poder mandarlo a otra sucursal.</p>}
                            </div>
                        );
                    })}
                </div>
                {b.items.length > 0 && (
                    <textarea value={b.notas} onChange={(e) => setB((x) => ({ ...x, notas: e.target.value }))} rows={2} maxLength={500}
                        placeholder="Nota para quien recibe (opcional)" className="glass-input w-full" aria-label="Nota" />
                )}
            </Tarjeta>

            {/* ── Barra fija con el total ── */}
            {b.items.length > 0 && (
                <div className="sticky bottom-2 z-20">
                    <div className="rounded-xl border border-[var(--glass-border)] bg-[var(--color-surface,#18181b)] shadow-xl p-3 flex items-center gap-3" data-prueba="barra-traspaso">
                        <div className="flex-1 min-w-0 text-xs text-[var(--color-text-muted)]">
                            <p className="text-sm font-bold text-[var(--color-text)]">{tot.productos} {tot.productos === 1 ? 'producto' : 'productos'} · {num(tot.unidades)} u.</p>
                            {verCostos && <p>{formatCurrency(tot.costo, moneda)} al costo</p>}
                            {faltaDestino && <p className="text-amber-300">{b.modo === 'sucursal' ? 'Falta elegir la sucursal' : 'Falta el nombre del destino'}</p>}
                        </div>
                        <button type="button" disabled={!listo} onClick={() => setRevisando(true)}
                            className="min-h-11 px-4 rounded-lg bg-[var(--color-primary)] text-white font-bold disabled:opacity-40 shrink-0">
                            Revisar y enviar
                        </button>
                    </div>
                </div>
            )}

            {/* ── Confirmación ── */}
            {revisando && (
                <div className="fixed inset-0 z-[70] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={() => !enviando && setRevisando(false)}>
                    <div className="w-full sm:max-w-md max-h-[90vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-[var(--glass-border)] bg-[var(--color-surface,#18181b)] p-5 space-y-4" onClick={(e) => e.stopPropagation()} data-prueba="confirmar-traspaso">
                        <p className="text-lg font-bold text-[var(--color-text)] flex items-center gap-2"><ArrowLeftRight size={20} /> Enviar traspaso</p>
                        <dl className="text-sm space-y-1.5">
                            {[
                                ['Desde', base?.origen?.nombre],
                                ['Hacia', b.modo === 'sucursal' ? destino?.nombre : [b.externo.nombre, b.externo.rut].filter(Boolean).join(' · ')],
                                ['Productos', String(tot.productos)],
                                ['Unidades', num(tot.unidades)],
                                ...(verCostos ? [['Valor al costo', formatCurrency(tot.costo, moneda)]] : []),
                            ].map(([k, v]) => (
                                <div key={k} className="flex justify-between gap-3"><dt className="text-[var(--color-text-muted)]">{k}</dt><dd className="font-bold text-[var(--color-text)] text-right">{v}</dd></div>
                            ))}
                        </dl>
                        <ul className="space-y-1.5 text-xs">
                            <li className="flex gap-2 text-[var(--color-text-soft)]"><CheckCircle2 size={14} className="shrink-0 mt-0.5 text-emerald-400" />Se descuenta de esta sucursal al enviar.{b.modo === 'sucursal' ? ' Allá se suma cuando lo reciban.' : ''}</li>
                            {negativos.length > 0 && (
                                <li className="flex gap-2 text-amber-300"><AlertTriangle size={14} className="shrink-0 mt-0.5" />{negativos.length === 1 ? `«${negativos[0].name}» queda` : `${negativos.length} productos quedan`} con stock negativo acá.</li>
                            )}
                            {nuevosAlla.length > 0 && (
                                <li className="flex gap-2 text-sky-300"><PackagePlus size={14} className="shrink-0 mt-0.5" />{nuevosAlla.length === 1 ? `«${nuevosAlla[0].name}» no existe` : `${nuevosAlla.length} productos no existen`} en {destino?.nombre}: se crean al recibir, con la misma ficha.</li>
                            )}
                        </ul>
                        <div className="flex flex-col-reverse sm:flex-row gap-2">
                            <button type="button" disabled={enviando} onClick={() => setRevisando(false)} className="min-h-11 flex-1 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)]">Volver</button>
                            <button type="button" disabled={enviando} onClick={enviar} className="min-h-11 flex-1 rounded-lg bg-[var(--color-primary)] text-white font-bold inline-flex items-center justify-center gap-2 disabled:opacity-60">
                                {enviando ? <Loader2 size={16} className="animate-spin" /> : <Truck size={16} />} Enviar traspaso
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {camara && <CamaraEscaner onCodigo={porCodigo} onCerrar={cerrarCamara} />}
        </div>
    );
}

// ═════════════════════════════════════════════════════════════════════════════
//  Detalle (recibir, ver, anular)
// ═════════════════════════════════════════════════════════════════════════════
function DetalleTraspaso({ companyId, transferId, moneda, verCostos, puedeRecibir, puedeAnular, onVolver, onCambio }) {
    const [d, setD] = useState(null);
    const [error, setError] = useState('');
    const [recibido, setRecibido] = useState({});
    const [notas, setNotas] = useState('');
    const [trabajando, setTrabajando] = useState(false);
    const [anulando, setAnulando] = useState(false);
    const [motivo, setMotivo] = useState('');

    const cargar = useCallback(async () => {
        const r = await dataApiCall('traspaso.detalle', { companyId, transferId });
        if (r?.success) { setD(r); setRecibido({}); } else setError(r?.error || 'No se pudo cargar');
    }, [companyId, transferId]);
    useEffect(() => { cargar(); }, [cargar]);

    if (error) return <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">{error}</div>;
    if (!d) return <p className="text-sm text-[var(--color-text-muted)] animate-pulse">Cargando…</p>;
    const t = d.traspaso;
    const paraRecibir = !d.soyOrigen && t.status === 'sent' && puedeRecibir;
    const existentes = new Map((d.existentes || []).map((p) => [String(p.sku), p]));
    const valor = (it) => (recibido[it.id] ?? String(Number(it.quantity)).replace('.', ','));
    const lineas = d.items.map((it) => ({ itemId: it.id, recibido: aCantidad(valor(it)) }));
    const invalidas = d.items.filter((it) => {
        const v = aCantidad(valor(it));
        return !Number.isFinite(v) || v < 0 || v > Number(it.quantity) + 0.0005 || (!esFraccionable(it.unit) && !Number.isInteger(v));
    });
    const conDiferencia = d.items.filter((it) => Math.abs(aCantidad(valor(it)) - Number(it.quantity)) > 0.0005);
    const nuevos = paraRecibir ? d.items.filter((it) => !existentes.has(String(it.sku))) : [];

    const recibir = async () => {
        if (!window.confirm(conDiferencia.length
            ? `¿Recibir el traspaso N° ${t.number} con ${conDiferencia.length} ${conDiferencia.length === 1 ? 'diferencia' : 'diferencias'}? Lo que no llegó no se suma.`
            : `¿Recibir el traspaso N° ${t.number} completo?`)) return;
        setTrabajando(true);
        const r = await dataApiCall('traspaso.recibir', { companyId, transferId, lineas, notas });
        setTrabajando(false);
        if (!r?.success) { toast(r?.error || 'No se pudo recibir', 'error', { fuerte: true }); cargar(); return; }
        const S = useStore.getState();
        S._moverStockLocal?.(r.changes, +1, { empujar: false });
        // A la tienda web: también los productos recién creados, que no están en memoria.
        S.sincronizarCompraConTienda?.(r.changes.map((c) => String(c.productId)), r.changes.map((c) => ({ id: String(c.productId), sku: c.sku })))?.catch?.(() => {});
        S.checkInventoryAlerts?.(r.changes.map((c) => c.productId));
        avisoHecho(`Traspaso N° ${t.number} recibido${r.creados ? `: ${r.creados} ${r.creados === 1 ? 'producto nuevo creado' : 'productos nuevos creados'}` : ''}.`);
        onCambio?.();
        cargar();
    };

    const anular = async () => {
        setTrabajando(true);
        const r = await dataApiCall('traspaso.anular', { companyId, transferId, motivo });
        setTrabajando(false);
        if (!r?.success) { toast(r?.error || 'No se pudo anular', 'error', { fuerte: true }); cargar(); return; }
        const S = useStore.getState();
        S._moverStockLocal?.(r.changes, +1);
        avisoHecho(`Traspaso N° ${t.number} anulado: el stock volvió a esta sucursal.`);
        setAnulando(false);
        onCambio?.();
        cargar();
    };

    return (
        <div className="space-y-4 pb-8" data-prueba="detalle-traspaso">
            <button type="button" onClick={onVolver} className="min-h-10 inline-flex items-center gap-1 text-sm text-[var(--color-text-muted)]"><ChevronLeft size={16} /> Volver</button>
            <Tarjeta className="p-4 space-y-2">
                <div className="flex items-start justify-between gap-2">
                    <p className="text-lg font-bold text-[var(--color-text)]">{t.dest_company_id ? 'Traspaso' : 'Despacho'} N° {t.number}</p>
                    <Estado t={t} />
                </div>
                <p className="text-sm text-[var(--color-text-soft)]"><b>{t.origen_nombre}</b> → <b>{t.dest_name}</b>{t.dest_rut ? ` (RUT ${t.dest_rut})` : ''}</p>
                <p className="text-xs text-[var(--color-text-muted)]">
                    Enviado {fechaCorta(t.sent_at)}{t.sent_by_name ? ` por ${t.sent_by_name}` : ''}
                    {t.received_at ? ` · recibido ${fechaCorta(t.received_at)}${t.received_by_name ? ` por ${t.received_by_name}` : ''}` : ''}
                    {t.cancelled_at ? ` · anulado ${fechaCorta(t.cancelled_at)}${t.cancel_reason ? `: ${t.cancel_reason}` : ''}` : ''}
                </p>
                {t.notes && <p className="text-sm text-[var(--color-text)] bg-white/5 rounded-lg p-2">«{t.notes}»</p>}
                {t.receive_notes && <p className="text-sm text-[var(--color-text)] bg-white/5 rounded-lg p-2">Al recibir: «{t.receive_notes}»</p>}
                <div className="flex flex-wrap gap-2 pt-1">
                    <button type="button" onClick={() => descargarGuia(companyId, t.id, verCostos && !!t.dest_company_id)}
                        className="min-h-11 px-3 rounded-lg border border-[var(--glass-border)] text-sm text-[var(--color-text)] inline-flex items-center gap-2"><Download size={16} /> Guía en PDF</button>
                    {d.soyOrigen && t.status === 'sent' && puedeAnular && (
                        <button type="button" onClick={() => setAnulando(true)} className="min-h-11 px-3 rounded-lg border border-red-500/40 text-sm text-red-400 inline-flex items-center gap-2"><Ban size={16} /> Anular</button>
                    )}
                </div>
            </Tarjeta>

            {paraRecibir && (
                <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-sm text-sky-200">
                    Revisa lo que llegó. Si algo vino de menos o roto, corrige la cantidad: se suma solo lo recibido.
                    {nuevos.length > 0 && <> {nuevos.length === 1 ? '1 producto no existe' : `${nuevos.length} productos no existen`} en esta sucursal: se crean con la ficha de la que envía.</>}
                </div>
            )}

            <div className="space-y-2">
                {d.items.map((it) => {
                    const caja = it.presentation_name ? { cantidad: it.presentation_qty, nombre: it.presentation_name } : null;
                    const aca = existentes.get(String(it.sku));
                    const v = valor(it);
                    const mal = invalidas.includes(it);
                    return (
                        <Tarjeta key={it.id} className="p-3">
                            <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                    <p className="text-sm font-bold text-[var(--color-text)] break-words">{it.product_name}</p>
                                    <p className="text-[11px] text-[var(--color-text-muted)]">
                                        {it.sku || 'sin código'} · enviado {textoCantidad(it.quantity, it.unit, caja)}
                                        {verCostos ? ` · ${formatCurrency(Number(it.quantity) * Number(it.cost), moneda)}` : ''}
                                    </p>
                                    {paraRecibir && (aca
                                        ? <p className="text-[11px] text-[var(--color-text-muted)]">Acá hay {textoCantidad(aca.stock, aca.unit)}{aca.name !== it.product_name ? ` («${aca.name}»)` : ''}</p>
                                        : <p className="text-[11px] text-sky-300">Nuevo en esta sucursal: se crea al recibir</p>)}
                                    {t.status === 'received' && (
                                        <p className={`text-[11px] ${Math.abs(Number(it.received_qty) - Number(it.quantity)) > 0.0005 ? 'text-amber-300 font-bold' : 'text-emerald-300'}`}>
                                            Recibido {textoCantidad(it.received_qty, it.unit)}{Number(it.created_in_dest) ? ' · se creó allá' : ''}
                                        </p>
                                    )}
                                </div>
                                {paraRecibir && (
                                    <div className="shrink-0 text-right">
                                        <label className="block text-[10px] text-[var(--color-text-muted)]">Llegó</label>
                                        <input inputMode="decimal" value={v} aria-label={`Recibido de ${it.product_name}`}
                                            onChange={(e) => { if (CANTIDAD_TECLEABLE.test(e.target.value)) setRecibido((x) => ({ ...x, [it.id]: e.target.value })); }}
                                            className={`glass-input w-20 min-h-11 text-center font-bold ${mal ? '!border-red-500' : ''}`} />
                                    </div>
                                )}
                            </div>
                        </Tarjeta>
                    );
                })}
            </div>

            {paraRecibir && (
                <div className="sticky bottom-2 z-20 space-y-2">
                    <textarea value={notas} onChange={(e) => setNotas(e.target.value)} rows={2} maxLength={500} placeholder="Nota (opcional): qué faltó o llegó roto" className="glass-input w-full" aria-label="Nota al recibir" />
                    <button type="button" disabled={trabajando || invalidas.length > 0} onClick={recibir}
                        className="w-full min-h-12 rounded-xl bg-emerald-600 text-white font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50 shadow-xl">
                        {trabajando ? <Loader2 size={18} className="animate-spin" /> : <PackageCheck size={18} />}
                        {conDiferencia.length ? `Recibir con ${conDiferencia.length} ${conDiferencia.length === 1 ? 'diferencia' : 'diferencias'}` : 'Recibir todo'}
                    </button>
                    {invalidas.length > 0 && <p className="text-xs text-red-400 text-center">Hay una cantidad que no sirve: no puede ser mayor a lo enviado, y por unidad va sin decimales.</p>}
                </div>
            )}

            {anulando && (
                <div className="fixed inset-0 z-[70] bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={() => !trabajando && setAnulando(false)}>
                    <div className="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-[var(--glass-border)] bg-[var(--color-surface,#18181b)] p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
                        <p className="text-lg font-bold text-[var(--color-text)]">Anular traspaso N° {t.number}</p>
                        <p className="text-sm text-[var(--color-text-soft)]">El stock y los lotes vuelven a esta sucursal{t.dest_company_id ? `, y ${t.dest_name} ya no lo podrá recibir` : ''}.</p>
                        <input value={motivo} onChange={(e) => setMotivo(e.target.value)} maxLength={300} placeholder="Motivo (opcional)" className="glass-input w-full min-h-11" aria-label="Motivo" />
                        <div className="flex flex-col-reverse sm:flex-row gap-2">
                            <button type="button" disabled={trabajando} onClick={() => setAnulando(false)} className="min-h-11 flex-1 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)]">Volver</button>
                            <button type="button" disabled={trabajando} onClick={anular} className="min-h-11 flex-1 rounded-lg bg-red-600 text-white font-bold inline-flex items-center justify-center gap-2">
                                {trabajando ? <Loader2 size={16} className="animate-spin" /> : <Ban size={16} />} Anular
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// ── Lista de traspasos (por recibir / historial) ────────────────────────────
function ListaTraspasos({ companyId, bandeja, moneda, verCostos, onAbrir, vacio }) {
    const [lista, setLista] = useState(null);
    const [error, setError] = useState('');
    const cargar = useCallback(async () => {
        setError('');
        const r = await dataApiCall('traspaso.listar', { companyId, bandeja, limite: 100 });
        if (r?.success) setLista(r.traspasos); else setError(r?.error || 'No se pudo cargar');
    }, [companyId, bandeja]);
    useEffect(() => { setLista(null); cargar(); }, [cargar]);
    if (error) return <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">{error} <button type="button" onClick={cargar} className="underline">Reintentar</button></div>;
    if (!lista) return <p className="text-sm text-[var(--color-text-muted)] animate-pulse">Cargando…</p>;
    if (!lista.length) return <Tarjeta className="p-5 text-sm text-[var(--color-text-muted)]">{vacio}</Tarjeta>;
    return (
        <div className="space-y-2" data-prueba={`lista-${bandeja}`}>
            {lista.map((t) => (
                <button key={t.id} type="button" onClick={() => onAbrir(t.id)} className="w-full text-left rounded-xl border border-[var(--glass-border)] bg-[var(--glass-bg)] p-3 hover:bg-[var(--color-surface-hover)]">
                    <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                            <p className="text-sm font-bold text-[var(--color-text)]">
                                N° {t.number} · {bandeja === 'enviados' ? <>a {t.dest_name}</> : <>de {t.origen_nombre}</>}
                            </p>
                            <p className="text-[11px] text-[var(--color-text-muted)]">
                                {fechaCorta(t.sent_at)} · {t.items_count} {Number(t.items_count) === 1 ? 'producto' : 'productos'} · {num(t.total_units)} u.
                                {verCostos ? ` · ${formatCurrency(t.total_cost, moneda)}` : ''}
                            </p>
                        </div>
                        <Estado t={t} />
                    </div>
                </button>
            ))}
        </div>
    );
}

// ═════════════════════════════════════════════════════════════════════════════
const Traspasos = () => {
    const activeCompanyId = useStore((s) => s.activeCompanyId);
    const moneda = useStore((s) => s.currentCurrency) || 'CLP';
    const { can } = usePermissions();
    const puedeEnviar = can('traspasos.create');
    const puedeRecibir = can('traspasos.receive');
    const puedeVer = can('traspasos.view');
    const puedeAnular = can('traspasos.cancel');
    const verCostos = can('products.view_cost');

    const [pestana, setPestana] = useState(puedeEnviar ? 'nuevo' : puedeRecibir ? 'recibir' : 'historial');
    const [bandeja, setBandeja] = useState('enviados');
    const [abierto, setAbierto] = useState(null);
    const [porRecibir, setPorRecibir] = useState(0);
    const [refresco, setRefresco] = useState(0);

    const contar = useCallback(async () => {
        if (!puedeRecibir) return;
        const r = await dataApiCall('traspaso.porRecibir', { companyId: activeCompanyId });
        if (r?.success) setPorRecibir(r.cantidad);
    }, [activeCompanyId, puedeRecibir]);
    useEffect(() => { contar(); }, [contar, refresco]);
    // Si hay algo en camino, se abre directo ahí la primera vez.
    const yaElegida = useRef(false);
    useEffect(() => {
        if (!yaElegida.current && porRecibir > 0) { yaElegida.current = true; setPestana('recibir'); }
    }, [porRecibir]);
    useEffect(() => { setAbierto(null); }, [pestana, activeCompanyId]);

    const pestanas = [
        puedeEnviar && ['nuevo', ArrowLeftRight, 'Nuevo'],
        puedeRecibir && ['recibir', Inbox, `Por recibir${porRecibir ? ` (${porRecibir})` : ''}`],
        (puedeVer || puedeRecibir) && ['historial', History, 'Historial'],
    ].filter(Boolean);

    return (
        <div className="space-y-4 max-w-3xl">
            <div className="flex items-start justify-between gap-3">
                <div>
                    <h1 className="text-xl lg:text-3xl font-bold text-[var(--color-text)] neon-text flex items-center gap-2">
                        <ArrowLeftRight className="text-[var(--color-primary)]" /> Traspasos
                    </h1>
                    <p className="text-xs lg:text-base text-[var(--color-text-muted)]">Mercadería que va a otra sucursal o sale a un destino externo.</p>
                </div>
                <button type="button" onClick={() => { setRefresco((x) => x + 1); setAbierto(null); }} className="min-h-10 min-w-10 rounded-lg border border-[var(--glass-border)] inline-flex items-center justify-center text-[var(--color-text)]" aria-label="Actualizar">
                    <RefreshCw size={16} />
                </button>
            </div>

            <div className="flex gap-1 overflow-x-auto border-b border-[var(--glass-border)]" role="tablist">
                {pestanas.map((p) => { const [id, Icono, txt] = p; return (
                    <button key={id} type="button" role="tab" aria-selected={pestana === id} onClick={() => setPestana(id)}
                        className={`min-h-11 px-3 text-sm font-bold whitespace-nowrap inline-flex items-center gap-1.5 border-b-2 -mb-px ${pestana === id ? 'border-[var(--color-primary)] text-[var(--color-text)]' : 'border-transparent text-[var(--color-text-muted)]'}`}>
                        <Icono size={15} /> {txt}
                    </button>
                ); })}
            </div>

            {abierto ? (
                <DetalleTraspaso key={`${abierto}-${refresco}`} companyId={activeCompanyId} transferId={abierto} moneda={moneda} verCostos={verCostos}
                    puedeRecibir={puedeRecibir} puedeAnular={puedeAnular} onVolver={() => setAbierto(null)} onCambio={() => { contar(); }} />
            ) : pestana === 'nuevo' ? (
                <NuevoTraspaso key={activeCompanyId} companyId={activeCompanyId} moneda={moneda} verCostos={verCostos} alEnviar={contar} />
            ) : pestana === 'recibir' ? (
                <ListaTraspasos key={`r-${refresco}`} companyId={activeCompanyId} bandeja="por_recibir" moneda={moneda} verCostos={verCostos}
                    onAbrir={setAbierto} vacio="No viene nada en camino a esta sucursal." />
            ) : (
                <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-2 max-w-sm">
                        {[['enviados', 'Enviados'], ['recibidos', 'Recibidos']].map(([id, txt]) => (
                            <button key={id} type="button" onClick={() => setBandeja(id)}
                                className={`min-h-10 rounded-lg border text-sm font-bold ${bandeja === id ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-text)]' : 'border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}>{txt}</button>
                        ))}
                    </div>
                    <ListaTraspasos key={`${bandeja}-${refresco}`} companyId={activeCompanyId} bandeja={bandeja} moneda={moneda} verCostos={verCostos}
                        onAbrir={setAbierto} vacio={bandeja === 'enviados' ? 'Todavía no se envía ningún traspaso desde esta sucursal.' : 'Todavía no se recibe ningún traspaso en esta sucursal.'} />
                </div>
            )}
        </div>
    );
};

export default Traspasos;
