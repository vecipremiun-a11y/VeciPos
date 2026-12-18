import React, { useMemo, useState } from 'react';
import {
    BadgeCheck, AlertTriangle, MessageSquareText, Search, Building2, Columns3, Receipt, Landmark, Microscope, Send, Pencil,
    Calculator, ShieldCheck, ExternalLink, CircleHelp, ListChecks, Camera,
} from 'lucide-react';
import { validarFactura, calcularCostos, reglasDe, revisarDocumento, NOMBRE_CONTROL } from '../lib/costoFactura';
import CostosFactura from './CostosFactura';

// La sesión de aprendizaje de una factura de ejemplo (Facturas Fase 3a).
//
// Kevin, 18-dic-2026: que Luna no solo lea la factura sino que la comprenda,
// investigue lo que no conoce, pregunte lo que le falta y explique el costo de
// cada producto. Esta pantalla muestra todo eso por secciones:
//   proveedor y documento · estructura · costo de cada producto · impuestos ·
//   conceptos · investigación (incógnitas y fuentes) · conversación con Luna ·
//   las dos validaciones (lectura contra lo impreso, y costo bien armado).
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

/** El estado de la sesión, como lo pide Kevin: qué etapa y cómo quedó. */
function estadoDeSesion(v) {
    if (v.validado) return { texto: 'Comprendido y validado · modelo listo para guardar', color: 'green', icono: BadgeCheck };
    if (v.economia.estado === 'necesita_usuario') return { texto: 'Necesita información tuya', color: 'amber', icono: CircleHelp };
    return { texto: 'Pendiente de revisión', color: 'amber', icono: AlertTriangle };
}

