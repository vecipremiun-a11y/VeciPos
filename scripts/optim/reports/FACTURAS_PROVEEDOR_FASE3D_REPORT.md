# Facturas por proveedor — Fase 3d: cargar con lo aprendido y encontrar los productos

**Fecha:** 19-dic-2026 · **Estado:** en producción desde v4.6 (21-dic-2026) · **Migraciones:** ninguna

## Por qué

Kevin cargó la factura 9181274 (Coca Cola, Zona Franca) en **Pedidos realizados** con el
modelo «Zona franca» ya estudiado con Luna (Fase 3c). Resultado, medido en
`ai_invoice_jobs` y en la respuesta de OpenAI:

| | Pedido #93 (producción, v4.5) |
|---|---|
| Tiempo | **277 s**, una sola respuesta |
| Python | **43 usos**, 11.069 tokens de razonamiento |
| Productos que entraron | **1 de 10** |
| Costo | «El costo de esta factura está en duda»: el IABA no se sumó |

Sus palabras: *«al cargar la factura en pedidos realizados utiliza los datos aprendidos
en proveedor… acá más que todo se centra en encontrar los productos y sacar bien el
costo según lo aprendido… si necesita información de un producto, que la busque en
internet… lo que vi me dio de nuevo una lectura completa, como si estuviera analizando
la factura en proveedor de nuevo».*

Lo que falló, una cosa por vez:

1. **El emparejador no sabía de tamaños.** Los 9 productos que quedaron afuera estaban en el
   catálogo:
   - «FANTA PET 591 FSUG (6X591)» quedó como «no está en el catálogo», porque «Fanta 591ml»
     solo comparte 2 de 5 palabras;
   - «INCA KOLA PET 2.5 1X6» empató con las seis Inca Kola, porque «2.5» se partía en «2» y
     «5» y se descartaba;
   - para «SPRITE PET O.W. 1.5 LT» proponía shampoo para mascotas: «pet» y «500» (de
     «1.500 CC») calzaban con «Pet Nature Shampoo 500ml».
2. **El costo no era el de la sesión.** La sesión con Luna mostró el costo de compra con el
   IABA (por ejemplo, Coca Cola Zero 591 a $1.083,33, igual a la ficha). Al cargar se usaba
   el costo sin el IABA ($984,83), porque falta saber si la empresa lo recupera, y eso se
   marcaba como duda.
3. **La lectura volvía a estudiar la factura.** Python no tenía tope: hizo 43 usos para un
   formato que ya se conocía.
4. **La pantalla repetía el análisis.** Mostraba el cuadre completo y un recuadro por cada
   cosa, aunque todo cuadrara.

## Qué cambia

