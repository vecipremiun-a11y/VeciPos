// Facturas Fase 3c: Luna razona con eficiencia y comprende la factura de verdad.
//
// Kevin, 19-dic-2026, con la factura 9181274 de Zona Franca de Embotelladora
// Iquique: el pie trae TOTAL CIF 16,16 pegado al recuadro «I.V.A. ($)», que va
// VACÍO. La lectura copió un IVA de $16.116 y Luna terminó investigando un IVA
// que no existía, con cinco preguntas y una diferencia de $179 que creó ella
// misma (16.116 − 15.937, el 19 % de 83.879). Y la sesión recibía como sabido
// el texto entero del OTRO modelo del proveedor («Con IVA»).
//
// Caso de regresión obligatorio, con los números tal cual los guardó la sesión
// real del 18-dic (sin datos del cliente). Prueba:
//   1) la lectura mal hecha: el sistema detecta el recuadro que no entra en el
//      total, lo aparta con un aviso y no le pide a nadie investigarlo;
//   2) la lectura bien hecha: cuadra, ILA repartido 12.363, 96.242 explicado;
//   3) que apartar no se equivoque: un IVA de verdad no se aparta;
//   4) costo de compra primero; «depende de tu empresa» no frena;
//   5) prioridades, una pregunta a la vez, respuesta breve;
//   6) presupuesto por etapa y reglas de lectura en lo que se le pide a la IA;
//   7) memoria: lo de otro tipo de factura no se mezcla, lo validado se reusa;
//   8) lo que se guarda en el modelo: los recuadros vacíos.
// Sin OpenAI ni bases: no gasta nada ni toca nada real.
//
//   node scripts/optim/test-facturas-fase3c.mjs

import {
    revisarDocumento, paraVolverAMirar, apartarFueraDelTotal, validarFactura, porQueCuesta, textoParaLeer, prioridadDe,
} from '../../src/lib/costoFactura.js';
import {
    avanzar, limpiarLectura, limpiarComprension, conocidoDe, pedidoLecturaCompleta, pedidoRevision, pedidoComprension,
    pedidoRevisionEconomica, INSTRUCCIONES_LECTURA_COMPLETA, INSTRUCCIONES_COMPRENSION, ESQUEMA_LECTURA_COMPLETA,
    ESQUEMA_COMPRENSION, PRESUPUESTO, ETAPAS,
} from '../../api/_lib/aprendizajeFactura.js';
import { limpiarAprendizaje } from '../../api/_lib/modelosFactura.js';
import { armarPedido } from '../../api/ai/factura-pedido.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const json = (x) => JSON.stringify(x);

