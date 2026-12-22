// Facturas Fase 3a (migración 0052): Luna comprende la factura de ejemplo.
//
// Kevin, 18-dic-2026: con la factura de Zona Franca de Embotelladora Iquique la
// lectura «cuadraba» y el costo estaba mal: faltaba repartir el impuesto
// adicional de $12.363 (18 % a las bebidas con azúcar, 10 % a las demás).
// Prueba, con los números de sus dos facturas reales:
//   1) el motor: costo por producto con cada parte, las dos validaciones por
//      separado (lo leído contra lo impreso; el costo bien armado), una lectura
//      mal hecha, tasas equivocadas, un impuesto sin explicar, kilos;
//   2) lo que se le pide a la IA: esquemas estrictos, Python para mirar la
//      foto, búsqueda solo al comprender, privacidad;
//   3) las etapas: segunda mirada, revisión económica, el resultado;
//   4) en el servidor: la foto como archivo (y borrada al terminar), una etapa
//      tras otra, los créditos de una sola foto, nadie ve la sesión de otro;
//   5) el modelo con lo aprendido: validado se usa, en revisión no; sin la 0052.
// Con un OpenAI de mentira: no gasta nada. Bases locales armadas con las
// migraciones; no toca ninguna real.
//
//   node scripts/optim/test-facturas-fase3a.mjs

import { createClient } from '@libsql/client';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    revisarDocumento, paraVolverAMirar, calcularCostos, reglasDe, revisarEconomia, validarFactura, porQueCuesta, textoParaLeer,
} from '../../src/lib/costoFactura.js';
import {
    ESQUEMA_LECTURA_COMPLETA, ESQUEMA_COMPRENSION, INSTRUCCIONES_LECTURA_COMPLETA, INSTRUCCIONES_COMPRENSION,
    pedidoLecturaCompleta, pedidoRevision, pedidoComprension, avanzar, limpiarLectura, limpiarComprension, conocidoDe,
    ESFUERZO_LECTURA_COMPLETA, ESFUERZO_COMPRENSION,
} from '../../api/_lib/aprendizajeFactura.js';
import { modelosFacturaActions, modelosParaLeer, limpiarAprendizaje } from '../../api/_lib/modelosFactura.js';
import { costoDe, CONTENEDOR_USD } from '../../api/_lib/aiGuards.js';
import { usoDe } from '../../api/_lib/lectorFactura.js';
import { encargar, estadoDelTrabajo, armarPedido } from '../../api/ai/factura-pedido.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const json = (x) => JSON.stringify(x);
const cerca = (a, b, tol = 0.01) => Math.abs(Number(a) - Number(b)) <= tol;

// ── Las facturas reales (solo datos del proveedor) ──────────────────────────

// Factura N° 9181274 de Zona Franca (Embotelladora Iquique, 17-dic-2026), tal
// como la leyó la IA con Python el 18-dic, y la tasa del impuesto adicional a
// bebidas analcohólicas de cada producto (art. 42 a del DL 825).
const ZF = [
    ['INCA KOLA PET 2.5 1X6', 7822.03, 7822, 18], ['AQUARIUS LIMON 1600CC (1X6)', 6477.27, 6477, 10],
    ['COCA COLA ZERO 591CC (6PZASX 591)', 5909.09, 5909, 10], ['FANTA PET 591 FSUG (6X591)', 5507.62, 5508, 18],
    ['SPRITE PET 0.W. 1.5 LT (6 PZAS.X1.500 CC)', 9091.80, 9092, 10], ['FANTA PET 1500 FSUG (6X1500)', 8475.42, 8475, 18],
    ['INCA KOLA PET 1.5 LTS 6PZAS X 1500 CC', 8475.42, 8475, 18], ['FANTA PET 2500 FSUG (2500X6)', 7530.08, 7530, 18],
    ['COCA COLA ZERO PET 3 LT.(6 PZAS.X3.000 CC.)', 12727.27, 12727, 10], ['FANTA PET 3000 FSUG (6X3000)', 11864.40, 11864, 18],
];
const LECTURA_ZF = {
    documento: { tipo: 'FACTURA', numero: '9181274', emisor: 'EMBOTELLADORA IQUIQUE S.A.', rutEmisor: '96.517.310-2', operacion: 'Venta en Zona Franca', leyendas: [] },
    columnas: [{ encabezado: 'CIF TOTAL', contiene: 'valor aduanero en dólares' }],
    renglones: ZF.map(([d, p, n]) => ({
        codigo: null, descripcion: d, cantidad: 1, sueltas: null, precioLista: p, descuentoPct: null, neto: n, flete: null,
        ivaMonto: null, adicional: null, unidadMedida: 'SET', empaque: '', otros: [], dudas: [], costo: n, totalLinea: n,
    })),
    totales: [
        { etiqueta: 'TOTAL ($)', clave: 'neto', valor: 83879 },
        { etiqueta: 'IMPUESTOS ADICIONALES', clave: 'adicional', valor: 12363 },
        { etiqueta: 'TOTAL A PAGAR ($)', clave: 'total', valor: 96242 },
        { etiqueta: 'TOTAL CIF', clave: 'informativo', valor: 16.16 },
    ],
};
const IABA = { clave: 'iaba', nombre: 'Impuesto adicional a bebidas analcohólicas', ley: 'Art. 42 a) DL 825', esIva: false, porRenglonImpreso: false, base: 'neto', etiquetaTotal: 'IMPUESTOS ADICIONALES', tasas: [], recuperable: 'no', porQueRecuperable: '', verificado: true };
const comprensionZF = ({ recuperable = 'no', tasas = ZF.map((z) => z[3]), impuestos = null } = {}) => ({
    mensaje: 'Listo.', operacion: { tipo: 'Zona Franca', regimen: '', explicacion: '' }, conceptos: [],
    impuestos: impuestos ?? [{ ...IABA, recuperable }],
    renglones: ZF.map((z, i) => ({ renglon: i + 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: tasas[i] != null ? [{ clave: 'iaba', tasa: tasas[i], motivo: tasas[i] === 18 ? 'más de 15 g de azúcar por 240 ml' : 'sin azúcar' }] : [] })),
    costo: { incluyeFlete: true, explicacion: '' }, incognitas: [], preguntas: [],
    modelo: { nombre: 'Zona franca', comoReconocerla: 'CIF TOTAL', cantidadEn: 'cajas', formatoCantidad: 'numero', ivaModo: 'exenta', preciosConIva: false, noCargar: '', notas: '' },
    conocimiento: { formato: ['CIF TOTAL es informativo'], comercial: [], tributario: [{ regla: 'IABA 18 % con más de 15 g de azúcar por 240 ml', fuente: 'https://www.sii.cl/', verificado: true }], empresa: [] },
    fuentes: [],
});
// Lo que tiene que dar: neto + impuesto ÷ 6.
const POR_UNIDAD_ZF = [1538.33, 1187.5, 1083.33, 1083.17, 1666.83, 1666.83, 1666.83, 1480.83, 2333.33, 2333.33];