| Pieza | Cambio | Archivo |
|---|---|---|
| **Marca y tamaño** | Nuevo paso del emparejador. El renglón se reduce a sus palabras (sin envases ni unidades) y a sus tamaños en ml o gramos: «2.5» → 2.500; «1.500 CC» → 1.500; «6X591» → 591; «3 LT.» → 3.000. Se elige el producto de la marca con ese tamaño cuyo nombre está entero en el renglón. **No elige** cuando la factura no dice lo que distingue a dos productos (por ejemplo «Fanta 2.5Lt» y «Fanta Desechable 2.5Lt»): devuelve esos dos. Si la factura dice una variante que la marca tiene («ZERO»), el producto tiene que decirla. | `api/_lib/marcaTamano.js` (nuevo), `purchaseActions.js` → `buscarProducto` (paso 3c) |
| **Puntaje por palabras** | Ya no puntúan «PET», «PZAS» ni «UNID». «1.500» es 1500, ya no «500». | `purchaseActions.js` → `palabrasDe` |
| **Luna busca los productos** | Etapa nueva `emparejar`: va solo si quedan renglones sin producto y hay candidatos en el catálogo. Luna recibe solo texto, sin la foto: el renglón, lo que se sabe del producto por la sesión, el costo por unidad y los productos de la marca con su costo guardado. Puede buscar en internet (hasta 4 búsquedas) y no vuelve a analizar la factura. Lo que elige se valida: tiene que ser un candidato de ese renglón. Si está **segura**, el producto entra marcado «Lo identificó Luna» con su motivo. Si **duda**, el renglón queda por elegir con su sugerencia primero. Si Luna falla, el pedido sale como antes. | `api/_lib/emparejarConLuna.js` (nuevo), `factura-pedido.js` → `paraEmparejar` y `estadoDelTrabajo` |
| **Costo de compra** | El costo cargado es el que mostró la sesión: lleva también el impuesto que falta saber si se recupera. Ya no es una duda; ahora es un aviso: «…si tu empresa lo recupera como crédito, el costo de la factura baja a $83.879». Si la empresa **sí** lo recupera (`recuperable: si`), todo sigue como antes. | `costoFactura.js` → `costosConAprendizaje`, `purchaseActions.js` |
| **Tope de la lectura** | Python: 16 usos; salida: 64.000 tokens. La segunda mirada hereda el tope. La lectura de las APK viejas, sin Python, no cambia. | `api/_lib/lectorFactura.js` → `PRESUPUESTO_CARGA` |
| **Cuadre** | Con lo aprendido se quita el control «Costo que se carga (sin IVA)»: diría $83.879 cuando se cargan $96.242. El costo se comprueba con el reparto de impuestos. | `factura-pedido.js` → `sinControlDeCosto` |
| **Pantalla** | Arriba, cuántos productos se encontraron. Si el cuadre da, ocupa una línea y el detalle queda plegado. Lo que identificó Luna aparece con su motivo. Lo que queda por elegir muestra primero la sugerencia de Luna, en violeta. Las cajas que convirtió el modelo ocupan una línea. Al enganchar a mano, el producto entra por unidad: antes entraba «1 × $7.822». | `CargarFacturaModal.jsx`, `lecturaFactura.js` → `queHace` |

### Lo que se elige a mano (corregido antes de subir)

La primera versión multiplicaba siempre por la caja aprendida. En una factura de
cajas/sueltas (la «Factura afecta» de Coca Cola), «1/3» habría entrado como 6 unidades en
vez de 9, y «0/3» como 18 en vez de 3. Tampoco descontaba el impuesto cuando la ficha del
producto ya lo suma. Ahora el servidor dice cómo entra cada candidato (`entra`), con la
misma regla de los que se emparejan solos (`bultoDe`, `cajaConSueltas`), y la pantalla solo
lo usa. No llegó a producción.

## Medido

### Regresión en vivo

Factura 9181274 (foto 94.jpg), con OpenAI real, el catálogo real (solo lectura) y el pedido
**simulado**: no se creó nada en la base.

