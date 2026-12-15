import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles, Send, AlertTriangle, Loader2, Mic, MicOff, ImagePlus, X, MessageSquarePlus, History, Bell, BookMarked, AudioLines, PhoneOff, Ear } from 'lucide-react';
import { useStore } from '../store/useStore';
import { useShallow } from 'zustand/react/shallow';
import { hayConexion, alCambiarConexion } from '../lib/conectividad';
import { hayDictado, iniciarDictado, achicarImagen } from '../lib/dictado';
import { ejecutarPropuesta, respuestaCorta } from '../lib/asistenteEjecutar';
import { dataApiCall } from '../lib/dataApi';
import { formatInCompanyTime } from '../lib/dateHelpers';
import AsistentePanel from '../components/AsistentePanel';
import { llamarVeci, hayVozVeci } from '../lib/veciConexion';
import { escucharNombre, hayManosLibres } from '../lib/despertarVeci';
import { bloquesDeTexto, signo } from '../lib/textoVeci';

// VECI, la asistente: preguntarle al negocio en castellano, escribiendo o hablando.
//
// La pantalla es deliberadamente tonta. Toda la lógica que importa —licencia,
// cupo, ritmo, qué se puede consultar y preparar— vive en el servidor
// (api/ai/consultar.js), porque acá controla gasto real y el navegador no es
// una fuente confiable para eso.
//
// Hablando (desde el 3-dic-2026): la voz de OpenAI Realtime escucha y habla, pero
// las respuestas las da el mismo /api/ai/consultar que lo escrito, y lo que queda
// escrito es lo de ahí (src/lib/veciMotor.js). Una sola VECI.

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

// Con el micrófono prendido y nadie hablando, se corta: un local tiene ruido, y la
// voz cuesta por minuto.
const VOZ_SIN_HABLAR_MS = 90_000;

const ESTADO_VOZ = { escuchando: 'Te escucho…', hablando: 'VECI está hablando', pensando: 'Revisando tus datos…', nombre: 'Te escucho, dime' };
// Solo si me dicen «VECI»: escuchando, pero esperando su nombre.
const ESPERA_NOMBRE = 'Di «VECI» y tu pregunta';
const IGNORADO_MS = 6000;   // cuánto se ve lo último que no era para ella

// Un «tin» corto: VECI oyó su nombre y escucha. Lo hace el navegador (gratis); sirve
// cuando no se está mirando la pantalla.
let sonido = null;
/**
 * Dos notas que suben: la llamada quedó lista y VECI escucha (Kevin, 4-dic-2026: «no sé si
 * me escucha, porque no me responde cuando estamos conectados»).
 */
function tinListo() {
    try {
        const Contexto = window.AudioContext || window.webkitAudioContext;
        if (!Contexto) return;
        sonido = sonido || new Contexto();
        sonido.resume?.();
        const t0 = sonido.currentTime;
        [[660, 0], [990, 0.14]].forEach(([hz, desde]) => {
            const o = sonido.createOscillator();
            const g = sonido.createGain();
            o.frequency.value = hz;
            g.gain.setValueAtTime(0.0001, t0 + desde);
            g.gain.exponentialRampToValueAtTime(0.12, t0 + desde + 0.02);
            g.gain.exponentialRampToValueAtTime(0.0001, t0 + desde + 0.16);
            o.connect(g).connect(sonido.destination);
            o.start(t0 + desde);
            o.stop(t0 + desde + 0.18);
        });
    } catch { /* sin audio: queda el aviso en pantalla */ }
}

/**
 * La pantalla que la persona tiene abierta detrás del panel (MainLayout la marca con
 * data-pantalla): ruta, camino en el menú y el texto que se ve. Lo escrito en los campos
 * no viaja (innerText no lo trae). Kevin, 4-dic-2026: que VECI ayude con lo de la pantalla.
 */
function pantallaAbierta() {
    const el = typeof document !== 'undefined' ? document.querySelector('[data-pantalla-ruta]') : null;
    if (!el) return null;
    return {
        ruta: el.dataset.pantallaRuta || '',
        titulo: el.dataset.pantalla || '',
        texto: String(el.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 6000),
    };
}

function tin() {
    try {
        const Contexto = window.AudioContext || window.webkitAudioContext;
        if (!Contexto) return;
        sonido = sonido || new Contexto();
        sonido.resume?.();
        const t0 = sonido.currentTime;
        const o = sonido.createOscillator();
        const g = sonido.createGain();
        o.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
        o.connect(g).connect(sonido.destination);
        o.start(t0);
        o.stop(t0 + 0.2);
    } catch { /* sin audio: queda el aviso en pantalla */ }
}
const reloj = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// La IA marca lo importante entre **asteriscos**. Solo eso: nada de HTML suyo.
const conNegrita = (texto) => String(texto).split(/\*\*(.+?)\*\*/g)
    .map((parte, i) => (i % 2 ? <strong key={i}>{parte}</strong> : parte));

const COLOR_SIGNO = { menos: 'text-red-400', mas: 'text-emerald-400' };
const ALINEAR = { derecha: 'text-right', centro: 'text-center', izquierda: 'text-left' };

/**
 * Lo que escribe VECI, dibujado: títulos, tablas de verdad (que se deslizan a lo ancho
 * en el celular), listas y separadores. Kevin, 11-dic-2026: los informes salían como
 * texto crudo con barras. Las cifras con signo se pintan: rojo lo que falta, verde lo
 * que sobra. Ver src/lib/textoVeci.js.
 */
