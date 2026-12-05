# VECI: escrita con luna, hablada con Realtime mini que lee a luna

**Fecha:** 3-dic-2026 · **Estado:** hecho y probado en local, SIN subir (sin commit, sin push, sin
migración, sin APK).

## El pedido y lo que se decidió

Kevin pidió que el asistente pase a ser **VECI**: una sola asistente que abarque todo el negocio,
con acceso a toda la historia (sin topes de 30 o 90 días), que converse por texto y por voz, con
interrupciones, transcripción y la misma memoria. **Publicidad IA no se toca.**

Primero se hizo con OpenAI Realtime como único motor. Midiendo, `gpt-realtime-2.1-mini` solo se
equivocaba en cifras (~10-15 % de las preguntas) y `gpt-realtime-2.1` acertaba pero costaba
~7 veces más hablando. Kevin eligió (3-dic, tarde) **«mini + luna»**:

- **Escrito:** luna (`/api/ai/consultar`, el motor que ya está en producción) contesta todo.
- **Hablado:** Realtime mini escucha, habla y se deja interrumpir, pero **no contesta con datos**.
  Le pasa cada pregunta a luna y lee lo que luna escribió. En la pantalla queda el texto de luna.

Es una sola VECI: las respuestas salen siempre del mismo lado, escritas o habladas, y la
conversación es una sola. No hay nada que sincronizar.

## Cómo quedó

```
Escrito:  Asistente.jsx ── /api/ai/consultar (luna) ──► respuesta en pantalla

Hablado:  micrófono ── WebRTC ──► OpenAI Realtime (gpt-realtime-2.1-mini)
              ▲                        │ consultarVeci {pregunta}
              │ la llamada la abre      ▼
          /api/ai/veci 'abrir'     veciMotor.js ── /api/ai/consultar (luna, paraVoz) ──► pantalla
          (clave del servidor)          │ cifras → palabras (cifrasEnPalabras.js)
                                        └──► la voz lo lee
```

- **La llamada** se abre al tocar «Hablar» y se cierra al colgar. Primero se pide el micrófono:
  sin permiso no se abre nada con OpenAI. La abre el servidor con la interfaz unificada de OpenAI
  (`POST /v1/realtime/calls`): al navegador no le llega ninguna clave, ni siquiera temporal.
- **La voz tiene cuatro herramientas y ningún dato:** `consultarVeci` (le pasa la pregunta a
  luna), `confirmarPropuesta`, `cancelarPropuesta` y `colgar`. Las cuatro corren en el navegador.
- **Manos libres** (Kevin, 3-dic): con el interruptor prendido y la pantalla de VECI a la vista, el
  reconocimiento de voz del navegador (el del dictado, gratis, sin OpenAI) escucha hasta oír
  «VECI». Ahí se abre la llamada. Si dijo algo junto al nombre («VECI, ¿cuánto vendí hoy?»), la
  llamada parte contestando eso; si dijo solo el nombre, contesta «Dime, te escucho».
- **Colgar despidiéndose:** con «chao», «gracias, eso es todo», etc., la voz se despide y llama a
  `colgar`. La llamada se corta cuando termina de hablar. Si la voz no lo llama, se corta igual
  cuando la transcripción es una despedida clara (`esDespedida`). Con manos libres, vuelve a
  esperar el nombre.
- **Luna para la voz** (`paraVoz: true`): máximo tres frases, sin tablas, con las cifras en
  dígitos. El código las pasa a palabras antes de dárselas a la voz.
- **Por qué las cifras van en palabras:** leyendo dígitos, la voz dijo dos de cada 21 veces
  «doscientos noventa y nueve mil trescientos pesos» por $200.299.300 (se comía los millones).
  Con palabras, 21 de 21.
- **Confirmar hablando:** solo si la transcripción de lo que dijo la persona es un «sí» claro
  (`respuestaCorta`, que ahora entiende «sí, confírmalo», «sí, anótalo», «perfecto»). Un «sí» o
  un «no» que la voz le pase a luna como pregunta se toma como respuesta a la propuesta, sin gastar
  una consulta.
- **A luna le llega lo que entendió la voz** y, si no es lo mismo, también lo transcrito.

## Archivos

