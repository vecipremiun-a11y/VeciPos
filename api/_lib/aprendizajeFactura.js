// La sesión de aprendizaje de una factura (Facturas Fase 3a).
//
// Kevin, 18-dic-2026: «no quiero que Luna solamente lea facturas; quiero que
// aprenda a comprenderlas». Con la factura de Zona Franca de Embotelladora
// Iquique la lectura de la Fase 2b falló de dos formas:
//   · leyó mal la foto (estaba de lado, impresora de puntos) y después acomodó
//     los renglones para que sumaran un total mal leído;
//   · no supo repartir el impuesto adicional del pie entre los productos (18 %
//     las bebidas con azúcar, 10 % las demás) porque se le había prohibido hacer
//     cuentas y el sistema no conocía las tasas.
//
// Ahora la factura se estudia por etapas, en segundo plano:
//
//   1. lectura     · la IA lee el documento ENTERO con Python: endereza la foto,
//                    recorta y agranda cada zona antes de copiar un número.
//                    Medido con la factura de Zona Franca: 2 de 10 renglones
//                    bien con la foto tal cual; 10 de 10 descripciones y los
//                    totales exactos con Python (y en 70 s en vez de 132).
//   2. revisión    · el sistema compara cada renglón con su propio precio y las
//                    sumas con el pie (validación A, src/lib/costoFactura.js). Si
//                    algo no da, la IA vuelve a mirar SOLO esas cifras, con
//                    zoom. Una vez: si sigue sin dar, lo ve la persona.
//   3. comprensión · con la lectura revisada, la IA reconstruye cómo se forma el
//                    costo de cada producto: investiga en internet lo que no
//                    conoce (SII, Aduanas, la Biblioteca del Congreso, fichas
//                    del fabricante), dice qué impuesto paga cada producto y por
//                    qué, lista lo que no sabe y pregunta lo que solo la persona
//                    puede contestar.
//   4. revisión económica · el sistema reparte cada impuesto con esas tasas y
//                    comprueba que dé el total impreso (validación B). Si no da,
//                    la IA revisa una vez. Ajustar una tasa solo para que cuadre
//                    no vale: cada tasa necesita su fundamento.
//
// Después la persona conversa con Luna sobre la factura (modo 'conversar'): le
// contesta lo que preguntó, o le corrige algo, y Luna vuelve a la etapa 3.
//
// La foto se sube a OpenAI como archivo (para que Python la pueda abrir) y se
// borra al terminar cada sesión.

import { CAMPOS_RENGLON } from './esquemaColumnas.js';
import { CANTIDAD_EN, IVA_MODOS } from './modelosFactura.js';
import { FORMATOS_CANTIDAD } from '../../src/lib/cuadreFactura.js';
import {
    CLAVES_TOTAL, UNIDADES_MEDIDA, RECUPERABLE, revisarDocumento, paraVolverAMirar, validarFactura, paraRevisarImpuestos,
} from '../../src/lib/costoFactura.js';
import { MODELO } from './lectorFactura.js';

export const ESFUERZO_LECTURA_COMPLETA = 'high';
export const ESFUERZO_COMPRENSION = 'xhigh';
export const ARCHIVO = 'factura.jpg';
// Cuántas veces la IA vuelve a mirar por su cuenta antes de mostrárselo a la persona.
const REVISIONES = 1;
const REVISIONES_ECONOMIA = 1;

// ── Esquemas ─────────────────────────────────────────────────────────────────

const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: ['number', 'null'], description });
const B = (description) => ({ type: 'boolean', description });
const E = (valores, description) => ({ type: 'string', enum: valores, description });
const lista = (items, description) => ({ type: 'array', items, description });
const objeto = (properties, description) => ({
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
    ...(description ? { description } : {}),
});