function TextoVeci({ texto }) {
    return bloquesDeTexto(texto).map((b, i) => {
        if (b.tipo === 'titulo') {
            const tam = b.nivel <= 1 ? 'text-base' : b.nivel === 2 ? 'text-[15px]' : 'text-sm';
            return <p key={i} className={`${tam} font-bold mt-3 mb-1 first:mt-0`}>{conNegrita(b.texto)}</p>;
        }
        if (b.tipo === 'raya') return <hr key={i} className="my-3 border-[var(--glass-border)]" />;
        if (b.tipo === 'lista') {
            return (
                <ul key={i} className="my-1 space-y-0.5 list-disc pl-5 whitespace-normal">
                    {b.items.map((it, j) => <li key={j}>{conNegrita(it)}</li>)}
                </ul>
            );
        }
        if (b.tipo === 'tabla') {
            const col = (j) => ALINEAR[b.alinear[j]] || 'text-left';
            const celda = (v, j) => {
                const pinta = b.alinear[j] === 'derecha' ? COLOR_SIGNO[signo(v)] : '';
                // Los nombres con un ancho mínimo: en el celular quedan en dos líneas y no en
                // cuatro, y la tabla se desliza a lo ancho.
                return `px-2.5 py-1.5 ${col(j)} ${b.alinear[j] === 'derecha' ? 'whitespace-nowrap tabular-nums' : 'min-w-[8.5rem]'} ${pinta || ''}`;
            };
            return (
                <div key={i} data-prueba="tabla-veci" className="my-2 -mx-1 overflow-x-auto rounded-lg border border-[var(--glass-border)] whitespace-normal">
                    <table className="w-full text-xs border-collapse">
                        {b.encabezado && (
                            <thead className="bg-black/20 text-[var(--color-text-muted)]">
                                <tr>{b.encabezado.map((h, j) => <th key={j} className={`px-2.5 py-1.5 font-semibold whitespace-nowrap ${col(j)}`}>{conNegrita(h)}</th>)}</tr>
                            </thead>
                        )}
                        <tbody>
                            {b.filas.map((f, k) => (
                                <tr key={k} className="border-t border-[var(--glass-border)]">
                                    {f.map((v, j) => <td key={j} className={celda(v, j)}>{conNegrita(v)}</td>)}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            );
        }
        return <p key={i} className="my-1 first:mt-0 last:mb-0">{conNegrita(b.texto)}</p>;
    });
}
const conTabla = (texto) => bloquesDeTexto(texto).some((b) => b.tipo === 'tabla');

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
const paraGuardar = (m) => {
    const { pendiente: _p, itemId: _i, ...resto } = m;
    return resto.imagen ? { ...resto, imagen: true } : resto;
};
const leerUltima = (clave) => { try { return JSON.parse(localStorage.getItem(`asistente_chat:${clave}`)); } catch { return null; } };
const guardarUltima = (clave, v) => { try { localStorage.setItem(`asistente_chat:${clave}`, JSON.stringify(v)); } catch { /* sin almacenamiento */ } };

/**
 * La pantalla de VECI. También se abre como panel desde el botón de la barra de arriba
 * (MainLayout.jsx), en cualquier pantalla (Kevin, 4-dic-2026: «presione el botón y
 * pueda hacer sus preguntas, y que toda la conversación se vaya guardando en VECI»).
 * Es la misma conversación: lo hablado en el panel queda en la pestaña VECI.
 *
 *   enPanel        sin manos libres (eso es de la pestaña) y del alto del panel
 *   hablarAlAbrir  abre la llamada apenas carga la conversación
 *   llamadaInicial { porNombre, primera }: la abrieron diciendo «VECI» (manos libres de la barra)
 *   cabeceraExtra  botones del panel (minimizar / cerrar), al final de la cabecera
 *
 * Los avisos con la barra de arriba van por eventos de window: 'veci:hablar' y
 * 'veci:colgar' llegan; 'veci:estado' {activa, estado} sale cuando cambia la llamada.
 */
const Asistente = ({ enPanel = false, hablarAlAbrir = false, llamadaInicial = null, cabeceraExtra = null }) => {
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
    // Un análisis largo que sigue en otra llamada: qué lleva revisado.
    const [avance, setAvance] = useState('');
    const [cupo, setCupo] = useState(null);
    const [online, setOnline] = useState(hayConexion());
    const [dictando, setDictando] = useState(false);
    const [dictadoRoto, setDictadoRoto] = useState(null);
    const [imagen, setImagen] = useState(null);   // { dataUrl, ancho, alto }
    const [propuesta, setPropuesta] = useState(null);
    const [aplicando, setAplicando] = useState(false);
    // La llamada con VECI
    const conexionRef = useRef(null);       // la llamada en curso, o null
    const generacionRef = useRef(0);        // lo que llegue de una llamada ya cortada se ignora
    const propuestaRef = useRef(null);
    const mensajesRef = useRef([]);
    const [voz, setVoz] = useState(null);   // null | { estado, desde, limite, silencio, ultimo }
    const [vivo, setVivo] = useState('');   // lo que VECI va diciendo
    const [ahora, setAhora] = useState(Date.now());
    // Manos libres: llamarla diciendo «VECI» y colgar despidiéndose. Queda prendido
    // en este equipo hasta que se apague.
    const [manosLibres, setManosLibres] = useState(() => { try { return localStorage.getItem('veci_manos_libres') === '1'; } catch { return false; } });
    // Con gente alrededor: contesta solo si le dicen «VECI» (Kevin, 4-dic-2026). Prendido
    // salvo que se apague en este equipo.
    const [soloNombre, setSoloNombre] = useState(() => { try { return localStorage.getItem('veci_solo_nombre') !== '0'; } catch { return true; } });
    const [ignorado, setIgnorado] = useState(null);   // { texto, en }: lo último que oyó y no era para ella
    const [esperandoNombre, setEsperandoNombre] = useState(false);
    const [oido, setOido] = useState('');   // lo último que oyó esperando el nombre
    const relojOido = useRef(null);
    const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible');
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
    }, [mensajes, pensando, vivo]);

    useEffect(() => { propuestaRef.current = propuesta; }, [propuesta]);
    useEffect(() => { mensajesRef.current = mensajes; }, [mensajes]);
    const vozRef = useRef(null);
    useEffect(() => { vozRef.current = voz; }, [voz]);
    const aplicarRef = useRef(null);
    const cancelarRef = useRef(null);

    // ── Pedido en armado ─────────────────────────────────────────────────
    // Kevin, 4-dic-2026: le va dictando a VECI lo que compra. La lista no se pierde si
    // VECI contesta otra cosa entremedio, si se confirma otra propuesta (un producto que
    // faltaba crear) o si la app se recarga, que es como se perdía en Pedidos (71fa2ed).
    const pedidoRef = useRef(null);
    const clavePedido = useRef('');
    clavePedido.current = `veciPedido:${clave}`;
    const guardarPedido = useCallback((p) => {
        pedidoRef.current = p;
        try {
            if (p) localStorage.setItem(clavePedido.current, JSON.stringify(p));
            else localStorage.removeItem(clavePedido.current);
        } catch { /* sin localStorage: la lista dura mientras la pantalla esté abierta */ }
    }, []);
    // Lo que queda en pantalla tras una respuesta: lo que trajo o, si no trajo nada, el
    // pedido que se viene armando.
    const mostrarPropuesta = useCallback((p) => {
        if (p?.tipo === 'crear_pedido') guardarPedido(p);
        const v = p || pedidoRef.current || null;
        propuestaRef.current = v;
        setPropuesta(v);
        return v;
    }, [guardarPedido]);

    // ── La llamada con VECI ──────────────────────────────────────────────
    const cerrarVeci = useCallback(() => {
        generacionRef.current += 1;
        conexionRef.current?.colgar();
        conexionRef.current = null;
        setVoz(null);
        setVivo('');
    }, []);
    useEffect(() => cerrarVeci, [cerrarVeci]);   // al salir de la pantalla

    // Lo que avisa la llamada. `gen`: lo de una llamada ya cortada (otra conversación) se ignora.
    const alEventoVeci = useCallback((gen) => (tipo, d) => {
        if (gen !== generacionRef.current) return;
        switch (tipo) {
            case 'respuesta':
                setVivo('');
                if (d?.error) { setMensajes(m => [...m, sello({ rol: 'error', texto: d.error })]); break; }
                if (!d?.texto) break;
                setMensajes(m => [...m, sello({ rol: 'ia', texto: d.texto, reportes: d.reportes || [], voz: true })]);
                // La respuesta de luna trae su propuesta, o ninguna (igual que escrito): lo
                // confirma la persona, con el botón o con un «sí». Una charla no la toca.
                if (!d.charla) mostrarPropuesta(d.propuesta || null);
                break;
            case 'usuario_voz':
                // Lo que dijo aparece al tiro como «…» y se completa cuando llega la transcripción.
                setMensajes(m => {
                    const i = m.findIndex(x => x.itemId === d.itemId);
                    if (!d.listo) return i >= 0 ? m : [...m, sello({ rol: 'user', texto: '…', voz: true, itemId: d.itemId, pendiente: true })];
                    if (i < 0) return d.texto ? [...m, sello({ rol: 'user', texto: d.texto, voz: true })] : m;
                    if (!d.texto) return m.filter((_, j) => j !== i);   // ruido: no dijo nada
                    const copia = [...m];
                    copia[i] = { ...copia[i], texto: d.texto, pendiente: false };
                    return copia;
                });
                break;
            case 'parcial':
                setVivo(d.texto);
                break;
            case 'escuchando':
            case 'hablando':
                setVoz(v => (v ? { ...v, estado: tipo, ultimo: Date.now() } : v));
                break;
            case 'nombre':
                tin();
                setVoz(v => (v ? { ...v, estado: 'nombre', ultimo: Date.now() } : v));
                break;
            case 'ignorado':
                setIgnorado({ texto: d?.texto || '', en: Date.now() });
                break;
            case 'pensando':
                setPensando(Boolean(d));
                if (d) setVoz(v => (v ? { ...v, estado: 'pensando', ultimo: Date.now() } : v));
                break;
            case 'colgar':
                // Se despidió: se corta apenas termina de hablar.
                colgarRef.current?.();
                break;
            case 'cupo':
                setCupo(d);
                break;
            case 'error':
                setMensajes(m => [...m, sello({ rol: 'error', texto: d })]);
                break;
            default:
        }
    }, [mostrarPropuesta]);

    /**
     * Le pregunta a VECI (/api/ai/consultar), escrito o hablado: es el mismo motor.
     * `previos`: lo que se venía hablando ANTES de esta pregunta. `propuestaVista`: la
     * que está en pantalla sin confirmar. `paraVoz`: la respuesta la va a leer la voz.
     */
    const pedirALuna = async ({ consulta, foto = null, previos, propuestaVista = null, paraVoz = false }) => {
        // Una conversación retomada de otro día: lo de entonces puede haber cambiado.
        const hoy = diaDeHoy();
        const anteriores = previos.filter(m => !m.pendiente).slice(-MAX_HISTORIAL);
        const desde = anteriores.map(m => (m.en ? formatInCompanyTime(m.en, zona, 'yyyy-MM-dd') : hoy)).find(d => d < hoy);
        const enArmado = pedidoRef.current;
        const resumen = (p) => JSON.stringify({ tipo: p.tipo, filas: p.filas || p.campos, items: p.items }).slice(0, 2500);
        // Una llamada a /api/ai/consultar.
        const llamar = async (cuerpo) => {
            const r = await fetch('/api/ai/consultar', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify(cuerpo),
            });
            // Si la función se cae o pasa el límite de tiempo, Vercel contesta con su
            // página de error, que no es JSON. Antes eso se mostraba tal cual:
            // «Unexpected token 'A', "An error o"... is not valid JSON» (13-dic-2026).
            const texto = await r.text();
            try { return JSON.parse(texto); } catch { /* no es JSON: ver abajo */ }
            const porTiempo = r.status === 504 || /TIMEOUT/i.test(texto);
            return {
                success: false,
                error: porTiempo
                    ? 'La consulta tardó demasiado y se cortó. Pídemela de nuevo.'
                    : 'VECI no pudo responder esta vez. Intenta de nuevo en un momento.',
            };
        };
        try {
            let data = await llamar({
                companyId: activeCompanyId,
                pregunta: consulta,
                imagen: foto?.dataUrl || null,
                currency: currentCurrency,
                ...(paraVoz ? { paraVoz: true } : {}),
                // Solo lo nuevo viaja en cada pregunta: el servidor lo suma a esta lista.
                // Desde el panel: la pantalla en que está trabajando, para preguntar por ella.
                ...(enPanel ? { pantalla: pantallaAbierta() } : {}),
                pedidoEnArmado: enArmado ? { proveedorId: enArmado.datos?.supplier_id, llega: enArmado.datos?.expected_delivery_date, items: enArmado.datos?.items } : null,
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
                    ...(propuestaVista ? [{
                        role: 'assistant',
                        content: propuestaVista.tipo === 'crear_pedido'
                            ? `[Pedido en armado en la pantalla, SIN crear. Para sumar o cambiar productos llama a crearPedido con lista "agregar" o "corregir" y solo lo nuevo. ${resumen(propuestaVista)}]`
                            : `[Propuesta en pantalla, SIN confirmar. La persona no la confirmó: si pide un cambio, prepárala de nuevo. ${resumen(propuestaVista)}]`,
                    }] : []),
                    ...(enArmado && enArmado !== propuestaVista ? [{
                        role: 'assistant',
                        content: `[Además hay un pedido en armado, sin crear. Para sumarle algo llama a crearPedido con lista "agregar". ${resumen(enArmado)}]`,
                    }] : []),
                ],
            });
            // Un análisis largo no se corta (Kevin, 13-dic-2026: «que termine de
            // analizar bien y me lo dé completo»): mientras el servidor diga que
            // sigue, se le vuelve a llamar con lo que lleva. Cada llamada cabe en el
            // límite de Vercel; el servidor pone el tope (unos 7 minutos).
            for (let vez = 0; data?.success && data.sigue && vez < 12; vez++) {
                if (data.cupo) setCupo(data.cupo);
                setAvance(data.avance || 'Sigo analizando…');
                data = await llamar({ companyId: activeCompanyId, sigue: data.sigue });
            }
            if (data?.success && data.sigue) {
                data = { success: false, error: 'El análisis se alargó demasiado. Pídemelo de nuevo, o por partes.' };
            }
            if (data?.cupo) setCupo(data.cupo);
            return data;
        } catch (e) {
            return { success: false, error: 'No se pudo conectar: ' + e.message };
        } finally {
            setAvance('');
        }
    };

    // ── Hablar ───────────────────────────────────────────────────────────
    const colgarVoz = useCallback((aviso = null) => {
        cerrarVeci();
        if (aviso) setMensajes(m => [...m, sello({ rol: 'ia', texto: aviso })]);
    }, [cerrarVeci]);

    // `porNombre`: la llamaron diciendo «VECI» (manos libres). `primera`: lo que dijo
    // junto con el nombre, que se contesta apenas abre la llamada.
    const hablar = async ({ porNombre = false, primera = '' } = {}) => {
        if (voz) { colgarVoz(); return; }
        cortarDictado.current?.();
        const ya = Date.now();
        setVoz({ estado: 'conectando', desde: ya, limite: 600, silencio: false, ultimo: ya });
        const gen = ++generacionRef.current;
        const c = await llamarVeci({
            companyId: activeCompanyId,
            moneda: currentCurrency,
            alEvento: alEventoVeci(gen),
            // Lo hablado va a luna con lo que se venía hablando, sin la pregunta misma
            // (ya está en pantalla como lo que dijo la persona).
            consultar: ({ pregunta, itemId }) => pedirALuna({
                consulta: pregunta,
                paraVoz: true,
                previos: mensajesRef.current.filter(m => !itemId || m.itemId !== itemId),
                propuestaVista: propuestaRef.current,
            }),
            // Sin proveedor no hay nada que confirmar todavía: el «sí» va a luna, que lo pregunta.
            propuestaActual: () => (propuestaRef.current?.bloqueada ? null : propuestaRef.current),
            alConfirmar: () => aplicarRef.current({ desdeVoz: true }),
            alCancelar: () => cancelarRef.current({ desdeVoz: true }),
            soloNombre,
            alCortarse: () => {
                if (gen !== generacionRef.current) return;
                conexionRef.current = null;
                setMensajes(m => [...m, sello({ rol: 'error', texto: 'Se cortó la llamada con VECI. Toca Hablar para seguir.' })]);
                setVoz(null);
                setVivo('');
            },
        });
        // Colgó o cambió de conversación mientras se conectaba.
        if (gen !== generacionRef.current) { c.colgar?.(); return; }
        if (c.cupo) setCupo(c.cupo);
        if (c.error) {
            setVoz(null);
            setMensajes(m => [...m, sello({ rol: 'error', texto: c.error, codigo: c.codigo })]);
            return;
        }
        conexionRef.current = c;
        if (propuestaRef.current && !propuestaRef.current.bloqueada) c.avisarPropuesta(propuestaRef.current);
        if (porNombre && primera.trim().length > 1) {
            setMensajes(m => [...m, sello({ rol: 'user', texto: primera.trim(), voz: true })]);
            c.preguntarTexto(primera.trim());
        } else if (porNombre) {
            c.saludar();
        }
        const t = Date.now();
        setVoz({ estado: 'escuchando', desde: t, limite: c.segundos || 600, silencio: false, ultimo: t });
        tinListo();
        setIgnorado(null);
    };

    const alternarSoloNombre = () => {
        const si = !soloNombre;
        setSoloNombre(si);
        setIgnorado(null);
        try { localStorage.setItem('veci_solo_nombre', si ? '1' : '0'); } catch { /* sin almacenamiento */ }
        conexionRef.current?.ponerSoloNombre(si);
    };

    const silenciar = () => {
        const v = vozRef.current;
        if (!v) return;
        conexionRef.current?.silenciar(!v.silencio);
        setVoz({ ...v, silencio: !v.silencio, ultimo: Date.now() });
    };

    // El reloj de la llamada: corta al llegar al tope o si nadie habla.
    const hayVoz = Boolean(voz);
    useEffect(() => {
        if (!hayVoz) return undefined;
        const t = setInterval(() => {
            const n = Date.now();
            setAhora(n);
            const v = vozRef.current;
            if (!v || v.estado === 'conectando') return;
            if (n - v.desde >= v.limite * 1000) colgarVoz(`Corté la voz a los ${Math.round(v.limite / 60)} minutos. Toca Hablar para seguir conversando.`);
            else if ((v.estado === 'escuchando' || v.silencio) && n - v.ultimo >= VOZ_SIN_HABLAR_MS) colgarVoz('Corté la voz porque no escuché nada. Toca Hablar cuando quieras seguir.');
        }, 1000);
        return () => clearInterval(t);
    }, [hayVoz, colgarVoz]);

    const hablarRef = useRef(null);
    hablarRef.current = hablar;
    const colgarRef = useRef(null);
    colgarRef.current = () => colgarVoz();

    // ── El botón de VECI de la barra de arriba (MainLayout.jsx) ──────────
    // Pide hablar: si no hay llamada, se abre. Y avisa cuando la llamada cambia, para
    // que el botón y el aviso de «VECI en llamada» se vean en cualquier pantalla.
    useEffect(() => {
        const alPedir = (e) => { if (!vozRef.current) hablarRef.current(e?.detail || {}); };
        const alColgar = () => colgarRef.current();
        window.addEventListener('veci:hablar', alPedir);
        window.addEventListener('veci:colgar', alColgar);
        return () => {
            window.removeEventListener('veci:hablar', alPedir);
            window.removeEventListener('veci:colgar', alColgar);
        };
    }, []);
    const estadoLlamada = voz ? (voz.silencio ? 'silencio' : voz.estado) : null;
    useEffect(() => {
        window.dispatchEvent(new CustomEvent('veci:estado', { detail: { activa: Boolean(estadoLlamada), estado: estadoLlamada } }));
    }, [estadoLlamada]);
    useEffect(() => () => window.dispatchEvent(new CustomEvent('veci:estado', { detail: { activa: false, estado: null } })), []);
    // Abierta desde la barra de arriba: llama apenas está la conversación (antes, lo
    // hablado se mezclaría con la que se está cargando).
    const llamoAlAbrir = useRef(false);
    useEffect(() => {
        if (!hablarAlAbrir || llamoAlAbrir.current || cargandoChat || !chatId) return;
        llamoAlAbrir.current = true;
        hablarRef.current(llamadaInicial || {});
    }, [hablarAlAbrir, llamadaInicial, cargandoChat, chatId]);

    // ── Manos libres ─────────────────────────────────────────────────────
    // Escucha el nombre solo con esta pantalla a la vista y sin llamada en curso.
    // Eso lo hace el navegador, gratis; la llamada (que cuesta) se abre al oírlo.
    useEffect(() => {
        const alCambiar = () => setVisible(document.visibilityState === 'visible');
        document.addEventListener('visibilitychange', alCambiar);
        return () => document.removeEventListener('visibilitychange', alCambiar);
    }, []);
    useEffect(() => {
        if (enPanel || !manosLibres || voz || !online || cargandoChat || dictando || !visible || !hayManosLibres()) {
            setEsperandoNombre(false);
            return undefined;
        }
        setEsperandoNombre(true);
        const parar = escucharNombre({
            alOir: (resto) => { setEsperandoNombre(false); setOido(''); hablarRef.current({ porNombre: true, primera: resto }); },
            // Lo que va oyendo, unos segundos: así se ve que escucha y cómo escribió el nombre.
            alEscuchar: (t) => {
                setOido(String(t || '').trim());
                clearTimeout(relojOido.current);
                relojOido.current = setTimeout(() => setOido(''), 6000);
            },
            alError: (texto) => {
                setManosLibres(false);
                try { localStorage.setItem('veci_manos_libres', '0'); } catch { /* sin almacenamiento */ }
                window.dispatchEvent(new CustomEvent('veci:manos-libres', { detail: { si: false } }));
                setMensajes(m => [...m, sello({ rol: 'error', texto })]);
            },
        });
        return parar;
    }, [enPanel, manosLibres, voz, online, cargandoChat, dictando, visible]);

    const alternarManosLibres = () => {
        const si = !manosLibres;
        setManosLibres(si);
        try { localStorage.setItem('veci_manos_libres', si ? '1' : '0'); } catch { /* sin almacenamiento */ }
        window.dispatchEvent(new CustomEvent('veci:manos-libres', { detail: { si } }));
    };
    useEffect(() => {
        window.dispatchEvent(new CustomEvent('veci:dictando', { detail: { activo: dictando } }));
    }, [dictando]);

    // Al irse de la app con la voz prendida, se corta: el micrófono no queda escuchando.
    useEffect(() => {
        const alOcultar = () => { if (document.visibilityState === 'hidden' && vozRef.current) colgarVoz(); };
        document.addEventListener('visibilitychange', alOcultar);
        return () => document.removeEventListener('visibilitychange', alOcultar);
    }, [colgarVoz]);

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
        porGuardar.current = { clave, dia, datos: { companyId: activeCompanyId, id: chatId, mensajes: mensajes.filter(m => !m.pendiente).map(paraGuardar) } };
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
        cerrarVeci();
        let guardado = null;
        try { guardado = JSON.parse(localStorage.getItem(`veciPedido:${clave}`) || 'null'); } catch { /* ilegible: se empieza sin lista */ }
        pedidoRef.current = guardado?.tipo === 'crear_pedido' ? guardado : null;
        setPropuesta(pedidoRef.current);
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
        cerrarVeci();
        cortarDictado.current?.();
        abiertas.delete(clave);
        setPropuesta(pedidoRef.current);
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
        cerrarVeci();
        setPropuesta(pedidoRef.current);
        chatRef.current = id;
        abrir(id);
    };

    // Si se borró la que está abierta, se empieza otra sin guardar la borrada.
    const conversacionBorrada = (id) => {
        if (id !== chatId) return;
        cerrarVeci();
        porGuardar.current = null;
        abiertas.delete(clave);
        setPropuesta(pedidoRef.current);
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
    //
    // `desdeVoz`: la confirmó hablando (confirmarPropuesta, ver veciMotor.js). El
    // resultado le vuelve a VECI por la herramienta; si no, se le avisa aparte.
    const aplicarPropuesta = async ({ desdeVoz = false } = {}) => {
        const p = propuestaRef.current;
        if (!p || aplicando) return { success: false, error: 'No hay nada que confirmar.' };
        if (p.bloqueada) return { success: false, error: p.bloqueada };
        setAplicando(true);
        try {
            const r = await ejecutarPropuesta(p);
            setMensajes(m => [...m, sello(r.success
                ? { rol: 'ia', texto: r.texto }
                : { rol: 'error', texto: r.error })]);
            if (r.success && p.tipo === 'crear_pedido') guardarPedido(null);
            // Si queda un pedido en armado (se confirmó otra cosa, o el pedido falló), vuelve a la vista.
            if (!r.reintentar) { propuestaRef.current = pedidoRef.current; setPropuesta(pedidoRef.current); }
            if (/recordatorio/.test(p.tipo)) contarParaHoy();
            if (!desdeVoz) conexionRef.current?.avisar(r.success ? `La persona confirmó la propuesta. Resultado: ${r.texto}` : `La persona confirmó la propuesta, pero no se pudo: ${r.error}`);
            return r;
        } finally {
            setAplicando(false);
        }
    };
    aplicarRef.current = aplicarPropuesta;

    // `desdeVoz`: dijo que no hablando (cancelarPropuesta, ver veciMotor.js).
    const cancelarPropuesta = ({ desdeVoz = false } = {}) => {
        // Cancelar el pedido en armado es descartar la lista.
        const eraPedido = propuestaRef.current?.tipo === 'crear_pedido';
        if (eraPedido) guardarPedido(null);
        propuestaRef.current = pedidoRef.current;
        setPropuesta(pedidoRef.current);
        setMensajes(m => [...m, sello({ rol: 'ia', texto: eraPedido ? 'Listo, descarté la lista del pedido.' : 'Listo, no hice nada.' })]);
        if (!desdeVoz) conexionRef.current?.avisar(eraPedido ? 'La persona descartó el pedido que se venía armando: no se creó nada.' : 'La persona canceló lo preparado en pantalla: no se hizo nada.');
        return { success: true };
    };
    cancelarRef.current = cancelarPropuesta;

    const preguntar = async (pregunta) => {
        const q = (pregunta ?? texto).trim();
        // Con foto adjunta se puede mandar sin escribir nada: se asume que la
        // pregunta es sobre la imagen.
        if ((!q && !imagen) || pensando || aplicando || cargandoChat) return;

        // Con una propuesta en pantalla, un "sí" o un "no" a secas la resuelve acá
        // mismo. Cualquier otra respuesta va a la IA, que la corrige.
        // Sin proveedor todavía, el «sí» va a VECI (lo pregunta). Con un pedido en armado,
        // un «no» suele ser «nada más», no «bórralo»: también va a VECI.
        let corta = propuesta && !propuesta.bloqueada && !imagen ? respuestaCorta(q) : null;
        if (corta === 'no' && propuesta?.armando) corta = null;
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

        try {
            const data = await pedirALuna({ consulta, foto, previos: mensajes, propuestaVista: propuesta });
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
                // Nada se hizo todavía. Con una llamada en curso, la voz lo sabe para el «sí».
                mostrarPropuesta(data.propuesta || null);
                if (data.propuesta && !data.propuesta.bloqueada) conexionRef.current?.avisarPropuesta(data.propuesta);
            }
        } finally {
            setPensando(false);
        }
    };

    // Los botones de arriba: 44 px para el dedo; en el teléfono entran los cuatro
    // porque el cupo pasó debajo del título.
    const botonCabecera = 'relative h-11 w-11 shrink-0 flex items-center justify-center rounded-xl text-[var(--color-text-muted)] hover:text-[var(--color-text)] hover:bg-[var(--glass-bg)] disabled:opacity-40';

    return (
        <div className={enPanel ? 'flex flex-col h-full min-h-0' : 'flex flex-col h-[calc(100vh-8rem)] max-w-3xl mx-auto'}>
            {/* Cabecera */}
            <div className="flex items-center gap-1 pb-3 border-b border-[var(--glass-border)]">
                {!enPanel && <Sparkles size={20} className="text-[var(--color-primary)] shrink-0 mr-1" />}
                <div className="flex-1 min-w-0">
                    <h1 className="text-lg font-bold text-[var(--color-text)] truncate">VECI</h1>
                    {cupo && (
                        <p className={`text-[11px] font-medium truncate ${cupo.avisar ? 'text-amber-400' : 'text-[var(--color-text-muted)]'}`}>
                            {cupo.restantes.toLocaleString('es-CL')} consultas este mes
                        </p>
                    )}
                </div>
                {/* Hablar con VECI: en la misma conversación, con interrupciones. */}
                {hayVozVeci() && (
                    <button type="button" onClick={() => hablar()} disabled={!online || cargandoChat}
                        className={`relative h-11 w-11 shrink-0 flex items-center justify-center rounded-xl disabled:opacity-40 ${voz
                            ? 'bg-red-500/15 text-red-400 hover:bg-red-500/25'
                            : 'text-[var(--color-primary)] hover:bg-[var(--glass-bg)]'}`}
                        title={voz ? 'Colgar' : 'Hablar con VECI'} aria-label={voz ? 'Colgar' : 'Hablar con VECI'}>
                        {voz ? <PhoneOff size={20} /> : <AudioLines size={20} />}
                    </button>
                )}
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
                {cabeceraExtra}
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
                            Soy VECI. Pregúntame lo que quieras de tu negocio, o pídeme que haga algo.
                            <br />
                            También te recuerdo cosas: «recuérdame el viernes pagar la luz».
                            {hayVozVeci() && (
                                <>
                                    <br />
                                    Si prefieres, háblame: toca <AudioLines size={14} className="inline -mt-0.5" /> arriba.
                                </>
                            )}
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
                    <div key={i} data-rol={m.rol} data-voz={m.voz ? '1' : undefined} className={`flex ${m.rol === 'user' ? 'justify-end' : 'justify-start'}`}>
                        <div className={`${m.rol === 'ia' && !m.pendiente && conTabla(m.texto) ? 'w-full max-w-full min-w-0' : 'max-w-[85%]'} rounded-xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words ${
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
                            {m.voz && m.rol === 'user' && <Mic size={12} className="inline mr-1 -mt-0.5 opacity-70" aria-label="Lo dijo hablando" />}
                            {m.pendiente
                                ? <span className="animate-pulse">…</span>
                                : m.rol === 'ia' ? <TextoVeci texto={m.texto} /> : m.texto}
                            {m.reportes?.length > 0 && (
                                <div className="mt-2 pt-2 border-t border-[var(--glass-border)] text-[11px] text-[var(--color-text-muted)]">
                                    Consultó: {m.reportes.join(', ')}
                                </div>
                            )}
                        </div>
                    </div>
                ))}

                {/* Lo que VECI va diciendo, mientras lo dice. */}
                {vivo && (
                    <div className="flex justify-start" data-prueba="vivo">
                        <div className="max-w-[85%] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words bg-[var(--glass-bg)] border border-[var(--glass-border)] text-[var(--color-text)] opacity-80">
                            {vivo}
                        </div>
                    </div>
                )}

                {pensando && !voz && (
                    <div className="flex justify-start">
                        <div className="flex items-center gap-2 bg-[var(--glass-bg)] border border-[var(--glass-border)] rounded-xl px-3.5 py-2.5 text-sm text-[var(--color-text-muted)]">
                            <Loader2 size={14} className="animate-spin shrink-0" />
                            {avance || 'Revisando tus datos…'}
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

                    {/* Con muchos renglones (un conteo de 131 productos) la lista se
                        desliza dentro de la tarjeta y el botón sigue a la vista. */}
                    {propuesta.items?.length > 0 && (
                        <div data-prueba="propuesta-items" className="rounded-lg overflow-y-auto max-h-72 border border-[var(--glass-border)]">
                            {propuesta.items.map((it, i) => (
                                <div key={i} className={`flex items-baseline gap-2 px-2.5 py-1.5 text-xs ${i % 2 ? 'bg-[var(--glass-bg)]' : ''}`}>
                                    <span className="flex-1 min-w-0 break-words text-[var(--color-text)]">{it.nombre}</span>
                                    {it.cambio
                                        ? <span className="shrink-0 text-right tabular-nums text-[var(--color-text-muted)]">{it.cambio}</span>
                                        : <span className="shrink-0 text-right text-[var(--color-text-muted)]">{it.cantidad} × {it.costo}{it.total ? <> = <b className="text-[var(--color-text)]">{it.total}</b></> : null}</span>}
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

                    {propuesta.bloqueada && (
                        <p data-prueba="bloqueada" className="text-xs font-medium text-amber-400">{propuesta.bloqueada}</p>
                    )}

                    <div className="flex gap-2">
                        <button
                            onClick={aplicarPropuesta}
                            disabled={aplicando || pensando || Boolean(propuesta.bloqueada)}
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
                            {propuesta.tipo === 'crear_pedido' ? 'Descartar' : 'Cancelar'}
                        </button>
                    </div>
                </div>
            )}

            {/* La llamada con VECI: estado, tiempo, silenciar y colgar. */}
            {voz && (
                <div data-prueba="llamada" className="mt-3 rounded-xl border border-[var(--color-primary)]/40 bg-[var(--color-primary)]/10 px-3 py-2 space-y-1">
                <div className="flex items-center gap-3">
                    <span className={`h-3 w-3 shrink-0 rounded-full ${voz.silencio ? 'bg-[var(--color-text-muted)]'
                        : voz.estado === 'hablando' ? 'bg-[var(--color-primary)] animate-pulse'
                            : ['escuchando', 'nombre'].includes(voz.estado) ? 'bg-green-500 animate-pulse' : 'bg-amber-400 animate-pulse'}`} />
                    <div className="flex-1 min-w-0">
                        <p className="text-sm font-semibold text-[var(--color-text)] truncate">
                            {voz.silencio ? 'Micrófono silenciado'
                                : soloNombre && voz.estado === 'escuchando' ? ESPERA_NOMBRE
                                    : ESTADO_VOZ[voz.estado] || 'Conectando…'}
                        </p>
                        <p className="text-[11px] text-[var(--color-text-muted)] truncate" data-prueba="llamada-detalle">
                            {voz.estado === 'conectando' ? 'Un momento'
                                : soloNombre && ignorado && ahora - ignorado.en < IGNORADO_MS ? `No era para VECI: «${ignorado.texto}»`
                                    : `${reloj(Math.max(0, ahora - voz.desde) / 1000)} · ${soloNombre ? 'dile «VECI» para hablarle o para cortarla' : 'puedes interrumpirla cuando quieras'}`}
                        </p>
                    </div>
                    <button type="button" onClick={silenciar} disabled={voz.estado === 'conectando'}
                        className="h-11 w-11 shrink-0 flex items-center justify-center rounded-xl border border-[var(--glass-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)] disabled:opacity-40"
                        title={voz.silencio ? 'Activar el micrófono' : 'Silenciar el micrófono'} aria-label={voz.silencio ? 'Activar el micrófono' : 'Silenciar el micrófono'}>
                        {voz.silencio ? <MicOff size={18} /> : <Mic size={18} />}
                    </button>
                    <button type="button" onClick={() => colgarVoz()}
                        className="min-h-11 px-3 shrink-0 inline-flex items-center gap-1.5 rounded-xl bg-red-600 text-white text-sm font-bold hover:opacity-90">
                        <PhoneOff size={16} /> Colgar
                    </button>
                </div>
                {/* Con gente alrededor: que conteste (y se calle) solo si le dicen «VECI». */}
                <button type="button" role="switch" aria-checked={soloNombre} onClick={alternarSoloNombre} disabled={voz.estado === 'conectando'}
                    data-prueba="solo-nombre"
                    className="w-full min-h-11 flex items-center gap-3 text-left disabled:opacity-40">
                    <span className="flex-1 min-w-0">
                        <span className="block text-xs font-semibold text-[var(--color-text)]">Solo cuando le digo «VECI»</span>
                        <span className="block text-[11px] text-[var(--color-text-muted)]">Para cuando hay gente hablando cerca</span>
                    </span>
                    <span className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${soloNombre ? 'bg-[var(--color-primary)]' : 'bg-[var(--glass-border)]'}`}>
                        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${soloNombre ? 'left-[18px]' : 'left-0.5'}`} />
                    </span>
                </button>
                </div>
            )}

            {/* Entrada */}
            <div className="pt-3 border-t border-[var(--glass-border)] space-y-2">
                {/* Manos libres: llamarla diciendo «VECI». */}
                {!enPanel && hayManosLibres() && hayVozVeci() && !voz && (
                    <div className="flex items-center gap-2">
                        <button type="button" role="switch" aria-checked={manosLibres} onClick={alternarManosLibres} disabled={!online}
                            data-prueba="manos-libres"
                            className={`min-h-11 shrink-0 inline-flex items-center gap-2 px-3 rounded-xl border text-sm font-semibold disabled:opacity-40 ${manosLibres
                                ? 'border-[var(--color-primary)]/50 bg-[var(--color-primary)]/10 text-[var(--color-primary)]'
                                : 'border-[var(--glass-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]'}`}>
                            <Ear size={16} />
                            Manos libres
                            <span className={`relative h-5 w-9 rounded-full transition-colors ${manosLibres ? 'bg-[var(--color-primary)]' : 'bg-[var(--glass-border)]'}`}>
                                <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${manosLibres ? 'left-[18px]' : 'left-0.5'}`} />
                            </span>
                        </button>
                        <p className="min-w-0 text-xs text-[var(--color-text-muted)] truncate">
                            {!manosLibres ? 'Llámala diciendo «VECI»'
                                : esperandoNombre ? <span className="inline-flex items-center gap-1.5 min-w-0"><span className="h-2 w-2 shrink-0 rounded-full bg-green-500 animate-pulse" /><span className="truncate" data-prueba="oido">{oido ? `Oí: «${oido}»` : 'Di «VECI» y tu pregunta'}</span></span>
                                    : 'En pausa'}
                        </p>
                    </div>
                )}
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
                    {hayDictado() && !dictadoRoto && !voz && (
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
                                : voz ? 'También puedes escribirle'
                                    : dictando ? 'Escuchando… habla tranquilo'
                                    : imagen ? 'Pregunta algo sobre la imagen (o envía sin texto)'
                                        : propuesta?.armando ? (propuesta.bloqueada ? 'Dime qué más compraste o a quién es el pedido' : 'Dime qué más compraste, o «sí» para crearlo')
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
