// Cómo se le pide a la IA que lea una factura (Facturas Fase 2b).
//
// Antes esto vivía en api/ai/factura-pedido.js. Se separa para que la lectura
// se pueda medir con facturas reales desde un script, sin pasar por la base.
//
// Hay dos lecturas:
//
//   · La de siempre (ESQUEMA + INSTRUCCIONES), en una sola llamada de menos de
//     60 segundos. La siguen usando las versiones de la app que no saben esperar.
//
//   · La de columnas (Fase 2b): la IA copia cada número del renglón tal como
//     está impreso —precio, descuento, neto, flete, IVA, adicional— y los totales
//     del pie, y piensa sin apuro, en segundo plano. El costo lo calcula el
//     sistema (src/lib/cuadreFactura.js) y con los totales revisa que cuadre.
//     Kevin, 17-dic-2026: «es mejor dar un buen resultado que un mal resultado
//     barato; somos responsables de los resultados».

import { bloqueDeModelos, esquemaConModelo, ESQUEMA_MUESTRA, INSTRUCCIONES_MUESTRA } from './modelosFactura.js';
import { CAMPOS_RENGLON, ESQUEMA_TOTALES } from './esquemaColumnas.js';

export const MODELO = 'gpt-5.6-luna';
// Cuánto piensa. 'high' en cada factura; el modelo de un proveedor se arma una
// vez, así que ahí va el máximo.
export const ESFUERZO_LECTURA = 'high';
export const ESFUERZO_MODELO = 'xhigh';

// Se pide el resultado con forma fija en vez de texto libre: no hay una persona
// leyendo la respuesta, la consume el código.
export const ESQUEMA = {
    type: 'object',
    properties: {
        proveedor: { type: 'string', description: 'Nombre del proveedor que emite la factura' },
        // El RUT es lo que dice con certeza de quién es la factura: el nombre
        // impreso rara vez calza con el que tiene guardado el proveedor.
        rutEmisor: { type: 'string', description: 'RUT del proveedor que EMITE la factura, tal cual está impreso. "" si no se lee' },
        numeroFactura: { type: 'string', description: 'Número o folio del documento' },
        fecha: { type: 'string', description: 'Fecha de emisión en AAAA-MM-DD, o "" si no se lee' },
        totalNeto: { type: 'number', description: 'Total neto impreso, 0 si no aparece' },
        lineas: {
            type: 'array',
            description: 'Un renglón por producto comprado, en el MISMO orden en que aparecen en la factura, de arriba hacia abajo',
            items: {
                type: 'object',
                properties: {
                    // El código del proveedor es el dato más valioso del renglón:
                    // no cambia aunque cambien el nombre, el gramaje o la
                    // abreviatura, así que una vez que se aprende a qué producto
                    // corresponde, esa factura entra sola para siempre.
                    codigo: { type: ['string', 'null'], description: 'El código del proveedor de la columna Código, tal cual. null si la factura no trae esa columna' },
                    descripcion: { type: 'string', description: 'El texto del producto TAL CUAL figura en la factura' },
                    cantidad: { type: 'number', description: 'La cantidad que, multiplicada por el costo, da el total impreso del renglón. Si el precio es por kilo, son los KILOS; si es por unidad, son las unidades' },
                    costo: { type: 'number', description: 'Costo unitario SIN IVA, con el descuento ya aplicado si el total del renglón lo tiene' },
                    // El total impreso es el único dato del renglón que no
                    // depende de interpretar columnas: con él se verifica —y se
                    // corrige— la cantidad del lado del servidor.
                    totalLinea: { type: 'number', description: 'El total impreso del renglón (columna VALOR, TOTAL o IMPORTE), sin IVA. 0 si no aparece' },
                    // Cómo viene armado el bulto, TAL CUAL lo dice el renglón: es
                    // lo que permite darse cuenta de que "1" es una caja.
                    empaque: { type: 'string', description: 'El armado del bulto tal como aparece en el texto del renglón: "12x5u", "20x3", "1*6*5", "10 unid". Vacío si el renglón no lo dice' },
                    iva: { type: 'number', description: 'Porcentaje de IVA del renglón: 19 si paga, 0 si es exento o la factura no lleva IVA' },
                },
                required: ['codigo', 'descripcion', 'cantidad', 'costo', 'totalLinea', 'empaque', 'iva'],
                additionalProperties: false,
            },
        },
    },
    required: ['proveedor', 'rutEmisor', 'numeroFactura', 'fecha', 'totalNeto', 'lineas'],
    additionalProperties: false,
};

