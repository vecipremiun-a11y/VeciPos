// La llamada con VECI: WebRTC con OpenAI Realtime.
//
// La llamada la abre NUESTRO servidor (/api/ai/veci, accion 'abrir'): el navegador
// le pasa su oferta y recibe la respuesta. La clave de OpenAI nunca llega acá.
//
// Dura lo que dura la llamada: se abre al tocar «Hablar» y se cierra al colgar. Lo
// escrito no pasa por acá, va directo a luna (/api/ai/consultar). Ver veciMotor.js.

import { crearMotor } from './veciMotor.js';
import { escucharPedazos } from './veciEscucha.js';

const ESPERA_CANAL_MS = 15_000;

async function llamarServidor(cuerpo) {
    const r = await fetch('/api/ai/veci', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(cuerpo),
    });
    let datos = null;
    try { datos = await r.json(); } catch { /* respuesta vacía */ }
    return datos || { success: false, error: `HTTP ${r.status}` };
}

/** ¿Este navegador puede hablar con VECI? (WebRTC y micrófono) */
export const hayVozVeci = () => typeof window !== 'undefined'
    && typeof window.RTCPeerConnection === 'function'
    && Boolean(navigator.mediaDevices?.getUserMedia);

/**
 * Llama a VECI. Primero el micrófono (si no hay permiso, no se abre nada con
 * OpenAI), después la llamada. Devuelve la llamada en curso o { error, codigo, cupo }.
 *
 * consultar({pregunta, itemId}) es la pantalla preguntándole a luna, con la
 * conversación y la propuesta que tiene a la vista. soloNombre: contesta solo si la
 * nombran (con gente alrededor; ver veciTurnos.js).
 */
export async function llamarVeci({ companyId, moneda, alEvento, consultar, propuestaActual, alConfirmar, alCancelar, alCortarse, soloNombre = false }) {
    if (!hayVozVeci()) {
        return { error: 'Este navegador no permite hablar con VECI. Prueba con Chrome o Edge actualizados.' };
    }
    let microfono;
    try {
        microfono = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
    } catch (e) {
        return { error: e?.name === 'NotAllowedError' ? 'Para hablar con VECI hay que permitir el micrófono.' : 'No se pudo usar el micrófono.' };
    }

    const pc = new RTCPeerConnection();
    const audio = document.createElement('audio');
    audio.autoplay = true;
    pc.ontrack = (e) => { audio.srcObject = e.streams[0]; };
    pc.addTrack(microfono.getAudioTracks()[0], microfono);
    const canal = pc.createDataChannel('oai-events');

    let cerrada = false;
    let motor = null;
    // Solo si me dicen «VECI»: el navegador corta los pedazos (veciEscucha.js). Si no
    // puede analizar el audio, queda la detección de OpenAI (vozLocal = false).
    const avisosDeVoz = { alEmpezar: () => motor?.oir('empieza'), alTerminar: () => motor?.oir('termina'), alLimpiar: () => motor?.oir('limpia') };
    let pararEscucha = soloNombre ? await escucharPedazos(microfono, avisosDeVoz) : null;
    const cerrar = (motivo = null) => {
        if (cerrada) return;
        cerrada = true;
        pararEscucha?.();
        pararEscucha = null;
        motor?.cerrar();
        microfono.getTracks().forEach((t) => t.stop());
        try { canal.close(); } catch { /* ya cerrado */ }
        try { pc.close(); } catch { /* ya cerrada */ }
        audio.srcObject = null;
        if (motivo) alCortarse?.(motivo);
    };

    try {
        const oferta = await pc.createOffer();
        await pc.setLocalDescription(oferta);
        const d = await llamarServidor({ accion: 'abrir', companyId, sdp: oferta.sdp, soloNombre: Boolean(soloNombre), vozLocal: Boolean(pararEscucha) });
        if (!d.success) { cerrar(); return { error: d.message || d.error || 'No se pudo llamar a VECI.', codigo: d.error, cupo: d.cupo }; }
        await pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
        await new Promise((ok, mal) => {
            if (canal.readyState === 'open') return ok();
            const reloj = setTimeout(() => mal(new Error('VECI no contestó a tiempo.')), ESPERA_CANAL_MS);
            canal.addEventListener('open', () => { clearTimeout(reloj); ok(); }, { once: true });
        });

        motor = crearMotor({
            enviar: (ev) => { if (canal.readyState === 'open') canal.send(JSON.stringify(ev)); },
            servidor: {
                consultar,
                uso: (p) => llamarServidor({ accion: 'uso', companyId, ...p }),
            },
            alEvento, propuestaActual, alConfirmar, alCancelar, moneda, soloNombre,
        });
        canal.addEventListener('message', (m) => {
            try { motor.recibir(JSON.parse(m.data)); } catch { /* evento ilegible */ }
        });
        canal.addEventListener('close', () => cerrar('cerrada'));
        pc.addEventListener('connectionstatechange', () => {
            if (['failed', 'closed'].includes(pc.connectionState)) cerrar('cortada');
        });
        audio.play?.().catch(() => { /* lo reproduce al primer toque */ });

        return {
            cupo: d.cupo,
            segundos: d.segundos,
            avisar: (t) => motor.avisar(t),
            avisarPropuesta: (p) => motor.avisarPropuesta(p),
            preguntarTexto: (t) => motor.preguntarTexto(t),
            saludar: () => motor.saludar(),
            async ponerSoloNombre(si) {
                if (cerrada) return;
                if (si && !pararEscucha) pararEscucha = await escucharPedazos(microfono, avisosDeVoz);
                if (!si) { pararEscucha?.(); pararEscucha = null; }
                motor.ponerSoloNombre(si, { vozLocal: Boolean(pararEscucha) });
            },
            get ocupado() { return motor.ocupado; },
            get abierta() { return !cerrada; },
            silenciar(si) { microfono.getAudioTracks().forEach((t) => { t.enabled = !si; }); },
            colgar: () => cerrar(),
        };
    } catch (e) {
        cerrar();
        return { error: e?.message || 'No se pudo conectar con VECI.' };
    }
}
