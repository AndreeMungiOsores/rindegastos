'use client';

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { getVendorArea } from '../lib/vendorAreaMatcher.js';
import { parseProviderMetadataTag, getExpenseDocumentKind, getDocumentKindLabel, buildCreditNoteLinks, esNotaCreditoDeCorreccion } from '../lib/providerMetadata.js';
import { getAmountAlert } from '../lib/iaAmountAlert.js';
import { buildLoanSlots, splitEqualCents, validateCustomAmounts, toCents } from '../lib/loanSchedule.js';
import { buildDuplicateIndex, describirDuplicados } from '../lib/duplicadosGastos.js';
import { formatMarca, formatTipoGasto, esGastoEnvio } from '../lib/dataverseChoiceResolver.js';
import CabifyMobilityModule from './components/CabifyMobilityModule';
import CxcModule from './components/CxcModule';
import RindeViajesModule from './components/RindeViajesModule';
import AtribucionModule from './components/AtribucionModule';
import AccessCodeGate from './components/AccessCodeGate';

// Código de acceso a Préstamos. Es un bloqueo visual en el navegador, no una protección de datos.
const PRESTAMOS_ACCESS_CODE = '7777';

/**
 * Formatea una fecha YYYY-MM-DD o ISO a formato DD/MM/YYYY sin desfasajes de zona horaria local.
 */
function formatDisplayDate(dateStr) {
  if (!dateStr) return 'S/D';
  const clean = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr;
  const parts = clean.split('-');
  if (parts.length === 3 && parts[0].length === 4) {
    const [year, month, day] = parts;
    return `${day}/${month}/${year}`;
  }
  return dateStr;
}

/**
 * Determina si un gasto o factura comercial ya fue pagado / desembolsado
 */
function isExpensePaid(item) {
  if (!item) return false;
  // 1. Estado oficial Desembolsado en Dataverse
  if (parseInt(item.cr168_estado, 10) === 553050001) return true;

  // 2. Cuenta con ID de desembolso bancario
  if (item.cr168_id_desembolso && String(item.cr168_id_desembolso).trim() !== '') return true;

  const fn = (item.cr168_voucher_desembolso_name || '').toLowerCase();
  const isBuzon = (item.cr168_detalle && item.cr168_detalle.includes('[Factura Correo]')) || 
                  (item.cr168_nombrereporte && item.cr168_nombrereporte.startsWith('[Factura]'));

  // 3. Para rendiciones de vendedores: si tiene voucher de desembolso cargado
  if (!isBuzon && (item.cr168_voucher_desembolso || item.cr168_voucher_desembolso_name)) {
    return true;
  }

  // 4. Para facturas de buzón: si el voucher adjunto es un comprobante de transferencia bancaria
  if (isBuzon && fn) {
    const isBankVoucher = /bbva|bcp|interbank|scotiabank|operaci[oó]n|transferencia|voucher|constancia|consulta_de_operaciones|pago/i.test(fn);
    if (isBankVoucher) return true;
  }

  return false;
}

/**
 * Evalúa el semáforo y estado de la fecha de vencimiento comercial de una factura
 */
function getVencimientoStatus(vencimientoDateStr, isPaid = false) {
  if (isPaid) {
    return { status: 'pagado', label: 'Pagado', color: '#047857', bg: '#ecfdf5', border: '#a7f3d0' };
  }
  if (!vencimientoDateStr) return null;
  const clean = vencimientoDateStr.includes('T') ? vencimientoDateStr.split('T')[0] : vencimientoDateStr;
  const parts = clean.split('-');
  if (parts.length !== 3) return null;
  const [y, m, d] = parts.map(Number);
  const venc = new Date(y, m - 1, d);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diffDays = Math.round((venc - today) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) {
    return { status: 'vencido', label: `Venció hace ${Math.abs(diffDays)}d`, color: '#dc2626', bg: '#fef2f2', border: '#fca5a5' };
  }
  if (diffDays === 0) {
    return { status: 'hoy', label: 'Vence hoy', color: '#ea580c', bg: '#fff7ed', border: '#fdba74' };
  }
  if (diffDays <= 5) {
    return { status: 'por_vencer', label: `Vence en ${diffDays}d`, color: '#d97706', bg: '#fffbeb', border: '#fde68a' };
  }
  return { status: 'al_dia', label: `Vence en ${diffDays}d`, color: '#16a34a', bg: '#f0fdf4', border: '#bbf7d0' };
}

/**
 * Importes de una factura de buzón con signo contable: las notas de crédito restan (-1), el resto suma.
 */
function getSignedInvoiceFinancials(item) {
  const fin = getProviderInvoiceFinancials(item);
  const docKind = getExpenseDocumentKind(item);
  const sign = docKind === 'NC' ? -1 : 1;
  return {
    ...fin,
    docKind,
    sign,
    monto: Math.abs(Number(item.cr168_montototalincluyendoigv || 0)) * sign,
    montoNeto: Math.abs(fin.montoNeto || 0) * sign,
    montoDetraccion: Math.abs(fin.montoDetraccion || 0) * sign
  };
}

const DOCUMENT_KIND_STYLES = {
  NC: { color: '#7c3aed', bg: '#f5f3ff', border: '#c4b5fd' },
  ND: { color: '#0369a1', bg: '#f0f9ff', border: '#7dd3fc' }
};

/** Píldora informativa para notas de crédito / débito del buzón de proveedores */
function DocumentKindPill({ kind, fontSize = '0.68rem' }) {
  const label = getDocumentKindLabel(kind);
  if (!label) return null;
  const style = DOCUMENT_KIND_STYLES[kind];
  return (
    <span
      title={`${label}: este comprobante rectifica o ajusta otro documento`}
      style={{
        display: 'inline-block',
        fontSize,
        padding: '0.1rem 0.45rem',
        borderRadius: '9999px',
        fontWeight: '600',
        width: 'fit-content',
        whiteSpace: 'nowrap',
        backgroundColor: style.bg,
        color: style.color,
        border: `1px solid ${style.border}`
      }}
    >
      {label}
    </span>
  );
}

/** Pastilla pequeña: el mismo comprobante (mismo RUC y número) aparece en otro gasto de rendición */
function DuplicatePill({ others, amount, fontSize = '0.62rem' }) {
  if (!others || others.length === 0) return null;
  return (
    <span
      title={describirDuplicados(others, amount)}
      style={{
        display: 'inline-block',
        width: 'fit-content',
        fontSize,
        fontWeight: 600,
        lineHeight: 1.3,
        padding: '0.05rem 0.4rem',
        borderRadius: '9999px',
        whiteSpace: 'nowrap',
        backgroundColor: '#fffbeb',
        color: '#b45309',
        border: '1px solid #fcd34d'
      }}
    >
      ⚠ Posible duplicado
    </span>
  );
}

/** Pastilla pequeña: la IA lee en la foto un total distinto al monto registrado del gasto */
function IaAmountPill({ alert: amountAlert, fontSize = '0.62rem' }) {
  if (!amountAlert) return null;
  const fmt = (n) => n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (
    <span
      title={`La IA espera S/ ${fmt(amountAlert.iaTotal)} según la foto del comprobante (incluye la propina si la detectó), pero el monto registrado es S/ ${fmt(amountAlert.actual)}. Verifica el monto antes de aprobar o desembolsar.`}
      style={{
        display: 'inline-block',
        width: 'fit-content',
        fontSize,
        fontWeight: 600,
        lineHeight: 1.3,
        padding: '0.05rem 0.4rem',
        borderRadius: '9999px',
        whiteSpace: 'nowrap',
        backgroundColor: '#fef2f2',
        color: '#b91c1c',
        border: '1px solid #fecaca'
      }}
    >
      ⚠ IA: S/ {fmt(amountAlert.iaTotal)}
    </span>
  );
}

/**
 * Obtiene los importes netos, detracción SPOT y vencimiento de una factura de proveedor
 */
function getProviderInvoiceFinancials(item) {
  const metadata = parseProviderMetadataTag(item.cr168_detalle) || {};
  const total = item.cr168_montototalincluyendoigv != null ? Number(item.cr168_montototalincluyendoigv) : 0;
  const fechaVencimiento = item.cr168_fecha 
    ? (item.cr168_fecha.includes('T') ? item.cr168_fecha.split('T')[0] : item.cr168_fecha)
    : (metadata.fecha_vencimiento || (item.cr168_fechadelgasto ? item.cr168_fechadelgasto.split('T')[0] : null));

  const aplicaDetraccion = metadata.aplica_detraccion ?? (metadata.porcentaje_detraccion > 0);
  const pctDetraccion = metadata.porcentaje_detraccion || (aplicaDetraccion ? 4 : 0);
  let montoDetraccion = metadata.monto_detraccion;
  if (montoDetraccion == null && aplicaDetraccion && total > 0) {
    montoDetraccion = Math.round(total * (pctDetraccion / 100) * 100) / 100;
  } else if (!aplicaDetraccion) {
    montoDetraccion = 0;
  }

  let neto = metadata.monto_neto_proveedor;
  if (neto == null && total > 0) {
    neto = Math.round((total - (montoDetraccion || 0)) * 100) / 100;
  } else if (neto == null) {
    neto = total;
  }

  const moneda = metadata.moneda || ((item.cr168_detalle || '').includes('USD') ? 'USD' : 'PEN');

  return {
    fechaVencimiento,
    condicionPago: metadata.condicion_pago || (fechaVencimiento && item.cr168_fechadelgasto && fechaVencimiento !== item.cr168_fechadelgasto.split('T')[0] ? 'CREDITO' : 'CONTADO'),
    aplicaDetraccion,
    pctDetraccion,
    montoDetraccion: montoDetraccion || 0,
    montoNeto: neto,
    cuentaBancoNacion: metadata.cuenta_banco_nacion || null,
    tipoBienServicio: metadata.tipo_bien_servicio || null,
    moneda
  };
}

/**
 * Normaliza nombres comerciales de proveedores para emparejamiento por similitud
 * Remueve sufijos societarios comunes (S.A.C., S.A., E.I.R.L., etc.) y caracteres especiales
 */
function normalizeProviderName(name) {
  if (!name) return '';
  let norm = name.toUpperCase().trim();
  norm = norm.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  norm = norm.replace(/\b(S\.?A\.?C\.?|S\.?A\.?|E\.?I\.?R\.?L\.?|S\.?R\.?L\.?|SOCIEDAD ANONIMA CERRADA|SOCIEDAD ANONIMA|EMPRESA INDIVIDUAL DE RESPONSABILIDAD LIMITADA|CORPORATION|CORP|INC|LLC|LTD|SUCURSAL DEL PERU|DEL PERU)\b/gi, ' ');
  norm = norm.replace(/[^A-Z0-9\s]/g, ' ');
  return norm.replace(/\s+/g, ' ').trim();
}

/**
 * Obtiene las iniciales (1 o 2 letras) de un proveedor para su avatar por defecto
 */
function getProviderInitials(name) {
  if (!name) return 'PR';
  const clean = name.replace(/^(S\.?A\.?C\.?|SAC|S\.?A\.?|SA|S\.?R\.?L\.?|SRL|E\.?I\.?R\.?L\.?|EIRL)\s+/i, '')
                    .replace(/\s+(S\.?A\.?C\.?|SAC|S\.?A\.?|SA|S\.?R\.?L\.?|SRL|E\.?I\.?R\.?L\.?|EIRL)$/i, '')
                    .trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return clean.substring(0, 2).toUpperCase() || 'PR';
}

/**
 * Paleta de colores consistente para el avatar sin logo según el nombre del proveedor
 */
function getProviderAvatarColor(name) {
  const colors = [
    { bg: '#eff6ff', border: '#bfdbfe', text: '#1d4ed8' }, // blue
    { bg: '#f0fdf4', border: '#bbf7d0', text: '#15803d' }, // green
    { bg: '#faf5ff', border: '#e9d5ff', text: '#7e22ce' }, // purple
    { bg: '#fff7ed', border: '#fed7aa', text: '#c2410c' }, // orange
    { bg: '#fdf2f8', border: '#fbcfe8', text: '#be185d' }, // pink
    { bg: '#ecfeff', border: '#a5f3fc', text: '#0e7490' }, // cyan
    { bg: '#f8fafc', border: '#cbd5e1', text: '#334155' }, // slate
  ];
  let hash = 0;
  for (let i = 0; i < (name || '').length; i++) {
    hash = (hash << 5) - hash + name.charCodeAt(i);
    hash |= 0;
  }
  return colors[Math.abs(hash) % colors.length];
}

