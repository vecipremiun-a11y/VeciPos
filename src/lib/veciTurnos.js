// Cómo escucha la llamada con VECI: cuándo terminó de hablar la persona y si lo que se
// oyó es para ella. Lo usan el servidor (al abrir la llamada, api/ai/veci.js) y el
// navegador (al cambiar el modo en plena llamada, veciMotor.js).
//
// NORMAL: la sesión arma los turnos sola (semantic_vad), contesta sola y cualquier voz
// la interrumpe. Cómodo en un lugar tranquilo.
//
// «SOLO SI ME DICEN VECI» (Kevin, 4-dic-2026: «cuando estoy con mucha gente toma la voz
// de la gente y la interrumpe»). Probado con un mostrador simulado: en modo normal
// VECI le contestó a un cliente el precio del pan, la cortaron las voces de alrededor,
// nunca dijo cuánto se vendió y colgó cuando un cliente dijo «hasta luego». En este
// modo la sesión no contesta ni se calla sola: el motor (veciMotor.js) contesta solo
// los pedazos donde la nombran, y se calla solo si la nombran.
//   - vozLocal (lo normal): los pedazos los corta el navegador (veciEscucha.js) y OpenAI
//     no detecta voz. Con su detección, cualquier voz le corta el audio a VECI.
//   - sin vozLocal (el navegador no deja analizar el audio): detección de OpenAI, sin
//     contestar ni interrumpir sola; la gente puede cortarle el audio, pero no le hace
//     contestar.

export function entradaDeAudio(soloNombre = false, { vozLocal = true } = {}) {
    let turnos = { type: 'semantic_vad', eagerness: 'auto', create_response: true, interrupt_response: true };
    if (soloNombre) {
        turnos = vozLocal ? null
            : { type: 'server_vad', threshold: 0.6, prefix_padding_ms: 300, silence_duration_ms: 600, create_response: false, interrupt_response: false };
    }
    return {
        // Lo que dice la persona queda escrito en la conversación (y en este modo, es
        // lo que dice si la nombraron). Sin pista de vocabulario: probando, con una que
        // traía de ejemplo «VECI, ¿cuánto vendí hoy?», un cliente que pedía bolsas quedó
        // transcrito como esa frase. Las formas en que escribe el nombre («Pesi», «Becy»,
        // «Desci») las reconoce despertarVeci.js.
        transcription: { model: 'gpt-4o-mini-transcribe', language: 'es' },
        // far_field: el teléfono o el notebook sobre el mesón, no un audífono.
        noise_reduction: { type: 'far_field' },
        turn_detection: turnos,
    };
}
