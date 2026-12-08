import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    AlertTriangle, ArrowDown, ArrowLeftRight, ArrowUp, Banknote, ChevronDown, ChevronRight, CreditCard,
    Edit3, HandCoins, Landmark, Plus, RefreshCw, Scale, Trash2, WalletCards, X,
} from 'lucide-react';
import { dataApiCall } from '../../lib/dataApi';
import { formatCurrency } from '../../utils/formatCurrency';
import { effectiveRate, effectiveFixedFee } from '../../lib/reconciliation/matcher';
import InputMonto from '../InputMonto';

// Fondos v2 (Kevin, 4-dic-2026): dónde está la plata del negocio, por mes.
//   Efectivo   ← lo que cuenta cada cajera al cerrar (la apertura sale de aquí)
//   Cuentas    ← las transferencias de cada cuenta
//   Datáfonos  ← lo vendido con tarjeta, por cobrar hasta que llega el depósito
// «Cuadrar fondos» anota cuánto hay de verdad en cada lugar y desde ahí se sigue
// sumando. El cálculo está en api/_lib/fondosCuentas.js.

const pad = (n) => String(n).padStart(2, '0');
const hoy = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const ahoraLocal = () => {
    const d = new Date();
    return `${hoy()}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const ayer = () => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const fechaHora = (iso) => (iso ? new Date(iso).toLocaleString('es-CL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
// '2026-12-01' → «mar 1 dic» (corto) o «martes 1 dic» (largo)
const fechaDia = (dia, largo = false) => {
    const [y, m, d] = String(dia || '').split('-').map(Number);
    if (!y || !m || !d) return '';
    const nombre = DIAS[new Date(y, m - 1, d).getDay()];
    return `${largo ? nombre : nombre.slice(0, 3)} ${d} ${MESES[m - 1]}`;
};
const mesLargo = (mes) => {
    const [y, m] = String(mes || '').split('-').map(Number);
    return y && m ? new Date(y, m - 1, 1).toLocaleDateString('es-CL', { month: 'long', year: 'numeric' }) : '';
};

const inputClass = 'w-full px-3 py-2.5 rounded-lg bg-[var(--color-surface)] border border-[var(--glass-border)] text-[var(--color-text)] outline-none focus:border-[var(--color-primary)]';

const ICONO = { cash: Banknote, bank: Landmark, terminal: CreditCard, manual: WalletCards };
const SUBTIPO = {
    capital: 'Capital ingresado', loan: 'Préstamo recibido', other: 'Otro ingreso',
    owner: 'Retiro del dueño', loan_payment: 'Pago de préstamo', transfer: 'Traspaso', settle: 'Depósito del datáfono',
    // Fase 2: pagos hechos desde otras pantallas (el texto ya dice qué fue).
    purchase: 'Pago a proveedor', advance: 'Adelanto de sueldo', from_register: 'Desde la caja', to_register: 'A la caja',
};
// Movimientos que nacen en otra pantalla (Facturas, Compras, Personal, Caja).
const LIGADOS = new Set(['purchase', 'advance', 'from_register', 'to_register']);
const TIPOS_INGRESO = [['capital', 'Capital del dueño'], ['loan', 'Préstamo'], ['other', 'Otro ingreso']];
const TIPOS_SALIDA = [['owner', 'Retiro del dueño'], ['loan_payment', 'Pago de préstamo'], ['other', 'Otra salida']];

function Field({ label, children, nota }) {
    return (
        <label className="block space-y-1.5 text-sm text-[var(--color-text)]">
            <span className="text-xs text-[var(--color-text-muted)]">{label}</span>
            {children}
            {nota && <span className="block text-[11px] text-[var(--color-text-muted)]">{nota}</span>}
        </label>
    );
}

function Modal({ title, onClose, children, ancho = 'max-w-md' }) {
    return (
        <div className="fixed inset-0 z-50 bg-black/70 p-0 sm:p-4 flex items-end sm:items-center justify-center">
            <div className={`w-full ${ancho} max-h-[95vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-[var(--glass-border)] bg-[var(--color-background)] shadow-2xl`}>
                <div className="sticky top-0 z-10 flex items-center justify-between gap-3 p-4 sm:p-5 border-b border-[var(--glass-border)] bg-[var(--color-background)]">
                    <h2 className="font-bold text-lg text-[var(--color-text)]">{title}</h2>
                    <button type="button" onClick={onClose} className="p-2 rounded-lg hover:bg-[var(--glass-bg)] text-[var(--color-text-muted)]"><X size={18} /></button>
                </div>
                {children}
            </div>
        </div>
    );
}

function Botones({ onCancel, saving, texto, disabled, prueba }) {
    return (
        <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onCancel} className="px-4 py-2.5 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)]">Cancelar</button>
            <button data-prueba={prueba} disabled={saving || disabled} className="px-4 py-2.5 rounded-lg bg-[var(--color-primary)] text-black font-bold disabled:opacity-50">
                {saving ? 'Guardando…' : texto}
            </button>
        </div>
    );
}

// Texto de una línea del detalle de una cuenta.
function textoDe(x, money) {
    switch (x.tipo) {
        case 'apertura': return `Apertura de caja · ${x.usuario || ''}`;
        case 'cierre': return `Cierre de caja · ${x.usuario || ''}`;
        case 'tarjeta': return `Ventas con tarjeta · ${fechaDia(x.dia)} (${x.cantidad})`;
        case 'transferencia': return `Transferencias recibidas · ${fechaDia(x.dia)} (${x.cantidad})`;
        case 'gasto': return `Pago: ${x.texto || ''}`;
        case 'inicio': return x.sinCuadrar ? 'Desde aquí, sin cuadrar' : 'Cuadratura: punto de partida';
        case 'cuadratura': return `Cuadratura: contaste ${money(x.contado)}, el sistema decía ${money(x.sistema)}`;
        case 'movimiento': {
            const etiqueta = SUBTIPO[x.subtipo] || (x.monto >= 0 ? 'Plata agregada' : 'Plata sacada');
            if (x.subtipo === 'transfer' || x.subtipo === 'settle' || LIGADOS.has(x.subtipo)) return x.texto || etiqueta;
            if (!x.subtipo) return x.texto || etiqueta;
            return x.texto ? `${etiqueta} · ${x.texto}` : etiqueta;
        }
        default: return x.texto || '';
    }
}

export default function FondosPanel({
    companyId, currency, canManage, month, refresco, respaldo, onCambio, onNuevoFondo, onEditarFondo,
}) {
    const money = useCallback((v) => formatCurrency(Number(v) || 0, currency), [currency]);
    const [est, setEst] = useState(null);
    const [error, setError] = useState('');
    const [abierta, setAbierta] = useState(null);
    const [modal, setModal] = useState(null);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!companyId) return undefined;
        let vigente = true;
        setError('');
        dataApiCall('finance.fundsStatement', { companyId, month }).then((r) => {
            if (!vigente) return;
            if (r?.success) setEst(r);
            else { setEst((e) => e || { cuentas: [] }); setError(r?.error || 'No se pudieron cargar los fondos'); }
        });
        return () => { vigente = false; };
    }, [companyId, month, refresco]);

    const mutar = async (accion, payload, alTerminar) => {
        setSaving(true);
        setError('');
        const r = await dataApiCall(`finance.${accion}`, { companyId, ...payload });
        setSaving(false);
        if (!r?.success) { setError(r?.error || 'No se pudo guardar'); return null; }
        alTerminar?.(r);
        onCambio?.();
        return r;
    };

    const cuentas = useMemo(() => est?.cuentas || [], [est]);
    const paraMover = useMemo(() => cuentas.filter((c) => c.kind !== 'terminal' && c.activa), [cuentas]);
    const datafonos = useMemo(() => cuentas.filter((c) => c.kind === 'terminal' && c.activa), [cuentas]);

    if (est === null) {
        return <div className="py-16 flex justify-center text-[var(--color-text-muted)]"><RefreshCw className="animate-spin" /></div>;
    }
    // Sin la migración 0045 (entre el push y migrate-all): los fondos de antes.
    if (est.v2 === false) return respaldo;

    const t = est.totales || {};
    const esMesActual = est.mes === hoy().slice(0, 7);
    const disponibles = cuentas.filter((c) => c.kind !== 'terminal');
    const porCobrar = cuentas.filter((c) => c.kind === 'terminal');
    const cuenta = cuentas.find((c) => c.id === abierta) || null;
    const av = est.avisos || {};
    const hayAvisos = av.sinCuenta?.total > 0 || av.sinDatafono?.total > 0 || av.cajasAbiertas?.length
        || av.cierresSinMonto > 0 || av.diferencias?.length;

    const celda = (v, { signo = false, tono = '' } = {}) => {
        const n = Number(v) || 0;
        if (Math.abs(n) < 0.5) return <span className="text-[var(--color-text-muted)]">—</span>;
        return <span className={tono}>{signo && n > 0 ? '+' : ''}{money(n)}</span>;
    };
    const fila = (c) => {
        const Icono = ICONO[c.kind] || WalletCards;
        const sel = abierta === c.id;
        return (
            <tr key={c.id} data-prueba="fondo-fila" onClick={() => setAbierta(sel ? null : c.id)}
                className={`cursor-pointer border-t border-[var(--glass-border)] ${sel ? 'bg-[var(--color-primary)]/10' : 'hover:bg-[var(--glass-bg)]'}`}>
                <td className="px-3 py-3 min-w-[170px]">
                    <div className="flex items-start gap-2">
                        {sel ? <ChevronDown size={15} className="mt-0.5 shrink-0 text-[var(--color-primary)]" /> : <ChevronRight size={15} className="mt-0.5 shrink-0 text-[var(--color-text-muted)]" />}
                        <Icono size={15} className="mt-0.5 shrink-0 text-[var(--color-primary)]" />
                        <div className="min-w-0">
                            <p className="font-medium text-[var(--color-text)] leading-tight">{c.nombre}</p>
                            <div className="flex flex-wrap gap-1 mt-1">
                                {c.sinCuadrar && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400">Sin cuadrar</span>}
                                {!c.origenActivo && <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-500/20 text-[var(--color-text-muted)]">Desactivada</span>}
                                {!c.activa && <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-500/20 text-[var(--color-text-muted)]">Archivado</span>}
                            </div>
                        </div>
                    </div>
                </td>
                <td className="px-3 py-3 text-right whitespace-nowrap">{celda(c.inicio)}</td>
                <td className="px-3 py-3 text-right whitespace-nowrap">{celda(c.entro, { tono: 'text-green-400' })}</td>
                <td className="px-3 py-3 text-right whitespace-nowrap">{celda(c.salio, { tono: 'text-orange-400' })}</td>
                <td className="px-3 py-3 text-right whitespace-nowrap">{celda(c.descuadre, { signo: true, tono: c.descuadre < 0 ? 'text-red-400' : 'text-green-400' })}</td>
                <td className={`px-3 py-3 text-right whitespace-nowrap font-bold ${c.quedo < 0 ? 'text-red-400' : 'text-[var(--color-text)]'}`} data-prueba="fondo-quedo">{money(c.quedo)}</td>
            </tr>
        );
    };
    // En el celular, una tarjeta por cuenta con «Quedó» a la vista (en la tabla
    // quedaba al final, fuera de la pantalla).
    const tarjeta = (c) => {
        const Icono = ICONO[c.kind] || WalletCards;
        const sel = abierta === c.id;
        const dato = (titulo, v, opciones) => (
            <div className="min-w-0">
                <p className="text-[10px] uppercase tracking-wide text-[var(--color-text-muted)]">{titulo}</p>
                <p className="text-xs font-medium truncate">{celda(v, opciones)}</p>
            </div>
        );
        return (
            <button key={c.id} type="button" data-prueba="fondo-tarjeta" onClick={() => setAbierta(sel ? null : c.id)}
                className={`w-full text-left p-3 space-y-2 ${sel ? 'bg-[var(--color-primary)]/10' : ''}`}>
                <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex items-start gap-2">
                        <Icono size={16} className="mt-0.5 shrink-0 text-[var(--color-primary)]" />
                        <div className="min-w-0">
                            <p className="font-medium text-[var(--color-text)] leading-tight">{c.nombre}</p>
                            <div className="flex flex-wrap gap-1 mt-1">
                                {c.sinCuadrar && <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400">Sin cuadrar</span>}
                                {!c.origenActivo && <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-500/20 text-[var(--color-text-muted)]">Desactivada</span>}
                                {!c.activa && <span className="text-[10px] px-1.5 py-0.5 rounded bg-gray-500/20 text-[var(--color-text-muted)]">Archivado</span>}
                            </div>
                        </div>
                    </div>
                    <div className="text-right shrink-0">
                        <p className={`text-lg font-bold ${c.quedo < 0 ? 'text-red-400' : 'text-[var(--color-text)]'}`}>{money(c.quedo)}</p>
                        <p className="text-[10px] text-[var(--color-text-muted)] flex items-center justify-end gap-0.5">{sel ? 'Ocultar detalle' : 'Ver detalle'} {sel ? <ChevronDown size={11} /> : <ChevronRight size={11} />}</p>
                    </div>
                </div>
                <div className="grid grid-cols-4 gap-2">
                    {dato('Inicio', c.inicio)}
                    {dato('Entró', c.entro, { tono: 'text-green-400' })}
                    {dato('Salió', c.salio, { tono: 'text-orange-400' })}
                    {dato('Descuadre', c.descuadre, { signo: true, tono: c.descuadre < 0 ? 'text-red-400' : 'text-green-400' })}
                </div>
            </button>
        );
    };
    const subtotal = (titulo, x, prueba) => (
        <tr className="border-t border-[var(--glass-border)] bg-[var(--glass-bg)] font-semibold" data-prueba={prueba}>
            <td className="px-3 py-2.5 text-[var(--color-text)]">{titulo}</td>
            <td className="px-3 py-2.5 text-right whitespace-nowrap">{celda(x?.inicio)}</td>
            <td className="px-3 py-2.5 text-right whitespace-nowrap">{celda(x?.entro, { tono: 'text-green-400' })}</td>
            <td className="px-3 py-2.5 text-right whitespace-nowrap">{celda(x?.salio, { tono: 'text-orange-400' })}</td>
            <td className="px-3 py-2.5 text-right whitespace-nowrap">{celda(x?.descuadre, { signo: true, tono: x?.descuadre < 0 ? 'text-red-400' : 'text-green-400' })}</td>
            <td className="px-3 py-2.5 text-right whitespace-nowrap text-[var(--color-text)]">{money(x?.quedo)}</td>
        </tr>
    );

    const borrarMovimiento = (x) => {
        const msg = x.subtipo === 'settle' ? '¿Borrar este depósito del datáfono? También se borra su comisión en Gastos.'
            : x.subtipo === 'purchase' ? '¿Quitar este pago de los fondos? La factura sigue como pagada: solo deja de descontarse de esta cuenta (si fue un pago de varias facturas, se quitan todas).'
                : x.subtipo === 'advance' ? '¿Quitar este adelanto de los fondos? El adelanto sigue anotado en Personal: solo deja de descontarse de esta cuenta.'
                    : (x.subtipo === 'from_register' || x.subtipo === 'to_register') ? '¿Quitar este movimiento? En la caja sigue anotado: solo deja de contarse en esta cuenta.'
                        : x.grupo ? '¿Borrar este traspaso? Se borra de las dos cuentas.' : '¿Borrar este movimiento?';
        if (window.confirm(msg)) mutar('fundMovementDelete', { id: x.mov });
    };

    return (
        <div className="space-y-4" data-prueba="fondos-v2">
            <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-3">
                <p className="text-sm text-[var(--color-text-muted)] max-w-2xl">
                    Dónde está la plata del negocio en {mesLargo(est.mes)}: el efectivo que entregan las cajas, lo que llega a cada cuenta y lo que debe depositar cada datáfono.
                </p>
                {canManage && (
                    <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-2 lg:justify-end">
                        <button data-prueba="cuadrar" onClick={() => setModal({ tipo: 'cuadrar' })} className="col-span-2 sm:col-span-1 px-4 py-2.5 rounded-lg bg-[var(--color-primary)] text-black font-bold flex items-center justify-center gap-2">
                            <Scale size={16} /> Cuadrar fondos
                        </button>
                        {est.iniciado && (
                            <>
                                <button data-prueba="ingresar" onClick={() => setModal({ tipo: 'mov', kind: 'deposit' })} className="px-3 py-2.5 rounded-lg bg-green-500/10 text-green-400 text-sm font-semibold flex items-center justify-center gap-1.5">
                                    <ArrowDown size={15} /> Ingresar plata
                                </button>
                                <button onClick={() => setModal({ tipo: 'mov', kind: 'withdrawal' })} className="px-3 py-2.5 rounded-lg bg-orange-500/10 text-orange-400 text-sm font-semibold flex items-center justify-center gap-1.5">
                                    <ArrowUp size={15} /> Sacar plata
                                </button>
                                {paraMover.length > 1 && (
                                    <button data-prueba="traspaso" onClick={() => setModal({ tipo: 'traspaso' })} className="px-3 py-2.5 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] text-sm flex items-center justify-center gap-1.5">
                                        <ArrowLeftRight size={15} /> Mover entre cuentas
                                    </button>
                                )}
                                {datafonos.length > 0 && (
                                    <button data-prueba="deposito" onClick={() => setModal({ tipo: 'deposito' })} className="px-3 py-2.5 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] text-sm flex items-center justify-center gap-1.5">
                                        <HandCoins size={15} /> Llegó plata del datáfono
                                    </button>
                                )}
                            </>
                        )}
                        <button onClick={onNuevoFondo} className="px-3 py-2.5 rounded-lg border border-[var(--glass-border)] text-[var(--color-text-muted)] text-sm flex items-center justify-center gap-1.5">
                            <Plus size={15} /> Nuevo fondo
                        </button>
                    </div>
                )}
            </div>

            {error && <div className="p-3 rounded-lg border border-red-500/30 bg-red-500/10 text-red-400 text-sm">{error}</div>}

            {!est.iniciado && (
                <div className="glass-card p-5 sm:p-6 space-y-3 border border-[var(--color-primary)]/30" data-prueba="fondos-intro">
                    <h2 className="font-bold text-[var(--color-text)] flex items-center gap-2"><Scale size={18} className="text-[var(--color-primary)]" /> Empieza a llevar tus fondos</h2>
                    <p className="text-sm text-[var(--color-text-muted)]">
                        Cuenta cuánto hay hoy en efectivo, en cada cuenta y lo que te debe cada datáfono, y anótalo en «Cuadrar fondos». Desde ese momento se suman solos los cierres de caja, las transferencias y las ventas con tarjeta. Puedes volver a cuadrar cuando quieras.
                    </p>
                    {canManage && (
                        <button onClick={() => setModal({ tipo: 'cuadrar' })} className="px-4 py-2.5 rounded-lg bg-[var(--color-primary)] text-black font-bold inline-flex items-center gap-2">
                            <Scale size={16} /> Cuadrar fondos
                        </button>
                    )}
                </div>
            )}

            {cuentas.length > 0 && (
                <>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div className="glass-card p-4">
                            <p className="text-xs text-[var(--color-text-muted)]">Disponible</p>
                            <p className="text-xl font-bold text-[var(--color-text)]" data-prueba="total-disponible">{money(t.disponible?.quedo)}</p>
                            <p className="text-[11px] text-[var(--color-text-muted)]">Efectivo, cuentas y fondos</p>
                        </div>
                        <div className="glass-card p-4">
                            <p className="text-xs text-[var(--color-text-muted)]">Por cobrar</p>
                            <p className="text-xl font-bold text-sky-400" data-prueba="total-por-cobrar">{money(t.porCobrar?.quedo)}</p>
                            <p className="text-[11px] text-[var(--color-text-muted)]">Ventas con tarjeta sin depositar</p>
                        </div>
                        <div className="glass-card p-4">
                            <p className="text-xs text-[var(--color-text-muted)]">Total</p>
                            <p className="text-xl font-bold text-[var(--color-primary)]" data-prueba="total-fondos">{money(t.total?.quedo)}</p>
                            <p className="text-[11px] text-[var(--color-text-muted)]">Al cierre de {mesLargo(est.mes)}</p>
                        </div>
                    </div>

                    <div className="sm:hidden glass-card overflow-hidden divide-y divide-[var(--glass-border)]" data-prueba="fondos-tarjetas">
                        {disponibles.map(tarjeta)}
                        {porCobrar.length > 0 && <p className="px-3 pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-sky-400">Por cobrar · datáfonos</p>}
                        {porCobrar.map(tarjeta)}
                        <p className="px-3 py-2 text-[11px] text-[var(--color-text-muted)]">Inicio + Entró − Salió ± Descuadre = Quedó. Lo que quedó pasa al mes siguiente.</p>
                    </div>

                    <div className="hidden sm:block glass-card overflow-hidden">
                        <div className="overflow-x-auto">
                            <table className="w-full min-w-[640px] text-sm">
                                <thead>
                                    <tr className="text-xs text-[var(--color-text-muted)]">
                                        <th className="px-3 py-2.5 text-left font-medium">Cuenta</th>
                                        <th className="px-3 py-2.5 text-right font-medium">Inicio</th>
                                        <th className="px-3 py-2.5 text-right font-medium">Entró</th>
                                        <th className="px-3 py-2.5 text-right font-medium">Salió</th>
                                        <th className="px-3 py-2.5 text-right font-medium">Descuadre</th>
                                        <th className="px-3 py-2.5 text-right font-medium">Quedó</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {disponibles.map(fila)}
                                    {disponibles.length > 0 && porCobrar.length > 0 && subtotal('Disponible', t.disponible, 'subtotal-disponible')}
                                    {porCobrar.length > 0 && (
                                        <tr className="border-t border-[var(--glass-border)]">
                                            <td colSpan={6} className="px-3 pt-4 pb-1 text-xs font-semibold uppercase tracking-wide text-sky-400">Por cobrar · datáfonos</td>
                                        </tr>
                                    )}
                                    {porCobrar.map(fila)}
                                    {subtotal('Total', t.total, 'subtotal-total')}
                                </tbody>
                            </table>
                        </div>
                        <p className="px-3 py-2 text-[11px] text-[var(--color-text-muted)] border-t border-[var(--glass-border)]">
                            Inicio + Entró − Salió ± Descuadre = Quedó. Lo que quedó pasa al mes siguiente. Toca una cuenta para ver su detalle.
                        </p>
                    </div>
                </>
            )}

            {cuenta && (
                <div className="glass-card overflow-hidden" data-prueba="fondo-detalle">
                    <div className="p-4 border-b border-[var(--glass-border)] flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                            <h2 className="font-semibold text-[var(--color-text)]">{cuenta.nombre} · {mesLargo(est.mes)}</h2>
                            <p className="text-xs text-[var(--color-text-muted)]">
                                {cuenta.ultimaCuadratura ? `Última cuadratura: ${fechaHora(cuenta.ultimaCuadratura)}` : 'Sin cuadraturas todavía'}
                            </p>
                        </div>
                        <div className="flex gap-2">
                            {canManage && cuenta.kind === 'manual' && (
                                <button onClick={() => onEditarFondo?.({ id: cuenta.id, name: cuenta.nombre, active: cuenta.activa })} className="px-3 py-2 rounded-lg border border-[var(--glass-border)] text-[var(--color-text-muted)] text-xs flex items-center gap-1"><Edit3 size={14} /> Editar</button>
                            )}
                            <button onClick={() => setAbierta(null)} className="p-2 rounded-lg border border-[var(--glass-border)] text-[var(--color-text-muted)]"><X size={14} /></button>
                        </div>
                    </div>
                    {!cuenta.detalle.length ? (
                        <p className="p-8 text-center text-sm text-[var(--color-text-muted)]">Sin movimientos este mes.</p>
                    ) : (
                        <div className="divide-y divide-[var(--glass-border)] max-h-[480px] overflow-y-auto">
                            {cuenta.detalle.map((x, i) => {
                                const esConteo = x.tipo === 'cuadratura' || x.tipo === 'inicio';
                                const entra = x.monto >= 0;
                                return (
                                    <div key={`${x.tipo}-${x.t}-${i}`} className="p-3 sm:p-4 flex items-center justify-between gap-3">
                                        <div className="min-w-0">
                                            <p className="text-sm text-[var(--color-text)] break-words">{textoDe(x, money)}</p>
                                            <p className="text-xs text-[var(--color-text-muted)]">{x.dia && !x.usuario ? fechaDia(x.dia) : fechaHora(x.t)}</p>
                                        </div>
                                        <div className="flex items-center gap-2 shrink-0">
                                            <strong className={esConteo ? (x.tipo === 'inicio' ? 'text-[var(--color-text)]' : x.monto < 0 ? 'text-red-400' : 'text-green-400') : entra ? 'text-green-400' : 'text-[var(--color-text)]'}>
                                                {x.tipo === 'inicio' ? money(x.monto) : `${entra ? '+' : '−'}${money(Math.abs(x.monto))}`}
                                            </strong>
                                            {canManage && x.mov && (
                                                <button onClick={() => borrarMovimiento(x)} className="p-1 text-[var(--color-text-muted)] hover:text-red-400" title="Borrar"><Trash2 size={15} /></button>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            )}

            {hayAvisos && (
                <div className="glass-card p-4 space-y-3" data-prueba="fondos-avisos">
                    <h2 className="font-semibold text-[var(--color-text)] flex items-center gap-2"><AlertTriangle size={16} className="text-amber-400" /> Para revisar</h2>
                    <ul className="space-y-2 text-sm">
                        {av.sinCuenta?.total > 0 && (
                            <li className="text-[var(--color-text)]">
                                <b>Transferencias sin cuenta:</b> {money(av.sinCuenta.total)} ({av.sinCuenta.cantidad}). No se sabe a qué cuenta llegaron, así que no están en ninguna.
                            </li>
                        )}
                        {av.sinDatafono?.total > 0 && (
                            <li className="text-[var(--color-text)]">
                                <b>Cobros con tarjeta sin datáfono:</b> {money(av.sinDatafono.total)} ({av.sinDatafono.cantidad}). No están en ningún datáfono.
                            </li>
                        )}
                        {av.cajasAbiertas?.length > 0 && (
                            <li className="text-[var(--color-text)]">
                                <b>Cajas abiertas:</b> {av.cajasAbiertas.map((c) => `${c.usuario} (desde ${fechaHora(c.desde)})`).join(', ')}. Su efectivo entra a Fondos al cerrarlas.
                            </li>
                        )}
                        {av.cierresSinMonto > 0 && (
                            <li className="text-[var(--color-text)]"><b>Cierres sin monto contado:</b> {av.cierresSinMonto}. No sumaron efectivo.</li>
                        )}
                        {av.diferencias?.length > 0 && (
                            <li className="text-[var(--color-text)]">
                                <b>Diferencias al cerrar caja:</b>
                                <div className="mt-2 overflow-x-auto">
                                    <table className="w-full min-w-[320px] text-xs">
                                        <tbody>
                                            {av.diferencias.map((d) => (
                                                <tr key={d.caja} className="border-t border-[var(--glass-border)]">
                                                    <td className="py-1.5 pr-3 text-[var(--color-text-muted)] whitespace-nowrap">{fechaHora(d.t)}</td>
                                                    <td className="py-1.5 pr-3">{d.usuario}</td>
                                                    <td className={`py-1.5 text-right whitespace-nowrap font-semibold ${d.diferencia < 0 ? 'text-red-400' : 'text-green-400'}`}>
                                                        {d.diferencia < 0 ? `Faltó ${money(-d.diferencia)}` : `Sobró ${money(d.diferencia)}`}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </li>
                        )}
                    </ul>
                </div>
            )}

            {canManage && est.cuadraturas?.length > 0 && (
                <details className="glass-card p-4">
                    <summary className="cursor-pointer text-sm font-semibold text-[var(--color-text)]">Cuadraturas guardadas</summary>
                    <div className="mt-3 divide-y divide-[var(--glass-border)]">
                        {est.cuadraturas.map((c) => (
                            <div key={c.lote} className="py-2 flex items-center justify-between gap-3 text-sm">
                                <span className="text-[var(--color-text)]">{fechaHora(c.t)} · {c.cuentas} {c.cuentas === 1 ? 'cuenta' : 'cuentas'}</span>
                                <button onClick={() => window.confirm('¿Deshacer esta cuadratura? Los saldos vuelven a calcularse sin ella.') && mutar('fundCountDelete', { batch: c.lote })} className="px-2 py-1 rounded text-xs text-[var(--color-text-muted)] hover:text-red-400 flex items-center gap-1">
                                    <Trash2 size={13} /> Deshacer
                                </button>
                            </div>
                        ))}
                    </div>
                </details>
            )}

            {modal?.tipo === 'cuadrar' && (
                <CuadrarModal companyId={companyId} money={money} saving={saving} error={error}
                    onClose={() => setModal(null)}
                    onGuardar={(payload) => mutar('fundCount', payload, () => setModal(null))} />
            )}
            {modal?.tipo === 'mov' && (
                <MovimientoModal kind={modal.kind} cuentas={paraMover} money={money} conSaldo={esMesActual} saving={saving} error={error}
                    onClose={() => setModal(null)}
                    onGuardar={(data) => mutar('fundMovementAdd', { data }, () => setModal(null))} />
            )}
            {modal?.tipo === 'traspaso' && (
                <TraspasoModal cuentas={paraMover} money={money} conSaldo={esMesActual} saving={saving} error={error}
                    onClose={() => setModal(null)}
                    onGuardar={(data) => mutar('fundTransfer', { data }, () => setModal(null))} />
            )}
            {modal?.tipo === 'deposito' && (
                <DepositoModal companyId={companyId} datafonos={datafonos} cuentas={paraMover} money={money} conSaldo={esMesActual} saving={saving} error={error}
                    onClose={() => setModal(null)}
                    onGuardar={(data) => mutar('fundTerminalDeposit', { data }, () => setModal(null))} />
            )}
        </div>
    );
}

// ── Cuadrar fondos ───────────────────────────────────────────────────────

const AYUDA = {
    cash: 'Lo guardado, sin las cajas abiertas',
    bank: 'Saldo de la cartola',
    terminal: 'Lo vendido con tarjeta que aún no se deposita',
};

function CuadrarModal({ companyId, money, saving, error, onClose, onGuardar }) {
    const [cuando, setCuando] = useState(ahoraLocal());
    const [datos, setDatos] = useState(null);
    const [montos, setMontos] = useState({});
    const [errorCarga, setErrorCarga] = useState('');

    useEffect(() => {
        if (!cuando) return undefined;
        let vigente = true;
        setDatos(null);
        const espera = setTimeout(() => {
            dataApiCall('finance.fundsAt', { companyId, at: new Date(cuando).toISOString() }).then((r) => {
                if (!vigente) return;
                if (r?.success) { setDatos(r); setErrorCarga(''); } else setErrorCarga(r?.error || 'No se pudo calcular');
            });
        }, 350);
        return () => { vigente = false; clearTimeout(espera); };
    }, [companyId, cuando]);

    const clave = (l) => (l.fund_id ? `f${l.fund_id}` : `${l.kind}:${l.source_id}`);
    const lineas = datos?.lineas || [];
    const escritas = lineas.filter((l) => montos[clave(l)]?.escrito);
    const totalContado = escritas.reduce((s, l) => s + (Number(montos[clave(l)]?.valor) || 0), 0);
    const totalSistema = escritas.reduce((s, l) => s + (l.sistema === null ? 0 : Number(l.sistema) || 0), 0);
    const comparables = escritas.filter((l) => l.sistema !== null && !l.sinCuadrar);
    const descuadre = comparables.reduce((s, l) => s + (Number(montos[clave(l)]?.valor) || 0) - Number(l.sistema), 0);

    // InputMonto devuelve 0 tanto para «0» como para vacío: si el campo tiene algo
    // escrito se sabe por el texto (onInput), y el monto por onChange. Las dos
    // actualizaciones se combinan en cualquier orden.
    const poner = (l, cambios) => setMontos((m) => ({ ...m, [clave(l)]: { valor: 0, escrito: false, ...m[clave(l)], ...cambios } }));

    const guardar = (e) => {
        e.preventDefault();
        if (!escritas.length) return;
        onGuardar({
            at: new Date(cuando).toISOString(),
            lines: escritas.map((l) => ({ fund_id: l.fund_id, kind: l.kind, source_id: l.source_id, counted: Number(montos[clave(l)].valor) || 0 })),
        });
    };

    return (
        <Modal title="Cuadrar fondos" onClose={onClose} ancho="max-w-xl">
            <form className="p-4 sm:p-5 space-y-4" onSubmit={guardar} data-prueba="cuadrar-form">
                <p className="text-sm text-[var(--color-text-muted)]">
                    Anota cuánto hay de verdad en cada lugar. Desde ese momento se sigue sumando solo. Lo que dejes vacío no se cuadra.
                </p>
                <Field label="Fecha y hora de la cuadratura">
                    <input type="datetime-local" required max={ahoraLocal()} value={cuando} onChange={(e) => setCuando(e.target.value)} className={inputClass} data-prueba="cuadrar-cuando" />
                </Field>
                {datos?.cajasAbiertas?.length > 0 && (
                    <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-200 text-xs">
                        {datos.cajasAbiertas.length === 1 ? 'Hay una caja abierta' : `Hay ${datos.cajasAbiertas.length} cajas abiertas`} ({datos.cajasAbiertas.map((c) => c.usuario).join(', ')}). Su sencillo ya salió del efectivo y su plata entra al cerrarlas: no la cuentes.
                    </div>
                )}
                {errorCarga && <p className="text-sm text-red-400">{errorCarga}</p>}
                {!datos && !errorCarga ? (
                    <div className="py-8 flex justify-center text-[var(--color-text-muted)]"><RefreshCw className="animate-spin" size={18} /></div>
                ) : (
                    <div className="divide-y divide-[var(--glass-border)] rounded-xl border border-[var(--glass-border)]">
                        {lineas.map((l) => {
                            const m = montos[clave(l)];
                            const Icono = ICONO[l.kind] || WalletCards;
                            const dif = m?.escrito && l.sistema !== null && !l.sinCuadrar ? (Number(m.valor) || 0) - Number(l.sistema) : null;
                            return (
                                <div key={clave(l)} className="p-3 grid grid-cols-1 sm:grid-cols-[1fr_170px] gap-2 sm:items-center" data-prueba="cuadrar-linea">
                                    <div className="min-w-0">
                                        <p className="text-sm font-medium text-[var(--color-text)] flex items-center gap-1.5"><Icono size={14} className="text-[var(--color-primary)] shrink-0" /> {l.nombre}</p>
                                        {AYUDA[l.kind] && <p className="text-[11px] text-[var(--color-text-muted)]">{AYUDA[l.kind]}</p>}
                                        <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                                            {l.sistema === null || l.sinCuadrar ? 'Primera vez: sin saldo anterior' : <>El sistema dice <b className="text-[var(--color-text)]">{money(l.sistema)}</b></>}
                                            {l.sistema !== null && !l.sinCuadrar && (
                                                <button type="button" onClick={() => poner(l, { valor: Number(l.sistema) || 0, escrito: true })} className="ml-2 text-[var(--color-primary)] underline">Calza</button>
                                            )}
                                        </p>
                                        {dif !== null && (
                                            <p className={`text-xs font-semibold ${Math.abs(dif) < 1 ? 'text-green-400' : dif < 0 ? 'text-red-400' : 'text-green-400'}`}>
                                                {Math.abs(dif) < 1 ? 'Calza' : dif < 0 ? `Falta ${money(-dif)}` : `Sobra ${money(dif)}`}
                                            </p>
                                        )}
                                    </div>
                                    <InputMonto value={m?.valor ?? 0} placeholder="Sin cuadrar"
                                        onInput={(e) => poner(l, { escrito: e.target.value.trim() !== '' })}
                                        onChange={(n) => poner(l, { valor: n })}
                                        className={inputClass} data-prueba="cuadrar-monto" />
                                </div>
                            );
                        })}
                    </div>
                )}
                {escritas.length > 0 && (
                    <div className="rounded-xl bg-[var(--glass-bg)] p-3 text-sm space-y-1">
                        <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">Contado</span><b className="text-[var(--color-text)]">{money(totalContado)}</b></div>
                        {comparables.length > 0 && (
                            <>
                                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">El sistema decía</span><span className="text-[var(--color-text)]">{money(totalSistema)}</span></div>
                                <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">Descuadre</span>
                                    <b className={Math.abs(descuadre) < 1 ? 'text-green-400' : descuadre < 0 ? 'text-red-400' : 'text-green-400'}>{Math.abs(descuadre) < 1 ? 'Calza' : `${descuadre > 0 ? '+' : '−'}${money(Math.abs(descuadre))}`}</b>
                                </div>
                            </>
                        )}
                    </div>
                )}
                {error && <p className="text-sm text-red-400">{error}</p>}
                <Botones onCancel={onClose} saving={saving} texto="Guardar cuadratura" disabled={!escritas.length} prueba="cuadrar-guardar" />
            </form>
        </Modal>
    );
}

// ── Ingresar / sacar plata ───────────────────────────────────────────────

// El saldo al lado del nombre solo en el mes en curso: en un mes pasado, «quedó»
// es el saldo de ese mes, no el de hoy.
function SelectorCuenta({ cuentas, value, onChange, money, prueba, excluir = null, conSaldo = true }) {
    return (
        <select required value={value || ''} onChange={(e) => onChange(e.target.value)} className={inputClass} data-prueba={prueba}>
            <option value="" disabled>Elige una cuenta</option>
            {cuentas.filter((c) => String(c.id) !== String(excluir)).map((c) => (
                <option key={c.id} value={c.id}>{c.nombre}{conSaldo ? ` · ${money(c.quedo)}` : ''}</option>
            ))}
        </select>
    );
}

function MovimientoModal({ kind, cuentas, money, saving, error, onClose, onGuardar, conSaldo }) {
    const entra = kind === 'deposit';
    const tipos = entra ? TIPOS_INGRESO : TIPOS_SALIDA;
    const [f, setF] = useState({ fund_id: cuentas.length === 1 ? cuentas[0].id : '', subtype: tipos[0][0], amount: 0, movement_date: hoy(), description: '' });
    return (
        <Modal title={entra ? 'Ingresar plata' : 'Sacar plata'} onClose={onClose}>
            <form className="p-4 sm:p-5 space-y-4" data-prueba="mov-form" onSubmit={(e) => {
                e.preventDefault();
                if (!(Number(f.amount) > 0) || !f.fund_id) return;
                onGuardar({ ...f, kind });
            }}>
                <p className="text-sm text-[var(--color-text-muted)]">
                    {entra ? 'Plata que entra al negocio sin ser venta. No cambia la utilidad.' : 'Plata que sale del negocio sin ser un gasto. Los pagos de cuentas se anotan en Gastos.'}
                </p>
                <Field label={entra ? 'Entra a' : 'Sale de'}>
                    <SelectorCuenta cuentas={cuentas} value={f.fund_id} onChange={(v) => setF({ ...f, fund_id: v })} money={money} conSaldo={conSaldo} prueba="mov-cuenta" />
                </Field>
                <div className="grid grid-cols-3 gap-2">
                    {tipos.map(([valor, texto]) => (
                        <button key={valor} type="button" onClick={() => setF({ ...f, subtype: valor })}
                            className={`px-2 py-2.5 rounded-lg border text-xs font-semibold ${f.subtype === valor ? 'border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--color-primary)]' : 'border-[var(--glass-border)] text-[var(--color-text-muted)]'}`}>
                            {texto}
                        </button>
                    ))}
                </div>
                <Field label="Monto *">
                    <InputMonto required autoFocus value={f.amount} onChange={(n) => setF({ ...f, amount: n })} className={`${inputClass} text-lg font-bold`} data-prueba="mov-monto" />
                </Field>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Fecha *">
                        <input type="date" required max={hoy()} value={f.movement_date} onChange={(e) => setF({ ...f, movement_date: e.target.value })} className={inputClass} />
                    </Field>
                    <Field label="Detalle">
                        <input maxLength={200} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })}
                            placeholder={entra ? 'Ej: Préstamo Banco Estado' : 'Ej: Retiro de fin de mes'} className={inputClass} data-prueba="mov-detalle" />
                    </Field>
                </div>
                {error && <p className="text-sm text-red-400">{error}</p>}
                <Botones onCancel={onClose} saving={saving} texto={entra ? 'Ingresar' : 'Sacar'} disabled={!(Number(f.amount) > 0) || !f.fund_id} prueba="mov-guardar" />
            </form>
        </Modal>
    );
}

// ── Mover entre cuentas ──────────────────────────────────────────────────

function TraspasoModal({ cuentas, money, saving, error, onClose, onGuardar, conSaldo }) {
    const efectivo = cuentas.find((c) => c.kind === 'cash');
    const bancos = cuentas.filter((c) => c.kind === 'bank');
    const [f, setF] = useState({ from: efectivo?.id || '', to: bancos.length === 1 ? bancos[0].id : '', amount: 0, movement_date: hoy(), description: '' });
    const listo = Number(f.amount) > 0 && f.from && f.to && String(f.from) !== String(f.to);
    return (
        <Modal title="Mover entre cuentas" onClose={onClose}>
            <form className="p-4 sm:p-5 space-y-4" data-prueba="traspaso-form" onSubmit={(e) => { e.preventDefault(); if (listo) onGuardar(f); }}>
                <p className="text-sm text-[var(--color-text-muted)]">Por ejemplo, depositar el efectivo en el banco. El total no cambia.</p>
                <Field label="Sale de">
                    <SelectorCuenta cuentas={cuentas} value={f.from} onChange={(v) => setF({ ...f, from: v })} money={money} conSaldo={conSaldo} prueba="traspaso-desde" />
                </Field>
                <Field label="Entra a">
                    <SelectorCuenta cuentas={cuentas} value={f.to} onChange={(v) => setF({ ...f, to: v })} money={money} conSaldo={conSaldo} excluir={f.from} prueba="traspaso-hacia" />
                </Field>
                <Field label="Monto *">
                    <InputMonto required value={f.amount} onChange={(n) => setF({ ...f, amount: n })} className={`${inputClass} text-lg font-bold`} data-prueba="traspaso-monto" />
                </Field>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Fecha *">
                        <input type="date" required max={hoy()} value={f.movement_date} onChange={(e) => setF({ ...f, movement_date: e.target.value })} className={inputClass} />
                    </Field>
                    <Field label="Detalle">
                        <input maxLength={120} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="Ej: Depósito en caja vecina" className={inputClass} />
                    </Field>
                </div>
                {error && <p className="text-sm text-red-400">{error}</p>}
                <Botones onCancel={onClose} saving={saving} texto="Mover" disabled={!listo} prueba="traspaso-guardar" />
            </form>
        </Modal>
    );
}

// ── Llegó plata del datáfono ─────────────────────────────────────────────

function DepositoModal({ companyId, datafonos, cuentas, money, saving, error, onClose, onGuardar, conSaldo }) {
    const [maquina, setMaquina] = useState(datafonos.length === 1 ? datafonos[0].id : '');
    // A qué cuenta deposita cada datáfono: la última que se usó con él. Si no hay
    // y existe más de una cuenta, se pide elegir: nunca se supone.
    const bancos = cuentas.filter((c) => c.kind === 'bank');
    const ultimoDestino = (m) => {
        try { const v = localStorage.getItem(`fondos_destino_${companyId}_${m}`); return cuentas.some((c) => String(c.id) === v) ? v : ''; } catch { return ''; }
    };
    const [destino, setDestino] = useState(() => (maquina && ultimoDestino(maquina)) || (bancos.length === 1 ? bancos[0].id : ''));
    useEffect(() => { if (maquina) { const v = ultimoDestino(maquina); if (v) setDestino(v); } }, [maquina]); // eslint-disable-line react-hooks/exhaustive-deps
    const [pend, setPend] = useState(null);
    const [errorCarga, setErrorCarga] = useState('');
    const [marcados, setMarcados] = useState({});
    const [recibido, setRecibido] = useState(0);
    const [fecha, setFecha] = useState(hoy());

    useEffect(() => {
        if (!maquina) { setPend(null); return undefined; }
        let vigente = true;
        setPend(null);
        setErrorCarga('');
        dataApiCall('finance.fundTerminalPending', { companyId, fundId: maquina }).then((r) => {
            if (!vigente) return;
            if (!r?.success) { setErrorCarga(r?.error || 'No se pudo leer'); return; }
            setPend(r);
            // Por defecto, las ventas de ayer (llegan al día siguiente); si no hay,
            // lo más antiguo que falta.
            const lista = r.pendientes || [];
            const elegido = lista.find((p) => p.clave === ayer()) || lista[0];
            setMarcados(elegido ? { [elegido.clave]: elegido.monto } : {});
        });
        return () => { vigente = false; };
    }, [companyId, maquina]);

    const lista = pend?.pendientes || [];
    const bruto = lista.reduce((s, p) => s + (marcados[p.clave] !== undefined ? Number(marcados[p.clave]) || 0 : 0), 0);
    const comision = bruto - (Number(recibido) || 0);
    const cfg = pend?.comision;
    const esperada = cfg && (cfg.porcentaje > 0 || cfg.fijo > 0)
        ? lista.reduce((s, p) => {
            if (marcados[p.clave] === undefined) return s;
            const monto = Number(marcados[p.clave]) || 0;
            const fijo = p.cantidad && monto >= p.monto - 1 ? effectiveFixedFee(cfg.fijo, cfg.conIva) * p.cantidad : 0;
            return s + monto * effectiveRate(cfg.porcentaje, cfg.conIva) / 100 + fijo;
        }, 0)
        : null;
    const listo = maquina && destino && bruto > 0 && Number(recibido) > 0;

    const alternar = (p) => setMarcados((m) => {
        const n = { ...m };
        if (n[p.clave] !== undefined) delete n[p.clave]; else n[p.clave] = p.monto;
        return n;
    });

    return (
        <Modal title="Llegó plata del datáfono" onClose={onClose} ancho="max-w-lg">
            <form className="p-4 sm:p-5 space-y-4" data-prueba="deposito-form" onSubmit={(e) => {
                e.preventDefault();
                if (!listo) return;
                try { localStorage.setItem(`fondos_destino_${companyId}_${maquina}`, String(destino)); } catch { /* sin almacenamiento */ }
                onGuardar({
                    terminal: maquina, to: destino, received: recibido, movement_date: fecha,
                    items: lista.filter((p) => marcados[p.clave] !== undefined).map((p) => ({ clave: p.clave, monto: Number(marcados[p.clave]) || 0 })),
                });
            }}>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Datáfono">
                        <select required value={maquina} onChange={(e) => setMaquina(e.target.value)} className={inputClass} data-prueba="deposito-maquina">
                            <option value="" disabled>Elige el datáfono</option>
                            {datafonos.map((d) => <option key={d.id} value={d.id}>{d.nombre}</option>)}
                        </select>
                    </Field>
                    <Field label="Llegó a">
                        <SelectorCuenta cuentas={cuentas} value={destino} onChange={setDestino} money={money} conSaldo={conSaldo} prueba="deposito-destino" />
                    </Field>
                </div>
                {errorCarga && <p className="text-sm text-red-400">{errorCarga}</p>}
                {maquina && !pend && !errorCarga && <div className="py-6 flex justify-center text-[var(--color-text-muted)]"><RefreshCw className="animate-spin" size={18} /></div>}
                {pend && (
                    <div className="space-y-2">
                        <p className="text-xs text-[var(--color-text-muted)]">¿De qué ventas es este depósito?</p>
                        {!lista.length && <p className="text-sm text-[var(--color-text-muted)]">Este datáfono no tiene ventas por cobrar.</p>}
                        <div className="divide-y divide-[var(--glass-border)] rounded-xl border border-[var(--glass-border)]">
                            {lista.map((p) => {
                                const marcado = marcados[p.clave] !== undefined;
                                return (
                                    <div key={p.clave} className="p-3 space-y-2" data-prueba="deposito-dia">
                                        <label className="flex items-center justify-between gap-3 cursor-pointer">
                                            <span className="flex items-center gap-2 text-sm text-[var(--color-text)]">
                                                <input type="checkbox" checked={marcado} onChange={() => alternar(p)} className="w-4 h-4" />
                                                {p.clave === 'inicial' ? `Saldo al cuadrar (${fechaHora(p.desde)})` : `Ventas del ${fechaDia(p.clave, true)}`}
                                                {p.cantidad > 0 && <span className="text-xs text-[var(--color-text-muted)]">({p.cantidad})</span>}
                                            </span>
                                            <b className="text-sm text-[var(--color-text)] whitespace-nowrap">{money(p.monto)}</b>
                                        </label>
                                        {marcado && (
                                            <div className="pl-6">
                                                <Field label="Parte que cubre este depósito" nota={`Máximo ${money(p.monto)}`}>
                                                    <InputMonto value={marcados[p.clave]} onChange={(n) => setMarcados((m) => ({ ...m, [p.clave]: Math.min(n, p.monto) }))} className={inputClass} />
                                                </Field>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Monto que llegó *">
                        <InputMonto required value={recibido} onChange={setRecibido} className={`${inputClass} text-lg font-bold`} data-prueba="deposito-recibido" />
                    </Field>
                    <Field label="Fecha *">
                        <input type="date" required max={hoy()} value={fecha} onChange={(e) => setFecha(e.target.value)} className={inputClass} />
                    </Field>
                </div>
                {bruto > 0 && (
                    <div className="rounded-xl bg-[var(--glass-bg)] p-3 text-sm space-y-1" data-prueba="deposito-resumen">
                        <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">Ventas que cubre</span><b className="text-[var(--color-text)]">{money(bruto)}</b></div>
                        {Number(recibido) > 0 && (
                            <div className="flex justify-between">
                                <span className="text-[var(--color-text-muted)]">{comision >= 0 ? 'Comisión (va a Gastos)' : 'Llegó de más'}</span>
                                <b className={comision >= 0 ? 'text-orange-400' : 'text-green-400'}>
                                    {money(Math.abs(comision))}{bruto > 0 && comision >= 0 ? ` · ${(comision / bruto * 100).toFixed(2)}%` : ''}
                                </b>
                            </div>
                        )}
                        {esperada !== null && (
                            <div className="flex justify-between text-xs"><span className="text-[var(--color-text-muted)]">Comisión configurada del datáfono</span><span className="text-[var(--color-text)]">{money(esperada)}</span></div>
                        )}
                    </div>
                )}
                {error && <p className="text-sm text-red-400">{error}</p>}
                <Botones onCancel={onClose} saving={saving} texto="Registrar depósito" disabled={!listo} prueba="deposito-guardar" />
            </form>
        </Modal>
    );
}
