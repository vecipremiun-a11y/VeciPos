# Facturas por proveedor — Fase 2b: el costo lo arma el sistema

Fecha: 17-dic-2026 · Estado: **hecho en local, sin commit, sin migrar (0051 pendiente)**

## Por qué

Kevin subió una factura de Coca Cola (N° 2387963) para crear su modelo. En
cada renglón la factura trae el neto con descuento **y el flete aparte**. El
costo real del pack es Neto Total + Flete Total:

- Powerade 850: 2.777 + 1.257 = 4.034; ÷ 6 = **$672 por botella**.

ChatGPT lo calculó bien. El lector de POSVECI lo dejaba en 2.777 ÷ 6 = $463,
un 31 % menos. Kevin preguntó por qué nuestra IA, que también es de OpenAI, no
lo entendía.

La causa era el diseño, no la IA:

1. **Le hacíamos otra pregunta.** Al sistema se le pedía «copia la factura en
   estos casilleros», y los casilleros no tenían lugar para el flete. Una regla
   decía además que los fletes no se cargan.
2. **No le dábamos tiempo para pensar,** por el límite de 60 s de Vercel.
3. **Las notas del modelo eran solo consejos:** el servidor aplicaba tres
   reglas (exenta, cajas, unidades) y ninguna era sumar el flete.

Pedido de Kevin: «dale tiempo libre al modelo de pensar y razonar; es mejor un
buen resultado que un mal resultado barato. Somos responsables de los
resultados». Y que, al armar el modelo, la IA investigue afuera (el proveedor,
el SII) y guarde todo lo que encuentre en el modelo de ese proveedor.

## Medición

Con la foto real de Kevin, antes y después.

**El lector de la v4.1**
- Foto de 1024 px, 18 s.
- Leyó bien los 8 renglones y el neto (43.514).
- El costo salió sin flete: el pedido sumaba $34.360 contra $43.514.

**La factura de ejemplo nueva** (investiga, `xhigh`)
- 2 min 45 s, US$ 0,12 (71 mil tokens de entrada, 17 mil de salida, 8 búsquedas).
- Dedujo sola que el costo es neto + flete y que la cantidad viene como cajas/sueltas («1/0»).
- Los costos por botella son los mismos que dio ChatGPT: 672, 1.083, 664, 806, 280.
- Cuadran los 7 controles: lista, productos, fletes, neto, IVA, total y costo.
- Las búsquedas fueron sobre Embotelladora Iquique, el SII y el DL 825. **Ninguna llevó datos del cliente.**

**La lectura de una factura con ese modelo** (`high`)
- 34 s, US$ 0,006 (antes, US$ 0,003).
- Reconoció el modelo sola.
- Leyó mal una cantidad: «2/0» donde decía «1/0», en el Benedictino 2500. El
  cuadre la detectó (el total lista no daba) y el precio impreso la corrige
  sola: 4.097 − 5 % = 3.892, cantidad 1.

## Qué cambia

### La IA copia, el sistema calcula

- La lectura pide, además de lo de siempre, cada número del renglón **tal como
  está impreso**: precio, % de descuento, neto, flete, IVA, adicional y
  sueltas. También pide los totales del pie. El esquema está en
  `api/_lib/esquemaColumnas.js`.
- El modelo dice de qué columnas sale el costo (`cost_parts`: neto, flete o
  adicional) y si la cantidad viene como cajas/sueltas (`quantity_format`).
  **La suma la hace el servidor** (`src/lib/cuadreFactura.js`, código puro que
  usan el servidor y la pantalla).
- **La cantidad se revisa con el precio impreso:** precio × cantidad −
  descuento tiene que dar el neto. Si no da por más de un 2 %, se usa la que
  sí lo da y se avisa en «Se corrigió una cantidad». Es el mismo control que ya
  había con el total del renglón (el caso de los kilos de Agrosuper), ahora con
  los números impresos.
- Cajas/sueltas: «1/3» son una caja y tres sueltas. Se pasa todo a unidades con
  la caja guardada del producto o con el pack impreso («X06» = 6). Si no se
  sabe cuántas trae la caja, se avisa con el enlace a Cajas de compra.
