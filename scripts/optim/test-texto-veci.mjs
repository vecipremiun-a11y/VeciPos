// Los informes de VECI se dibujan como cuadros (Kevin, 11-dic-2026: el informe del
// control de inventario salía como texto crudo con barras y guiones).
//
// Prueba el lector de src/lib/textoVeci.js con el informe real que devolvió VECI y
// con las formas raras que puede escribir el modelo. No toca bases ni OpenAI.
//
//   node scripts/optim/test-texto-veci.mjs

import { bloquesDeTexto, esNumero, signo } from '../../src/lib/textoVeci.js';

let fallas = 0;
const check = (l, ok, extra = '') => {
    console.log(`${ok ? '  OK  ' : ' FALLA'} ${l}${!ok && extra !== '' ? ' -> ' + extra : ''}`);
    if (!ok) fallas++;
};
const tipos = (b) => b.map((x) => x.tipo).join(',');

// ══ 1. El informe tal como lo escribió VECI ══
const informe = `# Informe de control de inventario

## Control: **General**
**Fecha:** 11 de diciembre de 2026 · **Hora:** 15:29
**Productos revisados:** 30

### Resumen

| Resultado | Productos | Valor |
|---|---:|---:|
| 🔴 Faltantes | 20 | **$562.861** |
| 🟢 Sobrantes | 8 | **$43.279** |
| ⚪ Cuadrados | 2 | **$0** |
| **Valor total del descuadre** | **30** | **$606.140** |

---

## 🔴 Productos faltantes

| Producto | Sistema | Contado | Diferencia | Pérdida al costo |
|---|---:|---:|---:|---:|
| Coca Cola 1Lt | 255 | 33 | **-222** | **-$184.926** |
| Coca Cola 2Lt | 195 | 26 | **-169** | **-$225.446** |
| Vital sin Gas 990cc | -4 | 7 | +11 | $9.394 |

Lo que haría:
- Revisar **Coca Cola 2Lt** primero.
- Contar de nuevo las bebidas de 1 litro.`;

const b = bloquesDeTexto(informe);
check('informe: títulos, párrafo, tabla, raya, título, tabla, párrafo y lista',
    tipos(b) === 'titulo,titulo,parrafo,titulo,tabla,raya,titulo,tabla,parrafo,lista', tipos(b));
check('títulos con su nivel', b[0].nivel === 1 && b[1].nivel === 2 && b[3].nivel === 3 && b[1].texto === 'Control: **General**');
check('las dos líneas de fecha y productos quedan juntas en un párrafo', b[2].texto.split('\n').length === 2);
const resumen = b[4];
check('resumen: encabezado y 4 filas (el separador no es una fila)',
    JSON.stringify(resumen.encabezado) === '["Resultado","Productos","Valor"]' && resumen.filas.length === 4, JSON.stringify(resumen));
check('resumen: el separador ---: alinea a la derecha', JSON.stringify(resumen.alinear) === '["izquierda","derecha","derecha"]', JSON.stringify(resumen.alinear));
check('la fila de total conserva la negrita', resumen.filas[3][0] === '**Valor total del descuadre**');
const faltantes = b[7];
check('faltantes: 5 columnas y 3 filas', faltantes.encabezado.length === 5 && faltantes.filas.length === 3);
check('lista con sus 2 puntos', b[9].items.length === 2 && b[9].items[0] === 'Revisar **Coca Cola 2Lt** primero.');

// ══ 2. Números y signos ══
check('montos y diferencias son números', ['$562.861', '**-$184.926**', '-222', '+11', '+$6.360', '12,5%', '0', '$0'].every(esNumero));
check('un nombre no es número', !esNumero('Coca Cola 1Lt') && !esNumero('🔴 Faltantes') && !esNumero(''));
check('signo: lo que falta y lo que sobra', signo('**-$184.926**') === 'menos' && signo('−5') === 'menos' && signo('+10') === 'mas' && signo('+$6.360') === 'mas');
check('signo: sin signo, nada', signo('$9.394') === null && signo('255') === null && signo('Faltante') === null);

// ══ 3. Lo que puede escribir mal el modelo ══
let r = bloquesDeTexto('| A | B |\n| 1 | 2 |\n| 3 | 4 |');
check('tabla sin fila de separación: sin encabezado, todo filas', r.length === 1 && r[0].encabezado === null && r[0].filas.length === 3, JSON.stringify(r));
check('sin separador, la primera fila cuenta como dato: la columna con «B» queda a la izquierda', r[0].alinear[1] === 'izquierda', JSON.stringify(r[0].alinear));
r = bloquesDeTexto('| Producto | Stock |\n|---|---|\n| Pan | 4 |\n| Leche | -2 |');
check('separador sin «:»: la columna de números se detecta y va a la derecha', JSON.stringify(r[0].alinear) === '["izquierda","derecha"]', JSON.stringify(r[0].alinear));
r = bloquesDeTexto('| Producto | Stock |\n|---|---|\n| Pan | 4 |\n| Leche |');
check('fila con menos celdas: no se rompe', r[0].filas[1].length === 1 && r[0].alinear.length === 2);
r = bloquesDeTexto('Una sola | barra suelta no es tabla');
check('una barra suelta en un párrafo no es tabla', tipos(r) === 'parrafo');
r = bloquesDeTexto('| sola línea |');
check('una sola línea entre barras no es tabla', tipos(r) === 'parrafo');
r = bloquesDeTexto('Vendiste **$1.200.000** hoy.\n\nEl mejor día fue el martes.');
check('respuesta corta de siempre: dos párrafos, igual que antes', tipos(r) === 'parrafo,parrafo' && r[0].texto === 'Vendiste **$1.200.000** hoy.');
r = bloquesDeTexto('Faltan -5 unidades\n-1 es poco');
check('un número negativo al empezar la línea no es viñeta', tipos(r) === 'parrafo');
r = bloquesDeTexto('<img src=x onerror=alert(1)>\n| <b>x</b> | 1 |\n|---|---|\n| y | 2 |');
check('el HTML queda como texto (lo escapa React al dibujar)', r[0].texto.startsWith('<img') && r[1].encabezado[0] === '<b>x</b>');
check('texto vacío o nulo: nada', bloquesDeTexto('').length === 0 && bloquesDeTexto(null).length === 0);
r = bloquesDeTexto('Línea\r\n\r\n## Título ##\r\n- a\r\n\r\n- b');
check('saltos de Windows, título con # al final y viñetas separadas por una línea en blanco', tipos(r) === 'parrafo,titulo,lista' && r[1].texto === 'Título' && r[2].items.length === 2, JSON.stringify(r));

console.log(fallas ? `\n${fallas} FALLA(S)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
