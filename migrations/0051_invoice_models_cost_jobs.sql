-- Facturas por proveedor, Fase 2b: el costo lo arma el sistema, y la IA piensa
-- sin apuro.
--
-- EL PROBLEMA. Kevin (17-dic-2026) subió una factura de Coca Cola. En cada
-- renglón trae el neto con descuento Y el flete aparte: el costo real del pack
-- es Neto Total + Flete Total (2.777 + 1.257 = 4.034; ÷ 6 = $672 por botella).
-- El lector lo cargaba a 2.777, un 31 % menos, porque solo copiaba en casilleros
-- que no tenían lugar para el flete.
--
-- 1) Tres datos más en el modelo de factura:
--   cost_parts      JSON: qué columnas del renglón forman el costo, de
--                   ["neto", "flete", "adicional"]. NULL = el costo como lo lee
--                   la IA (como antes). La IA copia cada número impreso y la suma
--                   la hace el servidor.
--   quantity_format 'numero' (como siempre) | 'cajas_sueltas' («1/3» = 1 caja y
--                   3 unidades sueltas).
--   knowledge       lo que la IA investigó del proveedor y sus facturas (con
--                   búsqueda en internet) y la persona revisó. Se le vuelve a dar
--                   en cada lectura.
--
-- 2) ai_invoice_jobs: las lecturas que corren en segundo plano. Kevin pidió que
--    la IA tenga tiempo libre para pensar; eso pasa de los 60 segundos que da
--    Vercel por llamada. La lectura se encarga a OpenAI en segundo plano y la
--    pantalla pregunta cada pocos segundos cómo va. La fila guarda de quién es
--    (empresa y usuario: nadie consulta la lectura de otro) y el resultado ya
--    procesado: si la respuesta se pierde en el camino y la pantalla vuelve a
--    preguntar, recibe la misma respuesta y NO se crea un segundo pedido.
--      status: creando | pendiente | procesando | listo | error
--    Las filas de más de 7 días se borran solas al crear otra.
--
-- Al desplegar: aplicar ANTES del push. El código nuevo funciona sin esta
-- migración (sin la tabla de trabajos, lee como la v4.1, dentro de los 60 s),
-- pero el código viejo no se entera de nada de esto, así que no hay apuro.
--
-- Aditivo puro. Rollback: revertir el commit. Las columnas y la tabla quedan
-- sin usar (o DROP TABLE ai_invoice_jobs).

ALTER TABLE supplier_invoice_models ADD COLUMN cost_parts TEXT;
ALTER TABLE supplier_invoice_models ADD COLUMN quantity_format TEXT NOT NULL DEFAULT 'numero';
ALTER TABLE supplier_invoice_models ADD COLUMN knowledge TEXT;

CREATE TABLE IF NOT EXISTS ai_invoice_jobs (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL,
    user_id INTEGER,
    mode TEXT NOT NULL,
    supplier_id INTEGER,
    response_id TEXT,
    params TEXT,
    status TEXT NOT NULL DEFAULT 'creando',
    result TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_invoice_jobs_company ON ai_invoice_jobs(company_id, created_at);