// Factura N° 2387963 con IVA (Embotelladora Iquique): el costo es neto + flete.
const R = (codigo, descripcion, cantidad, precioLista, descuentoPct, neto, flete, ivaMonto) => ({
    codigo, descripcion, cantidad, sueltas: 0, precioLista, descuentoPct, neto, flete, ivaMonto, adicional: null,
    unidadMedida: 'CJ', empaque: 'X06', otros: [], dudas: [], costo: neto / cantidad, totalLinea: neto,
});
const COCA = [
    R('4643', 'POWERADE FROZEN BLAST X06 PET 850 CC', 1, 3785, 26.64, 2777, 1257, 766),
    R('4645', 'POWERADE ROJO X06 PET 850 CC', 1, 3785, 26.64, 2777, 1257, 766),
    R('4649', 'POWERADE FROZEN BLAST X06 PET 1.100 CC', 1, 6216, 17.11, 5152, 1347, 1235),
    R('4651', 'POWERADE ROJO X06 PET 1.100 CC', 1, 6216, 17.11, 5152, 1347, 1235),
    R('2503', 'BENEDICTINO SIN GAS X06 PET 1500 CC', 2, 4348, 24.37, 6577, 1388, 1513),
    R('2504', 'BENEDICTINO CON GAS X06 PET 1500 CC', 2, 4348, 24.37, 6577, 1388, 1513),
    R('2598', 'BENEDICTINO SIN GAS X6 PET 2500 CC', 1, 4097, 5, 3892, 945, 919),
    R('7223', 'NECTAR DURAZNO X06 TETRA 200CC', 1, 1456, null, 1456, 225, 319),
];
const LECTURA_COCA = {
    documento: { tipo: 'FACTURA ELECTRÓNICA', numero: '2387963', emisor: 'EMBOTELLADORA IQUIQUE S.A.', operacion: 'Venta afecta', leyendas: [] },
    columnas: [], renglones: COCA,
    totales: [
        { etiqueta: 'TOTAL LISTA', clave: 'lista', valor: 42947 }, { etiqueta: 'TOTAL DESCUENTOS', clave: 'descuentos', valor: 8587 },
        { etiqueta: 'TOTAL FLETES', clave: 'fletes', valor: 9154 }, { etiqueta: 'NETO', clave: 'neto', valor: 43514 },
        { etiqueta: 'I.V.A. 19%', clave: 'iva', valor: 8268 }, { etiqueta: 'TOTAL', clave: 'total', valor: 51782 },
    ],
};
const IVA = { clave: 'iva', nombre: 'IVA', ley: 'DL 825', esIva: true, porRenglonImpreso: true, base: 'neto_flete', etiquetaTotal: 'I.V.A. 19%', tasas: [{ tasa: 19, aplicaA: 'todo', fuente: '' }], recuperable: 'si', porQueRecuperable: 'crédito fiscal', verificado: true };
const comprensionCoca = (recuperable = 'si') => ({
    ...comprensionZF(), impuestos: [{ ...IVA, recuperable }],
    renglones: COCA.map((_, i) => ({ renglon: i + 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'iva', tasa: 19, motivo: 'afecto' }] })),
});
const POR_BOTELLA = [672.33, 672.33, 1083.17, 1083.17, 663.75, 663.75, 806.17, 280.17];