| Nuevos | Qué es |
|---|---|
| `api/ai/veci.js` | Abre la llamada (`abrir`) y anota el consumo de la voz (`uso`) |
| `src/lib/veciMotor.js` | El motor de la voz en el navegador. No depende de WebRTC: se prueba en Node |
| `src/lib/veciConexion.js` | WebRTC, micrófono, colgar |
| `src/lib/despertarVeci.js` | Manos libres: escucha «VECI» con el reconocimiento del navegador |
| `src/lib/cifrasEnPalabras.js` | $200.299.300 → «doscientos millones doscientos noventa y nueve mil trescientos pesos» |
| `src/lib/respuestaCorta.js` | «Sí» y «no» a secas (se mudó de asistenteEjecutar.js; se sigue exportando desde ahí) |
| `migrations/0044_ai_usage_voz.sql` | `ai_usage.seconds` y `ai_usage.detail` |
| `scripts/optim/test-veci.mjs` | 105 pruebas |

| Modificados | Qué cambió |
|---|---|
| `api/ai/consultar.js` | Es VECI: una sola que ve todo y con toda la historia. Acepta `paraVoz`. Parámetro `saltar` (páginas). Descripciones más claras de filtros y orden |
| `api/_lib/asistenteConsultas.js` | Páginas (`saltar`, `siguiente_pagina`). Pesos sin centavos. Entiende la fecha puesta como filtro y el orden con signo. Ficha del producto con ventas desde el inicio (antes, 90 días) |
| `api/_lib/aiGuards.js` | Precios por modelo, `costoDe` (antes la caché se cobraba dos veces), segundos de voz, `VOZ_MINUTOS_MES` |
| `api/_lib/asistenteAcciones.js` | crearProveedor: solo el nombre es obligatorio |
| `src/pages/Asistente.jsx` | Botón Hablar, barra de llamada, lo hablado en la conversación. Lo escrito sigue yendo a luna (`pedirALuna`, compartido con la voz) |
| `src/lib/asistenteEjecutar.js` | `respuestaCorta` se mudó |
| `src/layouts/MainLayout.jsx`, `src/components/AsistenteHoy.jsx` | «VECI · Asistente», «Preguntar a VECI» |
| `android/app/src/main/AndroidManifest.xml` | `RECORD_AUDIO` y `MODIFY_AUDIO_SETTINGS`. Capacitor los pide al tocar Hablar |
| `server.js` | Ruta `/api/ai/veci` en desarrollo |

**Sin tocar:** Publicidad IA, `api/ai/resumen.js`, `api/ai/factura-pedido.js`, `addSale`, SII,
WooCommerce, impresión, checkout y sync offline.

## Base de datos

`0044`: dos columnas nuevas en `ai_usage`. Aditiva. Sin ella todo funciona: el consumo se guarda
sin esos dos datos y el tope de voz no se puede contar.

## Variables de entorno

Ninguna nueva: usa `OPENAI_API_KEY`. Dos opcionales:

- `VECI_VOZ=apagada`: apaga la voz sin desplegar código. Lo escrito sigue igual.
- `VECI_MODELO=gpt-realtime-2.1`: la voz con el modelo grande. Solo acepta los dos probados.

## Cobro

Cada pregunta hablada es una consulta a luna: descuenta 1 crédito del cupo, como una escrita. La
voz en sí (escuchar y hablar) no descuenta créditos todavía: se anota en `ai_usage` (kind `voz`, con
segundos y costo) para decidir cómo cobrarla. Tope provisorio: 60 minutos al mes por sucursal, y
10 minutos por llamada.

## Pruebas

- **`test-veci.mjs`, 105 de 105:**
  - La sesión de voz: solo voz, se deja interrumpir, cuatro herramientas y ninguna del negocio.
  - Candados de `abrir`: sin login, empresa ajena, rol, sin App, cupo, tope de voz, OpenAI caído,
    `VECI_VOZ=apagada`. Que la clave no salga del servidor.
  - Consumo y costo; funcionar sin la 0044; páginas.
  - Cifras en palabras: millones, «de pesos», negativos, RUT, fechas y horas sin tocar.
  - «Sí» y «no» dichos.
  - El motor: la pregunta va a luna, en pantalla queda lo de luna, la voz recibe palabras;
    propuestas, errores de luna, confirmar y cancelar hablando (también con la transcripción
    tarde), interrupciones, el tope de OpenAI por minuto, colgar.
  - Manos libres: el nombre (también «Becky», «vecy», «Bessy») y lo que dijo después; qué es y
    qué no es una despedida; colgar al terminar de hablar, y no colgar si vuelve a hablar.
