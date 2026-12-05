// La voz de VECI (OpenAI Realtime), del lado del navegador.
//
// VECI hablada (Kevin, 3-dic-2026: «mini + luna»): la voz de Realtime escucha,
// habla y se deja interrumpir, pero NO contesta con datos. Toda pregunta del
// negocio y todo pedido se lo pasa a luna con la herramienta consultarVeci
// (/api/ai/consultar, el mismo motor de lo escrito), y lee lo que luna escribió con
// las cifras ya en palabras (cifrasEnPalabras.js). En la pantalla queda el texto de
// luna tal cual: lo escrito y lo hablado salen del mismo lado.
//
// Medido el 3-dic-2026, 21 preguntas habladas: Realtime mini sola dijo mal 2 cifras;
// mini leyendo a luna con las cifras en palabras, 0. Y cuesta menos: la voz ya no
// carga las instrucciones de los 47 temas en cada pregunta.
//
// No sabe nada de WebRTC: recibe los eventos de la sesión, manda los suyos con
// `enviar` y pide lo de afuera con `servidor`. Así se prueba en Node con un canal
// falso (scripts/optim/test-veci.mjs). La conexión está en src/lib/veciConexion.js.
//
// Lo que escribe luna solo PREPARA. Lo hace la persona, con el botón o con un «sí»:
// confirmarPropuesta revisa que de verdad lo haya dicho (la transcripción).
//
// SOLO SI ME DICEN «VECI» (Kevin, 4-dic-2026, con gente en el local): la sesión no
// contesta ni se calla sola (veciTurnos.js). Cada pedazo que se oye llega transcrito y
// acá se decide: si la nombraron, se calla (si estaba hablando) y contesta lo que le
// dijeron, sin el nombre; si no, se borra de la conversación y no pasa nada. Decir solo
// «VECI» la deja escuchando unos segundos: lo siguiente no necesita el nombre. Los
// pedazos los corta el navegador (veciEscucha.js): con la detección de OpenAI, cualquier
// voz le cortaba el audio a VECI.

import { respuestaCorta } from './respuestaCorta.js';
import { paraDecir } from './cifrasEnPalabras.js';
import { quitarNombre } from './despertarVeci.js';
import { entradaDeAudio } from './veciTurnos.js';

const MAX_VUELTAS = 6;                    // idas y vueltas con herramientas por pregunta
const ESPERA_TRANSCRIPCION_MS = 4000;
const REINTENTOS = 3;                     // ante el tope de OpenAI por minuto
const VENTANA_MS = 8000;                  // tras decir solo «VECI»: lo siguiente va sin el nombre
const ANTES_DE_LA_VENTANA_MS = 4000;      // «VECI… ¿cuánto vendí?» puede empezar antes de que llegue el «VECI» transcrito

const mensajeSistema = (texto) => ({
    type: 'conversation.item.create',
    item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: texto }] },
});

const usoVacio = () => ({ input: 0, cached: 0, output: 0, audio: { input: 0, cached: 0, output: 0 }, imagen: { input: 0, cached: 0 } });
function sumarUso(a, u = {}) {
    const e = u.input_token_details || {};
    const c = e.cached_tokens_details || {};
    const s = u.output_token_details || {};
    a.input += u.input_tokens || 0;
    a.cached += e.cached_tokens || 0;
    a.output += u.output_tokens || 0;
    a.audio.input += e.audio_tokens || 0;
    a.audio.cached += c.audio_tokens || 0;
    a.audio.output += s.audio_tokens || 0;
}
const conUso = (u) => u.input + u.output > 0;

// Una despedida clara y corta: «chao», «chao VECI, gracias», «eso es todo». Si la voz no
// llama a colgar, se corta igual después de que conteste.
const DESPEDIDA = /\b(chao|chau|adios|hasta luego|hasta manana|nos vemos|eso es todo|eso seria todo|eso era todo|eso nomas|eso no mas|no necesito nada mas)\b/;
export const esDespedida = (texto) => {
    const t = String(texto || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    return !/[?¿]/.test(String(texto)) && t.split(' ').length <= 7 && DESPEDIDA.test(t);
};
// «VECI, para»: se calla y escucha, sin contestar. Contestándolo, probando (4-dic-2026),
// la voz una vez lo tomó como despedida y colgó.
const PARAR = /^(para|pare|parale|espera|esperate|espere|callate|calla|silencio|stop|basta|alto|detente|ya basta|ya para|ok para)$/;
export const esParar = (texto) => PARAR.test(String(texto || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim());
const comparable = (t) => String(t).normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9ñ ]/g, '').replace(/\s+/g, ' ').trim();

