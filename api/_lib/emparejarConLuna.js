// Luna busca los productos que el catálogo no resolvió solo (Facturas Fase 3d).
//
// Kevin, 19-dic-2026, al cargar la factura 9181274 en Pedidos: «acá se centra
// en encontrar los productos y sacar bien el costo según lo aprendido en
// proveedor; si necesita información de un producto, que la busque en
// internet». La lectura y el costo ya salieron con el modelo aprendido; lo que
// falta es saber a qué producto del catálogo va cada renglón.
//
// Va después del emparejador del sistema (código y texto aprendidos, nombre
// igual, marca y tamaño, palabras), solo con los renglones que quedaron afuera
// y solo si hay candidatos que mirar. Sin la foto y sin volver a leer: un texto
// corto con cada renglón, lo que se sabe del producto, su costo por unidad y
// los productos de la marca en el catálogo. Puede buscar en internet una
// abreviatura o un código que no conoce (hasta 4 búsquedas).
//
// Lo que elige se valida: tiene que ser uno de los candidatos de ese renglón.
// Si está segura, el producto entra al pedido marcado «Luna» con su motivo; si
// no, el renglón queda afuera con su sugerencia primero, y la persona lo
// confirma con un toque (y ahí se aprende para la próxima factura).

import { MODELO } from './lectorFactura.js';

export const PRESUPUESTO_EMPAREJAR = { herramientas: 4, tokens: 16_000 };
export const ESFUERZO_EMPAREJAR = 'medium';
// Más renglones que estos no se le pasan: el resto queda para la persona.
export const TOPE_RENGLONES = 30;

export const ESQUEMA_EMPAREJAR = {
    type: 'object',
    properties: {
        productos: {
            type: 'array',
            description: 'Uno por cada renglón que se te pasó, con el mismo número de renglón',
            items: {
                type: 'object',
                properties: {
                    renglon: { type: 'integer', description: 'El número de renglón que se te pasó' },
                    productoId: { type: ['integer', 'null'], description: 'El id del candidato que es ese producto, o null si no es ninguno' },
                    seguro: { type: 'boolean', description: 'true solo si no queda duda razonable' },
                    motivo: { type: 'string', description: 'Por qué, en una frase de menos de 120 caracteres, para mostrársela a la persona' },
                },
                required: ['renglon', 'productoId', 'seguro', 'motivo'],
                additionalProperties: false,
            },
        },
    },
    required: ['productos'],
    additionalProperties: false,
};

export const INSTRUCCIONES_EMPAREJAR = [
    'Eres Luna, la asistente de POSVECI, un sistema de ventas para comercios chilenos.',
    'Se está cargando una factura de compra de un tipo que ya se estudió contigo: la lectura, las cantidades y el costo de cada renglón ya están hechos y revisados con lo aprendido. NO vuelvas a analizar la factura ni sus impuestos.',
    'Tu único trabajo es decir a qué producto del catálogo de la tienda corresponde cada renglón que el sistema no pudo emparejar solo.',
    '',
    'CÓMO DECIDIR',
    '- Elige SOLO entre los candidatos de ese renglón, por su id. Si ninguno es el producto, productoId null.',
    '- Tienen que coincidir la marca, el sabor o la variante (Zero, Light, Sin azúcar, Original) y el tamaño. «2.5» son 2,5 litros; «1600CC» es 1,6 litros; «6X591» es un pack de 6 de 591 cc.',
    '- Si el renglón trae una abreviatura o un código que no sabes qué significa (el envase, si es retornable o desechable, el tipo de azúcar), búscalo en internet. Tienes hasta 4 búsquedas: úsalas solo en lo que no sabes y cambia la elección.',
    '- El costo ayuda a desempatar entre dos parecidos: el costo guardado de un producto suele estar cerca del costo por unidad de esta factura. Solo no basta: manda lo que dice el renglón.',
    '- seguro: true solo si no queda duda razonable. Si dudas entre dos, elige el más probable con seguro: false; la persona lo confirma con un toque.',
    '- motivo: una frase corta, en español de Chile y de tú, que la persona entienda (máximo 120 caracteres). Ejemplo: «Mismo sabor y tamaño; su costo guardado es el más cercano al de esta factura».',
    '- Devuelve un renglón por cada uno que se te pasa, con su mismo número.',
    '',
    'PRIVACIDAD: en internet busca solo nombres de productos, marcas o abreviaturas. Nunca datos de la tienda, de sus clientes ni de la factura (RUT, montos, folios).',
].join('\n');

const pesos = (v) => '$' + new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 }).format(v);

/** Lo que se le manda a Luna: cada renglón con sus candidatos. */
export function textoEmparejar({ proveedor, renglones }) {
    const out = [`Proveedor: ${proveedor || 'sin nombre'}.`, '', 'Renglones que el catálogo no resolvió solo:'];
    for (const r of renglones) {
        out.push('', `Renglón ${r.renglon}: «${r.descripcion}»${r.codigo ? ` (código del proveedor ${r.codigo})` : ''}`);
        const u = Number(r.unidadesPorCaja) >= 2 ? Number(r.unidadesPorCaja) : null;
        if (u) out.push(`  Viene en packs o cajas de ${u}.`);
        if (Number(r.costoUnidad) > 0) out.push(`  Costo por unidad en esta factura: ${pesos(r.costoUnidad)}.`);
        if (r.sabido) out.push(`  Lo que se sabe del producto (de la factura de ejemplo): ${r.sabido}`);
        if (r.duda) out.push(`  Por qué el sistema no lo eligió solo: ${r.duda}.`);
        out.push('  Candidatos del catálogo:');
        for (const c of r.candidatos) {
            out.push(`    - id ${c.id}: ${c.name}${Number(c.cost) > 0 ? ` (costo guardado ${pesos(c.cost)})` : ''}`);
        }
    }
    return out.join('\n');
}

/** El pedido a OpenAI: solo texto, con búsqueda en internet y un tope de herramientas. */
export function pedidoEmparejar({ proveedor, renglones }) {
    return {
        model: MODELO,
        instructions: INSTRUCCIONES_EMPAREJAR,
        reasoning: { effort: ESFUERZO_EMPAREJAR },
        tools: [{ type: 'web_search' }],
        max_tool_calls: PRESUPUESTO_EMPAREJAR.herramientas,
        max_output_tokens: PRESUPUESTO_EMPAREJAR.tokens,
        input: [{ role: 'user', content: [{ type: 'input_text', text: textoEmparejar({ proveedor, renglones }) }] }],
        text: { format: { type: 'json_schema', name: 'emparejar', schema: ESQUEMA_EMPAREJAR, strict: true } },
    };
}

/**
 * Lo que eligió Luna, validado: renglón → { productId, seguro, motivo }. Solo
 * vale un id que esté entre los candidatos de ESE renglón (`renglones`: los que
 * se le pasaron, con `ids`). Lo que no se entiende, no cuenta.
 */
export function eleccionesDe(texto, renglones = []) {
    const out = new Map();
    let r;
    try { r = JSON.parse(texto); } catch { return out; }
    const validos = new Map((renglones || []).map((x) => [Number(x.renglon), new Set((x.ids || []).map(Number))]));
    for (const p of Array.isArray(r?.productos) ? r.productos : []) {
        const k = Number(p?.renglon);
        const id = Number(p?.productoId);
        if (!validos.has(k) || !Number.isInteger(id) || !validos.get(k).has(id) || out.has(k)) continue;
        out.set(k, { productId: id, seguro: p.seguro === true, motivo: String(p.motivo || '').trim().slice(0, 160) });
    }
    return out;
}
