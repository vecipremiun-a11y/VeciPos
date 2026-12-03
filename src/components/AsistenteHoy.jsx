import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sparkles, RefreshCw, ChevronDown, ChevronUp, ArrowRight, Loader2, MessageCircle, Bell, Check, Clock } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../store/useStore';
import { usePermissions } from '../hooks/usePermissions';
import { useCompanyFeatures } from '../hooks/useCompanyFeatures';
import { dataApiCall } from '../lib/dataApi';
import { formatInCompanyTime } from '../lib/dateHelpers';
import { fechaCorta } from '../lib/asistenteEjecutar';

// La revisión diaria del Asistente IA, arriba del Dashboard.
//
// Los avisos llegan ya calculados del servidor (api/_lib/asistenteDiario.js) y se
// muestran de inmediato. El párrafo de la IA llega después, aparte: si OpenAI no
// responde, la tarjeta sirve igual.
//
// Quién la ve lo decide el servidor; acá solo se evita pedirla de más.

const A_LA_VISTA = 3;
const CLAVE_OCULTO = 'asistente_hoy_oculto';

const COLOR = {
    urgente: 'bg-red-500',
    atencion: 'bg-amber-500',
    bueno: 'bg-green-500',
    info: 'bg-blue-500',
};
const NIVEL = { urgente: 'Urgente', atencion: 'Para revisar', bueno: 'Buena noticia', info: 'Información' };

const DESTINO = {
    '/orders': 'Ir a Pedido',
    '/administration': 'Ir a Administración',
    '/inventory': 'Ir a Productos',
    '/clients': 'Ir a Clientes',
    '/personal': 'Ir a Personal',
    '/reports/expiring': 'Ir a Vencimientos',
    '/reports/closures': 'Ir a Cierre de Caja',
    '/reports/invoice-payments': 'Ir a Pagos Facturas',
    '/reports/sales-analytics': 'Ir a Análisis de Ventas',
};

// Lo último que se mostró por empresa: al volver al Dashboard la tarjeta aparece
// al instante, sin parpadear mientras se vuelve a pedir.
const ultimo = new Map();

const leerOculto = () => { try { return localStorage.getItem(CLAVE_OCULTO); } catch { return null; } };
const guardarOculto = (v) => {
    try {
        if (v) localStorage.setItem(CLAVE_OCULTO, v); else localStorage.removeItem(CLAVE_OCULTO);
    } catch { /* sin almacenamiento: solo no se recuerda */ }
};

const saludo = (hora) => (hora < 12 ? 'Buenos días' : hora < 20 ? 'Buenas tardes' : 'Buenas noches');

const Aviso = ({ aviso, onIr }) => {
    const [abierto, setAbierto] = useState(false);
    const tieneMas = aviso.items?.length > 0 || DESTINO[aviso.ruta];
    return (
        <li className="rounded-xl border border-[var(--glass-border)] bg-[var(--glass-bg)] overflow-hidden" data-prueba="aviso">
            <button
                type="button"
                onClick={() => tieneMas && setAbierto((v) => !v)}
                aria-expanded={tieneMas ? abierto : undefined}
                className="w-full min-h-11 flex items-start gap-3 text-left p-3"
            >
                <span className={`mt-1.5 h-2.5 w-2.5 rounded-full shrink-0 ${COLOR[aviso.nivel] || COLOR.info}`}>
                    <span className="sr-only">{NIVEL[aviso.nivel]}</span>
                </span>
                <span className="flex-1 min-w-0">
                    <span className="block text-sm font-semibold text-[var(--color-text)] break-words">{aviso.titulo}</span>
                    {aviso.detalle && <span className="block text-xs text-[var(--color-text-muted)] mt-0.5 break-words">{aviso.detalle}</span>}
                </span>
                {tieneMas && (abierto
                    ? <ChevronUp size={18} className="mt-0.5 shrink-0 text-[var(--color-text-muted)]" />
                    : <ChevronDown size={18} className="mt-0.5 shrink-0 text-[var(--color-text-muted)]" />)}
            </button>
            {abierto && (
                <div className="px-3 pb-3 pl-[34px] space-y-2">
                    {aviso.items?.length > 0 && (
                        <ul className="space-y-1.5">
                            {aviso.items.map((item, i) => (
                                <li key={i} className="text-xs text-[var(--color-text)] break-words">{item}</li>
                            ))}
                        </ul>
                    )}
                    {DESTINO[aviso.ruta] && (
                        <button
                            type="button"
                            onClick={() => onIr(aviso.ruta)}
                            className="min-h-10 inline-flex items-center gap-1.5 text-xs font-bold text-[var(--color-primary)]"
                        >
                            {DESTINO[aviso.ruta]} <ArrowRight size={14} />
                        </button>
                    )}
                </div>
            )}
        </li>
    );
};