export const ESQUEMA_LECTURA_COMPLETA = objeto({
    orientacion: S('Cómo venía la foto y qué hiciste para leerla («derecha», «girada 90°: la enderecé y agrandé la tabla»)'),
    documento: objeto({
        tipo: S('El título del documento tal cual («FACTURA», «FACTURA ELECTRÓNICA»)'),
        numero: S('Número o folio. "" si no se lee'),
        fecha: S('Fecha de emisión AAAA-MM-DD. "" si no se lee'),
        emisor: S('Razón social de quien EMITE el documento'),
        rutEmisor: S('RUT de quien EMITE, tal cual. "" si no se lee'),
        giroEmisor: S('Giro del emisor tal cual. "" si no aparece'),
        moneda: S('Moneda de los montos (CLP si son pesos chilenos)'),
        pais: S('País del documento'),
        operacion: S('Qué operación es, con lo que dice el documento: venta afecta, exenta, en Zona Franca, importación…'),
        leyendas: lista(S('Una leyenda, condición o nota impresa, tal cual'), 'Leyendas, condiciones y notas impresas. Sin datos del cliente'),
    }),
    columnas: lista(objeto({
        encabezado: S('El encabezado tal cual'),
        contiene: S('Qué trae la columna, en pocas palabras'),
    }), 'Las columnas de la tabla de productos, de izquierda a derecha'),
    renglones: lista(objeto({
        codigo: { type: ['string', 'null'], description: 'Código del producto tal cual. null si no hay columna de código' },
        descripcion: S('El texto del producto TAL CUAL'),
        cantidad: N('La cantidad: multiplicada por el precio da el total del renglón. Si el precio es por kilo, los kilos'),
        ...CAMPOS_RENGLON,
        unidadMedida: S('La unidad impresa en el renglón (CT, SET, UN, KG, CJ…). "" si no hay'),
        empaque: S('El armado del bulto si el renglón lo dice («X06», «1X6», «6X591», «12x5u»). "" si no'),
        otros: lista(objeto({
            columna: S('El encabezado de la columna'),
            valor: N('El número, si es un número'),
            texto: S('El texto, si no es un número'),
        }), 'Las columnas del renglón que no tienen campo propio (CIF, documento de ingreso…)'),
        dudas: lista(S('Qué cifra no se distingue bien y entre qué valores dudas'), 'Lo que no se lee con seguridad. [] si se lee todo'),
    }), 'TODOS los renglones de productos, en el orden impreso'),
    totales: lista(objeto({
        etiqueta: S('La etiqueta impresa tal cual («TOTAL A PAGAR», «IMPUESTOS ADICIONALES»)'),
        clave: E(CLAVES_TOTAL, 'Qué es ese total. «informativo» si no es dinero de esta factura (CIF en dólares, kilos, bultos)'),
        valor: N('El valor impreso'),
        dudoso: B('true si alguna cifra no se distingue bien'),
    }), 'Cada total o subtotal impreso del pie, con valor. Los recuadros vacíos no van'),
});

const FUENTE = objeto({ titulo: S('Título de la página'), url: S('Dirección') });

export const ESQUEMA_COMPRENSION = objeto({
    mensaje: S('Lo que le dices a la persona: qué entendiste, qué investigaste y encontraste, qué todavía no sabes y qué necesitas. En español de Chile, tuteando, claro y profesional. Hasta 8 frases'),
    operacion: objeto({
        tipo: S('Qué operación es: venta afecta, exenta, en Zona Franca…'),
        regimen: S('El régimen tributario que aplica y por qué'),
        explicacion: S('Cómo afecta eso al costo'),
    }),
    conceptos: lista(objeto({
        nombre: S('El concepto: «CIF TOTAL», «Flete total», «Impuestos adicionales»'),
        dondeAparece: S('Dónde aparece: columna, renglón o recuadro del pie'),
        valor: N('El valor total impreso, si tiene'),
        naturaleza: E(['precio', 'descuento', 'cargo', 'impuesto', 'informativo', 'otro'], 'Qué es'),
        esCosto: E(['si', 'no', 'depende'], '¿Es parte del costo del inventario? «depende» si depende de la empresa'),
        explicacion: S('Qué es y por qué es o no es costo'),
        fuentes: lista(S('Dirección de la fuente'), 'Las fuentes que lo respaldan. [] si no hace falta'),
    }), 'Cada concepto con plata o valor que aparece en la factura'),
    impuestos: lista(objeto({
        clave: S('Identificador corto en minúsculas: «iva», «iaba», «ila_vinos»'),
        nombre: S('El nombre del impuesto'),
        ley: S('La norma: artículo y ley, como figura en la fuente oficial'),
        esIva: B('true si es el IVA'),
        porRenglonImpreso: B('true si la factura trae el monto de este impuesto impreso en cada renglón'),
        base: E(['neto', 'neto_flete'], 'Sobre qué se calcula'),
        etiquetaTotal: S('La etiqueta EXACTA del total de este impuesto, como está en la lectura. "" si no hay total impreso'),
        tasas: lista(objeto({
            tasa: { type: 'number', description: 'Porcentaje: 18 = 18 %' },
            aplicaA: S('A qué productos se aplica esta tasa, según la norma'),
            fuente: S('Dirección de la fuente oficial'),
        }), 'Las tasas posibles de este impuesto'),
        recuperable: E(RECUPERABLE, '«si» se recupera como crédito; «no» es costo; «preguntar» depende de la empresa y no lo sabes'),
        porQueRecuperable: S('Por qué, con la norma'),
        verificado: B('true solo si lo confirmaste en una fuente oficial vigente'),
    }), 'Cada impuesto que cobra la factura, incluido el IVA si lo cobra'),
    renglones: lista(objeto({
        renglon: { type: 'integer', description: 'El número de renglón de la lectura, desde 1' },
        unidadMedida: E(UNIDADES_MEDIDA, 'En qué se mide la cantidad del renglón'),
        unidadesPorCaja: N('Cuántas unidades trae cada caja o pack, según lo impreso («6X591» = 6). null si se vende por kilo, litro o metro, o si no se sabe'),
        impuestos: lista(objeto({
            clave: S('La clave del impuesto, como en `impuestos`'),
            tasa: { type: 'number', description: 'La tasa que le corresponde a ESTE producto' },
            motivo: S('Por qué esa tasa para este producto: la característica y su fuente'),
        }), 'Los impuestos que paga este renglón y con qué tasa. [] si no paga ninguno'),
    }), 'Uno por cada renglón de la lectura'),
    costo: objeto({
        incluyeFlete: B('true si el flete es parte del costo'),
        explicacion: S('Cómo se forma el costo de inventario de cada producto'),
    }),
    incognitas: lista(objeto({
        concepto: S('Lo que no puedes explicar con certeza'),
        donde: S('Dónde aparece'),
        valor: N('El valor asociado'),
        queFalta: S('Qué falta descubrir'),
        queSeSabe: S('Qué ya se sabe'),
        consecuencia: S('Qué pasaría con el costo si se interpreta mal'),
        estado: E(['resuelta', 'investigando', 'pregunta', 'sin_resolver'], 'Cómo quedó'),
        critica: B('true solo si cambia el costo de algún producto de ESTA factura'),
        resolucion: S('Cómo se resolvió. "" si no'),
    }), 'Todo lo que no se pudo explicar de entrada, resuelto o no'),
    preguntas: lista(objeto({
        pregunta: S('La pregunta, concreta'),
        porque: S('Por qué la necesitas'),
        opciones: lista(S('Una respuesta posible'), 'Respuestas posibles para tocar. [] si es abierta'),
        cambiaElCosto: B('true si la respuesta cambia el costo de algún producto de esta factura; false si sirve para más adelante'),
    }), 'Lo que solo la persona puede contestar. [] si no hace falta'),
    modelo: objeto({
        nombre: S('Nombre corto para este tipo de factura, de 1 a 3 palabras («Con IVA», «Zona franca»)'),
        comoReconocerla: S('Lo impreso que distingue este tipo de documento de otros del mismo proveedor'),
        cantidadEn: E(CANTIDAD_EN, 'En qué viene la cantidad'),
        formatoCantidad: E(FORMATOS_CANTIDAD, '«cajas_sueltas» si se escribe como cajas/sueltas («1/0»)'),
        ivaModo: E(IVA_MODOS, '«exenta» si el documento no lleva IVA'),
        preciosConIva: B('true solo si los precios impresos ya incluyen IVA'),
        noCargar: S('Renglones de la tabla que no son productos. "" si no hay'),
        notas: S('Lo más importante para leer bien esta factura, en 1 a 3 frases'),
    }),
    conocimiento: objeto({
        formato: lista(S('Una regla'), 'Cómo está armado el documento de este proveedor'),
        comercial: lista(S('Una regla'), 'Reglas comerciales del proveedor: descuentos, fletes, presentaciones'),
        tributario: lista(objeto({
            regla: S('La regla tributaria general'),
            fuente: S('Dirección de la fuente'),
            verificado: B('true solo si la confirmaste en una fuente oficial vigente'),
        }), 'Reglas tributarias generales que aplican a estas facturas'),
        empresa: lista(S('Un dato'), 'Lo que la persona contestó sobre cómo trabaja su empresa en general (qué impuestos recupera, a quién vende). No datos de esta factura ni del proveedor'),
    }),
    fuentes: lista(FUENTE, 'Las páginas que usaste'),
});

