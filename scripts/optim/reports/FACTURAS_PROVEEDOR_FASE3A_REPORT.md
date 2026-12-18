# Facturas por proveedor · Fase 3a — Luna comprende la factura

**Estado:** hecho el 18-dic-2026. Sale junto con la Fase 3b en la v4.3 (migración 0052). Ver `FACTURAS_PROVEEDOR_FASE3B_REPORT.md`: la 3b usa lo aprendido al cargar y arregla un error de esta fase (editar un modelo validado borraba lo aprendido).

## El problema

Kevin subió la factura N° 9181274 de Zona Franca de Embotelladora Iquique para crear un modelo. La pantalla mostró «La lectura cuadra con los totales», pero:

- **La foto estaba mal leída.** Estaba de lado y la factura es de impresora de puntos. La IA cambió renglones enteros y leyó mal los totales: neto 88.128 en vez de 83.879, total 100.681 en vez de 96.242. Después **acomodó los renglones para que sumaran ese total equivocado**: en dos intentos leyó renglones distintos y los dos sumaban justo 88.128.
- **El impuesto adicional no se repartió.** El pie trae $12.363 de impuesto adicional a las bebidas en una sola cifra. No se reparte parejo: paga 18 % la bebida con más de 15 g de azúcar por 240 ml (Inca Kola, Fanta) y 10 % las demás (Coca Cola Zero, Sprite, Aquarius). La regla de la Fase 2b («copia lo impreso, no inventes montos») le impedía a la IA repartirlo, y el sistema no conocía las tasas.
- **El «cuadra» comparaba a la IA consigo misma.** Si leía mal el total y ajustaba el resto, salía en verde igual.

Kevin pidió una reingeniería: que Luna analice, se cuestione, investigue, pregunte, compruebe y explique el costo de cada producto.

## Qué se midió antes de cambiar

Se leyó la factura de Zona Franca de cuatro formas. Solo se compararon los renglones y totales, con `scratchpad/fase3/sonda-vista.mjs`:

| Cómo mira la foto | Renglones bien | Totales | Tiempo |
|---|---|---|---|
| Foto tal cual (como en la Fase 2b) | 2 de 10 | mal | 132 s |
| Foto girada 90° | 1 de 10 | mal | 171 s |
| Foto girada 270° (derecha) | 8 de 10 | neto mal | 93 s |
| **Con Python: la IA la gira, recorta y agranda** | **10 de 10 descripciones**, 8 de 10 montos (2 a $1) | **exactos** | **70 s** |

Python (`code_interpreter`) es lo que hace ChatGPT cuando «piensa con imágenes». Las dos cifras a $1 de diferencia las detecta el motor (ver abajo).

## Qué cambió

### 1. La sesión de aprendizaje por etapas (`api/_lib/aprendizajeFactura.js`)

Subir una factura de ejemplo ya no completa un formulario: abre una sesión en segundo plano con cuatro etapas.

| Etapa | Qué hace | Herramientas |
|---|---|---|
| `lectura` | Lee el documento entero: identificación, columnas, todos los renglones (con las columnas que no tienen campo propio, como el CIF), cada total del pie y las leyendas. Anota las cifras que no distingue en `dudas`. | Python, razonamiento `high` |
| `revision` | Si una cifra no coincide con su propio precio o una suma no da con el pie, vuelve a mirar solo esas cifras con zoom. Una vez; si sigue sin dar, la ve la persona. | Python |
| `comprension` | Reconstruye el costo de cada producto: qué es cada concepto, qué impuesto paga cada producto y con qué tasa (con la norma y la característica del producto), si se recupera o es costo. Además arma la lista de incógnitas, las preguntas a la persona y el conocimiento separado por tipo. | Búsqueda web + Python, razonamiento `xhigh` |
| `revision_economica` | Si el reparto de un impuesto no da el total impreso, revisa la clasificación una vez. Ajustar una tasa solo para que cuadre no vale. | Búsqueda web + Python |

Después se **conversa con Luna** sobre la factura (modo `conversar`): le contestas lo que preguntó o la corriges con «Explícale más», y Luna vuelve a la etapa de comprensión. La pantalla muestra qué cambió en el costo de cada producto, antes y después.

La foto se sube a OpenAI como archivo para que Python la pueda abrir, y **se borra al terminar cada sesión** (también si falla). En la base solo queda el id del archivo, nunca la foto.

### 2. El motor de costos con dos validaciones (`src/lib/costoFactura.js`)

La IA da las reglas y el código hace todas las cuentas. Es puro: lo usan el servidor y la pantalla, que recalcula al instante si se corrige un número a mano.

