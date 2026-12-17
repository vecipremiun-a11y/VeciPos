import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, FileText, Camera, Loader2, Pencil, Trash2, Plus, AlertTriangle, BadgeCheck } from 'lucide-react';
import { useStore } from '../store/useStore';
import { achicarImagen } from '../lib/dictado';
import { fetchConLimite } from '../lib/conectividad';
import { dataApiCall } from '../lib/dataApi';
import { toast } from '../lib/toast';
import { formatRut } from '../utils/rutValidation';
import { formatCurrency } from '../utils/formatCurrency';

// Modelos de factura de un proveedor (Facturas Fase 2, migración 0050).
//
// Kevin, 15-dic-2026: que el lector de facturas sepa qué factura está leyendo.
// Coca Cola manda dos tipos —con IVA y de zona franca— y los dos se cargan por
// foto. Acá se sube una factura de ejemplo de cada tipo: el sistema describe
// cómo está armada, la persona lo revisa y lo guarda. Desde ahí, cada factura
// de ese proveedor se lee con su modelo.
//
// Nada se guarda sin revisar: lo que dice la IA de la factura de ejemplo es una
// propuesta, y cada campo se puede corregir antes de guardar.

const CANTIDAD = { renglon: 'Según cada renglón', cajas: 'En cajas', unidades: 'En unidades sueltas' };
const IVA = { renglon: 'Lleva IVA (según cada renglón)', exenta: 'Exenta: sin IVA' };
const TOPE = 6;

const VACIO = {
    name: '', howToRecognize: '', quantityUnit: 'renglon', taxMode: 'renglon', pricesIncludeTax: false,
    columns: '', skip: '', notes: '', example: [], active: true,
};

