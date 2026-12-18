import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
    X, FileText, Camera, Loader2, Pencil, Trash2, Plus, AlertTriangle, BadgeCheck, Search, FlaskConical, MessageSquareText,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useStore } from '../store/useStore';
import { achicarImagen } from '../lib/dictado';
import { leerFacturaConIA, reloj, queHace } from '../lib/lecturaFactura';
import { calcularRenglones, cuadrarFactura, corregirCantidades } from '../lib/cuadreFactura';
import { dataApiCall } from '../lib/dataApi';
import { toast } from '../lib/toast';
import { formatRut } from '../utils/rutValidation';
import { formatCurrency } from '../utils/formatCurrency';
import CuadreFactura from './CuadreFactura';

// Modelos de factura de un proveedor (Facturas Fase 2, migraciones 0050 y 0051).
//
// Kevin, 15-dic-2026: que el lector de facturas sepa qué factura está leyendo.
// Coca Cola manda dos tipos —con IVA y de zona franca— y los dos se cargan por
// foto. Acá se sube una factura de ejemplo de cada tipo: la IA la estudia
// (mira cómo está armada e investiga al proveedor y sus impuestos), la persona
// lo revisa y lo guarda. Desde ahí, cada factura de ese proveedor se lee con su
// modelo.
//
// Fase 2b, 17-dic-2026: la pantalla muestra la cuenta del costo de cada
// renglón como la haría un contador (en Coca Cola, neto + flete ÷ 6) y si la
// lectura cuadra con los totales. Si la IA entendió algo mal, se le explica con
// palabras («Explícale más») y vuelve a mirar la factura. Y se puede probar el
// modelo con el lector de facturas antes de guardarlo.
//
// Nada se guarda sin revisar: lo que dice la IA es una propuesta, y cada campo
// se puede corregir antes de guardar.

const CANTIDAD = { renglon: 'Según cada renglón', cajas: 'En cajas', unidades: 'En unidades sueltas' };
const FORMATO = { numero: 'Un número', cajas_sueltas: 'Cajas/sueltas (1/0 = 1 caja)' };
const IVA = { renglon: 'Lleva IVA (según cada renglón)', exenta: 'Exenta: sin IVA' };
const COSTO = {
    '': 'Como lo lea la IA',
    neto: 'Neto del renglón',
    'neto+flete': 'Neto + flete del renglón',
    'neto+adicional': 'Neto + impuesto adicional',
    'neto+flete+adicional': 'Neto + flete + impuesto adicional',
};
const TOPE = 6;
const EJEMPLOS = 6;

const VACIO = {
    name: '', howToRecognize: '', quantityUnit: 'renglon', taxMode: 'renglon', pricesIncludeTax: false,
    columns: '', skip: '', notes: '', example: [], active: true,
    costParts: [], quantityFormat: 'numero', knowledge: '',
};