export const INSTRUCCIONES = [
    'Leé esta factura de compra de un comercio chileno y devolvé sus datos.',
    '',
    'Transcribí lo que ves, sin corregir ni completar. Si un dato está borroso, dejalo vacío en vez de suponerlo.',
    'RUT: en `rutEmisor` va el RUT de QUIEN EMITE la factura, el proveedor. Está arriba, en el recuadro de "FACTURA ELECTRÓNICA N°" o junto a su razón social. NO es el RUT del cliente (Señor(es), Cliente, Receptor): ese es el de este comercio. Copialo con su dígito verificador; si no se lee entero, dejalo vacío.',
    'Si la factura trae una columna de código de producto, copiala EXACTA en `codigo`. Es lo que después permite reconocer el producto sin depender del nombre.',
    'La descripción va tal cual está impresa, con sus abreviaturas: no la expandas ni la corrijas. "DINAMITA FH 100" se transcribe así, no como "Doritos Dinamita Flamin Hot".',
    'Devolvé los renglones en el MISMO orden en que están impresos, de arriba hacia abajo, sin agruparlos ni ordenarlos: quien revisa el pedido lo va siguiendo con la factura en la mano.',
    'Los renglones sin cantidad ni precio son formulario en blanco, NO compras: no los incluyas. Un talonario preimpreso puede traer decenas de líneas vacías.',
    'No incluyas renglones que no son productos: fletes, "distribución y logística", redondeos.',
    'Si un renglón trae descuento, fijate si el TOTAL de esa línea ya lo tiene aplicado. El costo unitario que devuelvas tiene que ser el que, multiplicado por la cantidad, da ese total.',
    '',
    'CANTIDAD: el total impreso del renglón manda. Hay facturas con DOS columnas de cantidad —unidades (UNI, CAJ, BULTOS) y kilos—, y el precio puede ser por kilo o por unidad según el producto, en la misma factura.',
    'Antes de responder cada renglón, hacé la cuenta: cantidad × costo tiene que dar el total impreso. Si no da, probá con la otra columna.',
    'Ejemplo real: "UNI 2 · KILOS 20,290 · PRECIO 3.451 · VALOR 70.021". Ahí el precio es por kilo: cantidad = 20,29 (no 2), porque 20,29 × 3.451 = 70.021. Dos líneas más abajo, "UNI 56 · KILOS 2,8 · PRECIO 110 · VALOR 6.160" se cobra por unidad: cantidad = 56, porque 56 × 110 = 6.160.',
    'Copiá siempre el total impreso del renglón en `totalLinea`, tal como está, sin IVA.',
    '',
    'EMPAQUE: muchos renglones dicen "1" porque cuentan CAJAS, y el armado está escrito en el nombre: "Salchicha Sureña Refrigerado Vacio 12x5u" es una caja con 12 paquetes de 5. Copiá esa parte tal cual en `empaque` ("12x5u", "20x3", "1*6*5", "10 unid"). Si el renglón no lo dice, dejalo vacío. No lo conviertas ni lo interpretes: de eso se encarga el sistema con el costo que ya tiene guardado.',
    '',
    'IVA: el costo que devolvés es SIEMPRE el neto, sin IVA — es el precio de costo del producto, y el impuesto se suma aparte.',
    'Si el documento es EXENTO, o el renglón dice exento / E / sin IVA, poné `iva: 0`. No pongas 19 por costumbre.',
    'Si la factura cobra IVA pero no lo desglosa por renglón, poné 19 (el general en Chile) salvo que el documento diga otra tasa.',
    'Si los precios impresos ya vinieran CON IVA (lo dice el documento), descontalo para devolver el neto: costo = precio ÷ 1,19.',
].join('\n');

// ── La lectura de columnas (Fase 2b) ─────────────────────────────────────────

/** El esquema de lectura con los números de cada renglón y los totales del pie. */
export function conColumnas(esquema) {
    const items = esquema.properties.lineas.items;
    return {
        ...esquema,
        properties: {
            ...esquema.properties,
            lineas: {
                ...esquema.properties.lineas,
                items: {
                    ...items,
                    properties: { ...items.properties, ...CAMPOS_RENGLON },
                    required: [...items.required, ...Object.keys(CAMPOS_RENGLON)],
                },
            },
            totales: ESQUEMA_TOTALES,
        },
        required: [...esquema.required, 'totales'],
    };
}

export const ESQUEMA_COLUMNAS = conColumnas(ESQUEMA);

