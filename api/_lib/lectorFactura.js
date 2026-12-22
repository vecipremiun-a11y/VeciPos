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
//
// Fase 3b (18-dic-2026): la de columnas puede mirar la foto con Python
// (`archivo`: la foto subida a OpenAI). Con la factura de Zona Franca —de lado
// e impresa con puntos— es la diferencia entre leer bien 2 renglones de 10 o
// los 10 (medido el 18-dic). Y devuelve cada impuesto del pie por separado
// (`impuestosPie`), para comprobar el reparto de cada uno con lo aprendido.

import { bloqueDeModelos, esquemaConModelo, ESQUEMA_MUESTRA, INSTRUCCIONES_MUESTRA } from './modelosFactura.js';
import { CAMPOS_RENGLON, ESQUEMA_TOTALES } from './esquemaColumnas.js';
import { claveModelo } from './modelosFactura.js';
import { revisarDocumento, paraVolverAMirar, totalesDelLector, costosConAprendizaje } from '../../src/lib/costoFactura.js';
import { columnasDe, columnasDeLaFactura, usarCeldas, pieDe, pieLeido } from '../../src/lib/columnasFactura.js';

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

// Fase 3b: cada impuesto distinto del IVA que el pie trae por separado. Con
// el modelo aprendido, cada uno se compara con el reparto de SU impuesto (una
// factura de CCU puede traer el ILA de la cerveza y el impuesto a las bebidas).
export const ESQUEMA_IMPUESTOS_PIE = {
    type: 'array',
    description: 'Cada impuesto distinto del IVA impreso en el pie, por separado, con su nombre tal cual y su monto en pesos. [] si no hay',
    items: {
        type: 'object',
        properties: {
            etiqueta: { type: 'string', description: 'El nombre del impuesto tal cual está impreso ("IMPUESTOS ADICIONALES", "ILA 31,5 %")' },
            valor: { type: 'number', description: 'El monto impreso, en pesos' },
        },
        required: ['etiqueta', 'valor'],
        additionalProperties: false,
    },
};

// Fase 3e (21-dic-2026): la factura tal cual. Cada renglón va además en celdas,
// una por columna impresa, y el pie recuadro por recuadro: así se reconstruye en
// la pantalla con las columnas de ESE proveedor, y un número que está en su celda
// no se pierde aunque su campo haya quedado vacío.
export const ESQUEMA_ENCABEZADOS = {
    type: 'array',
    description: 'Los encabezados de TODAS las columnas de la tabla de productos, de izquierda a derecha, tal cual están impresos; también las que vengan vacías',
    items: { type: 'string' },
};
export const ESQUEMA_CELDAS = {
    type: 'array',
    description: 'El renglón tal como está impreso: una celda por cada columna de `columnas`, en el mismo orden y con los mismos signos ("3/0", "3.111", "5.00"). "" si la celda está vacía',
    items: { type: 'string' },
};
export const ESQUEMA_PIE = {
    type: 'array',
    description: 'Cada recuadro del pie de la factura, en orden, con su etiqueta y lo impreso adentro',
    items: {
        type: 'object',
        properties: {
            etiqueta: { type: 'string', description: 'La etiqueta tal cual ("AFECTO ADICIONAL (=)", "I.A.B.A. 10%")' },
            texto: { type: 'string', description: 'El monto tal cual está impreso en ESE recuadro ("15.604"). "" si va sin monto' },
        },
        required: ['etiqueta', 'texto'],
        additionalProperties: false,
    },
};

/** El esquema de lectura con los números de cada renglón y los totales del pie. */
export function conColumnas(esquema) {
    const items = esquema.properties.lineas.items;
    return {
        ...esquema,
        properties: {
            ...esquema.properties,
            columnas: ESQUEMA_ENCABEZADOS,
            lineas: {
                ...esquema.properties.lineas,
                items: {
                    ...items,
                    properties: { celdas: ESQUEMA_CELDAS, ...items.properties, ...CAMPOS_RENGLON },
                    required: ['celdas', ...items.required, ...Object.keys(CAMPOS_RENGLON)],
                },
            },
            pie: ESQUEMA_PIE,
            totales: ESQUEMA_TOTALES,
            impuestosPie: ESQUEMA_IMPUESTOS_PIE,
        },
        required: [...esquema.required, 'columnas', 'pie', 'totales', 'impuestosPie'],
    };
}

