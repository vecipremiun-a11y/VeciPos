# Facturas Fase 3c — Luna razona con eficiencia y comprende la factura de verdad

**Estado:** hecho y probado en local (19-dic-2026). Sin migración. Falta subir a producción (commit, push y APK v4.5), con aprobación de Kevin.

## Por qué

Kevin, 19-dic-2026, con la factura **9181274** de Zona Franca de Embotelladora Iquique:

- **La sesión tardó más de 45 minutos.** Una pantalla de ChatGPT resolvía lo mismo en unos 5.
- **Luna confundió el TOTAL CIF (16,16) con un IVA de $16.116.** Ese IVA no estaba impreso: el recuadro «I.V.A. ($)» va vacío.
- **Después investigó y preguntó sobre un problema que ella misma creó.** Hizo 5 preguntas y escribió un informe largo sobre una «diferencia de $179».
- **La sesión mezclaba los dos tipos de factura del proveedor.** Kevin sospechó que la factura con IVA (2387963) contaminaba la de Zona Franca, y tenía razón: la sesión recibía como «ya sabido» el texto entero del modelo «Con IVA». Ese texto incluía «el IVA del pie es 19 % del neto» y «la cantidad viene como 1/0».

### Medido en la sesión real del 18-dic

| | |
|---|---|
| Lectura (con segunda mirada) | 8 min |
| Comprensión | 7 min 43 s, 39.278 tokens, 12 búsquedas y 13 usos de Python |
| **Sin hacer nada** | **29 min**: el paso siguiente solo se encarga cuando la pantalla pregunta, y Kevin estaba en otra app |
| Revisión económica | Se forzó porque la validación B le pidió a Luna explicar el IVA inventado |

En esa revisión económica Luna había leído bien en la comprensión: había dejado el IVA vacío. Ante el pedido de la validación B, se corrigió al revés: declaró un IVA del 19 %. Ahí nació la diferencia de $179 (16.116 − 15.937) y aparecieron las 5 preguntas.

## Qué cambió

### 1. Reglas de lectura visual

Están en `api/_lib/aprendizajeFactura.js`.

- **Reglas nuevas para el lector:**
  - un recuadro con etiqueta y sin monto es **vacío** y va en `vacios`;
  - el CIF no es el IVA, y «16,16» no es 16.116;
  - los valores no se mueven entre recuadros vecinos;
  - «TOTAL» no es «TOTAL A PAGAR».
- **Cada total guarda su `evidencia`:** dónde está impreso.

### 2. Nunca investigar una diferencia antes de comprobar la lectura

Está en `src/lib/costoFactura.js`.

- **`revisarDocumento` detecta el recuadro que sobra.** Es el único del pie que, si no estuviera, hace cuadrar el total exacto: 83.879 + 12.363 = 96.242. También detecta el recuadro vecino de cifras parecidas: TOTAL CIF 16,16.
- **`apartarFueraDelTotal` lo aparta si es seguro.** El recuadro pasa a informativo y queda un aviso para la persona. No lo aparta en dos casos:
  - si el total quedaría igual al neto solo (también pasa cuando se copió el NETO en el TOTAL);
  - si lo que sobra es un IVA que sí es el 19 % del neto (entonces lo mal leído es el total).
- **Si no es seguro, la segunda mirada se enfoca en ese recuadro:** «¿tiene un monto impreso o está vacío?».
- **Una diferencia de redondeo ya no dispara una segunda mirada.** `validarFactura` ya la cuenta como lectura correcta, y cada segunda mirada costaba una etapa entera.
- **Una sesión guardada antes de esta fase se limpia al seguir conversando** (`armarPedido`, modo «conversar»).

### 3. Tres niveles, prioridades y una pregunta a la vez

- **Instrucciones nuevas, centradas en el objetivo:** cuánto cuesta cada unidad. Luna trabaja en tres niveles:
  1. leer y calcular, sin búsquedas;
  2. investigar solo la incógnita que cambia el costo;
  3. preguntar solo si no hay otra forma de seguir.
