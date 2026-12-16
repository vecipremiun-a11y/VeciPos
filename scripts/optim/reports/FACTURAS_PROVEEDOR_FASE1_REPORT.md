# Facturas por proveedor — Fase 1: RUT del proveedor y memoria por proveedor

Fecha: 15-dic-2026 · Estado: **sale en v4.0 (16-dic-2026), con la 0049 aplicada después del push**

## Por qué

Kevin quiere que el lector de facturas aprenda cada proveedor y no confunda
facturas. Coca Cola le factura de varias formas: con IVA, que llegan también
como XML, y de zona franca, sin impuesto y solo en papel. Así que la foto tiene
que leerse bien sí o sí.

La IA no se acuerda de nada entre una lectura y otra. Lo que "aprende" tiene que
quedar guardado en POSVECI. Esta fase arregla los cimientos de esa memoria.

## Lo que había (medido en poskem/default, solo lectura)

- Los códigos aprendidos eran únicos **por empresa** (decisión de la mig. 0023).
  Si dos proveedores usan el mismo código, gana el último y la otra factura se
  empareja mal.
- 186 equivalencias en total, de las cuales 79 no tienen proveedor.
  Coca Cola tiene 1 sola, porque sus ~30 compras al mes se cargan a mano.
- El proveedor se reconocía por la primera palabra del nombre impreso
  (`LIKE '%primera%' LIMIT 1`). Resultados con los nombres reales de los pedidos
  hechos desde foto:

| Impreso | Antes | Ahora |
|---|---|---|
| TRESMONTES LUCCHETTI SERVICIOS S.A. | — (suelto) | Lucchetti |
| EMPRESAS CAROZZI S.A. | — | Carozzi |
| COMERCIAL SANTA ELENA S.A. | Comercializadora Lopez Cabrera (**mal**) | — (se pregunta) |
| COMERCIALIZADORA Y TRANSPORTES TRANSER LTDA | Comercializadora Lopez Cabrera (**mal**) | — (se pregunta) |
| DISTRIBUIDORA COMERCIAL XYZ (inventado) | Distribuidora San Jose (**mal**) | — |
| COCA COLA EMBONOR S.A. · Friex · Agrosuper · San Jose | bien | igual |

- La tabla `suppliers` no tenía RUT.

## Lo que se hizo

1. **Migración 0049**:
   - `suppliers.rut`: uno o varios RUT, separados por coma y sin puntos.
   - La memoria pasa a ser única por proveedor, con índices sobre
     `(company_id, COALESCE(supplier_id,0), alias_code|alias_text)`.
   - Los datos que ya existen cumplen la regla nueva, así que la migración no
     puede fallar por ellos.
2. **`api/_lib/proveedorFactura.js`** (nuevo):
   - `identificarProveedor`: reconoce primero por el RUT impreso y después por
     el nombre. El nombre se compara sin la forma legal (S.A., SpA, Ltda.),
     ignorando palabras genéricas, y solo cuenta si calza un único proveedor.
     Se ignora el RUT de la propia empresa, porque el lector a veces copia el
     del cliente. Si el nombre apunta a un proveedor que ya tiene otro RUT, no
     se da por hecho: se pregunta.
   - `recordarAlias`: las tres formas de aprender pasan por acá (corregir un
     renglón, escribir el código en la ficha, guardar la compra). Una
     equivalencia vieja sin proveedor se adopta en vez de duplicarse.
   - `revisarRutsProveedor`: valida el dígito verificador, no deja un RUT en dos
     proveedores y rechaza el RUT de la propia empresa.
3. **`purchaseActions.js`**:
   - `buscarProducto` recibe el proveedor. Mira lo suyo más lo viejo sin
     proveedor, nunca lo de otro proveedor. Sin proveedor conocido, un código
     que apunta a dos productos se pregunta.
   - `supplierOrderFromInvoice` usa `identificarProveedor`. Lo viejo pasa a un
     proveedor solo cuando la factura se reconoció por RUT. Devuelve
     `proveedorFactura`.
   - `supplierCreate`/`supplierUpdate` guardan el RUT. Si no viene, no lo
     tocan, así que las apps viejas no lo borran.
   - Acción nueva `supplierRutAgregar` (permiso `suppliers.edit`): suma el RUT
     al proveedor y vincula el pedido recién creado, solo si sigue pendiente.
4. **`api/ai/factura-pedido.js`**: el esquema pide `rutEmisor`, y la
   instrucción explica cuál RUT es (el del recuadro «FACTURA ELECTRÓNICA N°»,
   no el del cliente).
5. **Pantallas**:
   - Proveedores → Editar: campo RUT con validación al escribir. El modal ahora
     se desplaza en un teléfono.
   - Cargar factura: si la factura se reconoció por RUT, una línea verde lo
     dice. Si se leyó un RUT que no es de nadie, aparece «¿De qué proveedor es
     esta factura?», con el proveedor sugerido, y un botón «Guardar RUT».

## Pruebas

`node scripts/optim/test-factura-proveedor.mjs` → **56 OK, Todo OK**. Corre
contra bases locales armadas con las migraciones, incluido el caso sin la 0049.

Regresión:
- `test-cajas-compra`, `test-impuestos-producto`, `test-produccion-recetas`,
  `test-asistente-acciones`, `test-asistente-consultas`, `test-caja-precio-libre`,
  `test-compra-stock`, `test-fondos-fase2`: todas OK.
- ESLint: 0 avisos en los archivos tocados.
- `vite build`: OK.
- 0049 aplicada con `executeMultiple`, igual que `migrate-all`, sobre una base
  local hasta la 0048: crea los índices nuevos y bloquea duplicados dentro de un
  mismo proveedor.

No se probó con el navegador ni con una foto real: eso necesita la 0049 en la
base, y el API local escribe en poskem.

Costo medido: reconocer al proveedor suma unos 400 ms por factura desde el PC de
Kevin (3 lecturas chicas). La lectura con IA tarda unos 20 s.

## Despliegue

Orden: **push, y justo después `migrate-all -- --apply` + `verify-all`**.
- El código nuevo funciona sin la 0049: sin RUT, y con la memoria única por
  empresa como antes.
- El código viejo usaba `ON CONFLICT` sobre los índices que la 0049 borra. Si
  se migrara primero, durante el minuto del deploy fallaría «aprender» al
  corregir un renglón. No frena la carga, pero no se guardaría.

## Rollback

Revertir el commit y recrear los índices de la 0023. Los comandos están en la
cabecera de la migración. Si para entonces un código quedó en dos proveedores,
hay que borrar uno de los dos antes. La columna `rut` queda sin usar.

## Pendiente

- VECI (`crearPedidoDeFactura` en `api/ai/consultar.js`) todavía no manda el
  RUT. Reconoce por nombre, con la mejora. Ese archivo tiene cambios de otra
  fase sin commit y no se mezcló.
- **Fase 2**: modelos de factura por proveedor. Se sube un ejemplo, el sistema
  dice qué entendió, Kevin confirma y eso se usa al leer. Hace falta una foto de
  cada tipo de factura de Coca Cola.
- **Fase 3**: subir el XML (exacto, sin IA) para las facturas que lo traen.
