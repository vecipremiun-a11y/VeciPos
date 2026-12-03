import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles, Send, AlertTriangle, Loader2, Mic, MicOff, ImagePlus, X, MessageSquarePlus, History, Bell, BookMarked } from 'lucide-react';
import { useStore } from '../store/useStore';
import { useShallow } from 'zustand/react/shallow';
import { hayConexion, alCambiarConexion } from '../lib/conectividad';
import { hayDictado, iniciarDictado, achicarImagen } from '../lib/dictado';
import { ejecutarPropuesta, respuestaCorta } from '../lib/asistenteEjecutar';
import { dataApiCall } from '../lib/dataApi';
import { formatInCompanyTime } from '../lib/dateHelpers';
import AsistentePanel from '../components/AsistentePanel';

// Asistente IA: preguntarle al negocio en castellano.
//
// La pantalla es deliberadamente tonta. Toda la lógica que importa —licencia,
// cupo, ritmo, qué se puede consultar y preparar— vive en el servidor
// (api/ai/consultar.js), porque acá controla gasto real y el navegador no es
// una fuente confiable para eso.

const SUGERENCIAS = [
    '¿Cuánto vendí hoy?',
    '¿Quiénes trabajan hoy?',
    '¿Qué tengo que pagar esta semana?',
    '¿Qué se me está por acabar?',
    'Crear un producto',
    'Hacer un pedido a un proveedor',
];

// Cuántos mensajes anteriores se mandan: con 6 se perdía a mitad de un pedido.
const MAX_HISTORIAL = 16;

// La IA marca lo importante entre **asteriscos**. Solo eso: nada de HTML suyo.
const conNegrita = (texto) => String(texto).split(/\*\*(.+?)\*\*/g)
    .map((parte, i) => (i % 2 ? <strong key={i}>{parte}</strong> : parte));

// ── Conversaciones guardadas (Fase 2) ────────────────────────────────────
//
// Hasta la v3.3 la conversación se borraba al salir de la pantalla. Ahora se guarda
// en el servidor (api/_lib/asistenteMemoria.js), entera cada vez y sin las fotos.
// Al volver el mismo día sigue la misma; otro día parte una nueva y la anterior
// queda en Conversaciones. La propuesta sin confirmar NO se guarda: al volver, los
// datos pudieron cambiar, y la IA la prepara de nuevo.

// La abierta por empresa y usuario, para volver a la pantalla sin esperar.
const abiertas = new Map();

const nuevoId = () => globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
const sello = (m) => ({ ...m, en: new Date().toISOString() });
const paraGuardar = (m) => (m.imagen ? { ...m, imagen: true } : m);
const leerUltima = (clave) => { try { return JSON.parse(localStorage.getItem(`asistente_chat:${clave}`)); } catch { return null; } };
const guardarUltima = (clave, v) => { try { localStorage.setItem(`asistente_chat:${clave}`, JSON.stringify(v)); } catch { /* sin almacenamiento */ } };

