# Facturas por proveedor · Fase 3b — cargar facturas con lo aprendido

**Estado:** hecho el 18-dic-2026. Sale junto con la 3a en la v4.3 (migración 0052).

## El problema

La Fase 3a enseña a Luna a comprender una factura de ejemplo: qué impuesto paga cada producto y con qué tasa. Pero al **cargar** la factura siguiente (Pedidos → Cargar factura), el lector seguía con la lectura de la Fase 2b. El costo de una factura de Zona Franca entraba **sin el impuesto adicional**.

## Qué se midió antes de cambiar

Se cargó la factura de Zona Franca N° 9181274 con el modelo aprendido, sin base. Script: `scratchpad/fase3b/medir-carga.mjs`.

| Lector | Netos bien | Descripciones | Pie | Tiempo | Costo |
|---|---|---|---|---|---|
| El de la Fase 2b (sin Python) | 5 de 10 | inventadas («AGUA KOLA», «COCA COLA 350 CC») | mal (neto 82.879, impuesto 12.553) | 139 s | US$ 0,02 |
| Con Python | 10 de 10 | «FS06» por «FSUG», «O.W.» por «0.W.» | impuesto 12.533 (dice 12.363), sin neto | 182 s | US$ 0,05 |

Lo más grave: con el lector de la 2b, **el cuadre de la 2b decía «cuadra»**. La IA había acomodado los números a un pie mal leído. Cargar facturas de Zona Franca así era peligroso.

## Qué cambió

### 1. El costo con lo aprendido (`src/lib/costoFactura.js`, `costosConAprendizaje`)

Al cargar una factura con un modelo aprendido, el código hace todas las cuentas, sin volver a llamar a la IA:

- **Reconoce cada renglón** como un producto de la factura de ejemplo:
  1. por código;
  2. por descripción, sin importar mayúsculas, tildes ni signos;
  3. **por parecido** (85 %), con dos condiciones más:
     - las mismas palabras contadas;
     - los mismos números de tamaño (591, 1500, 3000).

  Así pasa una letra mal leída («FS06» por «FSUG»), pero no otro tamaño («Fanta 1000» con «Fanta 1500», 91 % parecidas) ni otra variante («Coca Cola» con «Coca Cola Zero», que paga otra tasa).
- **Aplica la tasa de cada producto** y arma el costo: neto + flete (si es costo) + los impuestos que no se recuperan.
- **Comprueba el reparto contra el pie**, impuesto por impuesto. Si el pie trae una sola cifra para dos impuestos (ILA de la cerveza y el de las bebidas), los compara juntos.
- **Producto nuevo** (no estaba en la factura de ejemplo):
  - si con las tasas que ya se conocen hay **una sola** combinación que da el total impreso, esa es la suya: queda «deducida» y se avisa para confirmarla;
  - si hay varias o ninguna, su costo queda **con duda**.
- **Cambios de formato:**
  - un impuesto del pie que el modelo no conoce;
  - un pie sin el total que el modelo espera;
  - un reparto que no da.

  Los tres dejan el costo **con duda**. Si se conocen todos los productos, el aviso dice que puede ser un número mal leído.

### 2. El lector al cargar (`api/_lib/lectorFactura.js`, `api/ai/factura-pedido.js`)

- **Lee con Python.** La foto se sube a OpenAI; la IA la ve y la puede girar y agrandar. Si la foto no se puede subir, se lee como antes. La foto **vence sola a las 24 horas** (`expires_after`) y se borra al terminar.
- **Copia cada impuesto del pie por separado** (`impuestosPie`). La suma sigue en `totales.adicional`, como en la 2b.
- **Sabe cómo se llama cada total del pie** de ese proveedor, por ejemplo «TOTAL ($)» es el neto. Lo aprendido guarda las etiquetas, sin los montos.
- **Segunda mirada automática**, una vez. Se activa cuando las cuentas delatan un número mal leído:
  - un renglón que no da con su precio;
  - con modelo aprendido, una suma de renglones que no da con el pie, un impuesto repartido que no da lo copiado, o el neto que faltó.

  Sin modelo aprendido las sumas no cuentan, porque el lector deja afuera fletes y envases; y el total a pagar nunca cuenta, porque con depósito de envases no da y está bien leído. Si la segunda mirada falla, vale la primera lectura, con sus dudas. Cobra lo mismo que la segunda etapa de una sesión: anota su costo, sin créditos.