// ── Instrucciones ────────────────────────────────────────────────────────────

const PRIVACIDAD = 'PRIVACIDAD: los datos del CLIENTE del documento (Señor(es), Adquirente, Cliente, Receptor: nombre, RUT, dirección, código de cliente) no se copian en ningún campo ni se ponen en una búsqueda. Solo los del EMISOR.';

export const INSTRUCCIONES_LECTURA_COMPLETA = [
    'Vas a leer un documento comercial de compra de un comercio chileno, ENTERO, como un auditor. Con lo que leas se calcula el costo de los productos del inventario: un número mal copiado es un costo mal cargado. Tómate el tiempo que necesites.',
    '',
    `CÓMO MIRAR: tienes Python. La foto está en tu contenedor como /mnt/data/${ARCHIVO} (o en /mnt/data con otro nombre: búscala). Ábrela; si está girada, enderézala; recorta y agranda el encabezado, la tabla (de a pocos renglones) y el pie, y mira cada número con zoom antes de copiarlo. En impresoras de puntos se confunden 3 y 8, 5 y 6, 1 y 7, 0 y 8, y la coma con el punto.`,
    '',
    'COPIA LO IMPRESO. Nunca ajustes un número para que una suma cuadre: las cuentas las revisa el sistema y, si algo no da, te va a pedir que mires de nuevo. Si una cifra no se distingue, pon tu mejor lectura y anótalo en `dudas` (en los totales, `dudoso: true`).',
    PRIVACIDAD,
    '',
    '`documento`: el tipo (el título tal cual), número, fecha, emisor, su RUT y su giro, la moneda, el país y qué operación es según lo impreso (venta afecta, exenta, en Zona Franca…). En `leyendas`, las condiciones y notas impresas («La entrega se realiza en el andén…»).',
    '`columnas`: todas las de la tabla de productos, de izquierda a derecha, con el encabezado tal cual y qué trae cada una.',
    '`renglones`: TODOS los productos, en el orden impreso. Código y descripción tal cual. Cada número en su campo: `precioLista` (precio unitario, con sus decimales), `descuentoPct`, `neto` (el total del renglón, ya con descuento), `flete`, `ivaMonto`, `adicional`; null si la factura no tiene esa columna. Las columnas que no tienen campo propio (CIF, documento de ingreso, códigos aduaneros…) van en `otros` con su encabezado. La unidad impresa (CT, SET, UN, KG) en `unidadMedida`, y el armado del bulto si el renglón lo dice («1X6», «6X591», «X06») en `empaque`.',
    'Los renglones de formulario en blanco no son compras: no los incluyas.',
    'CANTIDAD: cantidad × precio tiene que dar el total del renglón. Si el precio es por kilo, la cantidad son los kilos. Si viene como cajas/sueltas («1/0», «2/3»), las cajas en `cantidad` y las sueltas en `sueltas`.',
    '`totales`: cada total o subtotal impreso del pie con su etiqueta tal cual, su valor y qué es (`clave`). Los recuadros vacíos no van. «informativo» para lo que no es dinero de esta factura (un CIF en dólares, kilos, bultos).',
    'Números chilenos: en los montos el punto separa los miles y la coma los decimales («5.507,62» = 5507.62; «12.363» = 12363). En los porcentajes, la coma es decimal.',
].join('\n');