export const ESQUEMA_COLUMNAS = conColumnas(ESQUEMA);

export const INSTRUCCIONES_COLUMNAS = [
    '',
    'LA FACTURA TAL CUAL. Cada proveedor tiene sus propias columnas: en `columnas` van TODOS los encabezados de la tabla, de izquierda a derecha, también los que vengan vacíos (si el modelo guardado los lista, son esos y en ese orden; si la factura trae otro, va igual, en su lugar). En `celdas` va cada renglón como está impreso, una celda por columna; "" si la celda está vacía. En `pie`, cada recuadro del resumen con lo impreso adentro; "" si va sin monto. No muevas un valor a la columna o al recuadro de al lado.',
    'Una columna vacía en casi todos los renglones puede traer un monto en uno solo (el impuesto adicional de una bebida): mirala renglón por renglón, hasta el último.',
    '«AFECTO ADICIONAL» es la base sobre la que se calcula el impuesto; el impuesto es otro recuadro («I.A.B.A. 10%», «ILA»). No los confundas ni los sumes.',
    'COLUMNAS IMPRESAS. Además de lo anterior, copiá cada número del renglón en su campo, TAL CUAL está impreso: `precioLista`, `descuentoPct`, `neto` (el total del renglón con el descuento), `flete`, `ivaMonto` y `adicional`. No hagas cuentas con ellos ni los cambies de columna: si la factura no tiene esa columna, null. Con esos números el sistema calcula el costo.',
    'Si la cantidad viene como cajas/sueltas ("1/0", "2/3"), en `cantidad` van las cajas y en `sueltas` las unidades sueltas.',
    'TOTALES: copiá en `totales` los del pie de la factura (TOTAL LISTA, DESCUENTOS, FLETES, NETO, IVA, ADICIONAL o ILA, TOTAL); null los que no aparecen. Con ellos el sistema revisa que la lectura cuadre.',
    'IMPUESTOS DEL PIE: en `impuestosPie` copiá cada impuesto distinto del IVA que el pie trae por separado (impuesto adicional a las bebidas, ILA, impuesto específico), con su nombre tal cual y su monto. Si trae dos, van los dos; en `totales.adicional` va la suma. [] si no hay ninguno.',
    'Números chilenos: en los montos el punto separa los miles ("3.785" = 3785, "1.257" = 1257). En los porcentajes puede ser decimal ("26.64" = 26,64 %). Fijate en la columna.',
    'Antes de responder, revisá tu lectura renglón por renglón: precio × cantidad − descuento tiene que dar el neto, y la suma de los netos (y de los fletes) tiene que dar los totales del pie. Si algo no da, volvé a mirar la foto: casi siempre es un número mal leído.',
].join('\n');

const USUARIO_LECTURA = 'Leé esta factura.';

// Fase 3d (19-dic-2026): cuánto puede usar Python al cargar. Medido con el
// pedido #93 (Zona Franca, con modelo aprendido): 43 usos de Python y 277 s,
// para una factura cuyo formato ya se había estudiado con Luna. Kevin: «ya no
// debería tardar tanto en entender toda la factura, para eso se cargó en
// proveedor». La API permite uno más que el tope (medido en la Fase 3c).
export const PRESUPUESTO_CARGA = { herramientas: 16, tokens: 64_000 };

// Lo que se suma a las instrucciones cuando la IA puede abrir la foto con Python.
export const INSTRUCCIONES_PYTHON = [
    '',
    'PYTHON: la foto también está en tu contenedor como /mnt/data/factura.jpg. Si está girada, borrosa, impresa con puntos o los números son chicos, girala, recortala y agrandala con Python antes de copiar cada número. Mirá de nuevo cualquier cifra que no distingas bien (3/8, 5/6, 1/7, 0/9). Los totales del pie también: agrandalos y copialos dígito por dígito; no los saques sumando los renglones.',
    'Nunca ajustes un número para que una suma cuadre: si la suma no da, volvé a mirar la foto; si sigue sin dar, copiá lo que ves.',
    `Tenés hasta ${PRESUPUESTO_CARGA.herramientas} usos de Python: usalos en lo que no se lee bien, no en lo que ya ves claro. Si el modelo de la factura trae «Lo que se sabe de estas facturas», su formato ya se estudió: no lo vuelvas a investigar; copiá cada número de su recuadro.`,
].join('\n');

