// Tenant-scoped workshop profile and service catalog helpers.
import { supabase } from './supabase-client.js';
import { t, normalizeLocale, normalizeCurrency } from './i18n.js';

export const DEFAULT_STORE_SETTINGS = {
  NAME: 'BRKH Denim',
  SLUG: '',
  ADDRESS: '',
  ADMIN_PHONE: '',
  TAGLINE: 'Reparasi, Vermak & Custom Pakaian',
  OPENING_HOURS: 'Senin - Sabtu, 09.00 - 17.00',
  LOGO: '',
  DAILY_CAPACITY_MINUTES: 480,
  LOCALE: 'id',
  CURRENCY: 'IDR',
  TIMEZONE: 'Asia/Jakarta',
  TICKET_PREFIX: 'MND',
  NOTIFICATION_EMAIL: '',
  EMBED_ENABLED: false,
  EMBED_ALLOW_ALL_HTTPS: false,
  EMBED_ALLOWED_DOMAINS: [],
  EMBED_DEFAULT_MODE: 'both',
  EMBED_DEFAULT_THEME: 'auto',
  EMBED_DEFAULT_LOCALE: '',
};

const TENANT_COLUMNS =
  'id,slug,name,address,admin_phone,notification_email,tagline,opening_hours,logo_data_url,daily_capacity_minutes,locale,currency,timezone,ticket_prefix,embed_enabled,embed_allow_all_https,embed_allowed_domains,embed_default_mode,embed_default_theme,embed_default_locale';