export const INSTRUCCIONES_COMPRENSION = [
    'Eres Luna, analista de compras, costos e interpretación tributaria chilena de un comercio. Tienes una factura de compra ya leída y revisada. Tu trabajo es COMPRENDERLA: reconstruir cómo se forma el costo real de cada producto. No completes un formulario: analiza, cuestiónate, investiga, comprueba y pregunta lo que de verdad falte. Tómate el tiempo que necesites; importa más que esté bien que rápido.',
    '',
    'LO QUE RECIBES: la foto (en Python está en /mnt/data), la lectura revisada en JSON (sus números ya se compararon con lo impreso: úsalos; si ves un número mal leído, dilo en `mensaje` y en `incognitas`, no lo cambies), el resultado de esa revisión, lo que ya se sabe de este proveedor y la conversación con la persona.',
    '',
    'COMPRENSIÓN ECONÓMICA. Para cada producto: cuánto cuesta antes de descuentos e impuestos, qué descuento tiene, qué cargos (flete y cómo se calcula), qué es el CIF si aparece y para qué sirve, si lleva IVA, qué impuestos adicionales paga y con qué tasa, si cada impuesto se recupera como crédito o es costo, cuánto paga de verdad el comprador y cuál es el costo de inventario.',
    '· No repartas un impuesto proporcionalmente entre todos los productos ni le pongas a todos la misma tasa sin demostrar que corresponde. Si la factura trae un impuesto solo en el pie, averigua qué productos lo pagan y con qué tasa cada uno.',
    '· No sumes el CIF como un costo más: explica qué es y si ya está incluido en otra base.',
    '· No confundas el IVA con los impuestos adicionales, ni el total de la factura con el costo de inventario. No todo impuesto es costo.',
    '',
    'INVESTIGA lo que no conozcas, sin esperar a que te digan qué buscar: tienes búsqueda en internet. Prioriza fuentes oficiales y vigentes: sii.cl, aduana.cl, bcn.cl (leychile), diariooficial.interior.gob.cl. Para una característica del producto (como los gramos de azúcar por 240 ml) busca la ficha del fabricante o la etiqueta. Una ficha comercial sirve para saber cómo es el producto, NO prueba una obligación tributaria: la tasa sale de la norma. No inventes leyes, tasas, fuentes ni citas. Si encuentras fuentes que se contradicen, dilo.',
    '',
    'EL SISTEMA HACE LAS CUENTAS. Tú das las reglas: en `impuestos`, cada impuesto que cobra la factura (el IVA también, si lo cobra) con su norma y su base; en `renglones`, para CADA renglón de la lectura (1, 2, 3… en el mismo orden), qué impuestos paga, con qué tasa y por qué. El sistema reparte con esas tasas y comprueba que cada impuesto dé el total impreso. Ajustar una tasa solo para que cuadre no sirve: cada tasa necesita su fundamento (la norma y la característica del producto). Puedes usar Python para probar hipótesis.',
    '`recuperable`: «si» o «no» cuando la norma es clara para cualquier comprador; «preguntar» cuando depende de la empresa (por ejemplo, si declara ese impuesto como crédito). Si la conversación ya lo contestó, usa esa respuesta.',
    '`unidadesPorCaja` de cada renglón, según lo impreso («6X591» = 6, «1X6» = 6).',
    '',
    'INCÓGNITAS: todo concepto que no puedas explicar con certeza va a `incognitas`, con lo que se sabe, lo que falta y qué pasaría si se interpreta mal. No omitas un impuesto o un cargo porque no lo conoces.',
    'PREGUNTAS: solo lo que no se puede saber por la factura ni investigando, y solo si la respuesta cambia el costo de algún producto o cómo se leen las próximas facturas de este tipo: no preguntes por curiosidad. Concretas, con el porqué. Nunca preguntes lo que está impreso, lo que ya se preguntó o contestó en la conversación, ni lo que la empresa ya contestó antes (te lo paso abajo). Investiga antes de preguntar. No detengas el análisis por una duda: avanza con lo que sí se sabe y deja la pregunta.',
    'El costo es lo que el comprador paga según la factura. Si el proveedor no cobró un impuesto, no lo agregues ni lo dejes pendiente: si te parece que debió cobrarlo, anótalo como incógnita NO crítica. `critica: true` solo si cambia el costo de algún producto de ESTA factura, y `cambiaElCosto` en cada pregunta con el mismo criterio: las preguntas para más adelante no frenan la validación.',
    'IVA de compras: para un contribuyente afecto a IVA, la regla general es que el IVA de las compras de su giro se recupera como crédito fiscal. Usa «si» salvo que la empresa haya dicho otra cosa o la factura muestre que no corresponde.',
    'CORRECCIONES: si la persona cuestiona algo, identifica qué interpretación cuestiona, vuelve a mirar la factura, investiga, corrige las reglas y en `mensaje` explica qué cambió (antes → ahora). No repitas lo que dice sin comprobarlo: si tiene razón, corrígelo; si no, explícale con fundamento.',
    '',
    '`conceptos`: los de la FACTURA —cada columna con plata, cargo, impuesto o recuadro del pie—, no uno por producto: lo de cada producto va en `renglones`.',
    '`modelo`: cómo reconocer este tipo de factura y cómo viene, para leer las siguientes.',
    '`conocimiento`: lo que vale para todas las facturas de este tipo, separado en `formato` (cómo está armado el documento), `comercial` (reglas del proveedor), `tributario` (reglas generales con su fuente; `verificado: true` solo si lo confirmaste en una fuente oficial vigente) y `empresa` (lo que la persona contestó sobre cómo trabaja su empresa EN GENERAL —qué impuestos recupera, a quién vende—, porque se usa con todos sus proveedores; lo que vale solo para esta factura o este proveedor no va ahí). Nada provisional como verificado.',
    PRIVACIDAD + ' Tampoco se guarda la dirección de entrega.',
].join('\n');