// ── 1. El motor ─────────────────────────────────────────────────────────────
console.log('1. El motor del costo y las dos validaciones');
{
    const v = validarFactura({ lectura: LECTURA_ZF, comprension: comprensionZF() });
    check('Zona Franca: la lectura coincide con lo impreso', v.documento.estado === 'ok', json(v.documento.controles));
    check('…el impuesto repartido con 18 % y 10 % da los $12.363 impresos', v.economia.impuestos[0]?.ok && v.economia.impuestos[0].repartido === 12363, json(v.economia.impuestos));
    check('…cada peso de la factura queda en un producto ($96.242)', v.economia.explicado?.ok && v.economia.explicado.explicado === 96242, json(v.economia.explicado));
    check('…comprendida y validada', v.validado && v.economia.estado === 'ok', json(v.economia.pendientes));
    check('…costo por unidad = (neto + impuesto) ÷ 6', v.calculo.filas.every((f, i) => cerca(f.costoUnidad, POR_UNIDAD_ZF[i])), json(v.calculo.filas.map((f) => f.costoUnidad)));
    check('…Inca Kola 2,5 L: $7.822 + 18 % ($1.408) = $9.230', v.calculo.filas[0].impuestos[0].monto === 1408 && v.calculo.filas[0].costo === 9230);
    check('…el costo de inventario de la factura es $96.242 (el impuesto no se recupera)', v.calculo.totales.costo === 96242, v.calculo.totales.costo);
    const f = v.calculo.filas[0];
    check('…la cuenta paso a paso dice la tasa y por qué', f.pasos.some((p) => p.includes('18 %') && p.includes('azúcar')), json(f.pasos));
    check('…y la frase «cuesta esto porque…»', /cuesta \$9\.230.*porque el proveedor cobra \$7\.822.*18 %/.test(porQueCuesta(f)), porQueCuesta(f));
    check('el CIF (informativo) no se suma a nada', !v.calculo.filas.some((x) => x.cargos.length));

    const diez = validarFactura({ lectura: LECTURA_ZF, comprension: comprensionZF({ tasas: ZF.map(() => 10) }) });
    check('todo al 10 %: no da y queda en revisión (faltan $3.974)', !diez.validado && diez.economia.impuestos[0].diferencia === 3974, json(diez.economia.impuestos));
    const uno = ZF.map((z, i) => (i === 3 ? 10 : z[3]));
    const malUno = validarFactura({ lectura: LECTURA_ZF, comprension: comprensionZF({ tasas: uno }) });
    check('un solo producto con la tasa equivocada también se nota', !malUno.economia.impuestos[0].ok, json(malUno.economia.impuestos));
    const sinRegla = validarFactura({ lectura: LECTURA_ZF, comprension: comprensionZF({ impuestos: [] }) });
    check('sin explicar el impuesto: no se omite, se avisa', sinRegla.economia.pendientes.some((p) => p.tipo === 'sin_explicar' && p.texto.includes('12.363')), json(sinRegla.economia.pendientes));
    check('…y faltan $12.363 en los productos', sinRegla.economia.pendientes.some((p) => p.tipo === 'total'));
    const preguntar = validarFactura({ lectura: LECTURA_ZF, comprension: comprensionZF({ recuperable: 'preguntar' }) });
    // Fase 3c (Kevin, 19-dic-2026): «no preguntar si se recupera antes de calcular».
    check('si no se sabe si se recupera: no frena (Fase 3c), queda como observación', preguntar.economia.estado === 'ok' && preguntar.validado
        && preguntar.economia.observaciones.some((o) => o.prioridad === 'importante'), json(preguntar.economia));
    check('…el costo de inventario no lo suma todavía', preguntar.calculo.totales.costo === 83879 && preguntar.calculo.totales.pendientes === 12363);
    check('…y el costo de compra sí: lo que se pagó', preguntar.calculo.totales.costoCompra === 96242, preguntar.calculo.totales.costoCompra);
    // Medido el 18-dic: la IA puso un «concepto» por producto y un aviso por cada uno.
    const porProducto = { ...comprensionZF(), conceptos: ZF.map((z) => ({ nombre: `Costo — ${z[0]}`, valor: z[2], naturaleza: 'precio', esCosto: 'depende' })) };
    check('un «concepto» por producto no llena de avisos', validarFactura({ lectura: LECTURA_ZF, comprension: porProducto }).validado);
    const cargos = { ...comprensionZF(), conceptos: [{ nombre: 'Cargo logístico', valor: 500, naturaleza: 'cargo', esCosto: 'depende' }, { nombre: 'Envases', valor: 300, naturaleza: 'cargo', esCosto: 'depende' }] };
    const cv = validarFactura({ lectura: LECTURA_ZF, comprension: cargos });
    check('…los cargos que dependen de la empresa: un solo aviso con los dos', cv.economia.pendientes.filter((p) => p.tipo === 'concepto').length === 1 && cv.economia.estado === 'necesita_usuario');
    const opcional = { ...comprensionZF(), preguntas: [{ pregunta: '¿La leyenda «sin fines comerciales» viene siempre?', porque: '', opciones: [], cambiaElCosto: false }] };
    check('una pregunta que no cambia el costo no frena la validación', validarFactura({ lectura: LECTURA_ZF, comprension: opcional }).validado);
    const frena = { ...comprensionZF(), preguntas: [{ pregunta: '¿Recuperas el IABA?', porque: '', opciones: [], cambiaElCosto: true }] };
    check('…una que sí lo cambia, frena y pide a la persona', validarFactura({ lectura: LECTURA_ZF, comprension: frena }).economia.estado === 'necesita_usuario');
    check('…y sin el dato, frena (lo seguro)', limpiarComprension({ ...comprensionZF(), preguntas: [{ pregunta: '¿?' }] }).preguntas[0].cambiaElCosto === true);
    const recup = validarFactura({ lectura: LECTURA_ZF, comprension: comprensionZF({ recuperable: 'si' }) });
    check('si se recupera: el costo es el neto y el impuesto queda como crédito', recup.calculo.totales.costo === 83879 && recup.calculo.totales.recuperables === 12363 && recup.validado);

    // Como la leyó la IA con Python: 5.507 y 9.091 donde dice 5.508 y 9.092.
    const mal = { ...LECTURA_ZF, renglones: LECTURA_ZF.renglones.map((r, i) => (i === 3 ? { ...r, precioLista: 5507.02, neto: 5507 } : i === 4 ? { ...r, precioLista: 9091.81, neto: 9091 } : r)) };
    const rev = revisarDocumento(mal);
    check('mal leída: el renglón que no da con su precio (9.091,81 → 9.092)', rev.renglones.some((p) => p.renglon === 5 && p.esperado === 9092 && p.leido === 9091), json(rev.renglones));
    check('…y la suma que no da con el pie (faltan $2)', rev.controles.some((c) => c.clave === 'neto' && c.diferencia === 2 && !c.ok), json(rev.controles));
    check('…queda con diferencias, no «cuadra»', rev.estado === 'diferencias');
    const obs = paraVolverAMirar(rev);
    check('…lo que la IA tiene que volver a mirar, en palabras', obs.length === 2 && obs[0].includes('9.092') && obs[1].includes('83.877'), json(obs));
    const malTotal = validarFactura({ lectura: mal, comprension: comprensionZF() });
    check('…aunque el impuesto esté bien, no queda validada', !malTotal.validado);

    // Factura con IVA: el costo es neto + flete, el IVA se recupera.
    const c = validarFactura({ lectura: LECTURA_COCA, comprension: comprensionCoca() });
    check('Con IVA: la lectura coincide con lo impreso', c.documento.estado === 'ok' || c.documento.estado === 'redondeo', json(c.documento.controles));
    check('…costo por botella igual al de ChatGPT', c.calculo.filas.every((x, i) => cerca(x.costoUnidad, POR_BOTELLA[i])), json(c.calculo.filas.map((x) => x.costoUnidad)));
    check('…el IVA impreso se reparte por renglón y da el del pie (±redondeo)', c.economia.impuestos[0].ok && c.economia.impuestos[0].metodo === 'impreso', json(c.economia.impuestos));
    check('…el IVA no es costo', c.calculo.totales.costo === 43514 && c.calculo.totales.recuperables === 8266);
    check('…validada', c.validado, json(c.economia.pendientes));
    check('…el descuento se ve en la cuenta', c.calculo.filas[0].descuento === 1008 && c.calculo.filas[0].pasos.some((p) => p.includes('26,64 %')), json(c.calculo.filas[0].pasos));

    // Carnes y pollo: por kilo (datos de prueba, sin factura real todavía).
    const carne = {
        renglones: [
            { descripcion: 'POSTA ROSADA KG', cantidad: 12.35, precioLista: 6990, neto: 86327, ivaMonto: 16402, dudas: [] },
            { descripcion: 'POLLO ENTERO KG', cantidad: 20.29, precioLista: 3451, neto: 70021, ivaMonto: 13304, dudas: [] },
        ],
        totales: [{ etiqueta: 'NETO', clave: 'neto', valor: 156348 }, { etiqueta: 'IVA', clave: 'iva', valor: 29706 }, { etiqueta: 'TOTAL', clave: 'total', valor: 186054 }],
    };
    const ck = validarFactura({
        lectura: carne,
        comprension: {
            impuestos: [{ ...IVA, base: 'neto', etiquetaTotal: 'IVA' }],
            renglones: [1, 2].map((k) => ({ renglon: k, unidadMedida: 'kg', unidadesPorCaja: null, impuestos: [{ clave: 'iva', tasa: 19, motivo: '' }] })),
            costo: { incluyeFlete: true }, conceptos: [], incognitas: [], preguntas: [],
        },
    });
    check('por kilo: el precio por kilo con decimales cuadra (12,35 kg × 6.990)', ck.documento.estado === 'ok' || ck.documento.estado === 'redondeo', json([ck.documento.renglones, ck.documento.controles]));
    check('…el costo sale por kilo', cerca(ck.calculo.filas[0].costoUnidad, 6990.04) && ck.calculo.filas[0].medida === 'kg', json(ck.calculo.filas[0]));
    check('…y la cuenta lo dice en kilos', ck.calculo.filas[1].pasos.some((p) => p.includes('por kg')), json(ck.calculo.filas[1].pasos));

    const texto = textoParaLeer(limpiarAprendizaje({ lectura: LECTURA_ZF, comprension: comprensionZF() }));
    check('lo aprendido, en texto para el lector: tasa por producto y si es costo', texto.includes('18 % a INCA KOLA PET 2.5 1X6') && texto.includes('Es costo.'), texto);
}