const VALID_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const VALID_WILDCARD_HOST_RE = /^\*\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeEmbedOriginInput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.length > 200 || /[\s;"'<>\\]/.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();

  if (lower.startsWith('https://*.')) {
    const rest = lower.slice('https://'.length).replace(/\/.*$/, '');
    const parts = rest.split(':');
    if (parts.length > 2) return null;
    const [hostPart, portPart] = parts;
    if (!VALID_WILDCARD_HOST_RE.test(hostPart)) return null;
    if (portPart !== undefined) {
      if (!/^\d{1,5}$/.test(portPart)) return null;
      const portNum = Number(portPart);
      if (portNum < 1 || portNum > 65535) return null;
      return `https://${hostPart}:${portNum}`;
    }
    return `https://${hostPart}`;
  }

  try {
    const parsed = new URL(lower);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === 'https:') {
      if (!VALID_HOSTNAME_RE.test(parsed.hostname)) return null;
      return parsed.origin.toLowerCase();
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return parsed.origin.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

export function parseEmbedAllowedDomainsText(text) {
  const lines = String(text || '')
    .split(/[\r\n,]+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const seen = new Set();
  const domains = [];
  for (const raw of lines) {
    const normalized = normalizeEmbedOriginInput(raw);
    if (!normalized) {
      return { ok: false, errorKey: 'settings.embedDomainInvalid', invalidValue: raw, domains: [] };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      domains.push(normalized);
    }
  }

  if (domains.length > 20) {
    return { ok: false, errorKey: 'settings.embedDomainLimit', invalidValue: '', domains: [] };
  }
  return { ok: true, errorKey: '', invalidValue: '', domains };
}

export function mapTenantToSettings(data) {
  if (!data) return { ...DEFAULT_STORE_SETTINGS };
  const rawDomains = Array.isArray(data.embed_allowed_domains)
    ? data.embed_allowed_domains.map(normalizeEmbedOriginInput).filter(Boolean)
    : [];
  const embedMode = ['both', 'intake', 'track'].includes(data.embed_default_mode)
    ? data.embed_default_mode
    : 'both';
  const embedTheme = ['auto', 'light', 'dark'].includes(data.embed_default_theme)
    ? data.embed_default_theme
    : 'auto';
  const embedLocale = data.embed_default_locale === 'id' || data.embed_default_locale === 'en'
    ? data.embed_default_locale
    : '';
  return {
    NAME: data.name || DEFAULT_STORE_SETTINGS.NAME,
    SLUG: data.slug || '',
    ADDRESS: data.address || '',
    ADMIN_PHONE: data.admin_phone || '',
    NOTIFICATION_EMAIL: String(data.notification_email || '').trim().toLowerCase(),
    TAGLINE: data.tagline || '',
    OPENING_HOURS: data.opening_hours || '',
    LOGO: /^data:image\/(?:png|jpeg|webp);base64,/.test(data.logo_data_url || '') ? data.logo_data_url : '',
    DAILY_CAPACITY_MINUTES:
      Number.isInteger(data.daily_capacity_minutes) && data.daily_capacity_minutes > 0
        ? data.daily_capacity_minutes
        : DEFAULT_STORE_SETTINGS.DAILY_CAPACITY_MINUTES,
    LOCALE: normalizeLocale(data.locale || DEFAULT_STORE_SETTINGS.LOCALE),
    CURRENCY: normalizeCurrency(data.currency || DEFAULT_STORE_SETTINGS.CURRENCY),
    TIMEZONE: String(data.timezone || DEFAULT_STORE_SETTINGS.TIMEZONE).trim() || DEFAULT_STORE_SETTINGS.TIMEZONE,
    TICKET_PREFIX:
      String(data.ticket_prefix || DEFAULT_STORE_SETTINGS.TICKET_PREFIX)
        .trim()
        .toUpperCase() || DEFAULT_STORE_SETTINGS.TICKET_PREFIX,
    EMBED_ENABLED: Boolean(data.embed_enabled),
    EMBED_ALLOW_ALL_HTTPS: Boolean(data.embed_allow_all_https),
    EMBED_ALLOWED_DOMAINS: rawDomains,
    EMBED_DEFAULT_MODE: embedMode,
    EMBED_DEFAULT_THEME: embedTheme,
    EMBED_DEFAULT_LOCALE: embedLocale,
  };
}

export async function fetchStoreSettings(tenantId) {
  if (!tenantId) return { ...DEFAULT_STORE_SETTINGS };
  const { data, error } = await supabase
    .from('tenants')
    .select(TENANT_COLUMNS)
    .eq('id', tenantId)
    .maybeSingle();
  if (error) throw error;
  return mapTenantToSettings(data);
}

export async function persistStoreSettings(tenantId, s) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const normalizedNotifEmail = String(s.NOTIFICATION_EMAIL || '').trim().toLowerCase() || null;
  const cleanDomains = Array.isArray(s.EMBED_ALLOWED_DOMAINS)
    ? Array.from(new Set(s.EMBED_ALLOWED_DOMAINS.map(normalizeEmbedOriginInput).filter(Boolean))).slice(0, 20)
    : [];
  const embedMode = ['both', 'intake', 'track'].includes(s.EMBED_DEFAULT_MODE)
    ? s.EMBED_DEFAULT_MODE
    : 'both';
  const embedTheme = ['auto', 'light', 'dark'].includes(s.EMBED_DEFAULT_THEME)
    ? s.EMBED_DEFAULT_THEME
    : 'auto';
  const embedLocale = s.EMBED_DEFAULT_LOCALE === 'id' || s.EMBED_DEFAULT_LOCALE === 'en'
    ? s.EMBED_DEFAULT_LOCALE
    : null;
  const payload = {
    name: s.NAME,
    address: s.ADDRESS,
    admin_phone: s.ADMIN_PHONE,
    notification_email: normalizedNotifEmail,
    tagline: s.TAGLINE,
    opening_hours: s.OPENING_HOURS,
    logo_data_url: s.LOGO || null,
    daily_capacity_minutes: s.DAILY_CAPACITY_MINUTES,
    locale: normalizeLocale(s.LOCALE || DEFAULT_STORE_SETTINGS.LOCALE),
    currency: normalizeCurrency(s.CURRENCY || DEFAULT_STORE_SETTINGS.CURRENCY),
    timezone: String(s.TIMEZONE || DEFAULT_STORE_SETTINGS.TIMEZONE).trim() || DEFAULT_STORE_SETTINGS.TIMEZONE,
    ticket_prefix:
      String(s.TICKET_PREFIX || DEFAULT_STORE_SETTINGS.TICKET_PREFIX)
        .trim()
        .toUpperCase() || DEFAULT_STORE_SETTINGS.TICKET_PREFIX,
    embed_enabled: Boolean(s.EMBED_ENABLED),
    embed_allow_all_https: Boolean(s.EMBED_ALLOW_ALL_HTTPS),
    embed_allowed_domains: cleanDomains,
    embed_default_mode: embedMode,
    embed_default_theme: embedTheme,
    embed_default_locale: embedLocale,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from('tenants').update(payload).eq('id', tenantId);
  if (error) throw error;
}

export function applyStoreIdentity(doc, settings) {
  doc.querySelectorAll('[data-store-name]').forEach((el) => {
    el.textContent = settings.NAME;
  });
  doc.querySelectorAll('[data-store-address]').forEach((el) => {
    el.textContent = settings.ADDRESS;
  });
  doc.querySelectorAll('[data-store-tagline]').forEach((el) => {
    el.textContent = settings.TAGLINE;
  });
  doc.querySelectorAll('[data-store-hours]').forEach((el) => {
    el.textContent = settings.OPENING_HOURS;
  });
  doc.querySelectorAll('[data-store-phone]').forEach((el) => {
    el.textContent = settings.ADMIN_PHONE;
  });
  doc.querySelectorAll('[data-store-logo]').forEach((el) => {
    if (settings.LOGO) {
      el.classList.remove('mt-brand-tile');
      el.innerHTML = '';
      const img = doc.createElement('img');
      img.src = settings.LOGO;
      img.alt = t('common.logoAlt', { name: settings.NAME });
      img.width = 40;
      img.height = 40;
      img.className = 'w-full h-full object-contain';
      el.appendChild(img);
    } else {
      el.classList.add('mt-brand-tile');
      el.innerHTML = '<img src="/icons/icon-192.png" alt="BRKH Denim" width="40" height="40" class="w-full h-full object-contain" />';
    }
  });
  doc.title = t('tracker.titleStore', { name: settings.NAME });
  if (window.lucide) window.lucide.createIcons();
}

// Soft-disable only; historical orders keep their copied service names.
export async function fetchServices(tenantId) {
  if (!tenantId) return [];
  const { data, error } = await supabase
    .from('services')
    .select('id,tenant_id,name,estimated_minutes,service_category,base_price,is_active,sort_order')
    .eq('tenant_id', tenantId)
    .order('sort_order')
    .order('name');
  if (error) throw error;
  return (data || []).map((svc) => ({
    ...svc,
    base_price: Math.max(0, Number(svc.base_price || 0)),
  }));
}

export async function createService(
  tenantId,
  name,
  estimatedMinutes,
  serviceCategory = 'reparasi',
  basePrice = 0
) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const category = serviceCategory === 'custom' ? 'custom' : 'reparasi';
  const safePrice = Number.isFinite(Number(basePrice)) && Number(basePrice) > 0 ? Number(basePrice) : 0;
  const { data, error } = await supabase
    .from('services')
    .insert({
      tenant_id: tenantId,
      name,
      estimated_minutes: estimatedMinutes,
      service_category: category,
      base_price: safePrice,
      is_active: true,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateService(
  tenantId,
  id,
  name,
  estimatedMinutes,
  serviceCategory = 'reparasi',
  basePrice = 0
) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const category = serviceCategory === 'custom' ? 'custom' : 'reparasi';
  const safePrice = Number.isFinite(Number(basePrice)) && Number(basePrice) > 0 ? Number(basePrice) : 0;
  const { error } = await supabase
    .from('services')
    .update({
      name,
      estimated_minutes: estimatedMinutes,
      service_category: category,
      base_price: safePrice,
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .eq('tenant_id', tenantId);
  if (error) throw error;
}

export async function deactivateService(tenantId, id) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const { error } = await supabase
    .from('services')
    .update({ is_active: false, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('tenant_id', tenantId);
  if (error) throw error;
}

export async function activateService(tenantId, id) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const { error } = await supabase
    .from('services')
    .update({ is_active: true, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('tenant_id', tenantId);
  if (error) throw error;
}

export async function fetchWorkstations(tenantId) {
  if (!tenantId) return [];
  const { data, error } = await supabase
    .from('workstations')
    .select('id,tenant_id,name,sort_order,is_active')
    .eq('tenant_id', tenantId)
    .order('sort_order', { ascending: true })
    .order('name', { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function createWorkstation(tenantId, name, sortOrder = 0) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const { data, error } = await supabase
    .from('workstations')
    .insert({
      tenant_id: tenantId,
      name: String(name || '').trim(),
      sort_order: Number.isInteger(sortOrder) ? sortOrder : 0,
      is_active: true,
    })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateWorkstation(tenantId, id, fields) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const payload = {
    updated_at: new Date().toISOString(),
  };
  if (typeof fields.name === 'string') payload.name = fields.name.trim();
  if (typeof fields.is_active === 'boolean') payload.is_active = fields.is_active;
  if (Number.isInteger(fields.sort_order)) payload.sort_order = fields.sort_order;
  const { error } = await supabase
    .from('workstations')
    .update(payload)
    .eq('id', id)
    .eq('tenant_id', tenantId);
  if (error) throw error;
}

export async function deleteWorkstation(tenantId, id) {
  if (!tenantId) throw new Error(t('common.noActiveTenant'));
  const { error } = await supabase
    .from('workstations')
    .delete()
    .eq('id', id)
    .eq('tenant_id', tenantId);
  if (error) throw error;
}