/** Lo que dijo la voz en una respuesta. */
const dichoDe = (salida = []) => salida
    .filter((o) => o.type === 'message')
    .flatMap((o) => o.content || [])
    .map((c) => c.transcript || c.text || '')
    .join(' ').replace(/\s+/g, ' ').trim();

/**
 * @param {object} op
 *   enviar(evento)                         manda un evento a la sesión
 *   servidor.consultar({pregunta, itemId}) → la respuesta de /api/ai/consultar
 *   servidor.uso({tipo, uso, segundos})    → {cupo, voz}
 *   alEvento(tipo, datos)                  avisos para la pantalla (ver abajo)
 *   propuestaActual()                      la que está en pantalla sin confirmar, o null
 *   alConfirmar()                          la hace la pantalla → {success, texto | error}
 *   alCancelar()                           la descarta la pantalla
 *   moneda                                 para leer los montos («pesos», «soles»…)
 *   soloNombre                             contesta solo si la nombran (ver arriba)
 *
 * Avisos: 'escuchando' | 'hablando' | 'pensando' (bool) | 'usuario_voz' {itemId, texto, listo}
 *         | 'parcial' {texto} | 'respuesta' {texto, propuesta, reportes, charla, error}
 *         | 'cupo' (cupo) | 'error' (texto)
 *         | 'nombre' (la nombraron sola: escucha) | 'ignorado' {texto} (no era para ella)
 */