// ── La factura 9181274, como la guardó la sesión real ───────────────────────
// [descripción, precio, neto, empaque, CIF, tasa ILA]
const ZF = [
    ['INCA KOLA PET 2.5 1X6', 7822, 7822, '1X6', 1.33, 18],
    ['AQUARIUS LIMON 1600CC (1X6)', 6477.27, 6477, '1X6', 0.67, 10],
    ['COCA COLA ZERO 591CC (6PZASX 591)', 5909.09, 5909, '6PZASX 591', 0.75, 10],
    ['FANTA PET 591 FSVG (6X591)', 5507.62, 5508, '6X591', 0.63, 18],
    ['SPRITE PET O.W. 1.5 LT (6 PZAS.X1.500 CC)', 9091.81, 9092, '6 PZAS.X1.500 CC', 1.52, 10],
    ['FANTA PET 1500 FSVG (6X1500)', 8475.42, 8475, '6X1500', 1.54, 18],
    ['INCA KOLA PET 1.5 LTS 6PZAS X 1500 CC', 8475.42, 8475, '6PZAS X 1500 CC', 0.56, 18],
    ['FANTA PET 2500 FSVG (2500X6)', 7530.08, 7530, '2500X6', 2.58, 18],
    ['COCA COLA ZERO PET 3 LT. (6 PZAS.X3.000 CC.)', 12727.27, 12727, '6 PZAS.X3.000 CC.', 3.49, 10],
    ['FANTA PET 3000 FSVG (6X3000)', 11864.4, 11864, '6X3000', 3.09, 18],
];
const renglonIA = ([descripcion, precio, neto, empaque, cif]) => ({
    codigo: null, descripcion, cantidad: 1, sueltas: null, precioLista: precio, descuentoPct: null, neto, flete: null, ivaMonto: null, adicional: null,
    unidadMedida: 'SET', empaque, otros: [{ columna: 'CIF TOTAL', valor: cif, texto: '' }], dudas: [],
});
const documentoIA = {
    tipo: 'FACTURA', numero: '9181274', fecha: '2026-12-17', emisor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: '96.517.310-2', giroEmisor: '',
    moneda: 'CLP', pais: 'Chile', operacion: 'Venta en Zona Franca', leyendas: ['MERCADERIAS ADQUIRIDAS SIN FINES COMERCIALES'],
};
const TOTAL_CIF = { etiqueta: 'TOTAL CIF', clave: 'informativo', valor: 16.16, evidencia: 'pie, a la izquierda del recuadro I.V.A. ($)', dudoso: false };
const NETO = { etiqueta: 'TOTAL ($)', clave: 'neto', valor: 83879, evidencia: 'pie, arriba a la derecha', dudoso: false };
const IVA_INVENTADO = { etiqueta: 'I.V.A. ($)', clave: 'iva', valor: 16116, evidencia: 'pie', dudoso: false };
const ADIC = { etiqueta: 'IMPUESTOS ADICIONALES / Impto.Adic.', clave: 'adicional', valor: 12363, evidencia: 'pie, recuadro de abajo', dudoso: false };
const TOTAL = { etiqueta: 'TOTAL A PAGAR ($)', clave: 'total', valor: 96242, evidencia: 'pie, abajo a la derecha', dudoso: false };

/** Lo que devolvió la IA el 18-dic: el CIF copiado también como IVA. */
const leidaMal = () => ({
    orientacion: 'girada 90°', documento: documentoIA, columnas: [], renglones: ZF.map(renglonIA),
    totales: [TOTAL_CIF, NETO, IVA_INVENTADO, ADIC, TOTAL], vacios: [],
});
/** Lo que está impreso: el IVA y el impuesto de la Ley 18.211, vacíos. */
const leidaBien = () => ({ ...leidaMal(), totales: [TOTAL_CIF, NETO, ADIC, TOTAL], vacios: ['I.V.A. ($)', 'IMPTO. LEY 18.211'] });

const ILA = {
    clave: 'iaba', nombre: 'Impuesto adicional a las bebidas analcohólicas', ley: 'Art. 42 letra a) del D.L. 825', esIva: false,
    porRenglonImpreso: false, base: 'neto', etiquetaTotal: 'IMPUESTOS ADICIONALES / Impto.Adic.', tasas: [{ tasa: 18, aplicaA: '', fuente: '' }, { tasa: 10, aplicaA: '', fuente: '' }],
    recuperable: 'no', porQueRecuperable: '', verificado: true,
};
/** La comprensión que dio Luna la primera vez (bien): sin IVA, ILA 18 % / 10 %. */
const comprensionIA = ({ recuperable = 'no', extra = {} } = {}) => ({
    mensaje: 'Factura de Zona Franca: no lleva IVA y el impuesto adicional de $12.363 se reparte con 18 % y 10 %.',
    observaciones: [], operacion: { tipo: 'Venta en Zona Franca', regimen: '', explicacion: '' }, conceptos: [],
    impuestos: [{ ...ILA, recuperable }],
    renglones: ZF.map((z, i) => ({ renglon: i + 1, unidadMedida: 'pack', unidadesPorCaja: 6, impuestos: [{ clave: 'iaba', tasa: z[5], motivo: '' }] })),
    costo: { incluyeFlete: false, explicacion: 'El valor del pack más su impuesto adicional, dividido por las 6 unidades.' },
    incognitas: [], preguntas: [], investigaciones: [], modelo: {}, conocimiento: { formato: [], comercial: [], tributario: [], empresa: [] }, fuentes: [],
    ...extra,
});
const respuesta = (obj, id = 'resp_1') => ({ id, output_text: JSON.stringify(obj) });

