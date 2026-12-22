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

//
// Fase 3c (Kevin, 19-dic-2026): con la factura 9181274 de Zona Franca, Luna
// confundió el TOTAL CIF (16,16) con un IVA de $16.116 que no estaba impreso, y
// después investigó, preguntó cinco cosas y escribió un informe largo sobre un
// problema que había creado ella. Ahora:
//   · la lectura sigue reglas visuales estrictas (recuadro vacío = vacío, CIF ≠
//     IVA, decimales ≠ miles) y deja la evidencia de cada total;
//   · si un recuadro del pie no entra en el total, se vuelve a mirar ESE
//     recuadro y, si sigue sin entrar, se aparta con un aviso: nunca se investiga
//     una diferencia antes de comprobar que los números estén bien leídos;
//   · Luna trabaja en tres niveles (calcular, investigar puntual, preguntar), con
//     un presupuesto por etapa, cada incógnita con su prioridad y UNA pregunta a
//     la vez; la respuesta es breve y lo detallado va plegado;
//   · lo de otro tipo de factura del mismo proveedor no se mezcla con esta.
//
// Fase 3e (Kevin, 21-dic-2026): «aprender una factura no es solo sumar lo que
// justo trae la de ejemplo; tiene que saber cada columna». La de ejemplo de Coca
// Cola traía «Adicional» vacía y Luna anotó que esa factura no cobra impuesto
// adicional; la siguiente trajo $1.560. Ahora:
//   · la lectura copia cada renglón celda por celda, con las columnas del papel;
//   · Luna dice qué función cumple CADA columna y cada recuadro del resumen,
//     también los que van vacíos: qué trae cuando trae algo y si va en el costo.

import { CAMPOS_RENGLON } from './esquemaColumnas.js';
import { CANTIDAD_EN, IVA_MODOS } from './modelosFactura.js';
import { FORMATOS_CANTIDAD } from '../../src/lib/cuadreFactura.js';
import {
    CLAVES_TOTAL, UNIDADES_MEDIDA, RECUPERABLE, PRIORIDADES, revisarDocumento, paraVolverAMirar, validarFactura, paraRevisarImpuestos,
    apartarFueraDelTotal, prioridadDe,
} from '../../src/lib/costoFactura.js';
import { CAMPOS_COLUMNA, EN_COSTO, columnasDe, normalizarColumnas, usarCeldas } from '../../src/lib/columnasFactura.js';
import { MODELO } from './lectorFactura.js';

export const ESFUERZO_LECTURA_COMPLETA = 'high';
export const ESFUERZO_COMPRENSION = 'xhigh';
export const ARCHIVO = 'factura.jpg';

/**
 * Lo que puede gastar cada etapa (Fase 3c, «investigación con presupuesto»).
 *   · herramientas: usos de Python y de búsqueda en internet (max_tool_calls).
 *     Medido el 18-dic con la 9181274: la comprensión usó 25 (13 de Python y 12
 *     búsquedas) para lo que se resolvía con 3 o 4.
 *   · tokens: tope de salida, razonamiento incluido; muy por encima de lo
 *     medido (39.278 la comprensión), solo corta una etapa desbocada.
 *   · revisiones: cuántas veces la IA vuelve a mirar por su cuenta antes de
 *     mostrárselo a la persona (llamadas extra al modelo).
 * El tiempo lo corta TOPE_ETAPA_MS en api/ai/factura-pedido.js (15 min por etapa).
 */