export function crearMotor({
    enviar, servidor, alEvento = () => {}, propuestaActual = () => null,
    alConfirmar = async () => ({ success: false, error: 'Sin pantalla' }), alCancelar = async () => ({ success: true }),
    moneda = 'CLP', soloNombre: soloNombreAlAbrir = false, ventanaMs = VENTANA_MS,
}) {
    let turno = null;         // la pregunta en curso
    let activa = false;       // hay una respuesta generándose
    let pedida = false;       // se mandó response.create y todavía no llega response.created
    const porRespuesta = new Map();   // id de respuesta → su pregunta (con voz se cruzan)
    let porCrear = false;     // pedir otra respuesta apenas termine la actual
    let ultimoReporteVoz = Date.now();
    let parcial = '';
    let ultimoDicho = null;   // { itemId, texto (null mientras se transcribe), esperas[] }
    let cerrado = false;
    let hablando = false;     // su voz está sonando
    let despedida = false;    // la persona se despidió: colgar después de contestar
    let porColgar = false;
    let relojColgar = null;
    // Solo si me dicen «VECI»:
    let soloNombre = Boolean(soloNombreAlAbrir);
    let inicioHabla = 0;              // cuándo empezó el pedazo que se está oyendo
    const porRevisar = new Map();     // pedazo oído → cuándo empezó (se decide al llegar su texto)
    let ventanaDesde = 0;             // escuchando sin el nombre, entre estas dos horas
    let ventanaHasta = 0;
    let relojVentana = null;

    const nuevoTurno = (extra = {}) => {
        // conLuna: ya se mostró la respuesta de luna (lo que lea la voz no se repite).
        // accion: confirmó o canceló (la pantalla ya lo anotó).
        // saludo: el «dime» al llamarla por su nombre (no queda escrito).
        turno = { uso: usoVacio(), vueltas: 0, conLuna: false, accion: false, saludo: false, abandonado: false, itemId: null, ...extra };
        return turno;
    };

    // ── Colgar: cuando termina de despedirse ─────────────────────────────
    // La despedida sigue sonando después de que llega la respuesta: se corta cuando
    // se calla (o a los 8 s, por si el audio nunca avisa).
    const colgarYa = () => {
        if (cerrado || !porColgar) return;
        porColgar = false;
        clearTimeout(relojColgar);
        alEvento('colgar');
    };
    function pedirColgar() {
        if (porColgar) return;
        porColgar = true;
        relojColgar = setTimeout(colgarYa, 8000);
        if (!hablando) setTimeout(() => { if (!hablando) colgarYa(); }, 600);
    }

    const crearRespuesta = () => {
        if (activa || pedida) { porCrear = true; return; }
        pedida = true;
        enviar({ type: 'response.create' });
    };

    async function reportar(t) {
        const segundos = Math.max(0, (Date.now() - ultimoReporteVoz) / 1000);
        ultimoReporteVoz = Date.now();
        if (!conUso(t.uso) && !segundos) return;
        try {
            const r = await servidor.uso({ tipo: 'voz', uso: t.uso, segundos });
            if (r?.cupo) alEvento('cupo', r.cupo);
        } catch { /* sin conexión: se pierde ese registro, no la respuesta */ }
    }

    function terminar(t) {
        if (turno === t) turno = null;
        reportar(t);
        alEvento('pensando', false);
    }

    // ── Lo último que dijo la persona (la transcripción llega aparte) ─────
    const esperarDicho = () => new Promise((ok) => {
        if (!ultimoDicho || ultimoDicho.texto != null) return ok(ultimoDicho?.texto ?? '');
        const reloj = setTimeout(() => ok(ultimoDicho?.texto ?? ''), ESPERA_TRANSCRIPCION_MS);
        ultimoDicho.esperas.push((txt) => { clearTimeout(reloj); ok(txt); });
    });

    async function confirmar(t) {
        if (!propuestaActual()) return { error: 'No hay nada preparado en pantalla. Pásale el pedido a consultarVeci de nuevo.' };
        const dicho = await esperarDicho();
        if (respuestaCorta(dicho) !== 'si') {
            return { error: `No hubo un «sí» claro (la persona dijo: «${dicho || 'nada'}»). Pregúntale si confirma.` };
        }
        t.accion = true;
        const r = await alConfirmar();
        return r?.success ? { hecho: r.texto } : { error: r?.error || 'No se pudo hacer.' };
    }

    async function cancelar(t) {
        if (!propuestaActual()) return { hecho: 'No había nada preparado.' };
        t.accion = true;
        await alCancelar();
        return { hecho: 'Cancelado: no se hizo nada.' };
    }

    // ── consultarVeci: la pregunta va a luna ─────────────────────────────
    async function consultarLuna(t, argumentos) {
        let pregunta = '';
        try { pregunta = String(JSON.parse(argumentos || '{}').pregunta || '').trim(); } catch { /* sin argumentos */ }
        const dicho = await esperarDicho();
        // Un «sí» o un «no» a secas con algo en pantalla no es una pregunta: es la
        // respuesta a la propuesta. Mismo criterio que lo escrito (Asistente.jsx).
        if (propuestaActual()) {
            const corta = respuestaCorta(dicho);
            if (corta === 'si') return confirmar(t);
            // Con un pedido en armado, «no» suele ser «nada más», no «bórralo»: va a luna.
            if (corta === 'no' && !propuestaActual().armando) return cancelar(t);
        }
        if (!pregunta && !dicho) return { error: 'No se entendió la pregunta. Pídele que la repita.' };
        // A luna le llega lo que entendió la voz y, si no es lo mismo, también lo que
        // quedó transcrito: la voz a veces lo dice con sus palabras.
        if (!pregunta) pregunta = dicho;
        else if (dicho && comparable(dicho) !== comparable(pregunta)) pregunta = `${pregunta}\n[Lo que dijo la persona, transcrito: «${dicho}»]`;

        alEvento('pensando', true);
        const r = await servidor.consultar({ pregunta, itemId: t.itemId });
        if (cerrado) return { error: 'Se cortó.' };
        t.conLuna = true;
        if (!r?.success) {
            const msg = r?.message || r?.error || 'No pude responder esa consulta.';
            alEvento('respuesta', { texto: null, error: msg });
            return { error: msg };
        }
        alEvento('respuesta', { texto: r.respuesta, propuesta: r.propuesta || null, reportes: r.reportes || [] });
        return {
            respuesta: paraDecir(r.respuesta, moneda),
            propuesta: !r.propuesta ? null
                : r.propuesta.bloqueada ? 'La lista quedó en la pantalla; falta el proveedor para poder crearla.'
                    : r.propuesta.armando ? 'La lista quedó en la pantalla, sin crear.'
                        : 'Quedó preparado en la pantalla, sin hacer. Pregunta si lo confirma.',
        };
    }

    // ── Una respuesta terminó ────────────────────────────────────────────
    async function alTerminarRespuesta(resp) {
        activa = false;
        const t = porRespuesta.get(resp.id) || turno || nuevoTurno();
        porRespuesta.delete(resp.id);
        sumarUso(t.uso, resp.usage);
        const salida = resp.output || [];
        const llamadas = salida.filter((o) => o.type === 'function_call' && o.status !== 'incomplete');
        const dicho = dichoDe(salida);
        parcial = '';

        // Tope de OpenAI por minuto (es de toda la organización, no de este cliente): se
        // espera lo que pide y se vuelve a intentar, hasta 3 veces. Probándolo, 3-dic-2026.
        const error = resp.status_details?.error;
        if (resp.status === 'failed' && error?.code === 'rate_limit_exceeded' && !llamadas.length && (t.reintentos || 0) < REINTENTOS) {
            t.reintentos = (t.reintentos || 0) + 1;
            const m = String(error.message || '').match(/try again in ([\d.]+)(ms|s)/);
            const s = m ? Number(m[1]) / (m[2] === 'ms' ? 1000 : 1) : 1;
            setTimeout(() => { if (!cerrado && !t.abandonado) crearRespuesta(); }, Math.min(Math.max(s, 0.5), 10) * 1000 + 250);
            return;
        }

        // Cancelada: la persona la interrumpió hablando. Lo importante ya está escrito.
        if ((resp.status === 'cancelled' || resp.status === 'failed') && !llamadas.length) {
            if (resp.status === 'failed') {
                alEvento('error', error?.code === 'rate_limit_exceeded'
                    ? 'VECI tiene mucha demanda en este momento. Intenta de nuevo en unos segundos.'
                    : 'VECI no pudo responder esta vez. Intenta de nuevo.');
                console.warn('[veci] respuesta fallida:', error);
            }
            terminar(t);
            if (porCrear) { porCrear = false; crearRespuesta(); }
            return;
        }

        // Se despidió y llamó a colgar: queda su despedida y se corta al terminar de hablar.
        if (llamadas.some((ll) => ll.name === 'colgar')) {
            if (dicho && !t.saludo) alEvento('respuesta', { texto: dicho, charla: true });
            terminar(t);
            pedirColgar();
            return;
        }

        if (llamadas.length) {
            t.vueltas += 1;
            for (const ll of llamadas) {
                let resultado;
                try {
                    if (ll.name === 'consultarVeci') resultado = await consultarLuna(t, ll.arguments);
                    else if (ll.name === 'confirmarPropuesta') resultado = await confirmar(t);
                    else if (ll.name === 'cancelarPropuesta') resultado = await cancelar(t);
                    else resultado = { error: 'Herramienta no disponible.' };
                } catch (e) {
                    resultado = { error: `No se pudo consultar: ${e.message}` };
                }
                if (cerrado) return;
                enviar({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: ll.call_id, output: JSON.stringify(resultado) } });
            }
            // Si la persona la interrumpió mientras tanto, ya hay otra pregunta en curso:
            // lo de luna quedó en la pantalla, pero no se lee la vieja.
            if (t.abandonado) { terminar(t); return; }
            if (t.vueltas >= MAX_VUELTAS) {
                alEvento('error', 'No pude terminar de resolver esa consulta. Prueba preguntándola de otra forma.');
                terminar(t);
                return;
            }
            crearRespuesta();
            return;
        }

        // ── Respuesta final ──
        // Si fue una consulta, lo que leyó ya está escrito (el texto de luna). Si solo
        // conversó («hola», «¿me escuchas?»), lo que dijo queda en la conversación.
        if (dicho && !t.conLuna && !t.accion && !t.saludo) alEvento('respuesta', { texto: dicho, charla: true });
        terminar(t);
        // Dijo «chao» y la voz contestó sin colgar: se corta igual.
        if (despedida && !t.abandonado) { pedirColgar(); return; }
        if (porCrear) { porCrear = false; crearRespuesta(); }
    }

    // ── Solo si me dicen «VECI» ──────────────────────────────────────────
    /** La nombraron sola (o recién se abrió la llamada): lo siguiente va sin el nombre. */
    function abrirVentana(ms = ventanaMs) {
        ventanaDesde = Date.now();
        ventanaHasta = ventanaDesde + ms;
        clearTimeout(relojVentana);
        relojVentana = setTimeout(() => {
            ventanaHasta = 0;
            if (!cerrado && !turno && !activa && !pedida && !hablando) alEvento('escuchando');
        }, ms);
    }

    /** Deja lo que estaba haciendo: la persona le habló a ella. */
    function callarse() {
        if (turno) turno.abandonado = true;
        if (activa) enviar({ type: 'response.cancel', event_id: 'callar_' + Date.now() });
        if (hablando) enviar({ type: 'output_audio_buffer.clear', event_id: 'callar_' + Date.now() });
        if (porColgar) { porColgar = false; clearTimeout(relojColgar); }
    }

    /** Llegó el texto de un pedazo oído: ¿era para ella? */
    function revisarPedazo(itemId, texto) {
        const inicio = porRevisar.get(itemId);
        porRevisar.delete(itemId);
        const borrar = () => enviar({ type: 'conversation.item.delete', item_id: itemId, event_id: 'borrar_' + itemId });
        if (!texto) { borrar(); return; }
        const enVentana = ventanaHasta > 0 && inicio <= ventanaHasta && inicio >= ventanaDesde - ANTES_DE_LA_VENTANA_MS;
        const { oido, resto } = quitarNombre(texto);
        if (!oido && !enVentana) {
            // Otra persona (o ella, sin nombrarla): ni contesta ni se calla, y no queda en
            // la conversación de la voz.
            borrar();
            alEvento('ignorado', { texto });
            return;
        }
        const dicho = oido ? resto : texto;
        // Solo el nombre, o «para»: se calla y escucha lo que sigue.
        if (!dicho || esParar(dicho)) {
            borrar();
            callarse();
            abrirVentana();
            alEvento('nombre');
            return;
        }
        callarse();
        ventanaHasta = 0;
        clearTimeout(relojVentana);
        nuevoTurno({ itemId });
        ultimoDicho = { itemId, texto: dicho, esperas: [] };
        despedida = esDespedida(dicho);
        alEvento('usuario_voz', { itemId, texto: dicho, listo: true });
        // La voz oye el audio entero: se le dice qué fue lo dicho a ella.
        enviar(mensajeSistema(`La persona te dijo: «${dicho}». Si en el audio se oye algo más, es otra gente: no lo atiendas.`));
        crearRespuesta();
    }

    /**
     * La voz detectada en el navegador (veciEscucha.js), cuando los pedazos los corta él:
     * 'empieza' | 'termina' (se manda el pedazo a transcribir) | 'limpia' (silencio: se
     * descarta lo acumulado).
     */
    function oir(que) {
        if (cerrado || !soloNombre) return;
        if (que === 'empieza') inicioHabla = Date.now();
        else if (que === 'termina') enviar({ type: 'input_audio_buffer.commit', event_id: 'cortar_' + Date.now() });
        else if (que === 'limpia') enviar({ type: 'input_audio_buffer.clear', event_id: 'limpiar_' + Date.now() });
    }

    /** Cambia el modo en plena llamada. */
    function ponerSoloNombre(si, { vozLocal = true } = {}) {
        if (cerrado) return;
        soloNombre = Boolean(si);
        porRevisar.clear();
        ventanaHasta = 0;
        clearTimeout(relojVentana);
        enviar({ type: 'session.update', session: { type: 'realtime', audio: { input: entradaDeAudio(soloNombre, { vozLocal }) } } });
    }

    // ── Los eventos de la sesión ─────────────────────────────────────────
    function recibir(ev) {
        if (cerrado || !ev?.type) return;
        switch (ev.type) {
            case 'response.created':
                pedida = false;
                activa = true;
                // La respuesta la crea la sesión sola: queda atada a la pregunta en curso.
                if (ev.response?.id) porRespuesta.set(ev.response.id, turno || nuevoTurno());
                break;
            case 'response.done':
                alTerminarRespuesta(ev.response || {});
                break;
            case 'response.output_audio_transcript.delta': {
                // Lo que va diciendo, solo si todavía no hay nada escrito para esta pregunta.
                const t = porRespuesta.get(ev.response_id) || turno;
                if (t?.conLuna || t?.accion) break;
                parcial += ev.delta || '';
                alEvento('parcial', { texto: parcial });
                break;
            }
            case 'input_audio_buffer.speech_started':
                // Solo si me dicen «VECI»: hablar no cambia nada hasta saber qué se dijo.
                if (soloNombre) { inicioHabla = Date.now(); break; }
                // Habla encima: si había una pregunta en curso, queda atrás.
                if (turno) turno.abandonado = true;
                // Y si se estaba despidiendo, sigue la conversación.
                if (porColgar) { porColgar = false; clearTimeout(relojColgar); }
                despedida = false;
                alEvento('escuchando');
                break;
            case 'input_audio_buffer.committed': {
                if (soloNombre) { porRevisar.set(ev.item_id, inicioHabla || Date.now()); break; }
                const anterior = turno;
                nuevoTurno({ itemId: ev.item_id });
                if (anterior && anterior !== turno) anterior.abandonado = true;
                ultimoDicho = { itemId: ev.item_id, texto: null, esperas: [] };
                despedida = false;
                alEvento('usuario_voz', { itemId: ev.item_id, texto: null, listo: false });
                break;
            }
            case 'conversation.item.input_audio_transcription.completed':
            case 'conversation.item.input_audio_transcription.failed': {
                const texto = ev.type.endsWith('completed') ? String(ev.transcript || '').trim() : '';
                if (porRevisar.has(ev.item_id)) { revisarPedazo(ev.item_id, texto); break; }
                if (ultimoDicho?.itemId === ev.item_id) {
                    ultimoDicho.texto = texto;
                    ultimoDicho.esperas.splice(0).forEach((f) => f(texto));
                    if (esDespedida(texto)) {
                        despedida = true;
                        // La voz ya contestó antes de que llegara la transcripción.
                        if (!turno && !activa && !pedida) pedirColgar();
                    }
                }
                alEvento('usuario_voz', { itemId: ev.item_id, texto, listo: true });
                break;
            }
            case 'output_audio_buffer.started':
                hablando = true;
                alEvento('hablando');
                break;
            case 'output_audio_buffer.stopped':
            case 'output_audio_buffer.cleared':
                hablando = false;
                alEvento('escuchando');
                if (porColgar) setTimeout(() => { if (!hablando) colgarYa(); }, 300);
                break;
            case 'error': {
                const msg = ev.error?.message || 'Error de VECI';
                // Callarla justo cuando ya había terminado, borrar un pedazo que ya no está o
                // mandar un pedazo vacío: no pasa nada.
                if (/^(callar|borrar|cortar|limpiar)_/.test(ev.error?.event_id || '') || ev.error?.code === 'response_cancel_not_active') break;
                // Pedir una respuesta con otra en curso: se pide de nuevo al terminar.
                if (/active response|already has an active/i.test(msg)) { pedida = false; porCrear = true; break; }
                console.warn('[veci]', ev.error);
                pedida = false;
                if (turno && !activa) terminar(turno);
                alEvento('error', msg);
                break;
            }
            default:
        }
    }

    /** Lo que hay en pantalla sin confirmar: la voz tiene que saberlo para el «sí». */
    function avisarPropuesta(p) {
        enviar(mensajeSistema(p.armando
            ? 'Hay un pedido en armado en la pantalla, SIN crear. Si la persona pide crearlo, llama a confirmarPropuesta; si pide descartarlo, a cancelarPropuesta; si dicta más productos, dice «no» o «nada más», pásalo a consultarVeci.'
            : `Hay algo preparado en la pantalla, SIN confirmar (${p.tipo}). Si la persona dice que sí, llama a confirmarPropuesta; si dice que no, a cancelarPropuesta; si pide un cambio, pásalo a consultarVeci.`));
    }

    /**
     * Lo que dijo junto con su nombre, al llamarla sin tocar nada («VECI, ¿cuánto vendí
     * hoy?»): lo escuchó el navegador antes de abrir la llamada, así que entra escrito.
     */
    function preguntarTexto(texto) {
        if (cerrado || !texto) return;
        nuevoTurno();
        ultimoDicho = { itemId: null, texto, esperas: [] };
        despedida = esDespedida(texto);
        enviar({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: texto }] } });
        crearRespuesta();
    }

    /** La llamaron solo por su nombre: contesta «dime» y escucha. */
    function saludar() {
        if (cerrado) return;
        nuevoTurno({ saludo: true });
        pedida = true;
        enviar({ type: 'response.create', response: { instructions: 'Contesta solo «Dime, te escucho» o algo igual de corto, en español de Chile. Nada más.' } });
        // Lo que diga después del «dime» no necesita el nombre (más lo que dura el «dime»).
        if (soloNombre) abrirVentana(ventanaMs + 3000);
    }

    /** Algo que la voz tiene que saber, sin que conteste (p. ej. «confirmó con el botón»). */
    const avisar = (texto) => { if (!cerrado) enviar(mensajeSistema(texto)); };

    function cerrar() {
        if (cerrado) return;
        cerrado = true;
        clearTimeout(relojColgar);
        clearTimeout(relojVentana);
        // Los segundos que quedaron sin anotar.
        reportar(turno || { uso: usoVacio() });
        turno = null;
    }

    return {
        recibir, avisar, avisarPropuesta, preguntarTexto, saludar, cerrar, ponerSoloNombre, oir,
        get ocupado() { return Boolean(turno) || activa || pedida; },
        get soloNombre() { return soloNombre; },
    };
}
