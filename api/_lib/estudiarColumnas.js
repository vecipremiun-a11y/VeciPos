// Una columna que no estaba en el modelo (Facturas Fase 3e).
//
// Kevin, 21-dic-2026: si una factura nueva trae una columna que el modelo no
// conoce, hay que conservarla, saber qué función cumple y si es parte del costo,
// y sumarla al modelo; preguntar solo si de verdad no se puede saber.
//
// La mayoría se reconoce sin ayuda, por su encabezado y porque su suma da un
// total del resumen («Flete» = TOTAL FLETES). Las que no —«Cargo logístico», un
// encabezado abreviado— se le muestran a Luna: solo texto, sin volver a leer la
// foto, con los valores de cada producto y el resumen. Puede buscar en internet.
//
// Lo que diga se valida: tiene que ser una de las columnas que se le pasaron. Si
// no está segura de que sea costo, queda por confirmar: no se suma, se ve
// aparte y la persona lo contesta con un toque.

import { MODELO } from './lectorFactura.js';
import { CAMPOS_COLUMNA, EN_COSTO, celdasDe, numeroImpreso, columnasConDatos } from '../../src/lib/columnasFactura.js';

export const PRESUPUESTO_COLUMNAS = { herramientas: 4, tokens: 16_000 };

export const ESQUEMA_COLUMNAS_NUEVAS = {
    type: 'object',
    properties: {
        columnas: {
            type: 'array',
            description: 'Una por cada columna nueva que se te pasó',
            items: {
                type: 'object',
                properties: {
                    encabezado: { type: 'string', description: 'El encabezado, igual que se te pasó' },
                    campo: { type: 'string', enum: CAMPOS_COLUMNA, description: 'Qué dato trae. «adicional»: un impuesto distinto del IVA. «cargo»: un cobro aparte del precio (envases, logística). «informativo»: no entra en las cuentas. «desconocida» solo si no se puede saber' },
                    enCosto: { type: 'string', enum: EN_COSTO, description: '¿Es parte del costo del producto? «si», «no», o «depende» si no se puede afirmar' },
                    nombre: { type: 'string', description: 'El nombre completo de lo que trae («Cargo por logística»)' },
                    explicacion: { type: 'string', description: 'Qué función cumple y por qué es o no es costo, en una frase para la persona' },
                    fuente: { type: 'string', description: 'Dirección de la página, si la investigaste. "" si no' },
                },
                required: ['encabezado', 'campo', 'enCosto', 'nombre', 'explicacion', 'fuente'],
                additionalProperties: false,
            },
        },
    },
    required: ['columnas'],
    additionalProperties: false,
};

export const INSTRUCCIONES_COLUMNAS_NUEVAS = [
    'Eres Luna, la asistente de compras de POSVECI, un sistema para comercios chilenos.',
    'Se está cargando una factura de un proveedor cuyo formato ya se estudió. Esta trae una o más columnas que no estaban en el modelo. La lectura ya está hecha: no la repitas.',
    'Tu trabajo es decir, de cada columna NUEVA, qué dato trae, qué función cumple y si es parte del costo del producto.',
    '',
    '- Usa los números: prueba si la suma de la columna es algún recuadro del resumen, si es un porcentaje del neto, o si el neto ya la incluye. Un valor que ya está dentro del neto no se suma otra vez.',
    '- Un cobro del proveedor por traer o preparar la mercadería (flete, logística) es parte del costo. Un depósito que se devuelve (envases retornables) no. El IVA no: se recupera. Un impuesto adicional que no se sabe si la empresa recupera: «depende».',
    '- No supongas por el nombre: «Adicional» puede ser un impuesto o un cargo.',
    '- Si no sabes qué significa el encabezado, búscalo en internet (hasta 4 búsquedas). Solo el concepto, nunca montos, RUT ni nombres de la factura.',
    '- Si con esto no se puede afirmar que sea costo, `enCosto: "depende"`: la persona lo confirma. No inventes.',
    '- `explicacion`: una frase, en español de Chile y de tú.',
].join('\n');

/**
 * Las columnas nuevas que hay que estudiar: traen valores y ni su encabezado ni
 * los totales alcanzan para saber qué son. [] si no hay (lo normal).
 */
export function columnasPorEstudiar(leido) {
    const cols = leido?.columnasFactura || [];
    if (!cols.some((c) => c.nueva)) return [];
    const conDatos = columnasConDatos(leido.lineas, cols);
    const filas = leido.lineas.map((l) => celdasDe(l, cols));
    return cols.filter((c, k) => {
        if (!c.nueva || !conDatos[k]) return false;
        if (c.campo === 'desconocida' || c.campo === 'cargo') return true;
        if (!['adicional', 'flete'].includes(c.campo)) return false;
        const suma = filas.reduce((s, f) => s + (numeroImpreso(f[k]) || 0), 0);
        const total = (leido.pieFactura || []).filter((x) => x.clave === (c.campo === 'flete' ? 'fletes' : 'adicional')).reduce((s, x) => s + (x.valor || 0), 0);
        return !(total > 0 && Math.abs(total - suma) <= Math.max(1, filas.length));
    });
}

/** Lo que se le cuenta a Luna: la tabla con todas sus columnas y el resumen. */
export function textoColumnas({ proveedor, leido, nuevas }) {
    const cols = leido.columnasFactura;
    const filas = leido.lineas.slice(0, 30).map((l) => celdasDe(l, cols));
    return [
        `Proveedor: ${proveedor || 'sin nombre'}.`,
        `Columnas NUEVAS: ${nuevas.map((c) => `«${c.encabezado}»`).join(', ')}.`,
        '',
        'La tabla de la factura, con todas sus columnas:',
        cols.map((c) => c.encabezado).join(' | '),
        ...filas.map((f) => f.map((x) => x || '(vacía)').join(' | ')),
        '',
        'El resumen:',
        ...(leido.pieFactura || []).map((x) => `- ${x.etiqueta}: ${x.texto || '(vacío)'}`),
    ].join('\n');
}

export function pedidoColumnas(contexto) {
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_COLUMNAS_NUEVAS,
        reasoning: { effort: 'medium' },
        tools: [{ type: 'web_search' }],
        max_tool_calls: PRESUPUESTO_COLUMNAS.herramientas,
        max_output_tokens: PRESUPUESTO_COLUMNAS.tokens,
        input: [{ role: 'user', content: [{ type: 'input_text', text: textoColumnas(contexto) }] }],
        text: { format: { type: 'json_schema', name: 'columnas_nuevas', schema: ESQUEMA_COLUMNAS_NUEVAS, strict: true } },
    };
}

/** Lo que dijo Luna, validado: solo de las columnas que se le pasaron (`encabezados`). */
export function columnasEstudiadas(texto, encabezados = []) {
    let r;
    try { r = JSON.parse(texto); } catch { return []; }
    const limpio = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    return (Array.isArray(r?.columnas) ? r.columnas : [])
        .filter((c) => encabezados.includes(c?.encabezado) && CAMPOS_COLUMNA.includes(c.campo) && EN_COSTO.includes(c.enCosto))
        .map((c) => ({
            encabezado: c.encabezado, campo: c.campo, enCosto: c.campo === 'desconocida' ? 'depende' : c.enCosto,
            nombre: limpio(c.nombre, 120), explicacion: limpio(c.explicacion, 300), fuente: limpio(c.fuente, 400),
        }));
}