- **Cada incógnita lleva `prioridad`:** bloqueante, importante, informativa o irrelevante.
  - **Solo lo bloqueante frena.**
  - **Lo importante pasa a observación.**
  - **Las sesiones viejas siguen funcionando:** las que traen `critica: true` se leen como bloqueantes.
- **A lo más una pregunta.** Si Luna manda varias, se toma la que frena.
- **El flete sin monto, por cuenta del comprador, queda como observación**, no como pregunta.

### 4. Costo de compra primero, lo tributario después

- **`calcularCostos` suma `costoCompra`, `costoCajaCompra` y `costoUnidadCompra`.** Son lo que se pagó, incluido un impuesto que no se sabe si la empresa recupera.
- **`costo` (el de inventario) no cambia.** Es el que usa la carga de compras de la Fase 3b, así que esa carga queda igual.
- **«Depende de tu empresa» (`recuperable: preguntar`) ya no frena la validación.** La pantalla muestra los dos costos: el de compra y, en la columna «Si lo recuperas», el que queda si la empresa recupera el impuesto.

### 5. Presupuesto por etapa

Lo define `PRESUPUESTO` y se envía como `max_tool_calls` y `max_output_tokens`:

| Etapa | Herramientas | Tokens de salida |
|---|---|---|
| Lectura | 24 | 64.000 |
| Comprensión | 12 | 80.000 |
| Revisión económica | 6 | 64.000 |

- **Llamadas extra al modelo:** a lo más 1 segunda mirada y 1 revisión económica.
- **Tiempo:** el tope de 15 min por etapa (`TOPE_ETAPA_MS`) no cambió.
- **Lo que se registra de cada investigación:** pregunta, dato de la factura, efecto en el costo, resultado y fuentes (`investigaciones`).

### 6. Memoria: cada tipo de factura con lo suyo

`conocidoDe` ahora trata distinto cada caso:

- **El mismo tipo de factura, si quedó validado:** sus reglas y la tasa de cada producto se usan sin volver a investigarlas. Las hipótesis (lo no verificado) no se pasan.
- **Otro tipo de factura del mismo proveedor:** solo se dice que existe, cómo se reconoce y sus normas generales verificadas. Antes se pasaba todo su texto.
- **Los recuadros vacíos se guardan en el modelo** (`pie` con clave `vacio`). Así el lector de compras (`textoParaLeer`) tampoco los completa.

### 7. La pantalla: inteligente al analizar, sencilla al responder

Está en `src/components/AprendizajeFactura.jsx`.

- **Arriba, en orden:**
  1. resumen;
  2. comprobación: mercadería, descuentos, cargos, cada impuesto, total pagado y si cuadra;
  3. tabla de costos: cantidad, unidades por caja, valor del pack, impuesto y costo unitario;
  4. cómo se calcula;
  5. observaciones;
  6. la pregunta.
- **Plegados:**
  - Ver cálculo completo: la tabla completa y las dos validaciones, con «Corregir números a mano»;
  - Ver detalle de impuestos;
  - Ver fuentes consultadas;
  - Ver cómo se identificó cada producto;
  - Ver evidencia de lectura;
  - Ver observaciones tributarias;
  - Ver lo que se guarda.
- **Celular:** las tablas se desplazan a lo ancho y los apartados se tocan con el dedo (`min-h-11`).
- **Espera honesta:** el texto ya no dice «puedes cerrar, sigue donde quedó». Dice que el paso en curso termina y que el siguiente empieza cuando se vuelve.

## Mediciones

### Regresión en vivo

Misma foto de la 9181274, OpenAI de verdad, las mismas etapas del servidor. Script en el scratchpad: `fase3c/en-vivo.mjs`.

