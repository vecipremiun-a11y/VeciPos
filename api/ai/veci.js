// La voz de VECI: la llamada con OpenAI Realtime.
//
// Kevin (3-dic-2026) eligió «mini + luna», con las mediciones a la vista: la voz de
// Realtime (gpt-realtime-2.1-mini) escucha, habla y se deja interrumpir, y luna
// (/api/ai/consultar, el motor de lo escrito) contesta todo. La voz no tiene ni las
// herramientas del negocio ni sus datos: su única herramienta de datos le pasa la
// pregunta a luna, y lee lo que luna escribió. Una sola VECI, escrita o hablada.
//
// Medido con 21 preguntas habladas: Realtime mini sola dijo mal 2 cifras; mini
// leyendo a luna con las cifras en palabras, 0. Y cuesta menos (US$ 0,0070 contra
// 0,0107 por pregunta). Detalle en scripts/optim/reports/VECI_REPORT.md.
//
// CÓMO VIAJA
//   1. abrir  El navegador arma su oferta WebRTC (con el micrófono) y la manda acá.
//             Este servidor pasa los candados y abre la llamada con OpenAI con la
//             clave permanente. Al navegador vuelve solo la respuesta SDP: ni la
//             clave ni una temporal.
//   2. uso    Lo que gastó la voz, para medirla. Cada pregunta a luna se cobra allá,
//             como una escrita.
//
// Por qué la llamada la sostiene el navegador y no este servidor: una función de
// Vercel vive segundos y la llamada dura minutos.
//
// APAGAR LA VOZ: VECI_VOZ=apagada en Vercel. Lo escrito sigue igual.

import { createHash } from 'node:crypto';
import { createClient } from '@libsql/client';
import { getSession, isCompanyMember } from '../_lib/guard.js';
import {
    ritmoExcedido, tieneAppIA, puedeUsarIA, estadoCupo, registrarConsumo, minutosDeVoz,
    TOPE_POR_MIN, CUPO_MENSUAL, VOZ_MINUTOS_MES,
} from '../_lib/aiGuards.js';
import { entradaDeAudio } from '../../src/lib/veciTurnos.js';

// El modelo se puede cambiar sin tocar código (VECI_MODELO en Vercel), pero solo a uno
// de estos dos: los que tienen precio en aiGuards.js y se probaron.
const MODELOS = ['gpt-realtime-2.1-mini', 'gpt-realtime-2.1'];
export const modeloDeVeci = () => (MODELOS.includes(process.env.VECI_MODELO) ? process.env.VECI_MODELO : 'gpt-realtime-2.1-mini');
export const VOZ_VECI = 'marin';
export const SEGUNDOS_POR_LLAMADA = 600;   // la pantalla corta la llamada a los 10 minutos
const URL_LLAMADAS = 'https://api.openai.com/v1/realtime/calls';

export const vozApagada = () => process.env.VECI_VOZ === 'apagada';

let _turso = null;
function getTurso() {
    if (_turso) return _turso;
    const url = process.env.VITE_TURSO_DATABASE_URL;
    const authToken = process.env.VITE_TURSO_AUTH_TOKEN;
    if (!url || !authToken) throw new Error('Faltan variables Turso');
    _turso = createClient({ url, authToken });
    return _turso;
}

// Lo que sabe la voz. No necesita nada del negocio: eso lo tiene luna.
export const INSTRUCCIONES_VOZ = [
    'Eres VECI, la asistente de POSVECI, el sistema de ventas del negocio. Esta es tu parte que habla: escuchas a la persona y le contestas en voz alta, en español de Chile, de «tú», cálida y breve.',
    'Tú NO tienes los datos del negocio. Para CUALQUIER cosa del negocio (ventas, caja, productos, stock, clientes, deudas, proveedores, compras, personal, finanzas, recordatorios) y para todo lo que te pidan HACER (crear, borrar, anotar, recordar, cambiar), llama a consultarVeci con lo que pidió la persona, completo y en sus palabras. consultarVeci conoce la conversación anterior: si dice «¿y ayer?», pásalo así. Nunca contestes de memoria ni calcules tú.',
    'Antes de llamarla di algo muy breve, como «déjame revisar».',
    'Cuando vuelva la respuesta, léela en voz alta tal cual viene. Las cifras ya vienen escritas en palabras: dilas palabra por palabra, sin cambiar, quitar ni agregar ninguna, y sin redondear. Puedes acortar las frases que no tienen cifras. Si trae un error, dilo con tus palabras.',
    'Si quedó algo preparado para confirmar, pregunta si lo confirma. Si la persona responde que sí, llama a confirmarPropuesta; si dice que no, llama a cancelarPropuesta; si pide un cambio, pásalo a consultarVeci. Nunca confirmes por tu cuenta.',
    'Si preguntan qué puedes hacer, cómo se hace algo en POSVECI o qué es algo de la pantalla que tienen abierta, también pásalo a consultarVeci: ella ve esa pantalla.',
    'Si no entendiste lo que dijo, pídele que lo repita. Si te interrumpe, deja lo que estabas diciendo y atiende lo nuevo.',
    // Kevin, 4-dic-2026: con gente en el local, VECI contestaba lo que hablaban los clientes.
    'Puede haber otras personas hablando cerca (clientes, gente del local): atiende solo lo que te dicen a ti.',
    'Solo saludos o charla sin nada del negocio («hola», «¿me escuchas?», «gracias»): contesta tú, en una frase.',
    'Cuando la persona se despide o dice que ya no necesita nada («chao», «gracias, eso es todo»), despídete en una frase corta y llama a colgar.',
    // Probándolo (3-dic-2026) dijo «lo haré a través de consultarVeci, que es quien tiene los datos».
    'Para la persona eres una sola: nunca nombres tus herramientas ni digas que le preguntas a otro sistema. Di «déjame revisar», no «voy a consultar al sistema».',
].join('\n');