// ── 1) La lectura mal hecha ─────────────────────────────────────────────────
{
    console.log('\n1) La 9181274 leída como el 18-dic (CIF 16,16 copiado como IVA $16.116)');
    const lectura = limpiarLectura(leidaMal());
    const d = revisarDocumento(lectura);
    check('no cuadra el total: 83.879 + 16.116 + 12.363 ≠ 96.242', d.estado === 'diferencias' && d.controles.some((c) => c.clave === 'total' && c.diferencia === -16116), json(d.controles));
    check('el sistema encuentra el recuadro que sobra: «I.V.A. ($)»', d.sobrante?.etiqueta === 'I.V.A. ($)' && d.sobrante.valor === 16116, json(d.sobrante));
    check('…sin él, el total cuadra exacto con el neto y el impuesto adicional', d.sobrante?.quedan.map((q) => q.valor).join('+') === '83879+12363');
    check('…es seguro apartarlo (no es el 19 % de 83.879 = 15.937)', d.sobrante?.seguro === true);
    check('…y el vecino de donde salió es el TOTAL CIF 16,16', d.sobrante?.parecido?.etiqueta === 'TOTAL CIF' && d.sobrante.parecido.valor === 16.16, json(d.sobrante?.parecido));
    const obs = paraVolverAMirar(d).join(' ');
    check('lo que se pide volver a mirar es ESE recuadro, no investigar la diferencia', obs.includes('no entra en esa suma') && obs.includes('«I.V.A. ($)»') && obs.includes('vacios'), obs);
    check('…y avisa del vecino (TOTAL CIF)', obs.includes('TOTAL CIF'));

    const { lectura: apartada, aviso } = apartarFueraDelTotal(lectura);
    check('se aparta: el «I.V.A. ($)» pasa a informativo', apartada.totales.find((t) => t.etiqueta === 'I.V.A. ($)')?.clave === 'informativo');
    check('…con un aviso para la persona que explica por qué', aviso?.includes('16.116') && aviso.includes('96.242') && aviso.includes('TOTAL CIF'), aviso);
    check('…y la lectura ya coincide con lo impreso', revisarDocumento(apartada).estado === 'ok', revisarDocumento(apartada).estado);
    check('la lectura original no se toca', lectura.totales.find((t) => t.etiqueta === 'I.V.A. ($)')?.clave === 'iva');

    // Las etapas: no hay segunda mirada ni revisión económica.
    const tras = avanzar({ etapa: 'lectura', archivo: 'file_1', proveedor: { name: 'Embotelladora Iquique' } }, respuesta(leidaMal()));
    check('tras leer, va directo a comprender (sin segunda mirada)', tras.siguiente?.etapa === 'comprension', tras.siguiente?.etapa);
    check('…con la lectura apartada y el aviso', tras.params.lectura.avisos?.length === 1 && !tras.params.lectura.totales.some((t) => t.clave === 'iva'));
    const texto = tras.siguiente.openai.input[0].content[0].text;
    check('…y a Luna se le dice que eso ya está resuelto', texto.includes('apartó') && texto.includes('16.116'));

    const fin = avanzar(tras.params, respuesta(comprensionIA(), 'resp_2'));
    check('con la comprensión de Luna (sin IVA, ILA 18/10) termina: sin revisión económica', Boolean(fin.final?.success), json(fin.siguiente?.etapa));
    check('…queda comprendida y validada', fin.final?.aprendizaje?.validado === true, json(fin.final?.aprendizaje?.economia));
    const v = validarFactura({ lectura: fin.final.aprendizaje.lectura, comprension: fin.final.aprendizaje.comprension });
    check('…el ILA repartido da los 12.363 impresos', v.economia.impuestos[0]?.repartido === 12363 && v.economia.impuestos[0].ok, json(v.economia.impuestos));
    check('…no aparece ningún IVA ni la diferencia de $179', !v.economia.impuestos.some((i) => /iva/i.test(i.clave)) && !json(v.economia).includes('179'));
    check('…cada peso de los 96.242 queda en algún producto', v.economia.explicado?.ok && v.economia.explicado.explicado === 96242, json(v.economia.explicado));
    check('…Inca Kola 2,5 L: (7.822 + 1.408) ÷ 6 = $1.538,33 por unidad', v.calculo.filas[0].costoUnidadCompra === 1538.33, v.calculo.filas[0].costoUnidadCompra);
    check('…Coca Cola Zero 591: (5.909 + 591) ÷ 6 = $1.083,33 por unidad', v.calculo.filas[2].costoUnidadCompra === 1083.33, v.calculo.filas[2].costoUnidadCompra);
    check('…el CIF no se suma a ningún costo', v.calculo.totales.costo === 96242 && !v.calculo.filas.some((f) => f.cargos.length));

    // Lo que pasó el 18-dic, para que no vuelva: con el IVA inventado, la
    // validación económica le pedía a Luna explicarlo.
    const antes = validarFactura({ lectura, comprension: limpiarComprension(comprensionIA()) });
    check('(sin apartar, la validación B le habría pedido explicar el IVA: lo que pasó)', antes.economia.pendientes.some((p) => p.tipo === 'sin_explicar' && p.texto.includes('16.116')));
}

