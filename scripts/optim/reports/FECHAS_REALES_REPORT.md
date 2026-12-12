# Administración → Resumen: «Con fechas reales»

Kevin, 9-dic-2026: en «Evolución diaria» los costos fijos se reparten en partes
iguales (una línea recta), pero «los gastos no son así: el día 3 pago el
arriendo y el 1 y el 2 no tengo gastos». Él quiere ver otra cosa: lo que gana
cada día suma, y cada pago resta el día en que se hizo. Así sabe, a medida que
pasan los días de venta, si va cubriendo los gastos o no.

## Qué se hizo

La tarjeta «Evolución diaria» tiene ahora dos vistas:

- **Con fechas reales** (nueva; se abre por defecto):
  - Barras: la utilidad bruta del día hacia arriba y los pagos del día hacia abajo.
  - Línea «Te va quedando»: utilidad bruta acumulada menos lo pagado. Llega
    hasta hoy.
  - Al tocar un día se ve el detalle: la utilidad bruta, cada pago y lo que
    quedó.
  - Debajo, tres números: utilidad bruta hasta hoy, pagado en el mes y lo que
    queda.
  - **Falta pagar este mes** (solo en el mes en curso):
    - lo que vence este mes y sigue sin pagar;
    - los sueldos que estima Personal, menos lo ya pagado en adelantos y gastos
      de Remuneraciones;
    - si alcanza con lo que queda; si no, cuánto falta y en cuántos días de
      venta se cubre a la utilidad bruta promedio.
  - Lo atrasado de meses anteriores se avisa en una línea aparte y no se suma:
    puede haberse pagado por fuera sin anotarlo.
  - **Días con pagos:** cada día en que se pagó algo, qué se pagó y cuánto quedó.
- **Repartido en el mes:** el gráfico de antes, sin cambios, salvo el eje, que
  ahora se lee «1,5M» en vez de «1500000».

## Qué resta y qué no

| Resta, el día en que salió la plata | No resta |
|---|---|
| Gastos pagados (por su fecha de pago) | Lo pendiente (va en «Falta pagar») |
| Cuentas mensuales pagadas (por su fecha de pago, aunque sean de otro mes) | Lo anulado |
| Adelantos de sueldo | Compras a proveedores: su costo ya está restado en la utilidad bruta |

`payroll_payments` no se usa: ninguna pantalla lo llena y la tabla no tiene
índice por empresa (la consulta habría recorrido la tabla entera).

## Archivos

- `api/_lib/financeActions.js`: `pagosDelMes` (un batch de 2 lecturas) y
  `financeBootstrap` devuelve `pagos`.
- `src/pages/Administration.jsx`: `realData`, `faltaPagar`, `TooltipReal`,
  `compacto` y la tarjeta con las dos vistas.

Sin migración.

## Medido

Base local con 70 días de ventas (300 productos al día), 400 gastos y 30
adelantos. `financeBootstrap` de diciembre, mediana de 25 llamadas:

| | Antes | Después |
|---|---|---|
| Corrida 1 | 35,0 ms | 41,3 ms |
| Corrida 2 | 32,4 ms | 36,5 ms |

Las 2 lecturas nuevas van en paralelo con las demás. Usan los índices
`idx_business_expenses_company_status` e `idx_advances_company_user`: leen los
gastos pagados de la empresa y sus adelantos, no la tabla completa.

## Pruebas

`test-pagos-reales.mjs`: 21 de 21.

- Un arriendo de diciembre pagado el día 3 resta el día 3.
- El de noviembre, pagado atrasado el 2 de diciembre, resta en diciembre.
- Entran el gasto pagado con su categoría, el adelanto con el nombre y una
  fecha de pago guardada con hora.
- No entran lo pendiente, lo anulado, lo pagado en noviembre ni lo de otra
  empresa.
- La serie calza con la cuenta a mano: 199.000, −41.000, −291.000, −281.000.

Siguen pasando `test-pagar-cuenta`, `test-fondos`, `test-fondos-fase2` y
`test-veci`.

**En Chrome**, con la pantalla real a 390 y 1280 px y el servidor contra una
base local: ventas del 1 al 9, arriendo pagado el 3, agua el 6, un arreglo el 4
y un adelanto el 7.

- La línea baja de $446.600 el día 2 a $218.800 el día 3.
- El detalle del día 3 dice: utilidad bruta $222.200, − Arriendo $450.000, te
  va quedando $218.800.
- «Falta pagar» suma $1.375.000 (gas, luz, internet y sueldos $1.190.000 =
  $1.250.000 − el adelanto de $60.000). Muestra: «Te faltan $7.800 … lo cubres
  en 1 día de venta».
- Las dos vistas cambian bien. En el celular, la tarjeta queda en una columna.

## Rollback

Revertir el commit. El campo `pagos` es nuevo: una pantalla anterior lo ignora.
