// Lo que el Asistente guarda (Fase 2, 2-dic-2026): conversaciones, recordatorios y
// memoria del negocio, en una sola ventana con tres pestañas.
//
// En el teléfono ocupa la pantalla entera; en el PC es una ventana al centro.
// Cada lista se pide al abrir su pestaña: nada de esto se carga si no se mira.

import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Trash2, Check, Clock, Loader2, MessageSquarePlus, Bell, BookMarked, History } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../store/useStore';
import { dataApiCall } from '../lib/dataApi';
import { formatInCompanyTime } from '../lib/dateHelpers';
import { fechaCorta } from '../lib/asistenteEjecutar';

const PESTANAS = [
    { id: 'chats', nombre: 'Conversaciones', icono: History },
    { id: 'recordatorios', nombre: 'Recordatorios', icono: Bell },
    { id: 'memoria', nombre: 'Memoria', icono: BookMarked },
];

const LARGO_NOTA = 280;
const SIN_TABLA = 'Esto se activa con la próxima actualización del sistema.';

const textoError = (r, porDefecto) => (r?.error === 'SIN_TABLA' ? SIN_TABLA : r?.error || porDefecto);

/** Borrar en dos toques: el primero pregunta, el segundo borra. */
const BotonBorrar = ({ onBorrar, etiqueta }) => {
    const [seguro, setSeguro] = useState(false);
    useEffect(() => {
        if (!seguro) return undefined;
        const t = setTimeout(() => setSeguro(false), 4000);
        return () => clearTimeout(t);
    }, [seguro]);
    return seguro ? (
        <button
            type="button"
            onClick={onBorrar}
            className="shrink-0 min-h-10 px-3 rounded-lg bg-red-600 text-white text-xs font-bold"
        >
            Sí, borrar
        </button>
    ) : (
        <button
            type="button"
            onClick={() => setSeguro(true)}
            aria-label={etiqueta}
            title={etiqueta}
            className="shrink-0 h-10 w-10 flex items-center justify-center rounded-lg text-[var(--color-text-muted)] hover:text-red-400 hover:bg-red-500/10"
        >
            <Trash2 size={16} />
        </button>
    );
};

const Vacio = ({ children }) => <p className="text-sm text-[var(--color-text-muted)] text-center py-8 px-4">{children}</p>;
const Nota = ({ children }) => <p className="text-[11px] text-[var(--color-text-muted)] leading-relaxed">{children}</p>;

// ── Conversaciones ───────────────────────────────────────────────────────

const Conversaciones = ({ companyId, zona, chatActual, onAbrir, onNueva, onBorrada }) => {
    const [lista, setLista] = useState(null);
    const [error, setError] = useState(null);

    useEffect(() => {
        let vigente = true;
        dataApiCall('asistente.chats', { companyId }).then((r) => {
            if (!vigente) return;
            if (r?.success) setLista(r.chats); else setError(textoError(r, 'No se pudieron cargar las conversaciones.'));
        });
        return () => { vigente = false; };
    }, [companyId]);

    const borrar = async (id) => {
        const r = await dataApiCall('asistente.borrarChat', { companyId, id });
        if (!r?.success) { setError(textoError(r, 'No se pudo borrar.')); return; }
        setLista((l) => l.filter((c) => c.id !== id));
        onBorrada(id);
    };

    const hoy = formatInCompanyTime(new Date(), zona, 'yyyy-MM-dd');
    const cuando = (iso) => (formatInCompanyTime(iso, zona, 'yyyy-MM-dd') === hoy
        ? `Hoy, ${formatInCompanyTime(iso, zona, 'HH:mm')}`
        : formatInCompanyTime(iso, zona, 'dd/MM/yyyy HH:mm'));

    return (
        <div className="space-y-3">
            <button
                type="button"
                onClick={onNueva}
                className="w-full min-h-11 flex items-center justify-center gap-2 rounded-xl bg-[var(--color-primary)] text-[var(--color-on-primary)] text-sm font-bold"
            >
                <MessageSquarePlus size={16} /> Nueva conversación
            </button>
            {error && <p className="text-xs text-red-400">{error}</p>}
            {!lista && !error && <Cargando />}
            {lista?.length === 0 && <Vacio>Todavía no hay conversaciones guardadas.</Vacio>}
            {lista?.length > 0 && (
                <ul className="space-y-2">
                    {lista.map((c) => (
                        <li key={c.id} className={`flex items-center gap-1 rounded-xl border ${c.id === chatActual
                            ? 'border-[var(--color-primary)]/60 bg-[var(--color-primary)]/10' : 'border-[var(--glass-border)] bg-[var(--glass-bg)]'}`}
                        >
                            <button type="button" onClick={() => onAbrir(c.id)} className="flex-1 min-w-0 min-h-11 text-left px-3 py-2">
                                <span className="block text-sm text-[var(--color-text)] truncate">{c.titulo}</span>
                                <span className="block text-[11px] text-[var(--color-text-muted)]">
                                    {c.id === chatActual ? 'Abierta ahora · ' : ''}{cuando(c.actualizada)}
                                </span>
                            </button>
                            <BotonBorrar onBorrar={() => borrar(c.id)} etiqueta="Borrar conversación" />
                        </li>
                    ))}
                </ul>
            )}
            <Nota>Se guardan las 30 últimas. Solo tú las ves.</Nota>
        </div>
    );
};

