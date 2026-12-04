// Llamar a VECI sin tocar nada: diciendo su nombre (Kevin, 3-dic-2026).
//
// Con «Manos libres» prendido y la pantalla de VECI a la vista, el reconocimiento
// de voz del navegador escucha hasta oír «VECI». Es el mismo del dictado
// (dictado.js): gratis, no pasa por OpenAI. Recién al oír el nombre se abre la
// llamada, que sí cuesta. Lo que se dijo junto con el nombre («VECI, ¿cuánto vendí
// hoy?») se entrega para que la llamada parta contestando eso.
//
// Ojo: el reconocimiento lo hace el navegador (en Chrome, los servidores de Google)
// y no está en todos lados. Donde no está, el botón no aparece.

const Reconocimiento = typeof window !== 'undefined'
    ? (window.SpeechRecognition || window.webkitSpeechRecognition)
    : null;

/** ¿Este navegador puede quedarse escuchando el nombre? */
export const hayManosLibres = () => Boolean(Reconocimiento);

// «VECI» es una palabra inventada: el reconocimiento la escribe de varias formas. Estas
// se aceptan en cualquier parte de la frase.
const NOMBRE = /^(veci|vecy|vecci|vechi|veshi|vesi|beci|becy|becci|bechi|besi|bessi|bessie|bessy|becky|vecky|betsy|bc|vc)$/;
// Y al principio de la frase («VECI, …» u «oye VECI, …»), también lo que SUENA igual:
// b = v, ce/ci = se/si, ck = k, y final = i. Así entran las formas que no se nos
// ocurrieron, sin abrir la puerta a palabras comunes que suenan casi igual.
const SALUDOS = new Set(['oye', 'hola', 'ya', 'ey', 'oiga', 'alo', 'ah', 'eh']);
const PARECIDAS = new Set(['ves', 'veso', 'vesa', 'visi']);   // vez/ves, beso, besa, bici
const sinTilde = (t) => String(t || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const comoSuena = (w) => w.replace(/ck/g, 'k').replace(/c(?=[ei])/g, 's').replace(/c/g, 'k').replace(/z/g, 's')
    .replace(/b/g, 'v').replace(/h/g, '').replace(/y/g, 'i').replace(/(.)\1+/g, '$1');
function distancia(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    return d[a.length][b.length];
}
const suenaAVeci = (w) => {
    const s = comoSuena(w);
    return w.length >= 3 && w.length <= 7 && !PARECIDAS.has(s) && distancia(s, 'vesi') <= 1;
};

/** ¿Dijo «VECI»? Y lo que dijo después del nombre, si dijo algo. */
export function buscarNombre(texto) {
    const original = String(texto || '').trim().split(/\s+/).filter(Boolean);
    const palabras = original.map((w) => sinTilde(w).replace(/[^a-z]/g, ''));
    // Las primeras palabras de verdad (sin «oye», «hola»): ahí va el nombre al llamarla.
    const inicio = [];
    for (let i = 0; i < palabras.length && inicio.length < 2; i++) if (palabras[i] && !SALUDOS.has(palabras[i])) inicio.push(i);
    let i = palabras.findIndex((w) => NOMBRE.test(w));
    if (i < 0) i = inicio.find((k) => suenaAVeci(palabras[k])) ?? -1;
    // Partido en dos al principio: «vez y», «be si».
    const k = inicio[0];
    if (i < 0 && k != null && palabras[k + 1] && suenaAVeci(palabras[k] + palabras[k + 1])) i = k + 1;
    if (i < 0) return { oido: false, resto: '' };
    // Lo que sigue, tal como vino (con tildes y signos), sin la coma del vocativo.
    const resto = original.slice(i + 1).join(' ').replace(/^[\s,.:;!¡]+/, '').trim();
    return { oido: true, resto };
}

const ESPERA_FINAL_MS = 1500;   // oyó el nombre: tanto espera a que termine la frase

/**
 * Escucha hasta oír el nombre. Devuelve una función para dejar de escuchar.
 *   alOir(resto)    oyó «VECI»; resto = lo que dijo después ('' si nada)
 *   alError(texto)  no se puede escuchar (sin permiso, sin micrófono o sin servicio), en castellano
 *   alEscuchar(t)   lo que va oyendo, para mostrarlo: así se ve que escucha y cómo
 *                   escribió el nombre
 */
export function escucharNombre({ alOir, alError, alEscuchar }) {
    if (!Reconocimiento) { alError?.('Este navegador no permite llamar a VECI por su nombre.'); return () => {}; }
    let parado = false;
    let rec = null;
    let reloj = null;
    let seguidos = 0;   // errores seguidos, para no reintentar en loco sin internet

    const parar = () => {
        parado = true;
        clearTimeout(reloj);
        try { rec?.abort(); } catch { /* ya estaba cerrado */ }
    };
    const oir = (resto) => {
        if (parado) return;
        parar();
        alOir(resto);
    };

    const arrancar = () => {
        if (parado) return;
        rec = new Reconocimiento();
        rec.lang = 'es-CL';
        rec.continuous = true;
        rec.interimResults = true;
        rec.onresult = (e) => {
            if (parado) return;
            seguidos = 0;
            alEscuchar?.(e.results[e.results.length - 1][0].transcript);
            for (let i = e.resultIndex; i < e.results.length; i++) {
                const { oido, resto } = buscarNombre(e.results[i][0].transcript);
                if (!oido) continue;
                clearTimeout(reloj);
                if (e.results[i].isFinal) { oir(resto); return; }
                // Todavía está hablando: se espera el final para tomar la pregunta entera.
                reloj = setTimeout(() => oir(resto), ESPERA_FINAL_MS);
            }
        };
        rec.onerror = (e) => {
            if (parado) return;
            if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error)) {
                parar();
                alError?.(e.error === 'audio-capture' ? 'No se encontró un micrófono.' : 'Para llamar a VECI por su nombre hay que permitir el micrófono.');
                return;
            }
            // 'no-speech' (un rato en silencio) y 'aborted' son normales: se vuelve a escuchar.
            if (['no-speech', 'aborted'].includes(e.error)) return;
            seguidos += 1;
            // Navegadores que traen el reconocimiento pero sin el servicio detrás (Brave,
            // Opera, algunos Chromium) fallan siempre con 'network': mejor decirlo.
            if (seguidos >= 3) {
                parar();
                alError?.(e.error === 'network'
                    ? 'El reconocimiento de voz de este navegador no responde. Prueba con Google Chrome o Microsoft Edge.'
                    : `No se pudo escuchar el nombre (${e.error}).`);
            }
        };
        // El navegador corta solo cada tanto: se vuelve a prender mientras siga activo.
        rec.onend = () => {
            if (!parado) setTimeout(arrancar, seguidos > 3 ? 5000 : 300);
        };
        try { rec.start(); } catch { setTimeout(arrancar, 1000); }
    };

    arrancar();
    return parar;
}
