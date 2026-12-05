-- Fondos v2: dónde está la plata del negocio.
--
-- EL PEDIDO. Kevin (4-dic-2026): que Fondos lleve toda la plata que entra por
-- ventas, no solo la que se anota a mano:
--   - el efectivo que cuenta cada cajera al cerrar su caja (la apertura sale
--     del efectivo de fondos y el cierre vuelve completo),
--   - lo vendido con cada datáfono, como plata por cobrar hasta que llega el
--     depósito,
--   - las transferencias de cada cuenta (Hilda, Kevin) por separado,
--   - la plata que entra de afuera (capital, préstamo) sin ser venta.
-- Y que cualquiera pueda «cuadrar» cuando quiera: anotar cuánto hay en cada
-- lugar y seguir desde ahí. Por mes, con lo que quedó pasando al mes siguiente.
--
-- LO QUE SE AGREGA.
--   finance_funds.kind        'manual' (como hasta ahora: caja chica, capital…),
--                             'cash' (el efectivo), 'bank' (una cuenta de
--                             transferencias), 'terminal' (un datáfono).
--   finance_funds.source_id   bank_accounts.id o payment_terminals.id; 0 en el
--                             efectivo. Un solo fondo por cada origen.
--   finance_fund_movements.subtype   capital | loan | other | owner |
--                             loan_payment | transfer | settle.
--   finance_fund_movements.group_id  Las filas que van juntas: un traspaso
--                             (sale de una, entra a otra) o el depósito de un
--                             datáfono. Se borran juntas.
--   finance_fund_movements.detail    JSON: en el depósito de un datáfono, qué
--                             días de venta cubre.
--   finance_fund_counts       Las cuadraturas: cuánto se contó en cada fondo y
--                             en qué momento. Desde ahí se sigue calculando.
--
-- NADA SE ESCRIBE EN LA VENTA NI EN EL CIERRE DE CAJA: los saldos se calculan
-- leyendo los cierres, las ventas y los abonos de encargos. Ver
-- api/_lib/fondosCuentas.js.
--
-- Al desplegar: el servidor funciona sin esta migración (Fondos se ve como
-- antes) y la usa apenas existe.
--
-- Aditivo. Rollback: revertir el commit; las columnas y la tabla quedan sin usar.

ALTER TABLE finance_funds ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE finance_funds ADD COLUMN source_id INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS idx_finance_funds_source
    ON finance_funds(company_id, kind, source_id) WHERE kind != 'manual';

ALTER TABLE finance_fund_movements ADD COLUMN subtype TEXT;
ALTER TABLE finance_fund_movements ADD COLUMN group_id TEXT;
ALTER TABLE finance_fund_movements ADD COLUMN detail TEXT;

CREATE INDEX IF NOT EXISTS idx_finance_fund_movements_group
    ON finance_fund_movements(company_id, group_id);

CREATE TABLE IF NOT EXISTS finance_fund_counts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id TEXT NOT NULL,
    fund_id INTEGER NOT NULL,
    batch_id TEXT NOT NULL,
    counted_at TEXT NOT NULL,
    counted_amount REAL NOT NULL DEFAULT 0,
    expected_amount REAL,
    created_by INTEGER,
    created_at TEXT NOT NULL,
    FOREIGN KEY(fund_id) REFERENCES finance_funds(id)
);

CREATE INDEX IF NOT EXISTS idx_finance_fund_counts_fund
    ON finance_fund_counts(company_id, fund_id, counted_at);