// ── Recordatorios ────────────────────────────────────────────────────────

const Recordatorios = ({ companyId, onCambio }) => {
    const [datos, setDatos] = useState(null);
    const [error, setError] = useState(null);
    const [ocupado, setOcupado] = useState(null);

    const cargar = useCallback(async () => {
        const r = await dataApiCall('asistente.recordatorios', { companyId });
        if (r?.success) { setDatos(r); setError(null); } else setError(textoError(r, 'No se pudieron cargar los recordatorios.'));
    }, [companyId]);
    useEffect(() => { cargar(); }, [cargar]);

    const hacer = async (accion, id) => {
        setOcupado(id);
        const r = await dataApiCall(`asistente.${accion}`, { companyId, id });
        setOcupado(null);
        if (!r?.success) { setError(textoError(r, 'No se pudo.')); return; }
        await cargar();
        onCambio();
    };

    if (error && !datos) return <p className="text-xs text-red-400">{error}</p>;
    if (!datos) return <Cargando />;

    const { hoy, recordatorios } = datos;
    const grupos = [
        ['Atrasados', recordatorios.filter((r) => r.dia < hoy)],
        ['Hoy', recordatorios.filter((r) => r.dia === hoy)],
        ['Próximos', recordatorios.filter((r) => r.dia > hoy)],
    ].filter(([, l]) => l.length);

    return (
        <div className="space-y-4">
            {error && <p className="text-xs text-red-400">{error}</p>}
            {!recordatorios.length && (
                <Vacio>No tienes recordatorios. Pídeselos al asistente: «recuérdame el viernes pagar la luz».</Vacio>
            )}
            {grupos.map(([titulo, lista]) => (
                <section key={titulo} className="space-y-2">
                    <h3 className={`text-xs font-bold uppercase tracking-wide ${titulo === 'Atrasados' ? 'text-red-400' : 'text-[var(--color-text-muted)]'}`}>{titulo}</h3>
                    <ul className="space-y-2">
                        {lista.map((r) => (
                            <li key={r.id} className="rounded-xl border border-[var(--glass-border)] bg-[var(--glass-bg)] p-3 space-y-2">
                                <div className="flex items-start gap-2">
                                    <div className="flex-1 min-w-0">
                                        <p className="text-sm text-[var(--color-text)] break-words">{r.texto}</p>
                                        <p className="text-[11px] text-[var(--color-text-muted)]">
                                            {fechaCorta(r.dia)}{r.hora ? `, ${r.hora}` : ''}
                                            {r.repite ? ` · ${r.repite === 'diario' ? 'todos los días' : r.repite === 'semanal' ? 'cada semana' : 'cada mes'}` : ''}
                                        </p>
                                    </div>
                                    <BotonBorrar onBorrar={() => hacer('borrarRecordatorio', r.id)} etiqueta="Borrar recordatorio" />
                                </div>
                                {/* Marcar o pasar a mañana: solo cuando ya le tocó. */}
                                {r.dia <= hoy && (
                                    <div className="flex flex-wrap gap-2">
                                        <button
                                            type="button"
                                            disabled={ocupado === r.id}
                                            onClick={() => hacer('recordatorioHecho', r.id)}
                                            className="min-h-10 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[var(--color-primary)] text-[var(--color-on-primary)] text-xs font-bold disabled:opacity-50"
                                        >
                                            <Check size={14} /> Hecho
                                        </button>
                                        <button
                                            type="button"
                                            disabled={ocupado === r.id}
                                            onClick={() => hacer('posponerRecordatorio', r.id)}
                                            className="min-h-10 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[var(--glass-border)] text-xs font-semibold text-[var(--color-text-muted)] hover:text-[var(--color-text)] disabled:opacity-50"
                                        >
                                            <Clock size={14} /> Mañana
                                        </button>
                                    </div>
                                )}
                            </li>
                        ))}
                    </ul>
                </section>
            ))}
            <Nota>Aparecen el día que corresponde, aquí y en la tarjeta del Dashboard. Todavía no avisan con la app cerrada.</Nota>
        </div>
    );
};