### 3. El pedido (`api/_lib/purchaseActions.js`, `supplierOrderFromInvoice`)

- **El costo de cada producto lleva su impuesto**, y cada renglón dice qué impuesto entró y con qué tasa (`impuestosEnCosto`).
- **La caja que vio Luna** (6 en «INCA KOLA PET 2.5 1X6») se usa para pasar a unidades. Va después de la caja guardada a mano. Sin ella, la factura de Zona Franca se partía en cajas de 7: el costo con impuesto ÷ el costo viejo daba 7,08.
- **El IVA no se cobra sobre los otros impuestos** al calcular el costo con IVA del pedido.
- **El neto impreso se compara sin los impuestos que entraron al costo.** Antes habría dicho «faltan −$12.363».
- **Las dudas quedan guardadas en el renglón del pedido** (`dudaCosto`), también en los que se enganchan a mano.

### 4. Antes de pasar a compra (`src/pages/Purchases.jsx`)

Si el pedido trae costos con duda, Compras los muestra. No guarda la compra hasta que alguien marca «Revisé estos costos con la factura en la mano». Corregir un producto con «Editar» le saca la duda.

### 5. Las pantallas

- **Cargar factura** muestra:
  - qué impuesto se repartió, con qué tasas, y si da el total impreso;
  - las dudas, agrupadas;
  - los productos nuevos con tasa deducida;
  - los productos cuya ficha ya suma el impuesto.

  Bajo cada producto se ve qué impuesto lleva su costo. Lo hace el componente nuevo `CostoAprendido.jsx`.
- **Probar el modelo** aplica lo aprendido: el de la sesión en curso o el que ya estaba guardado.
- **La sesión con Luna se puede dejar.** Mientras Luna trabaja se puede cerrar la ventana. Al volver a abrir los modelos del proveedor, la pantalla retoma la sesión donde quedó. El servidor ahora corta **por etapa** (15 minutos cada una), no por sesión: así se puede retomar horas después.

## La decisión: el impuesto va en el costo, salvo que la ficha ya lo sume

POSVECI tiene dos formas de tratar los impuestos que no se recuperan:

- **en el costo**: así lo hace la 2b con el «adicional» impreso por renglón, y así lo calcula Luna;
- **como «Otros impuestos» de la ficha** (`extra_taxes`, mig. 0037), que se suman al calcular el margen.

Se eligió **en el costo**, por tres razones:

- es lo que se pagó en esa factura;
- es igual a lo que ya hace la 2b;
- una compra del mismo producto sin el impuesto, por ejemplo con IVA, no lo arrastra.

Para no contarlo dos veces: si la ficha del producto **ya suma otros impuestos**, el costo entra sin el de la factura y se avisa.

## Se arregló de la 3a

Al **editar** un modelo validado desde la pantalla, se mandaba de vuelta lo aprendido ya guardado. El servidor no lo reconocía como una sesión y **lo borraba y dejaba el modelo inactivo**. La prueba de la 3a no lo vio porque mandaba `learning: undefined`. Ahora lo guardado no se vuelve a escribir.

## Medido con las fotos reales, de punta a punta

Carga como en el servidor (lector con Python, segunda mirada si hace falta, motor con lo aprendido), sin base. Script: `scratchpad/fase3b/medir-carga2.mjs`.