// Los recordatorios de hoy y los atrasados (Fase 2). Se marcan o se pasan a mañana
// desde acá mismo, sin abrir el asistente.
const Recordatorios = ({ lista, hoy, onHacer, ocupado }) => (
    <section className="space-y-2" data-prueba="recordatorios" aria-label="Recordatorios">
        <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-[var(--color-text-muted)]">
            <Bell size={14} /> Recordatorios
        </h3>
        <ul className="space-y-2">
            {lista.map((r) => (
                <li key={r.id} className="rounded-xl border border-[var(--glass-border)] bg-[var(--glass-bg)] p-3 flex flex-wrap items-center gap-2">
                    <span className="flex-1 min-w-[10rem]">
                        <span className="block text-sm font-semibold text-[var(--color-text)] break-words">{r.texto}</span>
                        <span className={`block text-xs ${r.dia < hoy ? 'text-red-400' : 'text-[var(--color-text-muted)]'}`}>
                            {r.dia < hoy ? `Era para el ${fechaCorta(r.dia)}` : 'Hoy'}{r.hora ? `, ${r.hora}` : ''}
                        </span>
                    </span>
                    <span className="flex gap-2">
                        <button
                            type="button"
                            onClick={() => onHacer('recordatorioHecho', r.id)}
                            disabled={ocupado === r.id}
                            className="min-h-10 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-primary)] text-[var(--color-on-primary)] text-xs font-bold disabled:opacity-50"
                        >
                            <Check size={14} /> Hecho
                        </button>
                        <button
                            type="button"
                            onClick={() => onHacer('posponerRecordatorio', r.id)}
                            disabled={ocupado === r.id}
                            className="min-h-10 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--glass-border)] text-xs font-semibold text-[var(--color-text-muted)] hover:text-[var(--color-text)] disabled:opacity-50"
                        >
                            <Clock size={14} /> Mañana
                        </button>
                    </span>
                </li>
            ))}
        </ul>
    </section>
);