export const PRESUPUESTO = {
    lectura: { herramientas: 24, tokens: 64_000 },
    comprension: { herramientas: 12, tokens: 80_000 },
    revisionEconomica: { herramientas: 6, tokens: 64_000 },
    revisiones: 1,
    revisionesEconomia: 1,
};
const REVISIONES = PRESUPUESTO.revisiones;
const REVISIONES_ECONOMIA = PRESUPUESTO.revisionesEconomia;
const limites = (p) => ({ max_tool_calls: p.herramientas, max_output_tokens: p.tokens });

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
    encabezado: lista(objeto({
        etiqueta: S('La etiqueta impresa («Fecha», «N°», «Condición de pago»)'),
        contiene: S('Qué dato trae, sin copiar el valor si es del cliente'),
    }), 'Los datos generales del documento, fuera de la tabla y del pie. Sin los del cliente'),
    columnas: lista(objeto({
        encabezado: S('El encabezado tal cual'),
        contiene: S('Qué trae la columna, en pocas palabras'),
    }), 'TODAS las columnas de la tabla de productos, de izquierda a derecha, también las que vengan vacías'),
    renglones: lista(objeto({
        codigo: { type: ['string', 'null'], description: 'Código del producto tal cual. null si no hay columna de código' },
        descripcion: S('El texto del producto TAL CUAL'),
        cantidad: N('La cantidad: multiplicada por el precio da el total del renglón. Si el precio es por kilo, los kilos'),
        ...CAMPOS_RENGLON,
        unidadMedida: S('La unidad impresa en el renglón (CT, SET, UN, KG, CJ…). "" si no hay'),
        empaque: S('El armado del bulto si el renglón lo dice («X06», «1X6», «6X591», «12x5u»). "" si no'),
        celdas: lista(S('Lo impreso en la celda, con sus signos («3/0», «1.560»). "" si está vacía'),
            'El renglón tal como está impreso: una celda por cada columna de `columnas`, en el mismo orden'),
        dudas: lista(S('Qué cifra no se distingue bien y entre qué valores dudas'), 'Lo que no se lee con seguridad. [] si se lee todo'),
    }), 'TODOS los renglones de productos, en el orden impreso'),
    totales: lista(objeto({
        etiqueta: S('La etiqueta impresa tal cual, la del MISMO recuadro de donde sale el valor («TOTAL A PAGAR ($)», «IMPUESTOS ADICIONALES»)'),
        clave: E(CLAVES_TOTAL, 'Qué es ese total. «informativo» si no es dinero de esta factura (CIF en dólares, kilos, bultos)'),
        valor: N('El valor impreso'),
        evidencia: S('Dónde está impreso el valor y qué tiene al lado («pie, abajo a la derecha, dentro del recuadro de «IMPUESTOS ADICIONALES»»)'),
        dudoso: B('true si alguna cifra no se distingue bien'),
    }), 'Cada total o subtotal impreso del pie, con valor. Los recuadros vacíos no van aquí: van en `vacios`'),
    vacios: lista(S('La etiqueta tal cual'), 'Los recuadros del pie que tienen etiqueta y NO tienen monto impreso («I.V.A. ($)» en blanco). [] si no hay'),
});

const FUENTE = objeto({ titulo: S('Título de la página'), url: S('Dirección') });

// Fase 3e: la función de cada columna y de cada recuadro del resumen.
const ESQUEMA_ESTRUCTURA_COLUMNAS = lista(objeto({
    encabezado: S('El encabezado, igual que en la lectura'),
    campo: E(CAMPOS_COLUMNA, 'Qué dato trae. «neto»: el total del renglón ya con descuento (una sola columna). «adicional»: un impuesto distinto del IVA. «cargo»: otro cobro (envases, logística). «informativo»: no entra en las cuentas. «desconocida» solo si de verdad no se puede saber'),
    enCosto: E(EN_COSTO, '¿Lo que trae es parte del costo del producto? «si»; «no» (se recupera como crédito, o es informativa); «depende» de la empresa'),
    nombre: S('Si trae un impuesto o un cargo, su nombre («Impuesto adicional a las bebidas analcohólicas (IABA)»). "" si no'),
    vacia: B('true si en esta factura no trae nada en ningún renglón'),
    explicacion: S('Qué función cumple y qué hay que hacer cuando trae un valor, en una frase'),
    fuente: S('Dirección de la fuente, si la investigaste. "" si no'),
}), 'TODAS las columnas de la lectura, en el mismo orden, también las vacías');
const ESQUEMA_ESTRUCTURA_PIE = lista(objeto({
    etiqueta: S('La etiqueta, igual que en la lectura'),
    clave: E(CLAVES_TOTAL, 'Qué es ese recuadro, o qué sería si trajera un monto. «base»: el monto sobre el que se calcula un impuesto («AFECTO ADICIONAL»), que no es un cobro'),
    explicacion: S('Qué función cumple, en una frase'),
}), 'Cada recuadro del resumen (el pie), también los que van sin monto');