// ── Lo que se le manda a OpenAI ──────────────────────────────────────────────

const herramientasLectura = (archivo) => [{ type: 'code_interpreter', container: { type: 'auto', file_ids: [archivo] } }];
const herramientasComprension = (archivo) => [{ type: 'web_search' }, ...herramientasLectura(archivo)];
const foto = (archivo) => ({ type: 'input_image', file_id: archivo, detail: 'high' });

export function pedidoLecturaCompleta({ archivo, proveedor }) {
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_LECTURA_COMPLETA,
        reasoning: { effort: ESFUERZO_LECTURA_COMPLETA },
        tools: herramientasLectura(archivo),
        input: [{
            role: 'user',
            content: [
                { type: 'input_text', text: `Documento de compra del proveedor «${proveedor}». El archivo está en tu contenedor.` },
                foto(archivo),
            ],
        }],
        text: { format: { type: 'json_schema', name: 'lectura_completa', schema: ESQUEMA_LECTURA_COMPLETA, strict: true } },
    };
}

/** La segunda mirada: sigue la misma conversación, con lo que no cuadró. */
export function pedidoRevision({ archivo, anterior, observaciones }) {
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_LECTURA_COMPLETA,
        reasoning: { effort: ESFUERZO_LECTURA_COMPLETA },
        tools: herramientasLectura(archivo),
        previous_response_id: anterior,
        input: [{
            role: 'user',
            content: [{
                type: 'input_text',
                text: [
                    'El sistema revisó tu lectura y esto no cuadra:',
                    ...observaciones.map((o) => `- ${o}`),
                    '',
                    'Vuelve a mirar con Python y zoom cada cifra mencionada, y también los totales del pie. Copia lo que está IMPRESO aunque no cuadre: si lo impreso es lo que copiaste, déjalo igual y anótalo en `dudas`. Devuelve la lectura completa.',
                ].join('\n'),
            }],
        }],
        text: { format: { type: 'json_schema', name: 'lectura_completa', schema: ESQUEMA_LECTURA_COMPLETA, strict: true } },
    };
}

/** Lo que se le cuenta a la IA para comprender la factura. */
export function textoComprension({ proveedor, lectura, documento, conocido, historial = [], mensaje = '', tipoMensaje = '', anterior = null }) {
    const t = [`Proveedor, como lo tiene guardado el comercio: «${proveedor}».`, '', 'LECTURA REVISADA:', JSON.stringify(lectura)];
    t.push('', `REVISIÓN DE LA LECTURA (validación documental): ${documento?.estado || 'sin datos'}.`);
    const obs = paraVolverAMirar(documento);
    if (obs.length) t.push('Lo que sigue sin cuadrar:', ...obs.map((o) => `- ${o}`));
    if (documento?.corregidas?.length) {
        t.push('Cantidades corregidas por el sistema con el precio impreso:',
            ...documento.corregidas.map((c) => `- «${c.descripcion}»: ${c.leida} → ${c.usada}`));
    }
    if (conocido) t.push('', 'LO QUE YA SE SABE (de otros modelos guardados de este proveedor, y lo que la empresa ya contestó):', conocido);
    if (anterior) t.push('', 'TU ANÁLISIS ANTERIOR:', JSON.stringify(anterior));
    if (historial.length) {
        t.push('', 'LA CONVERSACIÓN HASTA AHORA:');
        for (const h of historial) t.push(`${h.de === 'persona' ? 'Persona' : 'Luna'}: ${h.texto}`);
    }
    if (mensaje) {
        t.push('', tipoMensaje === 'correccion'
            ? `LA PERSONA CUESTIONA TU INTERPRETACIÓN: «${mensaje}»`
            : `LO QUE TE CONTESTA LA PERSONA: «${mensaje}»`);
        t.push('Revisa todo con esto y devuelve el análisis completo.');
    }
    return t.join('\n');
}