export const INSTRUCCIONES_COLUMNAS = [
    '',
    'COLUMNAS IMPRESAS. Además de lo anterior, copiá cada número del renglón en su campo, TAL CUAL está impreso: `precioLista`, `descuentoPct`, `neto` (el total del renglón con el descuento), `flete`, `ivaMonto` y `adicional`. No hagas cuentas con ellos ni los cambies de columna: si la factura no tiene esa columna, null. Con esos números el sistema calcula el costo.',
    'Si la cantidad viene como cajas/sueltas ("1/0", "2/3"), en `cantidad` van las cajas y en `sueltas` las unidades sueltas.',
    'TOTALES: copiá en `totales` los del pie de la factura (TOTAL LISTA, DESCUENTOS, FLETES, NETO, IVA, ADICIONAL o ILA, TOTAL); null los que no aparecen. Con ellos el sistema revisa que la lectura cuadre.',
    'Números chilenos: en los montos el punto separa los miles ("3.785" = 3785, "1.257" = 1257). En los porcentajes puede ser decimal ("26.64" = 26,64 %). Fijate en la columna.',
    'Antes de responder, revisá tu lectura renglón por renglón: precio × cantidad − descuento tiene que dar el neto, y la suma de los netos (y de los fletes) tiene que dar los totales del pie. Si algo no da, volvé a mirar la foto: casi siempre es un número mal leído.',
].join('\n');

const USUARIO_LECTURA = 'Leé esta factura.';

/**
 * Lo que se le manda a OpenAI para leer una factura.
 *
 * `columnas` = la lectura de la Fase 2b (con números por renglón, totales y
 * tiempo para pensar). Sin `columnas`, la de siempre, idéntica a la v4.1.
 */
export function pedidoLectura({ imagen, modelos = [], columnas = false }) {
    return {
        model: MODELO,
        instructions: (columnas ? INSTRUCCIONES + '\n' + INSTRUCCIONES_COLUMNAS : INSTRUCCIONES)
            + bloqueDeModelos(modelos, { columnas }),
        ...(columnas ? { reasoning: { effort: ESFUERZO_LECTURA } } : {}),
        input: [{
            role: 'user',
            content: [
                { type: 'input_text', text: USUARIO_LECTURA },
                { type: 'input_image', image_url: imagen, detail: columnas ? 'high' : 'auto' },
            ],
        }],
        text: { format: { type: 'json_schema', name: 'factura', schema: esquemaConModelo(columnas ? ESQUEMA_COLUMNAS : ESQUEMA, modelos), strict: true } },
    };
}

/**
 * Lo que se le manda a OpenAI para armar (o corregir) el modelo de un proveedor
 * con una factura de ejemplo. Con búsqueda en internet y el máximo de tiempo
 * para pensar: se hace una vez por tipo de factura.
 *
 * `anterior` + `explicacion`: la persona revisó el modelo y explica qué está
 * mal; la IA vuelve a mirar la factura y devuelve el modelo corregido.
 *
 * `rapido`: sin búsqueda ni tiempo extra, para responder dentro de los 60 s
 * (las versiones de la app que no saben esperar, o la base sin la 0051).
 */
export function pedidoMuestra({ imagen, proveedor, anterior = null, explicacion = '', rapido = false }) {
    let texto = `Factura de ejemplo del proveedor «${proveedor}».`;
    if (anterior && explicacion) {
        texto += [
            '',
            '',
            'Ya armaste un modelo con esta factura y la persona que lo revisó te explica qué corregir.',
            'El modelo como está ahora:',
            JSON.stringify(anterior, null, 1),
            '',
            `Lo que explica la persona: «${explicacion}»`,
            '',
            'Volvé a mirar la factura, aplicá su explicación y devolvé el modelo completo corregido. Lo que dice la persona manda sobre lo que habías entendido; lo que no menciona, revisalo igual.',
        ].join('\n');
    }
    if (rapido) texto += '\n\nEsta vez no hay búsqueda en internet: usá lo que ya sabés.';
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_MUESTRA,
        ...(rapido ? {} : { reasoning: { effort: ESFUERZO_MODELO }, tools: [{ type: 'web_search' }] }),
        input: [{
            role: 'user',
            content: [
                { type: 'input_text', text: texto },
                { type: 'input_image', image_url: imagen, detail: rapido ? 'auto' : 'high' },
            ],
        }],
        text: { format: { type: 'json_schema', name: 'modelo_factura', schema: ESQUEMA_MUESTRA, strict: true } },
    };
}

/** Las búsquedas en internet que hizo la IA, para mostrarlas y cobrarlas. */
export function busquedasDe(r) {
    const out = [];
    for (const o of r?.output || []) {
        if (o?.type !== 'web_search_call') continue;
        const a = o.action || {};
        const q = a.query || (Array.isArray(a.queries) ? a.queries.join(' · ') : '') || a.url || '';
        out.push(String(q).slice(0, 200));
    }
    return out;
}

/** Lo que gastó la lectura, como lo anota registrarConsumo. */
export function usoDe(r) {
    return {
        input: r?.usage?.input_tokens || 0,
        output: r?.usage?.output_tokens || 0,
        cached: r?.usage?.input_tokens_details?.cached_tokens || 0,
        busquedas: busquedasDe(r).length,
    };
}