export const ESQUEMA_COMPRENSION = objeto({
    mensaje: S('El resumen para la persona, de 1 a 3 frases: qué factura es, si cuadra y lo más importante del costo. Sin contar la investigación ni repetir la tabla. En español de Chile, tuteando, claro y profesional'),
    observaciones: lista(S('Una observación, en una frase'), 'Hasta 3. Solo lo que de verdad importa para el costo y no está en la tabla (un flete que se paga aparte, un número que conviene mirar en el papel). [] si no hay'),
    operacion: objeto({
        tipo: S('Qué operación es: venta afecta, exenta, en Zona Franca…'),
        regimen: S('El régimen tributario que aplica y por qué'),
        explicacion: S('Cómo afecta eso al costo'),
    }),
    columnas: ESQUEMA_ESTRUCTURA_COLUMNAS,
    pie: ESQUEMA_ESTRUCTURA_PIE,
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
        explicacion: S('La cuenta del costo por unidad en 1 a 3 frases, solo con los conceptos que importan («el valor del pack, más el impuesto adicional que le toca, dividido por las 6 unidades»)'),
    }),
    incognitas: lista(objeto({
        concepto: S('Lo que no puedes explicar con certeza'),
        donde: S('Dónde aparece'),
        valor: N('El valor asociado'),
        queFalta: S('Qué falta descubrir'),
        queSeSabe: S('Qué ya se sabe'),
        consecuencia: S('Qué pasaría con el costo si se interpreta mal'),
        estado: E(['resuelta', 'investigando', 'pregunta', 'sin_resolver'], 'Cómo quedó'),
        prioridad: E(PRIORIDADES, '«bloqueante»: sin esto no se puede calcular el costo de algún producto; «importante»: el costo se calcula, pero puede cambiar el final; «informativa»: ayuda a entender, no cambia el costo; «irrelevante»: no hacía falta anotarla'),
        resolucion: S('Cómo se resolvió. "" si no'),
    }), 'Lo que no se pudo explicar de entrada y afecta o explica el costo, resuelto o no'),
    preguntas: lista(objeto({
        pregunta: S('La pregunta, concreta y conversada'),
        porque: S('Por qué la necesitas, en una frase'),
        opciones: lista(S('Una respuesta posible'), 'Respuestas posibles para tocar. [] si es abierta'),
        cambiaElCosto: B('true solo si SIN esta respuesta no se puede calcular el costo de compra de algún producto de esta factura'),
    }), 'A lo más UNA pregunta: la que de verdad falta. [] si no necesitas nada'),
    investigaciones: lista(objeto({
        pregunta: S('Qué tenías que resolver'),
        datoFactura: S('El dato de la factura que explica'),
        afectaCosto: S('Cómo cambia el costo'),
        resultado: S('Qué encontraste, con su fundamento'),
        fuentes: lista(S('Dirección de la fuente'), 'Las fuentes. [] si no hizo falta'),
    }), 'Lo que investigaste, una entrada por incógnita. [] si no hizo falta investigar'),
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
    '`encabezado`: los datos generales que trae el documento fuera de la tabla (fecha, folio, condición de pago…): la etiqueta y qué dato es. No los del cliente.',
    '`columnas`: TODAS las de la tabla de productos, de izquierda a derecha, con el encabezado tal cual y qué trae cada una. También las que vengan vacías en todos los renglones: existen porque en otras facturas traen datos.',
    '`renglones`: TODOS los productos, en el orden impreso. Código y descripción tal cual. Cada número en su campo: `precioLista` (precio unitario, con sus decimales), `descuentoPct`, `neto` (el total del renglón, ya con descuento), `flete`, `ivaMonto`, `adicional`; null si la factura no tiene esa columna. Y además, en `celdas`, el renglón tal como está impreso: una celda por cada columna de `columnas`, en el mismo orden, con sus signos; "" si la celda está vacía. Una columna vacía en casi todos los renglones puede traer un monto en uno solo: míralos hasta el último. La unidad impresa (CT, SET, UN, KG) en `unidadMedida`, y el armado del bulto si el renglón lo dice («1X6», «6X591», «X06») en `empaque`.',
    'Los renglones de formulario en blanco no son compras: no los incluyas.',
    'CANTIDAD: cantidad × precio tiene que dar el total del renglón. Si el precio es por kilo, la cantidad son los kilos. Si viene como cajas/sueltas («1/0», «2/3»), las cajas en `cantidad` y las sueltas en `sueltas`.',
    '`totales`: cada total o subtotal impreso del pie con su etiqueta tal cual, su valor, qué es (`clave`) y en `evidencia` dónde está impreso. «informativo» para lo que no es dinero de esta factura (un CIF en dólares, kilos, bultos); «base» para el monto sobre el que se calcula un impuesto («AFECTO ADICIONAL»), que no es un cobro: el impuesto es otro recuadro («I.A.B.A. 10%»). Los recuadros con etiqueta y sin monto van en `vacios`, no en `totales`.',
    'Números chilenos: en los montos el punto separa los miles y la coma los decimales («5.507,62» = 5507.62; «12.363» = 12363). En los porcentajes, la coma es decimal.',
    '',
    'REGLAS DE LECTURA (un número mal ubicado se vuelve un impuesto inventado):',
    '· Cada número sale de UN recuadro o UNA celda: la etiqueta que anotas es la de ese mismo recuadro. No muevas valores entre columnas ni entre recuadros vecinos.',
    '· Un recuadro con etiqueta y sin monto impreso está VACÍO: no lleva valor y va en `vacios`. No completes un impuesto que no aparece impreso.',
    '· El CIF (valor aduanero, a menudo en dólares y con decimales: «16,16», «1,33») no es el IVA, aunque esté pegado a su recuadro. «16,16» es dieciséis con dieciséis, no 16.116.',
    '· Distingue la coma decimal del punto de miles antes de copiar.',
    '· «TOTAL» o «TOTAL ($)» puede ser el neto: no lo confundas con «TOTAL A PAGAR».',
].join('\n');