- **Las suites de antes siguen bien:** consultas 52, acciones 53, memoria 79, hoy 60, precios 40,
  publicidad 200. En el navegador (pantalla real, OpenAI simulado): chat 27 y memoria 44.
- **eslint** y **vite build**: bien.
- **De punta a punta con OpenAI real**, con la pantalla real en Chrome, micrófono simulado con
  audio grabado y base local:
  - «¿Cuánto vendí hoy?» hablado: luna contesta $299.300 en 73 boletas, la voz lo lee exacto y en
    pantalla queda el texto de luna con «Consultó: ventas».
  - «Recuérdame mañana a las diez llamar al contador», después «Sí, dale»: el recordatorio queda en
    la base.
  - Interrumpida a mitad de una respuesta larga con «mejor dime solo quién me debe plata»: corta,
    luna contesta $47.000 (Pedro Soto $35.000, Pedro Rojas $12.000) y la voz lo lee exacto.
  - Una llamada con tres preguntas («¿cuánto vendí hoy?», «¿y ayer?», «¿quién me debe plata?») y
    «ya, gracias VECI, chao»: contesta las tres exactas y **cuelga sola** a los 67 s.
  - Manos libres (el reconocimiento del navegador simulado: Chrome automatizado no lo trae): oye
    «Veci, ¿cuánto vendí hoy?», abre la llamada, contesta, cuelga con «chao» y vuelve a esperar
    el nombre. La fila se ve bien en un teléfono de 360 px.
  - Falta probar con la voz de verdad cómo escribe Chrome «VECI» (en las llamadas, la
    transcripción de OpenAI lo escribió «Bessie» y «Bessy»; esas formas ya están).

## Medición

**Prototipo (7 preguntas × 3, respuesta en audio, re-escuchada con `gpt-4o-transcribe`):**

| Cómo | Dijo bien la cifra | US$ por pregunta hablada | Tokens de entrada de la voz |
|---|---|---|---|
| Realtime mini sola | 19 de 21 | 0,0107 | ~15.300 |
| Mini leyendo a luna, cifras en dígitos | 19 de 21 | 0,0069 | ~1.460 |
| **Mini leyendo a luna, cifras en palabras** | **21 de 21** | **0,0070** | ~1.340 |
| Realtime 2.1 (el grande) solo | 14 de 14 | 0,0516 | ~14.600 |

**Lo implementado (motor real, 30 preguntas variadas, respuesta en audio):**

- La voz leyó **todas** las cifras de luna tal cual: 30 de 30 (las dos que el corrector marcó eran
  errores del corrector: «mil quinientos» y «$15.500.000 y 3.100» leídos bien).
- Con respuesta conocida: 20 de 20. En utilidad de 30 días luna tomó del 4-nov al 3-dic
  ($141.710 el queso); es un período válido.
- **US$ 0,0062 por pregunta hablada** (voz ~0,0055 + luna ~0,0007). ~1.900 tokens de entrada de
  la voz. La lectura empieza a los ~5 s; antes dice «déjame revisar».

**Por minuto de llamada (de punta a punta, con voz de entrada real, contando luna):**

| Llamada | Duración | Costo | Por minuto |
|---|---|---|---|
| Tres preguntas y despedida (cuelga sola) | 64 s | US$ 0,0227 | **US$ 0,021** |
| Manos libres: una pregunta y despedida | 24 s | US$ 0,0090 | US$ 0,022 |
| Recordatorio confirmado hablando | 44 s | US$ 0,0140 | US$ 0,019 |
| Interrumpida, con una respuesta muy larga | 51 s | US$ 0,0243 | US$ 0,029 |

- Esperar el nombre (manos libres) no cuesta nada: lo hace el navegador.
- El costo incluye la transcripción estimada por toda la duración de la llamada (US$ 0,003 por
  minuto); OpenAI la cobra solo por lo hablado, así que lo real es un poco menos.