// ── Memoria ──────────────────────────────────────────────────────────────

const Memoria = ({ companyId, zona }) => {
    const [datos, setDatos] = useState(null);
    const [error, setError] = useState(null);
    const [nueva, setNueva] = useState('');
    const [guardando, setGuardando] = useState(false);

    const cargar = useCallback(async () => {
        const r = await dataApiCall('asistente.notas', { companyId });
        if (r?.success) { setDatos(r); setError(null); } else setError(textoError(r, 'No se pudo cargar la memoria.'));
    }, [companyId]);
    useEffect(() => { cargar(); }, [cargar]);

    const agregar = async (e) => {
        e.preventDefault();
        if (!nueva.trim() || guardando) return;
        setGuardando(true);
        const r = await dataApiCall('asistente.anotar', { companyId, texto: nueva });
        setGuardando(false);
        if (!r?.success) { setError(textoError(r, 'No se pudo guardar.')); return; }
        setNueva('');
        cargar();
    };

    const borrar = async (id) => {
        const r = await dataApiCall('asistente.olvidarNota', { companyId, id });
        if (!r?.success) { setError(textoError(r, 'No se pudo borrar.')); return; }
        cargar();
    };

    if (error && !datos) return <p className="text-xs text-red-400">{error}</p>;
    if (!datos) return <Cargando />;

    const { notas, puedeEditar, maximo } = datos;
    return (
        <div className="space-y-3">
            <Nota>
                Lo que el asistente tiene presente al responderle a cualquiera en esta sucursal.
                Pídeselo en el chat («acuérdate de que Coca-Cola viene los martes») o escríbelo aquí.
            </Nota>
            {error && <p className="text-xs text-red-400">{error}</p>}
            {puedeEditar && notas.length < maximo && (
                <form onSubmit={agregar} className="space-y-2">
                    <textarea
                        value={nueva}
                        onChange={(e) => setNueva(e.target.value)}
                        maxLength={LARGO_NOTA}
                        rows={2}
                        placeholder="Ej.: El pan se le pide a Panadería Sur con un día de anticipación"
                        className="w-full resize-none bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-xl px-3 py-2 text-sm text-[var(--color-text)] focus:outline-none focus:border-[var(--color-primary)]"
                    />
                    <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-[var(--color-text-muted)]">Máximo {LARGO_NOTA} caracteres</span>
                        <button
                            type="submit"
                            disabled={!nueva.trim() || guardando}
                            className="min-h-10 px-4 rounded-lg bg-[var(--color-primary)] text-[var(--color-on-primary)] text-xs font-bold disabled:opacity-50"
                        >
                            {guardando ? 'Guardando…' : 'Guardar'}
                        </button>
                    </div>
                </form>
            )}
            {!notas.length && <Vacio>Todavía no hay nada anotado.</Vacio>}
            {notas.length > 0 && (
                <ul className="space-y-2">
                    {notas.map((n) => (
                        <li key={n.id} className="flex items-start gap-2 rounded-xl border border-[var(--glass-border)] bg-[var(--glass-bg)] p-3">
                            <div className="flex-1 min-w-0">
                                <p className="text-sm text-[var(--color-text)] break-words">{n.texto}</p>
                                <p className="text-[11px] text-[var(--color-text-muted)]">
                                    {n.autor ? `${n.autor} · ` : ''}{formatInCompanyTime(n.creada, zona, 'dd/MM/yyyy')}
                                </p>
                            </div>
                            {puedeEditar && <BotonBorrar onBorrar={() => borrar(n.id)} etiqueta="Borrar de la memoria" />}
                        </li>
                    ))}
                </ul>
            )}
            {!puedeEditar && <Nota>Solo el dueño o un administrador puede cambiar la memoria.</Nota>}
            {puedeEditar && <Nota>{notas.length} de {maximo}.</Nota>}
        </div>
    );
};