// ── 2) La lectura bien hecha ────────────────────────────────────────────────
{
    console.log('\n2) La 9181274 bien leída (IVA y Ley 18.211 vacíos)');
    const lectura = limpiarLectura(leidaBien());
    check('los recuadros vacíos se guardan como vacíos', json(lectura.vacios) === json(['I.V.A. ($)', 'IMPTO. LEY 18.211']));
    check('cada total guarda dónde estaba impreso', lectura.totales.every((t) => t.evidencia));
    const d = revisarDocumento(lectura);
    check('coincide con lo impreso, sin nada que apartar', d.estado === 'ok' && !d.sobrante, d.estado);
    const tras = avanzar({ etapa: 'lectura', archivo: 'file_1', proveedor: { name: 'Embotelladora Iquique' } }, respuesta(leidaBien()));
    const texto = tras.siguiente.openai.input[0].content[0].text;
    check('a Luna se le dice qué recuadros van vacíos', texto.includes('SIN monto') && texto.includes('«I.V.A. ($)»') && texto.includes('«IMPTO. LEY 18.211»'));
    check('…y no hay avisos de nada apartado', !tras.params.lectura.avisos?.length);
    const fin = avanzar(tras.params, respuesta(comprensionIA(), 'resp_2'));
    check('termina validada en dos etapas', fin.final?.aprendizaje?.validado === true);
}