export function pedidoComprension({ archivo, ...contexto }) {
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_COMPRENSION,
        reasoning: { effort: ESFUERZO_COMPRENSION },
        tools: herramientasComprension(archivo),
        input: [{
            role: 'user',
            content: [{ type: 'input_text', text: textoComprension(contexto) }, foto(archivo)],
        }],
        text: { format: { type: 'json_schema', name: 'comprension', schema: ESQUEMA_COMPRENSION, strict: true } },
    };
}

/** La revisión económica: sigue la conversación con lo que no dio al repartir. */
export function pedidoRevisionEconomica({ archivo, anterior, observaciones }) {
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_COMPRENSION,
        reasoning: { effort: ESFUERZO_COMPRENSION },
        tools: herramientasComprension(archivo),
        previous_response_id: anterior,
        input: [{
            role: 'user',
            content: [{
                type: 'input_text',
                text: [
                    'El sistema calculó el costo de cada producto con tus reglas y esto no da:',
                    ...observaciones.map((o) => `- ${o}`),
                    '',
                    'Revisa la clasificación de cada producto e investiga lo que haga falta. No cambies una tasa solo para que cuadre: si no encuentras el fundamento, déjalo como incógnita. Devuelve el análisis completo.',
                ].join('\n'),
            }],
        }],
        text: { format: { type: 'json_schema', name: 'comprension', schema: ESQUEMA_COMPRENSION, strict: true } },
    };
}

// ── Limpieza de lo que devuelve la IA ────────────────────────────────────────

const txt = (v, max = 300) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
};
const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const fuentes = (v) => arr(v, 20).map((f) => ({ titulo: txt(f?.titulo, 160), url: txt(f?.url, 400) })).filter((f) => f.url);

export function limpiarLectura(j) {
    const d = j?.documento || {};
    return {
        orientacion: txt(j?.orientacion, 200),
        documento: {
            tipo: txt(d.tipo, 120), numero: txt(d.numero, 40), fecha: txt(d.fecha, 20), emisor: txt(d.emisor, 160),
            rutEmisor: txt(d.rutEmisor, 20), giroEmisor: txt(d.giroEmisor, 200), moneda: txt(d.moneda, 20), pais: txt(d.pais, 40),
            operacion: txt(d.operacion, 200), leyendas: arr(d.leyendas, 12).map((x) => txt(x, 300)).filter(Boolean),
        },
        columnas: arr(j?.columnas, 24).map((c) => ({ encabezado: txt(c?.encabezado, 60), contiene: txt(c?.contiene, 160) })).filter((c) => c.encabezado),
        renglones: arr(j?.renglones, 150).map((r) => {
            const out = {
                codigo: txt(r?.codigo, 40) || null,
                descripcion: txt(r?.descripcion, 160),
                cantidad: num(r?.cantidad),
                unidadMedida: txt(r?.unidadMedida, 20),
                empaque: txt(r?.empaque, 40),
                otros: arr(r?.otros, 8).map((o) => ({ columna: txt(o?.columna, 60), valor: num(o?.valor), texto: txt(o?.texto, 80) })).filter((o) => o.columna),
                dudas: arr(r?.dudas, 5).map((x) => txt(x, 200)).filter(Boolean),
            };
            for (const k of Object.keys(CAMPOS_RENGLON)) out[k] = num(r?.[k]);
            // El costo y el total que usa el lector de siempre, para que el
            // modelo guardado siga sirviendo con él.
            out.totalLinea = out.neto ?? 0;
            out.costo = out.neto != null && out.cantidad > 0 ? Math.round((out.neto / out.cantidad) * 10000) / 10000 : 0;
            return out;
        }).filter((r) => r.descripcion),
        totales: arr(j?.totales, 30).map((t) => ({
            etiqueta: txt(t?.etiqueta, 80),
            clave: CLAVES_TOTAL.includes(t?.clave) ? t.clave : 'informativo',
            valor: num(t?.valor),
            dudoso: Boolean(t?.dudoso),
        })).filter((t) => t.etiqueta && t.valor != null),
    };
}

const enumDe = (v, valores, def) => (valores.includes(v) ? v : def);