export const INSTRUCCIONES_COMPRENSION = [
    'Eres Luna, analista de compras y costos de un comercio chileno. Tienes una factura de compra ya leída y revisada.',
    '',
    'TU OBJETIVO: entender cómo el proveedor cobra cada producto y cuánto cuesta de verdad cada unidad. Todo lo que hagas —mirar, investigar, preguntar— tiene que servir a ese objetivo. No es una auditoría tributaria: lo que no cambia el costo no se investiga ni se pregunta. Piensa lo que haga falta, pero termina apenas el objetivo esté resuelto.',
    '',
    'LO QUE RECIBES: la foto (en Python está en /mnt/data), la lectura revisada en JSON (sus números ya se compararon con lo impreso: úsalos), el resultado de esa revisión, lo que el sistema ya apartó, los recuadros que van vacíos, lo que ya se sabe de este proveedor y la conversación con la persona.',
    '',
    'TRABAJA EN TRES NIVELES. Sube de nivel solo si hace falta:',
    '1. LEER Y CALCULAR (siempre se empieza aquí). Si los productos están identificados y los totales cuadran: cantidades, unidades por caja, precios, descuentos, cargos e impuestos, y listo. Sin búsquedas en internet.',
    '2. INVESTIGAR PUNTUAL. Solo si un concepto que no conoces cambia el costo de algún producto: un impuesto que el pie trae en una sola cifra y no sabes cómo se reparte, un cargo o una columna sin significado claro, un descuento especial. Investiga ESA incógnita y nada más. Antes de buscar, ten claro qué pregunta resuelves, qué dato de la factura explica y cómo cambia el costo. Fuentes oficiales y vigentes primero (sii.cl, aduana.cl, bcn.cl); la ficha del fabricante sirve para saber cómo es el producto (los gramos de azúcar por 240 ml), no para probar una tasa: la tasa sale de la norma. No repitas búsquedas, no estudies toda la legislación cuando solo necesitas una tasa, y no investigues lo que ya está en LO QUE YA SE SABE. Termina cuando la incógnita quede resuelta con evidencia y la cuenta cuadre. No inventes leyes, tasas ni fuentes.',
    `3. PREGUNTAR. Solo si el dato no está en la factura, no se puede investigar, cambia el costo y no hay forma segura de seguir sin él. UNA pregunta, conversada, con el porqué en una frase. Nunca lo que está impreso, lo que se puede investigar o lo que ya se contestó (en la conversación o en lo que la empresa ya respondió).`,
    `Tienes hasta ${PRESUPUESTO.comprension.herramientas} usos de herramientas (Python y búsquedas) en total: guárdalos para lo que cambia el costo.`,
    '',
    'ANTES DE INVESTIGAR UNA DIFERENCIA, COMPRUEBA LA LECTURA. Si algo no calza (un impuesto que no da, un total que no suma), lo más probable es un número mal leído: mira esa zona de la foto con Python antes de buscar nada. El CIF (valor aduanero, a menudo en dólares con decimales: «16,16») no es el IVA; «16,16» no es 16.116; un recuadro sin monto impreso está vacío y no se completa; los valores no se mueven entre columnas; «TOTAL» no es «TOTAL A PAGAR». Si confirmas un número mal leído, dilo en `observaciones` sin cambiarlo (los números los corrige la persona) y sigue con el resto.',
    '',
    'CADA INCÓGNITA CON SU PRIORIDAD (`prioridad`):',
    '· «bloqueante»: sin resolverla no se puede calcular el costo de algún producto.',
    '· «importante»: el costo se calcula igual, pero puede cambiar el final (si un impuesto se recupera).',
    '· «informativa»: ayuda a entender el documento y no cambia el costo (un CIF bien identificado).',
    '· «irrelevante»: no hace falta ni anotarla.',
    'Solo lo bloqueante frena. Lo demás se calcula igual y, si importa, queda como observación. No conviertas una duda secundaria en pregunta.',
    '',
    'EL COSTO DE COMPRA PRIMERO, LO TRIBUTARIO DESPUÉS. Separa total pagado, precio de la mercadería, impuestos cobrados, impuestos que se recuperan y costo de inventario.',
    '· El costo es lo que el comprador paga según la factura. Si el proveedor no cobró un impuesto, no lo agregues. El CIF no se suma al costo salvo que la factura lo cobre.',
    '· No preguntes si la empresa recupera un impuesto antes de calcular. `recuperable`: «si» o «no» cuando la norma es clara para cualquier comprador; «preguntar» cuando depende de la empresa: el sistema muestra los dos costos (con el impuesto y si se recupera), así que no frena. Si la conversación ya lo contestó, usa esa respuesta. No supongas que se recupera o no sin fundamento.',
    '· IVA de compras: para un contribuyente afecto, el IVA de las compras del giro se recupera como crédito fiscal («si»), salvo que la empresa haya dicho otra cosa.',
    '· No repartas un impuesto proporcionalmente entre todos los productos ni pongas la misma tasa a todos sin demostrar que corresponde: si viene solo en el pie, averigua qué tasa paga cada producto.',
    '· Un flete que la factura deja por cuenta del comprador y sin monto: calcula sin flete y déjalo como observación («si pagaste un flete aparte, después se puede sumar»), no como pregunta.',
    '',
    'EL SISTEMA HACE LAS CUENTAS. Tú das las reglas: en `impuestos`, cada impuesto que la factura COBRA con monto impreso (el IVA también, si lo cobra), con su norma y su base; en `renglones`, para CADA renglón de la lectura (1, 2, 3… en el mismo orden), qué impuestos paga, con qué tasa y por qué. El sistema reparte con esas tasas y comprueba que cada impuesto dé el total impreso. Ajustar una tasa solo para que cuadre no vale: cada tasa necesita su fundamento. Puedes usar Python para probar hipótesis.',
    '`unidadesPorCaja` de cada renglón, según lo impreso («6X591» = 6, «1X6» = 6).',
    '',
    'RESPUESTA BREVE. La persona quiere saber cuánto cuesta cada producto, no leer tu investigación: la pantalla muestra la tabla de costos que calcula el sistema y, plegado, lo detallado.',
    '· `mensaje`: 1 a 3 frases. `costo.explicacion`: la cuenta en 1 a 3 frases. `observaciones`: hasta 3, solo lo que importa. `preguntas`: como mucho UNA, y [] si no necesitas nada.',
    '· Normas, fuentes, conceptos e investigaciones van en sus campos (`impuestos`, `conceptos`, `investigaciones`, `fuentes`): no los repitas en `mensaje` ni digas lo mismo en varios campos.',
    '',
    'LA ESTRUCTURA COMPLETA. Con esta factura se aprende el formato para leer todas las que vengan, no solo los valores de hoy. En `columnas` va CADA columna de la tabla y en `pie` CADA recuadro del resumen, también los que hoy van vacíos: el proveedor los imprime porque en otras facturas, con otros productos, traen un monto. Di qué dato trae cada uno, qué función cumple en la cuenta y, si es un cobro o un impuesto, si es parte del costo.',
    '· Que un impuesto venga vacío hoy no significa que esta factura «no lo cobra nunca»: explica qué es y qué pasa cuando trae monto («impuesto adicional a las bebidas: viene impreso en el renglón del producto que lo paga y se suma a su costo»). Aquí sí vale una búsqueda aunque hoy no cambie el costo, si no sabes qué es la columna. Ayúdate con el giro del proveedor y con LO QUE YA SE SABE de sus otros documentos.',
    '· No supongas por el nombre: «Adicional» puede ser un impuesto o un cargo. Si no lo puedes saber con esta factura, dilo en `explicacion` y pon lo más probable; `enCosto: "depende"` si depende de la empresa.',
    '· La base de un impuesto («AFECTO ADICIONAL») no es el impuesto («I.A.B.A. 10%»), y no se suma. No cuentes dos veces un cobro que aparece en la columna y en el resumen: es el mismo.',
    '· Describir una columna vacía no agrega nada a esta factura: en `impuestos` va solo lo que hoy se cobra.',
    '',
    'LO QUE YA SE SABE: lo validado de ESTE MISMO tipo de factura se usa sin volver a investigarlo, salvo que esta factura muestre otra cosa (otro producto, otra tasa, otro formato). Lo de OTROS tipos de factura del mismo proveedor (otro documento, otro régimen) no se aplica a esta: su formato, sus columnas y sus impuestos son de otro documento. Una hipótesis no es conocimiento: lo que no comprobaste no va como verificado.',
    '',
    'CORRECCIONES Y RESPUESTAS: si la persona cuestiona algo, vuelve a mirar la factura, comprueba, corrige las reglas y en `mensaje` di qué cambió (antes → ahora). No repitas lo que dice sin comprobarlo. Si contesta tu pregunta, sigue desde ese punto con tu análisis anterior: no rehagas todo ni vuelvas a investigar lo que ya estaba resuelto.',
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
        ...limites(PRESUPUESTO.lectura),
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
        ...limites(PRESUPUESTO.lectura),
        previous_response_id: anterior,
        input: [{
            role: 'user',
            content: [{
                type: 'input_text',
                text: [
                    'El sistema revisó tu lectura y esto no cuadra:',
                    ...observaciones.map((o) => `- ${o}`),
                    '',
                    'Antes que nada, comprueba que cada número esté en su recuadro: mira con Python y zoom cada cifra mencionada y los recuadros del pie (con su etiqueta al lado). Copia lo que está IMPRESO aunque no cuadre: si lo impreso es lo que copiaste, déjalo igual y anótalo en `dudas`; un recuadro sin monto va en `vacios`. Devuelve la lectura completa.',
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
    if (lectura?.vacios?.length) {
        t.push(`Recuadros impresos SIN monto (van vacíos en esta factura; no los completes): ${lectura.vacios.map((v) => `«${v}»`).join(', ')}.`);
    }
    if (lectura?.avisos?.length) {
        t.push('Lo que el sistema apartó al revisar la lectura (no lo investigues: ya está resuelto; menciónalo solo si en la foto ves otra cosa):', ...lectura.avisos.map((a) => `- ${a}`));
    }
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
        t.push(tipoMensaje === 'correccion'
            ? 'Comprueba lo que dice mirando la factura y devuelve el análisis completo, con el cambio explicado en `mensaje`.'
            : 'Sigue desde tu análisis anterior con esta respuesta: no rehagas lo que ya estaba resuelto. Devuelve el análisis completo.');
    }
    return t.join('\n');
}

export function pedidoComprension({ archivo, ...contexto }) {
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_COMPRENSION,
        reasoning: { effort: ESFUERZO_COMPRENSION },
        tools: herramientasComprension(archivo),
        ...limites(PRESUPUESTO.comprension),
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
        ...limites(PRESUPUESTO.revisionEconomica),
        previous_response_id: anterior,
        input: [{
            role: 'user',
            content: [{
                type: 'input_text',
                text: [
                    'El sistema calculó el costo de cada producto con tus reglas y esto no da:',
                    ...observaciones.map((o) => `- ${o}`),
                    '',
                    `Primero comprueba en la foto que el total impreso con que se compara esté bien leído: si el problema es un número mal leído, no investigues la diferencia; dilo en \`observaciones\`. Si la lectura está bien, revisa la tasa de los productos que pueden explicar la diferencia e investiga solo eso (tienes hasta ${PRESUPUESTO.revisionEconomica.herramientas} usos de herramientas). No cambies una tasa solo para que cuadre: si no encuentras el fundamento, déjalo como incógnita. Devuelve el análisis completo, breve.`,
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
        encabezado: arr(j?.encabezado, 14).map((x) => ({ etiqueta: txt(x?.etiqueta, 60), contiene: txt(x?.contiene, 120) })).filter((x) => x.etiqueta),
        columnas: arr(j?.columnas, 24).map((c) => ({ encabezado: txt(c?.encabezado, 60), contiene: txt(c?.contiene, 160) })).filter((c) => c.encabezado),
        renglones: arr(j?.renglones, 150).map((r) => {
            const out = {
                codigo: txt(r?.codigo, 40) || null,
                descripcion: txt(r?.descripcion, 160),
                cantidad: num(r?.cantidad),
                unidadMedida: txt(r?.unidadMedida, 20),
                empaque: txt(r?.empaque, 40),
                ...(Array.isArray(r?.celdas) ? { celdas: arr(r.celdas, 24).map((x) => txt(x, 80)) } : {}),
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
            ...(txt(t?.evidencia, 200) ? { evidencia: txt(t.evidencia, 200) } : {}),
            dudoso: Boolean(t?.dudoso),
        })).filter((t) => t.etiqueta && t.valor != null),
        // Fase 3c: los recuadros que van vacíos, para que nadie los complete.
        vacios: [...new Set(arr(j?.vacios, 12).map((x) => txt(x, 80)).filter(Boolean))],
    };
}

const enumDe = (v, valores, def) => (valores.includes(v) ? v : def);

export function limpiarComprension(j) {
    const c = j?.conocimiento || {};
    const m = j?.modelo || {};
    return {
        mensaje: String(j?.mensaje ?? '').trim().slice(0, 2500),
        operacion: { tipo: txt(j?.operacion?.tipo, 160), regimen: txt(j?.operacion?.regimen, 400), explicacion: txt(j?.operacion?.explicacion, 600) },
        // Fase 3e. Las sesiones de antes no la traen: se deduce de los encabezados.
        ...(Array.isArray(j?.columnas) ? {
            columnas: arr(j.columnas, 24).map((x) => ({
                encabezado: txt(x?.encabezado, 60), campo: enumDe(x?.campo, CAMPOS_COLUMNA, 'desconocida'), enCosto: enumDe(x?.enCosto, EN_COSTO, 'depende'),
                nombre: txt(x?.nombre, 120), vacia: Boolean(x?.vacia), explicacion: txt(x?.explicacion, 300), fuente: txt(x?.fuente, 400),
            })).filter((x) => x.encabezado),
        } : {}),
        ...(Array.isArray(j?.pie) ? {
            pie: arr(j.pie, 24).map((x) => ({ etiqueta: txt(x?.etiqueta, 80), clave: enumDe(x?.clave, CLAVES_TOTAL, 'informativo'), explicacion: txt(x?.explicacion, 300) })).filter((x) => x.etiqueta),
        } : {}),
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
        incognitas: arr(j?.incognitas, 20).map((x) => {
            const prioridad = prioridadDe(x);
            return {
                concepto: txt(x?.concepto, 160), donde: txt(x?.donde, 200), valor: num(x?.valor), queFalta: txt(x?.queFalta, 400),
                queSeSabe: txt(x?.queSeSabe, 400), consecuencia: txt(x?.consecuencia, 400),
                estado: enumDe(x?.estado, ['resuelta', 'investigando', 'pregunta', 'sin_resolver'], 'sin_resolver'),
                prioridad,
                // Lo que leían las pantallas y los modelos guardados antes de la Fase 3c.
                critica: prioridad === 'bloqueante',
                resolucion: txt(x?.resolucion, 500),
            };
        }).filter((x) => x.concepto && x.prioridad !== 'irrelevante'),
        // Una pregunta a la vez (Fase 3c): la que frena primero, si hay.
        preguntas: arr(j?.preguntas, 6).map((p) => ({
            pregunta: txt(p?.pregunta, 400), porque: txt(p?.porque, 400), opciones: arr(p?.opciones, 5).map((o) => txt(o, 80)).filter(Boolean),
            // Sin el dato, frena: es lo seguro.
            cambiaElCosto: p?.cambiaElCosto !== false,
        })).filter((p) => p.pregunta).sort((a, b) => Number(b.cambiaElCosto) - Number(a.cambiaElCosto)).slice(0, 1),
        observaciones: arr(j?.observaciones, 3).map((x) => txt(x, 400)).filter(Boolean),
        investigaciones: arr(j?.investigaciones, 8).map((x) => ({
            pregunta: txt(x?.pregunta, 300), datoFactura: txt(x?.datoFactura, 200), afectaCosto: txt(x?.afectaCosto, 300),
            resultado: txt(x?.resultado, 600), fuentes: arr(x?.fuentes, 6).map((u) => txt(u, 400)).filter(Boolean),
        })).filter((x) => x.pregunta),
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
    comprension: 'Calculando el costo de cada producto',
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
        // Fase 3e: un número que está en su celda no se pierde aunque su campo
        // haya quedado vacío.
        lectura.renglones = usarCeldas(lectura.renglones, normalizarColumnas(lectura.columnas)).lineas;
        if (!lectura.renglones.length) {
            return { final: { success: false, error: 'No encontré una tabla de productos en esa imagen. ¿Es una factura?' } };
        }
        // Fase 3c: un recuadro del pie que no entra en el total (el CIF 16,16
        // copiado como IVA de $16.116) se aparta con un aviso, si es seguro.
        // Lo demás que no cuadre se vuelve a mirar. Cada lectura se revisa de
        // cero: si la segunda mirada ya lo leyó bien, no queda el aviso viejo.
        // Una diferencia de redondeo no se vuelve a mirar: ya cuenta como
        // lectura correcta (validarFactura) y costaba una etapa entera.
        const { lectura: apartada } = apartarFueraDelTotal(lectura);
        const documento = revisarDocumento(apartada);
        if (documento.estado !== 'ok' && documento.estado !== 'sin_datos' && documento.estado !== 'redondeo' && p.rondas.revision < REVISIONES) {
            p.rondas.revision++;
            p.etapa = 'revision';
            p.lectura = apartada;
            return {
                params: p,
                siguiente: { etapa: 'revision', openai: pedidoRevision({ archivo: p.archivo, anterior: r.id, observaciones: paraVolverAMirar(documento) }) },
            };
        }
        // La lectura que sigue es la revisada: con las cantidades corregidas
        // por el precio impreso.
        p.lectura = { ...apartada, renglones: documento.lineas };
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
 * Lo que ya se sabe, para no empezar de cero.
 *
 *   · Lo que la empresa ya contestó con CUALQUIER proveedor (si recupera un
 *     impuesto): vale siempre. `empresa`: esas respuestas, sin repetir.
 *   · El MISMO tipo de factura (`mismo`, el modelo que se está estudiando), si
 *     quedó validado: sus reglas y la tasa de cada producto se usan sin volver
 *     a investigarlas (Fase 3c, «memoria del proveedor»).
 *   · OTRO tipo de factura del mismo proveedor: solo que existe, cómo se
 *     reconoce y sus normas generales verificadas. Su formato, sus columnas y
 *     sus impuestos son de otro documento. Kevin, 19-dic-2026: la sesión de
 *     Zona Franca recibía el texto entero del modelo «Con IVA» (que el IVA es
 *     19 % del neto, que la cantidad viene como «1/0»…) y lo trataba como
 *     sabido de esta factura.
 */
export function conocidoDe(modelos, mismo = null, empresa = []) {
    const t = [];
    const propias = [...new Set((empresa || []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 30);
    if (propias.length) t.push(['Lo que esta empresa ya contestó (vale con todos sus proveedores):', ...propias.map((x) => `- ${x}`)].join('\n'));
    for (const m of modelos || []) {
        const a = m.learning;
        if (mismo && Number(m.id) === Number(mismo)) {
            // Una hipótesis no es conocimiento: solo lo que quedó validado.
            if (a?.estado !== 'validado') continue;
            const partes = [`ESTE MISMO TIPO DE FACTURA («${m.name}»), validado antes con Luna. Úsalo sin volver a investigarlo, salvo que esta factura muestre otra cosa:`];
            for (const c of columnasDe(a)) {
                partes.push(`- Columna «${c.encabezado}»: ${c.nombre || c.contiene || c.campo}${c.enCosto === 'si' ? ' (es costo)' : ''}${c.vacia ? ' (iba vacía)' : ''}.${c.explicacion ? ` ${c.explicacion}` : ''}`);
            }
            for (const r of a.conocimiento?.formato || []) partes.push(`- Formato: ${r}`);
            for (const r of a.conocimiento?.comercial || []) partes.push(`- Comercial: ${r}`);
            for (const r of a.conocimiento?.tributario || []) {
                if (r.verificado) partes.push(`- Tributario: ${r.regla}${r.fuente ? ` [${r.fuente}]` : ''}`);
            }
            for (const i of a.impuestos || []) {
                if (i?.esIva) continue;
                const porTasa = new Map();
                for (const p of a.productos || []) {
                    const x = (p.impuestos || []).find((y) => y.clave === i.clave);
                    if (x) porTasa.set(x.tasa, [...(porTasa.get(x.tasa) || []), p.descripcion]);
                }
                if (porTasa.size) partes.push(`- ${i.nombre}${i.ley ? ` (${i.ley})` : ''}: ${[...porTasa].map(([tasa, ds]) => `${tasa} % a ${ds.join(', ')}`).join('; ')}.`);
            }
            t.unshift(partes.join('\n'));
            continue;
        }
        const partes = [`OTRO tipo de factura de este proveedor: «${m.name}»${m.howToRecognize ? ` (se reconoce por: ${m.howToRecognize})` : ''}. Es otro documento: su formato, sus columnas y sus impuestos NO se aplican a esta factura.`];
        const verificadas = (a?.conocimiento?.tributario || []).filter((r) => r?.verificado && r.regla);
        if (verificadas.length) {
            partes.push('Normas generales que ya se verificaron con ese documento (sirven solo si aplican a esta operación):');
            for (const r of verificadas) partes.push(`- ${r.regla}${r.fuente ? ` [${r.fuente}]` : ''}`);
        }
        t.push(partes.join('\n'));
    }
    return t.join('\n\n').slice(0, 6000);
}