// ── 2. Lo que se le pide a la IA ────────────────────────────────────────────
console.log('2. Lo que se le pide a la IA');
{
    const estricto = (s, ruta = '') => {
        if (s?.type === 'object') {
            const props = Object.keys(s.properties || {});
            if (s.additionalProperties !== false) return `${ruta}: additionalProperties`;
            const falta = props.find((p) => !s.required?.includes(p));
            if (falta) return `${ruta}.${falta} no es obligatoria`;
            for (const p of props) { const e = estricto(s.properties[p], `${ruta}.${p}`); if (e) return e; }
        }
        if (s?.items) return estricto(s.items, `${ruta}[]`);
        return null;
    };
    check('el esquema de la lectura completa es estricto', estricto(ESQUEMA_LECTURA_COMPLETA) === null, estricto(ESQUEMA_LECTURA_COMPLETA));
    check('el de la comprensión es estricto', estricto(ESQUEMA_COMPRENSION) === null, estricto(ESQUEMA_COMPRENSION));
    const l = pedidoLecturaCompleta({ archivo: 'file-1', proveedor: 'Coca Cola' });
    check('leer: con Python y la foto en el contenedor', l.tools.length === 1 && l.tools[0].type === 'code_interpreter' && json(l.tools[0].container.file_ids) === '["file-1"]');
    check('…la foto por su archivo, en detalle alto', l.input[0].content.some((c) => c.type === 'input_image' && c.file_id === 'file-1' && c.detail === 'high'));
    check('…piensa con tiempo', l.reasoning.effort === ESFUERZO_LECTURA_COMPLETA && ESFUERZO_LECTURA_COMPLETA === 'high');
    check('…sin búsqueda en internet (solo lee)', !l.tools.some((t) => t.type === 'web_search'));
    const rv = pedidoRevision({ archivo: 'file-1', anterior: 'resp_9', observaciones: ['Renglón 5: …'] });
    check('la segunda mirada sigue la misma conversación', rv.previous_response_id === 'resp_9' && rv.input[0].content[0].text.includes('Renglón 5'));
    const c = pedidoComprension({ archivo: 'file-1', proveedor: 'Coca Cola', lectura: LECTURA_ZF, documento: revisarDocumento(LECTURA_ZF), historial: [{ de: 'persona', texto: 'hola' }], mensaje: 'No estás considerando el CIF', tipoMensaje: 'correccion' });
    check('comprender: con búsqueda en internet y Python', c.tools.some((t) => t.type === 'web_search') && c.tools.some((t) => t.type === 'code_interpreter'));
    check('…el máximo de tiempo para pensar', c.reasoning.effort === ESFUERZO_COMPRENSION && ESFUERZO_COMPRENSION === 'xhigh');
    check('…recibe la lectura revisada, la conversación y la corrección', c.input[0].content[0].text.includes('LECTURA REVISADA') && c.input[0].content[0].text.includes('Persona: hola') && c.input[0].content[0].text.includes('CUESTIONA TU INTERPRETACIÓN'));
    for (const [n, t] of [['lectura', INSTRUCCIONES_LECTURA_COMPLETA], ['comprensión', INSTRUCCIONES_COMPRENSION]]) {
        check(`${n}: nunca copia ni busca datos del cliente`, t.includes('PRIVACIDAD') && t.includes('CLIENTE'));
    }
    check('lectura: nunca ajustar un número para que cuadre', INSTRUCCIONES_LECTURA_COMPLETA.includes('Nunca ajustes'));
    check('comprensión: no repartir proporcional ni la misma tasa sin demostrarlo', INSTRUCCIONES_COMPRENSION.includes('proporcionalmente') && INSTRUCCIONES_COMPRENSION.includes('misma tasa'));
    check('comprensión: no inventar leyes, tasas ni fuentes; fuentes oficiales', INSTRUCCIONES_COMPRENSION.includes('No inventes leyes') && INSTRUCCIONES_COMPRENSION.includes('sii.cl'));
    check('comprensión: el CIF no es un costo más', INSTRUCCIONES_COMPRENSION.includes('CIF'));
    check('comprensión: un impuesto que el proveedor no cobró no se agrega al costo', INSTRUCCIONES_COMPRENSION.includes('no cobró un impuesto'));
    check('comprensión: «empresa» es solo lo general (se usa con todos los proveedores)', INSTRUCCIONES_COMPRENSION.includes('EN GENERAL'));
    check('Python se cobra aparte: US$ 0,03 por contenedor', CONTENEDOR_USD === 0.03 && cerca(costoDe({ contenedores: 2 }), 0.06, 1e-9));
    check('…y se cuentan de la respuesta', usoDe({ output: [{ type: 'code_interpreter_call', container_id: 'c1' }, { type: 'code_interpreter_call', container_id: 'c1' }] }).contenedores === 1);
}