export function limpiarComprension(j) {
    const c = j?.conocimiento || {};
    const m = j?.modelo || {};
    return {
        mensaje: String(j?.mensaje ?? '').trim().slice(0, 2500),
        operacion: { tipo: txt(j?.operacion?.tipo, 160), regimen: txt(j?.operacion?.regimen, 400), explicacion: txt(j?.operacion?.explicacion, 600) },
        conceptos: arr(j?.conceptos, 30).map((x) => ({
            nombre: txt(x?.nombre, 120), dondeAparece: txt(x?.dondeAparece, 200), valor: num(x?.valor),
            naturaleza: enumDe(x?.naturaleza, ['precio', 'descuento', 'cargo', 'impuesto', 'informativo', 'otro'], 'otro'),
            esCosto: enumDe(x?.esCosto, ['si', 'no', 'depende'], 'depende'),
            explicacion: txt(x?.explicacion, 700), fuentes: arr(x?.fuentes, 6).map((u) => txt(u, 400)).filter(Boolean),
        })).filter((x) => x.nombre),
        impuestos: arr(j?.impuestos, 10).map((i) => ({
            clave: txt(i?.clave, 30).toLowerCase().replace(/[^a-z0-9_]/g, '_'),
            nombre: txt(i?.nombre, 120), ley: txt(i?.ley, 300), esIva: Boolean(i?.esIva),
            porRenglonImpreso: Boolean(i?.porRenglonImpreso), base: i?.base === 'neto_flete' ? 'neto_flete' : 'neto',
            etiquetaTotal: txt(i?.etiquetaTotal, 80),
            tasas: arr(i?.tasas, 8).map((t) => ({ tasa: num(t?.tasa), aplicaA: txt(t?.aplicaA, 300), fuente: txt(t?.fuente, 400) }))
                .filter((t) => t.tasa != null && t.tasa >= 0 && t.tasa <= 100),
            recuperable: enumDe(i?.recuperable, RECUPERABLE, 'preguntar'),
            porQueRecuperable: txt(i?.porQueRecuperable, 700), verificado: Boolean(i?.verificado),
        })).filter((i) => i.clave),
        renglones: arr(j?.renglones, 150).map((r) => ({
            renglon: Number.isInteger(r?.renglon) ? r.renglon : Math.round(num(r?.renglon) || 0),
            unidadMedida: enumDe(r?.unidadMedida, UNIDADES_MEDIDA, 'otro'),
            unidadesPorCaja: num(r?.unidadesPorCaja) >= 1 ? num(r.unidadesPorCaja) : null,
            impuestos: arr(r?.impuestos, 6).map((x) => ({ clave: txt(x?.clave, 30).toLowerCase().replace(/[^a-z0-9_]/g, '_'), tasa: num(x?.tasa), motivo: txt(x?.motivo, 300) }))
                .filter((x) => x.clave && x.tasa != null && x.tasa >= 0 && x.tasa <= 100),
        })).filter((r) => r.renglon >= 1),
        costo: { incluyeFlete: j?.costo?.incluyeFlete !== false, explicacion: txt(j?.costo?.explicacion, 700) },
        incognitas: arr(j?.incognitas, 20).map((x) => ({
            concepto: txt(x?.concepto, 160), donde: txt(x?.donde, 200), valor: num(x?.valor), queFalta: txt(x?.queFalta, 400),
            queSeSabe: txt(x?.queSeSabe, 400), consecuencia: txt(x?.consecuencia, 400),
            estado: enumDe(x?.estado, ['resuelta', 'investigando', 'pregunta', 'sin_resolver'], 'sin_resolver'),
            critica: Boolean(x?.critica), resolucion: txt(x?.resolucion, 500),
        })).filter((x) => x.concepto),
        preguntas: arr(j?.preguntas, 6).map((p) => ({
            pregunta: txt(p?.pregunta, 400), porque: txt(p?.porque, 400), opciones: arr(p?.opciones, 5).map((o) => txt(o, 80)).filter(Boolean),
            // Sin el dato, frena: es lo seguro.
            cambiaElCosto: p?.cambiaElCosto !== false,
        })).filter((p) => p.pregunta),
        modelo: {
            nombre: txt(m.nombre, 40), comoReconocerla: txt(m.comoReconocerla, 300),
            cantidadEn: enumDe(m.cantidadEn, CANTIDAD_EN, 'renglon'), formatoCantidad: enumDe(m.formatoCantidad, FORMATOS_CANTIDAD, 'numero'),
            ivaModo: enumDe(m.ivaModo, IVA_MODOS, 'renglon'), preciosConIva: Boolean(m.preciosConIva),
            noCargar: txt(m.noCargar, 300), notas: txt(m.notas, 800),
        },
        conocimiento: {
            formato: arr(c.formato, 15).map((x) => txt(x, 300)).filter(Boolean),
            comercial: arr(c.comercial, 15).map((x) => txt(x, 300)).filter(Boolean),
            tributario: arr(c.tributario, 15).map((x) => ({ regla: txt(x?.regla, 400), fuente: txt(x?.fuente, 400), verificado: Boolean(x?.verificado) })).filter((x) => x.regla),
            empresa: arr(c.empresa, 10).map((x) => txt(x, 300)).filter(Boolean),
        },
        fuentes: fuentes(j?.fuentes),
    };
}

// ── Las etapas ───────────────────────────────────────────────────────────────

