-- Traspasos de mercadería entre sucursales (Fase 1, 12-dic-2026).
--
-- QUÉ RESUELVE. Kevin abrió una segunda sucursal («veci 2», enlazada a la
-- principal) y quiere mandarle mercadería armando una lista como un pedido: lo
-- que sale se descuenta del stock de la sucursal que envía y se suma en la que
-- recibe. También quiere despachar a un destino que no es sucursal (otra persona
-- o negocio): ahí solo se descuenta y queda a quién se mandó.
--
-- Decisiones de Kevin (12-dic-2026):
--   · Entre sucursales de la MISMA cuenta (mismo RUT: es una sola empresa con
--     varias sucursales). Bodega aparte, más adelante.
--   · Dos etapas: Enviado (descuenta en origen, queda en tránsito) → Recibido
--     (suma en destino, con lo que de verdad llegó).
--   · Si el producto no existe en la sucursal que recibe, se crea solo, copiando
--     la ficha del origen (se busca por SKU).
--
-- TABLAS
--   stock_transfers       una fila por traspaso. `company_id` = sucursal que
--                         envía; `number` = correlativo por sucursal que envía.
--                         `dest_company_id` = sucursal que recibe, o NULL si el
--                         destino es externo (dest_name / dest_rut / dest_address).
--                         status: sent | received | cancelled.
--   stock_transfer_items  un renglón por producto. `quantity` en la unidad del
--                         producto (si se mandó en cajas, también se guarda la
--                         caja para el documento). `lots` = JSON de los lotes que
--                         salieron (vencimiento incluido) para recrearlos al
--                         recibir. `received_qty` y `dest_product_id` se llenan
--                         al recibir.
--
-- `client_key`: la pone el navegador y la repite en cada reintento, para que un
-- doble clic o una respuesta lenta no descuente dos veces (pasó con una compra
-- el 5-oct-2026, ver 0031).
--
-- PERMISOS: traspasos.view / .create / .receive / .cancel. Dueño y
-- Administrador los tienen siempre (el sistema no les pregunta). Al Bodeguero se
-- le dan ver, enviar y recibir, como al crear una empresa nueva.
--
-- Nada de venta, caja, SII, tienda, impresión ni sincronización offline lee
-- estas tablas. Aditivo puro. Rollback: revertir el commit; las tablas quedan
-- sin usar (o DROP TABLE stock_transfer_items; DROP TABLE stock_transfers).

CREATE TABLE IF NOT EXISTS stock_transfers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id TEXT NOT NULL,
    number INTEGER NOT NULL,
    dest_company_id TEXT,
    dest_name TEXT,
    dest_rut TEXT,
    dest_address TEXT,
    status TEXT NOT NULL DEFAULT 'sent',
    notes TEXT,
    items_count INTEGER NOT NULL DEFAULT 0,
    total_units REAL NOT NULL DEFAULT 0,
    total_cost REAL NOT NULL DEFAULT 0,
    sent_by INTEGER,
    sent_by_name TEXT,
    sent_at TEXT NOT NULL,
    received_by INTEGER,
    received_by_name TEXT,
    received_at TEXT,
    receive_notes TEXT,
    has_differences INTEGER NOT NULL DEFAULT 0,
    cancelled_by INTEGER,
    cancelled_by_name TEXT,
    cancelled_at TEXT,
    cancel_reason TEXT,
    client_key TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_transfers_number ON stock_transfers (company_id, number);

CREATE UNIQUE INDEX IF NOT EXISTS idx_stock_transfers_client_key
    ON stock_transfers (company_id, client_key) WHERE client_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_stock_transfers_dest ON stock_transfers (dest_company_id, status);

CREATE TABLE IF NOT EXISTS stock_transfer_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transfer_id INTEGER NOT NULL,
    company_id TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    product_id INTEGER NOT NULL,
    product_name TEXT NOT NULL,
    sku TEXT,
    unit TEXT,
    quantity REAL NOT NULL,
    cost REAL NOT NULL DEFAULT 0,
    presentation_name TEXT,
    presentation_units REAL,
    presentation_qty REAL,
    lots TEXT,
    dest_product_id INTEGER,
    received_qty REAL,
    created_in_dest INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_stock_transfer_items_transfer ON stock_transfer_items (transfer_id);

INSERT OR IGNORE INTO role_permissions (company_id, role, permission, granted)
SELECT DISTINCT company_id, 'Bodeguero', 'traspasos.view', 1 FROM role_permissions;

INSERT OR IGNORE INTO role_permissions (company_id, role, permission, granted)
SELECT DISTINCT company_id, 'Bodeguero', 'traspasos.create', 1 FROM role_permissions;

INSERT OR IGNORE INTO role_permissions (company_id, role, permission, granted)
SELECT DISTINCT company_id, 'Bodeguero', 'traspasos.receive', 1 FROM role_permissions;
