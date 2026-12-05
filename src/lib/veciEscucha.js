// Corta en pedazos lo que oye el micrófono, en el navegador.
//
// Para la llamada en modo «solo si me dicen VECI» (veciTurnos.js). Con la detección de
// voz de OpenAI (server_vad), cualquier voz que empieza a sonar le corta el audio a
// VECI aunque se le pida que no interrumpa: en WebRTC el servidor vacía lo que falta
// por sonar apenas detecta voz. Probado el 4-dic-2026 con un mostrador simulado: los
// clientes la cortaban igual. Así que acá se detecta la voz por volumen y a OpenAI se
// le manda cada pedazo ya terminado; VECI sigue hablando hasta saber si la nombraron.
//
// Por volumen, contra el ruido de fondo que se va midiendo: cuenta lo que suena
// claramente más fuerte que el ambiente, que es la persona cerca del teléfono.

const PASO_MS = 50;
const PARA_EMPEZAR = 4;         // 200 ms de voz seguidos
const PARA_TERMINAR = 12;       // 600 ms de silencio
const MAX_PEDAZO_MS = 15_000;   // con gente hablando sin parar, se corta igual
const LIMPIAR_CADA_MS = 2000;   // en silencio, se descarta lo acumulado (no se paga por silencio)
const SOBRE_EL_FONDO = 2.5;     // unos 8 dB sobre el ruido de fondo
const MINIMO = 0.006;           // por debajo de esto es silencio, haya o no ruido de fondo

/** El cálculo, sin el navegador, para probarlo: recibe el volumen de cada paso. */
export function crearCortador({ alEmpezar, alTerminar, alLimpiar }, reloj = () => Date.now()) {
    let fondo = null;
    let hablando = false;
    let seguidos = 0;
    let callado = 0;
    let desde = 0;
    let silencioDesde = reloj();
    return (rms) => {
        fondo = fondo == null ? rms : rms < fondo ? fondo * 0.8 + rms * 0.2 : fondo * 0.998 + rms * 0.002;
        const voz = rms > Math.max(fondo * SOBRE_EL_FONDO, MINIMO);
        const ahora = reloj();
        if (voz) silencioDesde = ahora;
        if (!hablando) {
            seguidos = voz ? seguidos + 1 : 0;
            if (seguidos >= PARA_EMPEZAR) {
                hablando = true;
                callado = 0;
                desde = ahora;
                alEmpezar?.();
            } else if (ahora - silencioDesde >= LIMPIAR_CADA_MS) {
                silencioDesde = ahora;
                alLimpiar?.();
            }
            return;
        }
        callado = voz ? 0 : callado + 1;
        const largo = ahora - desde >= MAX_PEDAZO_MS;
        if (callado < PARA_TERMINAR && !largo) return;
        alTerminar?.();
        if (callado >= PARA_TERMINAR) { hablando = false; seguidos = 0; silencioDesde = ahora; return; }
        desde = ahora;   // cortado por largo: sigue siendo el mismo que habla
        alEmpezar?.();
    };
}

/**
 * Empieza a escuchar el micrófono. Devuelve con qué parar, o null si el navegador no
 * deja analizar el audio (sin AudioContext o sin permiso para sonar todavía): en ese
 * caso la llamada usa la detección de OpenAI.
 */
export async function escucharPedazos(stream, avisos) {
    const Contexto = typeof window !== 'undefined' ? (window.AudioContext || window.webkitAudioContext) : null;
    if (!Contexto) return null;
    let ctx;
    try {
        ctx = new Contexto();
        await ctx.resume?.();
    } catch { return null; }
    if (ctx.state !== 'running') { try { ctx.close(); } catch { /* ya cerrado */ } return null; }
    const fuente = ctx.createMediaStreamSource(stream);
    const analizador = ctx.createAnalyser();
    analizador.fftSize = 1024;
    fuente.connect(analizador);
    const datos = new Float32Array(analizador.fftSize);
    const paso = crearCortador(avisos);
    const reloj = setInterval(() => {
        analizador.getFloatTimeDomainData(datos);
        let suma = 0;
        for (const v of datos) suma += v * v;
        paso(Math.sqrt(suma / datos.length));
    }, PASO_MS);
    return () => {
        clearInterval(reloj);
        try { fuente.disconnect(); ctx.close(); } catch { /* ya cerrado */ }
    };
}