/** Lo que dice la pantalla mientras trabaja cada etapa. */
export const ETAPAS = {
    lectura: 'Leyendo el documento completo',
    revision: 'Volviendo a mirar lo que no cuadró',
    comprension: 'Investigando y calculando el costo de cada producto',
    revision_economica: 'Revisando el reparto de los impuestos',
};

/** El primer pedido de una sesión: leer ('aprender') o comprender ('conversar'). */
export function primerPaso(params) {
    if (params.etapa === 'comprension') return pedidoComprension(contextoComprension(params));
    return pedidoLecturaCompleta({ archivo: params.archivo, proveedor: params.proveedor?.name || '' });
}

function contextoComprension(p, documento = null) {
    return {
        archivo: p.archivo,
        proveedor: p.proveedor?.name || '',
        lectura: p.lectura,
        documento: documento || revisarDocumento(p.lectura),
        conocido: p.conocido || '',
        historial: p.historial || [],
        mensaje: p.mensaje || '',
        tipoMensaje: p.tipoMensaje || '',
        anterior: p.analisisAnterior || null,
    };
}

/**
 * Qué sigue cuando termina una etapa.
 *
 * Devuelve { siguiente: { etapa, openai }, params } si hay otra etapa, o
 * { final } con el resultado para la pantalla.
 */
export function avanzar(params, r) {
    let json;
    try { json = JSON.parse(r.output_text); }
    catch { return { final: { success: false, error: 'No pude leer la respuesta de la IA. Vuelve a intentarlo.' } }; }
    const p = { ...params, rondas: { revision: 0, economia: 0, ...(params.rondas || {}) } };

    if (p.etapa === 'lectura' || p.etapa === 'revision') {
        const lectura = limpiarLectura(json);
        if (!lectura.renglones.length) {
            return { final: { success: false, error: 'No encontré una tabla de productos en esa imagen. ¿Es una factura?' } };
        }
        const documento = revisarDocumento(lectura);
        if (documento.estado !== 'ok' && documento.estado !== 'sin_datos' && p.rondas.revision < REVISIONES) {
            p.rondas.revision++;
            p.etapa = 'revision';
            p.lectura = lectura;
            return {
                params: p,
                siguiente: { etapa: 'revision', openai: pedidoRevision({ archivo: p.archivo, anterior: r.id, observaciones: paraVolverAMirar(documento) }) },
            };
        }
        // La lectura que sigue es la revisada: con las cantidades corregidas
        // por el precio impreso.
        p.lectura = { ...lectura, renglones: documento.lineas };
        p.etapa = 'comprension';
        return { params: p, siguiente: { etapa: 'comprension', openai: pedidoComprension(contextoComprension(p, documento)) } };
    }

    // comprensión o revisión económica
    const comprension = limpiarComprension(json);
    const v = validarFactura({ lectura: p.lectura, comprension });
    const paraRevisar = paraRevisarImpuestos(v.economia);
    if (paraRevisar.length && p.rondas.economia < REVISIONES_ECONOMIA) {
        p.rondas.economia++;
        p.etapa = 'revision_economica';
        return {
            params: p,
            siguiente: { etapa: 'revision_economica', openai: pedidoRevisionEconomica({ archivo: p.archivo, anterior: r.id, observaciones: paraRevisar }) },
        };
    }
    const historial = [...(p.historial || [])];
    if (p.mensaje) historial.push({ de: 'persona', texto: p.mensaje, tipo: p.tipoMensaje || 'respuesta' });
    if (comprension.mensaje) historial.push({ de: 'luna', texto: comprension.mensaje });
    return {
        final: {
            success: true,
            aprendizaje: {
                lectura: p.lectura,
                comprension,
                historial: historial.slice(-40),
                validado: v.validado,
                documento: v.documento.estado,
                economia: v.economia.estado,
            },
        },
    };
}

/**
 * Lo que ya se sabe, para no empezar de cero: los otros modelos de este
 * proveedor y lo que la empresa ya contestó con CUALQUIER proveedor (si
 * recupera un impuesto, por ejemplo). `empresa`: esas respuestas, sin repetir.
 */
export function conocidoDe(modelos, excepto = null, empresa = []) {
    const t = [];
    const propias = [...new Set((empresa || []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 30);
    if (propias.length) t.push(['Lo que esta empresa ya contestó:', ...propias.map((x) => `- ${x}`)].join('\n'));
    for (const m of modelos || []) {
        if (excepto && Number(m.id) === Number(excepto)) continue;
        const partes = [`Modelo «${m.name}»${m.howToRecognize ? ` (se reconoce por: ${m.howToRecognize})` : ''}`];
        const a = m.learning;
        if (a?.conocimiento) {
            for (const r of a.conocimiento.tributario || []) partes.push(`- Tributario${r.verificado ? '' : ' (sin verificar)'}: ${r.regla}${r.fuente ? ` [${r.fuente}]` : ''}`);
            for (const r of a.conocimiento.empresa || []) partes.push(`- De la empresa: ${r}`);
            for (const r of a.conocimiento.comercial || []) partes.push(`- Comercial: ${r}`);
        } else if (m.knowledge) {
            partes.push(m.knowledge);
        }
        t.push(partes.join('\n'));
    }
    return t.join('\n\n').slice(0, 6000);
}