- Con el modelo en cajas, el «X06» explícito del renglón sirve para repartir si
  da un costo por unidad creíble. Lo que deduce el modelo no pisa la caja
  guardada en la ficha.

### La lectura se revisa sola

El cuadre compara contra los totales del pie:
- la suma de los precios con el total lista;
- los netos con lista − descuentos;
- los fletes con el total de fletes;
- el neto (productos, o productos + fletes) con el neto del pie;
- el IVA, con tolerancia de 1 peso por renglón por el redondeo;
- el total a pagar;
- y, lo más importante, **el costo que se carga con el neto de la factura.**

Por renglón revisa que el neto sea precio × cantidad − descuento y que el IVA sea
el 19 %.

Si la factura trae flete y el costo no lo suma (sin modelo), lo dice con todas
las letras y explica cómo arreglarlo.

### Tiempo para pensar (en segundo plano)

- La lectura se encarga a OpenAI con `background: true`. La pantalla pregunta
  cada 3 s cómo va (`modo: 'estado'`), mostrando un reloj y lo que va haciendo.
  Sale del límite de 60 s de Vercel.
- La tabla `ai_invoice_jobs` (mig. 0051) guarda de quién es la lectura y su
  resultado:
  - **el pedido y el cobro ocurren una sola vez**, aunque la pantalla pregunte
    dos veces;
  - nadie ve la lectura de otro usuario ni de otra empresa;
  - corta a los 15 minutos y cancela en OpenAI;
  - una lectura trabada se da por perdida a los 3 minutos;
  - hay un tope de 10 encargos por minuto;
  - las filas de más de 7 días se borran solas.
- Esfuerzo: `high` en cada factura, `xhigh` al armar el modelo (se hace una vez).
- La foto se manda a 2048 px (antes 1024) con detalle alto.

### Armar el modelo: investiga y guarda lo aprendido

- La factura de ejemplo se lee con **búsqueda en internet**. Investiga:
  - el emisor;
  - qué es cada columna;
  - los impuestos (IVA, ILA) y si se recuperan como crédito;
  - cómo se calcula el costo real.
- Las instrucciones prohíben poner datos del cliente en una búsqueda.
- Lo aprendido queda en el modelo (`knowledge`), con sus fuentes, y se le
  vuelve a dar a la IA en cada lectura de ese proveedor. La persona lo puede
  editar.
- La pantalla muestra:
  - la cuenta de cada producto: cajas, costo del renglón, costo de la caja,
    cuántas trae y costo por unidad;
  - el cuadre;
  - lo que buscó en internet.
- **Explícale más:** la persona escribe con sus palabras qué está mal. La IA
  vuelve a mirar la factura y devuelve el modelo corregido.
- **Corregir números a mano:** los renglones se editan y la cuenta se
  recalcula en el momento.
- **Probar con el lector de facturas:** lee la factura entera con el modelo sin
  guardar y con el catálogo real, y muestra:
  - si lo reconoció solo;
  - el cuadre;
  - cada producto con su cantidad y costo;
  - lo que no encontró.

  No crea pedido ni toca fichas.

### Compatibilidad

- **Las versiones de la app que no mandan `espera`** (APK 4.1 y anteriores)
  siguen con la lectura de la v4.1, dentro de los 60 s. Si el proveedor tiene
  modelo con costo neto + flete, a la lectura vieja se le explica la cuenta con
  palabras.
- Sin la 0051, el servidor lee al instante, como la v4.1, y los modelos de la
  0050 se siguen usando. Guardar un modelo pide la migración.
- VECI (`crearPedidoDeFactura`) no cambia. Sin números por renglón, la revisión
  de cantidades no hace nada.

## Archivos