const ModelosFacturaModal = ({ supplier, onClose, onRutGuardado }) => {
    const { activeCompanyId } = useStore();
    const [estado, setEstado] = useState('cargando');   // cargando | lista | leyendo | form | sinTabla
    const [espera, setEspera] = useState({ modo: 'modelo', segundos: 0 });
    const [modelos, setModelos] = useState([]);
    const [form, setForm] = useState(null);
    const [error, setError] = useState(null);
    const [guardando, setGuardando] = useState(false);
    const input = useRef(null);
    const inputPrueba = useRef(null);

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

    /** Le pide algo a la IA y espera, mostrando el reloj. Vuelve a `volverA` si falla. */
    const conIA = async (modo, cuerpo, volverA) => {
        setError(null);
        setEspera({ modo, segundos: 0 });
        setEstado('leyendo');
        try {
            const data = await leerFacturaConIA(
                { companyId: activeCompanyId, supplierId: supplier.id, modo, ...cuerpo },
                { onEspera: (s) => vivo.current && setEspera({ modo, segundos: s }), sigue: () => vivo.current },
            );
            if (!vivo.current || !data) return null;
            if (!data.success) {
                setError(data.message || data.error || 'No se pudo leer la factura.');
                setEstado(volverA);
                return null;
            }
            return data;
        } catch (err) {
            if (!vivo.current) return null;
            setError('No se pudo enviar la foto: ' + err.message);
            setEstado(volverA);
            return null;
        }
    };

    const elegirFoto = async (e) => {
        const archivo = e.target.files?.[0];
        e.target.value = '';
        if (!archivo) return;
        // La que se lee (grande, para los números chicos) y una miniatura para la lista.
        let foto, mini;
        try {
            [foto, mini] = await Promise.all([achicarImagen(archivo, 2048, 0.85), achicarImagen(archivo, 360, 0.6)]);
        } catch (err) {
            setError(err.message || 'No se pudo abrir la imagen.');
            return;
        }
        const data = await conIA('modelo', { imagen: foto.dataUrl }, 'lista');
        if (!data) return;
        setForm({
            modelo: { ...VACIO, ...data.propuesta },
            miniatura: mini.dataUrl,
            foto: foto.dataUrl,
            renglones: data.muestra?.renglones || data.propuesta?.example || [],
            totales: data.muestra?.totales || null,
            busquedas: data.busquedas || [],
            rut: data.rut || null,
            tipoDocumento: data.tipoDocumento,
            guardarRut: Boolean(data.rut?.guardable),
            usarEjemplo: (data.propuesta?.example || []).length > 0,
            desdeFoto: true,
        });
        setEstado('form');
    };

    const editar = (m) => {
        setError(null);
        // Sin la miniatura: no se cambia al editar, y así no viaja de vuelta.
        setForm({
            modelo: { ...VACIO, ...m, sampleImage: undefined },
            renglones: m.example || [],
            totales: null,
            usarEjemplo: (m.example || []).length > 0,
        });
        setEstado('form');
    };
    const aMano = () => {
        setError(null);
        setForm({ modelo: { ...VACIO }, renglones: [], totales: null, usarEjemplo: false });
        setEstado('form');
    };

    /** El modelo como está en la pantalla, con sus renglones de ejemplo. */
    const modeloDelForm = (f) => ({
        ...f.modelo,
        example: f.usarEjemplo ? (f.renglones || []).slice(0, EJEMPLOS) : [],
    });

    // «Explícale más»: la IA vuelve a mirar la factura con la explicación.
    const corregir = async (explicacion) => {
        if (!form?.foto || !explicacion.trim()) return;
        const actual = form;
        const data = await conIA('corregir', { imagen: actual.foto, modelo: modeloDelForm(actual), explicacion }, 'form');
        if (!data) return;
        setForm({
            ...actual,
            modelo: {
                ...VACIO, ...data.propuesta,
                // El nombre y si se usa los decidió la persona: no los cambia la IA.
                id: actual.modelo.id, name: actual.modelo.name || data.propuesta.name, active: actual.modelo.active,
            },
            renglones: data.muestra?.renglones || actual.renglones,
            totales: data.muestra?.totales || actual.totales,
            busquedas: [...(actual.busquedas || []), ...(data.busquedas || [])],
            explicado: explicacion,
            prueba: null,
        });
        setEstado('form');
        toast('Modelo corregido con tu explicación. Revisa los cambios antes de guardar.', 'success');
    };

    // «Probar»: el lector de facturas lee la factura con este modelo, sin crear nada.
    const probar = async () => {
        if (!form?.foto) return;
        const actual = form;
        const data = await conIA('probar', { imagen: actual.foto, modelo: modeloDelForm(actual) }, 'form');
        if (!data) return;
        setForm({ ...actual, prueba: data });
        setEstado('form');
    };

    // Editando un modelo guardado no hay foto en memoria: se sube de nuevo, sin leerla todavía.
    const fotoParaProbar = async (e) => {
        const archivo = e.target.files?.[0];
        e.target.value = '';
        if (!archivo) return;
        try {
            const foto = await achicarImagen(archivo, 2048, 0.85);
            if (vivo.current) setForm((f) => f && ({ ...f, foto: foto.dataUrl }));
        } catch (err) {
            setError(err.message || 'No se pudo abrir la imagen.');
        }
    };

    const guardar = async () => {
        if (guardando || !form?.modelo?.name?.trim()) return;
        setGuardando(true);
        const modelo = {
            ...modeloDelForm(form),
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

    const cerrarForm = () => { setForm(null); setError(null); setEstado('lista'); };
    const ocupado = estado === 'leyendo' || guardando;

    return createPortal(
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-4">
            <div className="glass modal-solido rounded-2xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden border border-[var(--glass-border)]">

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
                        disabled={ocupado}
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

                    {estado === 'leyendo' && <Esperando modo={espera.modo} segundos={espera.segundos} />}

                    {estado === 'lista' && (
                        <Lista modelos={modelos} proveedor={supplier.name} onEditar={editar} onBorrar={borrar} />
                    )}

                    {estado === 'form' && form && (
                        <FormModelo
                            form={form}
                            setForm={setForm}
                            proveedor={supplier.name}
                            onCorregir={corregir}
                            onProbar={probar}
                            onSubirFoto={() => inputPrueba.current?.click()}
                            onCerrar={onClose}
                        />
                    )}
                    <input ref={inputPrueba} type="file" accept="image/*" onChange={fotoParaProbar} className="hidden" />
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

const TEXTO_ESPERA = {
    modelo: { titulo: 'Estudiando la factura de ejemplo', nota: 'Puede tardar unos 3 minutos: la IA lee cada columna, investiga al proveedor y sus impuestos y revisa las cuentas.' },
    corregir: { titulo: 'Corrigiendo el modelo con tu explicación', nota: 'Puede tardar unos 3 minutos: la IA vuelve a mirar la factura.' },
    probar: { titulo: 'Probando el modelo con el lector de facturas', nota: 'Puede tardar uno o dos minutos. No se crea ningún pedido.' },
};

const Esperando = ({ modo, segundos }) => {
    const t = TEXTO_ESPERA[modo] || TEXTO_ESPERA.modelo;
    return (
        <div className="flex flex-col items-center gap-3 py-10 text-center">
            <Loader2 size={32} className="animate-spin text-[var(--color-primary)]" />
            <p className="font-bold text-[var(--color-text)]">
                {t.titulo}… {segundos > 0 && <span className="tabular-nums">{reloj(segundos)}</span>}
            </p>
            <p className="text-sm text-[var(--color-text)]">{queHace(segundos, modo === 'probar' ? 'leer' : modo)}</p>
            <p className="text-sm text-[var(--color-text-muted)] max-w-md">{t.nota} No cierres esta ventana.</p>
        </div>
    );
};

const Lista = ({ modelos, proveedor, onEditar, onBorrar }) => {
    if (!modelos.length) {
        return (
            <div className="text-center py-6 space-y-2">
                <p className="font-bold text-[var(--color-text)]">{proveedor} todavía no tiene modelos de factura</p>
                <p className="text-sm text-[var(--color-text-muted)] max-w-md mx-auto">
                    Sube una foto de cada tipo de factura que te manda (por ejemplo, con IVA y de zona franca).
                    La IA la estudia, tú la revisas, y desde ahí sus facturas se leen con ese modelo.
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
                            Cantidad: {CANTIDAD[m.quantityUnit]}{m.quantityFormat === 'cajas_sueltas' ? ' (cajas/sueltas)' : ''} · {IVA[m.taxMode]}{m.pricesIncludeTax ? ' · precios con IVA' : ''}
                        </p>
                        {m.costParts?.length > 0 && (
                            <p className="text-xs text-[var(--color-text-muted)]">Costo: {COSTO[m.costParts.join('+')] || m.costParts.join(' + ')}</p>
                        )}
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

const Seccion = ({ titulo, icono: Icono, children }) => (
    <div className="rounded-xl border border-[var(--glass-border)] p-3 sm:p-4 space-y-3">
        <p className="font-bold text-sm text-[var(--color-text)] flex items-center gap-2">
            {Icono && <Icono size={16} className="text-[var(--color-primary)] shrink-0" />}
            {titulo}
        </p>
        {children}
    </div>
);

const FormModelo = ({ form, setForm, proveedor, onCorregir, onProbar, onSubirFoto, onCerrar }) => {
    const { currentCurrency } = useStore();
    const [explicacion, setExplicacion] = useState('');
    const [aMano, setAMano] = useState(false);
    const m = form.modelo;
    const cambiar = (campo, valor) => setForm((f) => ({ ...f, modelo: { ...f.modelo, [campo]: valor }, prueba: null }));
    const plata = (n) => formatCurrency(n, currentCurrency);
    const rut = form.rut;
    const renglones = useMemo(() => form.renglones || [], [form.renglones]);

    // La cuenta de la pantalla: la misma que hace el servidor al cargar la factura.
    const revisados = useMemo(() => corregirCantidades(renglones), [renglones]);
    const calculo = useMemo(
        () => calcularRenglones(revisados.lineas, { partes: m.costParts, formato: m.quantityFormat }),
        [revisados, m.costParts, m.quantityFormat],
    );
    const cuadre = useMemo(() => (form.totales
        ? cuadrarFactura({ lineas: revisados.lineas, totales: form.totales, exenta: m.taxMode === 'exenta', partes: m.costParts })
        : null), [revisados, form.totales, m.taxMode, m.costParts]);
    const totalCosto = calculo.reduce((s, r) => s + (r.total || 0), 0);

    const cambiarRenglon = (i, campo, valor) => setForm((f) => ({
        ...f,
        prueba: null,
        renglones: f.renglones.map((r, k) => (k === i ? { ...r, [campo]: valor } : r)),
    }));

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
                            {form.tipoDocumento ? `${form.tipoDocumento}. ` : ''}Revisa la cuenta del costo y cada campo. Si algo está mal, explícamelo más abajo o corrígelo a mano.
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
                <Campo label="El costo de cada renglón es">
                    <select
                        value={(m.costParts || []).join('+')}
                        onChange={(e) => cambiar('costParts', e.target.value ? e.target.value.split('+') : [])}
                        className="glass-input w-full min-h-11"
                    >
                        {Object.entries(COSTO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                </Campo>
                <Campo label="IVA">
                    <select value={m.taxMode} onChange={(e) => cambiar('taxMode', e.target.value)} className="glass-input w-full min-h-11">
                        {Object.entries(IVA).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                </Campo>
                <Campo label="La cantidad viene">
                    <select value={m.quantityUnit} onChange={(e) => cambiar('quantityUnit', e.target.value)} className="glass-input w-full min-h-11">
                        {Object.entries(CANTIDAD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                </Campo>
                <Campo label="La cantidad se escribe">
                    <select value={m.quantityFormat} onChange={(e) => cambiar('quantityFormat', e.target.value)} className="glass-input w-full min-h-11">
                        {Object.entries(FORMATO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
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

            {renglones.length > 0 && (
                <Seccion titulo="Así queda el costo de cada producto">
                    <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
                        <table className="w-full text-xs min-w-[560px]">
                            <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                                <tr>
                                    <th className="p-2 text-left font-medium">Producto</th>
                                    <th className="p-2 text-right font-medium">Cajas</th>
                                    <th className="p-2 text-right font-medium">Costo renglón</th>
                                    <th className="p-2 text-right font-medium">Costo caja</th>
                                    <th className="p-2 text-right font-medium">Trae</th>
                                    <th className="p-2 text-right font-medium">Costo unidad</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-[var(--glass-border)]">
                                {calculo.map((r) => (
                                    <tr key={r.renglon}>
                                        <td className="p-2">{r.descripcion}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{r.cajas}{r.sueltas ? ` + ${r.sueltas} sueltas` : ''}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{r.total != null ? plata(r.total) : '—'}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{r.costoCaja != null ? plata(r.costoCaja) : '—'}</td>
                                        <td className="p-2 text-right whitespace-nowrap">{r.porCaja || '—'}</td>
                                        <td className="p-2 text-right whitespace-nowrap font-bold">{r.costoUnidad != null ? plata(r.costoUnidad) : '—'}</td>
                                    </tr>
                                ))}
                            </tbody>
                            <tfoot className="bg-[var(--glass-bg)]">
                                <tr>
                                    <td colSpan="2" className="p-2 text-right font-bold">Costo total (sin IVA)</td>
                                    <td className="p-2 text-right font-bold whitespace-nowrap">{plata(totalCosto)}</td>
                                    <td colSpan="3" />
                                </tr>
                            </tfoot>
                        </table>
                    </div>
                    <p className="text-xs text-[var(--color-text-muted)]">
                        «Trae» sale de lo impreso en el renglón (X06 = 6). Al cargar una factura manda la caja guardada de cada producto.
                    </p>
                    {revisados.corregidas.length > 0 && (
                        <p className="text-xs text-blue-400">
                            {revisados.corregidas.map((c) => `${c.descripcion}: cantidad ${c.leida} → ${c.usada}`).join(' · ')} (corregida con el precio impreso)
                        </p>
                    )}
                    <CuadreFactura cuadre={cuadre} plata={plata} />

                    <button
                        type="button"
                        onClick={() => setAMano((v) => !v)}
                        className="min-h-9 px-3 rounded-lg border border-[var(--glass-border)] text-xs font-bold text-blue-400 hover:bg-[var(--glass-bg)] flex items-center gap-1.5"
                    >
                        <Pencil size={14} /> {aMano ? 'Listo' : 'Corregir números a mano'}
                    </button>
                    {aMano && <RenglonesEditables renglones={renglones} formato={m.quantityFormat} partes={m.costParts} onCambiar={cambiarRenglon} />}

                    <label className="flex items-start gap-2 text-sm text-[var(--color-text)] cursor-pointer">
                        <input
                            type="checkbox"
                            checked={Boolean(form.usarEjemplo)}
                            onChange={(e) => setForm((f) => ({ ...f, usarEjemplo: e.target.checked }))}
                            className="mt-0.5 w-5 h-5 shrink-0"
                        />
                        <span>Están bien leídos: usar los primeros {Math.min(EJEMPLOS, renglones.length)} como ejemplo al leer sus facturas</span>
                    </label>
                </Seccion>
            )}

            <Seccion titulo="Explícale más" icono={MessageSquareText}>
                <p className="text-xs text-[var(--color-text-muted)]">
                    Si entendió algo mal o le falta saber algo, escríbelo con tus palabras. Vuelve a mirar la factura y corrige el modelo.
                </p>
                <textarea
                    value={explicacion}
                    onChange={(e) => setExplicacion(e.target.value)}
                    maxLength={1500}
                    rows={3}
                    className="glass-input w-full"
                    placeholder="Ej: El costo es Neto Total + Flete Total. «1/0» es 1 caja y 0 unidades sueltas."
                />
                {form.foto ? (
                    <button
                        type="button"
                        onClick={() => { onCorregir(explicacion); setExplicacion(''); }}
                        disabled={!explicacion.trim()}
                        className="min-h-11 px-4 rounded-lg bg-blue-500/20 border border-blue-500/40 text-blue-300 text-sm font-bold disabled:opacity-40 flex items-center justify-center gap-2"
                    >
                        <MessageSquareText size={16} /> Corregir con esta explicación
                    </button>
                ) : (
                    <SubirParaVolverAMirar onSubirFoto={onSubirFoto} />
                )}
                {form.explicado && (
                    <p className="text-xs text-green-400 break-words">Corregido con: «{form.explicado}»</p>
                )}
            </Seccion>

            <Seccion titulo="Probar con el lector de facturas" icono={FlaskConical}>
                <p className="text-xs text-[var(--color-text-muted)]">
                    Lee la factura entera como si la cargaras, con este modelo y tu catálogo, y muestra cómo quedaría. No crea ningún pedido.
                </p>
                {form.foto ? (
                    <button
                        type="button"
                        onClick={onProbar}
                        className="min-h-11 px-4 rounded-lg bg-[var(--color-primary)]/15 border border-[var(--color-primary)]/40 text-[var(--color-primary)] text-sm font-bold flex items-center justify-center gap-2"
                    >
                        <FlaskConical size={16} /> {form.prueba ? 'Probar de nuevo' : 'Probar el modelo'}
                    </button>
                ) : (
                    <SubirParaVolverAMirar onSubirFoto={onSubirFoto} />
                )}
                {form.prueba && <ResultadoPrueba data={form.prueba} plata={plata} onCerrar={onCerrar} />}
            </Seccion>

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

            <Campo label="Lo que sabe de estas facturas">
                <textarea
                    value={m.knowledge}
                    onChange={(e) => cambiar('knowledge', e.target.value)}
                    maxLength={4000}
                    rows={6}
                    className="glass-input w-full text-xs"
                    placeholder="Ej: El flete de cada renglón es parte del costo. X06 es un pack de 6."
                />
            </Campo>
            {form.busquedas?.length > 0 && (
                <details className="text-xs text-[var(--color-text-muted)]">
                    <summary className="cursor-pointer flex items-center gap-1.5">
                        <Search size={14} className="shrink-0" /> Lo que buscó en internet ({form.busquedas.length})
                    </summary>
                    <ul className="mt-2 space-y-1">
                        {form.busquedas.map((b, i) => <li key={i} className="break-all">· {b}</li>)}
                    </ul>
                </details>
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

const SubirParaVolverAMirar = ({ onSubirFoto }) => (
    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
        <p className="text-xs text-[var(--color-text-muted)] flex-1">Para esto la IA necesita ver la factura: súbela otra vez.</p>
        <button
            type="button"
            onClick={onSubirFoto}
            className="min-h-11 px-4 rounded-lg border border-[var(--glass-border)] text-[var(--color-text)] text-sm font-bold hover:bg-[var(--glass-bg)] flex items-center justify-center gap-2"
        >
            <Camera size={16} /> Subir la factura
        </button>
    </div>
);

/** Los números de cada renglón, para corregir a mano lo que la IA leyó mal. */
const RenglonesEditables = ({ renglones, formato, partes, onCambiar }) => {
    const conSueltas = formato === 'cajas_sueltas';
    const conFlete = (partes || []).includes('flete') || renglones.some((r) => r.flete != null);
    const conAdicional = (partes || []).includes('adicional');
    const numero = (i, campo, valor) => onCambiar(i, campo, valor === '' ? null : Number(valor));
    const celda = 'glass-input w-full min-h-9 text-xs px-2';
    return (
        <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
            <table className="w-full text-xs min-w-[640px]">
                <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                    <tr>
                        <th className="p-2 text-left font-medium w-20">Código</th>
                        <th className="p-2 text-left font-medium">Descripción</th>
                        <th className="p-2 text-right font-medium w-16">Cant.</th>
                        {conSueltas && <th className="p-2 text-right font-medium w-16">Sueltas</th>}
                        <th className="p-2 text-right font-medium w-24">Neto</th>
                        {conFlete && <th className="p-2 text-right font-medium w-20">Flete</th>}
                        {conAdicional && <th className="p-2 text-right font-medium w-20">Adicional</th>}
                        <th className="p-2 text-left font-medium w-20">Empaque</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-[var(--glass-border)]">
                    {renglones.map((r, i) => (
                        <tr key={i}>
                            <td className="p-1"><input className={celda} value={r.codigo || ''} onChange={(e) => onCambiar(i, 'codigo', e.target.value || null)} aria-label="Código" /></td>
                            <td className="p-1"><input className={celda} value={r.descripcion || ''} onChange={(e) => onCambiar(i, 'descripcion', e.target.value)} aria-label="Descripción" /></td>
                            <td className="p-1"><input className={`${celda} text-right`} type="number" inputMode="decimal" value={r.cantidad ?? ''} onChange={(e) => numero(i, 'cantidad', e.target.value)} aria-label="Cantidad" /></td>
                            {conSueltas && <td className="p-1"><input className={`${celda} text-right`} type="number" inputMode="numeric" value={r.sueltas ?? ''} onChange={(e) => numero(i, 'sueltas', e.target.value)} aria-label="Sueltas" /></td>}
                            <td className="p-1"><input className={`${celda} text-right`} type="number" inputMode="decimal" value={r.neto ?? ''} onChange={(e) => numero(i, 'neto', e.target.value)} aria-label="Neto" /></td>
                            {conFlete && <td className="p-1"><input className={`${celda} text-right`} type="number" inputMode="decimal" value={r.flete ?? ''} onChange={(e) => numero(i, 'flete', e.target.value)} aria-label="Flete" /></td>}
                            {conAdicional && <td className="p-1"><input className={`${celda} text-right`} type="number" inputMode="decimal" value={r.adicional ?? ''} onChange={(e) => numero(i, 'adicional', e.target.value)} aria-label="Adicional" /></td>}
                            <td className="p-1"><input className={celda} value={r.empaque || ''} onChange={(e) => onCambiar(i, 'empaque', e.target.value)} aria-label="Empaque" /></td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

/** Lo que haría el lector de facturas con este modelo. */
const ResultadoPrueba = ({ data, plata, onCerrar }) => {
    const p = data.prueba || {};
    return (
        <div className="space-y-3">
            <p className={`flex items-start gap-1.5 text-xs ${data.reconocido ? 'text-green-400' : 'text-amber-400'}`}>
                {data.reconocido ? <BadgeCheck size={14} className="shrink-0 mt-0.5" /> : <AlertTriangle size={14} className="shrink-0 mt-0.5" />}
                {data.reconocido
                    ? 'El lector reconoció este modelo solo.'
                    : 'El lector no reconoció este modelo solo: mejora «Cómo se reconoce» con algo que esté impreso en la factura.'}
            </p>
            <CuadreFactura cuadre={data.cuadre} plata={plata} />
            <p className="text-sm text-[var(--color-text)]">
                {p.emparejados} de {p.renglones} renglones encontraron su producto en tu catálogo.
            </p>
            {p.items?.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-[var(--glass-border)]">
                    <table className="w-full text-xs min-w-[420px]">
                        <thead className="bg-[var(--glass-bg)] text-[var(--color-text-muted)]">
                            <tr>
                                <th className="p-2 text-left font-medium">Producto</th>
                                <th className="p-2 text-right font-medium">Cantidad</th>
                                <th className="p-2 text-right font-medium">Costo unidad</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--glass-border)]">
                            {p.items.map((i, k) => (
                                <tr key={k}>
                                    <td className="p-2">
                                        <p className="font-medium">{i.producto}</p>
                                        {i.desdeFactura && i.desdeFactura !== i.producto && (
                                            <p className="text-[var(--color-text-muted)]">en la factura: {i.desdeFactura}</p>
                                        )}
                                    </td>
                                    <td className="p-2 text-right whitespace-nowrap">
                                        {i.cantidad}
                                        {i.unidadesPorCaja ? <span className="text-[var(--color-text-muted)]"> ({i.cajas} × {i.unidadesPorCaja})</span> : null}
                                    </td>
                                    <td className="p-2 text-right whitespace-nowrap font-bold">{plata(i.costo)}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {p.sinEmparejar?.length > 0 && (
                <div className="text-xs space-y-1">
                    <p className="font-bold text-amber-400">Sin producto en el catálogo o con varios parecidos ({p.sinEmparejar.length})</p>
                    {p.sinEmparejar.map((l, k) => (
                        <p key={k} className="text-[var(--color-text)] break-words">
                            · {l.descripcion}{l.cantidad > 0 ? ` — ${l.cantidad} × ${plata(l.costo)}` : ''}
                        </p>
                    ))}
                    <p className="text-[var(--color-text-muted)]">Al cargar la factura de verdad, podrás elegir el producto de cada uno.</p>
                </div>
            )}
            {p.cajasSinDato?.length > 0 && (
                <p className="text-xs text-amber-400">
                    Sin saber cuántas unidades trae la caja: {p.cajasSinDato.map((c) => c.producto).join(', ')}.{' '}
                    <Link to="/orders/cajas" onClick={onCerrar} className="font-bold text-[var(--color-primary)] underline">Abrir Cajas de compra</Link>
                </p>
            )}
            <p className="text-xs text-[var(--color-text-muted)]">Es una prueba: no se creó ningún pedido ni se cambió ningún producto.</p>
        </div>
    );
};

export default ModelosFacturaModal;