/**
 * Lo que se le manda a OpenAI para leer una factura.
 *
 * `columnas` = la lectura de la Fase 2b (con números por renglón, totales y
 * tiempo para pensar). Sin `columnas`, la de siempre, idéntica a la v4.1.
 * `archivo` (Fase 3b, solo con columnas): la foto ya subida a OpenAI; la IA la
 * ve y además la puede girar y agrandar con Python.
 */
export function pedidoLectura({ imagen, archivo = null, modelos = [], columnas = false }) {
    const python = Boolean(columnas && archivo);
    return {
        model: MODELO,
        instructions: (columnas ? INSTRUCCIONES + '\n' + INSTRUCCIONES_COLUMNAS : INSTRUCCIONES)
            + (python ? INSTRUCCIONES_PYTHON : '')
            + bloqueDeModelos(modelos, { columnas }),
        ...(columnas ? { reasoning: { effort: ESFUERZO_LECTURA } } : {}),
        ...(python ? {
            tools: [{ type: 'code_interpreter', container: { type: 'auto', file_ids: [archivo] } }],
            max_tool_calls: PRESUPUESTO_CARGA.herramientas,
            max_output_tokens: PRESUPUESTO_CARGA.tokens,
        } : {}),
        input: [{
            role: 'user',
            content: [
                { type: 'input_text', text: USUARIO_LECTURA },
                python
                    ? { type: 'input_image', file_id: archivo, detail: 'high' }
                    : { type: 'input_image', image_url: imagen, detail: columnas ? 'high' : 'auto' },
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

// ── La segunda mirada al cargar (Fase 3b) ────────────────────────────────────
//
// Medido el 18-dic con la factura de Zona Franca: con Python el lector copió
// bien los 10 renglones, pero leyó $12.533 de impuesto adicional donde dice
// $12.363, y no copió el neto. Las cuentas lo delatan: el impuesto repartido
// con la tasa aprendida de cada producto da $12.363. Igual que en la sesión con
// Luna, se le pide UNA vez que vuelva a mirar solo esas cifras.

const plata = (v) => '$' + new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 }).format(v);

/**
 * Lo que no coincide en una lectura, en palabras para la IA. [] si está bien.
 *
 * Cuenta lo que es un número mal leído: un renglón que no da con su propio
 * precio y, con un modelo aprendido (un formato que ya se sabe que cuadra), una
 * suma de renglones que no da con el pie o un impuesto repartido con lo
 * aprendido que no da lo que se copió. Sin modelo aprendido las sumas no
 * cuentan: el lector deja afuera fletes y envases, y la suma no tiene por qué
 * dar. El total a pagar nunca cuenta: con depósito de envases no da y está bien.
 */
export function queVolverAMirar(leidoTalCual, modelos = []) {
    if (!leidoTalCual?.lineas?.length) return [];
    const leido = prepararLectura(leidoTalCual, modelos);
    const totales = totalesDelLector(leido.totales, leido.impuestosPie);
    const rev = revisarDocumento({ renglones: leido.lineas, totales });
    const clave = String(leido.modelo || '').trim().toUpperCase();
    const modelo = clave ? (modelos || []).find((m) => claveModelo(m) === clave) : null;
    const a = modelo?.learning?.productos?.length ? modelo.learning : null;
    const sumas = a ? rev.controles.filter((c) => c.nivel === 'error' && c.clave !== 'total') : [];
    const obs = paraVolverAMirar({ ...rev, controles: sumas, dudas: [] });
    if (a?.impuestos?.length) {
        const m = costosConAprendizaje({ lineas: rev.lineas, totales: leido.totales, impuestosPie: leido.impuestosPie, aprendizaje: a, exenta: modelo.taxMode === 'exenta', columnas: leido.columnasFactura });
        const todosConocidos = !m.nuevos.some((n) => !['deducido', 'impreso'].includes(n.estado));
        for (const i of m.impuestos) {
            if (i.impreso == null && i.repartido > 0) {
                obs.push(`No copiaste el total de «${i.nombre}» del pie. Repartido con la tasa de cada producto da ${plata(i.repartido)}: buscalo y copialo tal cual en impuestosPie y en totales.adicional.`);
            } else if (!i.ok && i.metodo === 'impreso') {
                obs.push(`La columna del impuesto adicional suma ${plata(i.repartido)} y el resumen dice ${plata(i.impreso)}. Volvé a mirar esa columna en cada renglón, hasta el último, y el total del impuesto.`);
            } else if (!i.ok && todosConocidos) {
                obs.push(`«${i.nombre}» repartido con la tasa aprendida de cada producto da ${plata(i.repartido)} y en el pie copiaste ${plata(i.impreso)}. Volvé a mirar ese total y el total a pagar, dígito por dígito.`);
            }
        }
    }
    // El resumen cobra un impuesto adicional, la factura tiene su columna y ningún
    // renglón trae el monto: casi siempre es una celda que se pasó por alto.
    const columna = (leido.columnasFactura || []).find((c) => c.campo === 'adicional');
    const cobrado = (leido.impuestosPie || []).reduce((s, x) => s + (Number(x?.valor) || 0), 0);
    if (columna && cobrado > 0 && !leido.lineas.some((l) => Number(l?.adicional) > 0)) {
        obs.push(`El resumen cobra ${plata(cobrado)} de impuesto adicional y no copiaste ningún monto en la columna «${columna.encabezado}». Mirala renglón por renglón: ¿cuál lo trae?`);
    }
    const neto = (a?.pie || []).find((x) => x.clave === 'neto');
    if (neto && leido.totales?.neto == null) obs.push(`No copiaste el neto del pie: en esta factura es «${neto.etiqueta}». Va en totales.neto.`);
    return obs;
}

/** El modelo que la IA dijo usar, entre los que tuvo a la vista. */
const modeloElegido = (leido, modelos) => {
    const clave = String(leido?.modelo || '').trim().toUpperCase();
    return clave ? (modelos || []).find((m) => claveModelo(m) === clave) || null : null;
};

/**
 * La lectura lista para las cuentas (Fase 3e): cada columna con la función que
 * se aprendió de ella, y los números que estaban en su celda, en su campo.
 *
 * Agrega `columnasFactura` (las de esta factura; `nueva` las que el modelo no
 * tenía), `pieFactura` (el resumen con la función de cada recuadro) y
 * `sinIdentificar` (columnas con montos que no se sabe qué son). Lo que averiguó
 * Luna de una columna nueva viene en `leido.columnasEstudiadas`. Se puede llamar
 * más de una vez.
 */
export function prepararLectura(leido, modelos = []) {
    if (!leido?.lineas?.length || !leido.columnas) return leido;
    const m = modeloElegido(leido, modelos);
    const columnas = columnasDeLaFactura(leido.columnas, m ? columnasDe(m.learning, m.columns) : [], leido.columnasEstudiadas);
    const u = usarCeldas(leido.lineas, columnas);
    return {
        ...leido,
        lineas: u.lineas,
        columnasFactura: columnas,
        pieFactura: pieLeido(leido.pie, pieDe(m?.learning)),
        sinIdentificar: u.sinIdentificar,
    };
}

/** El pedido para la segunda mirada: sigue la lectura anterior, con lo que hay que revisar. */
export function pedidoSegundaMirada({ base, previo, observaciones }) {
    const { input: _primera, ...resto } = base;
    return {
        ...resto,
        previous_response_id: previo,
        input: [{
            role: 'user',
            content: [{
                type: 'input_text',
                text: [
                    'Revisé tu lectura con las cuentas y esto no coincide:',
                    ...observaciones.map((o) => `- ${o}`),
                    '',
                    'Volvé a mirar en la foto SOLO esas cifras (con Python: girá, recortá y agrandá). Corregí lo que esté mal copiado y devolvé la factura completa. Si al mirar de nuevo la cifra es la que copiaste, dejala: nunca cambies un número para que la cuenta cuadre.',
                ].join('\n'),
            }],
        }],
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
        contenedores: contenedoresDe(r),
    };
}

/** Cuántos contenedores de Python abrió la IA (se cobran aparte). */
export function contenedoresDe(r) {
    const ids = new Set();
    for (const o of r?.output || []) if (o?.type === 'code_interpreter_call' && o.container_id) ids.add(o.container_id);
    return ids.size;
}