| | Zona Franca N° 9181274 | Con IVA N° 2387963 |
|---|---|---|
| Netos | 10 de 10 | 8 de 8 |
| Pie | exacto (neto $83.879, impuesto $12.363, total $96.242) | exacto |
| Segunda mirada | no hizo falta | no hizo falta |
| Productos reconocidos | 10 de 10 (3 por parecido: «O.W.», «4PZAS», «2500X4») | 8 de 8 (por código) |
| Impuesto repartido | $12.363, igual al pie | — (IVA recuperable) |
| Costo por unidad | Inca Kola 2,5 L $1.538,33 · Coca Cola Zero 3 L $2.333,33… igual que lo validado | $672,33 · $1.083,17 · $663,75 · $806,17 · $280,17, igual que ChatGPT |
| Costo de la factura | $96.242 | $43.514 |
| Tiempo y costo | 212 s · US$ 0,06 | 39 s · US$ 0,04 |

El lector leyó «4PZAS» por «6PZAS» en la Inca Kola de 1,5 L. Se reconoció por parecido, y las unidades salieron de la caja que vio Luna (6), no de lo leído.

Con la lectura anterior, la del pie mal leído ($12.533):
- el motor reconoce los 10 productos y reparte $12.363;
- marca la diferencia de $170 como «o el total del pie quedó mal leído, o la tasa de algún producto cambió»;
- la segunda mirada se habría pedido con esas dos cifras y con el neto que faltaba.

## Pruebas

- `scripts/optim/test-facturas-fase3b.mjs`: **92 OK**. Cubre:
  1. el motor:
     - la factura siguiente;
     - código y descripción;
     - nuevos deducidos, ambiguos o que no pagan;
     - un pie que no da o que falta;
     - un impuesto desconocido;
     - la factura con IVA;
     - dos impuestos;
  2. el lector: `impuestosPie` estricto, la APK vieja sin cambios;
  3. el modelo:
     - viaja con lo aprendido;
     - editarlo no lo borra;
     - probar con lo guardado;
     - la caja de Luna;
     - sin la 0052;
  4. el pedido:
     - costos con impuesto y caja de 6;
     - la ficha que ya suma el impuesto;
     - la duda guardada y conservada al enganchar a mano;
     - un modelo de la 2b sin cambios;
     - la carga entera con el neto que cuadra;
  5. la sesión que se retoma: tope por etapa y foto que vence;
  6. Python y la segunda mirada:
     - el parecido con las lecturas reales;
     - lo que se pide volver a mirar;
     - una sola foto cobrada;
     - la foto borrada;
     - la primera lectura si la segunda falla;
     - sin Python si no se puede subir.
- Regresión: fase3a 104, fase2b 127, modelos-factura 90, factura-proveedor 56, cajas-compra 46, compra-stock 31, impuestos-producto 38, asistente-acciones 66, veci-plazo 18. Todas OK.
- ESLint limpio, salvo un aviso que ya estaba en `Purchases.jsx` (`products` sin usar). `vite build` OK.
- **No probado:** las pantallas en el navegador y en el celular. Habría que iniciar sesión, y la API local escribe en la base de producción.

## Lo que no hace

- **No aprende de las cargas.** Una tasa deducida no se guarda en el modelo, para no contaminarlo con algo sin verificar. Para que quede, se estudia una factura con ese producto en una sesión con Luna.
- **El total de una compra con IVA e impuesto adicional calculado.** En Compras sigue saliendo de costo × (1 + IVA), así que suma IVA sobre el impuesto. Ya pasaba con el adicional de la 2b. En Zona Franca, que es exenta, da exacto.
- **VECI** carga facturas sin modelos, como antes.
- **Carne y pollo:** el motor maneja kilos, pero falta probar con facturas reales.
- **Fase 3 XML** del SII: toca la integración con el SII, hay que preguntar antes.

## Despliegue y rollback

- **Migración 0052** (la columna `learning`, de la 3a): aplicarla antes del push.
- **Kill-switch por modelo:** desmarcar «Usar este modelo al leer facturas». Esa factura se carga sin modelo, como antes de la Fase 2.
- **Rollback completo:** revertir el commit. La columna `learning` queda sin uso.
- **APK 4.2:** sigue funcionando. La lectura con Python y lo aprendido vienen del servidor. Las dudas al pasar a compra y la sesión que se retoma llegan con la APK 4.3.