| | Antes (pedido #93) | Corrida 1 | Corrida 2 |
|---|---|---|---|
| Lectura | 277 s · 43 Python | **91 s** · 18 Python | **81 s** · 15 Python |
| Renglones y pie bien leídos | 10/10 | 10/10 (neto 83.879, IABA 12.363, total 96.242, IVA vacío) | 10/10 (ídem) |
| Segunda mirada | no | no | no |
| Buscar en el catálogo (desde este PC) | — | 9 s | 9 s |
| Luna | — | 10 s · 1 búsqueda · segura en los 2 | 14 s · 1 búsqueda · dudó en los 2 |
| **Productos en el pedido** | **1 de 10** | **10 de 10** | **8 de 10 + 2 por elegir** (con su sugerencia primero) |
| Costo | «en duda» | ok, igual a la sesión | ok, igual a la sesión |
| **Total** | **277 s** | **117 s** | **111 s** |

Los dos que dudan son «INCA KOLA PET 2.5» y «FANTA PET 2500». El catálogo tiene la versión
normal y la desechable, y la factura no dice cuál es. El costo casi empata:

- Inca Kola: $1.538 en la factura; $1.583 la normal y $1.492 la desechable.

Es una duda real. Por eso la corrida 2 los deja para elegir. Al tocarlo una vez queda
aprendido para ese proveedor, y desde ahí entra solo, sin Luna (probado en el punto 7 de
las pruebas).

Costo por unidad cargado, igual al de la sesión con Luna:

- Inca Kola 2.5: $1.538,33
- Aquarius: $1.187,50
- Coca Cola Zero 591: $1.083,33
- Fanta 591: $1.083,17
- Sprite 1.5, Fanta 1500 e Inca Kola 1.5: $1.666,83
- Fanta 2500: $1.480,83
- Coca Cola Zero 3L y Fanta 3000: $2.333,33

### Las consultas al catálogo

Medidas desde este PC contra `poskem`, solo lectura:

- ida y vuelta: 143 ms;
- productos de la marca (id y nombre, 200 filas): 227 ms;
- fichas de 2 productos: 153 ms.

Cada renglón suma una consulta por marca y una por fichas. En Vercel la ida y vuelta es
mucho menor.

## Pruebas

`scripts/optim/test-facturas-fase3d.mjs`: **72 OK**. Usa bases locales y un OpenAI de
mentira, así que no gasta nada.

1. Tamaños: los 10 renglones reales; armados sin tamaño («12x5u», «24X8»); gramos y kilos;
   tamaños del catálogo, con coma.
2. Marca y tamaño con el catálogo real: 8 solos y 2 con la duda real. Zero contra normal en
   los dos sentidos. «DESECHABLE» dicho en la factura. El sabor manda (Manzana contra
   Limón). Sin tamaño, o con un tamaño que no está, no decide.
3. `buscarProducto` en la base: lo aprendido sigue primero. Sin la Sprite de 1,5 L ya no
   aparece shampoo.
4. Costo de compra: igual a la sesión, sin duda, con aviso de cuánto baja. Con
   `recuperable: si`, el costo de siempre ($984,83).
5. El pedido a Luna (sin foto, con búsqueda y tope) y la validación de lo que elige.
6. El pedido con las elecciones de Luna: si está segura entra; si duda queda primero; lo ya
   emparejado no se toca; el pedido guarda «Luna». Elegir a mano da lo mismo que
   emparejar solo: pack, «1/3», «0/3», factura en unidades, ficha que ya suma el impuesto.
7. De punta a punta:
   - la lectura con tope;
   - la etapa `emparejar` con solo los 2 renglones;
   - 10 de 10;
   - se cobra una foto y Luna solo anota su costo;
   - no se crea un pedido doble;
   - si Luna falla salen 8 + 2 para elegir;
   - si no se puede encargar a Luna, el pedido sale igual;
   - con lo ya elegido una vez, no se llama a Luna.
8. Cuadre sin el control de costo.

Regresión: todas siguen pasando.

| Suite | Resultado |
|---|---|
| fase3c | 85 OK |
| fase3a | 105 OK |
| fase3b | 92 OK |
| fase2b | 127 OK |
| modelos-factura | 90 OK |
| factura-proveedor | 56 OK |
| asistente-consultas | 67 OK |
| cajas-compra | 46 OK |
| compra-stock | 31 OK |
| modos-pedido | 21 OK |
| campos-pedido | 20 OK |
| cantidad-pedido | 51 OK |
| impuestos-producto | 38 OK |

eslint sin avisos y `vite build` OK.

## Rollback

Revertir el commit. No hay migración ni datos nuevos: el pedido guarda en sus renglones
`comoSeEmparejo: 'Luna'` y `motivoLuna`, que el resto del sistema ignora. Si hiciera falta
apagar solo una parte:

- **Luna:** que `paraEmparejar` devuelva `null`. El pedido sale con lo que resolvió el
  sistema.
- **Tope de lectura:** quitar `max_tool_calls` y `max_output_tokens` en `pedidoLectura`.
- **Marca y tamaño:** quitar el paso 3c de `buscarProducto`.

## Pendiente

- Lo que Luna identifica con seguridad **no se guarda solo** como equivalencia. La próxima
  factura vuelve a preguntarle (unos 10 a 15 s), salvo que la persona lo elija a mano una
  vez. Si Kevin quiere, se puede guardar al pasar el pedido a compra, que es cuando la
  persona revisó con el papel.
- Sigue en el aire la respuesta real de Kevin sobre si recupera el IABA. Si lo recupera, el
  modelo pasa a `si` y el costo baja solo.
- Probar la pantalla en el celular con una carga real.
