# Facturas por proveedor — Fase 2: modelos de factura

Fecha: 17-dic-2026 · Estado: **hecho en local, sin commit, sin migrar (0050 pendiente)**

## Por qué

Kevin quiere que el lector de facturas sepa qué factura está leyendo. Coca Cola
le manda dos tipos: con IVA, y de zona franca, sin impuesto y solo en papel.
Hasta ahora, la IA leía todas las facturas con las mismas instrucciones
generales.

La Fase 1 resolvió de quién es la factura (por RUT) y separó la memoria de
códigos por proveedor. Esta fase le enseña cómo viene cada tipo de factura.

## Cómo se usa

1. Proveedores → Editar → **Modelos de factura** → «Ver modelos».
2. «Subir factura de ejemplo», una foto por cada tipo de factura.
3. El sistema la describe y la persona lo revisa. Cada campo se puede corregir:
   - nombre;
   - cómo se reconoce;
   - en qué viene la cantidad: cajas, unidades o según el renglón;
   - IVA: con IVA o exenta;
   - si los precios incluyen IVA;
   - las columnas;
   - qué renglones no son productos;
   - notas;
   - los renglones de ejemplo (se usan solo si se marca que están bien leídos).
4. Si el RUT de la factura no está guardado, se ofrece guardarlo. Si es de
   otro proveedor, se avisa: puede que se haya subido la factura equivocada.
5. También se puede crear un modelo a mano, sin foto.

Desde ahí, cada factura que se carga por foto en Pedidos Realizados se lee con
los modelos a la vista.

## Cómo funciona

- **Una sola lectura.** Las instrucciones de la IA llevan los modelos activos
  de la empresa (hasta 30), agrupados por proveedor con sus RUT. La IA elige la
  clave (`M12`) del que calza. El esquema solo acepta esas claves o "". Sin
  modelos, la lectura es exactamente la de antes: el texto y el esquema no
  cambian.
- **No se confunden proveedores.** El servidor reconoce al proveedor como en la
  Fase 1, por RUT y si no por nombre, y solo aplica el modelo si es de ese
  proveedor (`resolverModelo`):
  - Si la IA eligió el modelo de otro proveedor, se descarta y se avisa.
  - Si no se sabe de quién es la factura, tampoco se aplica, pero ese proveedor
    queda sugerido en «¿De qué proveedor es esta factura?».
  - Si un proveedor tiene un solo modelo y sin «se reconoce por», vale aunque
    la IA no lo elija.
- **Reglas que aplica el servidor**, sin depender de la IA:
  - *Exenta*: todos los renglones con IVA 0, también los que quedaron afuera y
    se enganchan a mano. Se cuenta cuántos se corrigieron.
  - *En cajas*: la cantidad se pasa a unidades. Cuántas trae la caja sale de:
    1. lo que ya era seguro;
    2. la caja guardada del producto, si da un costo por unidad creíble (entre
       la mitad y el doble del guardado);
    3. el factor exacto contra el costo, o el armado que trae el renglón.

    Un número sacado solo del nombre («1.5L») sigue siendo sugerencia. Si el
    costo es el de una unidad, no se reparte. Cuando no hay con qué saber
    cuántas trae, se avisa con un enlace a Cajas de compra. Lo que reparte el
    modelo no pisa la caja guardada del producto.
  - *En unidades*: nunca se reparte por caja.
- **Pantalla de la factura cargada:**
  - una línea verde: «Leída con el modelo «Zona franca» de Coca Cola · IVA en 0
    en N renglones»;
  - un aviso si el modelo se descartó;
  - la lista de productos que vinieron en cajas sin dato.

## Archivos

- `migrations/0050_supplier_invoice_models.sql`: tabla nueva, aditiva.
- `api/_lib/modelosFactura.js` (nuevo):
  - acciones `facturaModelo.list | save | delete`, con permiso
    `suppliers.edit`, hasta 6 modelos por proveedor, sin nombres repetidos y con
    bitácora;
  - el texto y el esquema de la lectura;
  - `resolverModelo` y `bultoSegunModelo`;
  - la lectura de la factura de ejemplo.
- `api/_lib/purchaseActions.js`: `supplierOrderFromInvoice` recibe `modelos` y
  `modeloElegido`, aplica las reglas y devuelve `modeloFactura`,
  `modeloDescartado` y `cajasSinDato`. VECI no pasa modelos, así que para VECI
  todo sigue igual.
- `api/ai/factura-pedido.js`:
  - agrega los modelos a la lectura;
  - con `modo: 'modelo'` lee la factura de ejemplo. No crea pedido, pide
    `suppliers.edit` y pasa los mismos candados de IA. Cobra 3 créditos, igual
    que una foto.
- `api/data/actions.js`: despacho `facturaModelo.*`.
- `src/components/ModelosFacturaModal.jsx` (nuevo): la pantalla de los modelos,
  pensada para el teléfono (botones de 44 px, tabla con desplazamiento lateral).
- `src/pages/Suppliers.jsx`: la entrada desde Editar proveedor. Si el RUT se
  guarda desde la factura de ejemplo, el formulario de atrás lo toma para no
  borrarlo al «Guardar».
- `src/components/CargarFacturaModal.jsx`: los avisos del modelo.

## Pruebas

`node scripts/optim/test-modelos-factura.mjs` → **90 OK, Todo OK**. Cubre:
- guardar, cambiar, listar y borrar, con permisos, nombres, tope, miniatura y
  otra empresa;
- el texto y el esquema de la IA, que tiene que ser estricto para OpenAI;
- `resolverModelo` y `bultoSegunModelo`;
- facturas completas: exenta, cajas, unidades, modelo de otro proveedor y
  proveedor sin reconocer;
- la factura de ejemplo y su RUT;
- todo sin la 0050.

Regresión, todas OK:
- `test-factura-proveedor`, `test-cajas-compra`, `test-compra-stock`;
- `test-impuestos-producto`, `test-asistente-acciones`, `test-veci-plazo`.

ESLint: 0 avisos en los archivos tocados. `vite build`: OK.

**No se probó con una foto real**: hace falta la 0050 en la base (el API local
escribe en poskem) y una factura de Coca Cola de cada tipo.

## Costo

- Cada modelo suma unos 150 a 600 tokens de texto por lectura: con 10 modelos,
  menos de US$ 0,001 por factura.
- La factura de ejemplo es una lectura de foto más, de 3 créditos.

## Despliegue

El orden no importa. Sin la tabla, no hay modelos y la factura se lee como
antes, y la pantalla de modelos dice que falta actualizar la base.

## Rollback

Revertir el commit. La tabla queda sin usar, o se borra con
`DROP TABLE supplier_invoice_models`.

## Pendiente

- Probar con las dos facturas reales de Coca Cola (con IVA y zona franca).
- El ILA (impuesto adicional de bebidas) no se lee como impuesto: por ahora va
  en las notas del modelo.
- Ya existía antes de esta fase: sin costo guardado, `detectarBulto` toma el
  «1.5» de «Fanta 1.5L» como caja de 2 y lo sugiere. Con un modelo «en cajas»
  gana la caja guardada, pero sin modelo la sugerencia sigue apareciendo.
- VECI todavía no manda el RUT ni usa modelos.
- Fase 3: XML.