const AprendizajeFactura = ({ sesion, plata, onCambiarLectura, onConversar, hayFoto, onSubirFoto }) => {
    const { lectura, comprension } = sesion;
    const v = useMemo(() => validarFactura({ lectura, comprension }), [lectura, comprension]);
    // Lo que cambió con la última respuesta de Luna: costo por unidad antes → ahora.
    const cambios = useMemo(() => {
        if (!sesion.anterior) return [];
        const antes = calcularCostos(revisarDocumento(lectura).lineas, reglasDe(sesion.anterior)).filas;
        return v.calculo.filas
            .map((f, i) => ({ descripcion: f.descripcion, antes: antes[i]?.costoUnidad ?? antes[i]?.costo, ahora: f.costoUnidad ?? f.costo }))
            .filter((c) => c.antes != null && c.ahora != null && Math.abs(c.antes - c.ahora) >= 0.01);
    }, [sesion.anterior, lectura, v]);
    const estado = estadoDeSesion(v);
    const Icono = estado.icono;
    const doc = lectura.documento || {};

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
                    {v.validado && (
                        <p className="text-[var(--color-text)]">
                            La lectura coincide con lo impreso y el costo de cada producto está comprobado. Revisa el resultado abajo y guárdalo.
                        </p>
                    )}
                </div>
            </div>

            <Conversacion sesion={sesion} onConversar={onConversar} hayFoto={hayFoto} onSubirFoto={onSubirFoto} cambios={cambios} plata={plata} />

            <Seccion titulo="Proveedor y documento" icono={Building2}>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <Dato label="Emisor" valor={doc.emisor} />
                    <Dato label="RUT" valor={doc.rutEmisor} />
                    <Dato label="Documento" valor={[doc.tipo, doc.numero && `N° ${doc.numero}`].filter(Boolean).join(' ')} />
                    <Dato label="Fecha" valor={doc.fecha} />
                    <Dato label="Moneda" valor={[doc.moneda, doc.pais].filter(Boolean).join(' · ')} />
                    <Dato label="Operación" valor={comprension.operacion?.tipo || doc.operacion} />
                </div>
                {comprension.operacion?.regimen && (
                    <p className="text-xs text-[var(--color-text)] break-words"><strong>Régimen:</strong> {comprension.operacion.regimen}</p>
                )}
                {comprension.operacion?.explicacion && (
                    <p className="text-xs text-[var(--color-text-muted)] break-words">{comprension.operacion.explicacion}</p>
                )}
                {doc.leyendas?.length > 0 && (
                    <ul className="text-xs text-[var(--color-text-muted)] space-y-0.5">
                        {doc.leyendas.map((l, i) => <li key={i} className="break-words">«{l}»</li>)}
                    </ul>
                )}
            </Seccion>

            <Seccion titulo="Cómo está armada" icono={Columns3}>
                {lectura.orientacion && <p className="text-xs text-[var(--color-text-muted)] break-words">{lectura.orientacion}</p>}
                <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
                    <table className="w-full text-xs min-w-[420px]">
                        <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                            <tr><th className="p-2 text-left font-medium">Columna</th><th className="p-2 text-left font-medium">Qué trae</th></tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--glass-border)]">
                            {(lectura.columnas || []).map((c, i) => (
                                <tr key={i}><td className="p-2 font-mono whitespace-nowrap">{c.encabezado}</td><td className="p-2">{c.contiene}</td></tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </Seccion>

            <Seccion titulo="Costo de cada producto" icono={Calculator}>
                {comprension.costo?.explicacion && <p className="text-xs text-[var(--color-text)] break-words">{comprension.costo.explicacion}</p>}
                <CostosFactura calculo={v.calculo} plata={plata} />
            </Seccion>

            {(comprension.impuestos || []).length > 0 && (
                <Seccion titulo="Impuestos" icono={Landmark}>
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
                </Seccion>
            )}

            {(comprension.conceptos || []).length > 0 && (
                <Seccion titulo="Conceptos de la factura" icono={Receipt}>
                    <ul className="space-y-2 text-xs">
                        {comprension.conceptos.map((c, i) => (
                            <li key={i} className="break-words">
                                <span className="font-bold text-[var(--color-text)]">{c.nombre}</span>
                                {c.valor != null && <span className="text-[var(--color-text-muted)]"> · {plata(c.valor)}</span>}
                                <span className="text-[var(--color-text-muted)]"> · {NATURALEZA[c.naturaleza]} · {ES_COSTO[c.esCosto]}</span>
                                <p className="text-[var(--color-text)]">{c.explicacion}</p>
                            </li>
                        ))}
                    </ul>
                </Seccion>
            )}

            <Seccion titulo="Investigación" icono={Microscope}>
                {(comprension.incognitas || []).length > 0 ? (
                    <ul className="space-y-2 text-xs">
                        {comprension.incognitas.map((x, i) => (
                            <li key={i} className="rounded-lg bg-[var(--glass-bg)] p-2 space-y-0.5 break-words">
                                <p className="flex flex-wrap items-center gap-2">
                                    <span className="font-bold text-[var(--color-text)]">{x.concepto}</span>
                                    <span className={`px-2 py-0.5 rounded-full ${x.estado === 'resuelta' ? 'bg-green-500/15 text-green-400' : 'bg-amber-500/15 text-amber-400'}`}>
                                        {INCOGNITA[x.estado]}
                                    </span>
                                    {x.critica && x.estado !== 'resuelta' && <span className="px-2 py-0.5 rounded-full bg-red-500/15 text-red-400">Cambia el costo</span>}
                                </p>
                                {x.donde && <p className="text-[var(--color-text-muted)]">Dónde: {x.donde}{x.valor != null ? ` · ${plata(x.valor)}` : ''}</p>}
                                {x.queSeSabe && <p className="text-[var(--color-text)]">Se sabe: {x.queSeSabe}</p>}
                                {x.estado !== 'resuelta' && x.queFalta && <p className="text-[var(--color-text)]">Falta: {x.queFalta}</p>}
                                {x.estado !== 'resuelta' && x.consecuencia && <p className="text-[var(--color-text-muted)]">Si se interpreta mal: {x.consecuencia}</p>}
                                {x.resolucion && <p className="text-green-400">{x.resolucion}</p>}
                            </li>
                        ))}
                    </ul>
                ) : (
                    <p className="text-xs text-[var(--color-text-muted)]">No quedó ningún concepto sin explicar.</p>
                )}
                {(comprension.fuentes || []).length > 0 && (
                    <div className="text-xs space-y-1">
                        <p className="font-bold text-[var(--color-text)]">Fuentes consultadas</p>
                        {comprension.fuentes.map((f, i) => <p key={i}>· <Enlace url={f.url}>{f.titulo || f.url}</Enlace></p>)}
                    </div>
                )}
                {(sesion.busquedas || []).length > 0 && (
                    <details className="text-xs text-[var(--color-text-muted)]">
                        <summary className="cursor-pointer flex items-center gap-1.5">
                            <Search size={14} className="shrink-0" /> Lo que buscó en internet ({sesion.busquedas.length})
                        </summary>
                        <ul className="mt-2 space-y-1">{sesion.busquedas.map((b, i) => <li key={i} className="break-all">· {b}</li>)}</ul>
                    </details>
                )}
            </Seccion>

            <Validaciones v={v} plata={plata} lectura={lectura} onCambiarLectura={onCambiarLectura} />

            <ConocimientoAprendido conocimiento={comprension.conocimiento} />
        </div>
    );
};

const Conversacion = ({ sesion, onConversar, hayFoto, onSubirFoto, cambios, plata }) => {
    const [texto, setTexto] = useState('');
    const [correccion, setCorreccion] = useState('');
    const preguntas = sesion.comprension.preguntas || [];
    const historial = sesion.historial || [];
    const enviar = (t, tipo) => {
        if (!t.trim()) return;
        onConversar(t.trim(), tipo);
    };
    return (
        <Seccion titulo="Conversación con Luna sobre esta factura" icono={MessageSquareText}>
            <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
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
    const conAdic = renglones.some((r) => r.adicional != null);
    const cambiar = (i, campo, valor) => onCambiar({
        ...lectura,
        renglones: renglones.map((r, k) => {
            if (k !== i) return r;
            const nuevo = { ...r, [campo]: valor };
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

/** Lo que se guarda en el modelo, separado como lo pidió Kevin. */
const ConocimientoAprendido = ({ conocimiento }) => {
    const c = conocimiento || {};
    const grupos = [
        ['Formato del documento de este proveedor', c.formato || []],
        ['Reglas comerciales del proveedor', c.comercial || []],
        ['Reglas tributarias generales', (c.tributario || []).map((t) => `${t.regla}${t.verificado ? '' : ' (sin verificar)'}`)],
        ['Lo propio de tu empresa', c.empresa || []],
    ].filter(([, l]) => l.length);
    if (!grupos.length) return null;
    return (
        <Seccion titulo="Lo que se va a guardar como conocimiento" icono={ListChecks}>
            {grupos.map(([titulo, l]) => (
                <div key={titulo} className="text-xs space-y-0.5">
                    <p className="font-bold text-[var(--color-text)]">{titulo}</p>
                    {l.map((x, i) => <p key={i} className="text-[var(--color-text)] break-words">· {x}</p>)}
                </div>
            ))}
            <p className="text-xs text-[var(--color-text-muted)]">
                Lo que está «sin verificar» se guarda marcado así. Las equivalencias con tu catálogo se aprenden al cargar las facturas.
            </p>
        </Seccion>
    );
};

export default AprendizajeFactura;