const Tarjeta = () => {
    const navigate = useNavigate();
    const { companyId, nombre, zona } = useStore(useShallow((s) => ({
        companyId: s.activeCompanyId,
        nombre: s.currentUser?.name,
        zona: s.currentCompanyTimezone,
    })));

    const [datos, setDatos] = useState(() => ultimo.get(companyId) || null);
    const [revisando, setRevisando] = useState(false);
    const [redactando, setRedactando] = useState(false);
    const [error, setError] = useState(null);
    const [verTodo, setVerTodo] = useState(false);
    const [oculto, setOculto] = useState(leerOculto);
    const [recordatorios, setRecordatorios] = useState(null);   // { hoy, lista }
    const [ocupado, setOcupado] = useState(null);
    const vigente = useRef(companyId);   // si cambia la empresa, se descarta lo que llegue tarde

    const mostrar = useCallback((empresa, d) => {
        ultimo.set(empresa, d);
        if (vigente.current === empresa) setDatos(d);
    }, []);

    const redactar = useCallback(async (empresa, base) => {
        setRedactando(true);
        try {
            const r = await fetch('/api/ai/resumen', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ companyId: empresa }),
            });
            const d = await r.json();
            // Si mientras tanto se revisó de nuevo, este párrafo ya es viejo.
            if (d?.success && ultimo.get(empresa)?.revisado === base.revisado) {
                mostrar(empresa, { ...base, resumen: d.resumen });
            }
        } catch { /* sin párrafo: quedan los avisos */ } finally {
            setRedactando(false);
        }
    }, [mostrar]);

    // Son de cada persona y cambian durante el día: se piden aparte de la revisión,
    // que es de la empresa y queda guardada.
    const cargarRecordatorios = useCallback(async (empresa) => {
        const r = await dataApiCall('asistente.recordatorios', { companyId: empresa, soloHastaHoy: true });
        if (vigente.current === empresa) setRecordatorios(r?.success && Array.isArray(r.recordatorios) ? { hoy: r.hoy, lista: r.recordatorios } : null);
    }, []);

    const cargar = useCallback(async (empresa, forzar = false) => {
        if (!empresa) return;
        setRevisando(true);
        setError(null);
        cargarRecordatorios(empresa);
        const r = await dataApiCall('asistente.hoy', { companyId: empresa, forzar });
        if (vigente.current !== empresa) return;
        setRevisando(false);
        if (!r?.success) {
            if (forzar) setError('No se pudo revisar ahora. Intenta de nuevo en un momento.');
            return;
        }
        mostrar(empresa, r);
        if (r.guardada && r.resumen == null && r.hallazgos.length > 0) redactar(empresa, r);
    }, [mostrar, redactar, cargarRecordatorios]);

    useEffect(() => {
        vigente.current = companyId;
        setDatos(ultimo.get(companyId) || null);
        setVerTodo(false);
        setRecordatorios(null);
        cargar(companyId);
    }, [companyId, cargar]);

    // La app suele quedar abierta de un día para otro: al volver, si ya es otro
    // día, se revisa de nuevo.
    useEffect(() => {
        const alVolver = () => {
            if (document.visibilityState !== 'visible') return;
            const dia = ultimo.get(companyId)?.dia;
            if (dia && dia !== formatInCompanyTime(new Date(), zona, 'yyyy-MM-dd')) cargar(companyId);
        };
        document.addEventListener('visibilitychange', alVolver);
        return () => document.removeEventListener('visibilitychange', alVolver);
    }, [companyId, zona, cargar]);

    const hacerRecordatorio = async (accion, id) => {
        setOcupado(id);
        const r = await dataApiCall(`asistente.${accion}`, { companyId, id });
        setOcupado(null);
        if (r?.success) setRecordatorios((x) => x && { ...x, lista: x.lista.filter((i) => i.id !== id) });
        else setError(r?.error || 'No se pudo actualizar el recordatorio.');
    };

    if (!datos) return null;

    const { hallazgos, resumen } = datos;
    const marca = `${companyId}:${datos.dia}`;
    const plegada = oculto === marca;
    const alternar = () => {
        const nuevo = plegada ? null : marca;
        setOculto(nuevo);
        guardarOculto(nuevo);
    };
    const lista = verTodo ? hallazgos : hallazgos.slice(0, A_LA_VISTA);
    const hora = Number(formatInCompanyTime(new Date(), zona, 'H')) || 0;
    const primerNombre = String(nombre || '').trim().split(/\s+/)[0];

    return (
        <section className="glass-card p-4" data-prueba="asistente-hoy" aria-label="Revisión diaria del asistente">
            <div className="flex items-center gap-3">
                <Sparkles size={20} className="text-[var(--color-primary)] shrink-0" />
                <div className="flex-1 min-w-0">
                    <h2 className="text-base font-bold text-[var(--color-text)] truncate">
                        {saludo(hora)}{primerNombre ? `, ${primerNombre}` : ''}
                    </h2>
                    <p className="text-xs text-[var(--color-text-muted)]">
                        Revisado a las {formatInCompanyTime(datos.revisado, zona, 'HH:mm')}
                    </p>
                </div>
                <button
                    type="button"
                    onClick={() => cargar(companyId, true)}
                    disabled={revisando}
                    title="Revisar de nuevo"
                    aria-label="Revisar de nuevo"
                    className="h-10 w-10 shrink-0 flex items-center justify-center rounded-xl text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--glass-bg)] disabled:opacity-40"
                >
                    <RefreshCw size={18} className={revisando ? 'animate-spin' : ''} />
                </button>
                <button
                    type="button"
                    onClick={alternar}
                    title={plegada ? 'Mostrar' : 'Ocultar por hoy'}
                    aria-label={plegada ? 'Mostrar' : 'Ocultar por hoy'}
                    aria-expanded={!plegada}
                    className="h-10 w-10 shrink-0 flex items-center justify-center rounded-xl text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--glass-bg)]"
                >
                    {plegada ? <ChevronDown size={20} /> : <ChevronUp size={20} />}
                </button>
            </div>

            {!plegada && (
                <div className="mt-3 space-y-3">
                    {error && <p className="text-xs text-red-400">{error}</p>}

                    {resumen
                        ? <p className="text-sm leading-relaxed text-[var(--color-text)] break-words" data-prueba="resumen">{resumen}</p>
                        : redactando && (
                            <p className="flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
                                <Loader2 size={14} className="animate-spin" /> Preparando el resumen…
                            </p>
                        )}

                    {recordatorios?.lista.length > 0 && (
                        <Recordatorios lista={recordatorios.lista} hoy={recordatorios.hoy} onHacer={hacerRecordatorio} ocupado={ocupado} />
                    )}

                    {hallazgos.length === 0
                        ? <p className="text-sm text-[var(--color-text-muted)]">Todo en orden. No hay nada que avisar por ahora.</p>
                        : <ul className="space-y-2">{lista.map((a) => <Aviso key={a.tipo} aviso={a} onIr={navigate} />)}</ul>}

                    <div className="flex flex-wrap gap-2">
                        {hallazgos.length > A_LA_VISTA && (
                            <button
                                type="button"
                                onClick={() => setVerTodo((v) => !v)}
                                className="min-h-10 px-3 rounded-xl border border-[var(--glass-border)] text-xs font-semibold text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                            >
                                {verTodo ? 'Ver menos' : `Ver los ${hallazgos.length} avisos`}
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => navigate('/asistente')}
                            className="min-h-10 px-3 rounded-xl border border-[var(--glass-border)] inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                        >
                            <MessageCircle size={14} /> Preguntar al asistente
                        </button>
                    </div>
                </div>
            )}
        </section>
    );
};

const AsistenteHoy = () => {
    const { isSuperAdmin } = usePermissions();
    const { hasApp } = useCompanyFeatures();
    if (!isSuperAdmin || !hasApp('ia')) return null;
    return <Tarjeta />;
};

export default AsistenteHoy;