const Cargando = () => (
    <p className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--color-text-muted)]">
        <Loader2 size={14} className="animate-spin" /> Cargando…
    </p>
);

// ── La ventana ───────────────────────────────────────────────────────────

export default function AsistentePanel({ pestana, onPestana, onCerrar, chatActual, onAbrirChat, onNuevaChat, onChatBorrado, onRecordatorios }) {
    const { companyId, zona } = useStore(useShallow((s) => ({ companyId: s.activeCompanyId, zona: s.currentCompanyTimezone })));

    useEffect(() => {
        const alTeclado = (e) => { if (e.key === 'Escape') onCerrar(); };
        document.addEventListener('keydown', alTeclado);
        return () => document.removeEventListener('keydown', alTeclado);
    }, [onCerrar]);

    return createPortal(
        <div
            className="fixed inset-0 z-[220] flex items-stretch sm:items-center justify-center bg-black/70 sm:p-4"
            onClick={(e) => { if (e.target === e.currentTarget) onCerrar(); }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-label="Lo que guarda el asistente"
                className="glass-card modal-solido w-full sm:max-w-lg h-full sm:h-auto sm:max-h-[85vh] flex flex-col rounded-none sm:rounded-2xl"
            >
                {/* Las pestañas van en su propia fila, a todo el ancho: al lado de la X
                    no entraba «Conversaciones» en un teléfono de 360 px. */}
                <div className="p-3 pb-2 space-y-2 border-b border-[var(--glass-border)]">
                    <div className="flex items-center gap-2">
                        <h2 className="flex-1 min-w-0 truncate text-base font-bold text-[var(--color-text)]">Lo que recuerda el asistente</h2>
                        <button
                            type="button"
                            onClick={onCerrar}
                            aria-label="Cerrar"
                            className="h-10 w-10 shrink-0 flex items-center justify-center rounded-lg text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                        >
                            <X size={18} />
                        </button>
                    </div>
                    <div className="grid grid-cols-3 gap-1 rounded-xl bg-[var(--glass-bg)] p-1" role="tablist">
                        {PESTANAS.map(({ id, nombre, icono }) => (
                            <button
                                key={id}
                                type="button"
                                role="tab"
                                aria-selected={pestana === id}
                                onClick={() => onPestana(id)}
                                className={`min-h-10 flex items-center justify-center gap-1.5 rounded-lg px-1 text-[11px] min-[400px]:text-xs font-semibold ${pestana === id
                                    ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)]' : 'text-[var(--color-text-muted)] hover:text-[var(--color-text)]'}`}
                            >
                                {React.createElement(icono, { size: 14, className: 'shrink-0 hidden min-[440px]:block' })}
                                <span className="truncate">{nombre}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className="flex-1 overflow-y-auto p-3">
                    {pestana === 'chats' && (
                        <Conversaciones companyId={companyId} zona={zona} chatActual={chatActual} onAbrir={onAbrirChat} onNueva={onNuevaChat} onBorrada={onChatBorrado} />
                    )}
                    {pestana === 'recordatorios' && <Recordatorios companyId={companyId} onCambio={onRecordatorios} />}
                    {pestana === 'memoria' && <Memoria companyId={companyId} zona={zona} />}
                </div>
            </div>
        </div>,
        document.body,
    );
}