- **El costo de cada renglón**, separado en partes: precio original, descuento, neto, cargos (flete), base, cada impuesto (impreso por renglón, o tasa del producto × base), recuperable o no, costo de inventario, unidades, costo por caja y por unidad (o por kilo, litro o metro).
- Cada renglón trae **la cuenta escrita paso a paso** y la frase «cuesta esto porque…».
- **Validación A · lectura contra lo impreso.** Cada renglón se compara con su propio precio (precio × cantidad − descuento = neto, con la tolerancia del redondeo al peso) y las sumas con el pie. Una suma puede ser exacta, de redondeo o un error.
- **Validación B · costo bien armado:**
  - cada impuesto repartido por producto da su total impreso (medio peso por producto afectado);
  - ningún impuesto ni cargo del pie queda sin explicar;
  - cada peso de la factura queda en algún producto, como costo o como crédito;
  - lo que depende de la empresa está contestado.
- Se muestran por separado. «Comprendido y validado» exige las dos.

### 3. El modelo guarda lo aprendido (migración 0052, `learning`)

Se guarda un JSON con:
- la operación;
- los conceptos;
- los impuestos, con sus tasas y fuentes;
- **la regla de cada producto** (por ejemplo, «INCA KOLA PET 2.5 1X6: IABA 18 %»);
- el conocimiento separado en:
  - **formato del documento**;
  - **reglas comerciales del proveedor**;
  - **reglas tributarias generales**, marcadas si están verificadas en una fuente oficial;
  - **lo propio de la empresa**;
- las preguntas y respuestas;
- el resultado de las dos validaciones.

Las equivalencias con el catálogo siguen siendo la memoria de la Fase 1 (`product_supplier_aliases`); no se duplicó.

- **El servidor vuelve a validar al guardar.** Si no quedó comprendida y validada, el modelo se guarda **en revisión, inactivo**: no se usa al leer facturas. Así un error de una factura no contamina las siguientes, y la pantalla no puede marcarlo «validado» por su cuenta.
- **Lo que contesta la empresa vale para todos sus proveedores.** Por ejemplo, «no recupero el impuesto adicional»: se le pasa a Luna en cualquier sesión nueva, para que no vuelva a preguntarlo.
- Del aprendizaje se genera el texto «Lo que sabe de estas facturas», que ya usa el lector de la Fase 2b.

### 4. Los créditos

Una sesión descuenta los créditos de **una foto** (3), en su primera etapa. Las siguientes anotan su costo en dólares sin créditos, como el «sigue» de VECI. Python se cobra aparte: US$ 0,03 por contenedor (`CONTENEDOR_USD`).

### 5. La pantalla (`ModelosFacturaModal.jsx`, `AprendizajeFactura.jsx`, `CostosFactura.jsx`)

Proveedores → Editar → Ver modelos → «Subir factura de ejemplo» abre la sesión. La espera muestra la etapa en curso:
- Identificando la estructura;
- Validando la lectura;
- Investigando y calculando costos;
- Validando el reparto de impuestos.

Al terminar, la ventana muestra estas secciones:
1. estado de la sesión;
2. conversación con Luna (preguntas con respuestas para tocar, «Explícale más» como corrección, qué cambió);
3. proveedor y documento;
4. cómo está armada (columnas);
5. costo de cada producto (tabla expandible con la cuenta);
6. impuestos (norma, tasas, repartido contra impreso, recuperable);
7. conceptos de la factura;
8. investigación (incógnitas, fuentes, búsquedas);
9. validación A y validación B por separado, con «Corregir números a mano»;
10. lo que se va a guardar como conocimiento;
11. resultado del aprendizaje (los campos del modelo).

El botón dice «Guardar modelo» si quedó validado y «Guardar en revisión» si no. La lista marca «Validado con Luna» o «En revisión». Todas las tablas se desplazan a lo ancho en el celular.

Se mantiene lo de antes: «Crear a mano», «Editar», «Probar con el lector» y los modos `modelo`/`corregir`. Estos dos últimos los sigue usando la APK 4.2.

## Medido con las fotos reales

`scratchpad/fase3/medir3.mjs` y `medir-conv.mjs`, con OpenAI de verdad y sin base. Datos solo del proveedor.

### Factura con IVA N° 2387963

- Etapas: lectura en 50 s; comprensión en 371 s (10 búsquedas). Total **7 min, US$ 0,22**.
- Validación A: **coincide con lo impreso** (sin segunda mirada).
- Costo por botella: **$672,33 · $1.083,17 · $663,75 · $806,17 · $280,17**, igual que ChatGPT. Neto + flete, y el IVA no entra al costo.
- Validación B: preguntó si el IVA se recupera. Desde el ajuste del texto, la regla general (el IVA de las compras del giro se recupera) ya no se pregunta.

### Factura de Zona Franca N° 9181274

- Etapas: lectura en 220 s; segunda mirada en 71 s; comprensión en 498 s (13 búsquedas). Total **13 min, US$ 0,33**.
- Validación A: **coincide con lo impreso** después de la segunda mirada.
- **Encontró sola la tasa de cada producto**: 18 % para Inca Kola y Fanta, 10 % para Aquarius, Coca Cola Zero y Sprite. El reparto da **exactamente $12.363** y el total, **$96.242**. Citó el DL 825 en leychile.
- **El CIF no lo sumó**: es una valoración aduanera.
- Notó que el CIF total impreso (16,15) no coincide con la suma de los renglones (16,16) y no cambió el dato.
- Preguntó lo que depende de la empresa: si recupera el IABA como crédito (art. 44). Vio la leyenda «sin fines comerciales».