- Con US$ 5,99 alcanzan unos 280 minutos de conversación, o unas 950 preguntas habladas.
- **Kevin, en una llamada real (3-dic):** 2 minutos, el saldo de OpenAI bajó de US$ 5,84 a 5,77
  (US$ 0,07 → US$ 0,035 por minuto, ~33 CLP). Es más que lo medido arriba, pero no es una medición
  limpia: la llave es la misma de producción (los clientes que usan el asistente o Publicidad IA
  restan del mismo saldo) y el panel de OpenAI actualiza el saldo con atraso. El número exacto está
  en `ai_usage` de poskem (el servidor local escribe ahí): falta permiso para leerlo.

## 4-dic: datáfonos y pedido dictado de a poco

Kevin probó dos cosas que VECI no podía hacer:

- **«De lo que es en débito, ¿cuánto fue por máquina TU y cuánto por Compraquí?»** VECI contestó
  que el sistema no lo identificaba. Sí lo guarda: al cobrar con tarjeta se elige el datáfono,
  pero queda dentro de `sales.payment_details` (JSON, con el nombre o, en ventas viejas, el id) y
  ningún tema lo leía. Nueva lectura `ventasPorDatafono` (`asistenteConsultas.js`): suma por
  datáfono con el mismo criterio que la pantalla de Conciliación (boletas con tarjeta, la parte con
  tarjeta de los pagos mixtos, abonos de clientes y abonos de encargos), por día de la empresa,
  hasta un año por consulta. El sistema no separa débito de crédito: VECI lo dice.
- **«Estoy comprando, te voy diciendo y me vas armando el pedido»** (un saco de papa: cuánto costó
  y cuántos kilos trae). VECI contestó que no podía ir agregando: la tarjeta no traía los id de los
  productos, así que para sumar uno tenía que rehacer la lista sin datos. Ahora:
  - `crearPedido` tiene `lista`: `agregar` (solo lo nuevo, se suma a lo armado), `corregir`
    (cantidad 0 = sacarlo) o `nueva`. La pantalla manda la lista armada (`pedidoEnArmado`) y el
    servidor la vuelve a validar contra la base (nombre, unidad y empresa).
  - Cada renglón acepta `total` (lo pagado, con IVA), igual que el modo «Por caja» de Pedidos
    (`src/lib/calculoPedido.js`): 25 kg por $18.000 → $720 el kilo con IVA ($605 + IVA).
  - Se puede armar sin proveedor: la tarjeta dice «Pedido en armado» y no deja crearlo hasta saberlo.
  - La lista no se pierde si VECI contesta otra cosa entremedio, si se confirma otra propuesta o si
    la app se recarga (queda en el teléfono, `veciPedido:<empresa>:<usuario>`). «Descartar» la borra.
  - Con un pedido en armado, un «no» a secas va a VECI (suele ser «nada más»), escrito y hablado.

Probado con luna real y una base local (360 px): VECI dio lo de cada máquina; armó papa (25 kg por
$18.000), contestó una pregunta entremedio sin perder la lista, sumó queso a $5.600 + IVA y otro
saco de papa (50 kg, $36.000), preguntó el proveedor al final y con «sí» creó el pedido #1 por
$49.328 con los renglones exactos. US$ 0,001 por pregunta.

## 4-dic (noche): con gente alrededor, solo si le dicen «VECI»

Kevin, probando en producción (v3.5): «cuando estoy con mucha gente, toma la voz de la gente y
la interrumpe… necesitamos una palabra para activar cada vez que uno quiere hablar con ella».

**Medido antes de cambiar nada** (`scratchpad/veci2/gente.wav`: un mostrador simulado con TTS;
el dueño le habla a VECI y tres clientes conversan alrededor, más bajo):

| | Modo normal (v3.5) | Solo si le dicen «VECI» |
|---|---|---|
| Cliente: «¿a cuánto está el pan?» | VECI se lo contestó | Ignorado |
| «VECI, ¿cuánto vendí hoy?» | Nunca dio la cifra | $299.300 |
| Clientes hablando mientras VECI contesta | La cortaron 3 veces | Siguió hablando |
| «VECI, ¿quién me debe…?» | Sin respuesta | Completa |
| Cliente: «hasta luego, gracias» | VECI colgó | Ignorado |
| «VECI, para» | — | Se calla al tiro, sin contestar |
| Costo de la llamada | US$ 0,030 por minuto | US$ 0,021 por minuto |

