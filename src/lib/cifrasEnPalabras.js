// Las cifras de una respuesta de VECI, escritas en palabras para que la voz las lea.
//
// VECI hablada: luna escribe la respuesta (/api/ai/consultar) y la voz de Realtime
// la lee. Leyendo dígitos, la voz se equivocaba: dos de cada 21 veces dijo
// «doscientos noventa y nueve mil trescientos pesos» por $200.299.300, porque se
// comía los millones. Con las cifras ya en palabras, 21 de 21 (prueba de voz,
// 3-dic-2026). Por eso se hace con código y no se le pide al modelo.
//
// Solo cambia lo que la voz lee: en la pantalla queda el texto de luna tal cual.

const UNIDADES = ['', 'un', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez',
    'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte',
    'veintiún', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve'];
const DECENAS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
const CENTENAS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos', 'seiscientos', 'setecientos', 'ochocientos', 'novecientos'];

function hasta999(n) {
    if (n === 100) return 'cien';
    const d = n % 100;
    const decenas = d < 30 ? UNIDADES[d] : DECENAS[Math.floor(d / 10)] + (d % 10 ? ` y ${UNIDADES[d % 10]}` : '');
    return [CENTENAS[Math.floor(n / 100)], decenas].filter(Boolean).join(' ');
}

/** Un entero en palabras, como se dice antes de «pesos»: 21 → «veintiún», 1.000.000 → «un millón». */
export function enLetras(valor) {
    const n = Math.round(Math.abs(Number(valor) || 0));
    if (n === 0) return 'cero';
    const millones = Math.floor(n / 1e6);
    const miles = Math.floor((n % 1e6) / 1000);
    const resto = n % 1000;
    return [
        millones ? (millones === 1 ? 'un millón' : `${enLetras(millones)} millones`) : '',
        miles ? (miles === 1 ? 'mil' : `${hasta999(miles)} mil`) : '',
        resto ? hasta999(resto) : '',
    ].filter(Boolean).join(' ');
}

const NOMBRE_MONEDA = { USD: 'dólares', PEN: 'soles', EUR: 'euros', BOB: 'bolivianos' };

const entero = (t) => Number(String(t).replace(/\./g, ''));
const MONTO = /(-\s?)?\$\s?(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?(?![\d.]*\d)/g;
// Un número con separador de miles (40.073 boletas). No un RUT (12.345.678-9).
const CON_MILES = /\b\d{1,3}(?:\.\d{3})+(?!\.?\d)(?!-[\dkK])/g;

/**
 * El texto de luna, listo para leer en voz alta: montos y números grandes en
 * palabras, sin los ** de negrita. Los números chicos, las fechas y las horas
 * quedan como están: la voz los dice bien.
 */
export function paraDecir(texto, moneda = 'CLP') {
    const nombre = NOMBRE_MONEDA[moneda] || 'pesos';
    return String(texto ?? '')
        .replace(/\*\*/g, '')
        .replace(MONTO, (_, menos, n, dec) => {
            const v = entero(n);
            const de = !dec && v >= 1e6 && v % 1e6 === 0 ? 'de ' : '';
            const centavos = dec && Number(dec) ? ` con ${enLetras(Number(dec.padEnd(2, '0')))}` : '';
            return `${menos ? 'menos ' : ''}${enLetras(v)}${centavos} ${de}${nombre}`;
        })
        .replace(CON_MILES, (n) => enLetras(entero(n)));
}