const ModelosFacturaModal = ({ supplier, onClose, onRutGuardado }) => {
    const { activeCompanyId } = useStore();
    const [estado, setEstado] = useState('cargando');   // cargando | lista | leyendo | form | sinTabla
    const [modelos, setModelos] = useState([]);
    const [form, setForm] = useState(null);
    const [error, setError] = useState(null);
    const [guardando, setGuardando] = useState(false);
    const input = useRef(null);

    // Leer una factura tarda: si se cierra mientras tanto, la respuesta no escribe.
    const vivo = useRef(true);
    useEffect(() => {
        vivo.current = true;
        return () => { vivo.current = false; };
    }, []);

    const cargar = useCallback(async () => {
        const r = await dataApiCall('facturaModelo.list', { companyId: activeCompanyId, supplierId: supplier.id });
        if (!vivo.current) return;
        if (!r?.success) { setError(r?.error || 'No se pudieron cargar los modelos.'); setEstado('lista'); return; }
        if (!r.disponible) { setEstado('sinTabla'); return; }
        setModelos(r.modelos || []);
        setEstado('lista');
    }, [activeCompanyId, supplier.id]);

    useEffect(() => { cargar(); }, [cargar]);

    const elegirFoto = async (e) => {
        const archivo = e.target.files?.[0];
        e.target.value = '';
        if (!archivo) return;
        setError(null);
        setEstado('leyendo');
        try {
            // La que se lee, y una miniatura para reconocer el modelo en la lista.
            const [foto, mini] = await Promise.all([achicarImagen(archivo), achicarImagen(archivo, 360, 0.6)]);
            const r = await fetchConLimite('/api/ai/factura-pedido', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ companyId: activeCompanyId, modo: 'modelo', supplierId: supplier.id, imagen: foto.dataUrl }),
            }, 120000);
            const data = await r.json().catch(() => null);
            if (!vivo.current) return;
            if (!data?.success) {
                setError(data?.message || data?.error || 'No se pudo leer la factura.');
                setEstado('lista');
                return;
            }
            setForm({
                modelo: { ...VACIO, ...data.propuesta },
                miniatura: mini.dataUrl,
                rut: data.rut || null,
                tipoDocumento: data.tipoDocumento,
                guardarRut: Boolean(data.rut?.guardable),
                usarEjemplo: (data.propuesta?.example || []).length > 0,
                desdeFoto: true,
            });
            setEstado('form');
        } catch (err) {
            if (!vivo.current) return;
            const porTiempo = err?.name === 'TimeoutError' || err?.name === 'AbortError';
            setError(porTiempo
                ? 'La lectura pasó de los dos minutos. Prueba con una foto más cerca y con buena luz.'
                : 'No se pudo enviar la foto: ' + err.message);
            setEstado('lista');
        }
    };

    const editar = (m) => {
        setError(null);
        // Sin la miniatura: no se cambia al editar, y así no viaja de vuelta.
        setForm({ modelo: { ...VACIO, ...m, sampleImage: undefined }, usarEjemplo: (m.example || []).length > 0 });
        setEstado('form');
    };
    const aMano = () => {
        setError(null);
        setForm({ modelo: { ...VACIO }, usarEjemplo: false });
        setEstado('form');
    };

    const guardar = async () => {
        if (guardando || !form?.modelo?.name?.trim()) return;
        setGuardando(true);
        const modelo = {
            ...form.modelo,
            example: form.usarEjemplo ? form.modelo.example : [],
            // La miniatura solo viaja si hay una nueva: editar el texto no la borra.
            ...(form.miniatura ? { sampleImage: form.miniatura } : {}),
        };
        const r = await dataApiCall('facturaModelo.save', { companyId: activeCompanyId, supplierId: supplier.id, modelo });
        if (!vivo.current) return;
        if (!r?.success) {
            setGuardando(false);
            toast(r?.error || 'No se pudo guardar el modelo', 'error');
            return;
        }

        // El RUT impreso en la factura de ejemplo, si la persona lo dejó marcado.
        if (form.guardarRut && form.rut?.guardable && form.rut.leido) {
            const r2 = await dataApiCall('supplierRutAgregar', {
                companyId: activeCompanyId, supplierId: supplier.id, rut: form.rut.leido,
            });
            if (r2?.success) {
                useStore.setState((st) => ({
                    suppliers: (st.suppliers || []).map((x) => (Number(x.id) === Number(r2.supplier.id) ? { ...x, rut: r2.supplier.rut } : x)),
                }));
                onRutGuardado?.(r2.supplier.rut);
            } else {
                toast(r2?.error || 'El modelo quedó guardado, pero no el RUT', 'error');
            }
        }
        if (!vivo.current) return;
        toast(`Modelo «${r.modelo.name}» guardado. Las facturas de ${supplier.name} se leen con él.`, 'success');
        setGuardando(false);
        setForm(null);
        setEstado('cargando');
        cargar();
    };

    const borrar = async (m) => {
        if (!window.confirm(`¿Borrar el modelo «${m.name}»? Las facturas de ${supplier.name} se leerán sin él.`)) return;
        const r = await dataApiCall('facturaModelo.delete', { companyId: activeCompanyId, id: m.id });
        if (!vivo.current) return;
        if (!r?.success) { toast(r?.error || 'No se pudo borrar', 'error'); return; }
        toast(`Modelo «${m.name}» borrado`, 'success');
        setModelos((lista) => lista.filter((x) => x.id !== m.id));
    };

    const cerrarForm = () => { setForm(null); setEstado('lista'); };

    return createPortal(
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4">
            <div className="glass modal-solido rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden border border-[var(--glass-border)]">

                <div className="p-4 border-b border-[var(--glass-border)] flex justify-between items-center gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                        <FileText size={20} className="text-[var(--color-primary)] shrink-0" />
                        <h2 className="text-lg sm:text-xl font-bold text-[var(--color-text)] truncate">
                            Modelos de factura · {supplier.name}
                        </h2>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={estado === 'leyendo' || guardando}
                        className="p-2 hover:bg-[var(--glass-bg)] rounded-lg transition-colors disabled:opacity-40"
                        aria-label="Cerrar"
                    >
                        <X size={20} className="text-[var(--color-text-muted)]" />
                    </button>
                </div>

                <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
                    {error && (
                        <div className="flex gap-3 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-sm">
                            <AlertTriangle size={18} className="text-red-400 shrink-0 mt-0.5" />
                            <p className="text-[var(--color-text)]">{error}</p>
                        </div>
                    )}

                    {estado === 'cargando' && (
                        <div className="flex justify-center py-10">
                            <Loader2 size={28} className="animate-spin text-[var(--color-primary)]" />
                        </div>
                    )}

                    {estado === 'sinTabla' && (
                        <p className="text-sm text-[var(--color-text-muted)] py-6 text-center">
                            Falta actualizar la base de datos para usar modelos de factura.
                        </p>
                    )}

                    {estado === 'leyendo' && (
                        <div className="flex flex-col items-center gap-3 py-10 text-center">
                            <Loader2 size={32} className="animate-spin text-[var(--color-primary)]" />
                            <p className="font-bold text-[var(--color-text)]">Leyendo la factura de ejemplo…</p>
                            <p className="text-sm text-[var(--color-text-muted)]">Puede tardar hasta medio minuto. No cierres esta ventana.</p>
                        </div>
                    )}

                    {estado === 'lista' && (
                        <Lista modelos={modelos} proveedor={supplier.name} onEditar={editar} onBorrar={borrar} />
                    )}

                    {estado === 'form' && form && (
                        <FormModelo form={form} setForm={setForm} proveedor={supplier.name} />
                    )}
                </div>

                <div className="p-4 border-t border-[var(--glass-border)] flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                    {estado === 'form' ? (
                        <>
                            <button
                                type="button"
                                onClick={cerrarForm}
                                disabled={guardando}
                                className="min-h-11 px-4 rounded-lg hover:bg-[var(--glass-bg)] text-[var(--color-text)] transition-colors disabled:opacity-40"
                            >
                                Cancelar
                            </button>
                            <button
                                type="button"
                                onClick={guardar}
                                disabled={guardando || !form?.modelo?.name?.trim()}
                                className="min-h-11 px-6 rounded-lg bg-[var(--color-primary)] text-black font-bold disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                            >
                                {guardando && <Loader2 size={16} className="animate-spin" />}
                                Guardar modelo
                            </button>
                        </>
                    ) : estado === 'lista' && (
                        <>
                            <input ref={input} type="file" accept="image/*" onChange={elegirFoto} className="hidden" />
                            <button
                                type="button"
                                onClick={aMano}
                                disabled={modelos.length >= TOPE}
                                className="min-h-11 px-4 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] hover:bg-[var(--glass-bg)] transition-colors disabled:opacity-40 flex items-center justify-center gap-2"
                            >
                                <Plus size={16} />
                                Crear a mano
                            </button>
                            <button
                                type="button"
                                onClick={() => input.current?.click()}
                                disabled={modelos.length >= TOPE}
                                className="min-h-11 px-5 rounded-lg bg-[var(--color-primary)] text-black font-bold disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-2"
                            >
                                <Camera size={16} />
                                Subir factura de ejemplo
                            </button>
                        </>
                    )}
                </div>
            </div>
        </div>,
        document.body
    );
};