export default function AdminDashboard({ onLogout }) {
  const [expenses, setExpenses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);
  
  // Filtros
  const [empresaFilter, setEmpresaFilter] = useState('');
  const [equipoFilter, setEquipoFilter] = useState('');
  const [vendedorFilter, setVendedorFilter] = useState('');
  const [estadoFilter, setEstadoFilter] = useState('');
  const [aprobadoFilter, setAprobadoFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  
  // Ordenamiento de Fecha
  const [dateOrder, setDateOrder] = useState('desc'); // 'desc' (más recientes) o 'asc' (más antiguos)
  const [sortField, setSortField] = useState('cr168_fechadelgasto'); // 'cr168_fechadelgasto' o 'createdon'
  
  // Elemento seleccionado para ver detalle
  const [activeExpense, setActiveExpense] = useState(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isCheckingErp, setIsCheckingErp] = useState(false);
  const [isSendingErp, setIsSendingErp] = useState(false);
  const [erpBanner, setErpBanner] = useState(null);
  
  // Estado del token (obtenido del backend)
  const [tokenInfo, setTokenInfo] = useState(null);

  // Modal de Desembolso
  const [showDisburseModal, setShowDisburseModal] = useState(false);
  const [disburseFile, setDisburseFile] = useState(null);
  const [disburseIdManual, setDisburseIdManual] = useState('');
  const [isDisbursing, setIsDisbursing] = useState(false);
  const [disburseStatus, setDisburseStatus] = useState('');

  // Control de Zoom de Imagen (Lupa)
  const [isZoomed, setIsZoomed] = useState(false);
  const [zoomPos, setZoomPos] = useState({ x: 50, y: 50 });

  // Estados de exportación de ZIP con imágenes
  const [isExporting, setIsExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState('');

  // Dropdown de exportación
  const [showExportDropdown, setShowExportDropdown] = useState(false);
  const dropdownRef = useRef(null);
  const topVendorSelectRef = useRef(null);
  const isAutoSyncingRef = useRef(false);

  // Módulos y Navegación del Panel Lateral
  const [activeModule, setActiveModule] = useState('rindegastos'); // 'rindegastos' | 'rindeviajes' | 'rindeplanes' | 'buzon' | 'prestamos' | 'cxc' | 'cabify-taxi' | 'cabify-delivery' | 'proveedores'
  // Solo en memoria: se mantiene al cambiar de módulo, pero se pide de nuevo al recargar la página o abrir otra pestaña.
  const [prestamosDesbloqueado, setPrestamosDesbloqueado] = useState(false);
  const [cabifyMenuOpen, setCabifyMenuOpen] = useState(false);
  const [rindegastosSubTab, setRindegastosSubTab] = useState('tabla'); // 'tabla' | 'estadisticas' | 'envios'
  const [buzonSubTab, setBuzonSubTab] = useState('tabla'); // 'tabla' | 'notas' | 'estadisticas'
  // Meses elegidos ('YYYY-MM') en el bloque "Gastos por Equipo / Área" de las estadísticas de RindeGastos; vacío = total general
  const [areaMonths, setAreaMonths] = useState([]);
  const [areaMenuOpen, setAreaMenuOpen] = useState(false);
  const areaMenuRef = useRef(null);
  useEffect(() => {
    if (!areaMenuOpen) return undefined;
    const onDown = (e) => { if (areaMenuRef.current && !areaMenuRef.current.contains(e.target)) setAreaMenuOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setAreaMenuOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [areaMenuOpen]);
  const isBuzonView = activeModule === 'buzon';
  const isEnviosView = activeModule === 'rindegastos' && rindegastosSubTab === 'envios';
  const [prestamosSubTab, setPrestamosSubTab] = useState('tabla'); // 'tabla' | 'estadisticas'
  const sidebarCollapsed = false;

  // Plataforma de Préstamos Dataverse
  const [loans, setLoans] = useState([]);
  const [loansLoaded, setLoansLoaded] = useState(false);
  const [loansError, setLoansError] = useState(null);
  const [loanFilterEmpresa, setLoanFilterEmpresa] = useState('');
  const [loanFilterEstado, setLoanFilterEstado] = useState('');
  const [loanFilterMes, setLoanFilterMes] = useState('');
  const [expandedLoanId, setExpandedLoanId] = useState(null);
  const [isSavingLoan, setIsSavingLoan] = useState(false);
  const [updatingCuotaId, setUpdatingCuotaId] = useState(null);
  const [isAddLoanModalOpen, setIsAddLoanModalOpen] = useState(false);

  // Formulario de Préstamos
  const [newLoanTrabajador, setNewLoanTrabajador] = useState('');
  const [newLoanEmpresa, setNewLoanEmpresa] = useState('BLISSCORP');
  const [newLoanMonto, setNewLoanMonto] = useState('');
  const [newLoanMotivo, setNewLoanMotivo] = useState('');
  const [newLoanFechaDesembolso, setNewLoanFechaDesembolso] = useState('');
  const [newLoanModalidad, setNewLoanModalidad] = useState('Pago Único');
  const [newLoanNumeroCuotas, setNewLoanNumeroCuotas] = useState(1);
  const [newLoanFechaInicioPago, setNewLoanFechaInicioPago] = useState('');
  const [newLoanIncluirGrati, setNewLoanIncluirGrati] = useState(false);
  const [newLoanTipoGrati, setNewLoanTipoGrati] = useState('diciembre');
  // Cuotas con montos distintos: montos (texto) por cuota en orden cronológico y cuáles editó la persona a mano
  const [newLoanCustomOn, setNewLoanCustomOn] = useState(false);
  const [newLoanCustomAmounts, setNewLoanCustomAmounts] = useState([]);
  const [newLoanCustomEdited, setNewLoanCustomEdited] = useState([]);
  const loanSlots = useMemo(() => {
    if (newLoanModalidad !== 'Pago en Cuotas' || !newLoanFechaInicioPago) return [];
    return buildLoanSlots({
      fechaInicioPago: newLoanFechaInicioPago,
      numeroCuotas: newLoanNumeroCuotas,
      modalidad: newLoanModalidad,
      incluirGrati: newLoanIncluirGrati,
      tipoGrati: newLoanTipoGrati
    });
  }, [newLoanModalidad, newLoanFechaInicioPago, newLoanNumeroCuotas, newLoanIncluirGrati, newLoanTipoGrati]);
  const loanCustomActive = newLoanCustomOn && loanSlots.length > 1;
  // Al activar la opción, o al cambiar el monto o la cantidad de cuotas, se vuelve a proponer la división en partes iguales
  useEffect(() => {
    if (!newLoanCustomOn || loanSlots.length < 2) return;
    const parts = splitEqualCents(toCents(newLoanMonto) || 0, loanSlots.length);
    setNewLoanCustomAmounts(parts.map(c => (c / 100).toFixed(2)));
    setNewLoanCustomEdited(parts.map(() => false));
  }, [newLoanCustomOn, loanSlots.length, newLoanMonto]);
  const loanCustomCheck = loanCustomActive
    ? validateCustomAmounts(newLoanCustomAmounts.map(v => (v === '' ? NaN : Number(v))), newLoanMonto, loanSlots.length)
    : { ok: true };
  const loanCustomSumCents = newLoanCustomAmounts.reduce((acc, v) => acc + (toCents(v) || 0), 0);
  const loanCustomDiffCents = (toCents(newLoanMonto) || 0) - loanCustomSumCents;
  const [newLoanEstado, setNewLoanEstado] = useState('Pendiente');


  // Estado para la sincronización diaria de facturas desde el buzón de correo
  const [isSyncingInvoices, setIsSyncingInvoices] = useState(false);
  const [isExtractingVoucherId, setIsExtractingVoucherId] = useState(false);
  const [syncBanner, setSyncBanner] = useState(null);

  // Ordenamiento interactivo de proveedores en estadísticas financieras de buzón
  const [buzonProviderSortKey, setBuzonProviderSortKey] = useState('total'); // 'total' | 'nombre' | 'ruc' | 'facturas' | 'spot' | 'neto' | 'estado'
  const [buzonProviderSortDir, setBuzonProviderSortDir] = useState('desc'); // 'asc' | 'desc'

  // Logos de proveedores en Supabase
  const [providerLogos, setProviderLogos] = useState({});
  const [loadingLogoKey, setLoadingLogoKey] = useState(null);
  const [logoMenuOpenKey, setLogoMenuOpenKey] = useState(null);
  const [targetProviderForLogo, setTargetProviderForLogo] = useState(null);
  const logoFileInputRef = useRef(null);
  const logoMenuRef = useRef(null);

  // Filtro de Rango de Fechas (Calendario Visual)
  const [filterStartDate, setFilterStartDate] = useState(null); // 'YYYY-MM-DD'
  const [filterEndDate, setFilterEndDate] = useState(null); // 'YYYY-MM-DD'
  const [showCalendarPopover, setShowCalendarPopover] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState(new Date().getMonth());
  const [calendarYear, setCalendarYear] = useState(new Date().getFullYear());
  const calendarRef = useRef(null);

  // Voucher de desembolso individual
  const [drawerVoucherFile, setDrawerVoucherFile] = useState(null);
  const [drawerHasXml, setDrawerHasXml] = useState(false);

  // Edición de Información del Comprobante
  const [isEditingComprobante, setIsEditingComprobante] = useState(false);

  // Edición de Información del Vendedor
  const [isEditingVendedor, setIsEditingVendedor] = useState(false);

  // Control de Zoom para Voucher de Propina (Lupa)
  const [isZoomedPropina, setIsZoomedPropina] = useState(false);
  const [zoomPosPropina, setZoomPosPropina] = useState({ x: 50, y: 50 });

  // Control de Zoom para Foto Evidencia (Lupa)
  const [isZoomedEvidencia, setIsZoomedEvidencia] = useState(false);
  const [zoomPosEvidencia, setZoomPosEvidencia] = useState({ x: 50, y: 50 });

  // Manejador del movimiento del mouse para el zoom de la propina
  const handleMouseMovePropina = (e) => {
    if (!isZoomedPropina) return;
    const { left, top, width, height } = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - left) / width) * 100;
    const y = ((e.clientY - top) / height) * 100;
    setZoomPosPropina({ x, y });
  };

  // Manejador del movimiento del mouse para el zoom de la foto evidencia
  const handleMouseMoveEvidencia = (e) => {
    if (!isZoomedEvidencia) return;
    const { left, top, width, height } = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - left) / width) * 100;
    const y = ((e.clientY - top) / height) * 100;
    setZoomPosEvidencia({ x, y });
  };

  // Manejador del movimiento del mouse para el zoom
  const handleMouseMove = (e) => {
    if (!isZoomed) return;
    const { left, top, width, height } = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - left) / width) * 100;
    const y = ((e.clientY - top) / height) * 100;
    setZoomPos({ x, y });
  };

  // Verificación dinámica de disponibilidad de archivo XML para comprobantes de buzón
  useEffect(() => {
    if (!activeExpense) {
      setDrawerHasXml(false);
      return;
    }

    const isBuzon = Boolean(
      (activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[Factura Correo]')) ||
      (activeExpense.cr168_titulodegasto && activeExpense.cr168_titulodegasto.startsWith('[Factura]'))
    );

    const hasXmlAlready = Boolean(
      (activeExpense.cr168_archivo_xml_name && activeExpense.cr168_archivo_xml_name.toLowerCase().endsWith('.xml')) ||
      activeExpense.cr168_archivo_xml ||
      (activeExpense.cr168_detalle && activeExpense.cr168_detalle.match(/\(XML:\s*([^)]+)\)/i))
    );

    if (hasXmlAlready) {
      setDrawerHasXml(true);
      return;
    }

    if (isBuzon) {
      let isCancelled = false;
      fetch(`/api/gastos/xml?id=${activeExpense.cr168_reportedegastosid}`, { method: 'HEAD' })
        .then(res => {
          if (!isCancelled && res.ok) {
            setDrawerHasXml(true);
          }
        })
        .catch(() => {});
      return () => {
        isCancelled = true;
      };
    } else {
      setDrawerHasXml(false);
    }
  }, [activeExpense]);

  // Resetear el zoom y edición al cerrar o cambiar de gasto
  useEffect(() => {
    if (!activeExpense) {
      setIsZoomed(false);
      setZoomPos({ x: 50, y: 50 });
      setIsZoomedPropina(false);
      setZoomPosPropina({ x: 50, y: 50 });
      setIsZoomedEvidencia(false);
      setZoomPosEvidencia({ x: 50, y: 50 });
      setIsEditingComprobante(false);
      setIsEditingVendedor(false);
    }
    setDrawerVoucherFile(null);
  }, [activeExpense]);

  // Cerrar el dropdown, popover y menú de logo al hacer clic fuera
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setShowExportDropdown(false);
      }
      if (calendarRef.current && !calendarRef.current.contains(event.target)) {
        setShowCalendarPopover(false);
      }
      if (logoMenuRef.current && !logoMenuRef.current.contains(event.target)) {
        setLogoMenuOpenKey(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  // Consultar préstamos y cuotas desde Dataverse
  const fetchLoans = async () => {
    setLoansLoaded(false);
    setLoansError(null);
    try {
      const res = await fetch('/api/prestamos');
      const data = await res.json();
      if (data.success && Array.isArray(data.loans)) {
        setLoans(data.loans);
      } else {
        throw new Error(data.error || 'Respuesta inesperada del servidor');
      }
    } catch (err) {
      console.error('[Dashboard] Error al consultar préstamos de Dataverse:', err);
      setLoansError(err.message);
    } finally {
      setLoansLoaded(true);
    }
  };

  useEffect(() => {
    // Limpiar residuos de mock data en localStorage
    if (typeof window !== 'undefined') {
      localStorage.removeItem('bliss_loans');
    }
    fetchLoans();
  }, []);


  // Cargar datos al iniciar
  const fetchExpenses = async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/gastos');
      if (!response.ok) throw new Error('No se pudieron obtener los gastos.');
      const data = await response.json();
      setExpenses(data);
    } catch (err) {
      if (!silent) setError(err.message);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  // Función para sincronizar facturas PDF desde el buzón proveedores.pe@blisscorp.lat
  const handleSyncInvoices = async () => {
    if (isSyncingInvoices) return;
    setIsSyncingInvoices(true);
    setSyncBanner({ type: 'info', text: 'Buscando facturas en .PDF en proveedores.pe@blisscorp.lat...' });

    try {
      const res = await fetch('/api/cron/sync-invoices', { method: 'POST' });
      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(data.details || data.error || 'Error en la sincronización');
      }

      if (data.processedCount > 0) {
        setSyncBanner({
          type: 'success',
          text: `¡Éxito! Se ingresaron ${data.processedCount} nueva(s) factura(s) a nombre de Adrián Murakami.`
        });
        await fetchExpenses();
      } else {
        setSyncBanner({
          type: 'info',
          text: 'No hay facturas nuevas en formato .PDF en el buzón de correo.'
        });
      }

      // También enriquecer nuevos gastos de PowerApps pendientes si existen
      try {
        // force=1: el botón manual reintenta también los gastos que la IA dejó "descansando" tras un intento fallido
        const enrichRes = await fetch('/api/cron/enrich-expenses?force=1', { method: 'POST' });
        const enrichData = await enrichRes.json();
        if (enrichData.success && enrichData.processedCount > 0) {
          setSyncBanner({
            type: 'success',
            text: `¡Éxito! Se enriquecieron ${enrichData.processedCount} nuevo(s) gasto(s) con IA.`
          });
          await fetchExpenses();
        }
      } catch (enrichErr) {
        console.warn('[Dashboard] Error en enrich-expenses manual:', enrichErr.message);
      }

      // También enriquecer nuevos vouchers bancarios pendientes si existen
      try {
        const voucherRes = await fetch('/api/cron/enrich-vouchers', { method: 'POST' });
        const voucherData = await voucherRes.json();
        if (voucherData.success && voucherData.processedCount > 0) {
          setSyncBanner({
            type: 'success',
            text: `💳 ¡Éxito! Se procesaron ${voucherData.processedCount} voucher(s) con ID de desembolso.`
          });
          await fetchExpenses();
        }
      } catch (voucherErr) {
        console.warn('[Dashboard] Error en enrich-vouchers manual:', voucherErr.message);
      }
    } catch (err) {
      console.error('[Dashboard] Error en handleSyncInvoices:', err);
      setSyncBanner({
        type: 'error',
        text: `Error al sincronizar: ${err.message}`
      });
    } finally {
      setIsSyncingInvoices(false);
      setTimeout(() => setSyncBanner(null), 8000);
    }
  };

  // Probar conectividad con el ERP Sea Fácil (Niuxpro)
  const handlePingErp = async () => {
    if (isCheckingErp) return;
    setIsCheckingErp(true);
    try {
      const res = await fetch('/api/erp/send-expense?ping=true');
      const data = await res.json();
      if (res.ok && data.success) {
        alert(`✅ Conexión exitosa con el ERP Sea Fácil:\n${JSON.stringify(data.data, null, 2)}`);
      } else {
        alert(`! No se pudo conectar con el ERP: ${data.error || 'Error desconocido'}`);
      }
    } catch (err) {
      alert(`❌ Error al probar conexión con ERP: ${err.message}`);
    } finally {
      setIsCheckingErp(false);
    }
  };

  // Enviar un comprobante a Sea Fácil vía API
  // Al entrar o salir de Gastos Envíos se limpian los filtros por persona y estado: la lista de origen es otra
  const cambiarSubTabRindegastos = (destino) => {
    if ((destino === 'envios') !== (rindegastosSubTab === 'envios')) {
      setVendedorFilter('');
      setEquipoFilter('');
      setEmpresaFilter('');
      setEstadoFilter('');
      setAprobadoFilter('');
    }
    setRindegastosSubTab(destino);
    setSelectedIds([]);
  };

  const handleSendToErp = async (expenseId) => {
    if (!expenseId || isSendingErp) return;
    setIsSendingErp(true);
    setErpBanner({ type: 'info', text: 'Despachando comprobante hacia Sea Fácil (Niuxpro)...' });

    try {
      const res = await fetch('/api/erp/send-expense', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expenseId })
      });
      const data = await res.json();

      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Error en la respuesta del ERP');
      }

      const itemResult = data.results && data.results[0] ? data.results[0] : null;
      if (itemResult && itemResult.success === false) {
        throw new Error(itemResult.error || 'El ERP no procesó el comprobante');
      }
      const erpData = itemResult?.erpResult?.data;
      const alreadyProcessed = itemResult?.erpResult?.alreadyProcessed;

      if (alreadyProcessed) {
        setErpBanner({
          type: 'success',
          text: `ℹ️ El comprobante ya estaba registrado en Sea Fácil (ID Compra: #${erpData?.id_compra || 'OK'}).`
        });
        alert(`ℹ️ El comprobante ya existe en Sea Fácil:\nID Compra: #${erpData?.id_compra || ''}\nEstado: ${erpData?.estado || 'GE'}`);
      } else if (erpData?.estado === 'VA') {
        setErpBanner({
          type: 'success',
          text: `✅ ¡Éxito! Comprobante recibido y VALIDADO en el ERP Sea Fácil (ID Compra: #${erpData.id_compra}).`
        });
        alert(`✅ Comprobante recibido y validado en Sea Fácil:\nID Compra: #${erpData.id_compra}\nEstado: VALIDADO (VA)\nDestino Contable: ${erpData.destino || 'RC'}`);
      } else if (erpData?.estado === 'OB') {
        const obs = erpData.observaciones ? erpData.observaciones.join('\n• ') : 'Pendiente de resolución en ERP';
        setErpBanner({
          type: 'warning',
          text: `! Comprobante recibido en Sea Fácil con observaciones (ID: #${erpData.id_compra}).`
        });
        alert(`! Comprobante recibido en Sea Fácil pero quedó OBSERVADO:\nID Compra: #${erpData.id_compra}\nObservaciones:\n• ${obs}`);
      } else {
        setErpBanner({
          type: 'info',
          text: `Comprobante procesado por el ERP: ${data.message || 'Completado'}`
        });
      }
    } catch (err) {
      console.error('[Dashboard] Error al enviar gasto a ERP:', err);
      setErpBanner({
        type: 'error',
        text: `Error al enviar a ERP: ${err.message}`
      });
      alert(`❌ Error al enviar comprobante a Sea Fácil: ${err.message}`);
    } finally {
      setIsSendingErp(false);
      setTimeout(() => setErpBanner(null), 10000);
    }
  };

  const fetchTokenStatus = async () => {
    try {
      const response = await fetch('/api/status');
      if (response.ok) {
        const data = await response.json();
        setTokenInfo(data.tokenStatus);
      }
    } catch (err) {
      console.error('Error fetching token status:', err);
    }
  };

  // Sincronización periódica y automática en segundo plano (Buzón + Enriquecimiento IA)
  const runAutoSync = async () => {
    if (isAutoSyncingRef.current) return;
    // Una pestaña en segundo plano (olvidada abierta) no debe seguir disparando buzón e IA todo el día.
    if (typeof document !== 'undefined' && document.hidden) return;
    isAutoSyncingRef.current = true;

    try {
      const now = Date.now();
      const lastSync = parseInt(localStorage.getItem('lastAutoSyncTimestamp') || '0', 10);
      const COOLDOWN_MS = 2 * 60 * 1000; // 2 minutos de enfriamiento para buzón de Graph

      // 1. Sincronización del buzón de correo proveedores.pe@blisscorp.lat
      if (now - lastSync >= COOLDOWN_MS) {
        try {
          const buzonRes = await fetch('/api/cron/sync-invoices', { method: 'POST' });
          const buzonData = await buzonRes.json();
          if (buzonData.success) {
            localStorage.setItem('lastAutoSyncTimestamp', now.toString());
            if (buzonData.processedCount > 0) {
              setSyncBanner({
                type: 'success',
                text: `📬 Sync automático: ${buzonData.processedCount} nueva(s) factura(s) del buzón ingresadas.`
              });
              fetchExpenses(true);
              setTimeout(() => setSyncBanner(null), 8000);
            }
          }
        } catch (buzonErr) {
          console.warn('[AutoSync] Error sincronizando buzón:', buzonErr.message);
        }
      }

      // 2. Auto-enriquecimiento IA para nuevos gastos pendientes de PowerApps
      try {
        const enrichRes = await fetch('/api/cron/enrich-expenses', { method: 'POST' });
        const enrichData = await enrichRes.json();
        if (enrichData.success && enrichData.processedCount > 0) {
          setSyncBanner({
            type: 'success',
            text: `✨ Enriquecimiento IA: ${enrichData.processedCount} gasto(s) procesado(s) exitosamente.`
          });
          fetchExpenses(true);
          setTimeout(() => setSyncBanner(null), 8000);
        }
      } catch (enrichErr) {
        console.warn('[AutoSync] Error en enriquecimiento IA:', enrichErr.message);
      }

      // 3. Auto-enriquecimiento de ID Desembolso para vouchers bancarios pendientes
      try {
        const voucherRes = await fetch('/api/cron/enrich-vouchers', { method: 'POST' });
        const voucherData = await voucherRes.json();
        if (voucherData.success && voucherData.processedCount > 0) {
          setSyncBanner({
            type: 'success',
            text: `💳 Vouchers procesados: ${voucherData.processedCount} ID(s) de desembolso extraído(s) con éxito.`
          });
          fetchExpenses(true);
          setTimeout(() => setSyncBanner(null), 8000);
        }
      } catch (voucherErr) {
        console.warn('[AutoSync] Error en enriquecimiento de vouchers:', voucherErr.message);
      }
    } catch (err) {
      console.warn('[AutoSync] Error general en sync automático:', err.message);
    } finally {
      isAutoSyncingRef.current = false;
    }
  };

  // Consultar logos de proveedores desde Supabase
  const fetchProviderLogos = useCallback(async () => {
    try {
      const res = await fetch('/api/proveedores/logo');
      const data = await res.json();
      if (data.success && data.logos) {
        setProviderLogos(data.logos);
      }
    } catch (err) {
      console.warn('[Dashboard] Error al consultar logos de proveedores:', err);
    }
  }, []);

  useEffect(() => {
    fetchExpenses();
    fetchTokenStatus();
    fetchProviderLogos();

    // Sincronización inicial en background al montar la app
    runAutoSync();

    // Polling recurrente cada 2.5 minutos (150 segundos) mientras la pestaña está activa
    const syncIntervalId = setInterval(() => {
      runAutoSync();
    }, 150000);

    return () => {
      clearInterval(syncIntervalId);
    };
  }, [fetchProviderLogos]);

  // Manejador para abrir el selector de archivo para el logo
  const handleTriggerUpload = (provider) => {
    setTargetProviderForLogo(provider);
    setLogoMenuOpenKey(null);
    if (logoFileInputRef.current) {
      logoFileInputRef.current.value = '';
      logoFileInputRef.current.click();
    }
  };

  // Manejador al seleccionar archivo de logo: optimiza y sube a Supabase
  const handleLogoFileChange = async (e) => {
    const file = e.target.files?.[0];
    if (!file || !targetProviderForLogo) return;

    if (file.size > 5 * 1024 * 1024) {
      alert('La imagen no debe superar los 5 MB.');
      return;
    }

    const p = targetProviderForLogo;
    setLoadingLogoKey(p.key);

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('providerKey', p.key);
      formData.append('providerName', p.nombre || '');
      if (p.ruc) formData.append('ruc', p.ruc);

      const res = await fetch('/api/proveedores/logo', {
        method: 'POST',
        body: formData
      });
      const result = await res.json();

      if (result.success && result.logoUrl) {
        setProviderLogos(prev => ({
          ...prev,
          [p.key]: {
            provider_key: p.key,
            logo_url: result.logoUrl,
            provider_name: p.nombre,
            ruc: p.ruc
          }
        }));
      } else {
        alert(`Error al guardar logo en Supabase: ${result.error || 'Ocurrió un error inesperado.'}`);
      }
    } catch (err) {
      console.error('Error al subir logo a Supabase:', err);
      alert(`Error de red al subir logo: ${err.message}`);
    } finally {
      setLoadingLogoKey(null);
      setTargetProviderForLogo(null);
      if (logoFileInputRef.current) logoFileInputRef.current.value = '';
    }
  };

  // Manejador para eliminar logo de Supabase
  const handleDeleteLogo = async (provider) => {
    setLogoMenuOpenKey(null);
    const confirmDelete = window.confirm(`¿Seguro que deseas eliminar el logo de "${provider.nombre}"?`);
    if (!confirmDelete) return;

    setLoadingLogoKey(provider.key);
    try {
      const res = await fetch(`/api/proveedores/logo?key=${encodeURIComponent(provider.key)}`, {
        method: 'DELETE'
      });
      const result = await res.json();
      if (result.success) {
        setProviderLogos(prev => {
          const next = { ...prev };
          delete next[provider.key];
          return next;
        });
      } else {
        alert(`Error al eliminar logo de Supabase: ${result.error || 'Ocurrió un error inesperado.'}`);
      }
    } catch (err) {
      console.error('Error al eliminar logo de Supabase:', err);
      alert(`Error de red al eliminar logo: ${err.message}`);
    } finally {
      setLoadingLogoKey(null);
    }
  };


  // Partición de datos: Rendiciones de Colaboradores vs Facturas del Buzón de Proveedores
  const todasRendiciones = useMemo(() => {
    return expenses.filter(e => !(e.cr168_detalle || '').startsWith('[Factura Correo]'));
  }, [expenses]);

  // Los gastos de tipo "Envío" tienen pestaña propia: no se mezclan con la tabla de comprobantes ni con las estadísticas
  const rendicionExpenses = useMemo(() => {
    return todasRendiciones.filter(e => esGastoEnvio(e) === isEnviosView);
  }, [todasRendiciones, isEnviosView]);

  // Gastos de rendición que parecen el mismo comprobante (mismo RUC y número, tolerando 8/B, 0/O...): id → los otros gastos
  const duplicateIndex = useMemo(() => buildDuplicateIndex(todasRendiciones), [todasRendiciones]);

  const buzonExpenses = useMemo(() => {
    const raw = expenses.filter(e => (e.cr168_detalle || '').startsWith('[Factura Correo]'));

    // Deduplicación defensiva en el cliente: si existen registros duplicados en Dataverse,
    // consolidar priorizando el registro desembolsado/pagado o con comprobante asignado
    const map = new Map();
    for (const exp of raw) {
      const ruc = (exp.cr168_rucdelcomercio || '').trim();
      const num = (exp.cr168_numerodecomprobante || '').trim().toUpperCase();
      // Mismo comprobante = mismo número y monto. Se usa así (sin RUC) porque a facturas del extranjero (Storepoint,
      // Novascent...) la IA a veces no les saca el RUC y, con la clave por RUC, el duplicado no se ocultaba.
      const numKey = num.replace(/[^A-Z0-9]/g, '');
      const amountKey = Number(exp.cr168_montototalincluyendoigv || 0).toFixed(2);
      const key = numKey.length >= 4 ? `NUM::${numKey}::${amountKey}` : ((ruc && num) ? `${ruc}::${num}` : exp.cr168_reportedegastosid);

      if (!map.has(key)) {
        map.set(key, exp);
      } else {
        const existing = map.get(key);
        const isExpPaid = isExpensePaid(exp);
        const isExistingPaid = isExpensePaid(existing);

        if (isExpPaid && !isExistingPaid) {
          map.set(key, exp);
        } else if (isExpPaid && isExistingPaid) {
          // Si ambos están pagados, conservar el más recientemente actualizado
          const expDate = new Date(exp.modifiedon || exp.createdon || 0);
          const existDate = new Date(existing.modifiedon || existing.createdon || 0);
          if (expDate > existDate) {
            map.set(key, exp);
          }
        }
      }
    }
    return Array.from(map.values());
  }, [expenses]);

  // Notas de crédito emparejadas con la factura que rectifican (neteo)
  const creditLinks = useMemo(() => buildCreditNoteLinks(buzonExpenses), [buzonExpenses]);

  // Una factura "neteada" ya no es una cuenta por pagar; la nota de crédito no se aprueba ni se desembolsa
  const isCreditSettled = useCallback((item) => {
    if (!item) return false;
    if (getExpenseDocumentKind(item) === 'NC') return true;
    return Boolean(creditLinks.byInvoice.get(item.cr168_reportedegastosid)?.netted);
  }, [creditLinks]);

  // Pestaña "Notas de Crédito": una fila por nota con la factura que rectifica y el estado del neteo
  const creditNoteRows = useMemo(() => {
    return buzonExpenses
      .filter(e => getExpenseDocumentKind(e) === 'NC')
      .map(nc => {
        const target = creditLinks.byNote.get(nc.cr168_reportedegastosid) || null;
        const entry = target ? creditLinks.byInvoice.get(target.cr168_reportedegastosid) : null;
        const ncFin = getSignedInvoiceFinancials(nc);
        const ncMonto = Math.abs(ncFin.monto);
        let estado = 'sin_factura';
        let facMonto = null;
        let saldo = null;
        if (target) {
          facMonto = Math.abs(Number(target.cr168_montototalincluyendoigv || 0));
          saldo = Math.max(0, facMonto - (entry?.applied || ncMonto));
          estado = entry?.netted ? 'total' : 'parcial';
        }
        if (esNotaCreditoDeCorreccion(nc)) estado = 'correccion';
        const ref = (parseProviderMetadataTag(nc.cr168_detalle) || {}).documento_referencia || null;
        return { nc, target, moneda: ncFin.moneda === 'USD' ? 'USD' : 'PEN', ncMonto, facMonto, saldo, estado, ref };
      });
  }, [buzonExpenses, creditLinks]);

  // Lista única de equipos/áreas para el selector de filtros (basada en colaboradores de rendición)
  const equiposList = useMemo(() => {
    const list = rendicionExpenses.map(e => getVendorArea(e.cr168_vendedor)).filter(Boolean);
    return [...new Set(list)].sort();
  }, [rendicionExpenses]);

  // Lista única de vendedores para el selector de filtros (exclusivo rendición de colaboradores)
  const vendorsList = useMemo(() => {
    const list = rendicionExpenses.map(e => e.cr168_vendedor).filter(Boolean);
    return [...new Set(list)].sort();
  }, [rendicionExpenses]);

  // Lista única de empresas para el selector de filtros
  const empresasList = useMemo(() => {
    const targetList = isBuzonView ? buzonExpenses : rendicionExpenses;
    const list = targetList.map(e => e.cr168_empresa).filter(Boolean);
    return [...new Set(list)].sort();
  }, [isBuzonView, buzonExpenses, rendicionExpenses]);

  // Lista única de estados
  const statesList = useMemo(() => {
    const targetList = isBuzonView ? buzonExpenses : rendicionExpenses;
    const list = targetList.map(e => ({
      val: e.cr168_estado,
      text: e['cr168_estado@OData.Community.Display.V1.FormattedValue'] || 'Pendiente'
    }));
    const unique = [];
    const map = new Map();
    for (const item of list) {
      if (!map.has(item.val)) {
        map.set(item.val, true);
        unique.push(item);
      }
    }
    return unique.sort((a, b) => a.text.localeCompare(b.text));
  }, [isBuzonView, buzonExpenses, rendicionExpenses]);

  // Filtrado y búsqueda de gastos según la pestaña activa
  const filteredExpenses = useMemo(() => {
    // Si la vista activa es buzón de proveedores, el dataset base es buzonExpenses; en caso contrario, rendicionExpenses
    const baseList = isBuzonView ? buzonExpenses : rendicionExpenses;

    return baseList.filter(item => {
      // Las notas de crédito tienen su propia pestaña: no se mezclan con las facturas del buzón
      if (isBuzonView && getExpenseDocumentKind(item) === 'NC') return false;
      const vendorArea = getVendorArea(item.cr168_vendedor);
      const matchesEmpresa = empresaFilter ? item.cr168_empresa === empresaFilter : true;
      const matchesEquipo = equipoFilter ? vendorArea === equipoFilter : true;
      const matchesVendedor = vendedorFilter ? item.cr168_vendedor === vendedorFilter : true;
      const isSettled = isBuzonView && isCreditSettled(item);
      const matchesEstado = estadoFilter ? !isSettled && String(item.cr168_estado) === String(estadoFilter) : true;
      const matchesAprobado = aprobadoFilter ? !isSettled && String(item.cr168_aprobado) === String(aprobadoFilter) : true;
      
      const searchLower = searchTerm.toLowerCase();
      const matchesSearch = searchTerm ? (
        (item.cr168_empresa && item.cr168_empresa.toLowerCase().includes(searchLower)) ||
        (vendorArea && vendorArea.toLowerCase().includes(searchLower)) ||
        (item.cr168_vendedor && item.cr168_vendedor.toLowerCase().includes(searchLower)) ||
        (item.cr168_nombredelcomercio && item.cr168_nombredelcomercio.toLowerCase().includes(searchLower)) ||
        (item.cr168_rucdelcomercio && item.cr168_rucdelcomercio.toLowerCase().includes(searchLower)) ||
        (item.cr168_numerodecomprobante && item.cr168_numerodecomprobante.toLowerCase().includes(searchLower)) ||
        (item.cr168_detalle && item.cr168_detalle.toLowerCase().includes(searchLower)) ||
        (item.cr168_id_desembolso && String(item.cr168_id_desembolso).toLowerCase().includes(searchLower))
      ) : true;

      // Rango de fechas de gasto
      let matchesDateRange = true;
      if (filterStartDate || filterEndDate) {
        if (item.cr168_fechadelgasto) {
          const expenseDateStr = item.cr168_fechadelgasto.split('T')[0];
          if (filterStartDate && expenseDateStr < filterStartDate) matchesDateRange = false;
          if (filterEndDate && expenseDateStr > filterEndDate) matchesDateRange = false;
        } else {
          matchesDateRange = false;
        }
      }

      return matchesEmpresa && matchesEquipo && matchesVendedor && matchesEstado && matchesAprobado && matchesSearch && matchesDateRange;
    });
  }, [isBuzonView, buzonExpenses, rendicionExpenses, empresaFilter, equipoFilter, vendedorFilter, estadoFilter, aprobadoFilter, searchTerm, filterStartDate, filterEndDate, isCreditSettled]);

  // Ordenamiento de gastos basado en la columna de fecha activa (Gasto, Vencimiento o Creación)
  const sortedExpenses = useMemo(() => {
    const sorted = [...filteredExpenses];
    sorted.sort((a, b) => {
      let dateA = '';
      let dateB = '';
      if (sortField === 'createdon') {
        dateA = a.createdon ? a.createdon.split('T')[0] : '';
        dateB = b.createdon ? b.createdon.split('T')[0] : '';
      } else if (sortField === 'cr168_fecha') {
        dateA = a.cr168_fecha ? a.cr168_fecha.split('T')[0] : (a.cr168_fechadelgasto ? a.cr168_fechadelgasto.split('T')[0] : '');
        dateB = b.cr168_fecha ? b.cr168_fecha.split('T')[0] : (b.cr168_fechadelgasto ? b.cr168_fechadelgasto.split('T')[0] : '');
      } else {
        dateA = a.cr168_fechadelgasto ? a.cr168_fechadelgasto.split('T')[0] : '';
        dateB = b.cr168_fechadelgasto ? b.cr168_fechadelgasto.split('T')[0] : '';
      }
      if (!dateA && !dateB) return 0;
      if (!dateA) return 1;
      if (!dateB) return -1;
      return dateOrder === 'desc' ? dateB.localeCompare(dateA) : dateA.localeCompare(dateB);
    });
    return sorted;
  }, [filteredExpenses, sortField, dateOrder]);

  // Notas de crédito filtradas (búsqueda, empresa y rango de fechas) para la pestaña "Notas de Crédito"
  const filteredCreditNotes = useMemo(() => {
    const searchLower = searchTerm.toLowerCase();
    return creditNoteRows
      .filter(row => {
        const { nc, target, ref } = row;
        if (empresaFilter && nc.cr168_empresa !== empresaFilter) return false;
        if (searchTerm) {
          const haystack = [
            nc.cr168_nombredelcomercio, nc.cr168_rucdelcomercio, nc.cr168_numerodecomprobante, nc.cr168_empresa,
            target?.cr168_numerodecomprobante, ref
          ].filter(Boolean).join(' ').toLowerCase();
          if (!haystack.includes(searchLower)) return false;
        }
        if (filterStartDate || filterEndDate) {
          if (!nc.cr168_fechadelgasto) return false;
          const d = nc.cr168_fechadelgasto.split('T')[0];
          if (filterStartDate && d < filterStartDate) return false;
          if (filterEndDate && d > filterEndDate) return false;
        }
        return true;
      })
      .sort((a, b) => String(b.nc.cr168_fechadelgasto || '').localeCompare(String(a.nc.cr168_fechadelgasto || '')));
  }, [creditNoteRows, searchTerm, empresaFilter, filterStartDate, filterEndDate]);

  // KPIs de la pestaña "Notas de Crédito" (sobre todas las notas, igual que los KPIs del buzón)
  const creditNoteStats = useMemo(() => {
    const empty = () => ({ count: 0, pen: 0, usd: 0 });
    const s = { total: empty(), completo: empty(), parcial: empty(), sinFactura: empty(), correccion: empty() };
    for (const row of creditNoteRows) {
      const bucket = row.estado === 'total' ? s.completo : row.estado === 'parcial' ? s.parcial : row.estado === 'correccion' ? s.correccion : s.sinFactura;
      for (const b of [s.total, bucket]) {
        b.count += 1;
        if (row.moneda === 'USD') b.usd += row.ncMonto;
        else b.pen += row.ncMonto;
      }
    }
    return s;
  }, [creditNoteRows]);

  // Calcular totales para los KPIs generales de la pestaña activa
  const stats = useMemo(() => {
    const currentList = isBuzonView ? buzonExpenses : rendicionExpenses;
    const totalCount = currentList.length;
    const totalAmount = currentList.reduce((sum, e) => sum + (e.cr168_montototalincluyendoigv || 0), 0);
    // Las notas de crédito y las facturas neteadas con ellas no se aprueban ni se desembolsan: quedan fuera de estos conteos
    const flowList = isBuzonView ? currentList.filter(e => !isCreditSettled(e)) : currentList;
    const approvedCount = flowList.filter(e => e.cr168_aprobado).length;
    const pendingApprovalCount = flowList.filter(e => !e.cr168_aprobado).length;
    const pendingDisbursementCount = flowList.filter(e => parseInt(e.cr168_estado, 10) !== 553050001).length;
    const disbursedCount = flowList.filter(e => parseInt(e.cr168_estado, 10) === 553050001).length;

    let totalAmountPEN = 0;
    let totalAmountUSD = 0;
    let totalDetracciones = 0;
    let totalNetoPEN = 0;
    let totalNetoUSD = 0;
    let notasCreditoCount = 0;
    let notasCreditoPEN = 0;
    let notasCreditoUSD = 0;

    if (isBuzonView) {
      currentList.forEach(item => {
        const fin = getSignedInvoiceFinancials(item);
        const monto = fin.monto;
        if (fin.docKind === 'NC') {
          // Las notas de crédito no entran en el total del buzón (bruto): van en su propia pestaña
          notasCreditoCount += 1;
          if (fin.moneda === 'USD') notasCreditoUSD += Math.abs(monto);
          else notasCreditoPEN += Math.abs(monto);
          return;
        }
        if (fin.moneda === 'USD') {
          totalAmountUSD += monto;
          totalNetoUSD += fin.montoNeto || 0;
        } else {
          totalAmountPEN += monto;
          totalNetoPEN += fin.montoNeto || 0;
          totalDetracciones += fin.montoDetraccion || 0;
        }
      });
    } else {
      totalAmountPEN = totalAmount;
    }

    const facturasNeteadas = isBuzonView
      ? Array.from(creditLinks.byInvoice.values()).filter(entry => entry.netted).length
      : 0;

    const pendingDisbursementAmount = flowList
      .filter(e => parseInt(e.cr168_estado, 10) !== 553050001)
      .reduce((sum, e) => sum + (e.cr168_montototalincluyendoigv || 0), 0);

    return {
      pendingDisbursementAmount,
      totalCount,
      totalAmount,
      totalAmountPEN,
      totalAmountUSD,
      // Total del buzón después de restar las notas de crédito
      totalTrasNcPEN: totalAmountPEN - notasCreditoPEN,
      totalTrasNcUSD: totalAmountUSD - notasCreditoUSD,
      totalDetracciones,
      totalNetoPEN,
      totalNetoUSD,
      notasCreditoCount,
      notasCreditoPEN,
      notasCreditoUSD,
      facturasNeteadas,
      approvedCount,
      pendingApprovalCount,
      pendingDisbursementCount,
      disbursedCount
    };
  }, [isBuzonView, buzonExpenses, rendicionExpenses, isCreditSettled, creditLinks]);

  // Cálculos de Analítica Financiera (AISLAMIENTO ESTADÍSTICO: estrictamente sobre gastos de colaboradores de campo)
  const analyticsData = useMemo(() => {
    // Excluir 100% las facturas de proveedores del buzón de las estadísticas de colaboradores
    const list = rendicionExpenses.filter(item => {
      const vendorArea = getVendorArea(item.cr168_vendedor);
      const matchesEmpresa = empresaFilter ? item.cr168_empresa === empresaFilter : true;
      const matchesEquipo = equipoFilter ? vendorArea === equipoFilter : true;
      const matchesVendedor = vendedorFilter ? item.cr168_vendedor === vendedorFilter : true;
      const matchesEstado = estadoFilter ? String(item.cr168_estado) === String(estadoFilter) : true;
      const matchesAprobado = aprobadoFilter ? String(item.cr168_aprobado) === String(aprobadoFilter) : true;
      
      const searchLower = searchTerm.toLowerCase();
      const matchesSearch = searchTerm ? (
        (item.cr168_empresa && item.cr168_empresa.toLowerCase().includes(searchLower)) ||
        (vendorArea && vendorArea.toLowerCase().includes(searchLower)) ||
        (item.cr168_vendedor && item.cr168_vendedor.toLowerCase().includes(searchLower)) ||
        (item.cr168_nombredelcomercio && item.cr168_nombredelcomercio.toLowerCase().includes(searchLower)) ||
        (item.cr168_numerodecomprobante && item.cr168_numerodecomprobante.toLowerCase().includes(searchLower)) ||
        (item.cr168_detalle && item.cr168_detalle.toLowerCase().includes(searchLower)) ||
        (item.cr168_id_desembolso && String(item.cr168_id_desembolso).toLowerCase().includes(searchLower))
      ) : true;

      let matchesDateRange = true;
      if (filterStartDate || filterEndDate) {
        if (item.cr168_fechadelgasto) {
          const expenseDateStr = item.cr168_fechadelgasto.split('T')[0];
          if (filterStartDate && expenseDateStr < filterStartDate) matchesDateRange = false;
          if (filterEndDate && expenseDateStr > filterEndDate) matchesDateRange = false;
        } else {
          matchesDateRange = false;
        }
      }

      return matchesEmpresa && matchesEquipo && matchesVendedor && matchesEstado && matchesAprobado && matchesSearch && matchesDateRange;
    });

    const totalAmount = list.reduce((sum, item) => sum + (item.cr168_montototalincluyendoigv || 0), 0);
    const totalCount = list.length;
    const avgTicket = totalCount > 0 ? totalAmount / totalCount : 0;
    const totalTips = list.reduce((sum, item) => sum + (item.cr168_monto_propina || 0), 0);

    const approvedList = list.filter(item => item.cr168_aprobado);
    const approvedAmount = approvedList.reduce((sum, item) => sum + (item.cr168_montototalincluyendoigv || 0), 0);
    const approvedCount = approvedList.length;

    const disbursedList = list.filter(item => parseInt(item.cr168_estado, 10) === 553050001);
    const disbursedAmount = disbursedList.reduce((sum, item) => sum + (item.cr168_montototalincluyendoigv || 0), 0);
    const disbursedCount = disbursedList.length;

    const pendingDisbursementList = list.filter(item => parseInt(item.cr168_estado, 10) !== 553050001);
    const pendingDisbursementAmount = pendingDisbursementList.reduce((sum, item) => sum + (item.cr168_montototalincluyendoigv || 0), 0);

    // Agrupación por Equipo / Área
    const areaMap = new Map();
    for (const item of list) {
      const area = getVendorArea(item.cr168_vendedor);
      const amount = item.cr168_montototalincluyendoigv || 0;
      if (!areaMap.has(area)) {
        areaMap.set(area, { area, amount: 0, count: 0 });
      }
      const data = areaMap.get(area);
      data.amount += amount;
      data.count += 1;
    }
    const byArea = Array.from(areaMap.values())
      .map(item => ({
        ...item,
        percentage: totalAmount > 0 ? (item.amount / totalAmount) * 100 : 0,
        avgTicket: item.count > 0 ? item.amount / item.count : 0
      }))
      .sort((a, b) => b.amount - a.amount);

    // Agrupación por Vendedor (Ranking de Consumidores)
    const vendorMap = new Map();
    for (const item of list) {
      const vendor = item.cr168_vendedor || 'Sin Vendedor';
      const area = getVendorArea(vendor);
      const amount = item.cr168_montototalincluyendoigv || 0;
      if (!vendorMap.has(vendor)) {
        vendorMap.set(vendor, { vendor, area, amount: 0, count: 0 });
      }
      const data = vendorMap.get(vendor);
      data.amount += amount;
      data.count += 1;
    }
    const byVendor = Array.from(vendorMap.values())
      .map(item => ({
        ...item,
        percentage: totalAmount > 0 ? (item.amount / totalAmount) * 100 : 0,
        avgTicket: item.count > 0 ? item.amount / item.count : 0
      }))
      .sort((a, b) => b.amount - a.amount);

    // Agrupación por Comercio / Proveedor
    const merchantMap = new Map();
    for (const item of list) {
      const merchant = item.cr168_nombredelcomercio || 'Sin Comercio';
      const amount = item.cr168_montototalincluyendoigv || 0;
      if (!merchantMap.has(merchant)) {
        merchantMap.set(merchant, { merchant, amount: 0, count: 0 });
      }
      const data = merchantMap.get(merchant);
      data.amount += amount;
      data.count += 1;
    }
    const byMerchant = Array.from(merchantMap.values())
      .map(item => ({
        ...item,
        percentage: totalAmount > 0 ? (item.amount / totalAmount) * 100 : 0
      }))
      .sort((a, b) => b.amount - a.amount);

    // Agrupación por Mes (Evolución Mensual)
    const monthMap = new Map();
    const monthNames = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

    for (const item of list) {
      const dateStr = item.cr168_fechadelgasto || item.createdon;
      if (!dateStr) continue;
      const clean = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr;
      const parts = clean.split('-');
      if (parts.length >= 2) {
        const year = parts[0];
        const monthNum = parseInt(parts[1], 10) - 1;
        const key = `${year}-${parts[1]}`;
        const label = `${monthNames[monthNum] || parts[1]} ${year}`;
        const amount = item.cr168_montototalincluyendoigv || 0;
        const area = getVendorArea(item.cr168_vendedor);

        if (!monthMap.has(key)) {
          monthMap.set(key, { key, label, totalAmount: 0, count: 0, areas: {} });
        }
        const mData = monthMap.get(key);
        mData.totalAmount += amount;
        mData.count += 1;
        mData.areas[area] = (mData.areas[area] || 0) + amount;
      }
    }
    const byMonth = Array.from(monthMap.values()).sort((a, b) => a.key.localeCompare(b.key));

    return {
      totalAmount,
      totalCount,
      avgTicket,
      totalTips,
      approvedAmount,
      approvedCount,
      disbursedAmount,
      disbursedCount,
      pendingDisbursementAmount,
      byArea,
      byVendor,
      byMerchant,
      byMonth
    };
  }, [filteredExpenses]);

  // Bloque "Gastos por Equipo / Área": mismo cálculo que el total general, pero limitado a los meses elegidos (si hay)
  const areaBlockData = useMemo(() => {
    const selected = new Set(areaMonths);
    const rows = filteredExpenses.filter(item => {
      if (selected.size === 0) return true;
      const dateStr = item.cr168_fechadelgasto || item.createdon;
      if (!dateStr) return false;
      const clean = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr;
      return selected.has(clean.slice(0, 7));
    });
    const total = rows.reduce((sum, item) => sum + (item.cr168_montototalincluyendoigv || 0), 0);
    const map = new Map();
    for (const item of rows) {
      const area = getVendorArea(item.cr168_vendedor);
      if (!map.has(area)) map.set(area, { area, amount: 0, count: 0 });
      const d = map.get(area);
      d.amount += item.cr168_montototalincluyendoigv || 0;
      d.count += 1;
    }
    const byArea = Array.from(map.values())
      .map(item => ({
        ...item,
        percentage: total > 0 ? (item.amount / total) * 100 : 0,
        avgTicket: item.count > 0 ? item.amount / item.count : 0
      }))
      .sort((a, b) => b.amount - a.amount);
    return { byArea, total, count: rows.length };
  }, [filteredExpenses, areaMonths]);

  // Cálculos de Analítica Financiera para Buzón de Proveedores (Cuentas por Pagar & Concentración de Proveedores)
  const buzonAnalyticsData = useMemo(() => {
    const list = buzonExpenses.filter(item => {
      const isSettled = isCreditSettled(item);
      const matchesEmpresa = empresaFilter ? item.cr168_empresa === empresaFilter : true;
      const matchesEstado = estadoFilter ? !isSettled && String(item.cr168_estado) === String(estadoFilter) : true;
      const matchesAprobado = aprobadoFilter ? !isSettled && String(item.cr168_aprobado) === String(aprobadoFilter) : true;
      
      const searchLower = searchTerm.toLowerCase();
      const matchesSearch = searchTerm ? (
        (item.cr168_empresa && item.cr168_empresa.toLowerCase().includes(searchLower)) ||
        (item.cr168_nombredelcomercio && item.cr168_nombredelcomercio.toLowerCase().includes(searchLower)) ||
        (item.cr168_rucdelcomercio && item.cr168_rucdelcomercio.toLowerCase().includes(searchLower)) ||
        (item.cr168_numerodecomprobante && item.cr168_numerodecomprobante.toLowerCase().includes(searchLower)) ||
        (item.cr168_detalle && item.cr168_detalle.toLowerCase().includes(searchLower)) ||
        (item.cr168_id_desembolso && String(item.cr168_id_desembolso).toLowerCase().includes(searchLower))
      ) : true;

      let matchesDateRange = true;
      if (filterStartDate || filterEndDate) {
        if (item.cr168_fechadelgasto) {
          const expenseDateStr = item.cr168_fechadelgasto.split('T')[0];
          if (filterStartDate && expenseDateStr < filterStartDate) matchesDateRange = false;
          if (filterEndDate && expenseDateStr > filterEndDate) matchesDateRange = false;
        } else {
          matchesDateRange = false;
        }
      }

      return matchesEmpresa && matchesEstado && matchesAprobado && matchesSearch && matchesDateRange;
    });

    let totalAmountPEN = 0;
    let totalAmountUSD = 0;
    let totalNetoPEN = 0;
    let totalNetoUSD = 0;
    let totalDetraccionPEN = 0;
    let spotCount = 0;
    let pagadasCount = 0;
    let pagadasAmountPEN = 0;
    let pagadasAmountUSD = 0;
    let pendientesCount = 0;
    let pendientesAmountPEN = 0;
    let pendientesAmountUSD = 0;
    let vencidasCount = 0;
    let vencidasAmountPEN = 0;
    let vencidasAmountUSD = 0;
    let porVencerCount = 0;
    let porVencerAmountPEN = 0;
    let alDiaCount = 0;
    let countContado = 0;
    let countCredito = 0;
    let notasCreditoCount = 0;
    let notasCreditoPEN = 0;
    let notasCreditoUSD = 0;

    // Paso 1: Mapeo de nombres normalizados a RUCs oficiales conocidos
    const normNameToRuc = new Map();
    for (const item of list) {
      const ruc = (item.cr168_rucdelcomercio || '').trim().replace(/\D/g, '');
      const normName = normalizeProviderName(item.cr168_nombredelcomercio);
      if (ruc.length === 11 && normName) {
        normNameToRuc.set(normName, ruc);
      }
    }

    // Paso 2: Agrupación por RUC (o RUC inferido) y por similitud de nombre
    const providerGroups = new Map();

    for (const item of list) {
      const fin = getSignedInvoiceFinancials(item);
      const isPaid = isExpensePaid(item);
      const monto = fin.monto;
      const vencStatus = fin.docKind ? null : getVencimientoStatus(fin.fechaVencimiento, isPaid);

      if (fin.docKind === 'NC') {
        notasCreditoCount += 1;
        if (fin.moneda === 'USD') notasCreditoUSD += Math.abs(monto);
        else notasCreditoPEN += Math.abs(monto);
      }

      if (fin.moneda === 'USD') {
        totalAmountUSD += monto;
        totalNetoUSD += fin.montoNeto || 0;
      } else {
        totalAmountPEN += monto;
        totalNetoPEN += fin.montoNeto || 0;
        totalDetraccionPEN += fin.montoDetraccion || 0;
      }

      if (fin.aplicaDetraccion || fin.montoDetraccion !== 0) {
        spotCount += 1;
      }

      const settledByCredit = isCreditSettled(item);

      if (isPaid) {
        pagadasCount += 1;
        if (fin.moneda === 'USD') pagadasAmountUSD += monto;
        else pagadasAmountPEN += monto;
      } else if (settledByCredit) {
        // Factura neteada por nota de crédito (o la propia nota): no es cuenta por pagar
      } else {
        pendientesCount += 1;
        if (fin.moneda === 'USD') pendientesAmountUSD += monto;
        else pendientesAmountPEN += monto;

        if (vencStatus && vencStatus.status === 'vencido') {
          vencidasCount += 1;
          if (fin.moneda === 'USD') vencidasAmountUSD += monto;
          else vencidasAmountPEN += monto;
        } else if (vencStatus && (vencStatus.status === 'por_vencer' || vencStatus.status === 'hoy')) {
          porVencerCount += 1;
          porVencerAmountPEN += monto;
        } else {
          alDiaCount += 1;
        }
      }

      if (fin.condicionPago === 'CREDITO') {
        countCredito += 1;
      } else {
        countContado += 1;
      }

      // Agrupación de proveedor por RUC o por similitud en razón social
      let ruc = (item.cr168_rucdelcomercio || '').trim().replace(/\D/g, '');
      const normName = normalizeProviderName(item.cr168_nombredelcomercio);
      if (ruc.length !== 11 && normName && normNameToRuc.has(normName)) {
        ruc = normNameToRuc.get(normName);
      }

      const groupKey = ruc.length === 11 ? `ruc_${ruc}` : `name_${normName || 'DESCONOCIDO'}`;

      if (!providerGroups.has(groupKey)) {
        providerGroups.set(groupKey, {
          key: groupKey,
          ruc: ruc.length === 11 ? ruc : null,
          nombre: (item.cr168_nombredelcomercio || '').trim() || (ruc ? `RUC ${ruc}` : 'Proveedor sin nombre'),
          facturasCount: 0,
          totalPEN: 0,
          totalUSD: 0,
          detraccionPEN: 0,
          netoPEN: 0,
          netoUSD: 0,
          pagadasCount: 0,
          pendientesCount: 0,
          vencidasCount: 0,
          empresas: new Set(),
          monedaPrincipal: fin.moneda
        });
      }

      const pGroup = providerGroups.get(groupKey);
      pGroup.facturasCount += 1;
      if (fin.moneda === 'USD') {
        pGroup.totalUSD += monto;
        pGroup.netoUSD += fin.montoNeto || 0;
      } else {
        pGroup.totalPEN += monto;
        pGroup.netoPEN += fin.montoNeto || 0;
        pGroup.detraccionPEN += fin.montoDetraccion || 0;
      }

      if (isPaid) {
        pGroup.pagadasCount += 1;
      } else if (!settledByCredit) {
        pGroup.pendientesCount += 1;
        if (vencStatus && vencStatus.status === 'vencido') {
          pGroup.vencidasCount += 1;
        }
      }

      if (item.cr168_empresa) {
        let emp = (item.cr168_empresa || '').trim().toUpperCase();
        if (emp.includes('BLISSCORP')) emp = 'BLISSCORP';
        else if (emp.includes('BLISSFARMA')) emp = 'BLISSFARMA';
        else if (emp.includes('SKINBLISS')) emp = 'SKINBLISS';
        pGroup.empresas.add(emp);
      }
    }

    const grandTotalWeight = totalAmountPEN + (totalAmountUSD * 3.75);

    const byProvider = Array.from(providerGroups.values()).map(p => {
      const pWeight = p.totalPEN + (p.totalUSD * 3.75);
      return {
        ...p,
        empresasList: Array.from(p.empresas),
        percentage: grandTotalWeight > 0 ? (pWeight / grandTotalWeight) * 100 : 0
      };
    }).sort((a, b) => (b.totalPEN + b.totalUSD * 3.75) - (a.totalPEN + a.totalUSD * 3.75));

    // Paso 3: Agrupación mensual
    const monthMap = new Map();
    const monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Setiembre', 'Octubre', 'Noviembre', 'Diciembre'];

    for (const item of list) {
      const dateStr = item.cr168_fechadelgasto || item.cr168_fecha || item.createdon;
      if (!dateStr) continue;
      const cleanDate = dateStr.includes('T') ? dateStr.split('T')[0] : dateStr;
      const parts = cleanDate.split('-');
      if (parts.length < 2) continue;
      const year = parts[0];
      const monthIdx = parseInt(parts[1], 10) - 1;
      if (monthIdx < 0 || monthIdx > 11) continue;
      const key = `${year}-${String(monthIdx + 1).padStart(2, '0')}`;
      const label = `${monthNames[monthIdx]} ${year}`;

      if (!monthMap.has(key)) {
        monthMap.set(key, { key, label, count: 0, totalPEN: 0, totalUSD: 0, detraccionPEN: 0, netoPEN: 0, netoUSD: 0 });
      }

      const mData = monthMap.get(key);
      const fin = getSignedInvoiceFinancials(item);
      const monto = fin.monto;
      mData.count += 1;
      if (fin.moneda === 'USD') {
        mData.totalUSD += monto;
        mData.netoUSD += fin.montoNeto || 0;
      } else {
        mData.totalPEN += monto;
        mData.netoPEN += fin.montoNeto || 0;
        mData.detraccionPEN += fin.montoDetraccion || 0;
      }
    }
    const byMonth = Array.from(monthMap.values()).sort((a, b) => a.key.localeCompare(b.key));

    // Paso 4: Agrupación por Empresa Receptora
    const empresaMap = new Map();
    for (const item of list) {
      let emp = (item.cr168_empresa || 'Sin Empresa').trim();
      const normEmp = emp.toUpperCase();
      if (normEmp.includes('BLISSCORP')) emp = 'BLISSCORP';
      else if (normEmp.includes('BLISSFARMA')) emp = 'BLISSFARMA';
      else if (normEmp.includes('SKINBLISS')) emp = 'SKINBLISS';
      if (!empresaMap.has(emp)) {
        empresaMap.set(emp, { empresa: emp, count: 0, totalPEN: 0, totalUSD: 0, detraccionPEN: 0 });
      }
      const eData = empresaMap.get(emp);
      const fin = getSignedInvoiceFinancials(item);
      const monto = fin.monto;
      eData.count += 1;
      if (fin.moneda === 'USD') {
        eData.totalUSD += monto;
      } else {
        eData.totalPEN += monto;
        eData.detraccionPEN += fin.montoDetraccion || 0;
      }
    }
    const byEmpresa = Array.from(empresaMap.values())
      .map(e => {
        const eWeight = e.totalPEN + (e.totalUSD * 3.75);
        return {
          ...e,
          percentage: grandTotalWeight > 0 ? (eWeight / grandTotalWeight) * 100 : 0
        };
      })
      .sort((a, b) => (b.totalPEN + b.totalUSD * 3.75) - (a.totalPEN + a.totalUSD * 3.75));

    return {
      totalCount: list.length,
      totalAmountPEN,
      totalAmountUSD,
      totalNetoPEN,
      totalNetoUSD,
      totalDetraccionPEN,
      notasCreditoCount,
      notasCreditoPEN,
      notasCreditoUSD,
      spotCount,
      pagadasCount,
      pagadasAmountPEN,
      pagadasAmountUSD,
      pendientesCount,
      pendientesAmountPEN,
      pendientesAmountUSD,
      vencidasCount,
      vencidasAmountPEN,
      vencidasAmountUSD,
      porVencerCount,
      porVencerAmountPEN,
      alDiaCount,
      countContado,
      countCredito,
      byProvider,
      byMonth,
      byEmpresa
    };
  }, [buzonExpenses, empresaFilter, estadoFilter, aprobadoFilter, searchTerm, filterStartDate, filterEndDate, isCreditSettled]);

  // Lista ordenada interactivamente para el ranking de proveedores en estadísticas de buzón
  const sortedBuzonProviders = useMemo(() => {
    const list = [...buzonAnalyticsData.byProvider];
    return list.sort((a, b) => {
      let diff = 0;
      if (buzonProviderSortKey === 'nombre') {
        const valA = (a.nombre || '').toLowerCase();
        const valB = (b.nombre || '').toLowerCase();
        return buzonProviderSortDir === 'asc' ? valA.localeCompare(valB) : valB.localeCompare(valA);
      } else if (buzonProviderSortKey === 'ruc') {
        const valA = a.ruc || '99999999999';
        const valB = b.ruc || '99999999999';
        return buzonProviderSortDir === 'asc' ? valA.localeCompare(valB) : valB.localeCompare(valA);
      } else if (buzonProviderSortKey === 'facturas') {
        diff = a.facturasCount - b.facturasCount;
      } else if (buzonProviderSortKey === 'spot') {
        diff = a.detraccionPEN - b.detraccionPEN;
      } else if (buzonProviderSortKey === 'neto') {
        const wA = a.netoPEN + (a.netoUSD * 3.75);
        const wB = b.netoPEN + (b.netoUSD * 3.75);
        diff = wA - wB;
      } else if (buzonProviderSortKey === 'estado') {
        diff = a.pendientesCount - b.pendientesCount;
      } else {
        // default 'total' o '% part'
        const wA = a.totalPEN + (a.totalUSD * 3.75);
        const wB = b.totalPEN + (b.totalUSD * 3.75);
        diff = wA - wB;
      }
      return buzonProviderSortDir === 'asc' ? diff : -diff;
    });
  }, [buzonAnalyticsData.byProvider, buzonProviderSortKey, buzonProviderSortDir]);

  const handleBuzonSort = (key) => {
    if (buzonProviderSortKey === key) {
      setBuzonProviderSortDir(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setBuzonProviderSortKey(key);
      setBuzonProviderSortDir(key === 'nombre' || key === 'ruc' ? 'asc' : 'desc');
    }
  };

  const renderBuzonSortArrow = (key) => {
    if (buzonProviderSortKey !== key) {
      return (
        <span style={{ color: '#94a3b8', fontSize: '0.68rem', marginLeft: '4px', opacity: 0.6 }} aria-hidden="true">
          ↕
        </span>
      );
    }
    return (
      <span style={{ color: 'var(--navy-900)', fontSize: '0.72rem', marginLeft: '4px', fontWeight: 800 }} aria-hidden="true">
        {buzonProviderSortDir === 'asc' ? '▲' : '▼'}
      </span>
    );
  };

  // Calcular la suma de monto SOLO para las filas que estén seleccionadas por el usuario
  const selectedSum = useMemo(() => {
    if (selectedIds.length === 0) return { pen: 0, usd: 0, total: 0 };
    const selectedItems = expenses.filter(e => selectedIds.includes(e.cr168_reportedegastosid));
    let pen = 0;
    let usd = 0;
    let total = 0;
    selectedItems.forEach(item => {
      const isUsd = (item.cr168_detalle || '').includes('Mon:USD') || (item.cr168_detalle || '').includes('USD');
      const val = item.cr168_montototalincluyendoigv || 0;
      total += val;
      if (isUsd) usd += val;
      else pen += val;
    });
    return { pen, usd, total };
  }, [expenses, selectedIds]);

  // Selección de todas las filas filtradas/activas
  const handleSelectAllFiltered = () => {
    setSelectedIds(filteredExpenses.map(item => item.cr168_reportedegastosid));
  };

  // Deseleccionar todas las filas
  const handleDeselectAll = () => {
    setSelectedIds([]);
  };

  // Manejo de la selección de una fila individual
  const handleSelectItem = (id) => {
    setSelectedIds(prev => 
      prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]
    );
  };

  // Compresión automática de imágenes en el cliente si superan 1.5 MB
  const compressImageIfNeeded = async (file) => {
    if (!file || !file.type.startsWith('image/')) return file;
    if (file.size <= 1.5 * 1024 * 1024) return file;

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let width = img.width;
        let height = img.height;
        const maxDim = 1920;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => {
          if (blob && blob.size < file.size) {
            resolve(new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' }));
          } else {
            resolve(file);
          }
        }, 'image/jpeg', 0.82);
      };
      img.onerror = () => resolve(file);
      img.src = URL.createObjectURL(file);
    });
  };

  // Selección accionable: excluye notas de crédito y facturas neteadas con ellas
  const getActionableIds = () => selectedIds.filter(id => {
    const item = expenses.find(e => e.cr168_reportedegastosid === id);
    return !(item && isCreditSettled(item));
  });

  // Antes de aprobar o desembolsar: si algún gasto tiene el aviso de monto (la IA lee en la foto un total distinto al registrado), pide confirmar
  const confirmAmountAlerts = (items, accion) => {
    const flagged = (items || []).filter(e => getAmountAlert(e));
    if (flagged.length === 0) return true;
    const money = (n) => n.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const detalle = flagged.slice(0, 5).map(e => {
      const a = getAmountAlert(e);
      return `• ${e.cr168_nombredelcomercio || 'Gasto'} ${e.cr168_numerodecomprobante || ''}: registrado S/ ${money(a.actual)}, la IA lee S/ ${money(a.iaTotal)}`;
    }).join('\n');
    const mas = flagged.length > 5 ? `\n… y ${flagged.length - 5} más` : '';
    return window.confirm(`Aviso de monto: ${flagged.length === 1 ? 'este gasto tiene' : `${flagged.length} gastos tienen`} un importe distinto al que la IA lee en la foto del comprobante.\n\n${detalle}${mas}\n\n¿Quieres ${accion} de todas formas?`);
  };

  // Confirmar y generar el desembolso masivo / individual
  const handleConfirmDisburse = async () => {
    if (selectedIds.length === 0 || !disburseFile) return;
    const actionableIds = getActionableIds();
    if (actionableIds.length === 0) {
      alert('Las notas de crédito y las facturas neteadas con ellas no requieren desembolso.');
      return;
    }
    if (!confirmAmountAlerts(expenses.filter(e => actionableIds.includes(e.cr168_reportedegastosid)), 'desembolsarlos')) return;
    if (disburseFile.size > 50 * 1024 * 1024) {
      alert('El archivo del comprobante supera el límite permitido de 50 MB.');
      return;
    }
    setIsDisbursing(true);
    setDisburseStatus('Iniciando procesamiento...');

    try {
      let finalVoucherStoragePath = null;
      let finalVoucherName = disburseFile.name;

      // Si el archivo supera 3.5 MB (límite perimetral Vercel 4.5 MB), transferir vía canal seguro Supabase
      if (disburseFile.size > 3.5 * 1024 * 1024) {
        setDisburseStatus('Preparando canal seguro para archivo pesado...');
        
        // 1. Obtener URL prefirmada
        const urlRes = await fetch('/api/gastos/voucher/upload-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: disburseFile.name })
        });
        const urlData = await urlRes.json().catch(() => null);
        if (!urlRes.ok || !urlData?.signedUrl) {
          throw new Error(urlData?.error || 'No se pudo inicializar la subida segura del archivo.');
        }

        // 2. Subida directa a Supabase Storage (bypassing Vercel 4.5MB wall)
        setDisburseStatus('Subiendo comprobante a canal seguro...');
        const uploadRes = await fetch(urlData.signedUrl, {
          method: 'PUT',
          body: disburseFile,
          headers: {
            'Content-Type': disburseFile.type || 'application/octet-stream'
          }
        });

        if (!uploadRes.ok) {
          throw new Error('Error al subir el comprobante al canal de almacenamiento seguro.');
        }

        finalVoucherStoragePath = urlData.path;
      }

      setDisburseStatus('Guardando desembolso y optimizando documento...');

      const formData = new FormData();
      formData.append('ids', JSON.stringify(actionableIds));
      formData.append('cr168_estado', 553050001); // Desembolsado
      if (disburseIdManual && disburseIdManual.trim()) {
        formData.append('cr168_id_desembolso', disburseIdManual.trim());
      }

      if (finalVoucherStoragePath) {
        formData.append('voucherStoragePath', finalVoucherStoragePath);
        formData.append('voucherName', finalVoucherName);
      } else {
        formData.append('voucher', disburseFile);
      }

      const res = await fetch('/api/gastos', {
        method: 'PATCH',
        body: formData
      });

      const resData = await res.json().catch(() => null);

      if (!res.ok) {
        throw new Error(resData?.error || resData?.details || 'Error al procesar el desembolso masivo en el servidor.');
      }

      alert(`Se procesó el desembolso con éxito para ${actionableIds.length} gastos y se despachó la notificación de correo.`);
      setSelectedIds([]);
      setShowDisburseModal(false);
      setDisburseFile(null);
      setDisburseIdManual('');
      await fetchExpenses();
    } catch (err) {
      console.error('Error al generar desembolso masivo:', err);
      alert(`Error al generar desembolso: ${err.message}`);
    } finally {
      setIsDisbursing(false);
      setDisburseStatus('');
    }
  };

  // Aprobar registros seleccionados en bloque
  const handleApproveSelected = async () => {
    if (selectedIds.length === 0) return;
    
    const actionableIds = getActionableIds();
    if (actionableIds.length === 0) {
      alert('Las notas de crédito y las facturas neteadas con ellas no requieren aprobación.');
      return;
    }
    const confirmApprove = window.confirm(`¿Estás seguro de que deseas aprobar los ${actionableIds.length} gastos seleccionados?`);
    if (!confirmApprove) return;
    if (!confirmAmountAlerts(expenses.filter(e => actionableIds.includes(e.cr168_reportedegastosid)), 'aprobarlos')) return;

    setIsUpdating(true);
    try {
      const formData = new FormData();
      formData.append('ids', JSON.stringify(actionableIds));
      formData.append('cr168_aprobado', 'true');

      const res = await fetch('/api/gastos', {
        method: 'PATCH',
        body: formData
      });

      if (!res.ok) throw new Error('Error al aprobar registros en Dataverse.');
      
      alert(`Se aprobaron con éxito ${actionableIds.length} registros.`);
      setSelectedIds([]);
      await fetchExpenses();
    } catch (err) {
      console.error('Error al aprobar registros masivamente:', err);
      alert(`Error al aprobar registros: ${err.message}`);
    } finally {
      setIsUpdating(false);
    }
  };

  // Extraer ID de desembolso con IA para el gasto activo bajo demanda
  const handleExtractVoucherId = async (expenseId) => {
    if (!expenseId || isExtractingVoucherId) return;
    setIsExtractingVoucherId(true);
    try {
      const res = await fetch(`/api/cron/enrich-vouchers?id=${expenseId}`, { method: 'POST' });
      const data = await res.json();
      if (data.success && data.processedCount > 0) {
        const itemRes = await fetch('/api/gastos');
        if (itemRes.ok) {
          const allExp = await itemRes.json();
          setExpenses(allExp);
          const updated = allExp.find(e => e.cr168_reportedegastosid === expenseId);
          if (updated) setActiveExpense({ ...updated });
        }
        alert('✅ ID de desembolso extraído con éxito por la IA.');
      } else {
        alert(data.message || 'No se detectó un número de operación válido en este voucher.');
      }
    } catch (err) {
      console.error('Error al extraer ID de desembolso:', err);
      alert(`Error al analizar voucher: ${err.message}`);
    } finally {
      setIsExtractingVoucherId(false);
    }
  };

  // Verifica si un gasto cuenta con voucher bancario real de desembolso
  const checkHasPaymentVoucher = (exp) => {
    if (!exp) return false;
    const isBuzon = Boolean(
      (exp.cr168_detalle && exp.cr168_detalle.includes('[Factura Correo]')) ||
      (exp.cr168_nombrereporte && exp.cr168_nombrereporte.startsWith('[Factura]')) ||
      (exp.cr168_titulodegasto && exp.cr168_titulodegasto.startsWith('[Factura]'))
    );
    if (!isBuzon) {
      return Boolean(exp.cr168_voucher_desembolso || exp.cr168_voucher_desembolso_name);
    }
    // Para buzón: si el gasto ya está desembolsado o tiene un archivo de desembolso asignado
    if (parseInt(exp.cr168_estado, 10) === 553050001 && (exp.cr168_voucher_desembolso || exp.cr168_voucher_desembolso_name)) {
      return true;
    }
    // Si la factura original ya está resguardada en voucher_propina, lo que esté en voucher_desembolso es el voucher bancario
    if (exp.cr168_voucher_propina_name && (exp.cr168_voucher_desembolso || exp.cr168_voucher_desembolso_name)) {
      return true;
    }
    const fn = (exp.cr168_voucher_desembolso_name || '').toLowerCase();
    const isBank = /bbva|bcp|interbank|scotiabank|operaci[oó]n|transferencia|voucher|constancia|consulta_de_operaciones|pago|rend/i.test(fn);
    return Boolean(exp.cr168_voucher_desembolso && isBank);
  };

  // Guardar cambios del modal de detalle
  const handleSaveChanges = async (e) => {
    e.preventDefault();
    if (!activeExpense) return;

    const isDesembolsado = parseInt(activeExpense.cr168_estado, 10) === 553050001;
    const hasExistingVoucher = checkHasPaymentVoucher(activeExpense);
    
    // Si es estado desembolsado y no tiene voucher previo ni se seleccionó uno nuevo
    if (isDesembolsado && !hasExistingVoucher && (!drawerVoucherFile || drawerVoucherFile === 'replace_request')) {
      alert('Por favor, adjunta el comprobante (voucher) de desembolso para poder guardar con el estado Desembolsado.');
      return;
    }

    // Si hizo clic en reemplazar pero no seleccionó un archivo nuevo
    if (drawerVoucherFile === 'replace_request') {
      alert('Por favor, selecciona un archivo de comprobante nuevo o cancela el reemplazo.');
      return;
    }

    // Aviso de monto: solo al pasar a aprobado o a desembolsado (no cada vez que se edita otro dato del gasto)
    const originalExpense = expenses.find(x => x.cr168_reportedegastosid === activeExpense.cr168_reportedegastosid);
    const estaAprobando = Boolean(activeExpense.cr168_aprobado) && !originalExpense?.cr168_aprobado;
    const estaDesembolsando = isDesembolsado && parseInt(originalExpense?.cr168_estado, 10) !== 553050001;
    if ((estaAprobando || estaDesembolsando) && !confirmAmountAlerts([activeExpense], estaDesembolsando ? 'desembolsarlo' : 'aprobarlo')) return;

    setIsUpdating(true);

    try {
      const formData = new FormData();
      formData.append('cr168_aprobado', activeExpense.cr168_aprobado);
      formData.append('cr168_estado', parseInt(activeExpense.cr168_estado, 10));
      if (activeExpense.cr168_nombredelcomercio !== undefined) {
        formData.append('cr168_nombredelcomercio', activeExpense.cr168_nombredelcomercio || '');
      }
      if (activeExpense.cr168_rucdelcomercio !== undefined) {
        formData.append('cr168_rucdelcomercio', activeExpense.cr168_rucdelcomercio || '');
      }
      if (activeExpense.cr168_numerodecomprobante !== undefined) {
        formData.append('cr168_numerodecomprobante', activeExpense.cr168_numerodecomprobante || '');
      }
      if (activeExpense.cr168_fechadelgasto !== undefined && activeExpense.cr168_fechadelgasto !== '') {
        formData.append('cr168_fechadelgasto', activeExpense.cr168_fechadelgasto);
      }
      if (activeExpense.cr168_fecha) {
        formData.append('cr168_fecha', String(activeExpense.cr168_fecha).split('T')[0]);
      }
      if (activeExpense.cr168_montototalincluyendoigv !== undefined && activeExpense.cr168_montototalincluyendoigv !== '') {
        formData.append('cr168_montototalincluyendoigv', activeExpense.cr168_montototalincluyendoigv);
      }
      if (activeExpense.cr168_monto_propina !== undefined && activeExpense.cr168_monto_propina !== null && activeExpense.cr168_monto_propina !== '') {
        formData.append('cr168_monto_propina', activeExpense.cr168_monto_propina);
      }
      if (activeExpense.cr168_empresa !== undefined) {
        formData.append('cr168_empresa', activeExpense.cr168_empresa || '');
      }
      if (activeExpense.cr168_rucempresa !== undefined) {
        formData.append('cr168_rucempresa', activeExpense.cr168_rucempresa || '');
      }
      if (activeExpense.cr168_id_desembolso !== undefined) {
        formData.append('cr168_id_desembolso', activeExpense.cr168_id_desembolso || '');
      }
      if (drawerVoucherFile && drawerVoucherFile !== 'replace_request') {
        formData.append('voucher', drawerVoucherFile);
      }

      const res = await fetch(`/api/gastos?id=${activeExpense.cr168_reportedegastosid}`, {
        method: 'PATCH',
        body: formData
      });

      if (!res.ok) throw new Error('Error al actualizar en Dataverse.');
      
      alert('Registro actualizado con éxito en Dataverse.');
      setActiveExpense(null);
      await fetchExpenses();
    } catch (err) {
      alert(`Error al guardar cambios: ${err.message}`);
    } finally {
      setIsUpdating(false);
    }
  };

  // Guardar SOLO los campos de Control de Finanzas (aprobado + estado).
  // Handler separado para evitar que campos vacíos de detalle rechacen el PATCH en Dataverse.
  const handleSaveFinanzas = async () => {
    if (!activeExpense) return;

    const isDesembolsado = parseInt(activeExpense.cr168_estado, 10) === 553050001;
    const hasExistingVoucher = checkHasPaymentVoucher(activeExpense);

    if (isDesembolsado && !hasExistingVoucher && (!drawerVoucherFile || drawerVoucherFile === 'replace_request')) {
      alert('Por favor, adjunta el comprobante (voucher) de desembolso para poder guardar con el estado Desembolsado.');
      return;
    }
    if (drawerVoucherFile === 'replace_request') {
      alert('Por favor, selecciona un archivo de comprobante nuevo o cancela el reemplazo.');
      return;
    }

    setIsUpdating(true);
    try {
      const formData = new FormData();
      formData.append('cr168_aprobado', activeExpense.cr168_aprobado);
      formData.append('cr168_estado', parseInt(activeExpense.cr168_estado, 10));
      if (activeExpense.cr168_id_desembolso !== undefined) {
        formData.append('cr168_id_desembolso', activeExpense.cr168_id_desembolso || '');
      }
      if (drawerVoucherFile && drawerVoucherFile !== 'replace_request') {
        formData.append('voucher', drawerVoucherFile);
      }
      const res = await fetch(`/api/gastos?id=${activeExpense.cr168_reportedegastosid}`, {
        method: 'PATCH',
        body: formData
      });
      if (!res.ok) throw new Error('Error al actualizar en Dataverse.');
      alert('Control de finanzas actualizado con éxito.');
      setActiveExpense(null);
      await fetchExpenses();
    } catch (err) {
      alert(`Error al guardar control de finanzas: ${err.message}`);
    } finally {
      setIsUpdating(false);
    }
  };

  // Helper para generar el libro de trabajo Excel en memoria
  const generateExcelWorkbook = async () => {
    const ExcelJS = await import('exceljs');
    const workbook = new ExcelJS.Workbook();
    const sheetName = isBuzonView ? 'Buzón Proveedores' : isEnviosView ? 'Gastos de Envío' : 'Reporte de Gastos';
    const worksheet = workbook.addWorksheet(sheetName);

    let rows;
    let columns;
    let importeColIndexes;

    if (isBuzonView) {
      rows = filteredExpenses.map(item => {
        const fin = getProviderInvoiceFinancials(item);
        const emision = item.cr168_fechadelgasto ? formatDisplayDate(item.cr168_fechadelgasto) : '';
        const vencimiento = fin.fechaVencimiento ? formatDisplayDate(fin.fechaVencimiento) : '';
        const total = Number(item.cr168_montototalincluyendoigv || 0);
        const base = item.cr168_base_gravada != null ? Number(Number(item.cr168_base_gravada).toFixed(2)) : 0;
        const igv = item.cr168_igv_monto != null ? Number(Number(item.cr168_igv_monto).toFixed(2)) : 0;
        const tasaIgv = item.cr168_tasa_igv != null ? Number(item.cr168_tasa_igv) : (fin.moneda === 'USD' ? 0 : 18);
        const inafecto = item.cr168_inafecto != null ? Number(Number(item.cr168_inafecto).toFixed(2)) : (fin.moneda === 'USD' ? total : 0);

        return [
          item.cr168_nombredelcomercio || '',
          item.cr168_rucdelcomercio || '',
          item.cr168_empresa || '',
          emision,
          vencimiento,
          fin.condicionPago || 'CONTADO',
          item.cr168_tipodecomprobante || 'Factura',
          item.cr168_numerodecomprobante || '',
          fin.moneda || 'PEN',
          total,
          tasaIgv,
          base,
          igv,
          inafecto,
          fin.aplicaDetraccion ? fin.pctDetraccion : 0,
          fin.montoDetraccion || 0,
          fin.montoNeto || total,
          fin.cuentaBancoNacion || '',
          item['cr168_aprobado@OData.Community.Display.V1.FormattedValue'] || (item.cr168_aprobado ? 'Sí' : 'No'),
          item['cr168_estado@OData.Community.Display.V1.FormattedValue'] || 'Pendiente',
          item.cr168_id_desembolso || '',
          (creditLinks.byInvoice.get(item.cr168_reportedegastosid)?.notes || []).map(n => n.cr168_numerodecomprobante).filter(Boolean).join(', ')
        ];
      });

      columns = [
        { name: 'Proveedor',                 filterButton: true },
        { name: 'RUC Proveedor',             filterButton: true },
        { name: 'Empresa',                   filterButton: true },
        { name: 'Fecha Emisión',             filterButton: true },
        { name: 'Fecha Vencimiento',         filterButton: true },
        { name: 'Condición de Pago',         filterButton: true },
        { name: 'Tipo de Comprobante',       filterButton: true },
        { name: 'Número de Comprobante',     filterButton: true },
        { name: 'Moneda',                    filterButton: true },
        { name: 'Total Factura',             filterButton: true },
        { name: 'Tasa IGV (%)',              filterButton: true },
        { name: 'Base Imponible',            filterButton: true },
        { name: 'IGV',                       filterButton: true },
        { name: 'Inafecto',                  filterButton: true },
        { name: 'Detracción (%)',            filterButton: true },
        { name: 'Monto Detracción',          filterButton: true },
        { name: 'Neto a Proveedor',          filterButton: true },
        { name: 'Cta Banco de la Nación',    filterButton: true },
        { name: 'Aprobado',                  filterButton: true },
        { name: 'Estado',                    filterButton: true },
        { name: 'ID Desembolso',             filterButton: true },
        { name: 'Neteada con NC',            filterButton: true }
      ];

      // Formato numérico para importes: Total (10), Base (12), IGV (13), Inafecto (14), Detracción (16), Neto (17)
      importeColIndexes = [10, 12, 13, 14, 16, 17];
    } else {
      // Mapear los datos a filas de rendición de colaboradores
      rows = filteredExpenses.map(item => {
        const formattedDate = item.cr168_fechadelgasto ? formatDisplayDate(item.cr168_fechadelgasto) : '';
        const createdDate = item.createdon ? formatDisplayDate(item.createdon) : '';

        const total    = Number(item.cr168_montototalincluyendoigv || 0);
        const propina  = Number(item.cr168_monto_propina || 0);
        const tipoComp = (item.cr168_tipodecomprobante || '').toLowerCase();

        const tieneDatosIA = item.cr168_base_gravada != null || item.cr168_tasa_igv != null;

        let tasaIgv, baseGravada, igv, rc, inafecto;

        if (tieneDatosIA) {
          tasaIgv     = item.cr168_tasa_igv != null ? Number(item.cr168_tasa_igv) : (tipoComp.includes('banco') ? 0 : 18);
          baseGravada = item.cr168_base_gravada != null ? Number(Number(item.cr168_base_gravada).toFixed(2)) : 0;
          igv         = item.cr168_igv_monto != null ? Number(Number(item.cr168_igv_monto).toFixed(2)) : 0;
          rc          = item.cr168_recargo_consumo != null ? Number(Number(item.cr168_recargo_consumo).toFixed(2)) : 0;
          inafecto    = item.cr168_inafecto != null ? Number(Number(item.cr168_inafecto).toFixed(2)) : 0;
        } else {
          const esBanco = tipoComp.includes('banco') || tipoComp.includes('financier');
          const esInafecto = esBanco;
          tasaIgv = esInafecto ? 0 : 18;
          if (esInafecto) {
            baseGravada = 0;
            igv         = 0;
            inafecto    = Number(total.toFixed(2));
          } else {
            baseGravada = Number((total / (1 + tasaIgv / 100)).toFixed(2));
            igv         = Number((total - baseGravada).toFixed(2));
            inafecto    = 0;
          }
          rc = 0;
        }

        return [
          item.cr168_vendedor || '',
          item.cr168_empresa || '',
          item.cr168_rucempresa || '',
          createdDate,
          formattedDate,
          item.cr168_rucdelcomercio || '',
          item.cr168_nombredelcomercio || '',
          item.cr168_tipodecomprobante || '',
          item.cr168_numerodecomprobante || '',
          item.cr168_clinica || '',
          item.cr168_doctor || '',
          formatTipoGasto(item) || '',
          formatMarca(item) || '',
          total,
          propina,
          tasaIgv,
          baseGravada,
          igv,
          rc,
          inafecto,
          item.cr168_detalle || '',
          item['cr168_aprobado@OData.Community.Display.V1.FormattedValue'] || (item.cr168_aprobado ? 'Sí' : 'No'),
          item['cr168_estado@OData.Community.Display.V1.FormattedValue'] || 'Pendiente',
          item.cr168_id_desembolso || ''
        ];
      });

      columns = [
        { name: 'Vendedor',               filterButton: true },
        { name: 'Empresa',                filterButton: true },
        { name: 'RUC Empresa',            filterButton: true },
        { name: 'Fecha de Creación',      filterButton: true },
        { name: 'Fecha de Gasto',         filterButton: true },
        { name: 'RUC del Comercio',       filterButton: true },
        { name: 'Nombre del Comercio',    filterButton: true },
        { name: 'Tipo de Comprobante',    filterButton: true },
        { name: 'Número de Comprobante',  filterButton: true },
        { name: 'Clínica',               filterButton: true },
        { name: 'Doctor',                 filterButton: true },
        { name: 'Tipo de Gasto',          filterButton: true },
        { name: 'Marca',                  filterButton: true },
        { name: 'Total (Inc. IGV)',        filterButton: true },
        { name: 'Propina',                filterButton: true },
        { name: 'Tasa IGV (%)',           filterButton: true },
        { name: 'Base Imponible',         filterButton: true },
        { name: 'IGV',                    filterButton: true },
        { name: 'Recargo al Consumo (RC)',filterButton: true },
        { name: 'Inafecto',              filterButton: true },
        { name: 'Detalle',               filterButton: true },
        { name: 'Aprobado',              filterButton: true },
        { name: 'Estado',                filterButton: true },
        { name: 'ID Desembolso',         filterButton: true }
      ];

      importeColIndexes = [14, 15, 17, 18, 19, 20];
    }

    // Agregar tabla de datos con estilo formal en Excel
    worksheet.addTable({
      name: isBuzonView ? 'BuzonProveedoresTabla' : 'ReporteGastosTabla',
      ref: 'A1',
      headerRow: true,
      totalsRow: false,
      style: {
        theme: 'TableStyleMedium2',
        showRowStripes: true,
      },
      columns: columns,
      rows: rows,
    });

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return; // saltar encabezado
      importeColIndexes.forEach(colIdx => {
        const cell = row.getCell(colIdx);
        cell.numFmt = '#,##0.00';
      });
    });

    // Auto-ajustar el ancho de las columnas
    worksheet.columns.forEach(column => {
      let maxLen = 0;
      column.eachCell({ includeEmpty: true }, (cell) => {
        const val = cell.value ? cell.value.toString() : '';
        if (val.length > maxLen) maxLen = val.length;
      });
      column.width = Math.max(maxLen + 4, 12);
    });

    return await workbook.xlsx.writeBuffer();
  };


  // Exportar la tabla de notas de crédito con la factura que rectifica
  const handleExportCreditNotes = async () => {
    if (filteredCreditNotes.length === 0) {
      alert('No hay notas de crédito filtradas para exportar.');
      return;
    }
    setIsExporting(true);
    setExportStatus('Generando Excel...');
    try {
      const ExcelJS = await import('exceljs');
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Notas de Crédito');
      const estadoTxt = { total: 'Neteo total', parcial: 'Neteo parcial', sin_factura: 'Sin factura emparejada', correccion: 'Corrección sin monto' };
      const rows = filteredCreditNotes.map(r => [
        r.nc.cr168_nombredelcomercio || '',
        r.nc.cr168_rucdelcomercio || '',
        r.nc.cr168_empresa || '',
        r.nc.cr168_fechadelgasto ? formatDisplayDate(r.nc.cr168_fechadelgasto) : '',
        r.nc.cr168_numerodecomprobante || '',
        r.target?.cr168_numerodecomprobante || r.ref || '',
        r.target?.cr168_fechadelgasto ? formatDisplayDate(r.target.cr168_fechadelgasto) : '',
        r.moneda,
        -r.ncMonto,
        r.facMonto != null ? r.facMonto : '',
        r.saldo != null ? r.saldo : '',
        estadoTxt[r.estado]
      ]);
      worksheet.addTable({
        name: 'NotasCreditoTabla',
        ref: 'A1',
        headerRow: true,
        totalsRow: false,
        style: { theme: 'TableStyleMedium2', showRowStripes: true },
        columns: [
          { name: 'Proveedor', filterButton: true },
          { name: 'RUC Proveedor', filterButton: true },
          { name: 'Empresa', filterButton: true },
          { name: 'Fecha Nota de Crédito', filterButton: true },
          { name: 'N° Nota de Crédito', filterButton: true },
          { name: 'Factura que rectifica', filterButton: true },
          { name: 'Fecha Factura', filterButton: true },
          { name: 'Moneda', filterButton: true },
          { name: 'Monto Nota de Crédito', filterButton: true },
          { name: 'Monto Factura', filterButton: true },
          { name: 'Saldo de la Factura', filterButton: true },
          { name: 'Estado del Neteo', filterButton: true }
        ],
        rows
      });
      worksheet.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        [9, 10, 11].forEach(idx => { row.getCell(idx).numFmt = '#,##0.00'; });
      });
      worksheet.columns.forEach(column => {
        let maxLen = 0;
        column.eachCell({ includeEmpty: true }, (cell) => {
          const val = cell.value ? cell.value.toString() : '';
          if (val.length > maxLen) maxLen = val.length;
        });
        column.width = Math.max(maxLen + 4, 12);
      });
      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = window.URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'Notas_de_Credito.xlsx';
      anchor.click();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Error al exportar notas de crédito:', err);
      alert(`Error al exportar notas de crédito: ${err.message}`);
    } finally {
      setIsExporting(false);
      setExportStatus('');
    }
  };

  // Exportar solo el archivo Excel
  const handleExportExcelOnly = async () => {
    if (filteredExpenses.length === 0) {
      alert('No hay datos filtrados para exportar.');
      return;
    }

    setIsExporting(true);
    setExportStatus('Generando Excel...');

    try {
      const excelBuffer = await generateExcelWorkbook();
      const blob = new Blob([excelBuffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      const url = window.URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = isBuzonView ? 'Buzon_Proveedores.xlsx' : isEnviosView ? 'Reporte_Gastos_Envios.xlsx' : 'Reporte_Gastos_Rindegastos.xlsx';
      anchor.click();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Error al exportar solo Excel:', err);
      alert(`Error al exportar solo Excel: ${err.message}`);
    } finally {
      setIsExporting(false);
      setExportStatus('');
    }
  };

  // Exportar Excel junto con comprobantes en formato ZIP
  const handleExportExcelWithImages = async () => {
    if (filteredExpenses.length === 0) {
      alert('No hay datos filtrados para exportar.');
      return;
    }

    setIsExporting(true);
    setExportStatus('Generando Excel...');

    try {
      const excelBuffer = await generateExcelWorkbook();

      // 2. Preparar el empaquetado del archivo ZIP
      setExportStatus('Cargando ZIP...');
      const JSZip = (await import('jszip')).default;
      const zip = new JSZip();

      // Agregar el archivo Excel al ZIP
      zip.file(isBuzonView ? 'Buzon_Proveedores.xlsx' : 'Reporte_Gastos_Rindegastos.xlsx', excelBuffer);

      // 3. Identificar los registros que cuentan con imágenes de comprobantes o archivos de voucher
      const isBuzonTab = isBuzonView;
      const itemsWithImages = filteredExpenses.filter(item => {
        if (isBuzonTab) {
          return item.cr168_voucher_desembolso || item.cr168_voucher_desembolso_name || item.cr168_imagendelcomprobante_url;
        }
        return item.cr168_imagendelcomprobante_url;
      });
      const totalImages = itemsWithImages.length;

      if (totalImages > 0) {
        setExportStatus(`Descargando comprobantes (0/${totalImages})...`);

        // Descarga de comprobantes de manera concurrente controlada (concurrencia máx = 3)
        const limit = 3;
        const usedNames = new Set();

        const downloadTask = async (item) => {
          try {
            const fetchUrl = (isBuzonTab && (item.cr168_voucher_desembolso || item.cr168_voucher_desembolso_name))
              ? `/api/gastos/voucher?id=${item.cr168_reportedegastosid}`
              : `/api/gastos/imagen?id=${item.cr168_reportedegastosid}`;
            const res = await fetch(fetchUrl);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const blob = await res.blob();

            // Determinar la extensión correcta según el tipo mime del blob
            let extension = '.jpg';
            if (blob.type === 'application/pdf') {
              extension = '.pdf';
            } else if (blob.type === 'image/png') {
              extension = '.png';
            } else if (blob.type === 'image/webp') {
              extension = '.webp';
            }

            let baseName = '';
            if (isBuzonTab) {
              // Estándar oficial Melissa/Contabilidad: [RUC]_[NUMERO_FACTURA]_[DETALLE].pdf
              const rucPart = (item.cr168_rucdelcomercio || 'SINRUC').replace(/[^0-9]/g, '').trim() || 'SINRUC';
              const numPart = (item.cr168_numerodecomprobante || 'SINFAC')
                .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                .replace(/[\\/:*?"<>|\s]+/g, '_').trim();
              
              let detallePart = (item.cr168_detalle || '')
                .replace(/\[SPOT:[\s\S]*?\]/gi, '')
                .replace(/^\[Factura Correo\]\s*/i, '')
                .split('\n')[0]
                .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                .replace(/[\\/:*?"<>|\s]+/g, '_').trim().substring(0, 45);
              
              if (!detallePart) {
                detallePart = (item['cr168_tipodegasto@OData.Community.Display.V1.FormattedValue'] || item.cr168_tipodegasto || 'Factura')
                  .replace(/[\\/:*?"<>|\s]+/g, '_').trim();
              }
              baseName = `${rucPart}_${numPart}_${detallePart}`;
            } else {
              // Nombre de archivo rendición: RUC_NombreComercio_TipoGasto
              const rucPart  = (item.cr168_rucdelcomercio || 'SINRUC').replace(/[\\/:*?"<>|]/g, '_').trim();
              const comercio = (item.cr168_nombredelcomercio || 'SinComercio')
                .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                .replace(/[\\/:*?"<>|\s]+/g, '_').trim().substring(0, 40);
              const tipoGasto = (
                item['cr168_tipodegasto@OData.Community.Display.V1.FormattedValue'] ||
                item.cr168_tipodegasto || 'SinTipo'
              ).replace(/[\\/:*?"<>|\s]+/g, '_').trim().substring(0, 20);
              baseName = `${rucPart}_${comercio}_${tipoGasto}`;
            }

            // Manejo de nombres duplicados de comprobantes para evitar sobreescritura en el ZIP
            let fileName = `${baseName}${extension}`;
            let counter = 2;
            while (usedNames.has(fileName.toLowerCase())) {
              fileName = `${baseName}_${counter}${extension}`;
              counter++;
            }
            usedNames.add(fileName.toLowerCase());

            // Agregar el archivo al ZIP
            zip.file(fileName, blob);
          } catch (err) {
            console.error(`Error al descargar el comprobante para el registro ${item.cr168_reportedegastosid}:`, err);
          }
        };

        // Procesar las imágenes por chunks de tamaño 'limit'
        let downloadedCount = 0;
        for (let i = 0; i < totalImages; i += limit) {
          const chunk = itemsWithImages.slice(i, i + limit);
          await Promise.all(
            chunk.map(async (item) => {
              await downloadTask(item);
              downloadedCount++;
              setExportStatus(`Descargando imágenes (${downloadedCount}/${totalImages})...`);
            })
          );
        }
      }

      // 4. Compresión final y descarga del archivo ZIP
      setExportStatus('Generando ZIP final...');
      const zipContent = await zip.generateAsync({ type: 'blob' });

      const url = window.URL.createObjectURL(zipContent);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = isBuzonView ? 'Buzon_Proveedores.zip' : 'Reporte_Gastos_Rindegastos.zip';
      anchor.click();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Error al exportar a ZIP:', err);
      alert('Hubo un error al generar la exportación en formato ZIP.');
    } finally {
      setIsExporting(false);
      setExportStatus('');
    }
  };

  const handlePrevMonth = () => {
    if (calendarMonth === 0) {
      setCalendarMonth(11);
      setCalendarYear(prev => prev - 1);
    } else {
      setCalendarMonth(prev => prev - 1);
    }
  };

  const handleNextMonth = () => {
    if (calendarMonth === 11) {
      setCalendarMonth(0);
      setCalendarYear(prev => prev + 1);
    } else {
      setCalendarMonth(prev => prev + 1);
    }
  };

  const handleDayClick = (dateStr) => {
    if (!filterStartDate || (filterStartDate && filterEndDate)) {
      setFilterStartDate(dateStr);
      setFilterEndDate(null);
    } else {
      if (dateStr < filterStartDate) {
        setFilterStartDate(dateStr);
      } else {
        setFilterEndDate(dateStr);
        setShowCalendarPopover(false);
      }
    }
  };

  const selectLast7Days = () => {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - 6);
    setFilterStartDate(start.toISOString().split('T')[0]);
    setFilterEndDate(end.toISOString().split('T')[0]);
    setShowCalendarPopover(false);
  };

  const selectLast30Days = () => {
    const end = new Date();
    const start = new Date();
    start.setDate(end.getDate() - 29);
    setFilterStartDate(start.toISOString().split('T')[0]);
    setFilterEndDate(end.toISOString().split('T')[0]);
    setShowCalendarPopover(false);
  };

  const selectThisMonth = () => {
    const today = new Date();
    const start = new Date(today.getFullYear(), today.getMonth(), 1);
    const end = new Date(today.getFullYear(), today.getMonth() + 1, 0);
    setFilterStartDate(start.toISOString().split('T')[0]);
    setFilterEndDate(end.toISOString().split('T')[0]);
    setShowCalendarPopover(false);
  };

  const selectLastMonth = () => {
    const today = new Date();
    const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const end = new Date(today.getFullYear(), today.getMonth(), 0);
    setFilterStartDate(start.toISOString().split('T')[0]);
    setFilterEndDate(end.toISOString().split('T')[0]);
    setShowCalendarPopover(false);
  };

  // --- LOGICA DE PRESTAMOS Y CUOTAS (DATAVERSE) ---

  // Obtener el último día hábil del mes actual
  const lastBusinessDayOfMonth = useMemo(() => {
    const today = new Date();
    const year = today.getFullYear();
    const month = today.getMonth();
    
    const lastDay = new Date(year, month + 1, 0);
    let dayOfWeek = lastDay.getDay(); // 0 = Dom, 6 = Sáb
    
    if (dayOfWeek === 0) {
      lastDay.setDate(lastDay.getDate() - 2);
    } else if (dayOfWeek === 6) {
      lastDay.setDate(lastDay.getDate() - 1);
    }
    return lastDay;
  }, []);

  // Calcular días faltantes para el último día hábil del mes
  const daysToCierreMes = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    
    const target = new Date(lastBusinessDayOfMonth);
    target.setHours(0, 0, 0, 0);
    
    const diffTime = target.getTime() - today.getTime();
    return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
  }, [lastBusinessDayOfMonth]);

  // Fecha actual en formato YYYY-MM-DD
  const todayStr = useMemo(() => {
    const today = new Date();
    const y = today.getFullYear();
    const m = String(today.getMonth() + 1).padStart(2, '0');
    const d = String(today.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }, []);

  // Mes actual en mayúsculas (ej. "SETIEMBRE")
  const currentMonthSpanish = useMemo(() => {
    const months = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SETIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];
    return months[new Date().getMonth()];
  }, []);

  // Lista consolidada de todas las cuotas vinculadas con datos de colaborador y empresa
  const allCuotas = useMemo(() => {
    const list = [];
    for (const loan of loans) {
      for (const cuota of (loan.cuotas || [])) {
        list.push({
          ...cuota,
          prestamoId: loan.cr168_prestamoid,
          codigoPrestamo: loan.cr168_codigo,
          colaborador: loan.cr168_colaborador,
          empresa: loan.cr168_empresa,
          motivo: loan.cr168_motivo,
          modalidad: loan.cr168_modalidad
        });
      }
    }
    return list;
  }, [loans]);

  // Cuotas pendientes cuya fecha de cobro es hoy
  const todayAlertLoans = useMemo(() => {
    return allCuotas.filter(c => c.cr168_estadocuota === 'Pendiente' && c.cr168_fechaprogramada === todayStr);
  }, [allCuotas, todayStr]);

  // Cuotas pendientes programadas para este mes
  const finDeMesAlertLoans = useMemo(() => {
    if (!todayStr) return [];
    const prefix = todayStr.substring(0, 7); // 'YYYY-MM'
    return allCuotas.filter(c => {
      if (c.cr168_estadocuota !== 'Pendiente') return false;
      const matchDate = c.cr168_fechaprogramada && c.cr168_fechaprogramada.startsWith(prefix);
      const matchMesText = c.cr168_mes && c.cr168_mes.toUpperCase().includes(currentMonthSpanish);
      return matchDate || matchMesText;
    });
  }, [allCuotas, todayStr, currentMonthSpanish]);

  // ID del préstamo pendiente más cercano a pagar en el futuro
  const nextPaymentLoanId = useMemo(() => {
    const pendingFuture = allCuotas.filter(c => c.cr168_estadocuota === 'Pendiente' && c.cr168_fechaprogramada !== todayStr);
    if (pendingFuture.length === 0) return null;
    
    let minDiff = Infinity;
    let nextId = null;
    const todayMs = new Date(todayStr).getTime();
    
    pendingFuture.forEach(c => {
      if (!c.cr168_fechaprogramada) return;
      const ms = new Date(c.cr168_fechaprogramada).getTime();
      const diff = ms - todayMs;
      if (diff >= 0 && diff < minDiff) {
        minDiff = diff;
        nextId = c.prestamoId;
      }
    });
    
    return nextId;
  }, [allCuotas, todayStr]);

  // Filtrado de préstamos por empresa, estado y mes
  const filteredLoans = useMemo(() => {
    return loans.filter(l => {
      const matchEmpresa = loanFilterEmpresa ? l.cr168_empresa === loanFilterEmpresa : true;
      const matchEstado = loanFilterEstado ? l.cr168_estadoprestamo === loanFilterEstado : true;
      const matchMes = loanFilterMes
        ? (l.cuotas || []).some(c => (c.cr168_mes || '').toUpperCase().includes(loanFilterMes.toUpperCase()))
        : true;
      return matchEmpresa && matchEstado && matchMes;
    });
  }, [loans, loanFilterEmpresa, loanFilterEstado, loanFilterMes]);

  // Ordenamiento: primero los vigentes ordenados por fecha, luego liquidados
  const sortedLoans = useMemo(() => {
    const sorted = [...filteredLoans];
    sorted.sort((a, b) => {
      if (a.cr168_estadoprestamo === 'Vigente' && b.cr168_estadoprestamo === 'Liquidado') return -1;
      if (a.cr168_estadoprestamo === 'Liquidado' && b.cr168_estadoprestamo === 'Vigente') return 1;
      return (a.cr168_fechainiciopago || '').localeCompare(b.cr168_fechainiciopago || '');
    });
    return sorted;
  }, [filteredLoans]);

  // Crear un nuevo préstamo en Dataverse
  const handleAddLoan = async (e) => {
    e.preventDefault();
    if (!newLoanTrabajador || !newLoanMonto || !newLoanFechaDesembolso || !newLoanFechaInicioPago) {
      alert('Por favor complete todos los campos obligatorios (Trabajador, Monto, Fecha de Desembolso y Fecha de Inicio de Pago).');
      return;
    }
    
    if (newLoanCustomOn && newLoanModalidad === 'Pago en Cuotas') {
      if (loanSlots.length < 2) {
        alert('Para personalizar los montos se necesitan al menos 2 cuotas y la fecha de inicio de pago.');
        return;
      }
      if (!loanCustomCheck.ok) {
        alert(`Los montos de las cuotas no cuadran: ${loanCustomCheck.error}`);
        return;
      }
    }

    setIsSavingLoan(true);
    try {
      const payload = {
        cuotasPersonalizadas: loanCustomActive ? newLoanCustomAmounts.map(Number) : undefined,
        trabajador: newLoanTrabajador,
        empresa: newLoanEmpresa,
        monto: parseFloat(newLoanMonto),
        motivo: newLoanMotivo || 'Sin Motivo',
        modalidad: newLoanModalidad,
        numeroCuotas: newLoanModalidad === 'Pago en Cuotas' ? Math.max(1, parseInt(newLoanNumeroCuotas, 10) || 1) : 1,
        fechaDesembolso: newLoanFechaDesembolso,
        fechaInicioPago: newLoanFechaInicioPago,
        incluirGrati: newLoanModalidad === 'Pago en Cuotas' && newLoanIncluirGrati,
        tipoGrati: newLoanTipoGrati
      };

      const res = await fetch('/api/prestamos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Error al guardar el préstamo en Dataverse');
      }

      alert('✅ Préstamo registrado y cuotas programadas con éxito en Dataverse.');
      // Resetear formulario
      setNewLoanTrabajador('');
      setNewLoanMonto('');
      setNewLoanMotivo('');
      setNewLoanFechaDesembolso('');
      setNewLoanModalidad('Pago Único');
      setNewLoanNumeroCuotas(1);
      setNewLoanFechaInicioPago('');
      setNewLoanIncluirGrati(false);
      setNewLoanTipoGrati('diciembre');
      setNewLoanCustomOn(false);
      setNewLoanCustomAmounts([]);
      setNewLoanCustomEdited([]);
      setIsAddLoanModalOpen(false);
      await fetchLoans();
    } catch (err) {
      console.error('[Dashboard] Error al crear préstamo:', err);
      alert(`❌ Error al crear préstamo: ${err.message}`);
    } finally {
      setIsSavingLoan(false);
    }
  };

  // Alternar estado de una cuota individual (Pendiente ↔ Descontado)
  const handleToggleCuotaStatus = async (cuotaId, currentStatus) => {
    const nextStatus = currentStatus === 'Pendiente' ? 'Descontado' : 'Pendiente';
    setUpdatingCuotaId(cuotaId);
    try {
      const res = await fetch(`/api/prestamos/cuotas/${cuotaId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estado: nextStatus })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Error al actualizar cuota');
      }
      await fetchLoans();
    } catch (err) {
      console.error('[Dashboard] Error actualizando cuota:', err);
      alert(`❌ Error al actualizar estado de cuota: ${err.message}`);
    } finally {
      setUpdatingCuotaId(null);
    }
  };

  // Eliminar un préstamo y sus cuotas en Dataverse
  const handleDeleteLoan = async (id, codigo) => {
    if (confirm(`¿Está seguro de eliminar el préstamo ${codigo || ''} y todas sus cuotas en Dataverse?`)) {
      try {
        const res = await fetch(`/api/prestamos?id=${id}`, { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || 'Error al eliminar préstamo');
        }
        await fetchLoans();
      } catch (err) {
        console.error('[Dashboard] Error eliminando préstamo:', err);
        alert(`❌ Error al eliminar préstamo: ${err.message}`);
      }
    }
  };


  // Estado del banner de alerta de hoy
  const [hideTodayAlert, setHideTodayAlert] = useState(false);

  const renderCalendarPopover = () => {
    const monthNames = [
      'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
      'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'
    ];

    const daysInMonth = new Date(calendarYear, calendarMonth + 1, 0).getDate();
    let firstDayIndex = new Date(calendarYear, calendarMonth, 1).getDay();
    // Ajustar para empezar en Lunes (Lu=0, Ma=1... Do=6)
    firstDayIndex = firstDayIndex === 0 ? 6 : firstDayIndex - 1;

    const days = [];
    // Celdas vacías del mes anterior
    for (let i = 0; i < firstDayIndex; i++) {
      days.push(<div key={`empty-${i}`} className="calendar-day-cell empty-day"></div>);
    }

    // Celdas del mes actual
    for (let d = 1; d <= daysInMonth; d++) {
      const mStr = String(calendarMonth + 1).padStart(2, '0');
      const dStr = String(d).padStart(2, '0');
      const dateStr = `${calendarYear}-${mStr}-${dStr}`;

      const isStart = dateStr === filterStartDate;
      const isEnd = dateStr === filterEndDate;
      const inRange = filterStartDate && filterEndDate && dateStr > filterStartDate && dateStr < filterEndDate;

      let cellClass = 'calendar-day-cell';
      if (isStart) cellClass += ' selected-start';
      if (isEnd) cellClass += ' selected-end';
      if (inRange) cellClass += ' in-range';

      days.push(
        <div
          key={`day-${d}`}
          className={cellClass}
          onClick={() => handleDayClick(dateStr)}
        >
          {d}
        </div>
      );
    }

    return (
      <div className="calendar-popover-card" onClick={(e) => e.stopPropagation()}>
        <div className="calendar-header">
          <button type="button" className="calendar-nav-btn" onClick={handlePrevMonth}>◀</button>
          <span className="calendar-month-title">
            {monthNames[calendarMonth]} {calendarYear}
          </span>
          <button type="button" className="calendar-nav-btn" onClick={handleNextMonth}>▶</button>
        </div>

        <div className="calendar-weekdays">
          <div>Lu</div><div>Ma</div><div>Mi</div><div>Ju</div><div>Vi</div><div>Sá</div><div>Do</div>
        </div>

        <div className="calendar-days-grid">
          {days}
        </div>

        <div className="calendar-presets-list">
          <button type="button" className="calendar-preset-btn" onClick={selectLast7Days}>Últimos 7 días</button>
          <button type="button" className="calendar-preset-btn" onClick={selectLast30Days}>Últimos 30 días</button>
          <button type="button" className="calendar-preset-btn" onClick={selectThisMonth}>Este mes</button>
          <button type="button" className="calendar-preset-btn" onClick={selectLastMonth}>Mes anterior</button>
        </div>
      </div>
    );
  };

  // Metadatos financieros, moneda y validación de voucher para el modal de detalle del gasto activo
  const activeExpenseFin = activeExpense ? getProviderInvoiceFinancials(activeExpense) : null;
  const modalCurrency = (activeExpenseFin?.moneda === 'USD' || (activeExpense?.cr168_detalle || '').includes('USD') || (activeExpense?.cr168_detalle || '').includes('Mon:USD')) ? '$' : 'S/';

  const isBuzonActiveExpense = Boolean(
    activeExpense && (
      (activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[Factura Correo]')) ||
      (activeExpense.cr168_nombrereporte && activeExpense.cr168_nombrereporte.startsWith('[Factura]')) ||
      (activeExpense.cr168_titulodegasto && activeExpense.cr168_titulodegasto.startsWith('[Factura]'))
    )
  );
  const isActiveExpenseDesembolsado = Boolean(activeExpense && parseInt(activeExpense.cr168_estado, 10) === 553050001);
  const activeVoucherFileName = (activeExpense?.cr168_voucher_desembolso_name || '').toLowerCase();
  const isActiveBankVoucher = /bbva|bcp|interbank|scotiabank|operaci[oó]n|transferencia|voucher|constancia|consulta_de_operaciones|pago/i.test(activeVoucherFileName);

  // Determina si el gasto posee voucher bancario de desembolso válido
  const hasPaymentVoucher = checkHasPaymentVoucher(activeExpense);

  return (
    <div className={`app-layout ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      {/* Sidebar Navigation */}
      <aside className="sidebar-navigation">
        {/* ── Logo ─────────────────────────────── */}
        <div className="sidebar-header">
          <div className="logo-container">
            <div className="logo-mark" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2L2 7l10 5 10-5-10-5z"/>
                <polyline points="2 17 12 22 22 17"/>
                <polyline points="2 12 12 17 22 12"/>
              </svg>
            </div>
            {!sidebarCollapsed && (
              <div className="logo-text-block">
                <span className="logo-text">Portal Finanzas</span>
                <span className="logo-sub">Blisscorp</span>
              </div>
            )}
          </div>
        </div>

        {/* ── Menu ─────────────────────────────── */}
        <nav className="sidebar-menu" aria-label="Navegación principal">
          {!sidebarCollapsed && <span className="menu-group-label">Aplicaciones</span>}

          <button
            type="button"
            className={`menu-item ${activeModule === 'rindegastos' ? 'active' : ''}`}
            onClick={() => {
              setActiveModule('rindegastos');
              setSelectedIds([]);
            }}
            title="Panel RindeGastos"
            aria-current={activeModule === 'rindegastos' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="3" width="7" height="7" rx="1"/>
              <rect x="14" y="3" width="7" height="7" rx="1"/>
              <rect x="3" y="14" width="7" height="7" rx="1"/>
              <path d="M14 17h7M17.5 14v7"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Panel Rindegastos</span>}
          </button>

          <button
            type="button"
            className={`menu-item ${activeModule === 'rindeviajes' ? 'active' : ''}`}
            onClick={() => setActiveModule('rindeviajes')}
            title="Panel Rindeviajes (presupuesto y gastos de viaje)"
            aria-current={activeModule === 'rindeviajes' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/>
              <circle cx="12" cy="10" r="3"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Panel Rindeviajes</span>}
          </button>

          <button
            type="button"
            className={`menu-item ${activeModule === 'rindeplanes' ? 'active' : ''}`}
            onClick={() => setActiveModule('rindeplanes')}
            title="Panel Rindeplanes (próximamente)"
            aria-current={activeModule === 'rindeplanes' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="18" rx="2"/>
              <line x1="16" y1="2" x2="16" y2="6"/>
              <line x1="8" y1="2" x2="8" y2="6"/>
              <line x1="3" y1="10" x2="21" y2="10"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Panel Rindeplanes</span>}
            {!sidebarCollapsed && <span className="menu-soon-badge">Pronto</span>}
          </button>

          {!sidebarCollapsed && <span className="menu-group-label">Módulos</span>}

          <button
            type="button"
            className={`menu-item ${activeModule === 'buzon' ? 'active' : ''}`}
            onClick={() => {
              setActiveModule('buzon');
              setSelectedIds([]);
              setVendedorFilter('');
              setEquipoFilter('');
            }}
            title="Buzón Proveedores"
            aria-current={activeModule === 'buzon' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>
              <polyline points="22,6 12,13 2,6"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Buzón Proveedores</span>}
          </button>

          <button
            type="button"
            className={`menu-item ${activeModule === 'prestamos' ? 'active' : ''}`}
            onClick={() => setActiveModule('prestamos')}
            title="Seguimiento de préstamos"
            aria-current={activeModule === 'prestamos' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10"/>
              <path d="M12 6v6l4 2"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Préstamos</span>}
          </button>

          <button
            type="button"
            className={`menu-item ${activeModule === 'cxc' ? 'active' : ''}`}
            onClick={() => setActiveModule('cxc')}
            title="Cuentas por cobrar"
            aria-current={activeModule === 'cxc' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" aria-hidden="true">
              <line x1="12" y1="1" x2="12" y2="23"/>
              <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Cuentas por cobrar</span>}
          </button>

          <button
            type="button"
            className={`menu-item ${activeModule === 'atribucion' ? 'active' : ''}`}
            onClick={() => setActiveModule('atribucion')}
            title="Centro de Atribución de Costos"
            aria-current={activeModule === 'atribucion' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10"/>
              <circle cx="12" cy="12" r="6"/>
              <circle cx="12" cy="12" r="2"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Atribución de Costos</span>}
          </button>

          <button
            type="button"
            className={`menu-item ${!cabifyMenuOpen && activeModule.startsWith('cabify') ? 'active' : ''}`}
            onClick={() => setCabifyMenuOpen(open => !open)}
            title="Movilidad Cabify (Taxis y Delivery)"
            aria-expanded={cabifyMenuOpen}
            aria-controls="cabify-submenu"
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.5 2.8C2.1 11 2 11.5 2 12v4c0 .6.4 1 1 1h2"/>
              <circle cx="7" cy="17" r="2"/>
              <path d="M9 17h6"/>
              <circle cx="17" cy="17" r="2"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Movilidad Cabify</span>}
            {!sidebarCollapsed && (
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                style={{ marginLeft: 'auto', transform: cabifyMenuOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}
              >
                <polyline points="6 9 12 15 18 9"/>
              </svg>
            )}
          </button>

          {!sidebarCollapsed && cabifyMenuOpen && (
            <div id="cabify-submenu" role="group" aria-label="Submódulos de Movilidad Cabify">
              <button
                type="button"
                className={`menu-item ${activeModule === 'cabify-taxi' ? 'active' : ''}`}
                onClick={() => setActiveModule('cabify-taxi')}
                title="Taxis Cabify"
                aria-current={activeModule === 'cabify-taxi' ? 'page' : undefined}
                style={{ paddingLeft: '2.1rem' }}
              >
                <svg className="menu-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.5 2.8C2.1 11 2 11.5 2 12v4c0 .6.4 1 1 1h2"/>
                  <circle cx="7" cy="17" r="2"/>
                  <path d="M9 17h6"/>
                  <circle cx="17" cy="17" r="2"/>
                </svg>
                <span className="menu-label">Taxis Cabify</span>
              </button>

              <button
                type="button"
                className={`menu-item ${activeModule === 'cabify-delivery' ? 'active' : ''}`}
                onClick={() => setActiveModule('cabify-delivery')}
                title="Delivery Cabify (motos y envíos)"
                aria-current={activeModule === 'cabify-delivery' ? 'page' : undefined}
                style={{ paddingLeft: '2.1rem' }}
              >
                <svg className="menu-icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
                  <polyline points="3.27 6.96 12 12.01 20.73 6.96"/>
                  <line x1="12" y1="22.08" x2="12" y2="12"/>
                </svg>
                <span className="menu-label">Delivery Cabify</span>
              </button>
            </div>
          )}

          {!sidebarCollapsed && <span className="menu-group-label">Administración</span>}

          <button
            type="button"
            className={`menu-item ${activeModule === 'proveedores' ? 'active' : ''}`}
            onClick={() => setActiveModule('proveedores')}
            title="Portal Proveedores"
            aria-current={activeModule === 'proveedores' ? 'page' : undefined}
          >
            <svg className="menu-icon-svg" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
              <polyline points="9 22 9 12 15 12 15 22"/>
            </svg>
            {!sidebarCollapsed && <span className="menu-label">Portal Proveedores</span>}
          </button>
        </nav>

        {/* ── Footer ───────────────────────────── */}
        <div className="sidebar-footer">
          <div className="user-profile">
            <div className="user-avatar" title="Contabilidad" aria-label="Usuario: Contabilidad">
              C
            </div>
            {!sidebarCollapsed && (
              <div className="user-info">
                <span className="user-name">Contabilidad</span>
                <span className="user-role">Administrador</span>
              </div>
            )}
            {onLogout && (
              <button
                type="button"
                className="logout-icon-btn"
                onClick={onLogout}
                title="Cerrar Sesión"
                aria-label="Cerrar sesión"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                  <polyline points="16 17 21 12 16 7"/>
                  <line x1="21" y1="12" x2="9" y2="12"/>
                </svg>
              </button>
            )}
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="main-content-wrapper">
        {(activeModule === 'rindegastos' || activeModule === 'buzon') && (
          <>
            {/* Navegación por Subpestañas del Módulo Activo */}
            {activeModule === 'rindegastos' ? (
              <nav className="subtabs-navigation" aria-label="Navegación del Panel Rindegastos">
                <div className="subtabs-inner">
                  <div className="subtabs-left-group" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rindegastosSubTab === 'tabla'}
                      className={`subtab-btn ${rindegastosSubTab === 'tabla' ? 'active' : ''}`}
                      onClick={() => cambiarSubTabRindegastos('tabla')}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="2"/>
                        <line x1="3" y1="9" x2="21" y2="9"/>
                        <line x1="3" y1="15" x2="21" y2="15"/>
                        <line x1="9" y1="3" x2="9" y2="21"/>
                      </svg>
                      <span>Tabla de Comprobantes</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rindegastosSubTab === 'estadisticas'}
                      className={`subtab-btn ${rindegastosSubTab === 'estadisticas' ? 'active' : ''}`}
                      onClick={() => cambiarSubTabRindegastos('estadisticas')}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="20" x2="18" y2="10"/>
                        <line x1="12" y1="20" x2="12" y2="4"/>
                        <line x1="6" y1="20" x2="6" y2="14"/>
                      </svg>
                      <span>Estadísticas Financieras</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={rindegastosSubTab === 'envios'}
                      className={`subtab-btn ${rindegastosSubTab === 'envios' ? 'active' : ''}`}
                      onClick={() => cambiarSubTabRindegastos('envios')}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/>
                        <polyline points="3.3 7 12 12 20.7 7"/>
                        <line x1="12" y1="22" x2="12" y2="12"/>
                      </svg>
                      <span>Gastos Envíos</span>
                    </button>
                  </div>

                  <div className="subtabs-right-group" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handlePingErp}
                      disabled={isCheckingErp}
                      title="Verificar conexión con ERP Sea Fácil (Niuxpro)"
                      style={{ fontSize: '0.8rem', padding: '0.45rem 0.85rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M5 12.55a11 11 0 0 1 14.08 0"/>
                        <path d="M1.42 9a16 16 0 0 1 21.16 0"/>
                        <path d="M8.53 16.11a6 6 0 0 1 6.95 0"/>
                        <circle cx="12" cy="20" r="1" fill="currentColor"/>
                      </svg>
                      <span>{isCheckingErp ? 'Probando...' : 'Probar Conexión ERP'}</span>
                    </button>

                    {rindegastosSubTab === 'estadisticas' && (
                      <div
                        className="subtabs-right-filter"
                        onClick={() => {
                          if (topVendorSelectRef.current) {
                            if (typeof topVendorSelectRef.current.showPicker === 'function') {
                              topVendorSelectRef.current.showPicker();
                            } else {
                              topVendorSelectRef.current.focus();
                            }
                          }
                        }}
                      >
                        <label htmlFor="topVendorFilterSelect" className="top-filter-label">
                          Vendedor:
                        </label>
                        <select
                          id="topVendorFilterSelect"
                          ref={topVendorSelectRef}
                          className="top-filter-select"
                          value={vendedorFilter}
                          onChange={(e) => setVendedorFilter(e.target.value)}
                          title="Filtrar por Vendedor / Colaborador"
                        >
                          <option value="">(Todos los Vendedores)</option>
                          {vendorsList.map((vendor) => (
                            <option key={vendor} value={vendor}>
                              {vendor}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div className="token-status-badge">
                      <span className="status-dot" style={{ backgroundColor: '#10b981' }}></span>
                      <span>Dataverse Activo</span>
                    </div>
                  </div>
                </div>
              </nav>
            ) : (
              <nav className="subtabs-navigation" aria-label="Navegación del Buzón de Proveedores">
                <div className="subtabs-inner">
                  <div className="subtabs-left-group" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={buzonSubTab === 'tabla'}
                      className={`subtab-btn ${buzonSubTab === 'tabla' ? 'active' : ''}`}
                      onClick={() => {
                        setBuzonSubTab('tabla');
                        setSelectedIds([]);
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>
                        <polyline points="22,6 12,13 2,6"/>
                      </svg>
                      <span>Buzón Proveedores</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={buzonSubTab === 'notas'}
                      className={`subtab-btn ${buzonSubTab === 'notas' ? 'active' : ''}`}
                      onClick={() => {
                        setBuzonSubTab('notas');
                        setSelectedIds([]);
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <polyline points="1 4 1 10 7 10"/>
                        <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>
                      </svg>
                      <span>Notas de Crédito</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={buzonSubTab === 'estadisticas'}
                      className={`subtab-btn ${buzonSubTab === 'estadisticas' ? 'active' : ''}`}
                      onClick={() => {
                        setBuzonSubTab('estadisticas');
                        setSelectedIds([]);
                      }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="20" x2="18" y2="10"/>
                        <line x1="12" y1="20" x2="12" y2="4"/>
                        <line x1="6" y1="20" x2="6" y2="14"/>
                      </svg>
                      <span>Estadísticas Financieras</span>
                    </button>
                  </div>

                  <div className="subtabs-right-group" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                    {buzonSubTab === 'estadisticas' && (
                      <div className="top-filter-group" style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                        <label htmlFor="buzonEmpresaFilterSelect" className="top-filter-label">
                          Empresa:
                        </label>
                        <select
                          id="buzonEmpresaFilterSelect"
                          className="top-filter-select"
                          value={empresaFilter}
                          onChange={(e) => setEmpresaFilter(e.target.value)}
                          title="Filtrar estadísticas por Empresa"
                        >
                          <option value="">(Todas las Empresas)</option>
                          <option value="BLISSCORP">BLISSCORP</option>
                          <option value="BLISSFARMA">BLISSFARMA</option>
                          <option value="SKINBLISS">SKINBLISS</option>
                        </select>
                      </div>
                    )}

                    <button
                      type="button"
                      className="sync-invoices-btn"
                      onClick={handleSyncInvoices}
                      disabled={isSyncingInvoices}
                      title="Sincronizar facturas .PDF del buzón proveedores.pe@blisscorp.lat a nombre de Adrián Murakami"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={isSyncingInvoices ? 'spin-icon' : ''} aria-hidden="true">
                        <polyline points="23 4 23 10 17 10"/>
                        <polyline points="1 20 1 14 7 14"/>
                        <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
                      </svg>
                      <span>{isSyncingInvoices ? 'Sincronizando...' : 'Sincronizar Facturas'}</span>
                    </button>

                    <div className="token-status-badge">
                      <span className="status-dot" style={{ backgroundColor: '#10b981' }}></span>
                      <span>Buzón Activo</span>
                    </div>
                  </div>
                </div>
              </nav>
            )}

            <div className="dashboard-container">
              {syncBanner && (
                <div className={`sync-banner sync-banner-${syncBanner.type}`} role="status">
                  <span aria-hidden="true">{syncBanner.type === 'success' ? '✓' : syncBanner.type === 'error' ? '✕' : 'i'}</span>
                  <span>{syncBanner.text}</span>
                </div>
              )}

              {activeModule === 'rindegastos' && erpBanner && (
                <div className={`sync-banner sync-banner-${erpBanner.type}`} role="status">
                  <span aria-hidden="true">{erpBanner.type === 'success' ? '✓' : erpBanner.type === 'error' ? '✕' : '!'}</span>
                  <span>{erpBanner.text}</span>
                </div>
              )}

            {activeModule === 'rindegastos' && rindegastosSubTab === 'estadisticas' ? (
              <div className="analytics-dashboard-container">
                {/* Resumen Ejecutivo KPI Cards */}
                <section className="analytics-kpis-grid">
                  <div className="analytics-kpi-card">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Monto Total Analizado</span>
                    </div>
                    <span className="analytics-kpi-value">S/ {analyticsData.totalAmount.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                    <span className="analytics-kpi-sub">En {analyticsData.totalCount} comprobantes activos</span>
                  </div>
                  <div className="analytics-kpi-card success">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Ticket Promedio por Comprobante</span>
                    </div>
                    <span className="analytics-kpi-value">S/ {analyticsData.avgTicket.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                    <span className="analytics-kpi-sub">Gasto promedio rendido</span>
                  </div>
                  <div className="analytics-kpi-card purple">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M12 2L15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2z"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Total en Propinas Rendidas</span>
                    </div>
                    <span className="analytics-kpi-value">S/ {analyticsData.totalTips.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                    <span className="analytics-kpi-sub">Vouchers de propina adicionados</span>
                  </div>
                  <div className="analytics-kpi-card warning">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Monto Pendiente de Desembolso</span>
                    </div>
                    <span className="analytics-kpi-value">S/ {analyticsData.pendingDisbursementAmount.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                    <span className="analytics-kpi-sub">{analyticsData.totalCount - analyticsData.disbursedCount} comprobantes por liquidar</span>
                  </div>
                </section>

                {/* Evolución de Gastos por Mes */}
                <div className="analytics-section-card full-width">
                  <div className="analytics-section-header">
                    <h3 className="analytics-section-title">
                      Evolución de Gastos por Mes
                    </h3>
                    <span className="analytics-section-badge">{analyticsData.byMonth.length} Meses Registrados</span>
                  </div>

                  <div className="monthly-chart-and-table-grid">
                    {/* Columna Izquierda: Gráfico de Barras SVG (Eje Y: Monto S/, Eje X: Meses/Año) */}
                    <div className="monthly-bar-chart-card">
                      <span className="chart-header-subtitle">Gráfico de Tendencia Mensual (S/)</span>
                      
                      {analyticsData.byMonth.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No hay registros de fecha para generar el gráfico.</p>
                      ) : (() => {
                        const amounts = analyticsData.byMonth.map(m => m.totalAmount);
                        const rawMax = Math.max(...amounts, 100);
                        const maxVal = Math.ceil(rawMax / 1000) * 1000 || 1000;
                        const ticks = [maxVal, maxVal * 0.75, maxVal * 0.5, maxVal * 0.25, 0];
                        const N = analyticsData.byMonth.length;
                        const plotWidth = Math.max(430, N * 40); // 40 por mes como mínimo para que las etiquetas no se solapen
                        const plotHeight = 170;
                        const marginLeft = 75;
                        const marginTop = 20;

                        return (
                          <div className="svg-chart-wrapper">
                            <svg viewBox={`0 0 ${marginLeft + plotWidth + 15} 226`} preserveAspectRatio="xMidYMid meet">
                              <defs>
                                <linearGradient id="barGradient" x1="0" y1="0" x2="0" y2="1">
                                  <stop offset="0%" stopColor="#132840" />
                                  <stop offset="100%" stopColor="#a69bfc" />
                                </linearGradient>
                              </defs>

                              {/* Ticks y Líneas de Cuadrícula Eje Y */}
                              {ticks.map((t, idx) => {
                                const fraction = 1 - (t / maxVal);
                                const lineY = marginTop + fraction * plotHeight;
                                return (
                                  <g key={idx}>
                                    <line
                                      x1={marginLeft}
                                      y1={lineY}
                                      x2={marginLeft + plotWidth}
                                      y2={lineY}
                                      stroke="#e2e8f0"
                                      strokeDasharray="3 3"
                                    />
                                    <text
                                      x={marginLeft - 8}
                                      y={lineY + 4}
                                      textAnchor="end"
                                      fontSize="10"
                                      fontWeight="600"
                                      fill="#64748b"
                                    >
                                      S/ {t >= 1000 ? `${(t / 1000).toFixed(1)}k` : t.toFixed(0)}
                                    </text>
                                  </g>
                                );
                              })}

                              {/* Barras verticales del Eje X */}
                              {analyticsData.byMonth.map((m, i) => {
                                const slotWidth = plotWidth / N;
                                const barWidth = Math.min(slotWidth * 0.48, 38);
                                const centerX = marginLeft + (i + 0.5) * slotWidth;
                                const barX = centerX - barWidth / 2;
                                const barHeight = (m.totalAmount / maxVal) * plotHeight;
                                const barY = marginTop + plotHeight - barHeight;

                                // Formato corto para etiqueta del mes (ej. "Abril 2026" -> "Abr 2026")
                                const labelParts = m.label.split(' ');
                                const [monthLabel, yearLabel] = labelParts.length === 2 ? [labelParts[0].substring(0, 3), labelParts[1]] : [m.label, ''];

                                return (
                                  <g key={m.key}>
                                    <rect
                                      x={barX}
                                      y={barY}
                                      width={barWidth}
                                      height={Math.max(barHeight, 3)}
                                      rx="4"
                                      ry="4"
                                      fill="url(#barGradient)"
                                      className="chart-bar-rect"
                                    >
                                      <title>{`${m.label}: S/ ${m.totalAmount.toLocaleString('es-PE', { minimumFractionDigits: 2 })} (${m.count} facturas)`}</title>
                                    </rect>

                                    {/* Texto sobre la barra (Muestra el monto para todas las barras con gasto > 0) */}
                                    {m.totalAmount > 0 && (
                                      <text
                                        x={centerX}
                                        y={barY - 5}
                                        textAnchor="middle"
                                        fontSize="9"
                                        fontWeight="700"
                                        fill="#132840"
                                      >
                                        S/ {m.totalAmount >= 1000 ? `${(m.totalAmount / 1000).toFixed(1)}k` : m.totalAmount.toFixed(0)}
                                      </text>
                                    )}

                                    {/* Etiqueta del Eje X */}
                                    <text
                                      x={centerX}
                                      y="207"
                                      textAnchor="middle"
                                      fontSize="10"
                                      fontWeight="600"
                                      fill="#475569"
                                    >
                                      <tspan x={centerX}>{monthLabel}</tspan>
                                      <tspan x={centerX} dy="12" fontSize="9" fill="#64748b">{yearLabel}</tspan>
                                    </text>
                                  </g>
                                );
                              })}
                            </svg>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Columna Derecha: Tabla de Evolución de Gastos por Mes */}
                    <div className="ranking-table-wrapper">
                      {analyticsData.byMonth.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No hay registros de fecha disponibles.</p>
                      ) : (
                        <table className="monthly-matrix-table">
                          <thead>
                            <tr>
                              <th>Mes / Período</th>
                              <th>Comprobantes</th>
                              <th>Monto Total S/</th>
                            </tr>
                          </thead>
                          <tbody>
                            {analyticsData.byMonth.map((m) => (
                              <tr key={m.key}>
                                <td style={{ fontWeight: '600', color: 'var(--text-primary)' }}>{m.label}</td>
                                <td>{m.count} facturas</td>
                                <td style={{ fontWeight: '700', color: '#0369a1' }}>
                                  S/ {m.totalAmount.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                </div>

                {/* Sección 2 Columnas: Gastos por Equipo/Área + Top Vendedores/Consumidores */}
                <div className="analytics-grid-two-columns">
                  {/* Gastos por Equipo / Área */}
                  <div className="analytics-section-card">
                    <div className="analytics-section-header">
                      <h3 className="analytics-section-title">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
                          <rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-4 0v2M8 7V5a2 2 0 0 0-4 0v2"/>
                        </svg>
                        Gastos por Equipo / Área
                      </h3>
                      <div ref={areaMenuRef} style={{ position: 'relative' }}>
                        <button
                          type="button"
                          onClick={() => setAreaMenuOpen(o => !o)}
                          aria-haspopup="true"
                          aria-expanded={areaMenuOpen}
                          title="Filtrar por meses"
                          style={{
                            display: 'inline-flex', alignItems: 'center', gap: '0.4rem',
                            fontSize: '0.78rem', fontWeight: 600, padding: '0.3rem 0.65rem',
                            borderRadius: '8px', cursor: 'pointer',
                            border: `1px solid ${areaMonths.length > 0 ? 'var(--accent-color, #1e3a5f)' : 'var(--border-color, #e2e8f0)'}`,
                            background: areaMenuOpen ? 'var(--bg-hover, #f1eee7)' : 'transparent',
                            color: areaMonths.length > 0 ? 'var(--accent-color, #1e3a5f)' : 'var(--text-secondary)'
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
                          </svg>
                          {areaMonths.length === 0 ? 'Total general' : `${areaMonths.length} ${areaMonths.length === 1 ? 'mes' : 'meses'}`}
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: areaMenuOpen ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}>
                            <polyline points="6 9 12 15 18 9" />
                          </svg>
                        </button>

                        {areaMenuOpen && (() => {
                          const shortMonths = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
                          const itemStyle = {
                            display: 'flex', alignItems: 'center', gap: '0.55rem', width: '100%',
                            padding: '0.4rem 0.75rem', fontSize: '0.8rem', cursor: 'pointer',
                            color: 'var(--text-primary, #0f172a)', textAlign: 'left'
                          };
                          return (
                            <div
                              role="menu"
                              style={{
                                position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 30,
                                minWidth: '190px', maxHeight: '300px', overflowY: 'auto',
                                background: 'var(--bg-card, #fff)', border: '1px solid var(--border-color, #e2e8f0)',
                                borderRadius: '10px', boxShadow: '0 10px 25px rgba(15, 23, 42, 0.12)', padding: '0.3rem 0'
                              }}
                            >
                              <label style={{ ...itemStyle, fontWeight: 700 }}>
                                <input type="checkbox" checked={areaMonths.length === 0} onChange={() => setAreaMonths([])} />
                                Total general
                              </label>
                              <div style={{ height: 1, background: 'var(--border-color, #e2e8f0)', margin: '0.25rem 0' }} />
                              {analyticsData.byMonth.map(m => {
                                const checked = areaMonths.includes(m.key);
                                const [yyyy, mm] = m.key.split('-');
                                return (
                                  <label key={m.key} style={itemStyle}>
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => setAreaMonths(prev => checked ? prev.filter(k => k !== m.key) : [...prev, m.key])}
                                    />
                                    {shortMonths[parseInt(mm, 10) - 1] || mm} {yyyy}
                                  </label>
                                );
                              })}
                              {areaMonths.length > 0 && (
                                <>
                                  <div style={{ height: 1, background: 'var(--border-color, #e2e8f0)', margin: '0.25rem 0' }} />
                                  <button
                                    type="button"
                                    onClick={() => setAreaMonths([])}
                                    style={{ ...itemStyle, background: 'transparent', border: 'none', color: 'var(--text-secondary)', fontSize: '0.75rem' }}
                                  >
                                    Limpiar selección
                                  </button>
                                </>
                              )}
                            </div>
                          );
                        })()}
                      </div>
                    </div>

                    {/* Resumen del filtro de meses: solo con meses elegidos */}
                    {areaMonths.length > 0 && (
                      <p style={{ margin: '-0.4rem 0 0.9rem', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                        {areaBlockData.count} comprobantes · Total S/ {areaBlockData.total.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </p>
                    )}
                    <div className="bar-distribution-list">
                      {areaBlockData.byArea.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No hay registros para mostrar en el filtro seleccionado.</p>
                      ) : (
                        areaBlockData.byArea.map((item) => {
                          const areaClass = item.area === 'VISITA' ? 'area-visita' :
                                            item.area === 'MARKETING Y COMUNICACIONES' ? 'area-marketing' :
                                            item.area === 'DISEÑO GRÁFICO' ? 'area-diseno' :
                                            item.area === 'LOGISTICA' ? 'area-logistica' :
                                            item.area === 'TI' ? 'area-ti' :
                                            item.area === 'GERENCIA' ? 'area-gerencia' : 'area-admin';
                          return (
                            <div key={item.area} className="bar-distribution-item">
                              <div className="bar-distribution-info">
                                <span className="bar-distribution-name">{item.area}</span>
                                <span className="bar-distribution-metrics">
                                  S/ {item.amount.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ({item.percentage.toFixed(1)}%)
                                </span>
                              </div>
                              <div className="progress-track">
                                <div className={`progress-fill ${areaClass}`} style={{ width: `${Math.min(item.percentage, 100)}%` }}></div>
                              </div>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                                <span>{item.count} comprobante{item.count !== 1 ? 's' : ''}</span>
                                <span>Promedio: S/ {item.avgTicket.toFixed(2)}</span>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>

                  {/* Top Consumidores / Vendedores */}
                  <div className="analytics-section-card">
                    <div className="analytics-section-header">
                      <h3 className="analytics-section-title">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
                          <circle cx="12" cy="8" r="6"/><path d="M15.477 12.89L17 22l-5-3-5 3 1.523-9.11"/>
                        </svg>
                        Ranking por Consumidor
                      </h3>
                      <span className="analytics-section-badge">Top {Math.min(analyticsData.byVendor.length, 7)}</span>
                    </div>
                    <div className="ranking-table-wrapper">
                      {analyticsData.byVendor.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No hay colaboradores para mostrar.</p>
                      ) : (
                        <table className="ranking-table">
                          <thead>
                            <tr>
                              <th style={{ width: '40px' }}>#</th>
                              <th>Colaborador</th>
                              <th>Equipo</th>
                              <th style={{ textAlign: 'right' }}>Facturas</th>
                              <th style={{ textAlign: 'right' }}>Total S/</th>
                            </tr>
                          </thead>
                          <tbody>
                            {analyticsData.byVendor.slice(0, 7).map((v, index) => (
                              <tr key={v.vendor}>
                                <td>
                                  <span className={`ranking-badge ${index === 0 ? 'rank-1' : index === 1 ? 'rank-2' : index === 2 ? 'rank-3' : ''}`}>
                                    {index + 1}
                                  </span>
                                </td>
                                <td style={{ fontWeight: '600' }}>{v.vendor}</td>
                                <td>
                                  <span style={{ fontSize: '0.78rem', color: '#64748b', background: '#f1f5f9', padding: '2px 6px', borderRadius: '4px' }}>
                                    {v.area}
                                  </span>
                                </td>
                                <td style={{ textAlign: 'right' }}>{v.count}</td>
                                <td style={{ textAlign: 'right', fontWeight: '700', color: 'var(--accent-color)' }}>
                                  S/ {v.amount.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ) : activeModule === 'buzon' && buzonSubTab === 'estadisticas' ? (
              <div className="analytics-dashboard-container">
                {/* 1. KPIs Ejecutivos Financieros */}
                <section className="analytics-kpis-grid">
                  <div className="analytics-kpi-card">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Total Facturado Proveedores</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
                      <span className="analytics-kpi-value" style={{ fontSize: '1.6rem' }}>
                        S/ {buzonAnalyticsData.totalAmountPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                      {buzonAnalyticsData.totalAmountUSD > 0 && (
                        <span style={{ fontSize: '0.92rem', fontWeight: 700, color: '#0369a1' }}>
                          + $ {buzonAnalyticsData.totalAmountUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                        </span>
                      )}
                    </div>
                    <span className="analytics-kpi-sub">
                      {buzonAnalyticsData.totalCount} comprobantes ({buzonAnalyticsData.byProvider.length} proveedores registrados)
                      {buzonAnalyticsData.notasCreditoCount > 0 && ` · neto de ${buzonAnalyticsData.notasCreditoCount} ${buzonAnalyticsData.notasCreditoCount === 1 ? 'nota de crédito' : 'notas de crédito'} (- S/ ${buzonAnalyticsData.notasCreditoPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`}
                    </span>
                  </div>

                  <div className="analytics-kpi-card success">
                    <div className="kpi-header">
                      <span className="kpi-icon" style={{ color: '#059669', background: '#ecfdf5' }}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="20 6 9 17 4 12"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Total Pagado / Liquidado</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
                      <span className="analytics-kpi-value" style={{ color: '#047857', fontSize: '1.6rem' }}>
                        S/ {buzonAnalyticsData.pagadasAmountPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                      {buzonAnalyticsData.pagadasAmountUSD > 0 && (
                        <span style={{ fontSize: '0.92rem', fontWeight: 700, color: '#047857' }}>
                          + $ {buzonAnalyticsData.pagadasAmountUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                        </span>
                      )}
                    </div>
                    <span className="analytics-kpi-sub">
                      {buzonAnalyticsData.pagadasCount} facturas canceladas ({buzonAnalyticsData.totalCount > 0 ? Math.round((buzonAnalyticsData.pagadasCount / buzonAnalyticsData.totalCount) * 100) : 0}% efectividad)
                    </span>
                  </div>

                  <div className="analytics-kpi-card warning">
                    <div className="kpi-header">
                      <span className="kpi-icon" style={{ color: '#d97706', background: '#fffbeb' }}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Cuentas por Pagar (Pendientes)</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
                      <span className="analytics-kpi-value" style={{ color: buzonAnalyticsData.vencidasCount > 0 ? '#b91c1c' : '#b45309', fontSize: '1.6rem' }}>
                        S/ {buzonAnalyticsData.pendientesAmountPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                      {buzonAnalyticsData.pendientesAmountUSD > 0 && (
                        <span style={{ fontSize: '0.92rem', fontWeight: 700, color: buzonAnalyticsData.vencidasCount > 0 ? '#b91c1c' : '#b45309' }}>
                          + $ {buzonAnalyticsData.pendientesAmountUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                        </span>
                      )}
                    </div>
                    <span className="analytics-kpi-sub">
                      {buzonAnalyticsData.pendientesCount} por pagar ({buzonAnalyticsData.vencidasCount > 0 ? `${buzonAnalyticsData.vencidasCount} facturas vencidas` : 'todas al día'})
                    </span>
                  </div>

                  <div className="analytics-kpi-card purple">
                    <div className="kpi-header">
                      <span className="kpi-icon" style={{ color: '#7c3aed', background: '#f5f3ff' }}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>
                        </svg>
                      </span>
                      <span className="analytics-kpi-label">Detracciones SPOT (Banco Nación)</span>
                    </div>
                    <span className="analytics-kpi-value" style={{ color: '#6d28d9', fontSize: '1.6rem' }}>
                      S/ {buzonAnalyticsData.totalDetraccionPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                    <span className="analytics-kpi-sub">
                      {buzonAnalyticsData.spotCount} comprobantes con SPOT (Neto prov: S/ {buzonAnalyticsData.totalNetoPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})
                    </span>
                  </div>
                </section>

                {/* 2. Concentración de Facturación por Proveedor */}
                <div className="analytics-section-card full-width">
                  <div className="analytics-section-header">
                    <div>
                      <h3 className="analytics-section-title">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                          <circle cx="8.5" cy="7" r="4"/>
                          <polyline points="17 11 19 13 23 9"/>
                        </svg>
                        Concentración de Facturación por Proveedor
                      </h3>
                    </div>
                    <span className="analytics-section-badge">{buzonAnalyticsData.byProvider.length} Proveedores</span>
                  </div>

                  <div className="ranking-table-wrapper" style={{ overflowX: 'auto' }}>
                    <input
                      type="file"
                      ref={logoFileInputRef}
                      style={{ display: 'none' }}
                      accept="image/png,image/jpeg,image/webp,image/svg+xml,image/gif"
                      onChange={handleLogoFileChange}
                    />
                    {sortedBuzonProviders.length === 0 ? (
                      <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', padding: '1.5rem', textAlign: 'center' }}>
                        No hay proveedores para mostrar con los filtros seleccionados.
                      </p>
                    ) : (
                      <table className="ranking-table" style={{ width: '100%' }}>
                        <thead>
                          <tr>
                            <th style={{ width: '48px', textAlign: 'center', whiteSpace: 'nowrap' }}>#</th>
                            <th
                              style={{ cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none' }}
                              onClick={() => handleBuzonSort('nombre')}
                              title="Ordenar por Razón Social"
                            >
                              Proveedor / Razón Social {renderBuzonSortArrow('nombre')}
                            </th>
                            <th style={{ whiteSpace: 'nowrap', minWidth: '130px' }}>
                              Empresas
                            </th>
                            <th
                              style={{ textAlign: 'center', cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none', width: '85px' }}
                              onClick={() => handleBuzonSort('facturas')}
                              title="Ordenar por cantidad de facturas"
                            >
                              Facturas {renderBuzonSortArrow('facturas')}
                            </th>
                            <th
                              style={{ textAlign: 'right', cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none', minWidth: '135px' }}
                              onClick={() => handleBuzonSort('total')}
                              title="Ordenar por monto total facturado"
                            >
                              Total Facturado {renderBuzonSortArrow('total')}
                            </th>
                            <th
                              style={{ textAlign: 'right', cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none', minWidth: '120px' }}
                              onClick={() => handleBuzonSort('spot')}
                              title="Ordenar por detracción SPOT"
                            >
                              Detracción SPOT {renderBuzonSortArrow('spot')}
                            </th>
                            <th
                              style={{ textAlign: 'right', cursor: 'pointer', whiteSpace: 'nowrap', userSelect: 'none', minWidth: '135px' }}
                              onClick={() => handleBuzonSort('neto')}
                              title="Ordenar por neto a pagar"
                            >
                              Neto Proveedor {renderBuzonSortArrow('neto')}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {sortedBuzonProviders.map((p, idx) => {
                            const logoRecord = providerLogos[p.key];
                            const logoUrl = logoRecord?.logo_url || (typeof logoRecord === 'string' ? logoRecord : null);
                            const hasLogo = Boolean(logoUrl);
                            const initials = getProviderInitials(p.nombre);
                            const avatarColor = getProviderAvatarColor(p.nombre);
                            const isLoadingThisLogo = loadingLogoKey === p.key;

                            return (
                              <tr key={p.key}>
                                <td style={{ textAlign: 'center', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                                  <span className={`ranking-badge ${idx === 0 && buzonProviderSortKey === 'total' && buzonProviderSortDir === 'desc' ? 'rank-1' : idx === 1 && buzonProviderSortKey === 'total' && buzonProviderSortDir === 'desc' ? 'rank-2' : idx === 2 && buzonProviderSortKey === 'total' && buzonProviderSortDir === 'desc' ? 'rank-3' : ''}`}>
                                    {idx + 1}
                                  </span>
                                </td>
                                <td style={{ verticalAlign: 'middle' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                                    {/* Bandeja de Logo con lápiz */}
                                    <div
                                      className="provider-logo-tray"
                                      title={hasLogo ? `${p.nombre} (Logo guardado en Supabase)` : `${p.nombre} (Sin logo cargado)`}
                                    >
                                      <div
                                        className="provider-avatar-box"
                                        style={{
                                          background: hasLogo ? '#ffffff' : avatarColor.bg,
                                          border: `1.5px solid ${hasLogo ? '#e2e8f0' : avatarColor.border}`,
                                          boxShadow: '0 1px 2px rgba(0,0,0,0.04)'
                                        }}
                                      >
                                        {isLoadingThisLogo ? (
                                          <div className="provider-logo-spinner" aria-label="Procesando logo..." />
                                        ) : hasLogo ? (
                                          <img
                                            src={logoUrl}
                                            alt={`Logo de ${p.nombre}`}
                                            loading="lazy"
                                          />
                                        ) : (
                                          <span
                                            style={{
                                              fontSize: '0.82rem',
                                              fontWeight: 700,
                                              color: avatarColor.text,
                                              letterSpacing: '0.5px'
                                            }}
                                          >
                                            {initials}
                                          </span>
                                        )}
                                      </div>

                                      {/* Botoncito de lápiz en la esquina */}
                                      <button
                                        type="button"
                                        className="provider-logo-pencil-btn"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          if (hasLogo) {
                                            setLogoMenuOpenKey(prev => prev === p.key ? null : p.key);
                                          } else {
                                            handleTriggerUpload(p);
                                          }
                                        }}
                                        title={hasLogo ? 'Modificar o eliminar logo' : 'Cargar logo del proveedor'}
                                        aria-label={`Gestionar logo de ${p.nombre}`}
                                        aria-expanded={logoMenuOpenKey === p.key}
                                        disabled={isLoadingThisLogo}
                                      >
                                        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                          <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
                                        </svg>
                                      </button>

                                      {/* Menú flotante al hacer clic en el lápiz cuando ya tiene logo */}
                                      {logoMenuOpenKey === p.key && (
                                        <div
                                          ref={logoMenuRef}
                                          className="provider-logo-menu"
                                          role="menu"
                                          onClick={(e) => e.stopPropagation()}
                                        >
                                          <button
                                            type="button"
                                            className="provider-logo-menu-item"
                                            onClick={() => handleTriggerUpload(p)}
                                          >
                                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                              <polyline points="17 8 12 3 7 8" />
                                              <line x1="12" y1="3" x2="12" y2="15" />
                                            </svg>
                                            Cambiar logo
                                          </button>
                                          <button
                                            type="button"
                                            className="provider-logo-menu-item danger"
                                            onClick={() => handleDeleteLogo(p)}
                                          >
                                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                              <polyline points="3 6 5 6 21 6" />
                                              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                                            </svg>
                                            Eliminar logo
                                          </button>
                                        </div>
                                      )}
                                    </div>

                                    {/* Nombre del proveedor y RUC */}
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
                                      <div style={{ fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3 }}>{p.nombre}</div>
                                      {p.ruc && (
                                        <span style={{ fontSize: '0.72rem', color: '#64748b', fontFamily: 'monospace' }}>
                                          RUC: {p.ruc}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </td>
                              <td style={{ verticalAlign: 'middle' }}>
                                <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap', alignItems: 'center' }}>
                                  {p.empresasList.map((emp) => (
                                    <span
                                      key={emp}
                                      style={{
                                        fontSize: '0.7rem',
                                        padding: '2px 6px',
                                        borderRadius: '4px',
                                        fontWeight: 600,
                                        whiteSpace: 'nowrap',
                                        background: emp === 'BLISSCORP' ? '#eff6ff' : emp === 'BLISSFARMA' ? '#f0fdf4' : '#faf5ff',
                                        color: emp === 'BLISSCORP' ? '#1d4ed8' : emp === 'BLISSFARMA' ? '#15803d' : '#7e22ce',
                                        border: `1px solid ${emp === 'BLISSCORP' ? '#bfdbfe' : emp === 'BLISSFARMA' ? '#bbf7d0' : '#e9d5ff'}`
                                      }}
                                    >
                                      {emp}
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td style={{ textAlign: 'center', fontWeight: 600, verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                                {p.facturasCount}
                              </td>
                              <td style={{ textAlign: 'right', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '1px' }}>
                                  {p.totalPEN > 0 && (
                                    <span style={{ fontWeight: 700, color: 'var(--accent-color)', whiteSpace: 'nowrap' }}>
                                      S/ {p.totalPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                  )}
                                  {p.totalUSD > 0 && (
                                    <span style={{ fontWeight: 700, color: '#0284c7', fontSize: p.totalPEN > 0 ? '0.78rem' : '0.88rem', whiteSpace: 'nowrap' }}>
                                      $ {p.totalUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                                    </span>
                                  )}
                                  {p.totalPEN === 0 && p.totalUSD === 0 && <span style={{ color: '#cbd5e1' }}>—</span>}
                                </div>
                              </td>
                              <td style={{ textAlign: 'right', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                                {p.detraccionPEN > 0 ? (
                                  <span style={{ fontWeight: 600, color: '#7c3aed', whiteSpace: 'nowrap' }}>
                                    S/ {p.detraccionPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                  </span>
                                ) : (
                                  <span style={{ color: '#cbd5e1' }}>—</span>
                                )}
                              </td>
                              <td style={{ textAlign: 'right', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '1px' }}>
                                  {p.netoPEN > 0 && (
                                    <span style={{ fontWeight: 600, color: '#334155', whiteSpace: 'nowrap' }}>
                                      S/ {p.netoPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                  )}
                                  {p.netoUSD > 0 && (
                                    <span style={{ fontWeight: 600, color: '#0284c7', fontSize: p.netoPEN > 0 ? '0.78rem' : '0.88rem', whiteSpace: 'nowrap' }}>
                                      $ {p.netoUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD
                                    </span>
                                  )}
                                  {p.netoPEN === 0 && p.netoUSD === 0 && <span style={{ color: '#cbd5e1' }}>—</span>}
                                </div>
                              </td>
                            </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>

                {/* 3. Evolución Mensual de Facturación */}
                <div className="analytics-section-card full-width">
                  <div className="analytics-section-header">
                    <h3 className="analytics-section-title">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="20" x2="18" y2="10"/>
                        <line x1="12" y1="20" x2="12" y2="4"/>
                        <line x1="6" y1="20" x2="6" y2="14"/>
                      </svg>
                      Evolución Mensual de Facturación Proveedores
                    </h3>
                    <span className="analytics-section-badge">{buzonAnalyticsData.byMonth.length} Períodos</span>
                  </div>

                  <div className="monthly-chart-and-table-grid">
                    {/* Gráfico SVG de Barras */}
                    <div className="monthly-bar-chart-card">
                      <span className="chart-header-subtitle">Tendencia Mensual Acumulada (S/ equiv.)</span>
                      
                      {buzonAnalyticsData.byMonth.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No hay registros de fecha para generar el gráfico.</p>
                      ) : (() => {
                        const amounts = buzonAnalyticsData.byMonth.map(m => m.totalPEN + (m.totalUSD * 3.75));
                        const rawMax = Math.max(...amounts, 100);
                        const maxVal = Math.ceil(rawMax / 1000) * 1000 || 1000;
                        const ticks = [maxVal, maxVal * 0.75, maxVal * 0.5, maxVal * 0.25, 0];
                        const N = buzonAnalyticsData.byMonth.length;
                        const plotWidth = Math.max(430, N * 40); // 40 por mes como mínimo para que las etiquetas no se solapen
                        const plotHeight = 170;
                        const marginLeft = 75;
                        const marginTop = 20;

                        return (
                          <div className="svg-chart-wrapper">
                            <svg viewBox={`0 0 ${marginLeft + plotWidth + 15} 226`} preserveAspectRatio="xMidYMid meet">
                              <defs>
                                <linearGradient id="buzonBarGradient" x1="0" y1="0" x2="0" y2="1">
                                  <stop offset="0%" stopColor="#2563eb" />
                                  <stop offset="100%" stopColor="#93c5fd" />
                                </linearGradient>
                              </defs>

                              {ticks.map((t, idx) => {
                                const fraction = 1 - (t / maxVal);
                                const lineY = marginTop + fraction * plotHeight;
                                return (
                                  <g key={idx}>
                                    <line
                                      x1={marginLeft}
                                      y1={lineY}
                                      x2={marginLeft + plotWidth}
                                      y2={lineY}
                                      stroke="#e2e8f0"
                                      strokeDasharray="3 3"
                                    />
                                    <text
                                      x={marginLeft - 8}
                                      y={lineY + 4}
                                      textAnchor="end"
                                      fontSize="10"
                                      fontWeight="600"
                                      fill="#64748b"
                                    >
                                      S/ {t >= 1000 ? `${(t / 1000).toFixed(1)}k` : t.toFixed(0)}
                                    </text>
                                  </g>
                                );
                              })}

                              {buzonAnalyticsData.byMonth.map((m, i) => {
                                const mTotalEquiv = m.totalPEN + (m.totalUSD * 3.75);
                                const slotWidth = plotWidth / N;
                                const barWidth = Math.min(slotWidth * 0.48, 38);
                                const centerX = marginLeft + (i + 0.5) * slotWidth;
                                const barX = centerX - barWidth / 2;
                                const barHeight = (mTotalEquiv / maxVal) * plotHeight;
                                const barY = marginTop + plotHeight - barHeight;

                                const labelParts = m.label.split(' ');
                                const [monthLabel, yearLabel] = labelParts.length === 2 ? [labelParts[0].substring(0, 3), labelParts[1]] : [m.label, ''];

                                return (
                                  <g key={m.key}>
                                    <rect
                                      x={barX}
                                      y={barY}
                                      width={barWidth}
                                      height={Math.max(barHeight, 3)}
                                      rx="4"
                                      ry="4"
                                      fill="url(#buzonBarGradient)"
                                      className="chart-bar-rect"
                                    >
                                      <title>{`${m.label}: S/ ${m.totalPEN.toLocaleString('es-PE', { minimumFractionDigits: 2 })}${m.totalUSD > 0 ? ` + $ ${m.totalUSD.toLocaleString('es-PE', { minimumFractionDigits: 2 })}` : ''} (${m.count} facturas)`}</title>
                                    </rect>

                                    {mTotalEquiv > 0 && (
                                      <text
                                        x={centerX}
                                        y={barY - 5}
                                        textAnchor="middle"
                                        fontSize="9"
                                        fontWeight="700"
                                        fill="#1e40af"
                                      >
                                        S/ {mTotalEquiv >= 1000 ? `${(mTotalEquiv / 1000).toFixed(1)}k` : mTotalEquiv.toFixed(0)}
                                      </text>
                                    )}

                                    <text
                                      x={centerX}
                                      y="207"
                                      textAnchor="middle"
                                      fontSize="10"
                                      fontWeight="600"
                                      fill="#475569"
                                    >
                                      <tspan x={centerX}>{monthLabel}</tspan>
                                      <tspan x={centerX} dy="12" fontSize="9" fill="#64748b">{yearLabel}</tspan>
                                    </text>
                                  </g>
                                );
                              })}
                            </svg>
                          </div>
                        );
                      })()}
                    </div>

                    {/* Tabla de Matriz Mensual */}
                    <div className="ranking-table-wrapper">
                      {buzonAnalyticsData.byMonth.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No hay registros disponibles.</p>
                      ) : (
                        <table className="monthly-matrix-table">
                          <thead>
                            <tr>
                              <th>Mes / Período</th>
                              <th>Facturas</th>
                              <th>Total S/</th>
                              <th>Total USD $</th>
                              <th>SPOT (S/)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {buzonAnalyticsData.byMonth.map((m) => (
                              <tr key={m.key}>
                                <td style={{ fontWeight: '600', color: 'var(--text-primary)' }}>{m.label}</td>
                                <td>{m.count} facturas</td>
                                <td style={{ fontWeight: '700', color: '#0369a1' }}>
                                  S/ {m.totalPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                </td>
                                <td style={{ fontWeight: '600', color: m.totalUSD > 0 ? '#0284c7' : '#94a3b8' }}>
                                  {m.totalUSD > 0 ? `$ ${m.totalUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—'}
                                </td>
                                <td style={{ fontWeight: '600', color: m.detraccionPEN > 0 ? '#7c3aed' : '#94a3b8' }}>
                                  {m.detraccionPEN > 0 ? `S/ ${m.detraccionPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                </div>

                {/* 3. Grid 2 Columnas: Facturación por Empresa Receptora + Semáforo de Vencimiento */}
                <div className="analytics-grid-two-columns">
                  {/* Empresa Receptora */}
                  <div className="analytics-section-card">
                    <div className="analytics-section-header">
                      <h3 className="analytics-section-title">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M3 21h18M3 7v14M21 7v14M6 11h3M6 15h3M15 11h3M15 15h3M9 3h6v4H9z"/>
                        </svg>
                        Facturación por Empresa Receptora
                      </h3>
                      <span className="analytics-section-badge">{buzonAnalyticsData.byEmpresa.length} Empresas</span>
                    </div>
                    <div className="bar-distribution-list">
                      {buzonAnalyticsData.byEmpresa.length === 0 ? (
                        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>No hay registros para mostrar.</p>
                      ) : (
                        buzonAnalyticsData.byEmpresa.map((item) => {
                          const empUpper = item.empresa.toUpperCase();
                          const empClass = empUpper.includes('CORP') ? 'area-visita' :
                                           empUpper.includes('FARMA') ? 'area-ti' : 'area-gerencia';
                          return (
                            <div key={item.empresa} className="bar-distribution-item">
                              <div className="bar-distribution-info">
                                <span className="bar-distribution-name">
                                  <strong>{item.empresa}</strong>
                                  <span style={{ fontSize: '0.75rem', color: '#64748b' }}>({item.count} facturas)</span>
                                </span>
                                <span className="bar-distribution-metrics">
                                  S/ {item.totalPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                  {item.totalUSD > 0 && (
                                    <span style={{ fontSize: '0.78rem', color: '#0369a1', marginLeft: '0.35rem' }}>
                                      + ${item.totalUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </span>
                                  )}
                                  <span style={{ fontSize: '0.75rem', color: '#94a3b8', marginLeft: '0.4rem', fontWeight: 500 }}>
                                    ({item.percentage.toFixed(1)}%)
                                  </span>
                                </span>
                              </div>
                              <div className="progress-track">
                                <div className={`progress-fill ${empClass}`} style={{ width: `${Math.min(item.percentage, 100)}%` }}></div>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>

                  {/* Semáforo de Vencimiento y Pagos */}
                  <div className="analytics-section-card">
                    <div className="analytics-section-header">
                      <h3 className="analytics-section-title">
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                        </svg>
                        Semáforo de Vencimiento & Cartera
                      </h3>
                      <span className="analytics-section-badge">Estado de Pagos</span>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '0.75rem' }}>
                      <div style={{ background: '#ecfdf5', border: '1px solid #a7f3d0', borderRadius: '8px', padding: '0.75rem' }}>
                        <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#047857', textTransform: 'uppercase' }}>Pagadas / Desembolsadas</div>
                        <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#065f46', marginTop: '0.2rem' }}>{buzonAnalyticsData.pagadasCount}</div>
                        <div style={{ fontSize: '0.75rem', color: '#047857', marginTop: '0.1rem' }}>
                          S/ {buzonAnalyticsData.pagadasAmountPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                      </div>

                      <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '8px', padding: '0.75rem' }}>
                        <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#16a34a', textTransform: 'uppercase' }}>Al Día (Vigentes)</div>
                        <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#15803d', marginTop: '0.2rem' }}>{buzonAnalyticsData.alDiaCount}</div>
                        <div style={{ fontSize: '0.75rem', color: '#16a34a', marginTop: '0.1rem' }}>Pendientes sin vencer</div>
                      </div>

                      <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: '8px', padding: '0.75rem' }}>
                        <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#d97706', textTransform: 'uppercase' }}>Por Vencer (&le; 5 días)</div>
                        <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#b45309', marginTop: '0.2rem' }}>{buzonAnalyticsData.porVencerCount}</div>
                        <div style={{ fontSize: '0.75rem', color: '#d97706', marginTop: '0.1rem' }}>
                          S/ {buzonAnalyticsData.porVencerAmountPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                      </div>

                      <div style={{ background: '#fef2f2', border: '1px solid #fca5a5', borderRadius: '8px', padding: '0.75rem' }}>
                        <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#dc2626', textTransform: 'uppercase' }}>Vencidas (En Mora)</div>
                        <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#991b1b', marginTop: '0.2rem' }}>{buzonAnalyticsData.vencidasCount}</div>
                        <div style={{ fontSize: '0.75rem', color: '#dc2626', marginTop: '0.1rem' }}>
                          S/ {buzonAnalyticsData.vencidasAmountPEN.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </div>
                      </div>
                    </div>

                    <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: '0.75rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.85rem' }}>
                      <span style={{ color: 'var(--text-secondary)' }}>Condición de Pago:</span>
                      <div style={{ display: 'flex', gap: '0.6rem' }}>
                        <span style={{ background: '#f1f5f9', color: '#334155', padding: '0.2rem 0.5rem', borderRadius: '4px', fontWeight: 600 }}>
                          Contado: {buzonAnalyticsData.countContado}
                        </span>
                        <span style={{ background: '#e0e7ff', color: '#3730a3', padding: '0.2rem 0.5rem', borderRadius: '4px', fontWeight: 600 }}>
                          Crédito: {buzonAnalyticsData.countCredito}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : activeModule === 'buzon' && buzonSubTab === 'notas' ? (
              (() => {
                const fmt = (n) => (n || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                const montoKpi = (b) => (
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.45rem', flexWrap: 'wrap' }}>
                    <span className="kpi-value" style={{ margin: 0, color: b.count > 0 ? '#7c3aed' : undefined }}>- S/ {fmt(b.pen)}</span>
                    {b.usd > 0 && <span style={{ fontSize: '1.05rem', fontWeight: '700', color: '#7c3aed' }}>- $ {fmt(b.usd)}</span>}
                  </div>
                );
                const ESTADO_NETEO = {
                  total: { label: 'Neteo total', color: '#7c3aed', bg: '#f5f3ff', border: '#c4b5fd', hint: 'La nota cubre todo el monto de la factura: ya no es una cuenta por pagar' },
                  parcial: { label: 'Neteo parcial', color: '#b45309', bg: '#fffbeb', border: '#fde68a', hint: 'La nota cubre solo una parte de la factura: queda un saldo por pagar' },
                  correccion: { label: 'Corrección sin monto', color: '#0369a1', bg: '#f0f9ff', border: '#bae6fd', hint: 'La nota solo corrige la descripción o datos de la factura: no resta monto y la factura sigue por pagar' },
                  sin_factura: { label: 'Sin factura emparejada', color: '#b91c1c', bg: '#fef2f2', border: '#fecaca', hint: 'No se encontró la factura que rectifica esta nota: conviene revisarla' }
                };
                const nStats = creditNoteStats;
                return (
                  <>
                    <section className="kpis-grid">
                      <div className="kpi-card">
                        <div className="kpi-header"><span className="kpi-label">Total Notas de Crédito</span></div>
                        {montoKpi(nStats.total)}
                        <span className="kpi-sub">{nStats.total.count} {nStats.total.count === 1 ? 'nota registrada' : 'notas registradas'}</span>
                      </div>
                      <div className="kpi-card approved">
                        <div className="kpi-header"><span className="kpi-label">Neteo total</span></div>
                        <span className="kpi-value">{nStats.completo.count}</span>
                        <span className="kpi-sub">S/ {fmt(nStats.completo.pen)}{nStats.completo.usd > 0 ? ` | $ ${fmt(nStats.completo.usd)}` : ''} · facturas canceladas</span>
                      </div>
                      <div className="kpi-card pending">
                        <div className="kpi-header"><span className="kpi-label">Neteo parcial</span></div>
                        <span className="kpi-value">{nStats.parcial.count}</span>
                        <span className="kpi-sub">S/ {fmt(nStats.parcial.pen)}{nStats.parcial.usd > 0 ? ` | $ ${fmt(nStats.parcial.usd)}` : ''} · queda saldo por pagar</span>
                      </div>
                      <div className="kpi-card">
                        <div className="kpi-header"><span className="kpi-label">Sin factura emparejada</span></div>
                        <span className="kpi-value" style={{ color: nStats.sinFactura.count > 0 ? '#b91c1c' : undefined }}>{nStats.sinFactura.count}</span>
                        <span className="kpi-sub">{nStats.sinFactura.count > 0 ? `S/ ${fmt(nStats.sinFactura.pen)}${nStats.sinFactura.usd > 0 ? ` | $ ${fmt(nStats.sinFactura.usd)}` : ''} · requieren revisión` : 'Todas las notas tienen su factura'}</span>
                      </div>
                    </section>

                    <section className="controls-panel">
                      <div className="search-filter-row">
                        <div className="search-wrapper">
                          <span className="search-icon"></span>
                          <input
                            type="text"
                            placeholder="Buscar por proveedor, RUC, nota de crédito o factura rectificada..."
                            className="search-input"
                            value={searchTerm}
                            onChange={(e) => setSearchTerm(e.target.value)}
                          />
                        </div>
                        <div className="calendar-popover-container" ref={calendarRef}>
                          <button
                            type="button"
                            className={`calendar-trigger-btn ${filterStartDate ? 'active-filter' : ''}`}
                            onClick={() => setShowCalendarPopover(prev => !prev)}
                            title="Filtrar por rango de fecha de la nota"
                          >
                            {filterStartDate ? `${formatDisplayDate(filterStartDate)} - ${filterEndDate ? formatDisplayDate(filterEndDate) : '...'}` : 'Filtrar por fecha'}
                            {filterStartDate && (
                              <span
                                className="clear-date-btn"
                                onClick={(e) => { e.stopPropagation(); setFilterStartDate(null); setFilterEndDate(null); }}
                                title="Limpiar filtro de fecha"
                              >
                                ✕
                              </span>
                            )}
                          </button>
                          {showCalendarPopover && renderCalendarPopover()}
                        </div>
                        <div className="action-group">
                          <button
                            type="button"
                            className="btn btn-success"
                            onClick={handleExportCreditNotes}
                            disabled={filteredCreditNotes.length === 0 || isExporting}
                            title="Exportar las notas de crédito a Excel"
                          >
                            {isExporting ? `${exportStatus}` : 'Exportar Excel'}
                          </button>
                          <button className="btn btn-primary" onClick={fetchExpenses} title="Refrescar datos" disabled={isExporting}>
                            Sincronizar
                          </button>
                        </div>
                      </div>
                    </section>

                    <section className="table-card">
                      {loading ? (
                        <div className="loading-wrapper">
                          <div className="spinner"></div>
                          <p>Obteniendo registros en tiempo real desde Microsoft Dataverse...</p>
                        </div>
                      ) : (
                        <div className="table-responsive">
                          <table className="gastos-table">
                            <thead>
                              <tr>
                                <th><div className="header-with-filter"><span className="header-label">Emisión NC</span></div></th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Empresa</span>
                                    <select className="header-select-filter" value={empresaFilter} onChange={(e) => setEmpresaFilter(e.target.value)}>
                                      <option value="">(Todos)</option>
                                      {empresasList.map(emp => (<option key={emp} value={emp}>{emp}</option>))}
                                    </select>
                                  </div>
                                </th>
                                <th><div className="header-with-filter"><span className="header-label">Proveedor / RUC</span></div></th>
                                <th><div className="header-with-filter"><span className="header-label">Nota de Crédito</span></div></th>
                                <th><div className="header-with-filter"><span className="header-label">Factura que rectifica</span></div></th>
                                <th><div className="header-with-filter"><span className="header-label">Monto NC</span></div></th>
                                <th><div className="header-with-filter"><span className="header-label">Monto Factura</span></div></th>
                                <th><div className="header-with-filter"><span className="header-label">Saldo Factura</span></div></th>
                                <th><div className="header-with-filter"><span className="header-label">Estado del Neteo</span></div></th>
                              </tr>
                            </thead>
                            <tbody>
                              {filteredCreditNotes.length === 0 ? (
                                <tr>
                                  <td colSpan={9} style={{ padding: '4rem 2rem', textAlign: 'center', color: 'var(--text-secondary)' }}>
                                    <p style={{ fontWeight: '500' }}>
                                      {creditNoteRows.length === 0 ? 'Aún no hay notas de crédito registradas en el buzón.' : 'No se encontraron notas de crédito con los filtros seleccionados.'}
                                    </p>
                                  </td>
                                </tr>
                              ) : (
                                filteredCreditNotes.map(row => {
                                  const { nc, target, moneda, ncMonto, facMonto, saldo, estado, ref } = row;
                                  const sym = moneda === 'USD' ? '$' : 'S/';
                                  const est = ESTADO_NETEO[estado];
                                  return (
                                    <tr key={nc.cr168_reportedegastosid} style={{ cursor: 'pointer' }} onClick={() => setActiveExpense({ ...nc })}>
                                      <td>{formatDisplayDate(nc.cr168_fechadelgasto) || '—'}</td>
                                      <td style={{ color: 'var(--text-secondary)' }}>{nc.cr168_empresa || 'Sin Empresa'}</td>
                                      <td>
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
                                          <span className="cell-ellipsis" title={nc.cr168_nombredelcomercio || 'Proveedor'} style={{ fontWeight: '600', color: 'var(--text-primary)' }}>{nc.cr168_nombredelcomercio || 'Proveedor'}</span>
                                          {nc.cr168_rucdelcomercio && <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>RUC: {nc.cr168_rucdelcomercio}</span>}
                                        </div>
                                      </td>
                                      <td>
                                        <code style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', padding: '0.2rem 0.4rem', borderRadius: '4px', color: '#334155', fontWeight: '600', fontSize: '0.8rem' }}>
                                          {nc.cr168_numerodecomprobante || 'S/N'}
                                        </code>
                                      </td>
                                      <td>
                                        {target ? (
                                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem', alignItems: 'flex-start' }}>
                                            <button
                                              type="button"
                                              title="Abrir la factura rectificada"
                                              onClick={(e) => { e.stopPropagation(); setActiveExpense({ ...target }); }}
                                              style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', padding: '0.2rem 0.4rem', borderRadius: '4px', color: '#334155', fontWeight: '600', fontSize: '0.8rem', cursor: 'pointer', fontFamily: 'monospace' }}
                                            >
                                              {target.cr168_numerodecomprobante || 'S/N'}
                                            </button>
                                            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>{formatDisplayDate(target.cr168_fechadelgasto) || ''}</span>
                                          </div>
                                        ) : (
                                          <span style={{ color: 'var(--text-tertiary, #94a3b8)', fontSize: '0.8rem' }}>{ref ? `Ref: ${ref} (no encontrada)` : 'Sin referencia'}</span>
                                        )}
                                      </td>
                                      <td style={{ fontWeight: '700', color: '#7c3aed' }}>− {sym} {fmt(ncMonto)}</td>
                                      <td>{facMonto != null ? `${sym} ${fmt(facMonto)}` : '—'}</td>
                                      <td style={{ fontWeight: '600' }}>{saldo != null ? `${sym} ${fmt(saldo)}` : '—'}</td>
                                      <td>
                                        <span
                                          title={est.hint}
                                          style={{ display: 'inline-block', fontSize: '0.75rem', fontWeight: '600', padding: '0.15rem 0.55rem', borderRadius: '9999px', whiteSpace: 'nowrap', backgroundColor: est.bg, color: est.color, border: `1px solid ${est.border}` }}
                                        >
                                          {est.label}
                                        </span>
                                      </td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </section>
                  </>
                );
              })()
            ) : (
              <>
                {/* KPI Cards */}
                <section className="kpis-grid">
                  <div
                    className="kpi-card"
                    title={isBuzonView
                      ? `Neto a proveedor (después de detracción): S/ ${(stats.totalNetoPEN || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${stats.totalAmountUSD > 0 ? ` | $ ${(stats.totalNetoUSD || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ''}\nSPOT (detracciones): S/ ${(stats.totalDetracciones || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                      : undefined}
                  >
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
                        </svg>
                      </span>
                      <span className="kpi-label">{isBuzonView ? 'Total Facturas Buzón' : isEnviosView ? 'Monto Total en Envíos' : 'Monto Total Registrado'}</span>
                    </div>
                    {isBuzonView ? (
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', flexWrap: 'wrap' }}>
                        <span className="kpi-value" style={{ margin: 0, whiteSpace: 'nowrap' }}>
                          S/ {(stats.totalAmountPEN || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                        {stats.totalAmountUSD > 0 && (
                          <span style={{ fontSize: '0.95rem', fontWeight: '600', color: 'var(--text-secondary)' }}>
                            US$ {(stats.totalAmountUSD || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="kpi-value">S/ {stats.totalAmount.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                    )}
                    {isBuzonView && stats.notasCreditoCount > 0 ? (
                      <span className="kpi-sub" style={{ color: '#7c3aed', fontWeight: 600 }}>
                        {`Tras NC: S/ ${(stats.totalTrasNcPEN || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${stats.totalAmountUSD > 0 ? ` | $ ${(stats.totalTrasNcUSD || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : ''}`}
                      </span>
                    ) : (
                      <span className="kpi-sub">
                        {isBuzonView
                          ? `${stats.totalCount - stats.notasCreditoCount} facturas`
                          : isEnviosView
                            ? `Total de ${stats.totalCount} ${stats.totalCount === 1 ? 'envío' : 'envíos'}`
                            : `Total de ${stats.totalCount} comprobantes`}
                      </span>
                    )}
                  </div>
                  {isBuzonView && (
                    <div className="kpi-card">
                      <div className="kpi-header">
                        <span className="kpi-icon">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>
                          </svg>
                        </span>
                        <span className="kpi-label">Notas de Crédito</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '0.6rem', flexWrap: 'wrap' }}>
                        <span className="kpi-value" style={{ margin: 0, whiteSpace: 'nowrap', color: stats.notasCreditoCount > 0 ? '#7c3aed' : undefined }}>
                          - S/ {(stats.notasCreditoPEN || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </span>
                        {stats.notasCreditoUSD > 0 && (
                          <span style={{ fontSize: '0.95rem', fontWeight: '600', color: '#7c3aed' }}>
                            - US$ {stats.notasCreditoUSD.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        )}
                      </div>
                      <span className="kpi-sub">
                        {stats.notasCreditoCount} {stats.notasCreditoCount === 1 ? 'nota' : 'notas'}
                        {stats.notasCreditoCount > 0 && (
                          <>
                            {' · '}
                            <button
                              type="button"
                              onClick={() => { setBuzonSubTab('notas'); setSelectedIds([]); }}
                              title="Ver las notas de crédito y las facturas que netean"
                              style={{ background: 'none', border: 'none', padding: 0, color: '#7c3aed', fontSize: 'inherit', fontWeight: 600, cursor: 'pointer' }}
                            >
                              Ver detalle →
                            </button>
                          </>
                        )}
                      </span>
                    </div>
                  )}
                  <div className="kpi-card approved">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="20 6 9 17 4 12"/>
                        </svg>
                      </span>
                      <span className="kpi-label">{isBuzonView ? 'Facturas Aprobadas' : isEnviosView ? 'Envíos Aprobados' : 'Gastos Aprobados'}</span>
                    </div>
                    <span className="kpi-value">{stats.approvedCount}</span>
                    <span className="kpi-sub">{stats.pendingApprovalCount} pendientes de aprobación</span>
                  </div>
                  <div className="kpi-card reimbursed">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>
                        </svg>
                      </span>
                      <span className="kpi-label">{isBuzonView ? 'Facturas Desembolsadas' : isEnviosView ? 'Envíos Reembolsados' : 'Gastos Desembolsados'}</span>
                    </div>
                    <span className="kpi-value">{stats.disbursedCount}</span>
                    <span className="kpi-sub">Con voucher de pago cargado</span>
                  </div>
                  <div className="kpi-card pending">
                    <div className="kpi-header">
                      <span className="kpi-icon">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                        </svg>
                      </span>
                      <span className="kpi-label">{isBuzonView ? 'Facturas Pendientes' : isEnviosView ? 'Pendientes de Reembolso' : 'Pendientes de Desembolso'}</span>
                    </div>
                    <span className="kpi-value">{stats.pendingDisbursementCount}</span>
                    <span className="kpi-sub">
                      {isEnviosView
                        ? `S/ ${stats.pendingDisbursementAmount.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} por reembolsar`
                        : 'Esperando comprobante de pago'}
                    </span>
                  </div>
                </section>

                {/* Banner de Suma de Filas Seleccionadas */}
                {selectedIds.length > 0 && (
                  <div style={{
                    background: 'rgba(37, 99, 235, 0.08)',
                    border: '1px solid rgba(37, 99, 235, 0.2)',
                    borderRadius: '12px',
                    padding: '1.25rem 1.5rem',
                    marginBottom: '1.5rem',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    boxShadow: 'var(--shadow-sm)',
                    animation: 'fadeIn var(--transition-fast)'
                  }}>
                    <div>
                      <span style={{ fontSize: '0.85rem', textTransform: 'uppercase', color: 'var(--text-secondary)', display: 'block', fontWeight: 'bold' }}>
                        Selección Activa
                      </span>
                      <strong style={{ fontSize: '1.1rem', color: 'var(--text-primary)' }}>{selectedIds.length} filas seleccionadas</strong>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <span style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', display: 'block', fontWeight: 'bold' }}>
                        Monto total de filas seleccionadas
                      </span>
                      <strong style={{ fontSize: '1.5rem', color: 'var(--accent-color)', fontFamily: 'var(--font-title)', fontWeight: '700' }}>
                        {selectedSum.usd > 0 && selectedSum.pen > 0 ? (
                          <>
                            S/ {selectedSum.pen.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            <span style={{ fontSize: '1.15rem', color: '#6366f1', marginLeft: '0.5rem' }}>
                              + $ {selectedSum.usd.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                          </>
                        ) : selectedSum.usd > 0 ? (
                          `$ ${selectedSum.usd.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                        ) : (
                          `S/ ${selectedSum.pen.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                        )}
                      </strong>
                    </div>
                  </div>
                )}

                {/* Controls Panel */}
                <section className="controls-panel">
                  <div className="search-filter-row">
                    <div className="search-wrapper">
                      <span className="search-icon"></span>
                      <input
                        type="text"
                        placeholder={isBuzonView ? 'Buscar por proveedor, RUC, comprobante, ID desembolso...' : 'Buscar por vendedor, comercio, comprobante, ID desembolso...'}
                        className="search-input"
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                      />
                    </div>

                    {/* Filtro de Rango de Fechas (Calendario Visual) */}
                    <div className="calendar-popover-container" ref={calendarRef}>
                      <button
                        type="button"
                        className={`calendar-trigger-btn ${filterStartDate ? 'active-filter' : ''}`}
                        onClick={() => setShowCalendarPopover(prev => !prev)}
                        title="Filtrar por rango de fecha del gasto"
                      >
                         {filterStartDate ? `${formatDisplayDate(filterStartDate)} - ${filterEndDate ? formatDisplayDate(filterEndDate) : '...'}` : 'Filtrar por fecha'}
                        {filterStartDate && (
                          <span 
                            className="clear-date-btn" 
                            onClick={(e) => {
                              e.stopPropagation();
                              setFilterStartDate(null);
                              setFilterEndDate(null);
                            }}
                            title="Limpiar filtro de fecha"
                          >
                            ✕
                          </span>
                        )}
                      </button>
                      {showCalendarPopover && renderCalendarPopover()}
                    </div>

                    <div className="action-group">
                      <div className="export-dropdown-container" ref={dropdownRef}>
                        <button 
                          type="button"
                          className="btn btn-success" 
                          onClick={() => {
                            if (!isExporting && filteredExpenses.length > 0) {
                              setShowExportDropdown(prev => !prev);
                            }
                          }}
                          title="Exportar a Excel"
                          disabled={filteredExpenses.length === 0 || isExporting}
                        >
                          {isExporting ? `${exportStatus}` : 'Exportar Excel ▾'}
                        </button>
                        {showExportDropdown && (
                          <div className="export-dropdown-menu">
                            <button 
                              type="button" 
                              className="export-dropdown-item" 
                              onClick={() => {
                                setShowExportDropdown(false);
                                handleExportExcelOnly();
                              }}
                            >
                              Exportar solo Excel
                            </button>
                            <button 
                              type="button" 
                              className="export-dropdown-item" 
                              onClick={() => {
                                setShowExportDropdown(false);
                                handleExportExcelWithImages();
                              }}
                            >
                              Exportar Excel con comprobantes (ZIP)
                            </button>
                          </div>
                        )}
                      </div>
                      <button className="btn btn-primary" onClick={fetchExpenses} title="Refrescar datos" disabled={isExporting}>
                        Sincronizar
                      </button>
                    </div>
                  </div>

                  {/* Bulk actions */}
                  {selectedIds.length > 0 && (
                    <div className="bulk-actions-wrapper">
                      <span className="selected-count">
                        Seleccionados: <strong>{selectedIds.length}</strong> de {filteredExpenses.length} gastos filtrados
                      </span>
                      <div className="action-buttons">
                        <button className="btn btn-success" onClick={() => { setShowDisburseModal(true); setDisburseFile(null); }}>
                          Enviar correo y marcar como desembolsado ({selectedIds.length})
                        </button>
                        <button 
                          className="btn btn-primary" 
                          onClick={handleApproveSelected}
                          disabled={isUpdating}
                        >
                          {isUpdating ? 'Procesando...' : 'Aprobar registros'}
                        </button>
                        <button className="btn btn-secondary" onClick={handleDeselectAll}>
                          Cancelar Selección
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                {/* Expenses Data Table */}
                <section className="table-card">
                  {loading ? (
                    <div className="loading-wrapper">
                      <div className="spinner"></div>
                      <p>Obteniendo registros en tiempo real desde Microsoft Dataverse...</p>
                    </div>
                  ) : error ? (
                    <div style={{ padding: '3rem 2rem', textAlign: 'center', color: 'var(--danger-color)' }}>
                      <span style={{ fontSize: '2rem' }}>!</span>
                      <p style={{ marginTop: '1rem', fontWeight: 'bold' }}>{error}</p>
                      <button className="btn btn-secondary" style={{ margin: '1rem auto 0' }} onClick={fetchExpenses}>Reintentar</button>
                    </div>
                  ) : (
                    <div className="table-responsive">
                      <table className="gastos-table">
                        <thead>
                          <tr>
                            <th className="checkbox-cell">
                              <input
                                type="checkbox"
                                className="custom-checkbox"
                                checked={filteredExpenses.length > 0 && selectedIds.length === filteredExpenses.length}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    handleSelectAllFiltered();
                                  } else {
                                    handleDeselectAll();
                                  }
                                }}
                              />
                            </th>
                            {isBuzonView ? (
                              <>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Emisión</span>
                                    <select
                                      className="header-select-filter"
                                      value={sortField === 'cr168_fechadelgasto' ? dateOrder : ''}
                                      onChange={(e) => {
                                        if (e.target.value) {
                                          setSortField('cr168_fechadelgasto');
                                          setDateOrder(e.target.value);
                                        }
                                      }}
                                    >
                                      <option value="" disabled={sortField === 'cr168_fechadelgasto'}>Ordenar</option>
                                      <option value="desc">Más recientes</option>
                                      <option value="asc">Más antiguos</option>
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Vencimiento</span>
                                    <select
                                      className="header-select-filter"
                                      value={sortField === 'cr168_fecha' ? dateOrder : ''}
                                      onChange={(e) => {
                                        if (e.target.value) {
                                          setSortField('cr168_fecha');
                                          setDateOrder(e.target.value);
                                        }
                                      }}
                                    >
                                      <option value="" disabled={sortField === 'cr168_fecha'}>Ordenar</option>
                                      <option value="asc">Próximos a vencer</option>
                                      <option value="desc">Más lejanos</option>
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Empresa</span>
                                    <select
                                      className="header-select-filter"
                                      value={empresaFilter}
                                      onChange={(e) => setEmpresaFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      {empresasList.map(emp => (
                                        <option key={emp} value={emp}>{emp}</option>
                                      ))}
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Proveedor / RUC</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Comprobante</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Total Factura</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Condición de Pago</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Neto a Pagar</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Aprobado</span>
                                    <select
                                      className="header-select-filter"
                                      value={aprobadoFilter}
                                      onChange={(e) => setAprobadoFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      <option value="true">Sí</option>
                                      <option value="false">No</option>
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Estado</span>
                                    <select
                                      className="header-select-filter"
                                      value={estadoFilter}
                                      onChange={(e) => setEstadoFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      {statesList.map(s => (
                                        <option key={s.val} value={s.val}>{s.text}</option>
                                      ))}
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">ID Desembolso</span>
                                  </div>
                                </th>
                              </>
                            ) : (
                              <>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Fecha creación</span>
                                    <select
                                      className="header-select-filter"
                                      value={sortField === 'createdon' ? dateOrder : ''}
                                      onChange={(e) => {
                                        if (e.target.value) {
                                          setSortField('createdon');
                                          setDateOrder(e.target.value);
                                        }
                                      }}
                                    >
                                      <option value="" disabled={sortField === 'createdon'}>Ordenar</option>
                                      <option value="desc">Más recientes</option>
                                      <option value="asc">Más antiguos</option>
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Fecha gasto</span>
                                    <select
                                      className="header-select-filter"
                                      value={sortField === 'cr168_fechadelgasto' ? dateOrder : ''}
                                      onChange={(e) => {
                                        if (e.target.value) {
                                          setSortField('cr168_fechadelgasto');
                                          setDateOrder(e.target.value);
                                        }
                                      }}
                                    >
                                      <option value="" disabled={sortField === 'cr168_fechadelgasto'}>Ordenar</option>
                                      <option value="desc">Más recientes</option>
                                      <option value="asc">Más antiguos</option>
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Empresa</span>
                                    <select
                                      className="header-select-filter"
                                      value={empresaFilter}
                                      onChange={(e) => setEmpresaFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      {empresasList.map(emp => (
                                        <option key={emp} value={emp}>{emp}</option>
                                      ))}
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Equipo</span>
                                    <select
                                      className="header-select-filter"
                                      value={equipoFilter}
                                      onChange={(e) => setEquipoFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      {equiposList.map(eq => (
                                        <option key={eq} value={eq}>{eq}</option>
                                      ))}
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Vendedor</span>
                                    <select
                                      className="header-select-filter"
                                      value={vendedorFilter}
                                      onChange={(e) => setVendedorFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      {vendorsList.map(v => (
                                        <option key={v} value={v}>{v}</option>
                                      ))}
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Comercio</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Comprobante</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Monto</span>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Aprobado</span>
                                    <select
                                      className="header-select-filter"
                                      value={aprobadoFilter}
                                      onChange={(e) => setAprobadoFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      <option value="true">Sí</option>
                                      <option value="false">No</option>
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">Estado</span>
                                    <select
                                      className="header-select-filter"
                                      value={estadoFilter}
                                      onChange={(e) => setEstadoFilter(e.target.value)}
                                    >
                                      <option value="">(Todos)</option>
                                      {statesList.map(s => (
                                        <option key={s.val} value={s.val}>{s.text}</option>
                                      ))}
                                    </select>
                                  </div>
                                </th>
                                <th>
                                  <div className="header-with-filter">
                                    <span className="header-label">ID Desembolso</span>
                                  </div>
                                </th>
                              </>
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {sortedExpenses.length === 0 ? (
                            <tr>
                              <td colSpan={12} style={{ padding: '4rem 2rem', textAlign: 'center', color: 'var(--text-secondary)' }}>
                                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem' }}>
                                  <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                                  </svg>
                                  <p style={{ fontWeight: '500' }}>
                                    {isBuzonView 
                                      ? 'No se encontraron facturas de proveedores con los filtros seleccionados.' 
                                      : 'No se encontraron gastos con los filtros seleccionados.'}
                                  </p>
                                </div>
                              </td>
                            </tr>
                          ) : (
                            sortedExpenses.map((item) => {
                              const isSelected = selectedIds.includes(item.cr168_reportedegastosid);

                              if (isBuzonView) {
                                const fin = getSignedInvoiceFinancials(item);
                                const isPaid = isExpensePaid(item);
                                const docKind = fin.docKind;
                                const linkEntry = creditLinks.byInvoice.get(item.cr168_reportedegastosid);
                                const nettedBy = linkEntry && linkEntry.netted ? linkEntry : null;
                                // Una nota de crédito/débito no se vence como una factura por pagar
                                const vencStatus = (docKind || nettedBy) ? null : getVencimientoStatus(fin.fechaVencimiento, isPaid);
                                const emisionDate = formatDisplayDate(item.cr168_fechadelgasto);
                                const vencDate = formatDisplayDate(fin.fechaVencimiento);

                                return (
                                  <tr
                                    key={item.cr168_reportedegastosid}
                                    className={isSelected ? 'selected' : ''}
                                    style={{ cursor: 'pointer' }}
                                  >
                                    <td className="checkbox-cell" onClick={(e) => e.stopPropagation()}>
                                      <input
                                        type="checkbox"
                                        className="custom-checkbox"
                                        checked={isSelected}
                                        onChange={() => handleSelectItem(item.cr168_reportedegastosid)}
                                      />
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      {emisionDate || '—'}
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                                        <span style={{ fontWeight: '600' }}>{vencDate || '—'}</span>
                                        {vencStatus && (
                                          <span style={{
                                            display: 'inline-block',
                                            fontSize: '0.68rem',
                                            padding: '0.1rem 0.4rem',
                                            borderRadius: '9999px',
                                            fontWeight: '600',
                                            width: 'fit-content',
                                            backgroundColor: vencStatus.bg,
                                            color: vencStatus.color,
                                            border: `1px solid ${vencStatus.border}`
                                          }}>
                                            {vencStatus.label}
                                          </span>
                                        )}
                                      </div>
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })} style={{ color: 'var(--text-secondary)' }}>
                                      {item.cr168_empresa || 'Sin Empresa'}
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem' }}>
                                        <span className="cell-ellipsis" title={item.cr168_nombredelcomercio || 'Proveedor'} style={{ fontWeight: '600', color: 'var(--text-primary)' }}>
                                          {item.cr168_nombredelcomercio || 'Proveedor'}
                                        </span>
                                        {item.cr168_rucdelcomercio && (
                                          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                                            RUC: {item.cr168_rucdelcomercio}
                                          </span>
                                        )}
                                      </div>
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', alignItems: 'flex-start' }}>
                                        <code style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', padding: '0.2rem 0.4rem', borderRadius: '4px', color: '#334155', fontWeight: '600', fontSize: '0.8rem' }}>
                                          {item.cr168_numerodecomprobante || 'S/N'}
                                        </code>
                                        <DocumentKindPill kind={docKind} />
                                      </div>
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })} style={{ fontWeight: '600' }}>
                                      {fin.moneda === 'USD' ? '$' : 'S/'} {fin.monto.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      {(() => {
                                        const rawCond = fin.condicionPago || 'CONTADO';
                                        const isCredito = rawCond.toUpperCase().includes('CREDIT');
                                        return (
                                          <span style={{
                                            display: 'inline-block',
                                            fontSize: '0.75rem',
                                            fontWeight: '600',
                                            padding: '0.2rem 0.55rem',
                                            borderRadius: '6px',
                                            backgroundColor: isCredito ? '#eff6ff' : '#f1f5f9',
                                            color: isCredito ? '#1d4ed8' : '#475569',
                                            border: `1px solid ${isCredito ? '#bfdbfe' : '#cbd5e1'}`
                                          }}>
                                            {isCredito ? 'Crédito' : 'Contado'}
                                          </span>
                                        );
                                      })()}
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })} style={{ fontWeight: '700', color: '#16a34a' }}>
                                      {fin.moneda === 'USD' ? '$' : 'S/'} {(fin.montoNeto || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      {(docKind === 'NC' || nettedBy) ? (
                                        <span style={{ color: 'var(--text-tertiary, #94a3b8)', fontSize: '0.8rem' }} title={docKind === 'NC' ? 'Las notas de crédito no requieren aprobación' : 'Factura neteada con una nota de crédito: no requiere aprobación'}>—</span>
                                      ) : (
                                        <span className={`badge ${item.cr168_aprobado ? 'badge-approved' : 'badge-pending'}`}>
                                          {item['cr168_aprobado@OData.Community.Display.V1.FormattedValue'] || (item.cr168_aprobado ? 'True' : 'False')}
                                        </span>
                                      )}
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      {docKind === 'NC' ? (
                                        <span style={{ color: 'var(--text-tertiary, #94a3b8)', fontSize: '0.8rem' }} title="Las notas de crédito no se desembolsan">—</span>
                                      ) : nettedBy ? (
                                        <span
                                          title={`Neteada con ${nettedBy.notes.map(n => n.cr168_numerodecomprobante).join(', ')}`}
                                          style={{ display: 'inline-block', fontSize: '0.75rem', fontWeight: '600', padding: '0.15rem 0.55rem', borderRadius: '9999px', whiteSpace: 'nowrap', backgroundColor: '#f5f3ff', color: '#7c3aed', border: '1px solid #c4b5fd' }}
                                        >
                                          Neteada con NC
                                        </span>
                                      ) : (
                                        <span className={`badge ${item.cr168_estado === 553050001 ? 'badge-reimbursed' : 'badge-pending'}`}>
                                          {item['cr168_estado@OData.Community.Display.V1.FormattedValue'] || 'Pendiente'}
                                        </span>
                                      )}
                                    </td>
                                    <td onClick={() => setActiveExpense({ ...item })}>
                                      {item.cr168_id_desembolso ? (
                                        <code style={{ background: '#f8fafc', border: '1px solid #cbd5e1', padding: '0.2rem 0.45rem', borderRadius: '4px', color: '#1e293b', fontWeight: '600', fontSize: '0.78rem' }}>
                                          {item.cr168_id_desembolso}
                                        </code>
                                      ) : (
                                        <span style={{ color: 'var(--text-tertiary, #94a3b8)', fontSize: '0.8rem' }}>—</span>
                                      )}
                                    </td>
                                  </tr>
                                );
                              }

                              const formattedDate = formatDisplayDate(item.cr168_fechadelgasto);
                              
                              return (
                                <tr
                                  key={item.cr168_reportedegastosid}
                                  className={isSelected ? 'selected' : ''}
                                  style={{ cursor: 'pointer' }}
                                >
                                  <td className="checkbox-cell" onClick={(e) => e.stopPropagation()}>
                                    <input
                                      type="checkbox"
                                      className="custom-checkbox"
                                      checked={isSelected}
                                      onChange={() => handleSelectItem(item.cr168_reportedegastosid)}
                                    />
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })}>
                                    {formatDisplayDate(item.createdon)}
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })}>
                                    {formattedDate}
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })} style={{ color: 'var(--text-secondary)' }}>
                                    {item.cr168_empresa || 'Sin Empresa'}
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })} style={{ color: 'var(--text-secondary)', fontWeight: '500' }}>
                                    {getVendorArea(item.cr168_vendedor)}
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })} style={{ fontWeight: '500' }}>
                                    {item.cr168_vendedor || 'Sin Vendedor'}
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })} style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: '0.4rem' }}>
                                    <span className="cell-ellipsis" title={item.cr168_nombredelcomercio || 'Sin Comercio'}>{item.cr168_nombredelcomercio || 'Sin Comercio'}</span>
                                    {item.cr168_detalle && item.cr168_detalle.startsWith('[Factura Correo]') && (
                                      <span className="badge-buzon">📬 De buzón proveedores</span>
                                    )}
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })}>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem', alignItems: 'flex-start' }}>
                                      <code style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', padding: '0.2rem 0.4rem', borderRadius: '4px', color: '#334155' }}>
                                        {item.cr168_numerodecomprobante || 'S/N'}
                                      </code>
                                      <DuplicatePill others={duplicateIndex.get(item.cr168_reportedegastosid)} amount={item.cr168_montototalincluyendoigv} />
                                    </div>
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })} style={{ fontWeight: '600' }}>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem', alignItems: 'flex-start' }}>
                                      <span>{((item.cr168_detalle || '').includes('USD') ? '$' : 'S/')} {(item.cr168_montototalincluyendoigv || 0).toFixed(2)}</span>
                                      <IaAmountPill alert={getAmountAlert(item)} />
                                    </div>
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })}>
                                    <span className={`badge ${item.cr168_aprobado ? 'badge-approved' : 'badge-pending'}`}>
                                      {item['cr168_aprobado@OData.Community.Display.V1.FormattedValue'] || (item.cr168_aprobado ? 'True' : 'False')}
                                    </span>
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })}>
                                    <span className={`badge ${item.cr168_estado === 553050001 ? 'badge-reimbursed' : 'badge-pending'}`}>
                                      {item['cr168_estado@OData.Community.Display.V1.FormattedValue'] || 'Pendiente'}
                                    </span>
                                  </td>
                                  <td onClick={() => setActiveExpense({ ...item })}>
                                    {item.cr168_id_desembolso ? (
                                      <code style={{ background: '#f8fafc', border: '1px solid #cbd5e1', padding: '0.2rem 0.45rem', borderRadius: '4px', color: '#1e293b', fontWeight: '600', fontSize: '0.78rem' }}>
                                        {item.cr168_id_desembolso}
                                      </code>
                                    ) : (
                                      <span style={{ color: 'var(--text-tertiary, #94a3b8)', fontSize: '0.8rem' }}>—</span>
                                    )}
                                  </td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </>
            )}

      {/* Detail Modal / Drawer */}
      {activeExpense && (
        <div className="drawer-backdrop" onClick={() => setActiveExpense(null)}>
          <div className="drawer-content" onClick={(e) => e.stopPropagation()}>
            <header className="drawer-header">
              <h2>Detalle del Gasto</h2>
              <button className="close-btn" onClick={() => setActiveExpense(null)} aria-label="Cerrar">×</button>
            </header>

            <form onSubmit={handleSaveChanges} style={{ display: 'flex', flexDirection: 'column', height: 'calc(100% - 130px)' }}>
              <div className="drawer-body">
                {/* Columna de Información */}
                <div className="info-column">
                  <div className="detail-section">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
                      <h3 style={{ margin: 0, borderBottom: 'none', paddingBottom: 0 }}>Información del Vendedor</h3>
                      <button
                        type="button"
                        onClick={() => setIsEditingVendedor(prev => !prev)}
                        title={isEditingVendedor ? "Desactivar edición" : "Editar información del vendedor"}
                        style={{
                          background: isEditingVendedor ? 'rgba(37, 99, 235, 0.1)' : 'transparent',
                          border: '1px solid',
                          borderColor: isEditingVendedor ? 'var(--accent-color)' : '#cbd5e1',
                          borderRadius: '6px',
                          padding: '4px 8px',
                          cursor: 'pointer',
                          fontSize: '0.85rem',
                          color: isEditingVendedor ? 'var(--accent-color)' : '#64748b',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                          fontWeight: '600',
                          transition: 'all 0.2s ease'
                        }}
                      >
                        <span aria-hidden="true">—</span>
                        <span style={{ fontSize: '0.75rem' }}>{isEditingVendedor ? 'Editando' : 'Editar'}</span>
                      </button>
                    </div>

                    <div className="info-row" style={{ marginBottom: isEditingVendedor ? '0.85rem' : '0.75rem' }}>
                      <span className="info-label">Vendedor</span>
                      <span className="info-value">{activeExpense.cr168_vendedor || 'S/D'}</span>
                    </div>

                    <div className="info-row" style={{ marginBottom: isEditingVendedor ? '0.85rem' : '0.75rem' }}>
                      <span className="info-label">Equipo</span>
                      <span className="info-value">{getVendorArea(activeExpense.cr168_vendedor)}</span>
                    </div>

                    {isEditingVendedor ? (
                      <>
                        <div className="info-row" style={{ marginBottom: '0.85rem' }}>
                          <span className="info-label">Empresa</span>
                          <input
                            type="text"
                            className="form-input"
                            value={activeExpense.cr168_empresa || ''}
                            onChange={(e) => setActiveExpense(prev => ({ ...prev, cr168_empresa: e.target.value }))}
                            placeholder="Nombre de la empresa"
                          />
                        </div>
                        <div className="info-row">
                          <span className="info-label">RUC Empresa</span>
                          <input
                            type="text"
                            className="form-input"
                            value={activeExpense.cr168_rucempresa || ''}
                            onChange={(e) => setActiveExpense(prev => ({ ...prev, cr168_rucempresa: e.target.value }))}
                            placeholder="RUC de la empresa"
                          />
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="info-row">
                          <span className="info-label">Empresa</span>
                          <span className="info-value">{activeExpense.cr168_empresa || 'S/D'}</span>
                        </div>
                        <div className="info-row">
                          <span className="info-label">RUC Empresa</span>
                          <span className="info-value">{activeExpense.cr168_rucempresa || 'S/D'}</span>
                        </div>
                      </>
                    )}
                  </div>

                  {(() => {
                    // Facturas de proveedor (buzón): además de la emisión llevan fecha de vencimiento
                    const esFacturaProveedor = Boolean(
                      (activeExpense.cr168_detalle && (activeExpense.cr168_detalle.includes('[Factura Correo]') || activeExpense.cr168_detalle.includes('[SPOT:'))) ||
                      activeExpense.cr168_fecha
                    );
                    return (
                  <div className="detail-section">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.5rem' }}>
                      <h3 style={{ margin: 0, borderBottom: 'none', paddingBottom: 0 }}>Información del Comprobante</h3>
                      <button
                        type="button"
                        onClick={() => setIsEditingComprobante(prev => !prev)}
                        title={isEditingComprobante ? "Desactivar edición" : "Editar información del comprobante"}
                        style={{
                          background: isEditingComprobante ? 'rgba(37, 99, 235, 0.1)' : 'transparent',
                          border: '1px solid',
                          borderColor: isEditingComprobante ? 'var(--accent-color)' : '#cbd5e1',
                          borderRadius: '6px',
                          padding: '4px 8px',
                          cursor: 'pointer',
                          fontSize: '0.85rem',
                          color: isEditingComprobante ? 'var(--accent-color)' : '#64748b',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                          fontWeight: '600',
                          transition: 'all 0.2s ease'
                        }}
                      >
                        <span aria-hidden="true">—</span>
                        <span style={{ fontSize: '0.75rem' }}>{isEditingComprobante ? 'Editando' : 'Editar'}</span>
                      </button>
                    </div>

                    {isEditingComprobante ? (
                      <>
                        <div className="info-row" style={{ marginBottom: '0.85rem' }}>
                          <span className="info-label">{esFacturaProveedor ? 'Fecha del Gasto (Emisión)' : 'Fecha del Gasto'}</span>
                          <input
                            type="date"
                            className="form-input"
                            value={activeExpense.cr168_fechadelgasto ? activeExpense.cr168_fechadelgasto.split('T')[0] : ''}
                            onChange={(e) => setActiveExpense(prev => ({ ...prev, cr168_fechadelgasto: e.target.value }))}
                          />
                        </div>
                        {esFacturaProveedor && (
                          <div className="info-row" style={{ marginBottom: '0.85rem' }}>
                            <span className="info-label">Fecha de Vencimiento</span>
                            <input
                              type="date"
                              className="form-input"
                              value={getProviderInvoiceFinancials(activeExpense).fechaVencimiento || ''}
                              onChange={(e) => setActiveExpense(prev => ({ ...prev, cr168_fecha: e.target.value }))}
                            />
                          </div>
                        )}
                        <div className="info-row" style={{ marginBottom: '0.85rem' }}>
                          <span className="info-label">Comercio</span>
                          <input
                            type="text"
                            className="form-input"
                            value={activeExpense.cr168_nombredelcomercio || ''}
                            onChange={(e) => setActiveExpense(prev => ({ ...prev, cr168_nombredelcomercio: e.target.value }))}
                            placeholder="Nombre del comercio"
                          />
                        </div>
                        <div className="info-row" style={{ marginBottom: '0.85rem' }}>
                          <span className="info-label">RUC del Comercio</span>
                          <input
                            type="text"
                            className="form-input"
                            value={activeExpense.cr168_rucdelcomercio || ''}
                            onChange={(e) => setActiveExpense(prev => ({ ...prev, cr168_rucdelcomercio: e.target.value }))}
                            placeholder="RUC del comercio"
                          />
                        </div>
                        <div className="info-row" style={{ marginBottom: '0.85rem' }}>
                          <span className="info-label">Número de Comprobante</span>
                          <input
                            type="text"
                            className="form-input"
                            value={activeExpense.cr168_numerodecomprobante || ''}
                            onChange={(e) => setActiveExpense(prev => ({ ...prev, cr168_numerodecomprobante: e.target.value }))}
                            placeholder="Nº de comprobante"
                          />
                        </div>
                        <div className="info-row">
                          <span className="info-label">Monto Total (IGV Inc.)</span>
                          <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                            <span style={{ position: 'absolute', left: '10px', color: '#64748b', fontWeight: 'bold', fontSize: '0.85rem' }}>{modalCurrency}</span>
                            <input
                              type="number"
                              step="0.01"
                              className="form-input"
                              style={{ paddingLeft: '2rem' }}
                              value={activeExpense.cr168_montototalincluyendoigv ?? ''}
                              onChange={(e) => setActiveExpense(prev => ({
                                ...prev,
                                cr168_montototalincluyendoigv: e.target.value === '' ? '' : parseFloat(e.target.value)
                              }))}
                              placeholder="0.00"
                            />
                          </div>
                        </div>
                        {activeExpense.cr168_monto_propina !== undefined && activeExpense.cr168_monto_propina !== null && (
                          <div className="info-row" style={{ marginTop: '0.85rem' }}>
                            <span className="info-label">Monto Propina</span>
                            <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                              <span style={{ position: 'absolute', left: '10px', color: '#64748b', fontWeight: 'bold', fontSize: '0.85rem' }}>{modalCurrency}</span>
                              <input
                                type="number"
                                step="0.01"
                                className="form-input"
                                style={{ paddingLeft: '2rem' }}
                                value={activeExpense.cr168_monto_propina ?? ''}
                                onChange={(e) => setActiveExpense(prev => ({
                                  ...prev,
                                  cr168_monto_propina: e.target.value === '' ? '' : parseFloat(e.target.value)
                                }))}
                                placeholder="0.00"
                              />
                            </div>
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="info-row">
                          <span className="info-label">{esFacturaProveedor ? 'Fecha del Gasto (Emisión)' : 'Fecha del Gasto'}</span>
                          <span className="info-value">{formatDisplayDate(activeExpense.cr168_fechadelgasto)}</span>
                        </div>
                        {esFacturaProveedor && (
                          <div className="info-row">
                            <span className="info-label">Fecha de Vencimiento</span>
                            <span className="info-value">{formatDisplayDate(getProviderInvoiceFinancials(activeExpense).fechaVencimiento) || 'No especificada'}</span>
                          </div>
                        )}
                        <div className="info-row">
                          <span className="info-label">Comercio</span>
                          <span className="info-value">{activeExpense.cr168_nombredelcomercio || 'S/D'}</span>
                        </div>
                        <div className="info-row">
                          <span className="info-label">RUC del Comercio</span>
                          <span className="info-value">{activeExpense.cr168_rucdelcomercio || 'S/D'}</span>
                        </div>
                        <div className="info-row">
                          <span className="info-label">Número de Comprobante</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                            <span className="info-value">{activeExpense.cr168_numerodecomprobante || 'S/D'}</span>
                            <DocumentKindPill kind={getExpenseDocumentKind(activeExpense)} fontSize="0.72rem" />
                            <DuplicatePill others={duplicateIndex.get(activeExpense.cr168_reportedegastosid)} amount={activeExpense.cr168_montototalincluyendoigv} fontSize="0.72rem" />
                          </div>
                        </div>
                        <div className="info-row">
                          <span className="info-label">Monto Total (IGV Inc.)</span>
                          <span className="info-value amount total-amount">{modalCurrency} {(activeExpense.cr168_montototalincluyendoigv || 0).toFixed(2)}</span>
                          <IaAmountPill alert={getAmountAlert(activeExpense)} fontSize="0.72rem" />
                        </div>
                        {activeExpense.cr168_monto_propina !== undefined && activeExpense.cr168_monto_propina !== null && (
                          <div className="info-row">
                            <span className="info-label">Monto Propina</span>
                            <span className="info-value amount">
                              {modalCurrency} {Number(activeExpense.cr168_monto_propina).toFixed(2)}
                            </span>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                    );
                  })()}

                  {/* ── Desglose Tributario IA — solo si ya fue procesado ── */}
                  {(activeExpense.cr168_tasa_igv != null ||
                    activeExpense.cr168_base_gravada != null ||
                    activeExpense.cr168_igv_monto != null ||
                    activeExpense.cr168_recargo_consumo != null ||
                    activeExpense.cr168_inafecto != null) && (
                    <div className="detail-section">
                      <h3>Desglose Tributario</h3>

                      {activeExpense.cr168_tasa_igv != null && (
                        <div className="info-row">
                          <span className="info-label">Tasa IGV</span>
                          <span className="info-value amount">
                            {activeExpense.cr168_tasa_igv}%
                          </span>
                        </div>
                      )}
                      {activeExpense.cr168_base_gravada != null && (
                        <div className="info-row">
                          <span className="info-label">Base Imponible</span>
                          <span className="info-value amount">
                            {modalCurrency} {Number(activeExpense.cr168_base_gravada).toFixed(2)}
                          </span>
                        </div>
                      )}
                      {activeExpense.cr168_igv_monto != null && (
                        <div className="info-row">
                          <span className="info-label">IGV</span>
                          <span className="info-value amount">
                            {modalCurrency} {Number(activeExpense.cr168_igv_monto).toFixed(2)}
                          </span>
                        </div>
                      )}
                      {activeExpense.cr168_recargo_consumo != null && activeExpense.cr168_recargo_consumo !== 0 && (
                        <div className="info-row">
                          <span className="info-label">Recargo al Consumo</span>
                          <span className="info-value amount">
                            {modalCurrency} {Number(activeExpense.cr168_recargo_consumo).toFixed(2)}
                          </span>
                        </div>
                      )}
                      {activeExpense.cr168_inafecto != null && activeExpense.cr168_inafecto !== 0 && (
                        <div className="info-row">
                          <span className="info-label">Inafecto</span>
                          <span className="info-value amount">
                            {modalCurrency} {Number(activeExpense.cr168_inafecto).toFixed(2)}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* ── Cuentas por Pagar & Detracción (SPOT) — Facturas de Buzón de Proveedores ── */}
                  {((activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[Factura Correo]')) ||
                    (activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[SPOT:')) ||
                    activeExpense.cr168_fecha) && (() => {
                    const fin = getProviderInvoiceFinancials(activeExpense);
                    const isPaid = isExpensePaid(activeExpense);
                    const docKind = getExpenseDocumentKind(activeExpense);
                    const docRef = (parseProviderMetadataTag(activeExpense.cr168_detalle) || {}).documento_referencia;
                    const vencStatus = docKind ? null : getVencimientoStatus(fin.fechaVencimiento, isPaid);
                    return (
                      <div className="detail-section" style={{ borderLeft: '3px solid var(--accent-color, #2563eb)', background: '#f8fafc', borderRadius: '0 8px 8px 0', padding: '1rem' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem', borderBottom: '1px solid #e2e8f0', paddingBottom: '0.5rem' }}>
                          <h3 style={{ margin: 0, paddingBottom: 0, borderBottom: 'none', color: '#1e293b' }}>
                            Cuentas por Pagar & Detracción (SPOT)
                          </h3>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                            <DocumentKindPill kind={docKind} fontSize="0.75rem" />
                            <span style={{ fontSize: '0.75rem', background: '#e0e7ff', color: '#3730a3', padding: '0.15rem 0.5rem', borderRadius: '4px', fontWeight: '600' }}>
                              {fin.condicionPago || 'CONTADO'}
                            </span>
                          </div>
                        </div>

                        {docKind && docRef && (
                          <div className="info-row">
                            <span className="info-label">Documento que rectifica</span>
                            <span className="info-value" style={{ fontWeight: '600' }}>{docRef}</span>
                          </div>
                        )}

                        <div className="info-row">
                          <span className="info-label">Fecha de Vencimiento</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                            <span className="info-value" style={{ fontWeight: '600' }}>
                              {formatDisplayDate(fin.fechaVencimiento) || 'No especificada'}
                            </span>
                            {vencStatus && (
                              <span style={{
                                fontSize: '0.72rem',
                                padding: '0.15rem 0.45rem',
                                borderRadius: '9999px',
                                fontWeight: '600',
                                backgroundColor: vencStatus.bg,
                                color: vencStatus.color,
                                border: `1px solid ${vencStatus.border}`
                              }}>
                                {vencStatus.label}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="info-row">
                          <span className="info-label">Condición de Pago</span>
                          <span className="info-value" style={{ fontWeight: '500' }}>
                            {fin.condicionPago === 'CREDITO' ? 'Crédito comercial' : 'Pago al contado'}
                          </span>
                        </div>

                        <div className="info-row">
                          <span className="info-label">Sujeto a SPOT (SUNAT)</span>
                          <span className="info-value" style={{ fontWeight: '600', color: fin.aplicaDetraccion ? '#d97706' : 'var(--text-secondary)' }}>
                            {fin.aplicaDetraccion ? `Sí (${fin.pctDetraccion}% de detracción)` : 'No sujeto a detracción'}
                          </span>
                        </div>

                        {fin.aplicaDetraccion && (
                          <>
                            {fin.tipoBienServicio && (
                              <div className="info-row">
                                <span className="info-label">Tipo de Bien o Servicio (SPOT)</span>
                                <span className="info-value" style={{ fontWeight: '600', color: 'var(--navy-900)' }}>
                                  {fin.tipoBienServicio}
                                </span>
                              </div>
                            )}
                            <div className="info-row">
                              <span className="info-label">Monto Detracción SPOT</span>
                              <span className="info-value amount" style={{ color: '#d97706', fontWeight: '700' }}>
                                S/ {Number(fin.montoDetraccion || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </span>
                            </div>
                          </>
                        )}

                        <div className="info-row" style={{ borderTop: '1px dashed #cbd5e1', paddingTop: '0.5rem', marginTop: '0.5rem' }}>
                          <span className="info-label" style={{ fontWeight: '700', color: '#0f172a' }}>Neto a Transferir al Proveedor</span>
                          <span className="info-value amount" style={{ color: '#16a34a', fontWeight: '800', fontSize: '1.05rem' }}>
                            {fin.moneda === 'USD' ? '$' : 'S/'} {Number(fin.montoNeto || 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Detalles adicionales (solo si alguno tiene dato) */}
                  {(activeExpense.cr168_clinica ||
                    activeExpense.cr168_doctor ||
                    formatMarca(activeExpense) ||
                    activeExpense.cr168_detalle ||
                    formatTipoGasto(activeExpense)) && (
                    <div className="detail-section">
                      <h3>Detalles adicionales</h3>
                      {activeExpense.cr168_clinica && (
                        <div className="info-row">
                          <span className="info-label">Clínica</span>
                          <span className="info-value">{activeExpense.cr168_clinica}</span>
                        </div>
                      )}
                      {activeExpense.cr168_doctor && (
                        <div className="info-row">
                          <span className="info-label">Doctor</span>
                          <span className="info-value">{activeExpense.cr168_doctor}</span>
                        </div>
                      )}
                      {Boolean(formatTipoGasto(activeExpense)) && (
                        <div className="info-row">
                          <span className="info-label">Tipo de Gasto</span>
                          <span className="info-value">
                            {formatTipoGasto(activeExpense)}
                          </span>
                        </div>
                      )}
                      {Boolean(formatMarca(activeExpense)) && (
                        <div className="info-row">
                          <span className="info-label">Marca</span>
                          <span className="info-value">{formatMarca(activeExpense)}</span>
                        </div>
                      )}
                      {activeExpense.cr168_detalle && (
                        <div className="info-row">
                          <span className="info-label">Detalle</span>
                          <span className="info-value">{activeExpense.cr168_detalle}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Formulario de Modificaciones */}
                  <div className="detail-section" style={{ borderLeft: '3px solid var(--accent-color)' }}>
                    <h3>Control de Finanzas</h3>
                    {getExpenseDocumentKind(activeExpense) === 'NC' && (
                      <div className="info-row" style={{ marginBottom: '1rem', background: '#f5f3ff', border: '1px solid #c4b5fd', borderRadius: '8px', padding: '0.6rem 0.8rem', color: '#5b21b6', fontSize: '0.85rem' }}>
                        <span>
                          {esNotaCreditoDeCorreccion(activeExpense)
                            ? 'Nota de crédito de corrección (sin monto): solo corrige la descripción de la factura, no la anula ni la netea; no requiere aprobación ni desembolso.'
                            : 'Nota de crédito: no requiere aprobación ni desembolso.'}
                          {creditLinks.byNote.get(activeExpense.cr168_reportedegastosid) && (
                            <> {esNotaCreditoDeCorreccion(activeExpense) ? 'Corrige la factura' : 'Aplicada a la factura'} <strong>{creditLinks.byNote.get(activeExpense.cr168_reportedegastosid).cr168_numerodecomprobante}</strong>.</>
                          )}
                        </span>
                      </div>
                    )}
                    {creditLinks.byInvoice.get(activeExpense.cr168_reportedegastosid)?.netted && (
                      <div className="info-row" style={{ marginBottom: '1rem', background: '#f5f3ff', border: '1px solid #c4b5fd', borderRadius: '8px', padding: '0.6rem 0.8rem', color: '#5b21b6', fontSize: '0.85rem' }}>
                        <span>
                          Factura neteada con la nota de crédito{' '}
                          <strong>{creditLinks.byInvoice.get(activeExpense.cr168_reportedegastosid).notes.map(n => n.cr168_numerodecomprobante).join(', ')}</strong>
                          {' '}(el saldo por pagar es 0).
                        </span>
                      </div>
                    )}
                    {getExpenseDocumentKind(activeExpense) !== 'NC' && (<>
                    <div className="info-row form-group" style={{ marginBottom: '1rem' }}>
                      <span className="info-label">Aprobación</span>
                      <select
                        className="form-select"
                        value={activeExpense.cr168_aprobado ? "true" : "false"}
                        onChange={(e) => setActiveExpense(prev => ({
                          ...prev,
                          cr168_aprobado: e.target.value === "true"
                        }))}
                      >
                        <option value="false">False</option>
                        <option value="true">True</option>
                      </select>
                    </div>

                    <div className="info-row form-group" style={{ marginBottom: '1rem' }}>
                      <span className="info-label">Estado de Transacción</span>
                      <select
                        className="form-select"
                        value={activeExpense.cr168_estado}
                        onChange={(e) => setActiveExpense(prev => ({
                          ...prev,
                          cr168_estado: e.target.value
                        }))}
                      >
                        <option value="553050000">Pendiente</option>
                        <option value="553050001">Desembolsado</option>
                      </select>
                    </div>

                    <div className="info-row form-group" style={{ marginBottom: '1rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.35rem' }}>
                        <span className="info-label" id="label-id-desembolso">ID Desembolso</span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                          {hasPaymentVoucher && (
                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => handleExtractVoucherId(activeExpense.cr168_reportedegastosid)}
                              disabled={isExtractingVoucherId}
                              style={{
                                fontSize: '0.72rem',
                                padding: '0.15rem 0.5rem',
                                minHeight: 'auto',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '0.3rem',
                                background: '#eff6ff',
                                color: '#1d4ed8',
                                borderColor: '#bfdbfe',
                                cursor: isExtractingVoucherId ? 'not-allowed' : 'pointer',
                                borderRadius: '4px'
                              }}
                              title="Ejecutar análisis con IA sobre el voucher actual para extraer el número de operación"
                              aria-label="Extraer ID de desembolso con IA"
                            >
                              {isExtractingVoucherId ? 'Analizando...' : '⚡ Extraer ID con IA'}
                            </button>
                          )}
                          <span style={{ fontSize: '0.72rem', color: 'var(--text-tertiary, #64748b)', display: 'inline-flex', alignItems: 'center', gap: '0.25rem', userSelect: 'none' }}>
                            Manual o IA
                          </span>
                        </div>
                      </div>
                      <input
                        type="text"
                        className="form-input"
                        aria-labelledby="label-id-desembolso"
                        placeholder="Sin ID asignado (ingresar o extraer vía IA)"
                        value={activeExpense.cr168_id_desembolso || ''}
                        onChange={(e) => setActiveExpense(prev => ({
                          ...prev,
                          cr168_id_desembolso: e.target.value
                        }))}
                        disabled={isUpdating}
                        title="ID o Número de Operación de la transferencia/desembolso"
                        style={{
                          fontSize: '0.85rem',
                          backgroundColor: '#ffffff',
                          color: activeExpense.cr168_id_desembolso ? '#0f172a' : '#64748b',
                          borderColor: '#cbd5e1',
                          fontFamily: activeExpense.cr168_id_desembolso ? 'monospace, sans-serif' : 'inherit',
                          fontWeight: activeExpense.cr168_id_desembolso ? '600' : 'normal'
                        }}
                      />
                    </div>

                    {parseInt(activeExpense.cr168_estado, 10) === 553050001 && (
                      <div className="info-row form-group" style={{ marginBottom: '1rem', border: '1px dashed #cbd5e1', borderRadius: '8px', padding: '12px', background: '#f8fafc' }}>
                        <span className="info-label" style={{ fontWeight: 'bold', color: 'var(--accent-color)' }}>Voucher de Desembolso</span>
                        
                        {hasPaymentVoucher && !drawerVoucherFile ? (
                          <div style={{ marginTop: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '8px 10px', marginBottom: '8px' }}>
                              <a
                                href={`/api/gastos/voucher?id=${activeExpense.cr168_reportedegastosid}&type=voucher`}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{ fontSize: '0.85rem', color: 'var(--primary-color)', textDecoration: 'underline', fontWeight: '500', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '70%' }}
                                title="Ver comprobante de desembolso bancario actual"
                              >
                                {activeExpense.cr168_voucher_desembolso_name || 'Ver Voucher actual'}
                              </a>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                  // Forzar mostrar la carga de archivos
                                  setDrawerVoucherFile('replace_request');
                                }}
                                style={{ padding: '3px 8px', fontSize: '0.75rem', minHeight: 'auto', background: '#ef4444', color: '#ffffff', borderColor: '#ef4444' }}
                              >
                                Reemplazar
                              </button>
                            </div>
                            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>Ya existe un comprobante bancario guardado. Haz clic en él para visualizarlo.</span>
                          </div>
                        ) : (
                          <div style={{ marginTop: '8px' }}>
                            {drawerVoucherFile === 'replace_request' && (
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>Reemplazando archivo actual</span>
                                <button
                                  type="button"
                                  onClick={() => setDrawerVoucherFile(null)}
                                  style={{ background: 'none', border: 'none', color: '#475569', fontSize: '0.75rem', cursor: 'pointer', textDecoration: 'underline' }}
                                >
                                  Cancelar
                                </button>
                              </div>
                            )}
                            <input
                              type="file"
                              accept="image/*,application/pdf"
                              onChange={(e) => {
                                if (e.target.files && e.target.files[0]) {
                                  const file = e.target.files[0];
                                  if (file.size > 50 * 1024 * 1024) {
                                    alert('El archivo del comprobante supera el límite permitido de 50 MB.');
                                    e.target.value = '';
                                    setDrawerVoucherFile(drawerVoucherFile === 'replace_request' ? 'replace_request' : null);
                                  } else {
                                    setDrawerVoucherFile(file);
                                  }
                                }
                              }}
                              style={{ fontSize: '0.8rem', width: '100%' }}
                            />
                            {drawerVoucherFile && drawerVoucherFile !== 'replace_request' && (
                              <span style={{ fontSize: '0.75rem', color: 'var(--success-color)', display: 'block', marginTop: '5px', fontWeight: '500' }}>
                                ✓ {drawerVoucherFile.name} ({Math.round(drawerVoucherFile.size / 1024)} KB)
                              </span>
                            )}
                            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', display: 'block', marginTop: '5px' }}>
                              * Requerido para estado Desembolsado.
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                    </>)}
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.6rem', marginTop: '0.75rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => handleSendToErp(activeExpense.cr168_reportedegastosid)}
                        disabled={isSendingErp || isUpdating}
                        style={{
                          fontSize: '0.82rem',
                          padding: '0.4rem 0.9rem',
                          backgroundColor: '#132840',
                          color: '#ffffff',
                          borderColor: '#132840'
                        }}
                        title="Despachar este comprobante a Sea Fácil vía API multipart/form-data"
                      >
                        {isSendingErp ? '🚀 Enviando a ERP...' : '🚀 Enviar a ERP (Sea Fácil)'}
                      </button>

                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={handleSaveFinanzas}
                        disabled={isUpdating || isSendingErp}
                        style={{ fontSize: '0.82rem', padding: '0.4rem 1rem' }}
                      >
                        {isUpdating ? 'Guardando...' : 'Guardar Control de Finanzas'}
                      </button>
                    </div>
                  </div>
                </div>

                {/* Columna de Comprobante / Imagen / PDF */}
                <div className="image-column">
                  <span className="info-label" style={{ alignSelf: 'flex-start', fontWeight: 'bold' }}>
                    {activeExpense.cr168_imagendelcomprobante_url
                      ? 'Foto del Comprobante (Cargada desde Dataverse)'
                      : (activeExpense.cr168_voucher_propina_name || activeExpense.cr168_voucher_desembolso || activeExpense.cr168_voucher_desembolso_name || (activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[Factura Correo]')))
                      ? 'Comprobante PDF (Adjunto del Buzón)'
                      : 'Foto del Comprobante'}
                  </span>
                  <div 
                    className="comprobante-preview-box"
                    onMouseMove={handleMouseMove}
                    onMouseLeave={() => {
                      if (isZoomed) {
                        setIsZoomed(false);
                        setZoomPos({ x: 50, y: 50 });
                      }
                    }}
                  >
                    {activeExpense.cr168_imagendelcomprobante_url ? (
                      <>
                        <button
                          type="button"
                          className="btn-expand-floating"
                          title="Ver en pantalla completa (nueva pestaña)"
                          onClick={() => {
                            window.open(`/api/gastos/imagen?id=${activeExpense.cr168_reportedegastosid}`);
                          }}
                        >
                          ↗
                        </button>
                        <img
                          src={`/api/gastos/imagen?id=${activeExpense.cr168_reportedegastosid}`}
                          alt="Comprobante de Gasto"
                          className={`comprobante-img ${isZoomed ? 'zoomed' : ''}`}
                          style={isZoomed ? {
                            transform: 'scale(2.2)',
                            transformOrigin: `${zoomPos.x}% ${zoomPos.y}%`
                          } : {}}
                          onClick={() => setIsZoomed(!isZoomed)}
                        />
                      </>
                    ) : (activeExpense.cr168_voucher_propina_name || activeExpense.cr168_voucher_desembolso || activeExpense.cr168_voucher_desembolso_name || (activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[Factura Correo]'))) ? (
                      <>
                        <button
                          type="button"
                          className="btn-expand-floating"
                          title="Ver Comprobante PDF (Adjunto del Buzón) en pantalla completa (nueva pestaña)"
                          onClick={() => {
                            window.open(`/api/gastos/voucher?id=${activeExpense.cr168_reportedegastosid}&type=factura`);
                          }}
                        >
                          ↗
                        </button>
                        <iframe
                          src={`/api/gastos/voucher?id=${activeExpense.cr168_reportedegastosid}&type=factura`}
                          title="Comprobante PDF (Adjunto del Buzón)"
                          className="pdf-preview-iframe"
                          style={{ width: '100%', height: '100%', border: 'none', minHeight: '340px', borderRadius: '12px' }}
                        />
                      </>
                    ) : (
                      <div className="no-image-text">
                        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                          <circle cx="8.5" cy="8.5" r="1.5"/>
                          <polyline points="21 15 16 10 5 21"/>
                        </svg>
                        <p>No hay imagen disponible para este comprobante</p>
                      </div>
                    )}
                  </div>
                  <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', textAlign: 'center', maxWidth: '90%' }}>
                    {activeExpense.cr168_imagendelcomprobante_url
                      ? 'Haz clic sobre la imagen para activar/desactivar el zoom de lupa. Haz clic en ↗ para ver en pantalla completa.'
                      : (activeExpense.cr168_voucher_propina_name || activeExpense.cr168_voucher_desembolso || activeExpense.cr168_voucher_desembolso_name || (activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[Factura Correo]')))
                      ? 'Previsualizando Comprobante PDF (Adjunto del Buzón). Haz clic en ↗ para abrir en nueva pestaña.'
                      : ''}
                  </span>

                  {/* Tarjeta de Descarga de Archivo XML (SUNAT UBL 2.1) */}
                  {(() => {
                    const hasXmlInColumn = Boolean(
                      activeExpense.cr168_archivo_xml_name ||
                      activeExpense.cr168_archivo_xml
                    );
                    const xmlMatchInDetalle = activeExpense.cr168_detalle?.match(/\(XML:\s*([^)]+)\)/i);
                    const hasXmlAttachment = Boolean(
                      hasXmlInColumn ||
                      xmlMatchInDetalle ||
                      drawerHasXml
                    );

                    if (!hasXmlAttachment) return null;

                    const xmlDisplayFileName = (
                      activeExpense.cr168_archivo_xml_name
                        ? activeExpense.cr168_archivo_xml_name
                        : xmlMatchInDetalle
                        ? xmlMatchInDetalle[1].trim()
                        : activeExpense.cr168_voucher_propina_name
                        ? activeExpense.cr168_voucher_propina_name.replace(/\.pdf$/i, '.xml')
                        : activeExpense.cr168_voucher_desembolso_name
                        ? activeExpense.cr168_voucher_desembolso_name.replace(/\.pdf$/i, '.xml')
                        : `${activeExpense.cr168_rucdelcomercio || 'factura'}-${activeExpense.cr168_numerodecomprobante || activeExpense.cr168_reportedegastosid}.xml`
                    );

                    return (
                      <section
                        aria-label="Archivo XML del comprobante electrónico"
                        style={{
                          width: '100%',
                          marginTop: '1rem',
                          padding: '0.85rem 1rem',
                          borderRadius: '10px',
                          backgroundColor: '#f8fafc',
                          border: '1px solid #e2e8f0',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.75rem',
                          flexWrap: 'wrap',
                          boxSizing: 'border-box'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', minWidth: '180px', flex: '1 1 200px' }}>
                          <div
                            style={{
                              width: '38px',
                              height: '38px',
                              borderRadius: '8px',
                              backgroundColor: '#ffedd5',
                              color: '#ea580c',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              flexShrink: 0
                            }}
                            aria-hidden="true"
                          >
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <polyline points="16 18 22 12 16 6" />
                              <polyline points="8 6 2 12 8 18" />
                            </svg>
                          </div>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                              <span
                                style={{
                                  fontWeight: 600,
                                  fontSize: '0.82rem',
                                  color: 'var(--text-primary, #0f172a)',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  maxWidth: '240px',
                                  display: 'inline-block'
                                }}
                                title={xmlDisplayFileName}
                              >
                                {xmlDisplayFileName}
                              </span>
                              <span
                                style={{
                                  fontSize: '0.68rem',
                                  fontWeight: 700,
                                  padding: '1px 6px',
                                  borderRadius: '4px',
                                  backgroundColor: '#fed7aa',
                                  color: '#9a3412',
                                  textTransform: 'uppercase',
                                  letterSpacing: '0.5px'
                                }}
                              >
                                XML UBL 2.1
                              </span>
                            </div>
                            <p style={{ margin: '2px 0 0', fontSize: '0.72rem', color: 'var(--text-secondary, #64748b)' }}>
                              Comprobante electrónico SUNAT
                            </p>
                          </div>
                        </div>

                        <a
                          href={`/api/gastos/xml?id=${activeExpense.cr168_reportedegastosid}`}
                          download={xmlDisplayFileName}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '0.4rem',
                            padding: '0.45rem 0.85rem',
                            fontSize: '0.78rem',
                            fontWeight: 600,
                            backgroundColor: '#ffffff',
                            color: '#0f172a',
                            border: '1px solid #cbd5e1',
                            borderRadius: '6px',
                            textDecoration: 'none',
                            whiteSpace: 'nowrap',
                            cursor: 'pointer',
                            transition: 'all 0.15s ease-in-out',
                            flexShrink: 0
                          }}
                          title="Descargar archivo XML oficial SUNAT"
                          aria-label={`Descargar archivo XML ${xmlDisplayFileName}`}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                            <polyline points="7 10 12 15 17 10" />
                            <line x1="12" y1="15" x2="12" y2="3" />
                          </svg>
                          <span>Descargar XML</span>
                        </a>
                      </section>
                    );
                  })()}

                  {/* Voucher de Propina (Cargado desde Dataverse para consumos de restaurantes) */}
                  {activeExpense.cr168_voucher_propina && 
                   !((activeExpense.cr168_detalle && activeExpense.cr168_detalle.includes('[Factura Correo]')) || (activeExpense.cr168_titulodegasto && activeExpense.cr168_titulodegasto.startsWith('[Factura]'))) && (
                    <div style={{ width: '100%', marginTop: '1.5rem', display: 'flex', flexDirection: 'column', gap: '0.5rem', alignItems: 'center' }}>
                      <span className="info-label" style={{ alignSelf: 'flex-start', fontWeight: 'bold' }}>
                        Voucher de Propina (Cargada desde Dataverse)
                      </span>
                      <div 
                        className="comprobante-preview-box"
                        onMouseMove={handleMouseMovePropina}
                        onMouseLeave={() => {
                          if (isZoomedPropina) {
                            setIsZoomedPropina(false);
                            setZoomPosPropina({ x: 50, y: 50 });
                          }
                        }}
                      >
                        <button
                          type="button"
                          className="btn-expand-floating"
                          title="Ver en pantalla completa (nueva pestaña)"
                          onClick={() => {
                            window.open(`/api/gastos/imagen?id=${activeExpense.cr168_reportedegastosid}&column=propina`);
                          }}
                        >
                          ↗
                        </button>
                        <img
                          src={`/api/gastos/imagen?id=${activeExpense.cr168_reportedegastosid}&column=propina`}
                          alt="Voucher de Propina"
                          className={`comprobante-img ${isZoomedPropina ? 'zoomed' : ''}`}
                          style={isZoomedPropina ? {
                            transform: 'scale(2.2)',
                            transformOrigin: `${zoomPosPropina.x}% ${zoomPosPropina.y}%`
                          } : {}}
                          onClick={() => setIsZoomedPropina(!isZoomedPropina)}
                        />
                      </div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', textAlign: 'center', maxWidth: '90%' }}>
                        Haz clic sobre la imagen para activar/desactivar el zoom de lupa. Haz clic en <strong>↗</strong> para ver en pantalla completa.
                      </span>
                    </div>
                  )}

                  {/* Foto de Evidencia (Cargada desde Dataverse) */}
                  {(activeExpense.cr168_foto_evidencia || activeExpense.cr168_foto_evidencia_url || activeExpense.cr168_foto_evidenciaid) && (
                    <div style={{ width: '100%', marginTop: '1.5rem', display: 'flex', flexDirection: 'column', gap: '0.5rem', alignItems: 'center' }}>
                      <span className="info-label" style={{ alignSelf: 'flex-start', fontWeight: 'bold' }}>
                        Foto de Evidencia (Cargada desde Dataverse)
                      </span>
                      <div 
                        className="comprobante-preview-box"
                        onMouseMove={handleMouseMoveEvidencia}
                        onMouseLeave={() => {
                          if (isZoomedEvidencia) {
                            setIsZoomedEvidencia(false);
                            setZoomPosEvidencia({ x: 50, y: 50 });
                          }
                        }}
                      >
                        <button
                          type="button"
                          className="btn-expand-floating"
                          title="Ver en pantalla completa (nueva pestaña)"
                          onClick={() => {
                            window.open(`/api/gastos/imagen?id=${activeExpense.cr168_reportedegastosid}&column=evidencia`);
                          }}
                        >
                          ↗
                        </button>
                        <img
                          src={`/api/gastos/imagen?id=${activeExpense.cr168_reportedegastosid}&column=evidencia`}
                          alt="Foto de Evidencia"
                          className={`comprobante-img ${isZoomedEvidencia ? 'zoomed' : ''}`}
                          style={isZoomedEvidencia ? {
                            transform: 'scale(2.2)',
                            transformOrigin: `${zoomPosEvidencia.x}% ${zoomPosEvidencia.y}%`
                          } : {}}
                          onClick={() => setIsZoomedEvidencia(!isZoomedEvidencia)}
                        />
                      </div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', textAlign: 'center', maxWidth: '90%' }}>
                        Haz clic sobre la imagen para activar/desactivar el zoom de lupa. Haz clic en <strong>↗</strong> para ver en pantalla completa.
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <footer className="drawer-footer">
                <button type="button" className="btn btn-secondary" onClick={() => setActiveExpense(null)}>
                  Cancelar
                </button>
                <button type="submit" className="btn btn-primary" disabled={isUpdating}>
                  {isUpdating ? 'Guardando...' : 'Guardar Cambios'}
                </button>
              </footer>
            </form>
          </div>
        </div>
      )}

      {/* Modal de Desembolso */}
      {showDisburseModal && (
        <div 
          className="modal-overlay" 
          onClick={() => !isDisbursing && setShowDisburseModal(false)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="disburse-modal-title"
        >
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div>
              <h2 id="disburse-modal-title" className="modal-title">Generar Desembolso</h2>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                Se cambiará el estado de <strong>{selectedIds.length}</strong> {selectedIds.length === 1 ? 'gasto seleccionado' : 'gastos seleccionados'} a <strong>Desembolsado</strong>.
              </p>
            </div>

            <label className="file-drop-area">
              <input
                type="file"
                accept="image/*,application/pdf"
                disabled={isDisbursing}
                onChange={async (e) => {
                  if (e.target.files && e.target.files[0]) {
                    const rawFile = e.target.files[0];
                    if (rawFile.size > 50 * 1024 * 1024) {
                      alert('El archivo del comprobante supera el límite permitido de 50 MB.');
                      e.target.value = '';
                      setDisburseFile(null);
                      return;
                    }
                    // Optimizar imagen en el cliente si es fotográfica y pesada
                    const processed = await compressImageIfNeeded(rawFile);
                    setDisburseFile(processed);
                  }
                }}
              />
              <svg className="file-icon" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                <polyline points="17 8 12 3 7 8"/>
                <line x1="12" y1="3" x2="12" y2="15"/>
              </svg>
              <strong style={{ fontSize: '0.95rem', color: 'var(--text-primary)' }}>
                {disburseFile ? 'Archivo seleccionado' : 'Adjuntar comprobante de desembolso'}
              </strong>
              <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                {disburseFile ? 'Haz clic para cambiar el archivo' : 'Soporta imágenes y PDF (Optimización automática > 4MB)'}
              </span>
              {disburseFile && (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.35rem', marginTop: '0.35rem' }}>
                  <div className="file-name-text">
                    {disburseFile.name} ({Math.round(disburseFile.size / 1024)} KB)
                  </div>
                  {disburseFile.size > 3.5 * 1024 * 1024 && (
                    <span style={{ fontSize: '0.75rem', color: '#2563eb', backgroundColor: '#eff6ff', padding: '2px 8px', borderRadius: '4px', fontWeight: 500 }}>
                      ⚡ Archivo pesado: Se transferirá y optimizará automáticamente sin límite de tamaño.
                    </span>
                  )}
                </div>
              )}
            </label>

            <div style={{ margin: '0.85rem 0 0.5rem 0' }}>
              <label htmlFor="disburse-id-input" style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-primary)', marginBottom: '0.3rem' }}>
                ID de Desembolso / Operación (Opcional)
              </label>
              <input
                id="disburse-id-input"
                type="text"
                className="form-input"
                placeholder="Ej. 02001429 (si se omite, la IA intentará extraerlo)"
                value={disburseIdManual}
                onChange={(e) => setDisburseIdManual(e.target.value)}
                disabled={isDisbursing}
                style={{ fontSize: '0.85rem', width: '100%', boxSizing: 'border-box' }}
              />
              <span style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', marginTop: '0.25rem', display: 'block' }}>
                Se asignará a los {selectedIds.length} gastos seleccionados. Si se deja en blanco, la IA intentará extraerlo del comprobante.
              </span>
            </div>

            {isDisbursing && disburseStatus && (
              <div 
                role="status" 
                aria-live="polite" 
                style={{ fontSize: '0.85rem', color: 'var(--primary-color, #2563eb)', textAlign: 'center', marginTop: '0.5rem', fontWeight: 500 }}
              >
                ⏳ {disburseStatus}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', marginTop: '0.75rem' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowDisburseModal(false)}
                disabled={isDisbursing}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-success"
                onClick={handleConfirmDisburse}
                disabled={!disburseFile || isDisbursing}
              >
                {isDisbursing ? 'Procesando...' : 'Confirmar'}
              </button>
            </div>
          </div>
        </div>
      )}
          </div>
        </>
      )}

        {activeModule === 'prestamos' && !prestamosDesbloqueado && (
          <AccessCodeGate
            title="Ingresar código"
            subtitle="Préstamos es una sección protegida"
            expectedCode={PRESTAMOS_ACCESS_CODE}
            onUnlock={() => setPrestamosDesbloqueado(true)}
          />
        )}

        {activeModule === 'prestamos' && prestamosDesbloqueado && (
          <>
            {/* Barra de Subpestañas */}
            <nav className="subtabs-navigation">
              <div className="subtabs-inner">
                <div className="subtabs-left-group">
                  <button
                    type="button"
                    className={`subtab-btn ${prestamosSubTab === 'tabla' ? 'active' : ''}`}
                    onClick={() => setPrestamosSubTab('tabla')}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2"/>
                      <line x1="3" y1="9" x2="21" y2="9"/>
                      <line x1="3" y1="15" x2="21" y2="15"/>
                      <line x1="9" y1="3" x2="9" y2="21"/>
                    </svg>
                    <span>Tabla de Préstamos</span>
                  </button>
                  <button
                    type="button"
                    className={`subtab-btn ${prestamosSubTab === 'estadisticas' ? 'active' : ''}`}
                    onClick={() => setPrestamosSubTab('estadisticas')}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="20" x2="18" y2="10"/>
                      <line x1="12" y1="20" x2="12" y2="4"/>
                      <line x1="6" y1="20" x2="6" y2="14"/>
                    </svg>
                    <span>Estadísticas Préstamos</span>
                  </button>
                </div>

                <div className="subtabs-right-group" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <button
                    type="button"
                    className="sync-invoices-btn"
                    onClick={fetchLoans}
                    title="Sincronizar datos de préstamos desde Dataverse"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polyline points="23 4 23 10 17 10"/>
                      <polyline points="1 20 1 14 7 14"/>
                      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>
                    </svg>
                    <span>Sincronizar Dataverse</span>
                  </button>

                  <div className="token-status-badge">
                    <span className="status-dot" style={{ backgroundColor: '#10b981' }}></span>
                    <span>Dataverse Activo</span>
                  </div>
                </div>
              </div>
            </nav>

            <div className="loans-module-container">

            {/* Banner de Alerta Crítica (Hoy o Cierre de Mes) */}
            {!hideTodayAlert && (
              todayAlertLoans.length > 0 ? (
                <div className="loans-alert-banner">
                  <span className="alert-icon" aria-hidden="true">!</span>
                  <div className="alert-content">
                    <strong>Cobros de Hoy ({formatDisplayDate(todayStr)}):</strong>{' '}
                    {todayAlertLoans.length} {todayAlertLoans.length === 1 ? 'cuota programada' : 'cuotas programadas'} por un total de S/ {todayAlertLoans.reduce((sum, c) => sum + (c.cr168_monto || 0), 0).toLocaleString('es-PE', { minimumFractionDigits: 2 })} ({Array.from(new Set(todayAlertLoans.map(c => c.colaborador))).join(', ')})
                  </div>
                  <button type="button" className="alert-close-btn" onClick={() => setHideTodayAlert(true)} aria-label="Cerrar alerta">×</button>
                </div>
              ) : finDeMesAlertLoans.length > 0 ? (
                <div className="loans-alert-banner" style={{ background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.2)', color: '#b45309' }}>
                  <span className="alert-icon" aria-hidden="true">!</span>
                  <div className="alert-content">
                    <strong>Corte de Planilla ({currentMonthSpanish}):</strong>{' '}
                    {finDeMesAlertLoans.length} {finDeMesAlertLoans.length === 1 ? 'cobro programado' : 'cobros programados'} por un total de S/ {finDeMesAlertLoans.reduce((sum, c) => sum + (c.cr168_monto || 0), 0).toLocaleString('es-PE', { minimumFractionDigits: 2 })} ({Array.from(new Set(finDeMesAlertLoans.map(c => c.colaborador))).join(', ')}) • Faltan {daysToCierreMes} días
                  </div>
                  <button type="button" className="alert-close-btn" style={{ color: '#b45309' }} onClick={() => setHideTodayAlert(true)} aria-label="Cerrar alerta">×</button>
                </div>
              ) : null
            )}

            {/* KPI Dashboard */}
            <div className="kpis-grid">
              <div className="kpi-card">
                <div className="kpi-header">
                  <span className="kpi-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>
                    </svg>
                  </span>
                  <span className="kpi-label">Total Activo Prestado</span>
                </div>
                <span className="kpi-value">
                  S/ {loans.filter(l => l.cr168_estadoprestamo === 'Vigente').reduce((sum, l) => sum + (l.saldoPendiente || 0), 0).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
                <span className="kpi-sub">Saldo total pendiente por cobrar</span>
              </div>

              <div className="kpi-card">
                <div className="kpi-header">
                  <span className="kpi-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>
                    </svg>
                  </span>
                  <span className="kpi-label">Cobros Pendientes</span>
                </div>
                <span className="kpi-value">
                  {allCuotas.filter(c => c.cr168_estadocuota === 'Pendiente').length} de {allCuotas.length} cuotas
                </span>
                <span className="kpi-sub">Cuotas programadas por descontar</span>
              </div>

              <div className="kpi-card">
                <div className="kpi-header">
                  <span className="kpi-icon">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
                    </svg>
                  </span>
                  <span className="kpi-label">Días para Cierre de Mes (Corte)</span>
                </div>
                <span className="kpi-value">
                  {daysToCierreMes === 0 ? '¡Corte de planilla hoy!' : `${daysToCierreMes} días`}
                </span>
                <span className="kpi-sub">
                  Fecha de corte hábil: <strong>{formatDisplayDate(lastBusinessDayOfMonth.toISOString().split('T')[0])}</strong>
                </span>
              </div>
            </div>

            {/* Fila de Contenido — Tabla Completa Centrada */}
            <div className="loans-content-grid">
              <div className="loans-table-card">
                <div className="loans-table-header">
                  <div>
                    <h3>Lista de Préstamos</h3>
                    <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                      {sortedLoans.length} préstamo(s) registrado(s) • {allCuotas.filter(c => c.cr168_estadocuota === 'Pendiente').length} cuotas por cobrar
                    </span>
                  </div>
                  <div className="loans-filters" style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <select
                      className="loans-select"
                      style={{ fontSize: '0.8rem', padding: '0.35rem 0.5rem' }}
                      value={loanFilterEmpresa}
                      onChange={(e) => setLoanFilterEmpresa(e.target.value)}
                      aria-label="Filtrar por empresa"
                    >
                      <option value="">(Todas las empresas)</option>
                      <option value="BLISSCORP">BLISSCORP</option>
                      <option value="BLISSFARMA">BLISSFARMA</option>
                      <option value="SKINBLISS">SKINBLISS</option>
                    </select>
                    <select
                      className="loans-select"
                      style={{ fontSize: '0.8rem', padding: '0.35rem 0.5rem' }}
                      value={loanFilterEstado}
                      onChange={(e) => setLoanFilterEstado(e.target.value)}
                      aria-label="Filtrar por estado del préstamo"
                    >
                      <option value="">(Todos los estados)</option>
                      <option value="Vigente">Vigente</option>
                      <option value="Liquidado">Liquidado</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => setIsAddLoanModalOpen(true)}
                      style={{
                        backgroundColor: 'var(--navy-900, #0E2A43)',
                        color: '#ffffff',
                        border: 'none',
                        borderRadius: '8px',
                        padding: '0.45rem 0.95rem',
                        fontSize: '0.82rem',
                        fontWeight: '600',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        cursor: 'pointer',
                        boxShadow: '0 2px 4px rgba(14, 42, 67, 0.2)',
                        transition: 'all 0.2s ease'
                      }}
                      title="Registrar nueva solicitud de préstamo"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="12" y1="5" x2="12" y2="19"/>
                        <line x1="5" y1="12" x2="19" y2="12"/>
                      </svg>
                      <span>Registrar Solicitud</span>
                    </button>
                  </div>
                </div>

                {!loansLoaded ? (
                  <div style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2.5rem' }}>
                    Sincronizando con Microsoft Dataverse...
                  </div>
                ) : loansError ? (
                  <div style={{ textAlign: 'center', color: 'var(--danger-color)', padding: '2rem' }}>
                    Error al cargar préstamos: {loansError}
                  </div>
                ) : (
                  <div className="table-responsive">
                    <table className="gastos-table">
                      <thead>
                        <tr>
                          <th style={{ color: '#0369a1' }}>Colaborador / Código</th>
                          <th style={{ color: '#0369a1' }}>Empresa</th>
                          <th style={{ color: '#0369a1' }}>Monto Total</th>
                          <th style={{ color: '#0369a1' }}>Progreso de Cobro</th>
                          <th style={{ color: '#0369a1' }}>Modalidad</th>
                          <th style={{ color: '#0369a1' }}>Desembolso</th>
                          <th style={{ color: '#0369a1' }}>Período Pago</th>
                          <th style={{ color: '#0369a1' }}>Estado</th>
                          <th style={{ color: '#0369a1', textAlign: 'center' }}>Acciones</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedLoans.length === 0 ? (
                          <tr>
                            <td colSpan="9" style={{ textAlign: 'center', color: 'var(--text-secondary)', padding: '2rem' }}>
                              No hay registros de préstamos que coincidan con los filtros.
                            </td>
                          </tr>
                        ) : (
                          sortedLoans.map(loan => {
                            const isExpanded = expandedLoanId === loan.cr168_prestamoid;
                            const hasCuotas = (loan.cuotas || []).length > 0;
                            const hasPendingCuotaThisMonth = (loan.cuotas || []).some(
                              c => c.cr168_estadocuota === 'Pendiente' &&
                                  ((c.cr168_fechaprogramada && c.cr168_fechaprogramada.startsWith(todayStr.substring(0, 7))) ||
                                   (c.cr168_mes && c.cr168_mes.toUpperCase().includes(currentMonthSpanish)))
                            );

                            return (
                              <React.Fragment key={loan.cr168_prestamoid}>
                                <tr style={{ background: hasPendingCuotaThisMonth ? 'rgba(245, 158, 11, 0.03)' : undefined }}>
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column' }}>
                                      <span style={{ fontWeight: '700', color: 'var(--text-primary)' }}>{loan.cr168_colaborador}</span>
                                      <span style={{ fontSize: '0.72rem', color: 'var(--text-tertiary)' }}>{loan.cr168_codigo}</span>
                                    </div>
                                  </td>
                                  <td style={{ color: 'var(--text-secondary)' }}>{loan.cr168_empresa}</td>
                                  <td style={{ fontWeight: '700', color: 'var(--navy-900)' }}>
                                    S/ {(loan.cr168_monto || 0).toLocaleString('es-PE', { minimumFractionDigits: 2 })}
                                  </td>
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                                      <span style={{ fontSize: '0.8rem', fontWeight: '600', color: loan.saldoPendiente > 0 ? '#b45309' : '#15803d' }}>
                                        {loan.cuotasPagadas} de {loan.totalCuotas} cuotas cobradas
                                      </span>
                                      <span style={{ fontSize: '0.74rem', color: 'var(--text-secondary)' }}>
                                        Saldo: S/ {(loan.saldoPendiente || 0).toLocaleString('es-PE', { minimumFractionDigits: 2 })}
                                      </span>
                                    </div>
                                  </td>
                                  <td>
                                    <span style={{ fontSize: '0.82rem', fontWeight: '500' }}>
                                      {loan.cr168_modalidad === 'Pago en Cuotas' ? `Cuotas (${loan.cr168_numerocuotas || 1})` : 'Pago Único'}
                                    </span>
                                  </td>
                                  <td>{formatDisplayDate(loan.cr168_fechadesembolso)}</td>
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.15rem', fontSize: '0.8rem' }}>
                                      <span>Inicio: {formatDisplayDate(loan.cr168_fechainiciopago)}</span>
                                      {loan.cr168_fechafinpago && (
                                        <span style={{ color: 'var(--text-tertiary)', fontSize: '0.75rem' }}>
                                          Fin: {formatDisplayDate(loan.cr168_fechafinpago)}
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td>
                                    <span className={`loans-badge ${loan.cr168_estadoprestamo === 'Vigente' ? 'badge-pending' : 'badge-paid'}`}>
                                      {loan.cr168_estadoprestamo || 'Vigente'}
                                    </span>
                                  </td>
                                  <td>
                                    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '0.4rem' }}>
                                      <button
                                        type="button"
                                        className="loans-action-btn"
                                        onClick={() => setExpandedLoanId(isExpanded ? null : loan.cr168_prestamoid)}
                                        title={isExpanded ? 'Ocultar cronograma de cuotas' : 'Ver cronograma de cuotas'}
                                        aria-expanded={isExpanded}
                                        style={{ fontSize: '0.75rem', padding: '0.25rem 0.5rem', background: isExpanded ? 'var(--navy-100)' : 'var(--bg-hover)', borderRadius: '6px', fontWeight: '600' }}
                                      >
                                        {isExpanded ? '▲ Ocultar' : `▼ Cuotas (${loan.totalCuotas})`}
                                      </button>
                                      <button
                                        type="button"
                                        className="loans-action-btn btn-delete"
                                        onClick={() => handleDeleteLoan(loan.cr168_prestamoid, loan.cr168_codigo)}
                                        title="Eliminar Préstamo de Dataverse"
                                        aria-label={`Eliminar préstamo ${loan.cr168_codigo}`}
                                      >
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                          <polyline points="3 6 5 6 21 6"/>
                                          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
                                          <path d="M10 11v6M14 11v6"/>
                                        </svg>
                                      </button>
                                    </div>
                                  </td>
                                </tr>

                                {/* Fila Expandida: Cronograma Detallado de Cuotas */}
                                {isExpanded && (
                                  <tr style={{ background: 'var(--bg-surface-2)' }}>
                                    <td colSpan="9" style={{ padding: '1rem 1.5rem' }}>
                                      <div style={{ background: '#ffffff', border: '1px solid var(--border-color)', borderRadius: '10px', padding: '1rem', boxShadow: 'var(--shadow-sm)' }}>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
                                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                                            <strong style={{ fontSize: '0.88rem', color: 'var(--navy-900)' }}>
                                              Cronograma de Descuentos en Planilla ({loan.cr168_codigo})
                                            </strong>
                                            {loan.cr168_motivo && loan.cr168_motivo.trim() !== '' && loan.cr168_motivo.trim() !== 'Sin Motivo' && (
                                              <span style={{
                                                fontSize: '0.72rem',
                                                fontWeight: '600',
                                                color: 'var(--navy-900)',
                                                background: 'var(--bg-surface-2, #f0f4f8)',
                                                border: '1px solid var(--border-color)',
                                                borderRadius: '999px',
                                                padding: '0.15rem 0.6rem',
                                                letterSpacing: '0.01em',
                                                whiteSpace: 'nowrap'
                                              }}>
                                                {loan.cr168_motivo}
                                              </span>
                                            )}
                                          </div>
                                          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                                            {loan.cuotasPagadas} de {loan.totalCuotas} cuotas cobradas
                                          </span>
                                        </div>

                                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                                          <thead>
                                            <tr style={{ borderBottom: '1px solid var(--border-color)', color: 'var(--text-secondary)', textAlign: 'left' }}>
                                              <th style={{ padding: '0.4rem 0.5rem' }}>N° Cuota</th>
                                              <th style={{ padding: '0.4rem 0.5rem' }}>Mes</th>
                                              <th style={{ padding: '0.4rem 0.5rem' }}>Fecha Programada</th>
                                              <th style={{ padding: '0.4rem 0.5rem' }}>Monto Cuota</th>
                                              <th style={{ padding: '0.4rem 0.5rem' }}>Estado</th>
                                              <th style={{ padding: '0.4rem 0.5rem', textAlign: 'center' }}>Acción</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {(loan.cuotas || []).map(cuota => {
                                              const isCuotaUpdating = updatingCuotaId === cuota.cr168_tabla2id;
                                              const isCuotaThisMonth = (cuota.cr168_fechaprogramada && cuota.cr168_fechaprogramada.startsWith(todayStr.substring(0, 7))) ||
                                                                       (cuota.cr168_mes && cuota.cr168_mes.toUpperCase().includes(currentMonthSpanish));

                                              return (
                                                <tr
                                                  key={cuota.cr168_tabla2id}
                                                  style={{
                                                    borderBottom: '1px solid var(--border-color)',
                                                    background: isCuotaThisMonth && cuota.cr168_estadocuota === 'Pendiente' ? 'rgba(245, 158, 11, 0.06)' : undefined
                                                  }}
                                                >
                                                  <td style={{ padding: '0.45rem 0.5rem', fontWeight: '600' }}>
                                                    Cuota #{cuota.cr168_numerocuota}
                                                  </td>
                                                  <td style={{ padding: '0.45rem 0.5rem' }}>
                                                    {cuota.cr168_mes}
                                                    {isCuotaThisMonth && cuota.cr168_estadocuota === 'Pendiente' && (
                                                      <span style={{ marginLeft: '0.4rem', fontSize: '0.68rem', background: '#fef3c7', color: '#b45309', padding: '0.1rem 0.35rem', borderRadius: '4px', fontWeight: '700' }}>
                                                        Planilla de este mes
                                                      </span>
                                                    )}
                                                  </td>
                                                  <td style={{ padding: '0.45rem 0.5rem' }}>
                                                    {formatDisplayDate(cuota.cr168_fechaprogramada)}
                                                  </td>
                                                  <td style={{ padding: '0.45rem 0.5rem', fontWeight: '600' }}>
                                                    S/ {(cuota.cr168_monto || 0).toFixed(2)}
                                                  </td>
                                                  <td style={{ padding: '0.45rem 0.5rem' }}>
                                                    <span className={`loans-badge ${cuota.cr168_estadocuota === 'Pendiente' ? 'badge-pending' : 'badge-paid'}`}>
                                                      {cuota.cr168_estadocuota}
                                                    </span>
                                                  </td>
                                                  <td style={{ padding: '0.45rem 0.5rem', textAlign: 'center' }}>
                                                    <button
                                                      type="button"
                                                      className={`loans-action-btn ${cuota.cr168_estadocuota === 'Pendiente' ? 'btn-pay' : ''}`}
                                                      onClick={() => handleToggleCuotaStatus(cuota.cr168_tabla2id, cuota.cr168_estadocuota)}
                                                      disabled={isCuotaUpdating}
                                                      style={{
                                                        fontSize: '0.72rem',
                                                        padding: '0.2rem 0.55rem',
                                                        borderRadius: '6px',
                                                        fontWeight: '600',
                                                        background: cuota.cr168_estadocuota === 'Pendiente' ? 'var(--navy-900)' : 'var(--bg-hover)',
                                                        color: cuota.cr168_estadocuota === 'Pendiente' ? '#ffffff' : 'var(--text-secondary)'
                                                      }}
                                                    >
                                                      {isCuotaUpdating ? '...' : cuota.cr168_estadocuota === 'Pendiente' ? '✓ Marcar Cobrado' : '↺ Desmarcar'}
                                                    </button>
                                                  </td>
                                                </tr>
                                              );
                                            })}
                                          </tbody>
                                        </table>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </React.Fragment>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            {/* Modal Popup para Registrar Solicitud de Préstamo */}
            {isAddLoanModalOpen && (
              <div
                className="modal-overlay"
                onClick={() => setIsAddLoanModalOpen(false)}
                role="dialog"
                aria-modal="true"
                aria-labelledby="modal-add-loan-title"
              >
                <div
                  className="modal-box"
                  onClick={(e) => e.stopPropagation()}
                  style={{ maxWidth: '540px', maxHeight: '90vh', overflowY: 'auto' }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.75rem' }}>
                    <div>
                      <h2 id="modal-add-loan-title" className="modal-title" style={{ margin: 0, fontSize: '1.2rem' }}>
                        Registrar Solicitud en Dataverse
                      </h2>
                      <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', margin: '0.25rem 0 0' }}>
                        Ingrese los datos del préstamo o adelanto para registrarlo en Microsoft Dataverse y generar su cronograma.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setIsAddLoanModalOpen(false)}
                      style={{
                        background: 'none',
                        border: 'none',
                        fontSize: '1.4rem',
                        lineHeight: 1,
                        cursor: 'pointer',
                        color: 'var(--text-tertiary)',
                        padding: '0.25rem'
                      }}
                      aria-label="Cerrar modal"
                    >
                      &times;
                    </button>
                  </div>

                  <form className="loans-form" onSubmit={handleAddLoan} style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginTop: '0.5rem' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                      <div className="loans-form-group">
                        <label>Trabajador *</label>
                        <input
                          type="text"
                          className="loans-input"
                          value={newLoanTrabajador}
                          onChange={(e) => setNewLoanTrabajador(e.target.value)}
                          placeholder="Nombre del trabajador"
                          required
                        />
                      </div>

                      <div className="loans-form-group">
                        <label>Empresa *</label>
                        <select
                          className="loans-select"
                          value={newLoanEmpresa}
                          onChange={(e) => setNewLoanEmpresa(e.target.value)}
                        >
                          <option value="BLISSCORP">BLISSCORP</option>
                          <option value="BLISSFARMA">BLISSFARMA</option>
                          <option value="SKINBLISS">SKINBLISS</option>
                        </select>
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                      <div className="loans-form-group">
                        <label>Monto (S/) *</label>
                        <input
                          type="number"
                          step="0.01"
                          className="loans-input"
                          value={newLoanMonto}
                          onChange={(e) => setNewLoanMonto(e.target.value)}
                          placeholder="0.00"
                          required
                        />
                      </div>

                      <div className="loans-form-group">
                        <label>Motivo</label>
                        <input
                          type="text"
                          className="loans-input"
                          value={newLoanMotivo}
                          onChange={(e) => setNewLoanMotivo(e.target.value)}
                          placeholder="Ej. Salud, Adelanto"
                        />
                      </div>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.85rem' }}>
                      <div className="loans-form-group">
                        <label>Fecha de Desembolso *</label>
                        <input
                          type="date"
                          className="loans-input"
                          value={newLoanFechaDesembolso}
                          onChange={(e) => setNewLoanFechaDesembolso(e.target.value)}
                          required
                        />
                      </div>

                      <div className="loans-form-group">
                        <label>Modalidad de Pago</label>
                        <select
                          className="loans-select"
                          value={newLoanModalidad}
                          onChange={(e) => {
                            const val = e.target.value;
                            setNewLoanModalidad(val);
                            if (val === 'Pago Único') {
                              setNewLoanNumeroCuotas(1);
                            }
                          }}
                        >
                          <option value="Pago Único">Pago Único</option>
                          <option value="Pago en Cuotas">Pago en Cuotas</option>
                        </select>
                      </div>
                    </div>

                    {newLoanModalidad === 'Pago en Cuotas' && (
                      <div className="loans-form-group">
                        <label>Número de Cuotas *</label>
                        <input
                          type="number"
                          min="1"
                          max="60"
                          className="loans-input"
                          value={newLoanNumeroCuotas}
                          onChange={(e) => setNewLoanNumeroCuotas(e.target.value)}
                          placeholder="Ej. 2, 3, 6, 12"
                          required
                        />
                      </div>
                    )}

                    {newLoanModalidad === 'Pago en Cuotas' && (
                      <div style={{ background: 'var(--bg-surface-2, #f7f9fc)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.75rem 1rem' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', cursor: 'pointer', marginBottom: newLoanIncluirGrati ? '0.65rem' : '0' }}>
                          <input
                            type="checkbox"
                            checked={newLoanIncluirGrati}
                            onChange={(e) => setNewLoanIncluirGrati(e.target.checked)}
                            style={{ width: '15px', height: '15px', accentColor: 'var(--primary-color, #2563eb)', cursor: 'pointer' }}
                          />
                          <span style={{ fontSize: '0.85rem', fontWeight: '600', color: 'var(--navy-900)' }}>
                            Incluir descuento en Gratificación
                          </span>
                        </label>
                        {newLoanIncluirGrati && (
                          <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.1rem' }}>
                            <button
                              type="button"
                              onClick={() => setNewLoanTipoGrati('julio')}
                              style={{
                                flex: 1,
                                padding: '0.4rem 0.5rem',
                                fontSize: '0.78rem',
                                fontWeight: '600',
                                borderRadius: '6px',
                                cursor: 'pointer',
                                border: newLoanTipoGrati === 'julio' ? '2px solid var(--primary-color, #2563eb)' : '1px solid var(--border-color)',
                                background: newLoanTipoGrati === 'julio' ? 'var(--primary-color, #2563eb)' : '#ffffff',
                                color: newLoanTipoGrati === 'julio' ? '#ffffff' : 'var(--text-secondary)',
                                transition: 'all 0.15s'
                              }}
                            >
                              🌞 Grati Julio (15/07)
                            </button>
                            <button
                              type="button"
                              onClick={() => setNewLoanTipoGrati('diciembre')}
                              style={{
                                flex: 1,
                                padding: '0.4rem 0.5rem',
                                fontSize: '0.78rem',
                                fontWeight: '600',
                                borderRadius: '6px',
                                cursor: 'pointer',
                                border: newLoanTipoGrati === 'diciembre' ? '2px solid var(--primary-color, #2563eb)' : '1px solid var(--border-color)',
                                background: newLoanTipoGrati === 'diciembre' ? 'var(--primary-color, #2563eb)' : '#ffffff',
                                color: newLoanTipoGrati === 'diciembre' ? '#ffffff' : 'var(--text-secondary)',
                                transition: 'all 0.15s'
                              }}
                            >
                              ❄️ Grati Diciembre (15/12)
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="loans-form-group">
                      <label>Fecha de Inicio de Pago *</label>
                      <input
                        type="date"
                        className="loans-input"
                        value={newLoanFechaInicioPago}
                        onChange={(e) => setNewLoanFechaInicioPago(e.target.value)}
                        required
                      />
                    </div>

                    {newLoanModalidad === 'Pago en Cuotas' && (
                      <div style={{ background: 'var(--bg-surface-2, #f7f9fc)', border: '1px solid var(--border-color)', borderRadius: '8px', padding: '0.75rem 1rem' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={newLoanCustomOn}
                            onChange={(e) => setNewLoanCustomOn(e.target.checked)}
                            style={{ width: '15px', height: '15px', accentColor: 'var(--primary-color, #2563eb)', cursor: 'pointer' }}
                          />
                          <span style={{ fontSize: '0.85rem', fontWeight: '600', color: 'var(--navy-900)' }}>
                            Personalizar montos de las cuotas
                          </span>
                        </label>

                        {newLoanCustomOn && loanSlots.length < 2 && (
                          <p style={{ margin: '0.6rem 0 0', fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                            Indica la fecha de inicio de pago y al menos 2 cuotas para ver el cronograma.
                          </p>
                        )}

                        {loanCustomActive && (
                          <div style={{ marginTop: '0.7rem' }}>
                            <div style={{ maxHeight: '230px', overflowY: 'auto', border: '1px solid var(--border-color)', borderRadius: '6px', background: '#fff' }}>
                              {loanSlots.map((slot, idx) => (
                                <div
                                  key={`${slot.fecha}-${idx}`}
                                  style={{ display: 'grid', gridTemplateColumns: '1.6rem 1fr 7rem', alignItems: 'center', gap: '0.5rem', padding: '0.3rem 0.6rem', borderBottom: idx < loanSlots.length - 1 ? '1px solid var(--border-color)' : 'none' }}
                                >
                                  <span style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)' }}>{idx + 1}</span>
                                  <span style={{ fontSize: '0.8rem', color: 'var(--text-primary)' }}>
                                    {slot.mesNombre}
                                    <span style={{ color: 'var(--text-tertiary)', marginLeft: '0.4rem', fontSize: '0.72rem' }}>{slot.fecha.split('-').reverse().join('/')}</span>
                                  </span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    className="loans-input"
                                    aria-label={`Monto de la cuota ${idx + 1}`}
                                    value={newLoanCustomAmounts[idx] ?? ''}
                                    onChange={(e) => {
                                      const v = e.target.value;
                                      setNewLoanCustomAmounts(prev => prev.map((x, i) => (i === idx ? v : x)));
                                      setNewLoanCustomEdited(prev => prev.map((x, i) => (i === idx ? true : x)));
                                    }}
                                    style={{ padding: '0.25rem 0.4rem', fontSize: '0.8rem', textAlign: 'right' }}
                                  />
                                </div>
                              ))}
                            </div>

                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.6rem' }}>
                              <span style={{ fontSize: '0.8rem', fontWeight: 600, color: loanCustomCheck.ok ? '#15803d' : '#b45309' }}>
                                Suma S/ {(loanCustomSumCents / 100).toFixed(2)} de S/ {((toCents(newLoanMonto) || 0) / 100).toFixed(2)}
                                {loanCustomCheck.ok
                                  ? ' · cuadra ✓'
                                  : loanCustomDiffCents > 0
                                    ? ` · faltan S/ ${(loanCustomDiffCents / 100).toFixed(2)}`
                                    : loanCustomDiffCents < 0
                                      ? ` · sobran S/ ${(Math.abs(loanCustomDiffCents) / 100).toFixed(2)}`
                                      : ' · revisa los montos'}
                              </span>
                              <span style={{ display: 'flex', gap: '0.4rem' }}>
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  style={{ fontSize: '0.74rem', padding: '0.25rem 0.55rem' }}
                                  title="Reparte en partes iguales lo que falta entre las cuotas que no editaste"
                                  disabled={!newLoanCustomEdited.some(e => !e) || !newLoanCustomEdited.some(e => e)}
                                  onClick={() => {
                                    const freeIdx = newLoanCustomEdited.map((e, i) => (e ? -1 : i)).filter(i => i >= 0);
                                    const fixedSum = newLoanCustomAmounts.reduce((acc, v, i) => acc + (newLoanCustomEdited[i] ? (toCents(v) || 0) : 0), 0);
                                    const rest = (toCents(newLoanMonto) || 0) - fixedSum;
                                    if (freeIdx.length === 0 || rest <= 0) return;
                                    const parts = splitEqualCents(rest, freeIdx.length);
                                    setNewLoanCustomAmounts(prev => prev.map((v, i) => {
                                      const k = freeIdx.indexOf(i);
                                      return k >= 0 ? (parts[k] / 100).toFixed(2) : v;
                                    }));
                                  }}
                                >
                                  Repartir lo restante
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  style={{ fontSize: '0.74rem', padding: '0.25rem 0.55rem' }}
                                  title="Volver a partes iguales"
                                  onClick={() => {
                                    const parts = splitEqualCents(toCents(newLoanMonto) || 0, loanSlots.length);
                                    setNewLoanCustomAmounts(parts.map(c => (c / 100).toFixed(2)));
                                    setNewLoanCustomEdited(parts.map(() => false));
                                  }}
                                >
                                  Restablecer
                                </button>
                              </span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.75rem', marginTop: '0.5rem', paddingTop: '0.75rem', borderTop: '1px solid var(--border-color)' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => setIsAddLoanModalOpen(false)}
                      >
                        Cancelar
                      </button>
                      <button
                        type="submit"
                        className="btn"
                        disabled={isSavingLoan || (newLoanCustomOn && newLoanModalidad === 'Pago en Cuotas' && !loanCustomCheck.ok)}
                        title={newLoanCustomOn && !loanCustomCheck.ok ? 'La suma de las cuotas debe coincidir con el monto del préstamo' : undefined}
                        style={{
                          opacity: (newLoanCustomOn && newLoanModalidad === 'Pago en Cuotas' && !loanCustomCheck.ok) ? 0.5 : 1,
                          backgroundColor: 'var(--navy-900, #0E2A43)',
                          color: '#ffffff',
                          fontWeight: '600',
                          padding: '0.55rem 1.25rem'
                        }}
                      >
                        {isSavingLoan ? 'Guardando en Dataverse...' : '➕ Registrar Préstamo'}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            )}
            </div>
          </>
        )}

        {activeModule === 'proveedores' && (
          <div className="placeholder-module-screen">
            <div className="placeholder-card">
              <svg className="placeholder-icon" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
                <polyline points="9 22 9 12 15 12 15 22"/>
              </svg>
              <h2>Portal Proveedores</h2>
              <p className="status-text">En proceso</p>
            </div>
          </div>
        )}

        {activeModule === 'cxc' && <CxcModule />}

        {activeModule === 'rindeviajes' && <RindeViajesModule />}

        {activeModule === 'rindeplanes' && (
          <div className="placeholder-module-screen">
            <div className="placeholder-card">
              <svg className="placeholder-icon" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="4" width="18" height="18" rx="2"/>
                <line x1="16" y1="2" x2="16" y2="6"/>
                <line x1="8" y1="2" x2="8" y2="6"/>
                <line x1="3" y1="10" x2="21" y2="10"/>
              </svg>
              <h2>Panel Rindeplanes</h2>
              <p className="status-text">Próximamente</p>
            </div>
          </div>
        )}

        {activeModule === 'atribucion' && <AtribucionModule />}

        {activeModule === 'cabify-taxi' && <CabifyMobilityModule key="cabify-taxi" group="taxi" />}
        {activeModule === 'cabify-delivery' && <CabifyMobilityModule key="cabify-delivery" group="delivery" />}
      </main>
    </div>
  );
}
