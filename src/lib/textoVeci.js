// Lo que escribe VECI, partido en bloques para dibujarlo: títulos, tablas, listas,
// separadores y párrafos.
//
// Kevin, 11-dic-2026: pidió un informe del control de inventario y VECI lo armó con
// tablas, pero la pantalla mostraba el texto crudo («| Producto | Sistema |» y
// «|---|---:|»), todo junto y difícil de leer. El modelo ya escribe Markdown; lo que
// faltaba era dibujarlo.
//
// Solo se entiende este puñado de marcas, escritas por línea. Nada de HTML: cada
// bloque es texto y React lo escapa al dibujarlo.

const ES_FILA = /^\|.*\|$/;
const ES_SEPARADOR = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/;
const ES_TITULO = /^(#{1,4})\s+(.+)$/;
const ES_RAYA = /^(-{3,}|\*{3,}|_{3,})$/;
const ES_VINETA = /^[-*•]\s+(.+)$/;

/** «**$1.083**» → «$1.083»: para mirar si una celda es un número. */
const sinMarcas = (s) => String(s).replace(/\*\*/g, '').trim();

/** Un número, con signo, $ o % (los montos chilenos llevan punto de miles). */
export const esNumero = (s) => /^[-−+]?\s*\$?\s*[\d.,]+\s*%?$/.test(sinMarcas(s));

/** −1, -$1.083 → 'menos'; +10, +$6.360 → 'mas'. Sirve para pintar faltantes y sobrantes. */
export const signo = (s) => {
    const t = sinMarcas(s);
    if (/^[-−]\s*\$?\s*\d/.test(t)) return 'menos';
    if (/^\+\s*\$?\s*\d/.test(t)) return 'mas';
    return null;
};

const celdas = (linea) => linea.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

function armarTabla(lineas) {
    const conEncabezado = lineas.length > 1 && ES_SEPARADOR.test(lineas[1].trim());
    const encabezado = conEncabezado ? celdas(lineas[0]) : null;
    const marcas = conEncabezado ? celdas(lineas[1]) : [];
    const filas = (conEncabezado ? lineas.slice(2) : lineas).map(celdas);
    const columnas = Math.max(encabezado?.length || 0, ...filas.map((f) => f.length));
    // A la derecha: lo que el separador pide (---:) o, si no pide nada, la columna
    // que trae solo números. Así las cifras quedan una bajo la otra.
    const alinear = Array.from({ length: columnas }, (_, i) => {
        const m = marcas[i] || '';
        if (/^:-+:$/.test(m)) return 'centro';
        if (/-:$/.test(m)) return 'derecha';
        if (/^:-/.test(m)) return 'izquierda';
        const valores = filas.map((f) => f[i]).filter((v) => v && sinMarcas(v) !== '');
        return valores.length && valores.every(esNumero) ? 'derecha' : 'izquierda';
    });
    return { tipo: 'tabla', encabezado, filas, alinear };
}

/**
 * Texto de VECI → bloques:
 *   { tipo: 'titulo', nivel, texto } · { tipo: 'tabla', encabezado, filas, alinear }
 *   { tipo: 'lista', items } · { tipo: 'raya' } · { tipo: 'parrafo', texto }
 */
export function bloquesDeTexto(texto) {
    const lineas = String(texto ?? '').replace(/\r\n?/g, '\n').split('\n');
    const bloques = [];
    let parrafo = [];
    const cerrarParrafo = () => {
        if (parrafo.length) bloques.push({ tipo: 'parrafo', texto: parrafo.join('\n') });
        parrafo = [];
    };

    for (let i = 0; i < lineas.length; i++) {
        const linea = lineas[i].trim();
        if (!linea) { cerrarParrafo(); continue; }

        // Una tabla: dos o más líneas seguidas entre barras.
        if (ES_FILA.test(linea) && i + 1 < lineas.length && ES_FILA.test(lineas[i + 1].trim())) {
            cerrarParrafo();
            const tabla = [];
            while (i < lineas.length && ES_FILA.test(lineas[i].trim())) tabla.push(lineas[i++].trim());
            i--;
            bloques.push(armarTabla(tabla));
            continue;
        }
        const titulo = linea.match(ES_TITULO);
        if (titulo) {
            cerrarParrafo();
            bloques.push({ tipo: 'titulo', nivel: titulo[1].length, texto: titulo[2].replace(/\s*#+$/, '') });
            continue;
        }
        if (ES_RAYA.test(linea)) { cerrarParrafo(); bloques.push({ tipo: 'raya' }); continue; }
        const vineta = linea.match(ES_VINETA);
        if (vineta) {
            cerrarParrafo();
            const anterior = bloques[bloques.length - 1];
            if (anterior?.tipo === 'lista') anterior.items.push(vineta[1]);
            else bloques.push({ tipo: 'lista', items: [vineta[1]] });
            continue;
        }
        parrafo.push(linea);
    }
    cerrarParrafo();
    return bloques;
}