| | 18-dic (antes) | 19-dic (ahora) |
|---|---|---|
| Etapas | 4 | 3, sin revisión económica |
| Tiempo de IA | ~16 min + la revisión económica | **8 min 2 s** (224 s + 83 s + 174 s) |
| Comprensión | 463 s · 39.278 tokens · 12 búsquedas + 13 Python | **174 s · 13.830 tokens · 4 búsquedas + 9 Python** |
| «I.V.A. ($)» | $16.116 inventado | **vacío** (en `vacios`, con «IMPTO. LEY 18.211») |
| CIF 16,16 | confundido con el IVA | informativo, no se suma |
| Diferencia de $179 | sí | **no** |
| Preguntas | 5 | **0** |
| Impuesto adicional | — | 12.363 repartido = 12.363 impreso (10 % y 18 %) |
| Total explicado | — | 96.242 de 96.242 |
| Validada | no | **sí** |
| Mensaje para la persona | 8 frases sobre el IVA | 297 caracteres (el análisis interno: 10.917) |

**Costos por unidad** (valor del pack más su impuesto adicional, dividido por 6):

- Inca Kola 2,5 L: $1.538,33
- Aquarius: $1.187,50
- Coca Cola Zero 591: $1.083,33
- Fanta 591: $1.083,17
- Sprite 1,5: $1.666,83
- Fanta 1500: $1.666,83
- Inca Kola 1,5: $1.666,83
- Fanta 2500: $1.480,83
- Coca Cola Zero 3 L: $2.333,33
- Fanta 3000: $2.333,33

**Observaciones de Luna (3):**

- el flete es por cuenta del comprador y no se sumó;
- el «I.V.A. ($)» está vacío;
- el CIF es informativo.

**Notas de la medición:**

- **La primera lectura tuvo una cifra que no cuadraba.** La segunda mirada (83 s) la corrigió. La corrida no registra cuál era.
- **El tope de herramientas se pasa por una.** OpenAI dejó 25 usos con tope 24 y 13 con tope 12.
- **Las 3 etapas sin la espera de la pantalla.** La corrida avanza sola. En producción el paso siguiente todavía espera a que la pantalla pregunte (ver «Pendiente»).

### Pruebas automáticas

- `scripts/optim/test-facturas-fase3c.mjs`: **85 OK.** Usa los números tal cual los guardó la sesión real. Cubre:
  - lectura mal hecha → apartada, sin segunda mirada ni revisión económica, validada, sin $179;
  - lectura bien hecha;
  - cuándo NO se aparta;
  - el costo de compra;
  - prioridades y una pregunta a la vez;
  - el presupuesto y las reglas;
  - la memoria aislada entre tipos de factura;
  - lo que se guarda;
  - una sesión vieja que sigue conversando.
- **Suites anteriores, todas en verde:**
  - `test-facturas-fase3a`: 105 OK. Se cambió a propósito una expectativa: «no sé si se recupera» antes frenaba y ahora queda como observación.
  - `test-facturas-fase3b`: 92 OK.
  - `test-facturas-fase2b`: 127 OK.
  - `test-modelos-factura`: 90 OK.
  - `test-factura-proveedor`: 56 OK.
- **Build y lint:** `vite build` OK; eslint sin errores en los archivos tocados.

## Rollback

Un solo commit, sin migración: `git revert <commit>`.

- **Modelos guardados:** traen campos nuevos en `learning` (`pie` con `vacio`, `observaciones`, `investigaciones`). El código anterior los ignora.
- **Sesiones viejas:** siguen abriendo con el código nuevo.

## Pendiente

- **Que el servidor avance las etapas solo.** Hoy, con la pantalla cerrada o la app en segundo plano, el paso siguiente espera; el 18-dic fueron 29 minutos. Hay dos caminos:
  - un aviso automático de OpenAI cuando termina cada etapa;
  - una revisión automática cada minuto en Vercel.
  Falta la decisión de Kevin.
- **El lector de compras (modo «leer») no tiene la detección del recuadro que sobra.** Usa sus propios controles. Con el modelo de Zona Franca guardado, ahora sabe que «I.V.A. ($)» va vacío.