// ── 3) Apartar no se equivoca ───────────────────────────────────────────────
{
    console.log('\n3) Cuándo NO se aparta');
    const conIva = (totales) => ({ renglones: [{ descripcion: 'PRODUCTO', cantidad: 1, precioLista: 43514, neto: 43514 }], totales });
    const ok = revisarDocumento(conIva([{ etiqueta: 'NETO (=)', clave: 'neto', valor: 43514 }, { etiqueta: 'I.V.A 19 %', clave: 'iva', valor: 8268 }, { etiqueta: 'TOTAL', clave: 'total', valor: 51782 }]));
    check('factura con IVA que cuadra (2387963): nada que apartar', ok.estado === 'ok' && !ok.sobrante);
    const totalComoNeto = revisarDocumento(conIva([{ etiqueta: 'NETO (=)', clave: 'neto', valor: 43514 }, { etiqueta: 'I.V.A 19 %', clave: 'iva', valor: 8268 }, { etiqueta: 'TOTAL', clave: 'total', valor: 43514 }]));
    check('el TOTAL copiado igual al neto: el IVA no se aparta (quedaría el neto solo)', totalComoNeto.sobrante && !totalComoNeto.sobrante.seguro);
    check('…y apartarFueraDelTotal no cambia nada', apartarFueraDelTotal(conIva([{ etiqueta: 'NETO (=)', clave: 'neto', valor: 43514 }, { etiqueta: 'I.V.A 19 %', clave: 'iva', valor: 8268 }, { etiqueta: 'TOTAL', clave: 'total', valor: 43514 }])).aviso === null);
    const ivaReal = limpiarLectura({ ...leidaMal(), totales: [NETO, { ...IVA_INVENTADO, valor: 15937 }, ADIC, TOTAL] });
    const r = revisarDocumento(ivaReal);
    check('un IVA que sí es el 19 % del neto no se aparta (lo mal leído sería el total)', r.sobrante && !r.sobrante.seguro, json(r.sobrante));
    const dos = revisarDocumento(limpiarLectura({ ...leidaMal(), totales: [NETO, { ...ADIC, valor: 5000 }, { ...ADIC, etiqueta: 'OTRO IMPUESTO', valor: 5000 }, { ...TOTAL, valor: 88879 }] }));
    check('dos recuadros que podrían sobrar: no se adivina cuál', !dos.sobrante, json(dos.sobrante));
    const mitad = avanzar({ etapa: 'lectura', archivo: 'f', proveedor: { name: 'X' } }, respuesta({ ...leidaMal(), renglones: ZF.map((z, i) => (i === 0 ? { ...renglonIA(z), neto: 7000 } : renglonIA(z))) }));
    check('con un renglón mal leído además, sí hay segunda mirada', mitad.siguiente?.etapa === 'revision');
    check('…y en ella ya no se menciona el IVA apartado', !mitad.siguiente.openai.input[0].content[0].text.includes('16.116'));
}

// ── 4) El costo de compra primero ───────────────────────────────────────────
{
    console.log('\n4) Costo de compra y tratamiento tributario por separado');
    const lectura = limpiarLectura(leidaBien());
    const v = validarFactura({ lectura, comprension: limpiarComprension(comprensionIA({ recuperable: 'preguntar' })) });
    check('«depende de tu empresa» no frena: queda validada', v.validado && v.economia.estado === 'ok', json(v.economia.pendientes));
    check('…queda como observación importante', v.economia.observaciones.some((o) => o.prioridad === 'importante' && o.texto.includes('Si lo recuperas')));
    const f = v.calculo.filas[0];
    check('costo de compra con lo que se pagó: $1.538,33 por unidad', f.costoUnidadCompra === 1538.33, f.costoUnidadCompra);
    check('…y si se recupera, $1.303,67 (el de inventario, sin cambios)', f.costoUnidad === 1303.67 && f.costo === 7822, f.costoUnidad);
    check('la cuenta escrita pone primero el costo de compra', f.pasos.some((p) => p.startsWith('Costo de compra')) && f.pasos.some((p) => p.startsWith('Si tu empresa recupera')));
    check('la frase también', porQueCuesta(f).includes('$9.230') && porQueCuesta(f).includes('Si tu empresa recupera'), porQueCuesta(f));
    const sinDuda = validarFactura({ lectura, comprension: limpiarComprension(comprensionIA()) }).calculo.filas[0];
    check('sin dudas, el costo de compra es el mismo de siempre', sinDuda.costoCompra === sinDuda.costo && sinDuda.costoUnidadCompra === sinDuda.costoUnidad);
}