### Conversación (respuesta simulada a la pregunta de Luna)

Se le contestó: «las revendo en mi minimarket a consumidores finales; no declaro el impuesto adicional como crédito, para mí es costo; no hubo flete externo; el CIF no me importa». La respuesta la debe dar Kevin con su contador.

- Una etapa de comprensión: 389 s (12 búsquedas), **US$ 0,22**.
- Resultado: **A coincide con lo impreso · B costo comprobado · comprendida y validada**, sin preguntas pendientes.
- Los 10 productos con su cuenta. Por ejemplo: «INCA KOLA PET 2.5 1X6 cuesta $9.230 ($1.538,33 por unidad, 6 unidades) porque el proveedor cobra $7.822, y se suma el impuesto adicional de 18 % ($1.408), que no se recupera». Costo de inventario de la factura: $96.242.
- Lo que guardó como «empresa»: «el comercio revende las bebidas a consumidores finales» y «no declara el impuesto adicional a las bebidas como crédito; lo trata como costo». Se le pasa a Luna con cualquier proveedor.
- Corrigió sola una fuente suya (una circular del SII que ya no está vigente). También dejó anotada, sin frenar, la contradicción con la leyenda «sin fines comerciales».

### Lo que se ajustó con la medición

- La IA puso un «concepto» por producto y salieron 11 avisos iguales. Los conceptos ahora son los de la factura; los cargos que dependen de la empresa se juntan en un solo aviso, y los impuestos se ven en su sección.
- Las preguntas ahora se limitan a lo que cambia un costo o la lectura de las próximas facturas; antes preguntó «la fórmula del flete». Cada pregunta dice si cambia el costo (`cambiaElCosto`). Las que no lo cambian se muestran como «para más adelante» y no frenan la validación; sin ese dato, la pregunta frena.
- El IVA de las compras del giro se trata como recuperable (regla general) y ya no se pregunta.
- Un impuesto que el proveedor no cobró no se agrega ni queda pendiente. Con la Powerade, Luna dejó crítica la duda de si el proveedor debió cobrarlo.
- «Empresa» es solo lo general. Antes guardó «no hubo flete externo», que es de una factura y se habría usado con todos los proveedores.
- Tiempos reales en la pantalla: «de 5 a 15 minutos».

## Pruebas

- `scripts/optim/test-facturas-fase3a.mjs`: **104 OK**. Cubre:
  1. el motor con los números reales de las dos facturas: 18/10 %, todo al 10 %, una tasa mal, un impuesto sin explicar, recuperable o no, la lectura mal hecha, el IVA impreso, carne y pollo por kilo con datos de prueba;
  2. los esquemas estrictos, las herramientas y la privacidad;
  3. las etapas;
  4. el servidor: la foto subida y borrada, una etapa tras otra, la consulta tardía que no repite, una sola foto de créditos, conversar, nadie ve la sesión de otro;
  5. guardar validado o en revisión, que la pantalla no pueda «validar», que editar no borre lo aprendido, lo de la empresa para otro proveedor, y sin la 0052.
- Regresión: fase2b 127, modelos-factura 90, factura-proveedor 56, cajas-compra 46, compra-stock 31, impuestos-producto 38, asistente-acciones 66, veci-plazo 18. Todas OK.
- ESLint limpio. `vite build` OK.
- **No probado:** la pantalla en el navegador y en el celular (requiere iniciar sesión y la 0052), y facturas reales de carne y pollo (no hay todavía).

## Lo que NO hace todavía (Fase 3b)

- **Cargar una factura con lo aprendido.** El lector de facturas (Pedidos → Cargar factura) sigue con la lectura de la Fase 2b. Recibe el conocimiento en texto, pero el costo de una factura de Zona Franca **entra sin el impuesto adicional**. Falta que use la regla de cada producto, reparta el impuesto con el motor y lo valide contra el pie al cargar.
- **El impuesto en la ficha del producto.** POSVECI guarda el costo sin los «otros impuestos» y los suma aparte (`extra_taxes`, mig. 0037). Cuando el IABA sea costo, hay que decidir si va dentro del costo o como «otro impuesto» del producto, para no cobrarlo dos veces.
- Detectar que un formato cambió o que aparecieron productos nuevos al reutilizar un modelo.
- «No confirmar compras con incertidumbres críticas» en el lector.
- Probar con facturas reales de carne y pollo.
- Si se cierra la ventana a mitad de una sesión, la sesión sigue en el servidor, pero la pantalla no la retoma.

## Despliegue y rollback

- Migración 0052: una columna que puede ser NULL. Aplicarla **antes del push**: sin ella, guardar un modelo aprendido avisa que falta la migración. Lo demás funciona.
- Rollback: revertir el commit. La columna `learning` queda sin uso.
- APK: la 4.2 sigue usando `modelo`/`corregir`, que no cambiaron. La sesión con Luna llega con la APK nueva.