// ── 3. Las etapas ───────────────────────────────────────────────────────────
console.log('3. Las etapas');
const lecturaIA = (renglones = LECTURA_ZF.renglones, totales = LECTURA_ZF.totales) => JSON.stringify({
    orientacion: 'girada 90°: la enderecé', documento: { ...LECTURA_ZF.documento, fecha: '2026-12-17', giroEmisor: '', moneda: 'CLP', pais: 'Chile', leyendas: [] },
    columnas: LECTURA_ZF.columnas, renglones, totales: totales.map((t) => ({ ...t, dudoso: false })),
});
const MAL_IA = LECTURA_ZF.renglones.map((r, i) => (i === 4 ? { ...r, precioLista: 9091.81, neto: 9091 } : r));
{
    const p0 = { etapa: 'lectura', archivo: 'file-1', proveedor: { id: 1, name: 'Coca Cola' }, historial: [] };
    const a = avanzar(p0, { id: 'resp_1', output_text: lecturaIA(MAL_IA) });
    check('lectura con una cifra que no da → vuelve a mirar', a.siguiente?.etapa === 'revision' && a.siguiente.openai.previous_response_id === 'resp_1', json(a.siguiente?.etapa));
    check('…le dice qué cifra', a.siguiente.openai.input[0].content[0].text.includes('9.092'));
    const b = avanzar(a.params, { id: 'resp_2', output_text: lecturaIA(MAL_IA) });
    check('si sigue sin dar, una sola vez: pasa a comprender igual', b.siguiente?.etapa === 'comprension', json(b.siguiente?.etapa));
    check('…y a la comprensión le cuenta lo que no cuadra', b.siguiente.openai.input[0].content[0].text.includes('Lo que sigue sin cuadrar'));
    const bien = avanzar(p0, { id: 'resp_1', output_text: lecturaIA() });
    check('lectura que coincide → directo a comprender', bien.siguiente?.etapa === 'comprension');
    const c1 = avanzar(bien.params, { id: 'resp_3', output_text: JSON.stringify(comprensionZF({ tasas: ZF.map(() => 10) })) });
    check('reparto que no da → revisión económica, en la misma conversación', c1.siguiente?.etapa === 'revision_economica' && c1.siguiente.openai.previous_response_id === 'resp_3');
    check('…le dice cuánto no da', c1.siguiente.openai.input[0].content[0].text.includes('3.974'));
    const c2 = avanzar(c1.params, { id: 'resp_4', output_text: JSON.stringify(comprensionZF()) });
    check('con las tasas bien: termina, validada', c2.final?.success && c2.final.aprendizaje.validado && c2.final.aprendizaje.economia === 'ok', json(c2.final?.aprendizaje?.economia));
    check('…con el mensaje de Luna en la conversación', c2.final.aprendizaje.historial.at(-1)?.de === 'luna');
    const c3 = avanzar(c1.params, { id: 'resp_4', output_text: JSON.stringify(comprensionZF({ tasas: ZF.map(() => 10) })) });
    check('si sigue sin dar: termina en revisión (no se ajusta solo)', c3.final?.success && !c3.final.aprendizaje.validado);
    const vacia = avanzar(p0, { id: 'r', output_text: lecturaIA([]) });
    check('sin renglones: lo dice', vacia.final && !vacia.final.success && /tabla de productos/.test(vacia.final.error));
    const rota = avanzar(p0, { id: 'r', output_text: '{no' });
    check('respuesta rota: lo dice', rota.final && !rota.final.success);
    const conv = avanzar({ ...bien.params, mensaje: 'Sí, mi empresa no lo recupera', tipoMensaje: 'respuesta', historial: [{ de: 'luna', texto: '¿Lo recuperas?' }] }, { id: 'r5', output_text: JSON.stringify(comprensionZF()) });
    check('conversar: queda la pregunta, la respuesta y lo nuevo de Luna', json(conv.final.aprendizaje.historial.map((h) => h.de)) === '["luna","persona","luna"]');
    const limpia = limpiarComprension({ ...comprensionZF(), renglones: [{ renglon: 1, unidadMedida: 'caja', unidadesPorCaja: 6, impuestos: [{ clave: 'IABA', tasa: 180, motivo: '' }] }] });
    check('una tasa imposible (180 %) no pasa', limpia.renglones[0].impuestos.length === 0);
    const ll = limpiarLectura(JSON.parse(lecturaIA()));
    check('la lectura deja costo y total para el lector de siempre', ll.renglones[0].totalLinea === 7822 && ll.renglones[0].costo === 7822);
    const sabe = conocidoDe([{ id: 1, name: 'Con IVA', learning: { conocimiento: { tributario: [{ regla: 'IVA 19 %', verificado: true }], empresa: [], comercial: [] } } }], null, ['Recupera el IVA', 'Recupera el IVA']);
    check('lo que ya se sabe: otros modelos y lo que la empresa contestó, sin repetir', sabe.includes('Recupera el IVA') && sabe.split('Recupera el IVA').length === 2 && sabe.includes('IVA 19 %'), sabe);
}