// ── 5) Prioridades, una pregunta, respuesta breve ───────────────────────────
{
    console.log('\n5) Prioridades y una pregunta a la vez');
    const lectura = limpiarLectura(leidaBien());
    const con = (incognitas, preguntas = []) => validarFactura({ lectura, comprension: limpiarComprension(comprensionIA({ extra: { incognitas, preguntas } })) });
    const inc = (prioridad, estado = 'sin_resolver') => ({ concepto: `Algo ${prioridad}`, donde: '', valor: null, queFalta: 'falta', queSeSabe: '', consecuencia: '', estado, prioridad, resolucion: '' });
    check('una incógnita bloqueante frena', !con([inc('bloqueante')]).validado);
    check('una importante no frena: va a observaciones', con([inc('importante')]).validado && con([inc('importante')]).economia.observaciones.length === 1);
    check('una informativa no frena ni se muestra como observación', con([inc('informativa')]).validado && !con([inc('informativa')]).economia.observaciones.length);
    check('las irrelevantes ni se guardan', limpiarComprension(comprensionIA({ extra: { incognitas: [inc('irrelevante')] } })).incognitas.length === 0);
    check('una sesión vieja con «critica: true» sigue frenando', prioridadDe({ critica: true }) === 'bloqueante' && prioridadDe({ critica: false }) === 'informativa');
    const cinco = [
        { pregunta: '¿Pagaste flete aparte?', porque: '', opciones: [], cambiaElCosto: false },
        { pregunta: '¿Lo vendes a otros comercios?', porque: '', opciones: [], cambiaElCosto: false },
        { pregunta: '¿Cuánto se pagó?', porque: '', opciones: [], cambiaElCosto: true },
        { pregunta: '¿Zona Franca o resto de Chile?', porque: '', opciones: [], cambiaElCosto: true },
        { pregunta: '¿Para reventa?', porque: '', opciones: [], cambiaElCosto: true },
    ];
    const c = limpiarComprension(comprensionIA({ extra: { preguntas: cinco, observaciones: ['a', 'b', 'c', 'd'] } }));
    check('cinco preguntas → una sola, la que frena primero', c.preguntas.length === 1 && c.preguntas[0].pregunta === '¿Cuánto se pagó?', json(c.preguntas));
    check('hasta 3 observaciones', c.observaciones.length === 3);
    check('el esquema pide un mensaje de 1 a 3 frases', ESQUEMA_COMPRENSION.properties.mensaje.description.includes('1 a 3 frases'));
    check('…y a lo más UNA pregunta', ESQUEMA_COMPRENSION.properties.preguntas.description.includes('UNA'));
    check('…y cada incógnita con su prioridad', json(ESQUEMA_COMPRENSION.properties.incognitas.items.properties.prioridad.enum) === json(['bloqueante', 'importante', 'informativa', 'irrelevante']));
    check('…y lo investigado aparte (pregunta, dato, efecto, resultado)', ['pregunta', 'datoFactura', 'afectaCosto', 'resultado', 'fuentes'].every((k) => ESQUEMA_COMPRENSION.properties.investigaciones.items.required.includes(k)));
}

