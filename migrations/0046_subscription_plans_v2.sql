-- Planes v2 en el catálogo de planes, para que se pueda aprobar un pago.
--
-- EL PROBLEMA. El 12-dic-2026 Kevin creó una sucursal ("veci 2"), pagó la
-- tarifa de sucursal adicional por transferencia y, al aprobarla en Admin →
-- Pagos, salió "SQLITE_CONSTRAINT: FOREIGN KEY constraint failed".
--
-- En poskem, `subscriptions.plan_id` tiene una llave foránea hacia
-- `subscription_plans(id)`, y esa tabla solo tiene los planes viejos 'monthly' y
-- 'yearly'. Los pagos de los planes v2 (julio 2026) traen 'standard',
-- 'professional' o 'branch_extra', así que el INSERT de la suscripción se
-- rechaza. Pasa al aprobar una transferencia (api/admin/actions.js) y pasaría
-- igual al confirmar un pago de Mercado Pago (api/webhook.js): los dos insertan
-- la suscripción con el plan del pago. Nunca se notó porque hasta hoy no se
-- había aprobado ningún pago en poskem (la tabla `subscriptions` está vacía).
--
-- demon-oficial no tiene esa llave foránea, pero se le agregan las mismas filas
-- para que las dos bases queden iguales.
--
-- CÓMO SE RESUELVE. Se agregan los planes que el cobro acepta (los mismos de
-- PLAN_PRICES en api/subscribe.js, incluidos los alias viejos). Ningún código lee
-- esta tabla: las filas existen solo para que la llave foránea las encuentre.
-- El precio es el mensual en CLP, de referencia; lo que se cobra lo sigue
-- decidiendo api/subscribe.js.
--
-- Solo datos, aditivo e idempotente (INSERT OR IGNORE). No toca código.
-- Rollback: DELETE FROM subscription_plans WHERE id IN (...) mientras ninguna
-- suscripción use esos planes.

INSERT OR IGNORE INTO subscription_plans (id, name, price, currency, frequency, description, is_active)
VALUES ('standard', 'Plan Standard', 15000, 'CLP', 'monthly', 'Planes v2', 1);

INSERT OR IGNORE INTO subscription_plans (id, name, price, currency, frequency, description, is_active)
VALUES ('professional', 'Plan Profesional', 30000, 'CLP', 'monthly', 'Planes v2', 1);

INSERT OR IGNORE INTO subscription_plans (id, name, price, currency, frequency, description, is_active)
VALUES ('branch_extra', 'Sucursal adicional', 20000, 'CLP', 'monthly', 'Planes v2', 1);

INSERT OR IGNORE INTO subscription_plans (id, name, price, currency, frequency, description, is_active)
VALUES ('basico', 'Plan Standard (alias)', 15000, 'CLP', 'monthly', 'Alias viejo de standard', 1);

INSERT OR IGNORE INTO subscription_plans (id, name, price, currency, frequency, description, is_active)
VALUES ('medium', 'Plan Profesional (alias)', 30000, 'CLP', 'monthly', 'Alias viejo de professional', 1);

INSERT OR IGNORE INTO subscription_plans (id, name, price, currency, frequency, description, is_active)
VALUES ('pro', 'Plan Profesional (alias)', 30000, 'CLP', 'monthly', 'Alias viejo de professional', 1);