// ── 4. En el servidor ───────────────────────────────────────────────────────
console.log('4. En el servidor');
async function base(hasta = '9999') {
    const dir = mkdtempSync(join(tmpdir(), 'fase3a-'));
    const db = createClient({ url: `file:${join(dir, 't.db').split(String.fromCharCode(92)).join('/')}` });
    // Base descartable: sin esperar al disco en cada sentencia (diez veces más rápido).
    await db.execute('PRAGMA synchronous=OFF');
    for (const f of readdirSync('migrations').filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < hasta).sort()) {
        for (const s of readFileSync(join('migrations', f), 'utf8').replace(/--[^\n]*/g, '').split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
            try { await db.execute(s); } catch (e) { if (!/duplicate column|already exists/i.test(e.message)) throw e; }
        }
    }
    await db.execute("INSERT INTO companies (id, name) VALUES ('acme','Acme')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (1,'k','x','Kevin','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (1,'acme','owner')");
    await db.execute("INSERT INTO users (id, username, password, name, role, company_id) VALUES (2,'c','x','Cajera','user','acme')");
    await db.execute("INSERT INTO user_companies VALUES (2,'acme','owner')");
    return db;
}
const KEVIN = { uid: 1, username: 'Kevin' };
const OTRA = { uid: 2, username: 'Cajera' };
async function proveedor(db, nombre) {
    const r = await db.execute({ sql: "INSERT INTO suppliers (name, company_id, status) VALUES (?, 'acme', 'active') RETURNING id", args: [nombre] });
    return { id: Number(r.rows[0].id), name: nombre };
}
function openaiDeMentira() {
    const respuestas = new Map();
    const llamadas = { create: [], files: [], borrados: [] };
    return {
        llamadas, respuestas,
        files: {
            create: async (p) => { llamadas.files.push(p); return { id: `file-${llamadas.files.length}` }; },
            delete: async (id) => { llamadas.borrados.push(id); },
        },
        responses: {
            create: async (p) => {
                llamadas.create.push(p);
                const id = `resp_${llamadas.create.length}`;
                respuestas.set(id, { id, status: 'queued', output: [], usage: null });
                return { id, status: 'queued' };
            },
            retrieve: async (id) => ({ ...respuestas.get(id) }),
            cancel: async () => {},
        },
        terminar(id, texto, output = []) {
            respuestas.set(id, { id, status: 'completed', output_text: texto, output, usage: { input_tokens: 5000, output_tokens: 2000, input_tokens_details: { cached_tokens: 0 } } });
        },
    };
}
const FOTO = 'data:image/jpeg;base64,' + Buffer.from('foto de prueba').toString('base64');
{
    const db = await base();
    const coca = await proveedor(db, 'Coca Cola');
    const ai = openaiDeMentira();
    const pedido = await armarPedido(db, 'acme', 'aprender', { imagen: FOTO, prov: coca, sesion: {} });
    const e = await encargar(db, KEVIN, 'acme', 'aprender', coca.id, pedido, ai);
    check('aprender: se encarga y dice la etapa', e.success && e.pendiente && e.etapa === 'lectura', json(e));
    check('…la foto se subió como archivo', ai.llamadas.files.length === 1 && ai.llamadas.files[0].purpose === 'user_data');
    check('…y el pedido usa ese archivo con Python', ai.llamadas.create[0].tools[0].container.file_ids[0] === 'file-1' && ai.llamadas.create[0].background === true);
    const job = (await db.execute({ sql: 'SELECT params FROM ai_invoice_jobs WHERE id = ?', args: [e.trabajo] })).rows[0];
    check('…la foto no se guarda en la base, solo el archivo', !job.params.includes('base64') && JSON.parse(job.params).archivo === 'file-1');

    let s = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('mientras lee: pendiente, en la etapa de lectura', s.pendiente && s.etapa === 'lectura');
    check('otra persona no ve la sesión', !(await estadoDelTrabajo(db, OTRA, 'acme', e.trabajo, ai)).success);
    ai.terminar('resp_1', lecturaIA(MAL_IA));
    s = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('terminó la lectura con una cifra mal: sigue con la segunda mirada', s.pendiente && s.etapa === 'revision' && ai.llamadas.create.length === 2, json(s));
    s = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('…una consulta que llega tarde no repite la etapa', s.pendiente && ai.llamadas.create.length === 2);
    ai.terminar('resp_2', lecturaIA());
    s = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('…con la cifra bien, a comprender', s.etapa === 'comprension' && ai.llamadas.create.length === 3);
    check('…comprender sí busca en internet', ai.llamadas.create[2].tools.some((t) => t.type === 'web_search'));
    ai.terminar('resp_3', JSON.stringify(comprensionZF()), [{ type: 'web_search_call', action: { query: 'sii impuesto adicional bebidas azúcar' } }]);
    s = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('termina: el aprendizaje validado', s.success && !s.pendiente && s.aprendizaje?.validado, json(s).slice(0, 300));
    check('…con lo que buscó', json(s.busquedas) === '["sii impuesto adicional bebidas azúcar"]');
    check('…y la foto se borró de OpenAI', json(ai.llamadas.borrados) === '["file-1"]');
    const otra = await estadoDelTrabajo(db, KEVIN, 'acme', e.trabajo, ai);
    check('preguntar de nuevo da lo mismo, sin volver a procesar', otra.aprendizaje?.validado && ai.llamadas.create.length === 3 && ai.llamadas.borrados.length === 1);
    const usos = (await db.execute("SELECT kind, credits FROM ai_usage WHERE company_id = 'acme' ORDER BY id")).rows.map((x) => `${x.kind}:${x.credits}`);
    check('cobra los créditos de UNA foto; las otras etapas solo anotan lo que costaron', json(usos) === json(['foto:3', 'sigue:0', 'sigue:0']), json(usos));

    // Conversar: parte de la comprensión, con la lectura y la conversación.
    const p2 = await armarPedido(db, 'acme', 'conversar', {
        imagen: FOTO, prov: coca,
        sesion: { lectura: s.aprendizaje.lectura, analisis: s.aprendizaje.comprension, historial: s.aprendizaje.historial, mensaje: 'Mi empresa no recupera ese impuesto', tipoMensaje: 'respuesta' },
    });
    const e2 = await encargar(db, KEVIN, 'acme', 'conversar', coca.id, p2, ai);
    check('conversar: empieza comprendiendo, con lo conversado', e2.etapa === 'comprension' && ai.llamadas.create[3].input[0].content[0].text.includes('LO QUE TE CONTESTA LA PERSONA'));
    ai.terminar('resp_4', JSON.stringify(comprensionZF()));
    const s2 = await estadoDelTrabajo(db, KEVIN, 'acme', e2.trabajo, ai);
    check('…termina con la respuesta en la conversación', s2.success && s2.aprendizaje.historial.some((h) => h.de === 'persona' && h.texto.includes('no recupera')));

    // Que falle la IA: error y la foto igual se borra.
    const p3 = await armarPedido(db, 'acme', 'aprender', { imagen: FOTO, prov: coca, sesion: {} });
    const e3 = await encargar(db, KEVIN, 'acme', 'aprender', coca.id, p3, ai);
    ai.respuestas.set('resp_5', { id: 'resp_5', status: 'failed', output: [], usage: null });
    const s3 = await estadoDelTrabajo(db, KEVIN, 'acme', e3.trabajo, ai);
    check('si la IA falla: error y la foto se borra', !s3.success && ai.llamadas.borrados.includes('file-3'), json([s3, ai.llamadas.borrados]));

    // ── 5. El modelo con lo aprendido ───────────────────────────────────────
    console.log('5. El modelo con lo aprendido');
    const sesion = { lectura: s.aprendizaje.lectura, comprension: s.aprendizaje.comprension, historial: s.aprendizaje.historial };
    const g = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { name: 'Zona franca', learning: sesion, active: true } });
    check('validado: se guarda y se usa al leer', g.success && !g.enRevision && g.modelo.active && g.modelo.learning?.estado === 'validado', json(g).slice(0, 300));
    check('…con la regla de cada producto', g.modelo.learning.productos[0].impuestos[0].tasa === 18 && g.modelo.learning.productos[1].impuestos[0].tasa === 10);
    check('…y el conocimiento en texto para el lector', g.modelo.knowledge.includes('18 % a INCA KOLA'), g.modelo.knowledge);
    check('…el lector lo recibe', (await modelosParaLeer(db, 'acme')).some((m) => m.name === 'Zona franca'));
    const malo = { ...sesion, comprension: comprensionZF({ tasas: ZF.map(() => 10) }) };
    const g2 = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { name: 'Otro', learning: malo, active: true } });
    check('sin validar: se guarda en revisión y NO se usa al leer', g2.success && g2.enRevision && !g2.modelo.active && g2.modelo.learning.estado === 'revision');
    check('…con lo que le falta', g2.modelo.learning.validacion.pendientes.some((t) => t.includes('3.974')));
    check('…el lector no lo recibe', !(await modelosParaLeer(db, 'acme')).some((m) => m.name === 'Otro'));
    const trucho = { ...malo, validado: true };
    const g3 = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { name: 'Trucho', learning: trucho, active: true } });
    check('la pantalla no puede decir «validado» por su cuenta: lo valida el servidor', g3.enRevision && !g3.modelo.active);
    const ed = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { ...g.modelo, notes: 'nota nueva', learning: undefined } });
    check('editar el texto no borra lo aprendido', ed.success && ed.modelo.learning?.estado === 'validado' && ed.modelo.notes === 'nota nueva');
    const empresa = { ...sesion, comprension: { ...comprensionZF(), conocimiento: { ...comprensionZF().conocimiento, empresa: ['La empresa no recupera el impuesto adicional de bebidas'] } } };
    await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { ...g.modelo, learning: empresa } });
    const otroProv = await proveedor(db, 'CCU');
    const p4 = await armarPedido(db, 'acme', 'aprender', { imagen: FOTO, prov: otroProv, sesion: {} });
    const { guardar } = p4.armar('file-x');
    check('lo que contestó la empresa vale para otro proveedor', guardar.conocido.includes('no recupera el impuesto adicional'), guardar.conocido);
}
{
    const db = await base('0052');
    const coca = await proveedor(db, 'Coca Cola');
    const sin = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { name: 'Con IVA' } });
    check('sin la 0052: un modelo sin aprendizaje se guarda igual', sin.success, json(sin));
    const con = await modelosFacturaActions.save(db, 'acme', KEVIN, { supplierId: coca.id, modelo: { name: 'ZF', learning: { lectura: LECTURA_ZF, comprension: comprensionZF() } } });
    check('…con aprendizaje, avisa que falta la migración', !con.success && /0052/.test(con.error), json(con));
    check('…y la lista sigue funcionando', (await modelosFacturaActions.list(db, 'acme', KEVIN, { supplierId: coca.id })).modelos.length === 1);
}

console.log(fallas ? `\n${fallas} FALLAS` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