// Las cuatro corren en el NAVEGADOR (src/lib/veciMotor.js). consultarVeci le pregunta
// a luna. confirmarPropuesta y cancelarPropuesta, porque ahí está la propuesta en
// pantalla y ahí se hace lo confirmado (asistenteEjecutar.js); antes de confirmar se
// mira que lo último que dijo la persona sea un «sí» claro: la voz sola no puede
// confirmar nada. colgar corta la llamada cuando termina de despedirse.
export const HERRAMIENTAS_VOZ = [
    {
        type: 'function', name: 'consultarVeci',
        description: 'Le pasa la pregunta o el pedido de la persona al sistema del negocio, que tiene todos los datos y prepara lo que haya que hacer. Devuelve la respuesta exacta para leerla en voz alta.',
        parameters: { type: 'object', properties: { pregunta: { type: 'string', description: 'Lo que pidió la persona, completo y en sus palabras.' } }, required: ['pregunta'] },
    },
    {
        type: 'function', name: 'confirmarPropuesta',
        description: 'Hace lo que quedó preparado en la pantalla. SOLO si la persona acaba de responder que sí. Nunca por tu cuenta.',
        parameters: { type: 'object', properties: {} },
    },
    {
        type: 'function', name: 'cancelarPropuesta',
        description: 'Descarta lo que quedó preparado en la pantalla, sin hacerlo. Cuando la persona dice que no.',
        parameters: { type: 'object', properties: {} },
    },
    {
        type: 'function', name: 'colgar',
        description: 'Termina la llamada cuando terminas de despedirte. Solo si la persona se despidió.',
        parameters: { type: 'object', properties: {} },
    },
];

/**
 * La sesión que se abre con OpenAI: solo voz, con turnos e interrupciones.
 * soloNombre: contesta y se calla solo si la nombran; vozLocal: los pedazos los corta
 * el navegador (veciTurnos.js).
 */
export function configuracionDeSesion({ soloNombre = false, vozLocal = false } = {}) {
    return {
        type: 'realtime',
        model: modeloDeVeci(),
        instructions: INSTRUCCIONES_VOZ,
        tools: HERRAMIENTAS_VOZ,
        tool_choice: 'auto',
        output_modalities: ['audio'],
        max_output_tokens: 4096,
        audio: {
            input: entradaDeAudio(soloNombre, { vozLocal }),
            output: { voice: VOZ_VECI },
        },
        tracing: null,
    };
}

// Un identificador estable y sin datos personales, como pide OpenAI.
const identificador = (companyId, uid) => createHash('sha256').update(`posveci:${companyId}:${uid}`).digest('hex').slice(0, 32);

const NUM = (v, tope = 5_000_000) => Math.min(Math.max(Math.round(Number(v) || 0), 0), tope);

/** El uso que manda el navegador, en la forma de registrarConsumo y sin nada raro. */
export function usoLimpio(u = {}) {
    return {
        input: NUM(u.input), cached: NUM(u.cached), output: NUM(u.output),
        audio: { input: NUM(u.audio?.input), cached: NUM(u.audio?.cached), output: NUM(u.audio?.output) },
        imagen: { input: 0, cached: 0 },
    };
}