Cómo funciona (`src/lib/veciTurnos.js`, `veciEscucha.js`, `veciMotor.js`):

- La sesión ya no contesta sola. Cada pedazo que se oye llega transcrito y el motor decide: si la
  nombraron, se calla (si hablaba) y contesta lo dicho **sin el nombre**; si no, el pedazo se
  borra de la conversación (no se paga como contexto) y en la pantalla se ve «No era para VECI: …».
- Decir solo «VECI» suena un «tin», dice «Te escucho, dime» y lo siguiente (8 s) va sin el nombre.
  «VECI, para» / «espérate» / «cállate»: se calla sin contestar.
- **Los pedazos los corta el navegador**, por volumen contra el ruido de fondo. Con la detección
  de OpenAI (`server_vad`, aun con `interrupt_response: false`) cualquier voz que empezaba a sonar
  le vaciaba el audio a VECI: en WebRTC el servidor lo hace igual (medido; también lo reporta la
  comunidad de OpenAI). Si el navegador no puede analizar el audio, queda la de OpenAI, que ya no
  la hace contestar pero sí puede cortarle el audio.
- La transcripción escribió el nombre como «Pessi», «Desci», «pecesí», «Becy», «Bessie»:
  `despertarVeci.js` los reconoce (en la primera palabra también con p o d; siempre terminado en
  i) sin tomar «¿qué decí?», «Pepsi», «decía» ni «pesé». Una pista de vocabulario en la
  transcripción ayudaba con el nombre pero inventó la frase del ejemplo con un cliente que pedía
  bolsas: se sacó.
- Un «sí» de otra persona ya no confirma nada: hay que decir «Sí, VECI» (o tocar el botón).
- Interruptor «Solo cuando le digo «VECI»» en la llamada, prendido por defecto y guardado en el
  equipo; se puede cambiar en plena llamada. Apagado = exactamente lo de antes (probado).

Pruebas: `test-veci.mjs` 145 de 145 (25 nuevas). Llamada real (Realtime + luna, base local) con
el mostrador simulado, con la llamada normal y con manos libres.
Rollback: apagar el interruptor (vuelve lo de v3.5) o revertir el commit.

## 4-dic (noche): VECI como pestaña propia y botón en la barra de arriba

Kevin: «que quede fuera de Reportes, como una pestaña… y un botón arriba que se vea en cualquier
menú: uno lo presiona, hace sus preguntas, el asistente responde, y la conversación se va
guardando en VECI».

- **Menú:** «VECI · Asistente» sale de Reportes y queda como pestaña propia, debajo de Dashboard.
- **Botón en la barra de arriba** (`MainLayout.jsx`, ícono de onda de voz), en cualquier pantalla.
  Al tocarlo abre VECI en un panel y empieza a hablar: a la derecha y bajo la barra en el
  computador (se sigue trabajando al lado), a pantalla completa en el teléfono. Es la misma
  pantalla de la pestaña (`Asistente.jsx` con `enPanel`), así que lo hablado queda en la misma
  conversación: al entrar a la pestaña está ahí, y se guarda en la base como siempre.
- **Minimizar:** con la llamada en curso, la flecha del panel lo esconde y la llamada sigue. El
  botón de la barra queda con un punto que late (verde escuchando, celeste hablando); tocarlo
  vuelve a abrir el panel. En el computador aparece además un botón rojo para colgar sin abrirlo.
  En el teléfono no: la barra no da para otro botón (se midió: con él, el selector de empresa
  tapaba el menú), y abajo no se puso nada flotante porque taparía el botón de cobrar del POS.
- Sin la App de IA el botón no aparece (la pestaña del menú muestra cómo activarla). Manos libres
  sigue siendo de la pestaña. En la pestaña VECI, el botón llama ahí mismo; si había un panel
  abierto se cierra, para que no haya dos VECI guardando la misma conversación.
- Para que todo entre en la barra del teléfono: un poco menos de espacio entre íconos, el nombre
  de la empresa un poco más corto (80 px) y, bajo 380 px, sin el ícono de la pantalla actual.
  Medido a 360, 390 y 412 px: nada se monta.