const Asistente = () => {
    const { activeCompanyId, currentCurrency, userId, zona } = useStore(useShallow(s => ({
        activeCompanyId: s.activeCompanyId,
        currentCurrency: s.currentCurrency,
        userId: s.currentUser?.id,
        zona: s.currentCompanyTimezone,
    })));
    const clave = `${activeCompanyId}:${userId}`;
    const diaDeHoy = () => formatInCompanyTime(new Date(), zona, 'yyyy-MM-dd');

    const [mensajes, setMensajes] = useState([]);
    const [chatId, setChatId] = useState(null);
    const [cargandoChat, setCargandoChat] = useState(false);
    const [panel, setPanel] = useState(null);   // null | 'chats' | 'recordatorios' | 'memoria'
    const [paraHoy, setParaHoy] = useState(0);  // recordatorios de hoy o atrasados
    const porGuardar = useRef(null);
    const colaGuardado = useRef(Promise.resolve());
    const chatsApagados = useRef(false);        // sin la 0043: no se intenta guardar
    const [texto, setTexto] = useState('');
    const [pensando, setPensando] = useState(false);
    const [cupo, setCupo] = useState(null);
    const [online, setOnline] = useState(hayConexion());
    const [dictando, setDictando] = useState(false);
    const [dictadoRoto, setDictadoRoto] = useState(null);
    const [imagen, setImagen] = useState(null);   // { dataUrl, ancho, alto }
    const [propuesta, setPropuesta] = useState(null);
    const [aplicando, setAplicando] = useState(false);
    const finRef = useRef(null);
    const cortarDictado = useRef(null);
    const archivoRef = useRef(null);
    const cajaTextoRef = useRef(null);

    // El textarea crece hasta LINEAS_MAX y recién ahí hace scroll.
    //
    // El tope se calcula con la altura real de línea en vez de un número fijo de
    // píxeles. Con 160px puestos a ojo la barra aparecía antes de completar la
    // sexta línea —había lugar y ya molestaba—, y además se rompería al cambiar
    // el tamaño de letra. Midiendo, entran exactamente seis.
    //
    // El scroll se enciende solo cuando hace falta: con `overflow-y: auto` fijo,
    // el navegador dibuja la barra apenas el contenido pasa un píxel.
    //
    // Y la altura se pone en 0 antes de medir porque si no el navegador informa
    // la altura vieja, y al borrar texto el campo nunca volvería a achicarse.
    const LINEAS_MAX = 6;
    useEffect(() => {
        const caja = cajaTextoRef.current;
        if (!caja) return;
        const estilo = getComputedStyle(caja);
        const alturaLinea = parseFloat(estilo.lineHeight) || 22;
        const relleno = parseFloat(estilo.paddingTop) + parseFloat(estilo.paddingBottom);
        const tope = alturaLinea * LINEAS_MAX + relleno;

        caja.style.height = '0px';
        const necesita = caja.scrollHeight;
        caja.style.height = Math.min(necesita, tope) + 'px';
        caja.style.overflowY = necesita > tope ? 'auto' : 'hidden';
    }, [texto]);

    // Cortar el micrófono si se sale de la pantalla: si no, sigue escuchando
    // en segundo plano y el indicador de grabación queda prendido.
    useEffect(() => () => cortarDictado.current?.(), []);

    const alternarDictado = () => {
        if (dictando) { cortarDictado.current?.(); return; }
        setDictando(true);
        cortarDictado.current = iniciarDictado({
            onParcial: (t) => setTexto(t),
            onError: (m) => {
                // Una sola vez. El reconocimiento del navegador falla igual en
                // cada intento —falta permiso, o el navegador no alcanza el
                // servicio de voz, como pasa dentro del navegador de VS Code—,
                // así que repetir el aviso solo apila mensajes idénticos.
                setDictadoRoto(m);
                setMensajes(x => x.some(i => i.texto === m) ? x : [...x, sello({ rol: 'error', texto: m })]);
            },
            onFin: () => setDictando(false),
        });
    };

    const elegirImagen = async (e) => {
        const archivo = e.target.files?.[0];
        e.target.value = '';   // permite volver a elegir la misma foto
        if (!archivo) return;
        try {
            setImagen(await achicarImagen(archivo));
        } catch (err) {
            setMensajes(x => [...x, sello({ rol: 'error', texto: err.message })]);
        }
    };

    // El asistente necesita internet sí o sí. En vez de dejar que falle y
    // mostrar un error feo, se avisa antes — la venta offline no se toca.
    useEffect(() => alCambiarConexion(setOnline), []);

    useEffect(() => {
        finRef.current?.scrollIntoView({ behavior: 'smooth' });
    }, [mensajes, pensando]);

    // ── Guardar y abrir conversaciones ───────────────────────────────────
    const chatRef = useRef(null);       // la abierta, para descartar respuestas de otra
    const cargadosRef = useRef(null);   // lo recién abierto no se vuelve a guardar
    useEffect(() => { chatRef.current = chatId; }, [chatId]);

    // De a uno: si dos guardados viajaran juntos, el viejo podría llegar último y
    // pisar al nuevo. Cada uno lleva la conversación entera.
    const guardarYa = useCallback(() => {
        const p = porGuardar.current;
        porGuardar.current = null;
        if (!p || chatsApagados.current) return;
        colaGuardado.current = colaGuardado.current
            .then(() => dataApiCall('asistente.guardarChat', p.datos))
            .then((r) => {
                if (r?.error === 'SIN_TABLA') chatsApagados.current = true;
                else if (r?.success) guardarUltima(p.clave, { id: p.datos.id, dia: p.dia });
            })
            .catch(() => { /* sin conexión: el próximo guardado la repone entera */ });
    }, []);

    useEffect(() => {
        if (!chatId || cargandoChat || mensajes === cargadosRef.current || !mensajes.some(m => m.rol === 'user')) return undefined;
        const dia = diaDeHoy();
        abiertas.set(clave, { id: chatId, dia, mensajes });
        porGuardar.current = { clave, dia, datos: { companyId: activeCompanyId, id: chatId, mensajes: mensajes.map(paraGuardar) } };
        const t = setTimeout(guardarYa, 1200);
        return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- se guarda cuando cambia la conversación
    }, [mensajes, chatId, cargandoChat]);

    // Al salir de la pantalla, lo que haya quedado sin guardar.
    useEffect(() => guardarYa, [guardarYa]);

    const abrir = useCallback(async (id) => {
        setChatId(id);
        setMensajes([]);
        setCargandoChat(true);
        const r = await dataApiCall('asistente.chat', { companyId: activeCompanyId, id });
        if (chatRef.current !== id) return;   // mientras tanto se abrió otra
        setCargandoChat(false);
        if (r?.success && Array.isArray(r.mensajes)) {
            cargadosRef.current = r.mensajes;
            setMensajes(r.mensajes);
        } else {
            // Sin poder leerla, no se sigue en la misma: el primer guardado la pisaría.
            setChatId(nuevoId());
            if (!r?._network) setMensajes([sello({ rol: 'error', texto: 'No pude abrir esa conversación. Empecemos una nueva.' })]);
        }
    }, [activeCompanyId]);

    // Al entrar (o al cambiar de empresa): la de hoy, si había una.
    useEffect(() => {
        if (!activeCompanyId || !userId) return;
        guardarYa();
        setPropuesta(null);
        const hoy = diaDeHoy();
        const enMemoria = abiertas.get(clave);
        if (enMemoria?.dia === hoy) {
            chatRef.current = enMemoria.id;
            cargadosRef.current = enMemoria.mensajes;
            setChatId(enMemoria.id);
            setMensajes(enMemoria.mensajes);
            return;
        }
        const ultima = leerUltima(clave);
        if (ultima?.id && ultima.dia === hoy) {
            chatRef.current = ultima.id;
            abrir(ultima.id);
        } else {
            setChatId(nuevoId());
            setMensajes([]);
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo al cambiar de empresa o de usuario
    }, [clave]);

    const nuevaConversacion = () => {
        guardarYa();
        cortarDictado.current?.();
        abiertas.delete(clave);
        setPropuesta(null);
        setImagen(null);
        setTexto('');
        setMensajes([]);
        setChatId(nuevoId());
        setPanel(null);
    };

    const abrirConversacion = (id) => {
        setPanel(null);
        if (id === chatId) return;
        guardarYa();
        setPropuesta(null);
        chatRef.current = id;
        abrir(id);
    };

    // Si se borró la que está abierta, se empieza otra sin guardar la borrada.
    const conversacionBorrada = (id) => {
        if (id !== chatId) return;
        porGuardar.current = null;
        abiertas.delete(clave);
        setPropuesta(null);
        setMensajes([]);
        setChatId(nuevoId());
    };

    // ── Recordatorios de hoy (el número sobre la campana) ────────────────
    const contarParaHoy = useCallback(async () => {
        if (!activeCompanyId) return;
        const r = await dataApiCall('asistente.recordatorios', { companyId: activeCompanyId, soloHastaHoy: true });
        setParaHoy(r?.success ? (r.recordatorios?.length || 0) : 0);
    }, [activeCompanyId]);
    useEffect(() => { contarParaHoy(); }, [contarParaHoy]);

    const cerrarPanel = useCallback(() => {
        setPanel(null);
        contarParaHoy();
    }, [contarParaHoy]);

    // Acá SÍ se hace, y solo porque la persona confirmó: con el botón o con un "sí".
    // Va por la misma función que usa cada pantalla (ver asistenteEjecutar.js).
    const aplicarPropuesta = async () => {
        if (!propuesta || aplicando) return;
        setAplicando(true);
        try {
            const r = await ejecutarPropuesta(propuesta);
            setMensajes(m => [...m, sello(r.success
                ? { rol: 'ia', texto: r.texto }
                : { rol: 'error', texto: r.error })]);
            if (!r.reintentar) setPropuesta(null);
            if (/recordatorio/.test(propuesta.tipo)) contarParaHoy();
        } finally {
            setAplicando(false);
        }
    };

    const cancelarPropuesta = () => {
        setPropuesta(null);
        setMensajes(m => [...m, sello({ rol: 'ia', texto: 'Listo, no hice nada.' })]);
    };

    const preguntar = async (pregunta) => {
        const q = (pregunta ?? texto).trim();
        // Con foto adjunta se puede mandar sin escribir nada: se asume que la
        // pregunta es sobre la imagen.
        if ((!q && !imagen) || pensando || aplicando || cargandoChat) return;

        // Con una propuesta en pantalla, un "sí" o un "no" a secas la resuelve acá
        // mismo. Cualquier otra respuesta va a la IA, que la corrige.
        const corta = propuesta && !imagen ? respuestaCorta(q) : null;
        if (corta) {
            setTexto('');
            setMensajes(m => [...m, sello({ rol: 'user', texto: q })]);
            if (corta === 'si') aplicarPropuesta(); else cancelarPropuesta();
            return;
        }

        const consulta = q || '¿Qué ves en esta imagen?';
        const foto = imagen;
        const deEsta = chatRef.current;   // si se cambia de conversación, la respuesta no va a la otra

        if (dictando) cortarDictado.current?.();
        setTexto('');
        setImagen(null);
        setMensajes(m => [...m, sello({ rol: 'user', texto: consulta, imagen: foto?.dataUrl })]);
        setPensando(true);

        // Una conversación retomada de otro día: lo de entonces puede haber cambiado.
        const hoy = diaDeHoy();
        const anteriores = mensajes.slice(-MAX_HISTORIAL);
        const desde = anteriores.map(m => (m.en ? formatInCompanyTime(m.en, zona, 'yyyy-MM-dd') : hoy)).find(d => d < hoy);

        try {
            const r = await fetch('/api/ai/consultar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({
                    companyId: activeCompanyId,
                    pregunta: consulta,
                    imagen: foto?.dataUrl || null,
                    currency: currentCurrency,
                    // Lo que se viene hablando, para repreguntar ("¿y ayer?") y para
                    // no perderse a mitad de un pedido. Si había una propuesta sin
                    // confirmar, va también: "sí, pero a $1.500" se refiere a esa.
                    historial: [
                        ...(desde ? [{
                            role: 'assistant',
                            content: `[Esta conversación viene de antes: empezó el ${desde}. Lo que se dijo esos días puede estar desactualizado; si hace falta una cifra, vuelve a consultarla.]`,
                        }] : []),
                        ...anteriores.map(m => ({
                            role: m.rol === 'user' ? 'user' : 'assistant',
                            content: m.texto,
                        })),
                        ...(propuesta ? [{
                            role: 'assistant',
                            content: `[Propuesta en pantalla, SIN confirmar. La persona no la confirmó: si pide un cambio, prepárala de nuevo. ${JSON.stringify({ tipo: propuesta.tipo, filas: propuesta.filas || propuesta.campos, items: propuesta.items }).slice(0, 2500)}]`,
                        }] : []),
                    ],
                }),
            });
            const data = await r.json();

            if (data?.cupo) setCupo(data.cupo);
            if (chatRef.current !== deEsta) return;   // se cambió de conversación mientras pensaba

            if (!data?.success) {
                setMensajes(m => [...m, sello({
                    rol: 'error',
                    texto: data?.message || data?.error || 'No pude responder esa consulta.',
                    codigo: data?.error,
                })]);
            } else {
                setMensajes(m => [...m, sello({
                    rol: 'ia',
                    texto: data.respuesta,
                    reportes: data.reportes || [],
                })]);
                // El modelo propone; lo confirma la persona en la tarjeta de abajo.
                // Nada se hizo todavía.
                setPropuesta(data.propuesta || null);
            }
        } catch (e) {
            if (chatRef.current === deEsta) setMensajes(m => [...m, sello({ rol: 'error', texto: 'No se pudo conectar: ' + e.message })]);
        } finally {
            setPensando(false);
        }
    };

    // Los botones de arriba: 44 px para el dedo; en el teléfono entran los cuatro
    // porque el cupo pasó debajo del título.
    const botonCabecera = 'relative h-11 w-11 shrink-0 flex items-center justify-center rounded-xl text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--glass-bg)] disabled:opacity-40';

    return (
        <div className="flex flex-col h-[calc(100vh-8rem)] max-w-3xl mx-auto">
            {/* Cabecera */}
            <div className="flex items-center gap-1 pb-3 border-b border-[var(--glass-border)]">
                <Sparkles size={20} className="text-[var(--color-primary)] shrink-0 mr-1" />
                <div className="flex-1 min-w-0">
                    <h1 className="text-lg font-bold text-[var(--color-text)] truncate">Asistente</h1>
                    {cupo && (
                        <p className={`text-[11px] font-medium truncate ${cupo.avisar ? 'text-amber-400' : 'text-[var(--color-text-muted)]'}`}>
                            {cupo.restantes.toLocaleString('es-CL')} consultas este mes
                        </p>
                    )}
                </div>
                <button type="button" onClick={nuevaConversacion} disabled={aplicando || cargandoChat}
                    className={botonCabecera} title="Nueva conversación" aria-label="Nueva conversación">
                    <MessageSquarePlus size={20} />
                </button>
                <button type="button" onClick={() => setPanel('chats')} disabled={aplicando}
                    className={botonCabecera} title="Conversaciones" aria-label="Conversaciones">
                    <History size={20} />
                </button>
                <button type="button" onClick={() => setPanel('recordatorios')}
                    className={botonCabecera} title="Recordatorios"
                    aria-label={paraHoy ? `Recordatorios: ${paraHoy} para hoy` : 'Recordatorios'}>
                    <Bell size={20} />
                    {paraHoy > 0 && (
                        <span className="absolute top-1 right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center">
                            {paraHoy > 9 ? '9+' : paraHoy}
                        </span>
                    )}
                </button>
                <button type="button" onClick={() => setPanel('memoria')}
                    className={botonCabecera} title="Memoria del negocio" aria-label="Memoria del negocio">
                    <BookMarked size={20} />
                </button>
            </div>

            {panel && (
                <AsistentePanel
                    pestana={panel}
                    onPestana={setPanel}
                    onCerrar={cerrarPanel}
                    chatActual={chatId}
                    onAbrirChat={abrirConversacion}
                    onNuevaChat={nuevaConversacion}
                    onChatBorrado={conversacionBorrada}
                    onRecordatorios={contarParaHoy}
                />
            )}

            {/* Aviso al 80%: informa sin cortar nada. */}
            {cupo?.avisar && !cupo.agotado && (
                <div className="mt-3 flex items-start gap-2 text-xs bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 text-amber-300">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>Te quedan {cupo.restantes.toLocaleString('es-CL')} consultas. El cupo se renueva el 1º.</span>
                </div>
            )}

            {!online && (
                <div className="mt-3 flex items-start gap-2 text-xs bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 text-amber-300">
                    <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                    <span>Sin conexión. El asistente necesita internet — la venta sigue funcionando igual.</span>
                </div>
            )}

            {/* Conversación */}
            <div className="flex-1 overflow-y-auto py-4 space-y-3">
                {cargandoChat && (
                    <p className="flex items-center justify-center gap-2 py-8 text-xs text-[var(--color-text-muted)]">
                        <Loader2 size={14} className="animate-spin" /> Abriendo la conversación…
                    </p>
                )}

                {mensajes.length === 0 && !cargandoChat && (
                    <div className="text-center py-8 space-y-4">
                        {paraHoy > 0 && (
                            <button
                                type="button"
                                onClick={() => setPanel('recordatorios')}
                                className="min-h-11 inline-flex items-center gap-2 px-4 rounded-xl border border-amber-500/40 bg-amber-500/10 text-sm font-semibold text-amber-300"
                            >
                                <Bell size={16} /> Tienes {paraHoy} {paraHoy === 1 ? 'recordatorio' : 'recordatorios'} para hoy
                            </button>
                        )}
                        <p className="text-sm text-[var(--color-text-muted)]">
                            Pregúntame lo que quieras de tu negocio, o pídeme que haga algo.
                            <br />
                            También te recuerdo cosas: «recuérdame el viernes pagar la luz».
                        </p>
                        <div className="flex flex-wrap gap-2 justify-center">
                            {SUGERENCIAS.map(s => (
                                <button
                                    key={s}
                                    onClick={() => preguntar(s)}
                                    disabled={!online}
                                    className="text-xs px-3 py-1.5 rounded-full border border-[var(--glass-border)] bg-[var(--glass-bg)] text-[var(--color-text-muted)] hover:border-[var(--color-primary)] hover:text-[var(--color-text)] transition-colors disabled:opacity-40"
                                >
                                    {s}
                                </button>
                            ))}
                        </div>
                    </div>
                )}

                {mensajes.map((m, i) => (
                    <div key={i} className={`flex ${m.rol === 'user' ? 'justify-end' : 'justify-start'}`}>
                        <div className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words ${
                            m.rol === 'user'
                                ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)] font-medium'
                                : m.rol === 'error'
                                    ? 'bg-red-500/10 border border-red-500/30 text-red-300'
                                    : 'bg-[var(--glass-bg)] border border-[var(--glass-border)] text-[var(--color-text)]'
                        }`}>
                            {typeof m.imagen === 'string' && (
                                <img
                                    src={m.imagen}
                                    alt="Imagen enviada"
                                    className="mb-2 rounded-lg max-h-56 w-auto"
                                />
                            )}
                            {/* En una conversación guardada la foto no está: pesa demasiado. */}
                            {m.imagen === true && (
                                <span className="mb-1.5 flex items-center gap-1.5 text-[11px] opacity-80">
                                    <ImagePlus size={12} /> Con una foto (no se guarda)
                                </span>
                            )}
                            {m.rol === 'ia' ? conNegrita(m.texto) : m.texto}
                            {m.reportes?.length > 0 && (
                                <div className="mt-2 pt-2 border-t border-[var(--glass-border)] text-[11px] text-[var(--color-text-muted)]">
                                    Consultó: {m.reportes.join(', ')}
                                </div>
                            )}
                        </div>
                    </div>
                ))}

                {pensando && (
                    <div className="flex justify-start">
                        <div className="flex items-center gap-2 bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-xl px-3.5 py-2.5 text-sm text-[var(--color-text-muted)]">
                            <Loader2 size={14} className="animate-spin" />
                            Revisando tus datos…
                        </div>
                    </div>
                )}
                <div ref={finRef} />
            </div>

            {/* Propuesta pendiente de confirmar. Se muestra separada del chat,
                pegada al campo de escritura, para que no se pierda entre los
                mensajes: es lo único de esta pantalla que modifica datos. */}
            {propuesta && (
                <div
                    data-prueba="propuesta"
                    className={`mt-3 rounded-xl border p-3 space-y-3 max-h-[55vh] overflow-y-auto ${propuesta.peligro
                        ? 'border-red-500/50 bg-red-500/10' : 'border-[var(--color-primary)]/50 bg-[var(--color-primary)]/10'}`}
                >
                    <div>
                        <p className="text-sm font-bold text-[var(--color-text)] break-words">{propuesta.titulo || propuesta.producto}</p>
                        <p className="text-[11px] text-[var(--color-text-muted)]">
                            {propuesta.campos ? 'Así va a quedar si confirmas:' : 'Revisa antes de confirmar:'}
                        </p>
                    </div>

                    {/* Cambio de un producto: todos los campos que se mueven, no solo los
                        pedidos. Los que cambian por consecuencia van marcados. */}
                    {propuesta.campos && (
                        <div className="rounded-lg overflow-hidden border border-[var(--glass-border)]">
                            {propuesta.campos.map((c, i) => (
                                <div key={i} className={`flex flex-wrap items-baseline gap-x-2 px-2.5 py-1.5 text-xs ${i % 2 ? 'bg-[var(--glass-bg)]' : ''}`}>
                                    <span className="w-28 shrink-0 text-[var(--color-text-muted)]">{c.campo}</span>
                                    <span className="line-through text-[var(--color-text-muted)]">{String(c.antes)}</span>
                                    <span className="text-[var(--color-text-muted)]">→</span>
                                    <span className="font-bold text-[var(--color-text)]">{String(c.ahora)}</span>
                                    {c.motivo === 'consecuencia' && (
                                        <span className="ml-auto shrink-0 text-[10px] text-amber-400">se ajusta solo</span>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}

                    {propuesta.filas && (
                        <div className="rounded-lg overflow-hidden border border-[var(--glass-border)]">
                            {propuesta.filas.map(([k, v], i) => (
                                <div key={k} className={`flex items-baseline gap-2 px-2.5 py-1.5 text-xs ${i % 2 ? 'bg-[var(--glass-bg)]' : ''}`}>
                                    <span className="w-28 shrink-0 text-[var(--color-text-muted)]">{k}</span>
                                    <span className="font-bold text-[var(--color-text)] break-words min-w-0">{v}</span>
                                </div>
                            ))}
                        </div>
                    )}

                    {propuesta.items?.length > 0 && (
                        <div className="rounded-lg overflow-hidden border border-[var(--glass-border)]">
                            {propuesta.items.map((it, i) => (
                                <div key={i} className={`flex items-baseline gap-2 px-2.5 py-1.5 text-xs ${i % 2 ? 'bg-[var(--glass-bg)]' : ''}`}>
                                    <span className="flex-1 min-w-0 break-words text-[var(--color-text)]">{it.nombre}</span>
                                    <span className="shrink-0 text-[var(--color-text-muted)]">{it.cantidad} × {it.costo}</span>
                                </div>
                            ))}
                        </div>
                    )}

                    {(propuesta.avisos || []).length > 0 && (
                        <div className="space-y-1">
                            {propuesta.avisos.map((av, i) => (
                                <p key={i} className="flex items-start gap-1.5 text-[11px] text-amber-400">
                                    <AlertTriangle size={12} className="mt-0.5 shrink-0" />{av}
                                </p>
                            ))}
                        </div>
                    )}

                    <div className="flex gap-2">
                        <button
                            onClick={aplicarPropuesta}
                            disabled={aplicando || pensando}
                            className={`flex-1 min-h-11 font-bold rounded-lg py-2 text-sm hover:opacity-90 transition-opacity disabled:opacity-50 ${propuesta.peligro
                                ? 'bg-red-600 text-white' : 'bg-[var(--color-primary)] text-[var(--color-on-primary)]'}`}
                        >
                            {aplicando ? 'Un momento…' : propuesta.boton || 'Aplicar los cambios'}
                        </button>
                        <button
                            onClick={cancelarPropuesta}
                            disabled={aplicando}
                            className="min-h-11 px-4 rounded-lg border border-[var(--glass-border)] text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors disabled:opacity-50"
                        >
                            Cancelar
                        </button>
                    </div>
                </div>
            )}

            {/* Entrada */}
            <div className="pt-3 border-t border-[var(--glass-border)] space-y-2">
                {/* Foto adjunta, con opción de sacarla antes de enviar */}
                {imagen && (
                    <div className="flex items-center gap-3 bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-xl p-2">
                        <img src={imagen.dataUrl} alt="Imagen adjunta" className="h-14 w-14 object-cover rounded-lg shrink-0" />
                        <div className="flex-1 min-w-0 text-xs text-[var(--color-text-muted)]">
                            <p className="text-[var(--color-text)]">Imagen lista para enviar</p>
                            <p>{imagen.ancho}×{imagen.alto} · cuenta como 3 consultas del cupo</p>
                        </div>
                        <button
                            onClick={() => setImagen(null)}
                            className="shrink-0 p-2 rounded-lg hover:bg-red-500/20 text-red-400 transition-colors"
                            aria-label="Quitar la imagen"
                        >
                            <X size={16} />
                        </button>
                    </div>
                )}

                {/* items-end: al crecer el campo, los botones quedan alineados
                    abajo con la última línea, no estirados a lo alto.

                    Ojo con eso: antes la fila no tenía alineación y los botones
                    se estiraban solos hasta la altura del campo. Al poner
                    items-end se quedaron sin altura propia y encogieron al
                    tamaño del ícono —quedaron como pastillas chatas—. Por eso
                    ahora la llevan puesta: h-11 son los mismos 44 px que mide el
                    campo con una línea (2 de borde + 20 de padding + 22,75 de
                    interlineado). */}
                <div className="flex items-end gap-2">
                    <input
                        ref={archivoRef}
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={elegirImagen}
                        className="hidden"
                    />
                    <button
                        onClick={() => archivoRef.current?.click()}
                        disabled={pensando || !online}
                        title="Adjuntar una foto"
                        className="shrink-0 h-11 w-11 flex items-center justify-center bg-[var(--glass-bg)] border border-[var(--glass-border)] text-[var(--color-text-muted)] rounded-xl hover:text-[var(--color-text)] hover:border-[var(--color-primary)] transition-colors disabled:opacity-40"
                        aria-label="Adjuntar una foto"
                    >
                        <ImagePlus size={18} />
                    </button>

                    {/* El micrófono solo aparece si el navegador puede dictar: mejor
                        que no esté a que esté y falle al apretarlo. */}
                    {hayDictado() && !dictadoRoto && (
                        <button
                            onClick={alternarDictado}
                            disabled={pensando || !online}
                            title={dictando ? 'Dejar de dictar' : 'Dictar la pregunta'}
                            className={`shrink-0 h-11 w-11 flex items-center justify-center rounded-xl border transition-colors disabled:opacity-40 ${
                                dictando
                                    ? 'bg-red-500/20 border-red-500/50 text-red-400 animate-pulse'
                                    : 'bg-[var(--glass-bg)] border-[var(--glass-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:border-[var(--color-primary)]'
                            }`}
                            aria-label={dictando ? 'Dejar de dictar' : 'Dictar la pregunta'}
                        >
                            {dictando ? <MicOff size={18} /> : <Mic size={18} />}
                        </button>
                    )}

                    {/* Textarea y no input: una pregunta larga —o dictada— no entra
                        en una línea, y con un input el texto se corría hacia el
                        costado y no se veía lo que uno acababa de escribir. Crece
                        con el contenido hasta un tope y ahí recién hace scroll. */}
                    <textarea
                        ref={cajaTextoRef}
                        rows={1}
                        value={texto}
                        onChange={e => setTexto(e.target.value)}
                        onKeyDown={e => {
                            // Enter envía; Shift+Enter hace un salto de línea, que
                            // ahora sirve de algo porque el campo tiene varias.
                            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); preguntar(); }
                        }}
                        placeholder={
                            !online ? 'Sin conexión'
                                : dictando ? 'Escuchando… habla tranquilo'
                                    : imagen ? 'Pregunta algo sobre la imagen (o envía sin texto)'
                                        : propuesta ? 'Responde sí o no, o dime qué cambiar'
                                            : 'Escribe tu pregunta o lo que quieres hacer'
                        }
                        disabled={pensando || cargandoChat || !online}
                        className="flex-1 min-w-0 resize-none overflow-hidden bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-xl px-4 py-2.5 text-sm leading-relaxed text-[var(--color-text)] focus:outline-none focus:border-[var(--color-primary)] disabled:opacity-50"
                    />
                    <button
                        onClick={() => preguntar()}
                        disabled={pensando || cargandoChat || (!texto.trim() && !imagen) || !online}
                        className="shrink-0 h-11 px-4 flex items-center justify-center bg-[var(--color-primary)] text-[var(--color-on-primary)] rounded-xl hover:opacity-90 transition-opacity disabled:opacity-40"
                        aria-label="Enviar pregunta"
                    >
                        <Send size={18} />
                    </button>
                </div>
            </div>
        </div>
    );
};

export default Asistente;