// ── 6) Lo que se le pide a la IA ────────────────────────────────────────────
{
    console.log('\n6) Presupuesto y reglas');
    const L = pedidoLecturaCompleta({ archivo: 'f', proveedor: 'X' });
    const R = pedidoRevision({ archivo: 'f', anterior: 'r', observaciones: ['x'] });
    const C = pedidoComprension({ archivo: 'f', proveedor: 'X', lectura: limpiarLectura(leidaBien()), documento: null, conocido: '', historial: [] });
    const E = pedidoRevisionEconomica({ archivo: 'f', anterior: 'r', observaciones: ['x'] });
    check('cada etapa con tope de herramientas y de tokens', [L, R, C, E].every((p) => p.max_tool_calls > 0 && p.max_output_tokens > 0), json([L, R, C, E].map((p) => [p.max_tool_calls, p.max_output_tokens])));
    check('la comprensión, con menos herramientas que las 25 que usó el 18-dic', C.max_tool_calls === PRESUPUESTO.comprension.herramientas && C.max_tool_calls < 25);
    check('la revisión económica, con menos todavía', E.max_tool_calls < C.max_tool_calls);
    check('a Luna se le dice cuánto puede usar', INSTRUCCIONES_COMPRENSION.includes(`hasta ${PRESUPUESTO.comprension.herramientas} usos`));
    const IL = INSTRUCCIONES_LECTURA_COMPLETA;
    check('lectura: el CIF no es el IVA y «16,16» no es 16.116', IL.includes('CIF') && IL.includes('no es el IVA') && IL.includes('no 16.116'));
    check('lectura: recuadro sin monto = vacío, no se completa', IL.includes('VACÍO') && IL.includes('No completes'));
    check('lectura: no mover valores entre columnas; TOTAL no es TOTAL A PAGAR', IL.includes('No muevas valores') && IL.includes('TOTAL A PAGAR'));
    check('el esquema de lectura pide la evidencia y los vacíos', ESQUEMA_LECTURA_COMPLETA.properties.totales.items.required.includes('evidencia') && ESQUEMA_LECTURA_COMPLETA.required.includes('vacios'));
    const IC = INSTRUCCIONES_COMPRENSION;
    check('comprensión: el objetivo es el costo por unidad', IC.includes('cuánto cuesta de verdad cada unidad'));
    check('comprensión: tres niveles (calcular, investigar puntual, preguntar)', IC.includes('LEER Y CALCULAR') && IC.includes('INVESTIGAR PUNTUAL') && IC.includes('3. PREGUNTAR'));
    check('comprensión: nivel 1 sin búsquedas', IC.includes('Sin búsquedas en internet'));
    check('comprensión: comprobar la lectura antes de investigar una diferencia', IC.includes('ANTES DE INVESTIGAR UNA DIFERENCIA, COMPRUEBA LA LECTURA'));
    check('comprensión: costo de compra antes que lo tributario', IC.includes('EL COSTO DE COMPRA PRIMERO') && IC.includes('No preguntes si la empresa recupera'));
    check('comprensión: flete sin monto = observación, no pregunta', IC.includes('no como pregunta'));
    check('comprensión: respuesta breve', IC.includes('RESPUESTA BREVE'));
    check('revisión económica: primero ver si el total está bien leído', E.input[0].content[0].text.includes('bien leído'));
    check('la etapa de comprender ya no dice «investigando»', !/Investigando/.test(ETAPAS.comprension));
}

// ── 7) Memoria del proveedor ────────────────────────────────────────────────
{
    console.log('\n7) Memoria: cada tipo de factura con lo suyo');
    // El modelo «Con IVA» real (sin learning: solo el texto de la Fase 2b).
    const conIva = {
        id: 1, name: 'Con IVA', howToRecognize: 'Título «FACTURA ELECTRONICA», columnas «Flete Total» e «I.V.A.»',
        knowledge: 'La cantidad viene como cajas/sueltas: «1/0». El IVA del pie es 19 % de ese neto, redondeado.',
    };
    const t = conocidoDe([conIva], null, []);
    check('el texto del otro modelo ya no se pasa como sabido', !t.includes('1/0') && !t.includes('19 %'), t);
    check('…solo que existe, cómo se reconoce y que no se aplica', t.includes('OTRO tipo de factura') && t.includes('«Con IVA»') && t.includes('NO se aplican'));
    const zfValidado = {
        id: 2, name: 'Zona franca',
        learning: {
            estado: 'validado', impuestos: [ILA],
            productos: [{ descripcion: 'INCA KOLA PET 2.5 1X6', impuestos: [{ clave: 'iaba', tasa: 18 }] }, { descripcion: 'AQUARIUS LIMON 1600CC (1X6)', impuestos: [{ clave: 'iaba', tasa: 10 }] }],
            conocimiento: { formato: ['El CIF va en dólares'], comercial: [], tributario: [{ regla: 'IABA 18 % sobre 15 g de azúcar por 240 ml', fuente: 'bcn.cl', verificado: true }, { regla: 'Hipótesis', verificado: false }], empresa: [] },
        },
    };
    const mismo = conocidoDe([conIva, zfValidado], 2, ['Recupera el IVA']);
    check('el mismo tipo validado va primero y se reusa sin investigar', mismo.indexOf('ESTE MISMO TIPO') < mismo.indexOf('OTRO tipo') && mismo.includes('sin volver a investigarlo'));
    check('…con la tasa de cada producto', mismo.includes('18 % a INCA KOLA PET 2.5 1X6') && mismo.includes('10 % a AQUARIUS LIMON 1600CC (1X6)'));
    check('…y sin las hipótesis (lo no verificado)', mismo.includes('IABA 18 %') && !mismo.includes('Hipótesis'));
    check('…y lo que la empresa ya contestó', mismo.includes('Recupera el IVA'));
    const enRevision = conocidoDe([{ ...zfValidado, learning: { ...zfValidado.learning, estado: 'revision' } }], 2, []);
    check('el mismo tipo en revisión no se usa como sabido', !enRevision.includes('ESTE MISMO TIPO'));
    const otroValidado = conocidoDe([zfValidado], 99, []);
    check('de otro tipo validado: solo sus normas generales verificadas', otroValidado.includes('IABA 18 %') && !otroValidado.includes('El CIF va en dólares') && !otroValidado.includes('INCA KOLA'));
}