Probado con la app entera (barra y menú reales) en Chrome, llamada real, a 1280, 390 y 360 px:
botón → panel → «VECI, ¿cuánto vendí hoy?» → $299.300 → minimizar → «chao VECI» cuelga solo →
pestaña VECI con la conversación completa, guardada en la base.

## 4-dic (noche): pitido de «lista», la pantalla abierta y manos libres en todas partes

Kevin: «al darle a hablar no sé si me escucha… que VECI reconozca la pantalla en que estoy
trabajando para ayudarme con dudas de configuraciones… ¿y puede escucharme sin darle clic, si
digo "hola VECI, ayúdame"? ¿Eso cuesta más?».

- **Pitido de lista:** al conectarse la llamada suenan dos notas que suben (lo hace el
  navegador, gratis). Distinto del «tin» de cuando la nombran.
- **La pantalla abierta:** el panel le manda a VECI con cada pregunta la ruta, el camino en el
  menú («Configuración › Medios de Pago») y el texto que se ve (hasta 6.000 letras). Lo escrito en
  los campos no viaja (`innerText` no lo trae: probado), y en el servidor las cadenas que parecen
  claves o tokens (32+ caracteres seguidos) se cambian por «[oculto]». Va como mensaje de sistema
  justo antes de la pregunta (lo de antes sigue en caché). Solo desde el panel: en la pestaña VECI
  no hay otra pantalla. Costo: hasta ~1.500 tokens de entrada más por pregunta, ~US$ 0,0003.
- **Manos libres en cualquier pantalla:** se prende en la pestaña VECI (como antes) y ahora la
  barra de arriba escucha el nombre en todas las demás; al oírlo abre el panel y la llamada con lo
  que se dijo («hola VECI, ¿qué significa la propina sugerida de esta pantalla?»). Se pausa con
  una llamada en curso, dictando, sin internet o con la app en segundo plano. El botón de la
  barra muestra un aro verde mientras escucha.
  - **Escuchar no cuesta:** lo hace el reconocimiento del navegador (en Chrome, el servicio de
    Google). Se paga solo la llamada después de oír el nombre.
  - **Dónde anda:** Chrome o Edge en el computador y Chrome en Android (PWA). En el **APK no**: el
    WebView de Android no trae ese reconocimiento. Hacerlo en el APK pide un detector de palabra
    nativo (Picovoice Porcupine o similar, con licencia comercial) o el reconocedor de Android,
    que no está hecho para escuchar todo el día (suena cada vez que reinicia y gasta batería).
  - En Chrome del teléfono el reconocimiento se corta y reinicia seguido; en el computador anda
    mejor.

Probado con la app entera y una llamada real: en Configuración › Medios de Pago, con manos libres
prendido, «Hola VECI, ¿qué significa la propina sugerida que me aparece en esta pantalla?» abrió
la llamada sola; VECI lo explicó con el texto de la pantalla; «chao VECI» colgó y volvió a
escuchar el nombre. `test-veci.mjs`: 6 pruebas nuevas de la pantalla.

## Pendiente

1. **Saldo de OpenAI:** se acabó el 3-dic en la tarde (`credit_balance_exhausted`); Kevin cargó
   US$ 5,99. Conviene activar la recarga automática: sin saldo, la IA de producción no responde.
2. **Manos libres en el APK:** usa el mismo reconocimiento que el dictado. Según la documentación,
   el WebView de Android no lo trae: si en el APK no aparece el micrófono del dictado, tampoco
   aparece Manos libres (el botón Hablar sí funciona). Para tenerlo en la app hace falta un plugin
   nativo de reconocimiento de voz. En Chrome del celular (PWA) y en el PC sí aparece.
3. **Cómo se cobra la voz** (hoy: 0 créditos, tope de 60 minutos al mes por sucursal).
4. **Subirlo:** commit por fase, push, migración 0044 en las dos bases y APK con el permiso de
   micrófono.

## Rollback

- Instantáneo: `VECI_VOZ=apagada` en Vercel. Lo escrito no depende de la voz.
- Completo: revertir los commits. La 0044 queda sin usar.