| Archivo | Qué |
|---|---|
| `migrations/0051_invoice_models_cost_jobs.sql` | 3 columnas en `supplier_invoice_models` + tabla `ai_invoice_jobs` |
| `src/lib/cuadreFactura.js` (nuevo) | La cuenta, la corrección de cantidades y el cuadre. Puro; servidor y pantalla |
| `api/_lib/lectorFactura.js` (nuevo) | Lo que se le pide a la IA. El ESQUEMA y las INSTRUCCIONES de siempre se movieron acá sin cambios |
| `api/_lib/esquemaColumnas.js` (nuevo) | Los números del renglón y los totales del pie |
| `api/_lib/modelosFactura.js` | Datos nuevos del modelo, texto para la IA, la factura de ejemplo con investigación |
| `api/_lib/purchaseActions.js` | Costo por columnas, sueltas, cantidades revisadas, modo «probar» (`simular`) |
| `api/_lib/aiGuards.js` | El costo de las búsquedas (US$ 0,01 cada una) en `costoDe` |
| `api/ai/factura-pedido.js` | En segundo plano, modos `corregir`, `probar`, `estado`; cuadre en la respuesta |
| `src/lib/lecturaFactura.js` (nuevo) | La espera en la pantalla (pregunta cada 3 s, aguanta cortes de señal) |
| `src/components/CuadreFactura.jsx` (nuevo) | El cuadre, en las dos pantallas |
| `src/components/CargarFacturaModal.jsx` | Foto de 2048 px, reloj, cuadre, aviso de flete |
| `src/components/ModelosFacturaModal.jsx` | La cuenta, editar números, Explícale más, Probar, lo que sabe |
| `scripts/optim/test-facturas-fase2b.mjs` (nuevo) | 127 pruebas con los números de la factura real |

## Pruebas

- `test-facturas-fase2b`: **127 OK**. Usa los números reales de la factura
  2387963:
  - los costos por botella son iguales a los de ChatGPT;
  - el «2/0» mal leído se detecta y se corrige;
  - kilos, sueltas, depósito de envases, IVA mal leído;
  - esquemas estrictos;
  - el modelo sin la 0051;
  - el pedido y la prueba que no crea nada;
  - el segundo plano con un OpenAI de mentira: una sola vez el pedido y el
    cobro, nadie ve la lectura de otro, cortes, tope y limpieza.
- Regresión, todas «Todo OK»: `test-modelos-factura`, `test-factura-proveedor`,
  `test-cajas-compra`, `test-compra-stock`, `test-impuestos-producto`,
  `test-asistente-acciones`, `test-veci-plazo`.
- `vite build` correcto.
- ESLint sin avisos en todo lo tocado.
- Medición real con la foto de Kevin (arriba).

**No probado todavía:**
- la pantalla en el navegador y en el celular;
- el flujo completo por HTTP contra la base real. Necesita la 0051 aplicada,
  porque la API local escribe en poskem.

## Costo

| | Antes | Ahora |
|---|---|---|
| Leer una factura | US$ 0,003, 18 s | US$ 0,006, unos 35 s |
| Armar un modelo | — | US$ 0,12, unos 3 min (una vez por tipo de factura) |

Los créditos que se descuentan no cambian: 3 por foto. La búsqueda queda
anotada en `ai_usage.cost_usd`.

## Despliegue

1. `npm run migrate-all -- --apply` + `npm run verify-all` (0051, aditiva).
   **Antes del push:** el código nuevo funciona sin ella, pero así la primera
   factura ya se lee en segundo plano.
2. Commit + push (web y PWA).
3. APK 4.2: sin él, la app del celular sigue con la lectura de la v4.1.

## Rollback

Revertir el commit. Las columnas y la tabla quedan sin usar, o se borran con
`DROP TABLE ai_invoice_jobs`. Los modelos guardados siguen sirviendo con el
código de la Fase 2: las columnas nuevas se ignoran.

## Pendiente

- Probar en el celular las dos pantallas con facturas reales: la de IVA y la de
  zona franca.
- ILA: la IA investigó que el impuesto adicional se recupera según a quién se
  vende (total si se vende a otros vendedores, proporcional si se vende al
  consumidor final). Confirmar con el contador de Kevin antes de sumarlo al
  costo.
- VECI todavía no manda el RUT ni usa la lectura con columnas.
- Fase 3: XML.