// ── 8) Lo que se guarda, y seguir conversando ───────────────────────────────
{
    console.log('\n8) Lo que se guarda en el modelo');
    const tras = avanzar({ etapa: 'lectura', archivo: 'f', proveedor: { name: 'X' } }, respuesta(leidaMal()));
    const fin = avanzar(tras.params, respuesta(comprensionIA({ extra: { observaciones: ['Si pagaste flete aparte, se puede sumar.'] } }), 'r2'));
    const a = limpiarAprendizaje(fin.final.aprendizaje);
    check('el modelo queda validado', a.estado === 'validado', a.estado);
    check('el «I.V.A. ($)» apartado se guarda como recuadro vacío', a.pie.some((p) => p.etiqueta === 'I.V.A. ($)' && p.vacio && p.clave === 'iva'), json(a.pie));
    check('…y el lector de compras lo sabe', /«I\.V\.A\. \(\$\)» es el IVA \(totales\.iva\) \(iba vacío en la de ejemplo\)/.test(textoParaLeer(a)) && textoParaLeer(a).includes('nunca el valor del recuadro vecino'), textoParaLeer(a));
    check('las observaciones se guardan', a.observaciones.length === 1);
    const bien = limpiarAprendizaje(avanzar(avanzar({ etapa: 'lectura', archivo: 'f', proveedor: { name: 'X' } }, respuesta(leidaBien())).params, respuesta(comprensionIA(), 'r2')).final.aprendizaje);
    check('con la lectura bien hecha, los vacíos también', bien.pie.filter((p) => p.vacio).length === 2, json(bien.pie));

    // Una sesión guardada antes de la Fase 3c (con el IVA inventado) que sigue conversando.
    const turso = { execute: async () => { throw new Error('sin base en la prueba'); } };
    const viejo = limpiarLectura(leidaMal());
    const pedido = await armarPedido(turso, 'c', 'conversar', {
        imagen: 'data:image/jpeg;base64,AAAA', prov: { id: 24, name: 'Embotelladora Iquique' }, modelo: null,
        sesion: { lectura: viejo, analisis: null, mensaje: 'Sigue', tipoMensaje: 'respuesta', historial: [] },
    });
    const { guardar } = pedido.armar('file_1');
    check('una sesión vieja que sigue conversando ya no arrastra el IVA de $16.116', !guardar.lectura.totales.some((x) => x.clave === 'iva') && guardar.lectura.avisos?.length === 1);
}

console.log(`\n${fallas ? `${fallas} FALLAS` : 'todo OK'}`);
process.exit(fallas ? 1 : 0);
