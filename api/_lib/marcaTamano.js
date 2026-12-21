// Emparejar un renglón de factura por marca y tamaño (Facturas Fase 3d).
//
// Medido el 19-dic-2026 con el pedido #93 (Coca Cola, Zona Franca, factura
// 9181274): de 10 renglones entró 1. Los otros 9 estaban en el catálogo, pero
// el emparejador por palabras no sabe de tamaños:
//
//   · «FANTA PET 591 FSUG (6X591)» quedaba «no está en el catálogo», porque
//     «Fanta 591ml» solo comparte 2 de 5 palabras y se pedía la mitad;
//   · «INCA KOLA PET 2.5 1X6» empataba con las seis Inca Kola (2, 3, 1, 1,5,
//     2,5 litros y 237 ml): «2.5» se partía en «2» y «5» y se descartaba;
//   · «SPRITE PET O.W. 1.5 LT» proponía shampoo para mascotas, porque «pet» y
//     «500» (de «1.500 CC») calzaban con «Pet Nature Shampoo 500ml».
//
// Acá el renglón se reduce a sus palabras (sin tamaños, envases ni unidades) y
// a sus tamaños en ml o gramos («2.5» = 2.500, «1.500 CC» = 1.500, «6X591» =
// 591), y se busca el producto de la misma marca y el mismo tamaño cuyo nombre
// entero esté en la factura.
//
// Lo que NO hace: elegir cuando la factura no dice lo que distingue a dos
// productos. «FANTA PET 2500» calza con «Fanta 2.5Lt» y con «Fanta Desechable
// 2.5Lt»: la factura no dice si es desechable o retornable, así que vuelve como
// duda con esos dos (y de ahí, a Luna o a la persona). Y si la factura dice
// «ZERO» y el producto no, no es ese: «Zero» es una variante que el catálogo
// tiene en esa marca.

const llave = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Palabras que no identifican un producto: artículos, unidades y envases que el
// catálogo no escribe («PET», «PZAS», «LTS»).
const VACIAS = new Set([
    'de', 'del', 'la', 'el', 'los', 'las', 'y', 'e', 'en', 'x', 'c', 'a',
    'ml', 'cc', 'cl', 'l', 'lt', 'lts', 'ltr', 'ltrs', 'litro', 'litros', 'g', 'gr', 'grs', 'gramos', 'kg', 'kgs', 'kilo', 'kilos',
    'pet', 'pzas', 'pza', 'pzs', 'piezas', 'und', 'unid', 'unds', 'uni', 'un', 'u',
]);

// Lo que un nombre del catálogo puede decir del envase y la factura callar.
// Si dos productos de la misma marca y tamaño se distinguen solo por esto, no
// se elige: «Fanta 2.5Lt» y «Fanta Desechable 2.5Lt».
const ENVASE = new Set(['desechable', 'descartable', 'retornable', 'retornables', 'ret', 'refpet', 'desech', 'no', 'vidrio', 'plastico']);

/** Las palabras que identifican: sin tildes, sin números, sin unidades ni envases. */
export function palabrasClave(texto) {
    return llave(texto).split(/[^a-z0-9ñ]+/)
        .filter((w) => w && !/\d/.test(w) && w.length >= 2 && !VACIAS.has(w));
}

const UNIDAD = /^(ml|cc|cl|l|lt|lts|ltr|ltrs|litros?|g|gr|grs|gramos|kg|kgs|kilos?|k)$/;
const FACTOR = (u) => {
    if (/^(l|lt|lts|ltr|ltrs|litros?)$/.test(u)) return 1000;
    if (/^(kg|kgs|kilos?|k)$/.test(u)) return 1000;
    if (u === 'cl') return 10;
    return 1;   // ml, cc, g
};

/**
 * «1.500» o «2,5» como número. En ml, cc y gramos, un punto seguido de tres
 * cifras separa los miles («1.500 CC» = 1500); en litros o kilos es decimal.
 */
function numero(txt, unidad) {
    const t = String(txt);
    const m = /^(\d+)[.,](\d+)$/.exec(t);
    if (!m) return Number(t);
    if (m[2].length === 3 && FACTOR(unidad || '') === 1 && unidad) return Number(m[1] + m[2]);
    return Number(`${m[1]}.${m[2]}`);
}

const redondo = (v) => Math.round(v);

/**
 * Los tamaños que menciona un texto de factura, en ml o gramos (sin distinguir:
 * 500 sirve para «500cc» y para «500g»). Un número suelto cuenta si parece un
 * tamaño: con decimal y menos de 10 son litros o kilos («2.5»); entero, de 100
 * en adelante («591», «1500»).
 */