const Lista = ({ modelos, proveedor, onEditar, onBorrar }) => {
    if (!modelos.length) {
        return (
            <div className="text-center py-6 space-y-2">
                <p className="font-bold text-[var(--color-text)]">{proveedor} todavía no tiene modelos de factura</p>
                <p className="text-sm text-[var(--color-text-muted)] max-w-md mx-auto">
                    Sube una foto de cada tipo de factura que te manda (por ejemplo, con IVA y de zona franca).
                    El sistema la describe, tú la revisas, y desde ahí sus facturas se leen con ese modelo.
                </p>
            </div>
        );
    }
    return (
        <div className="space-y-3">
            {modelos.map((m) => (
                <div key={m.id} className="flex gap-3 p-3 rounded-xl border border-[var(--glass-border)] bg-[var(--glass-bg)]">
                    {m.sampleImage ? (
                        <img src={m.sampleImage} alt="" className="w-14 h-20 object-cover object-top rounded-md border border-[var(--glass-border)] shrink-0" />
                    ) : (
                        <div className="w-14 h-20 rounded-md border border-[var(--glass-border)] flex items-center justify-center shrink-0">
                            <FileText size={20} className="text-[var(--color-text-muted)]" />
                        </div>
                    )}
                    <div className="min-w-0 flex-1 text-sm">
                        <p className="font-bold text-[var(--color-text)] break-words">
                            {m.name}
                            {!m.active && <span className="ml-2 px-2 py-0.5 rounded-full text-[10px] uppercase bg-red-500/15 text-red-400">No se usa</span>}
                        </p>
                        <p className="text-xs text-[var(--color-text-muted)]">
                            Cantidad: {CANTIDAD[m.quantityUnit]} · {IVA[m.taxMode]}{m.pricesIncludeTax ? ' · precios con IVA' : ''}
                        </p>
                        {m.howToRecognize && (
                            <p className="text-xs text-[var(--color-text)] mt-1 break-words">Se reconoce por: {m.howToRecognize}</p>
                        )}
                        <div className="flex gap-2 mt-2">
                            <button
                                type="button"
                                onClick={() => onEditar(m)}
                                className="min-h-9 px-3 rounded-lg border border-[var(--glass-border)] text-xs font-bold text-blue-400 hover:bg-[var(--glass-bg)] flex items-center gap-1.5"
                            >
                                <Pencil size={14} /> Editar
                            </button>
                            <button
                                type="button"
                                onClick={() => onBorrar(m)}
                                className="min-h-9 px-3 rounded-lg border border-[var(--glass-border)] text-xs font-bold text-red-400 hover:bg-[var(--glass-bg)] flex items-center gap-1.5"
                            >
                                <Trash2 size={14} /> Borrar
                            </button>
                        </div>
                    </div>
                </div>
            ))}
        </div>
    );
};

