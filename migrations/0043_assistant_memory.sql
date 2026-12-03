-- Asistente IA, Fase 2: memoria del negocio, recordatorios y conversaciones.
--
-- EL PEDIDO. Kevin (2-dic-2026): un asistente que conozca el negocio y le haga
-- acordar las cosas. Hasta acá olvidaba todo al salir de la pantalla.
--
--   assistant_notes      Lo que el dueño o un administrador le pidió recordar
--                        («acuérdate de que Coca-Cola viene los martes»). Es de la
--                        SUCURSAL: lo usa con todos los que usan el asistente ahí.
--                        Se guarda solo después de que la persona confirma.
--
--   assistant_reminders  «Recuérdame el viernes pagar la luz». Es de la PERSONA que
--                        lo pidió. due_day es el día de la empresa (AAAA-MM-DD) en
--                        que aparece; repeat: NULL, 'diario', 'semanal' o 'mensual',
--                        y repeat_from el primer día, que fija el día de la semana
--                        o del mes (posponer una vez no lo corre). Al marcar uno que
--                        se repite, due_day pasa a la próxima vez en vez de cerrarse. Por ahora aparece en la tarjeta del Dashboard y
--                        en el Asistente; el aviso con la app cerrada es la Fase 4.
--
--   assistant_chats      Las conversaciones, para que no se borren al salir. Son de
--                        la persona: nadie más las ve. id lo crea la pantalla (UUID)
--                        para guardar sin esperar una respuesta. messages es el JSON
--                        de lo que se ve, sin las fotos. Se guardan las 30 últimas.
--
-- Al desplegar: el servidor y la pantalla funcionan sin estas tablas (sin memoria,
-- sin recordatorios y sin guardar conversaciones) y las usan apenas existen.
--
-- Aditivo. Rollback: revertir el commit; las tablas quedan sin usar.

CREATE TABLE IF NOT EXISTS assistant_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_by INTEGER,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_notes_company ON assistant_notes(company_id);

CREATE TABLE IF NOT EXISTS assistant_reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    due_day TEXT NOT NULL,
    due_time TEXT,
    repeat TEXT,
    repeat_from TEXT,
    done_at TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_reminders_user ON assistant_reminders(company_id, user_id, done_at, due_day);

CREATE TABLE IF NOT EXISTS assistant_chats (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    messages TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_chats_user ON assistant_chats(company_id, user_id, updated_at);