export function tamanosDeFactura(texto) {
    const t = llave(texto);
    const out = new Set();
    const usados = [];
    // Con unidad: «1600cc», «1.5 lt», «3.000 cc», «2,5lt».
    for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(ml|cc|cl|litros?|ltrs?|lts|lt|l|kgs?|kilos?|k|gramos|grs?|g)(?![a-z])/g)) {
        const v = numero(m[1], m[2]) * FACTOR(m[2]);
        if (v > 0) out.add(redondo(v));
        usados.push([m.index, m.index + m[0].length]);
    }
    const libre = (i) => !usados.some(([a, b]) => i >= a && i < b);
    // Armado «6x591», «2500x6», «12x1lt»: el lado de 100 o más es el tamaño.
    for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*[x*]\s*(\d+(?:[.,]\d+)?)/g)) {
        if (!libre(m.index)) continue;
        for (const lado of [m[1], m[2]]) {
            const v = numero(lado, 'ml');
            if (Number.isInteger(v) && v >= 100 && v <= 10000) out.add(v);
        }
        usados.push([m.index, m.index + m[0].length]);
    }
    // Sueltos: «2.5», «591», «1500».
    for (const m of t.matchAll(/(?<![\d.,x*])(\d+(?:[.,]\d+)?)(?![\d.,]|\s*[x*]\s*\d)/g)) {
        if (!libre(m.index)) continue;
        const crudo = m[1];
        if (/[.,]/.test(crudo)) {
            const v = Number(crudo.replace(',', '.'));
            if (v > 0 && v < 10 && !/[.,]\d{3}$/.test(crudo)) out.add(redondo(v * 1000));
            else if (/[.,]\d{3}$/.test(crudo)) {
                const miles = numero(crudo, 'ml');
                if (miles >= 100 && miles <= 10000) out.add(miles);
            }
        } else {
            const v = Number(crudo);
            if (v >= 100 && v <= 10000) out.add(v);
        }
    }
    return out;
}

/** El tamaño del nombre de un producto del catálogo, en ml o gramos. Solo con unidad («2.5Lt», «591cc»). */
export function tamanoDeCatalogo(nombre) {
    const t = llave(nombre);
    const m = /(\d+(?:[.,]\d+)?)\s*(ml|cc|cl|litros?|ltrs?|lts|lt|l|kgs?|kilos?|k|gramos|grs?|g)(?![a-z])/.exec(t);
    if (!m) return null;
    const v = numero(m[1], m[2]) * FACTOR(m[2]);
    return v > 0 ? redondo(v) : null;
}

/** Las palabras con las que se buscan candidatos: las dos primeras que identifican (la marca). */
export function marcaDe(texto) {
    return palabrasClave(texto).filter((w) => w.length >= 3).slice(0, 2);
}

/**
 * Entre los productos de la marca (`filas`: { id, name, … }), el que es este
 * renglón. Devuelve:
 *   { producto }                       uno solo calza;
 *   { ambiguo: true, candidatos }      la factura no dice lo que los distingue;
 *   null                               no hay ninguno de ese tamaño (sigue el
 *                                      emparejador de siempre).
 */
export function porMarcaYTamano(descripcion, filas) {
    const tamanos = tamanosDeFactura(descripcion);
    if (!tamanos.size || !filas?.length) return null;
    const enFactura = new Set(palabrasClave(descripcion));
    if (!enFactura.size) return null;

    // Las variantes que la marca tiene en el catálogo («zero», «light»,
    // «manzana»): si la factura dice una, el producto tiene que decirla.
    const deLaMarca = new Set(filas.flatMap((f) => palabrasClave(f.name)));
    const mismas = filas
        .map((f) => ({ f, tam: tamanoDeCatalogo(f.name), pal: palabrasClave(f.name) }))
        .filter((x) => x.tam != null && tamanos.has(x.tam) && x.pal.length);
    if (!mismas.length) return null;

    const calza = (x) => x.pal.every((w) => enFactura.has(w))
        && [...enFactura].every((w) => !deLaMarca.has(w) || x.pal.includes(w));
    const buenos = mismas.filter(calza);
    // Los que solo agregan el envase («Desechable»): la factura no lo dice.
    const porEnvase = mismas.filter((x) => !buenos.includes(x)
        && x.pal.every((w) => enFactura.has(w) || ENVASE.has(w))
        && [...enFactura].every((w) => !deLaMarca.has(w) || x.pal.includes(w)));

    if (buenos.length === 1 && !porEnvase.length) return { producto: buenos[0].f };
    const dudosos = [...buenos, ...porEnvase];
    if (dudosos.length >= 2) return { ambiguo: true, candidatos: dudosos.slice(0, 6).map((x) => x.f) };
    return null;
}
