import React, { useState, useRef, useEffect } from 'react';
import { useStore } from '../store/useStore';
import { useShallow } from 'zustand/react/shallow';
import { ChevronDown, Building2, Check, Plus } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { nombreDeEmpresa } from '../lib/nombreFantasia';

const CompanySwitcher = () => {
    // FASE 10 · useShallow → aislamos re-renders del store global.
    const { availableCompanies, activeCompanyId, setActiveCompanyId, currentUser, companyFantasyNames, fetchUserCompanies } = useStore(
        useShallow(s => ({
            availableCompanies: s.availableCompanies,
            activeCompanyId: s.activeCompanyId,
            setActiveCompanyId: s.setActiveCompanyId,
            currentUser: s.currentUser,
            // Nombre de fantasía (migración 0039): distingue una empresa de otra.
            companyFantasyNames: s.companyFantasyNames,
            fetchUserCompanies: s.fetchUserCompanies,
        }))
    );
    const [isOpen, setIsOpen] = useState(false);
    const dropdownRef = useRef(null);
    const navigate = useNavigate();

    // La lista de empresas se guardaba solo al iniciar sesión: una sucursal
    // creada o pagada después no aparecía hasta cerrar sesión. Se refresca al
    // abrir la app (también para quien hoy tiene una sola empresa y por eso no
    // ve el desplegable) y cada vez que se despliega. Es una consulta chica; si
    // falla, se queda la lista que había.
    const userId = currentUser?.id;
    useEffect(() => {
        if (userId) fetchUserCompanies();
    }, [userId, fetchUserCompanies]);

    const currentCompany = availableCompanies.find(c => c.id === activeCompanyId) || { name: 'Empresa', id: 'default' };

    useEffect(() => {
        const handleClickOutside = (event) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
                setIsOpen(false);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const handleSwitch = async (companyId) => {
        if (companyId === activeCompanyId) return;
        setIsOpen(false);
        const res = await setActiveCompanyId(companyId);
        if (!res.success) {
            alert("Error al cambiar empresa: " + res.error);
        }
    };

    const handleCreateLink = () => {
        setIsOpen(false);
        navigate('/admin/companies');
    };

    if (availableCompanies.length <= 1 && currentUser?.role !== 'super_admin') {
        // Just show the name if there's nothing to switch to (and not admin)
        return (
            <div className="flex items-center gap-2 px-3 py-1.5 bg-white/5 rounded-full border border-white/10 text-sm text-[var(--color-text-muted)]">
                <Building2 size={14} className="shrink-0" />
                <span className="font-medium truncate max-w-[80px] sm:max-w-[150px]">{nombreDeEmpresa(currentCompany, companyFantasyNames)}</span>
            </div>
        );
    }

    return (
        <div className="relative" ref={dropdownRef}>
            <button
                onClick={() => {
                    if (!isOpen) fetchUserCompanies();
                    setIsOpen(!isOpen);
                }}
                className="flex items-center gap-2 px-2 sm:px-3 py-1.5 bg-white/5 hover:bg-white/10 rounded-full border border-white/10 transition-all text-sm group"
            >
                <div className="p-1 bg-indigo-500/20 rounded-full text-indigo-400 shrink-0">
                    <Building2 size={14} />
                </div>
                <span className="font-medium text-[var(--color-text)] truncate max-w-[80px] sm:max-w-[150px]">
                    {nombreDeEmpresa(currentCompany, companyFantasyNames)}
                </span>
                <ChevronDown size={14} className={`text-[var(--color-text-muted)] transition-transform shrink-0 ${isOpen ? 'rotate-180' : ''}`} />
            </button>

            {isOpen && (
                <div className="panel-oscuro absolute top-full right-0 mt-2 w-64 bg-[#18181b] border border-white/10 rounded-xl shadow-xl overflow-hidden z-50 animate-in fade-in zoom-in-95 duration-200">
                    <div className="p-2 border-b border-white/5">
                        <span className="text-xs text-gray-500 font-medium px-2">Cambiar Empresa</span>
                    </div>

                    <div className="max-h-60 overflow-y-auto p-1">
                        {availableCompanies.map((company) => (
                            <button
                                key={company.id}
                                onClick={() => handleSwitch(company.id)}
                                className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-sm transition-colors ${company.id === activeCompanyId
                                        ? 'bg-indigo-500/10 text-indigo-400'
                                        : 'text-gray-300 hover:bg-white/5 hover:text-white'
                                    }`}
                            >
                                <div className="flex flex-col items-start truncate">
                                    <span className="font-medium truncate w-full text-left">{nombreDeEmpresa(company, companyFantasyNames)}</span>
                                    {company.role && <span className="text-[10px] opacity-60 uppercase">{company.role}</span>}
                                </div>
                                {company.id === activeCompanyId && <Check size={14} />}
                            </button>
                        ))}
                    </div>

                    {currentUser?.role === 'super_admin' && (
                        <div className="p-1 border-t border-white/5">
                            <button
                                onClick={handleCreateLink}
                                className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-green-400 hover:bg-green-500/10 transition-colors"
                            >
                                <Plus size={14} />
                                <span>Crear Nueva Empresa</span>
                            </button>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export default CompanySwitcher;
