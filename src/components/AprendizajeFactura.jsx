import React, { useMemo, useState } from 'react';
import {
    BadgeCheck, AlertTriangle, MessageSquareText, Search, Columns3, ReceiptText, Building2, Landmark, Microscope, Send, Pencil,
    Calculator, ShieldCheck, ExternalLink, CircleHelp, ListChecks, Camera, ChevronDown, ChevronRight,
} from 'lucide-react';
import {
    validarFactura, calcularCostos, reglasDe, revisarDocumento, totalDe, porQueCuesta, prioridadDe, columnasDeLaSesion, NOMBRE_CONTROL,
} from '../lib/costoFactura';
import { reconstruirFactura, claveDePie } from '../lib/columnasFactura';
import CostosFactura from './CostosFactura';
import FacturaReconstruida from './FacturaReconstruida';
import EstructuraFactura from './EstructuraFactura';

// La sesión de aprendizaje de una factura de ejemplo (Facturas Fase 3a).
//
// Kevin, 18-dic-2026: que Luna no solo lea la factura sino que la comprenda,
// investigue lo que no conoce, pregunte lo que le falta y explique el costo de
// cada producto.
//
// Fase 3c, 19-dic-2026: «no quiero que el usuario lea todo el razonamiento
// interno para encontrar cuánto cuesta una botella». Arriba, breve: resumen ·
// comprobación · costo de cada producto · cómo se calcula · observaciones ·
// una pregunta. Lo detallado (cálculo completo y las dos validaciones,
// impuestos, fuentes, cómo se identificó cada producto, evidencia de lectura,
// lo tributario, lo que se guarda) queda en apartados plegados.
//
// Fase 3e, 21-dic-2026: la factura reconstruida con las columnas de ese
// proveedor y su estructura: qué función cumple cada columna y cada recuadro,
// también los que hoy van vacíos.
//
// Las cuentas se rehacen acá mismo con el mismo motor del servidor
// (src/lib/costoFactura.js): si la persona corrige un número a mano, las dos
// validaciones y la tabla cambian al instante.

const ESTADO_DOC = {
    ok: { texto: 'Coincide con lo impreso', color: 'green' },
    redondeo: { texto: 'Coincide, con diferencias de redondeo', color: 'green' },
    diferencias: { texto: 'Hay números que no coinciden', color: 'red' },
    sin_datos: { texto: 'Sin totales con qué comparar', color: 'amber' },
};
const ESTADO_ECO = {
    ok: { texto: 'El costo de cada producto está comprobado', color: 'green' },
    revision: { texto: 'Pendiente de revisión', color: 'amber' },
    necesita_usuario: { texto: 'Necesita información tuya', color: 'amber' },
};
const COLOR = {
    green: 'bg-green-500/10 border-green-500/30 text-green-400',
    amber: 'bg-amber-500/10 border-amber-500/30 text-amber-400',
    red: 'bg-red-500/10 border-red-500/30 text-red-400',
};
const INCOGNITA = { resuelta: 'Resuelta', investigando: 'Investigando', pregunta: 'Te pregunta', sin_resolver: 'Sin resolver' };
const PRIORIDAD = { bloqueante: 'Frena el costo', importante: 'Puede cambiar el costo', informativa: 'Informativa', irrelevante: 'Irrelevante' };
const RECUPERABLE = { si: 'Se recupera como crédito: no es costo', no: 'No se recupera: es costo', preguntar: 'Depende de tu empresa' };
const NATURALEZA = { precio: 'Precio', descuento: 'Descuento', cargo: 'Cargo', impuesto: 'Impuesto', informativo: 'Informativo', otro: 'Otro' };
const ES_COSTO = { si: 'Es costo', no: 'No es costo', depende: 'Depende' };

const Seccion = ({ titulo, icono: Icono, children, extra }) => (
    <div className="rounded-xl border border-[var(--glass-border)] p-3 sm:p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
            <p className="font-bold text-sm text-[var(--color-text)] flex items-center gap-2">
                {Icono && <Icono size={16} className="text-[var(--color-primary)] shrink-0" />}
                {titulo}
            </p>
            {extra}
        </div>
        {children}
    </div>
);

const Dato = ({ label, valor }) => (valor ? (
    <div className="min-w-0">
        <p className="text-[11px] text-[var(--color-text-muted)]">{label}</p>
        <p className="text-sm text-[var(--color-text)] break-words">{valor}</p>
    </div>
) : null);

const Enlace = ({ url, children }) => (
    <a href={url} target="_blank" rel="noopener noreferrer" className="text-blue-400 underline break-all inline-flex items-center gap-1">
        {children || url} <ExternalLink size={12} className="shrink-0" />
    </a>
);

/** El estado de la sesión: si quedó comprendida o qué la frena. */
function estadoDeSesion(v) {
    if (v.validado) return { texto: 'Comprendida y validada · lista para guardar', color: 'green', icono: BadgeCheck };
    if (v.economia.estado === 'necesita_usuario') return { texto: 'Luna necesita un dato tuyo', color: 'amber', icono: CircleHelp };
    return { texto: 'Pendiente de revisión', color: 'amber', icono: AlertTriangle };
}

/** Un apartado plegado: lo detallado está, pero no estorba (Fase 3c). */
const Plegable = ({ titulo, icono: Icono, children, abierto = false, cuenta = null }) => (
    <details open={abierto} className="group rounded-xl border border-[var(--glass-border)]">
        <summary className="min-h-11 px-3 sm:px-4 py-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden flex items-center gap-2 text-sm font-bold text-[var(--color-text)] select-none">
            <ChevronRight size={16} className="shrink-0 text-[var(--color-text-muted)] transition-transform group-open:rotate-90" />
            {Icono && <Icono size={16} className="shrink-0 text-[var(--color-primary)]" />}
            <span className="flex-1 min-w-0">{titulo}</span>
            {cuenta != null && <span className="text-xs font-normal text-[var(--color-text-muted)]">{cuenta}</span>}
        </summary>
        <div className="px-3 sm:px-4 pb-3 sm:pb-4 space-y-3">{children}</div>
    </details>
);