async function abrir(turso, session, companyId, body) {
    const sdp = typeof body.sdp === 'string' ? body.sdp : '';
    if (!sdp.startsWith('v=') || sdp.length > 30000) return [400, { success: false, error: 'Oferta WebRTC inválida' }];

    if (await ritmoExcedido(turso, companyId)) {
        return [429, { success: false, error: 'RITMO', message: `Demasiadas consultas seguidas. Espera un momento (máximo ${TOPE_POR_MIN} por minuto).` }];
    }
    if (!(await tieneAppIA(turso, companyId))) {
        return [403, { success: false, error: 'SIN_APP', message: 'El Asistente IA es un complemento aparte. Puedes activarlo desde el Marketplace con 30 días de prueba.' }];
    }
    if (vozApagada()) {
        return [503, { success: false, error: 'VOZ_APAGADA', message: 'La voz de VECI no está disponible por ahora. Puedes escribirle.' }];
    }
    const cupo = await estadoCupo(turso, companyId);
    if (cupo.agotado) {
        return [200, { success: false, error: 'CUPO', cupo, message: `Llegaste a las ${CUPO_MENSUAL.toLocaleString('es-CL')} consultas de este mes. El cupo se renueva el 1º. Si necesitas más, escríbenos.` }];
    }
    // Tope provisorio de voz por sucursal y mes, mientras se decide cómo cobrarla.
    const usados = await minutosDeVoz(turso, companyId);
    if (usados >= VOZ_MINUTOS_MES) {
        return [200, { success: false, error: 'TOPE_VOZ', message: `Este mes ya se usaron los ${VOZ_MINUTOS_MES} minutos de voz. Puedes seguir escribiéndole a VECI.` }];
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('Falta OPENAI_API_KEY');
    const sesion = configuracionDeSesion({ soloNombre: body.soloNombre === true, vozLocal: body.vozLocal === true });
    const form = new FormData();
    form.set('sdp', sdp);
    form.set('session', JSON.stringify(sesion));
    const r = await fetch(URL_LLAMADAS, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'OpenAI-Safety-Identifier': identificador(companyId, session.uid) },
        body: form,
    });
    if (!r.ok) {
        console.error('[ai/veci] OpenAI no abrió la llamada:', r.status, (await r.text()).slice(0, 500));
        return [502, { success: false, error: 'OPENAI', message: 'VECI no está disponible en este momento. Intenta de nuevo en un rato.' }];
    }
    const respuesta = await r.text();
    const callId = (r.headers.get('location') || '').split('/').pop() || null;

    // Abrir no gasta tokens, pero cuenta para el ritmo: un bucle que abre llamadas
    // sin parar se corta igual que uno que pregunta sin parar.
    await registrarConsumo(turso, { companyId, userId: session.uid, kind: 'veci_abrir', modelo: sesion.model });
    return [200, {
        success: true, sdp: respuesta, callId, cupo, modelo: sesion.model,
        segundos: Math.min(SEGUNDOS_POR_LLAMADA, Math.floor((VOZ_MINUTOS_MES - usados) * 60)),
    }];
}

async function uso(turso, session, companyId, body) {
    const segundos = Math.min(Math.max(Number(body.segundos) || 0, 0), 3600);
    await registrarConsumo(turso, { companyId, userId: session.uid, kind: 'voz', uso: usoLimpio(body.uso), modelo: modeloDeVeci(), segundos });
    const cupo = await estadoCupo(turso, companyId);
    return [200, { success: true, cupo, voz: { usados: await minutosDeVoz(turso, companyId), tope: VOZ_MINUTOS_MES } }];
}

const ACCIONES = { abrir, uso };

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });
    const session = getSession(req);
    if (!session) return res.status(401).json({ success: false, error: 'No autenticado' });

    try {
        const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
        const { companyId, accion } = body;
        if (!companyId) return res.status(400).json({ success: false, error: 'Falta companyId' });
        if (!Object.hasOwn(ACCIONES, accion)) return res.status(400).json({ success: false, error: 'Acción desconocida' });

        const turso = getTurso();
        if (!(await isCompanyMember(turso, session.uid, companyId))) {
            return res.status(403).json({ success: false, error: 'Sin acceso a esta empresa' });
        }
        // Mismo candado que /api/ai/consultar: VECI ve costos, sueldos y cajas.
        if (!(await puedeUsarIA(turso, session.uid, companyId))) {
            return res.status(403).json({ success: false, error: 'SIN_ROL', message: 'El Asistente IA está disponible solo para el dueño y los administradores.' });
        }
        const [codigo, datos] = await ACCIONES[accion](turso, session, companyId, body);
        return res.status(codigo).json(datos);
    } catch (e) {
        console.error('[ai/veci]', e);
        return res.status(500).json({ success: false, error: 'Error de VECI: ' + e.message });
    }
}