const Campo = ({ label, children }) => (
    <div>
        <label className="block text-sm text-[var(--color-text-muted)] mb-1">{label}</label>
        {children}
    </div>
);

const FormModelo = ({ form, setForm, proveedor }) => {
    const { currentCurrency } = useStore();
    const m = form.modelo;
    const cambiar = (campo, valor) => setForm((f) => ({ ...f, modelo: { ...f.modelo, [campo]: valor } }));
    const plata = (n) => formatCurrency(n, currentCurrency);
    const rut = form.rut;

    return (
        <div className="space-y-4">
            {form.desdeFoto && (
                <div className="flex gap-3 p-3 rounded-xl bg-blue-500/10 border border-blue-500/30 text-sm">
                    {form.miniatura && (
                        <img src={form.miniatura} alt="" className="w-12 h-16 object-cover object-top rounded border border-[var(--glass-border)] shrink-0" />
                    )}
                    <div className="min-w-0">
                        <p className="font-bold text-blue-400">Esto es lo que entendí de la factura</p>
                        <p className="text-[var(--color-text)] break-words">
                            {form.tipoDocumento ? `${form.tipoDocumento}. ` : ''}Revisa cada campo y corrige lo que no esté bien antes de guardar.
                        </p>
                    </div>
                </div>
            )}

            {rut?.deOtro && (
                <div className="flex gap-3 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-sm">
                    <AlertTriangle size={18} className="text-amber-400 shrink-0 mt-0.5" />
                    <p className="text-[var(--color-text)] break-words">
                        El RUT de esta factura, {formatRut(rut.leido)}, está guardado en <strong>{rut.deOtro.name}</strong>.
                        ¿Seguro que es una factura de {proveedor}?
                    </p>
                </div>
            )}
            {rut?.yaGuardado && (
                <p className="flex items-center gap-1.5 text-xs text-green-400">
                    <BadgeCheck size={14} className="shrink-0" />
                    El RUT {formatRut(rut.leido)} ya está guardado en {proveedor}
                </p>
            )}
            {rut?.guardable && (
                <label className="flex items-start gap-2 text-sm text-[var(--color-text)] cursor-pointer">
                    <input
                        type="checkbox"
                        checked={Boolean(form.guardarRut)}
                        onChange={(e) => setForm((f) => ({ ...f, guardarRut: e.target.checked }))}
                        className="mt-0.5 w-5 h-5 shrink-0"
                    />
                    <span>Guardar el RUT {formatRut(rut.leido)} en {proveedor}</span>
                </label>
            )}

            <Campo label="Nombre del modelo">
                <input
                    type="text"
                    value={m.name}
                    onChange={(e) => cambiar('name', e.target.value)}
                    maxLength={40}
                    className="glass-input w-full"
                    placeholder="Ej: Zona franca"
                />
            </Campo>

            <Campo label="Cómo se reconoce">
                <textarea
                    value={m.howToRecognize}
                    onChange={(e) => cambiar('howToRecognize', e.target.value)}
                    maxLength={300}
                    rows={2}
                    className="glass-input w-full"
                    placeholder="Ej: Dice «ZONA FRANCA» bajo el número de factura"
                />
            </Campo>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <Campo label="La cantidad viene">
                    <select value={m.quantityUnit} onChange={(e) => cambiar('quantityUnit', e.target.value)} className="glass-input w-full min-h-11">
                        {Object.entries(CANTIDAD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                </Campo>
                <Campo label="IVA">
                    <select value={m.taxMode} onChange={(e) => cambiar('taxMode', e.target.value)} className="glass-input w-full min-h-11">
                        {Object.entries(IVA).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                </Campo>
            </div>

            <label className="flex items-center gap-2 text-sm text-[var(--color-text)] cursor-pointer">
                <input
                    type="checkbox"
                    checked={Boolean(m.pricesIncludeTax)}
                    onChange={(e) => cambiar('pricesIncludeTax', e.target.checked)}
                    className="w-5 h-5 shrink-0"
                />
                Los precios impresos incluyen IVA
            </label>

            <Campo label="Columnas, de izquierda a derecha">
                <textarea
                    value={m.columns}
                    onChange={(e) => cambiar('columns', e.target.value)}
                    maxLength={600}
                    rows={4}
                    className="glass-input w-full font-mono text-xs"
                    placeholder={'Ej:\nCÓDIGO: código del producto\nCANT: cajas\nPRECIO: neto por caja'}
                />
            </Campo>

            <Campo label="Renglones que no son productos">
                <input
                    type="text"
                    value={m.skip}
                    onChange={(e) => cambiar('skip', e.target.value)}
                    maxLength={300}
                    className="glass-input w-full"
                    placeholder="Ej: Envases, garantías, flete"
                />
            </Campo>

            <Campo label="Notas para leerla">
                <textarea
                    value={m.notes}
                    onChange={(e) => cambiar('notes', e.target.value)}
                    maxLength={800}
                    rows={3}
                    className="glass-input w-full"
                    placeholder="Ej: El ILA viene en una columna aparte; no es IVA"
                />
            </Campo>

            {m.example?.length > 0 && (
                <div className="space-y-2">
                    <p className="text-sm text-[var(--color-text-muted)]">Renglones leídos de la factura de ejemplo</p>
                    <div className="overflow-x-auto rounded-xl border border-[var(--glass-border)]">
                        <table className="w-full text-xs min-w-[480px]">
                            <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                                <tr>
                                    <th className="p-2 text-left font-medium">Código</th>
                                    <th className="p-2 text-left font-medium">Descripción</th>
                                    <th className="p-2 text-right font-medium">Cant.</th>
                                    <th className="p-2 text-right font-medium">Costo</th>
                                    <th className="p-2 text-right font-medium">Total</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--glass-border)]">
                                {m.example.map((e, i) => (
                                    <tr key={i}>
                                        <td className="p-2 whitespace-nowrap">{e.codigo || '—'}</td>
                                        <td className="p-2">{e.descripcion}{e.empaque ? <span className="text-[var(--color-text-muted)]"> · {e.empaque}</span> : null}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{e.cantidad}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{plata(e.costo)}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{plata(e.totalLinea)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <label className="flex items-start gap-2 text-sm text-[var(--color-text)] cursor-pointer">
                        <input
                            type="checkbox"
                            checked={Boolean(form.usarEjemplo)}
                            onChange={(e) => setForm((f) => ({ ...f, usarEjemplo: e.target.checked }))}
                            className="mt-0.5 w-5 h-5 shrink-0"
                        />
                        <span>Están bien leídos: usarlos como ejemplo al leer sus facturas</span>
                    </label>
                </div>
            )}

            <label className="flex items-center gap-2 text-sm text-[var(--color-text)] cursor-pointer">
                <input
                    type="checkbox"
                    checked={m.active !== false}
                    onChange={(e) => cambiar('active', e.target.checked)}
                    className="w-5 h-5 shrink-0"
                />
                Usar este modelo al leer facturas
            </label>
        </div>
    );
};

export default ModelosFacturaModal;