/** El nombre corto de un impuesto para la tabla: «IABA 18 %». */
const sigla = (x) => String(x.clave || '').toUpperCase().replace(/_/g, ' ');
const tasaTexto = (t) => (t == null ? '' : ` ${new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 }).format(t)} %`);

// Kevin, 19-dic-2026: «quiero que Veci sea inteligente al analizar, pero
// sencillo al responder». Primero lo útil —resumen, comprobación, el costo de
// cada producto, la cuenta, lo que importa y una pregunta—; lo demás, plegado.
const AprendizajeFactura = ({ sesion, plata, onCambiarLectura, onConversar, hayFoto, onSubirFoto }) => {
    const { lectura, comprension } = sesion;
    const v = useMemo(() => validarFactura({ lectura, comprension }), [lectura, comprension]);
    // Lo que cambió con la última respuesta de Luna: costo por unidad antes → ahora.
    const cambios = useMemo(() => {
        if (!sesion.anterior) return [];
        const antes = calcularCostos(revisarDocumento(lectura).lineas, reglasDe(sesion.anterior)).filas;
        const de = (f) => f?.costoUnidadCompra ?? f?.costoUnidad ?? f?.costoCompra ?? f?.costo;
        return v.calculo.filas
            .map((f, i) => ({ descripcion: f.descripcion, antes: de(antes[i]), ahora: de(f) }))
            .filter((c) => c.antes != null && c.ahora != null && Math.abs(c.antes - c.ahora) >= 0.01);
    }, [sesion.anterior, lectura, v]);
    const observaciones = useMemo(() => [...new Set([
        ...(lectura.avisos || []),
        ...(comprension.observaciones || []),
        ...(v.economia.observaciones || []).map((o) => o.texto),
        ...(v.economia.avisos || []),
    ].filter(Boolean))], [lectura, comprension, v]);
    // La factura tal cual y su estructura (la misma que se guarda en el modelo).
    const columnas = useMemo(() => columnasDeLaSesion({ lectura, comprension }), [lectura, comprension]);
    const factura = useMemo(() => reconstruirFactura({
        columnas: columnas.map(({ vacia: _v, ...c }) => c),
        renglones: lectura.renglones,
        pie: [
            ...(lectura.totales || []).filter((t) => !t.apartado).map((t) => ({ etiqueta: t.etiqueta, valor: t.valor, clave: t.clave })),
            ...(lectura.vacios || []).map((e) => ({ etiqueta: e, texto: '', clave: claveDePie(e) })),
        ],
    }), [columnas, lectura]);
    const estructura = useMemo(() => {
        const dicho = new Map((comprension.pie || []).map((x) => [x.etiqueta, x]));
        const recuadro = (etiqueta, clave, vacio) => ({
            etiqueta, clave: vacio ? (dicho.get(etiqueta)?.clave || claveDePie(etiqueta)) : clave, explicacion: dicho.get(etiqueta)?.explicacion, ...(vacio ? { vacio } : {}),
        });
        const leyoBien = v.documento.estado === 'ok' || v.documento.estado === 'redondeo';
        return {
            columnas: columnas.map((c) => ({ ...c, estado: c.campo === 'desconocida' ? 'detectada' : c.campo === 'cargo' && c.enCosto === 'depende' ? 'pendiente' : c.conDatos && leyoBien ? 'verificada' : (c.fuente ? 'investigada' : 'interpretada') })),
            pie: [...(lectura.totales || []).map((t) => recuadro(t.etiqueta, t.clave, Boolean(t.apartado))), ...(lectura.vacios || []).map((e) => recuadro(e, null, true))],
            encabezado: lectura.encabezado || [],
        };
    }, [columnas, lectura, comprension, v]);
    const estado = estadoDeSesion(v);
    const Icono = estado.icono;
    const doc = lectura.documento || {};
    const conocimiento = conocimientoAGuardar(comprension.conocimiento);
    const fuentes = comprension.fuentes || [];
    const investigaciones = comprension.investigaciones || [];

    return (
        <div className="space-y-4">
            <div className={`flex gap-3 p-3 rounded-xl border text-sm ${COLOR[estado.color]}`}>
                <Icono size={18} className="shrink-0 mt-0.5" />
                <div className="min-w-0 space-y-1">
                    <p className="font-bold">{estado.texto}</p>
                    {!v.validado && v.economia.pendientes.length > 0 && (
                        <ul className="text-[var(--color-text)] space-y-0.5">
                            {v.economia.pendientes.map((p, i) => <li key={i} className="break-words">· {p.texto}</li>)}
                        </ul>
                    )}
                    {!v.validado && v.documento.estado === 'diferencias' && (
                        <p className="text-[var(--color-text)]">Hay números de la lectura que no coinciden con lo impreso: revísalos en «Ver cálculo completo».</p>
                    )}
                </div>
            </div>

            {/* 1 · Resumen */}
            <Seccion titulo="Resumen" icono={Building2}>
                <p className="text-sm text-[var(--color-text)] break-words">
                    <strong>{doc.emisor || 'Proveedor'}</strong>
                    {doc.numero && ` · ${doc.tipo || 'Factura'} N° ${doc.numero}`}
                    {doc.fecha && ` · ${doc.fecha}`}
                </p>
                {comprension.mensaje && <p className="text-sm text-[var(--color-text)] whitespace-pre-wrap break-words">{comprension.mensaje}</p>}
            </Seccion>

            {/* La factura, con cada número en su columna */}
            <Seccion titulo="Así quedó la factura" icono={ReceiptText}>
                <FacturaReconstruida factura={factura} plata={plata} conFuncion={false} />
            </Seccion>

            {/* 2 · Comprobación */}
            <Comprobacion v={v} lectura={lectura} plata={plata} />

            {/* 3 · Costos por producto */}
            <Seccion titulo="Costo de cada producto" icono={Calculator}>
                <CostosBreves calculo={v.calculo} plata={plata} />
            </Seccion>

            {/* 4 · La cuenta */}
            {comprension.costo?.explicacion && (
                <Seccion titulo="Cómo se calcula" icono={Calculator}>
                    <p className="text-sm text-[var(--color-text)] break-words">{comprension.costo.explicacion}</p>
                </Seccion>
            )}

            {/* La estructura: lo que se aprende para todas las facturas de este tipo */}
            <Seccion titulo="Estructura de la factura" icono={Columns3}>
                <p className="text-xs text-[var(--color-text-muted)]">
                    Todas sus columnas quedan en el modelo, también las que hoy vienen vacías. Si alguna está mal entendida, díselo a Luna más abajo.
                </p>
                <EstructuraFactura aprendizaje={estructura} />
            </Seccion>

            {/* 5 · Observaciones */}
            {observaciones.length > 0 && (
                <Seccion titulo="Observaciones" icono={AlertTriangle}>
                    <ul className="text-sm text-[var(--color-text)] space-y-1">
                        {observaciones.map((o, i) => <li key={i} className="break-words">· {o}</li>)}
                    </ul>
                </Seccion>
            )}

            {/* 6 · Una pregunta, y la conversación */}
            <Conversacion sesion={sesion} onConversar={onConversar} hayFoto={hayFoto} onSubirFoto={onSubirFoto} cambios={cambios} plata={plata} />

            {/* Lo detallado, plegado */}
            <div className="space-y-2">
                <Plegable titulo="Ver cálculo completo" icono={Calculator} abierto={v.documento.estado === 'diferencias'}>
                    <CostosFactura calculo={v.calculo} plata={plata} />
                    <Validaciones v={v} plata={plata} lectura={lectura} onCambiarLectura={onCambiarLectura} />
                </Plegable>

                {(comprension.impuestos || []).length > 0 && (
                    <Plegable titulo="Ver detalle de impuestos" icono={Landmark} cuenta={comprension.impuestos.length}>
                        {comprension.impuestos.map((imp) => {
                            const r = v.economia.impuestos.find((x) => x.clave === imp.clave);
                            return (
                                <div key={imp.clave} className="rounded-lg bg-[var(--glass-bg)] p-3 space-y-2 text-xs">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <p className="font-bold text-sm text-[var(--color-text)]">{imp.nombre}</p>
                                        {imp.verificado
                                            ? <span className="px-2 py-0.5 rounded-full bg-green-500/15 text-green-400">Verificado en fuente oficial</span>
                                            : <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400">Sin verificar</span>}
                                    </div>
                                    {imp.ley && <p className="text-[var(--color-text-muted)] break-words">{imp.ley}</p>}
                                    {imp.tasas?.length > 0 && (
                                        <ul className="space-y-1">
                                            {imp.tasas.map((t, i) => (
                                                <li key={i} className="text-[var(--color-text)] break-words">
                                                    <strong>{t.tasa} %</strong>: {t.aplicaA} {t.fuente && <Enlace url={t.fuente}>fuente</Enlace>}
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                    {r && (
                                        <p className={r.ok ? 'text-green-400' : 'text-red-400'}>
                                            {r.metodo === 'impreso' ? 'Impreso en cada renglón' : `Repartido con la tasa de cada producto (${r.productos})`}:
                                            {' '}{plata(r.repartido)}{r.impreso != null ? ` · la factura dice ${plata(r.impreso)}` : ' · la factura no trae el total'}
                                            {r.ok ? ' ✓' : r.impreso != null ? ` · diferencia ${plata(r.diferencia)}` : ''}
                                        </p>
                                    )}
                                    <p className="text-[var(--color-text)] break-words">
                                        <strong>{RECUPERABLE[imp.recuperable]}.</strong> {imp.porQueRecuperable}
                                    </p>
                                </div>
                            );
                        })}
                    </Plegable>
                )}

                {(fuentes.length > 0 || investigaciones.length > 0 || (sesion.busquedas || []).length > 0) && (
                    <Plegable titulo="Ver fuentes consultadas" icono={Search} cuenta={fuentes.length || null}>
                        {investigaciones.map((x, i) => (
                            <div key={i} className="rounded-lg bg-[var(--glass-bg)] p-2 text-xs space-y-0.5 break-words">
                                <p className="font-bold text-[var(--color-text)]">{x.pregunta}</p>
                                {x.datoFactura && <p className="text-[var(--color-text-muted)]">En la factura: {x.datoFactura}</p>}
                                {x.afectaCosto && <p className="text-[var(--color-text-muted)]">Para el costo: {x.afectaCosto}</p>}
                                {x.resultado && <p className="text-[var(--color-text)]">{x.resultado}</p>}
                                {x.fuentes?.map((u, k) => <p key={k}>· <Enlace url={u} /></p>)}
                            </div>
                        ))}
                        {fuentes.length > 0 && (
                            <div className="text-xs space-y-1">
                                {fuentes.map((f, i) => <p key={i}>· <Enlace url={f.url}>{f.titulo || f.url}</Enlace></p>)}
                            </div>
                        )}
                        {(sesion.busquedas || []).length > 0 && (
                            <div className="text-xs text-[var(--color-text-muted)] space-y-1">
                                <p className="font-bold">Lo que buscó en internet ({sesion.busquedas.length})</p>
                                {sesion.busquedas.map((b, i) => <p key={i} className="break-all">· {b}</p>)}
                            </div>
                        )}
                    </Plegable>
                )}

                <Plegable titulo="Ver cómo se identificó cada producto" icono={ListChecks} cuenta={v.calculo.filas.length}>
                    <ul className="space-y-2 text-xs">
                        {v.calculo.filas.map((f) => {
                            const r = (comprension.renglones || []).find((x) => x.renglon === f.renglon);
                            const l = (v.documento.lineas || [])[f.renglon - 1] || {};
                            return (
                                <li key={f.renglon} className="rounded-lg bg-[var(--glass-bg)] p-2 space-y-0.5 break-words">
                                    <p className="font-bold text-[var(--color-text)]">{f.renglon}. {f.descripcion}</p>
                                    <p className="text-[var(--color-text-muted)]">
                                        {l.empaque ? `Impreso «${l.empaque}»` : 'Sin armado impreso'}
                                        {f.porCaja ? ` → ${f.porCaja} unidades por caja` : (f.medida ? ` → se mide en ${f.medida}` : ' → sin saber cuántas trae')}
                                    </p>
                                    {(r?.impuestos || []).map((x, k) => (
                                        <p key={k} className="text-[var(--color-text)]">{sigla(x)}{tasaTexto(x.tasa)}{x.motivo ? `: ${x.motivo}` : ''}</p>
                                    ))}
                                </li>
                            );
                        })}
                    </ul>
                </Plegable>

                <Plegable titulo="Ver evidencia de lectura" icono={Camera}>
                    <EvidenciaLectura lectura={lectura} plata={plata} />
                </Plegable>

                <Plegable titulo="Ver observaciones tributarias" icono={Microscope}>
                    <ObservacionesTributarias comprension={comprension} plata={plata} />
                </Plegable>

                {conocimiento.length > 0 && (
                    <Plegable titulo="Ver lo que se guarda como conocimiento" icono={ListChecks}>
                        {conocimiento.map(([titulo, l]) => (
                            <div key={titulo} className="text-xs space-y-0.5">
                                <p className="font-bold text-[var(--color-text)]">{titulo}</p>
                                {l.map((x, i) => <p key={i} className="text-[var(--color-text)] break-words">· {x}</p>)}
                            </div>
                        ))}
                        <p className="text-xs text-[var(--color-text-muted)]">
                            Lo que está «sin verificar» se guarda marcado así. Las equivalencias con tu catálogo se aprenden al cargar las facturas.
                        </p>
                    </Plegable>
                )}
            </div>
        </div>
    );
};

/** Lo que se pagó, en partes, y si cuadra con el total impreso. */
const Comprobacion = ({ v, lectura, plata }) => {
    const filas = v.calculo.filas;
    const t = v.calculo.totales;
    const conLista = filas.length > 0 && filas.every((f) => f.lista != null);
    const mercaderia = conLista ? filas.reduce((s, f) => s + f.lista, 0) : t.neto;
    const descuentos = conLista ? filas.reduce((s, f) => s + (f.descuento || 0), 0) : 0;
    const otros = totalDe(lectura.totales, 'otro_cargo') || 0;
    const total = totalDe(lectura.totales, 'total');
    const e = v.economia.explicado;
    const lineas = [
        ['Mercadería', mercaderia],
        descuentos > 0.5 ? ['Descuentos', -descuentos] : null,
        t.fletes > 0 ? ['Flete', t.fletes] : null,
        otros > 0 ? ['Otros cargos', otros] : null,
        ...v.economia.impuestos.map((i) => [`${i.nombre}${i.tasas.length ? ` (${i.tasas.join(' % y ')} %)` : ''}`, i.repartido, i.ok]),
    ].filter(Boolean);
    return (
        <Seccion titulo="Comprobación" icono={ShieldCheck}>
            <div className="text-sm space-y-1 text-[var(--color-text)]">
                {lineas.map(([nombre, monto, ok], i) => (
                    <div key={i} className="flex justify-between gap-3">
                        <span className="min-w-0 break-words">{nombre}{ok === false && <span className="text-red-400"> · no da con lo impreso</span>}</span>
                        <span className="tabular-nums whitespace-nowrap">{plata(monto)}</span>
                    </div>
                ))}
                {total != null && (
                    <div className="flex justify-between gap-3 border-t border-[var(--glass-border)] pt-1 font-bold">
                        <span>Total pagado</span><span className="tabular-nums whitespace-nowrap">{plata(total)}</span>
                    </div>
                )}
            </div>
            {e ? (
                <p className={`text-xs ${e.ok ? 'text-green-400' : 'text-red-400'}`}>
                    {e.ok
                        ? `✓ Cuadra: cada peso de los ${plata(e.factura)} quedó en algún producto.`
                        : `✗ No cuadra: ${plata(Math.abs(e.diferencia))} ${e.diferencia > 0 ? 'no quedaron en ningún producto' : 'quedaron de más'}.`}
                </p>
            ) : (
                <p className="text-xs text-[var(--color-text-muted)]">La factura no trae un total a pagar con qué comparar.</p>
            )}
        </Seccion>
    );
};

/**
 * El costo de cada producto, corto: cajas, unidades por caja, valor del pack,
 * el impuesto que le toca y el costo por unidad. El costo de compra primero
 * (con lo que se pagó); si un impuesto depende de la empresa, también el costo
 * si se recupera. Tocando un producto se abre su cuenta.
 */
const CostosBreves = ({ calculo, plata }) => {
    const [abierto, setAbierto] = useState(null);
    const filas = calculo?.filas || [];
    if (!filas.length) return null;
    const t = calculo.totales;
    const enDuda = filas.some((f) => f.pendientes > 0);
    const continua = (f) => ['kg', 'g', 'litro', 'metro'].includes(f.medida);
    return (
        <div className="space-y-2">
            <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
                <table className={`w-full text-xs ${enDuda ? 'min-w-[640px]' : 'min-w-[540px]'}`}>
                    <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                        <tr>
                            <th className="p-2 text-left font-medium">Producto</th>
                            <th className="p-2 text-right font-medium">Cant.</th>
                            <th className="p-2 text-right font-medium">Unid. por caja</th>
                            <th className="p-2 text-right font-medium">Valor del pack</th>
                            <th className="p-2 text-right font-medium">Impuesto</th>
                            <th className="p-2 text-right font-medium">Costo unitario</th>
                            {enDuda && <th className="p-2 text-right font-medium">Si lo recuperas</th>}
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-border)]">
                        {filas.map((f) => {
                            const aca = abierto === f.renglon;
                            const q = f.cantidad > 0 && !f.sueltas && !continua(f) ? f.cantidad : null;
                            const flete = f.cargos.filter((c) => c.esCosto).reduce((s, c) => s + c.monto, 0);
                            const pack = f.neto != null && q ? (f.neto + flete) / q : null;
                            const imps = f.impuestos.filter((x) => x.recuperable !== 'si');
                            const unidad = f.costoUnidadCompra ?? f.costoUnidad;
                            const por = continua(f) ? ` / ${f.medida}` : '';
                            return (
                                <React.Fragment key={f.renglon}>
                                    <tr className="cursor-pointer hover:bg-[var(--glass-bg)]" onClick={() => setAbierto(aca ? null : f.renglon)}>
                                        <td className="p-2">
                                            <span className="flex items-start gap-1">
                                                {aca
                                                    ? <ChevronDown size={14} className="shrink-0 mt-0.5 text-[var(--color-primary)]" />
                                                    : <ChevronRight size={14} className="shrink-0 mt-0.5 text-[var(--color-text-muted)]" />}
                                                <span className="break-words">{f.descripcion}</span>
                                            </span>
                                        </td>
                                        <td className="p-2 text-right whitespace-nowrap">{f.cantidad}{f.sueltas ? ` + ${f.sueltas}` : ''}{continua(f) ? ` ${f.medida}` : ''}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{f.porCaja ?? '—'}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{pack != null ? plata(pack) : (f.neto != null ? plata(f.neto + flete) : '—')}</td>
                                        <td className="p-2 text-right">
                                            {imps.length ? imps.map((x, k) => (
                                                <span key={k} className="block whitespace-nowrap" title={x.nombre}>
                                                    {sigla(x)}{tasaTexto(x.tasa)} · {plata(q ? x.monto / q : x.monto)}
                                                </span>
                                            )) : '—'}
                                        </td>
                                        <td className="p-2 text-right whitespace-nowrap font-bold">{unidad != null ? `${plata(unidad)}${por}` : '—'}</td>
                                        {enDuda && (
                                            <td className="p-2 text-right whitespace-nowrap text-[var(--color-text-muted)]">
                                                {f.pendientes > 0 && f.costoUnidad != null ? `${plata(f.costoUnidad)}${por}` : '—'}
                                            </td>
                                        )}
                                    </tr>
                                    {aca && (
                                        <tr className="bg-[var(--glass-bg)]">
                                            <td colSpan="7" className="p-3">
                                                <ol className="space-y-1 list-decimal list-inside text-[var(--color-text)]">
                                                    {f.pasos.map((p, i) => <li key={i} className="break-words">{p}</li>)}
                                                </ol>
                                                <p className="mt-2 text-[var(--color-text)] font-medium break-words">{porQueCuesta(f)}</p>
                                            </td>
                                        </tr>
                                    )}
                                </React.Fragment>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            <p className="text-xs text-[var(--color-text-muted)]">
                Costo de compra de la factura: <strong className="text-[var(--color-text)]">{plata(t.costoCompra ?? t.costo)}</strong>. Toca un producto para ver su cuenta.
                {t.recuperables > 0 && ` El IVA (${plata(t.recuperables)}) no está en el costo: se recupera como crédito.`}
                {filas.some((f) => f.costo != null && f.costoUnidadCompra == null) && ' Sin saber cuántas unidades trae la caja, no hay costo por unidad.'}
            </p>
        </div>
    );
};

/** De dónde salió cada número: lo leído, con su lugar en el papel. */
const EvidenciaLectura = ({ lectura, plata }) => {
    const doc = lectura.documento || {};
    return (
        <div className="space-y-3 text-xs">
            {lectura.orientacion && <p className="text-[var(--color-text-muted)] break-words">{lectura.orientacion}</p>}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                <Dato label="Emisor" valor={doc.emisor} />
                <Dato label="RUT" valor={doc.rutEmisor} />
                <Dato label="Documento" valor={[doc.tipo, doc.numero && `N° ${doc.numero}`].filter(Boolean).join(' ')} />
                <Dato label="Fecha" valor={doc.fecha} />
                <Dato label="Moneda" valor={[doc.moneda, doc.pais].filter(Boolean).join(' · ')} />
                <Dato label="Operación" valor={doc.operacion} />
            </div>
            {doc.leyendas?.length > 0 && (
                <ul className="text-[var(--color-text-muted)] space-y-0.5">
                    {doc.leyendas.map((l, i) => <li key={i} className="break-words">«{l}»</li>)}
                </ul>
            )}
            <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
                <table className="w-full min-w-[420px]">
                    <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                        <tr><th className="p-2 text-left font-medium">Total del pie</th><th className="p-2 text-right font-medium">Leído</th><th className="p-2 text-left font-medium">Dónde está impreso</th></tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--glass-border)]">
                        {(lectura.totales || []).map((t, i) => (
                            <tr key={i}>
                                <td className="p-2 font-mono break-words">
                                    {t.etiqueta}
                                    {t.apartado && <span className="block font-sans text-amber-400">Apartado: no entra en el total</span>}
                                </td>
                                <td className="p-2 text-right whitespace-nowrap">
                                    {t.clave === 'informativo' && !t.apartado ? new Intl.NumberFormat('es-CL', { maximumFractionDigits: 2 }).format(t.valor) : plata(t.valor)}
                                    {t.dudoso ? ' ?' : ''}
                                </td>
                                <td className="p-2 text-[var(--color-text-muted)] break-words">{t.evidencia || '—'}</td>
                            </tr>
                        ))}
                        {(lectura.vacios || []).map((e, i) => (
                            <tr key={`v${i}`}>
                                <td className="p-2 font-mono break-words">{e}</td>
                                <td className="p-2 text-right text-[var(--color-text-muted)]">vacío</td>
                                <td className="p-2 text-[var(--color-text-muted)]">Impreso sin monto</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {(lectura.columnas || []).length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
                    <table className="w-full min-w-[420px]">
                        <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                            <tr><th className="p-2 text-left font-medium">Columna</th><th className="p-2 text-left font-medium">Qué trae</th></tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--glass-border)]">
                            {lectura.columnas.map((c, i) => (
                                <tr key={i}><td className="p-2 font-mono whitespace-nowrap">{c.encabezado}</td><td className="p-2">{c.contiene}</td></tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </div>
    );
};

/** Lo tributario y lo que Luna dejó anotado: para consultar, no para leer siempre. */
const ObservacionesTributarias = ({ comprension, plata }) => {
    const op = comprension.operacion || {};
    const incognitas = comprension.incognitas || [];
    const conceptos = comprension.conceptos || [];
    const tributario = comprension.conocimiento?.tributario || [];
    if (!op.regimen && !op.explicacion && !incognitas.length && !conceptos.length && !tributario.length) {
        return <p className="text-xs text-[var(--color-text-muted)]">No quedó nada tributario por anotar.</p>;
    }
    return (
        <div className="space-y-3 text-xs">
            {op.tipo && <p className="text-[var(--color-text)] break-words"><strong>Operación:</strong> {op.tipo}</p>}
            {op.regimen && <p className="text-[var(--color-text)] break-words"><strong>Régimen:</strong> {op.regimen}</p>}
            {op.explicacion && <p className="text-[var(--color-text-muted)] break-words">{op.explicacion}</p>}
            {tributario.length > 0 && (
                <div className="space-y-0.5">
                    <p className="font-bold text-[var(--color-text)]">Reglas tributarias</p>
                    {tributario.map((t, i) => <p key={i} className="text-[var(--color-text)] break-words">· {t.regla}{t.verificado ? '' : ' (sin verificar)'}</p>)}
                </div>
            )}
            {conceptos.length > 0 && (
                <div className="space-y-1">
                    <p className="font-bold text-[var(--color-text)]">Conceptos de la factura</p>
                    {conceptos.map((c, i) => (
                        <p key={i} className="break-words">
                            <span className="font-bold text-[var(--color-text)]">{c.nombre}</span>
                            {c.valor != null && <span className="text-[var(--color-text-muted)]"> · {plata(c.valor)}</span>}
                            <span className="text-[var(--color-text-muted)]"> · {NATURALEZA[c.naturaleza]} · {ES_COSTO[c.esCosto]}</span>
                            <span className="block text-[var(--color-text)]">{c.explicacion}</span>
                        </p>
                    ))}
                </div>
            )}
            {incognitas.length > 0 && (
                <div className="space-y-1">
                    <p className="font-bold text-[var(--color-text)]">Lo que Luna anotó</p>
                    {incognitas.map((x, i) => {
                        const prioridad = prioridadDe(x);
                        return (
                            <div key={i} className="rounded-lg bg-[var(--glass-bg)] p-2 space-y-0.5 break-words">
                                <p className="flex flex-wrap items-center gap-2">
                                    <span className="font-bold text-[var(--color-text)]">{x.concepto}</span>
                                    <span className={`px-2 py-0.5 rounded-full ${x.estado === 'resuelta' ? 'bg-green-500/15 text-green-400' : 'bg-amber-500/15 text-amber-400'}`}>{INCOGNITA[x.estado]}</span>
                                    {x.estado !== 'resuelta' && (
                                        <span className={`px-2 py-0.5 rounded-full ${prioridad === 'bloqueante' ? 'bg-red-500/15 text-red-400' : 'bg-[var(--glass-bg)] text-[var(--color-text-muted)]'}`}>{PRIORIDAD[prioridad]}</span>
                                    )}
                                </p>
                                {x.queSeSabe && <p className="text-[var(--color-text)]">Se sabe: {x.queSeSabe}</p>}
                                {x.estado !== 'resuelta' && x.queFalta && <p className="text-[var(--color-text)]">Falta: {x.queFalta}</p>}
                                {x.resolucion && <p className="text-green-400">{x.resolucion}</p>}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
};

const Conversacion = ({ sesion, onConversar, hayFoto, onSubirFoto, cambios, plata }) => {
    const [texto, setTexto] = useState('');
    const [correccion, setCorreccion] = useState('');
    // Una pregunta a la vez (Fase 3c). Las sesiones de antes podían traer varias.
    const preguntas = (sesion.comprension.preguntas || []).slice(0, 1);
    const historial = sesion.historial || [];
    const enviar = (t, tipo) => {
        if (!t.trim()) return;
        onConversar(t.trim(), tipo);
    };
    return (
        <Seccion titulo={preguntas.length ? 'Luna te pregunta' : 'Conversa con Luna sobre esta factura'} icono={MessageSquareText}>
            {historial.length > 0 && (
                <details className="text-xs">
                    <summary className="min-h-9 cursor-pointer text-[var(--color-text-muted)] flex items-center">Ver la conversación ({historial.length})</summary>
                    <div className="space-y-2 max-h-80 overflow-y-auto pr-1 mt-2">
                        {historial.map((h, i) => (
                            <div key={i} className={`flex ${h.de === 'persona' ? 'justify-end' : 'justify-start'}`}>
                                <div className={`max-w-[90%] rounded-xl px-3 py-2 text-sm whitespace-pre-wrap break-words ${h.de === 'persona'
                                    ? 'bg-[var(--color-primary)]/15 text-[var(--color-text)]'
                                    : 'bg-[var(--glass-bg)] text-[var(--color-text)]'}`}>
                                    {h.de === 'persona' && h.tipo === 'correccion' && <p className="text-[11px] text-amber-400 font-bold">Corrección</p>}
                                    {h.texto}
                                </div>
                            </div>
                        ))}
                    </div>
                </details>
            )}

            {cambios.length > 0 && (
                <div className="text-xs rounded-lg bg-blue-500/10 border border-blue-500/30 p-2 space-y-0.5">
                    <p className="font-bold text-blue-400">Lo que cambió con tu último mensaje</p>
                    {cambios.map((c, i) => <p key={i} className="text-[var(--color-text)] break-words">· {c.descripcion}: {plata(c.antes)} → {plata(c.ahora)}</p>)}
                </div>
            )}

            {preguntas.length > 0 && (
                <div className="space-y-2">
                    {preguntas.map((p, i) => (
                        <div key={i} className={`rounded-lg border p-3 text-sm space-y-2 ${p.cambiaElCosto === false ? 'border-[var(--glass-border)]' : 'border-amber-500/30 bg-amber-500/10'}`}>
                            <p className="font-bold text-[var(--color-text)] flex gap-2">
                                <CircleHelp size={16} className={`${p.cambiaElCosto === false ? 'text-[var(--color-text-muted)]' : 'text-amber-400'} shrink-0 mt-0.5`} />{p.pregunta}
                            </p>
                            {p.cambiaElCosto === false && <p className="text-xs text-[var(--color-text-muted)]">No cambia el costo: puedes contestarla ahora o más adelante.</p>}
                            {p.porque && <p className="text-xs text-[var(--color-text-muted)]">{p.porque}</p>}
                            {p.opciones?.length > 0 && (
                                <div className="flex flex-wrap gap-2">
                                    {p.opciones.map((o, k) => (
                                        <button
                                            key={k}
                                            type="button"
                                            onClick={() => setTexto(`Sobre «${p.pregunta}»: ${o}`)}
                                            className="min-h-9 px-3 rounded-lg border border-[var(--glass-border)] text-xs text-[var(--color-text)] hover:bg-[var(--glass-bg)]"
                                        >
                                            {o}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            )}

            {hayFoto ? (
                <>
                    <textarea
                        value={texto}
                        onChange={(e) => setTexto(e.target.value)}
                        maxLength={2000}
                        rows={3}
                        className="glass-input w-full"
                        placeholder={preguntas.length ? 'Contesta a Luna con tus palabras' : 'Pregúntale o cuéntale algo de esta factura'}
                    />
                    <button
                        type="button"
                        onClick={() => { enviar(texto, 'respuesta'); setTexto(''); }}
                        disabled={!texto.trim()}
                        className="min-h-11 px-4 rounded-lg bg-[var(--color-primary)] text-black text-sm font-bold disabled:opacity-40 flex items-center justify-center gap-2"
                    >
                        <Send size={16} /> Enviar a Luna
                    </button>
                    <div className="pt-2 border-t border-[var(--glass-border)] space-y-2">
                        <p className="text-sm font-bold text-[var(--color-text)]">Explícale más</p>
                        <p className="text-xs text-[var(--color-text-muted)]">
                            Si entendió algo mal, dilo con tus palabras. Luna vuelve a mirar la factura, investiga y te muestra qué cambió.
                        </p>
                        <textarea
                            value={correccion}
                            onChange={(e) => setCorreccion(e.target.value)}
                            maxLength={2000}
                            rows={2}
                            className="glass-input w-full"
                            placeholder="Ej: No estás considerando el CIF ni el impuesto adicional."
                        />
                        <button
                            type="button"
                            onClick={() => { enviar(correccion, 'correccion'); setCorreccion(''); }}
                            disabled={!correccion.trim()}
                            className="min-h-11 px-4 rounded-lg bg-blue-500/20 border border-blue-500/40 text-blue-300 text-sm font-bold disabled:opacity-40 flex items-center justify-center gap-2"
                        >
                            <MessageSquareText size={16} /> Corregir a Luna
                        </button>
                    </div>
                </>
            ) : (
                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <p className="text-xs text-[var(--color-text-muted)] flex-1">Para conversar, Luna necesita ver la factura: súbela otra vez.</p>
                    <button
                        type="button"
                        onClick={onSubirFoto}
                        className="min-h-11 px-4 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] text-sm font-bold hover:bg-[var(--glass-bg)] flex items-center justify-center gap-2"
                    >
                        <Camera size={16} /> Subir la factura
                    </button>
                </div>
            )}
        </Seccion>
    );
};

/** Las dos validaciones, separadas: que los totales den no prueba que el costo esté bien. */
const Validaciones = ({ v, plata, lectura, onCambiarLectura }) => {
    const [aMano, setAMano] = useState(false);
    const doc = ESTADO_DOC[v.documento.estado];
    const eco = ESTADO_ECO[v.economia.estado];
    return (
        <Seccion titulo="Validación" icono={ShieldCheck}>
            <p className="text-xs text-[var(--color-text-muted)]">
                Son dos revisiones distintas: que la lectura coincida con lo impreso no significa que el costo esté bien armado.
            </p>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                <div className={`rounded-lg border p-3 space-y-2 ${COLOR[doc.color]}`}>
                    <p className="font-bold text-sm">A · Lectura contra lo impreso</p>
                    <p className="text-xs text-[var(--color-text)]">{doc.texto}</p>
                    {v.documento.controles.length > 0 && (
                        <div className="overflow-x-auto">
                            <table className="w-full text-xs min-w-[300px] text-[var(--color-text)]">
                                <thead className="text-[var(--color-text-muted)]">
                                    <tr>
                                        <th className="py-1 text-left font-medium">Control</th>
                                        <th className="py-1 text-right font-medium">Factura</th>
                                        <th className="py-1 text-right font-medium">Leído</th>
                                        <th className="py-1 w-6" />
                                    </tr>
                                </thead>
                                <tbody>
                                    {v.documento.controles.map((c) => (
                                        <tr key={c.clave}>
                                            <td className="py-1">{NOMBRE_CONTROL[c.clave] || c.clave}</td>
                                            <td className="py-1 text-right whitespace-nowrap">{plata(c.factura)}</td>
                                            <td className="py-1 text-right whitespace-nowrap">{plata(c.calculado)}</td>
                                            <td className={`py-1 text-right ${c.nivel === 'error' ? 'text-red-400' : c.nivel === 'redondeo' ? 'text-amber-400' : 'text-green-400'}`}>
                                                {c.nivel === 'ok' ? '✓' : c.nivel === 'redondeo' ? '≈' : '✗'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                    {v.documento.renglones.map((p, i) => (
                        <p key={i} className="text-xs text-[var(--color-text)] break-words">
                            · Renglón {p.renglon} ({p.descripcion}):{' '}
                            {p.tipo === 'neto' ? `precio × cantidad da ${plata(p.esperado)} y el neto leído es ${plata(p.leido)}`
                                : p.tipo === 'iva' ? `el IVA leído (${plata(p.leido)}) no es el 19 % (${plata(p.esperado)})`
                                    : 'falta el total del renglón'}
                        </p>
                    ))}
                    {v.documento.dudas.map((d, i) => (
                        <p key={`d${i}`} className="text-xs text-amber-400 break-words">· Duda en el renglón {d.renglon}: {d.texto}</p>
                    ))}
                    {v.documento.corregidas.map((c, i) => (
                        <p key={`c${i}`} className="text-xs text-blue-400 break-words">· {c.descripcion}: cantidad {c.leida} → {c.usada} (con el precio impreso)</p>
                    ))}
                    <button
                        type="button"
                        onClick={() => setAMano((x) => !x)}
                        className="min-h-9 px-3 rounded-lg border border-[var(--glass-border)] text-xs font-bold text-blue-400 hover:bg-[var(--glass-bg)] flex items-center gap-1.5"
                    >
                        <Pencil size={14} /> {aMano ? 'Listo' : 'Corregir números a mano'}
                    </button>
                </div>

                <div className={`rounded-lg border p-3 space-y-2 ${COLOR[eco.color]}`}>
                    <p className="font-bold text-sm">B · Costo bien armado</p>
                    <p className="text-xs text-[var(--color-text)]">{eco.texto}</p>
                    {v.economia.impuestos.map((r) => (
                        <p key={r.clave} className={`text-xs ${r.ok ? 'text-green-400' : 'text-red-400'} break-words`}>
                            {r.ok ? '✓' : '✗'} {r.nombre}: repartido {plata(r.repartido)}{r.impreso != null ? `, impreso ${plata(r.impreso)}` : ', sin total impreso'}
                        </p>
                    ))}
                    {v.economia.explicado && (
                        <p className={`text-xs ${v.economia.explicado.ok ? 'text-green-400' : 'text-red-400'} break-words`}>
                            {v.economia.explicado.ok ? '✓' : '✗'} De los {plata(v.economia.explicado.factura)} que se pagan, {plata(v.economia.explicado.explicado)} quedaron en algún producto
                        </p>
                    )}
                    {v.economia.pendientes.map((p, i) => (
                        <p key={i} className="text-xs text-[var(--color-text)] break-words">· {p.texto}</p>
                    ))}
                    {v.economia.avisos.map((a, i) => <p key={`a${i}`} className="text-xs text-[var(--color-text-muted)] break-words">{a}</p>)}
                </div>
            </div>
            {aMano && <EditorLectura lectura={lectura} onCambiar={onCambiarLectura} />}
        </Seccion>
    );
};

/** Los números de cada renglón, para corregir a mano lo que se leyó mal. */
const EditorLectura = ({ lectura, onCambiar }) => {
    const renglones = lectura.renglones || [];
    const conSueltas = renglones.some((r) => r.sueltas != null);
    const conDesc = renglones.some((r) => r.descuentoPct != null);
    const conFlete = renglones.some((r) => r.flete != null);
    const conIva = renglones.some((r) => r.ivaMonto != null);
    // La columna del impuesto adicional también si hoy viene vacía: pudo pasarse por alto un monto.
    const conAdic = renglones.some((r) => r.adicional != null) || columnasDeLaSesion({ lectura }).some((c) => c.campo === 'adicional');
    const cambiar = (i, campo, valor) => onCambiar({
        ...lectura,
        renglones: renglones.map((r, k) => {
            if (k !== i) return r;
            const { celdas: _celdas, ...sinCeldas } = r;    // el número corregido manda sobre la celda leída
            const nuevo = { ...sinCeldas, [campo]: valor };
            if (campo === 'neto' || campo === 'cantidad') {
                nuevo.totalLinea = nuevo.neto ?? 0;
                nuevo.costo = nuevo.neto != null && nuevo.cantidad > 0 ? nuevo.neto / nuevo.cantidad : 0;
            }
            return nuevo;
        }),
    });
    const numero = (i, campo, v) => cambiar(i, campo, v === '' ? null : Number(v));
    const celda = 'glass-input w-full min-h-9 text-xs px-2 text-right';
    // Una función y no un componente: un componente definido acá se volvería a
    // montar en cada tecla y el campo perdería el foco.
    const num = (i, campo, r) => (
        <td key={campo} className="p-1"><input className={celda} type="number" inputMode="decimal" value={r[campo] ?? ''} onChange={(e) => numero(i, campo, e.target.value)} aria-label={campo} /></td>
    );
    return (
        <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
            <table className="w-full text-xs min-w-[680px]">
                <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                    <tr>
                        <th className="p-2 text-left font-medium">Descripción</th>
                        <th className="p-2 text-right font-medium w-16">Cant.</th>
                        {conSueltas && <th className="p-2 text-right font-medium w-16">Sueltas</th>}
                        <th className="p-2 text-right font-medium w-24">Precio</th>
                        {conDesc && <th className="p-2 text-right font-medium w-16">Desc. %</th>}
                        <th className="p-2 text-right font-medium w-24">Neto</th>
                        {conFlete && <th className="p-2 text-right font-medium w-20">Flete</th>}
                        {conIva && <th className="p-2 text-right font-medium w-20">IVA</th>}
                        {conAdic && <th className="p-2 text-right font-medium w-20">Adicional</th>}
                    </tr>
                </thead>
                <tbody className="divide-y divide-[var(--glass-border)]">
                    {renglones.map((r, i) => (
                        <tr key={i}>
                            <td className="p-1">
                                <input className="glass-input w-full min-h-9 text-xs px-2" value={r.descripcion || ''} onChange={(e) => cambiar(i, 'descripcion', e.target.value)} aria-label="Descripción" />
                            </td>
                            {num(i, 'cantidad', r)}
                            {conSueltas && num(i, 'sueltas', r)}
                            {num(i, 'precioLista', r)}
                            {conDesc && num(i, 'descuentoPct', r)}
                            {num(i, 'neto', r)}
                            {conFlete && num(i, 'flete', r)}
                            {conIva && num(i, 'ivaMonto', r)}
                            {conAdic && num(i, 'adicional', r)}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

/** Lo que se guarda en el modelo, separado como lo pidió Kevin: [título, renglones]. */
function conocimientoAGuardar(conocimiento) {
    const c = conocimiento || {};
    return [
        ['Formato del documento de este proveedor', c.formato || []],
        ['Reglas comerciales del proveedor', c.comercial || []],
        ['Reglas tributarias generales', (c.tributario || []).map((t) => `${t.regla}${t.verificado ? '' : ' (sin verificar)'}`)],
        ['Lo propio de tu empresa', c.empresa || []],
    ].filter(([, l]) => l.length);
}

export default AprendizajeFactura;
