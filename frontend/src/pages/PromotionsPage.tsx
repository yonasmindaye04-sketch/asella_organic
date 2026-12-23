/**
 * frontend/src/pages/PromotionsPage.tsx
 * Admin Dashboard — Fixed Discount, Banner Posting & Multi-Channel Notifier
 *
 * Uses the Asella Console design language (clean white/zinc cards, emerald
 * primary accent, crisp section hairlines) and portals modals to document.body
 * so they always render cleanly above the Sidebar and sticky TopHeader.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSelector } from 'react-redux';
import DashboardLayout from '../layouts/DashboardLayout';
import type { RootState } from '../store';
import { api } from '../services/api';
import { useToast } from '../components/ui/ToastProvider';
import ButtonSpinner from '../components/ui/ButtonSpinner';
import PromoAnnouncementBar from '../components/storefront/PromoAnnouncementBar';
import PromoBanner from '../components/storefront/PromoBanner';
import type {
  ActivePromotion,
  PromoPlacement,
  PromoTheme,
} from '../hooks/useActivePromotion';

type PromoStatus = 'draft' | 'scheduled' | 'active' | 'paused' | 'ended';
type BroadcastChannel = 'tma_bell' | 'telegram_channel' | 'telegram_dm' | 'sms';

interface AdminPromotion extends ActivePromotion {
  applies_to_website: boolean;
  applies_to_tma: boolean;
  priority: number;
  usage_limit: number | null;
  used_count: number;
  status: PromoStatus;
  start_at: string | null;
  end_at: string | null;
  created_at: string;
  metrics?: {
    redemption_count: number;
    total_discounted: number;
    broadcast_count: number;
  };
}

interface BroadcastLogRow {
  id: string;
  channel: BroadcastChannel;
  status: 'queued' | 'sending' | 'sent' | 'failed';
  recipient_count: number;
  error_message: string | null;
  sent_at: string | null;
  created_at: string;
}

interface PromotionFormState {
  id?: string;
  title_en: string;
  title_am: string;
  title_or: string;
  subtitle_en: string;
  subtitle_am: string;
  subtitle_or: string;
  cta_label_en: string;
  cta_label_am: string;
  cta_label_or: string;
  cta_url: string;
  fixed_discount_amount: string;
  min_order_amount: string;
  usage_limit: string;
  priority: string;
  applies_to_website: boolean;
  applies_to_tma: boolean;
  placement: PromoPlacement;
  banner_image_url: string;
  banner_theme: PromoTheme;
  dismissible: boolean;
  status: PromoStatus;
  start_at: string;
  end_at: string;
}

const EMPTY_FORM: PromotionFormState = {
  title_en: '',
  title_am: '',
  title_or: '',
  subtitle_en: '',
  subtitle_am: '',
  subtitle_or: '',
  cta_label_en: 'Shop Now',
  cta_label_am: '',
  cta_label_or: '',
  cta_url: '#products',
  fixed_discount_amount: '100',
  min_order_amount: '0',
  usage_limit: '',
  priority: '0',
  applies_to_website: true,
  applies_to_tma: true,
  placement: 'both',
  banner_image_url: '',
  banner_theme: 'forest',
  dismissible: true,
  status: 'active',
  start_at: '',
  end_at: '',
};

const STATUS_DOT: Record<PromoStatus, { dot: string; text: string }> = {
  active: { dot: 'bg-emerald-500', text: 'text-emerald-700' },
  scheduled: { dot: 'bg-sky-500', text: 'text-sky-700' },
  draft: { dot: 'bg-zinc-400', text: 'text-zinc-600' },
  paused: { dot: 'bg-amber-500', text: 'text-amber-700' },
  ended: { dot: 'bg-rose-500', text: 'text-rose-700' },
};

const INPUT_CLS =
  'w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/15 transition';
const LABEL_CLS = 'block text-xs font-semibold text-zinc-700 mb-1.5';

const SectionHeading: React.FC<{ icon: string; children: React.ReactNode }> = ({
  icon,
  children,
}) => (
  <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-zinc-500 after:content-[''] after:flex-1 after:h-px after:bg-zinc-200">
    <span className="material-symbols-outlined text-[15px] text-emerald-600">{icon}</span>
    {children}
  </div>
);

function toDateTimeLocal(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const PromotionsPage: React.FC = () => {
  const { user } = useSelector((state: RootState) => state.auth);
  const { toast } = useToast();

  const [promotions, setPromotions] = useState<AdminPromotion[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | PromoStatus>('all');
  const [meta, setMeta] = useState<{ telegram_channel_configured: boolean; telegram_customers: number }>({
    telegram_channel_configured: false,
    telegram_customers: 0,
  });

  // Editor modal
  const [editorOpen, setEditorOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<PromotionFormState>(EMPTY_FORM);

  // Broadcast modal
  const [broadcastPromo, setBroadcastPromo] = useState<AdminPromotion | null>(null);
  const [broadcastChannels, setBroadcastChannels] = useState<BroadcastChannel[]>(['tma_bell']);
  const [customMessage, setCustomMessage] = useState('');
  const [onlyOptedInSms, setOnlyOptedInSms] = useState(true);
  const [broadcasting, setBroadcasting] = useState(false);
  const [broadcastHistory, setBroadcastHistory] = useState<BroadcastLogRow[]>([]);

  const isAdmin = user?.role === 'admin';

  // Close open modals on Escape and lock background scroll
  useEffect(() => {
    const hasModal = editorOpen || Boolean(broadcastPromo);
    if (!hasModal) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (broadcastPromo) setBroadcastPromo(null);
        else if (editorOpen) setEditorOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [editorOpen, broadcastPromo]);

  const loadPromotions = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<AdminPromotion[]>('/api/promotions');
      if (res.success && Array.isArray(res.data)) {
        setPromotions(res.data);
        const rawMeta = (res as any).meta;
        if (rawMeta) {
          setMeta({
            telegram_channel_configured: Boolean(rawMeta.telegram_channel_configured),
            telegram_customers: Number(rawMeta.telegram_customers ?? 0),
          });
        }
      } else {
        toast('Failed to load promotions', 'error');
      }
    } catch {
      toast('Failed to load promotions', 'error');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    if (isAdmin) void loadPromotions();
    else setLoading(false);
  }, [isAdmin, loadPromotions]);

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setEditorOpen(true);
  };

  const openEdit = (p: AdminPromotion) => {
    setForm({
      id: p.id,
      title_en: p.title_en,
      title_am: p.title_am ?? '',
      title_or: p.title_or ?? '',
      subtitle_en: p.subtitle_en ?? '',
      subtitle_am: p.subtitle_am ?? '',
      subtitle_or: p.subtitle_or ?? '',
      cta_label_en: p.cta_label_en ?? '',
      cta_label_am: p.cta_label_am ?? '',
      cta_label_or: p.cta_label_or ?? '',
      cta_url: p.cta_url ?? '',
      fixed_discount_amount: String(p.fixed_discount_amount),
      min_order_amount: String(p.min_order_amount ?? 0),
      usage_limit: p.usage_limit ? String(p.usage_limit) : '',
      priority: String(p.priority ?? 0),
      applies_to_website: p.applies_to_website,
      applies_to_tma: p.applies_to_tma,
      placement: p.placement,
      banner_image_url: p.banner_image_url ?? '',
      banner_theme: (p.banner_theme as PromoTheme) || 'forest',
      dismissible: p.dismissible,
      status: p.status,
      start_at: toDateTimeLocal(p.start_at),
      end_at: toDateTimeLocal(p.end_at),
    });
    setEditorOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount = Number(form.fixed_discount_amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast('Enter a valid fixed discount amount greater than 0', 'error');
      return;
    }
    if (!form.applies_to_website && !form.applies_to_tma) {
      toast('Enable at least one channel (Website or Mini App)', 'error');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        title_en: form.title_en.trim(),
        title_am: form.title_am.trim() || null,
        title_or: form.title_or.trim() || null,
        subtitle_en: form.subtitle_en.trim() || null,
        subtitle_am: form.subtitle_am.trim() || null,
        subtitle_or: form.subtitle_or.trim() || null,
        cta_label_en: form.cta_label_en.trim() || null,
        cta_label_am: form.cta_label_am.trim() || null,
        cta_label_or: form.cta_label_or.trim() || null,
        cta_url: form.cta_url.trim() || null,
        fixed_discount_amount: amount,
        min_order_amount: Number(form.min_order_amount) || 0,
        usage_limit: form.usage_limit.trim() ? Number(form.usage_limit) : null,
        priority: Number(form.priority) || 0,
        applies_to_website: form.applies_to_website,
        applies_to_tma: form.applies_to_tma,
        placement: form.placement,
        banner_image_url: form.banner_image_url.trim() || null,
        banner_theme: form.banner_theme,
        dismissible: form.dismissible,
        status: form.status,
        start_at: form.start_at ? new Date(form.start_at).toISOString() : null,
        end_at: form.end_at ? new Date(form.end_at).toISOString() : null,
      };

      const res = form.id
        ? await api.patch(`/api/promotions/${form.id}`, payload)
        : await api.post('/api/promotions', payload);

      if (res.success) {
        toast(form.id ? 'Promotion updated' : 'Promotion created', 'success');
        setEditorOpen(false);
        await loadPromotions();
      } else {
        toast(res.error || 'Could not save promotion', 'error');
      }
    } catch {
      toast('Could not save promotion', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleStatus = async (p: AdminPromotion, nextStatus: PromoStatus) => {
    try {
      const res = await api.patch(`/api/promotions/${p.id}/status`, { status: nextStatus });
      if (res.success) {
        toast(`Status changed to ${nextStatus}`, 'success');
        await loadPromotions();
      } else {
        toast(res.error || 'Status update failed', 'error');
      }
    } catch {
      toast('Status update failed', 'error');
    }
  };

  const handleDelete = async (p: AdminPromotion) => {
    if (!window.confirm(`Delete promotion "${p.title_en}"?`)) return;
    try {
      const res = await api.delete(`/api/promotions/${p.id}`);
      if (res.success) {
        toast('Promotion deleted', 'success');
        await loadPromotions();
      } else {
        toast(res.error || 'Delete failed', 'error');
      }
    } catch {
      toast('Delete failed', 'error');
    }
  };

  const openBroadcast = async (p: AdminPromotion) => {
    setBroadcastPromo(p);
    setBroadcastChannels(['tma_bell']);
    setCustomMessage('');
    setBroadcastHistory([]);
    try {
      const res = await api.get<{ broadcasts?: BroadcastLogRow[] }>(`/api/promotions/${p.id}`);
      if (res.success && res.data?.broadcasts) {
        setBroadcastHistory(res.data.broadcasts);
      }
    } catch {
      // ignore
    }
  };

  const toggleBroadcastChannel = (ch: BroadcastChannel) => {
    setBroadcastChannels((prev) =>
      prev.includes(ch) ? prev.filter((item) => item !== ch) : [...prev, ch]
    );
  };

  const handleSendBroadcast = async () => {
    if (!broadcastPromo || broadcastChannels.length === 0) {
      toast('Select at least one notification channel', 'error');
      return;
    }
    setBroadcasting(true);
    try {
      const res = await api.post<{
        results: Array<{ channel: string; status: string; recipientCount: number; error?: string }>;
      }>(`/api/promotions/${broadcastPromo.id}/broadcast`, {
        channels: broadcastChannels,
        custom_message: customMessage.trim() || undefined,
        only_opted_in_sms: onlyOptedInSms,
      });
      if (res.success && res.data?.results) {
        const failed = res.data.results.filter((r) => r.status === 'failed');
        if (failed.length === 0) {
          toast('Promotion posted & notifications sent', 'success');
        } else {
          toast(
            `Some channels failed: ${failed.map((f) => `${f.channel} (${f.error})`).join('; ')}`,
            'error'
          );
        }
        await loadPromotions();
        const detail = await api.get<{ broadcasts?: BroadcastLogRow[] }>(
          `/api/promotions/${broadcastPromo.id}`
        );
        if (detail.success && detail.data?.broadcasts) {
          setBroadcastHistory(detail.data.broadcasts);
        }
      } else {
        toast(res.error || 'Broadcast failed', 'error');
      }
    } catch {
      toast('Broadcast failed', 'error');
    } finally {
      setBroadcasting(false);
    }
  };

  const filtered = useMemo(() => {
    if (filter === 'all') return promotions;
    return promotions.filter((p) => p.status === filter);
  }, [promotions, filter]);

  const kpis = useMemo(() => {
    const activePromo = promotions.find((p) => p.status === 'active');
    const redemptions = promotions.reduce((s, p) => s + Number(p.metrics?.redemption_count ?? 0), 0);
    const totalDiscounted = promotions.reduce((s, p) => s + Number(p.metrics?.total_discounted ?? 0), 0);
    const broadcasts = promotions.reduce((s, p) => s + Number(p.metrics?.broadcast_count ?? 0), 0);
    return {
      activeAmount: activePromo ? activePromo.fixed_discount_amount : 0,
      redemptions,
      totalDiscounted,
      broadcasts,
    };
  }, [promotions]);

  const previewPromo: ActivePromotion = {
    id: form.id || 'preview',
    title_en: form.title_en || 'Weekend Organic Offer',
    title_am: form.title_am || null,
    title_or: form.title_or || null,
    subtitle_en: form.subtitle_en || 'Enjoy an instant fixed discount automatically at checkout.',
    subtitle_am: form.subtitle_am || null,
    subtitle_or: form.subtitle_or || null,
    cta_label_en: form.cta_label_en || 'Shop Now',
    cta_label_am: form.cta_label_am || null,
    cta_label_or: form.cta_label_or || null,
    cta_url: form.cta_url || '#products',
    fixed_discount_amount: Number(form.fixed_discount_amount) || 0,
    min_order_amount: Number(form.min_order_amount) || 0,
    placement: form.placement,
    banner_image_url: form.banner_image_url || null,
    banner_theme: form.banner_theme,
    dismissible: form.dismissible,
    end_at: form.end_at ? new Date(form.end_at).toISOString() : null,
    updated_at: new Date().toISOString(),
    targets: [],
  };

  if (!isAdmin) {
    return (
      <DashboardLayout>
        <div className="max-w-lg mx-auto py-16 px-4 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-zinc-100 text-zinc-500">
            <span className="material-symbols-outlined text-[24px]">lock</span>
          </div>
          <h1 className="text-lg font-bold text-zinc-900">Admin Access Required</h1>
          <p className="text-sm text-zinc-500 mt-1">
            Only administrators can manage fixed discounts, banners, and promotional broadcasts.
          </p>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 space-y-6">
        {/* Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-xl font-extrabold tracking-tight text-zinc-900">
              Promotions &amp; Banners
            </h1>
            <p className="text-[13px] text-zinc-500 mt-0.5">
              Manage fixed ETB discounts, storefront banners, and multi-channel broadcasts.
            </p>
          </div>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-emerald-700 transition cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]">add</span>
            New Promotion
          </button>
        </div>

        {/* KPI Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="rounded-xl border border-zinc-200 bg-white p-4">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Active Discount
              </p>
              <span className="material-symbols-outlined text-[18px] text-emerald-600">
                local_offer
              </span>
            </div>
            <p className="text-2xl font-extrabold text-zinc-900 mt-2">
              {kpis.activeAmount > 0 ? `${kpis.activeAmount.toLocaleString()} ETB` : 'None'}
            </p>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-4">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Orders Discounted
              </p>
              <span className="material-symbols-outlined text-[18px] text-zinc-400">
                shopping_bag
              </span>
            </div>
            <p className="text-2xl font-extrabold text-zinc-900 mt-2">
              {kpis.redemptions.toLocaleString()}
            </p>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-4">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Total Given
              </p>
              <span className="material-symbols-outlined text-[18px] text-zinc-400">
                payments
              </span>
            </div>
            <p className="text-2xl font-extrabold text-zinc-900 mt-2">
              {kpis.totalDiscounted.toLocaleString()} ETB
            </p>
          </div>

          <div className="rounded-xl border border-zinc-200 bg-white p-4">
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                Broadcasts Sent
              </p>
              <span className="material-symbols-outlined text-[18px] text-zinc-400">
                campaign
              </span>
            </div>
            <p className="text-2xl font-extrabold text-zinc-900 mt-2">
              {kpis.broadcasts.toLocaleString()}
            </p>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-200 pb-3">
          {(['all', 'active', 'scheduled', 'draft', 'paused', 'ended'] as const).map((tab) => {
            const active = filter === tab;
            return (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold capitalize transition cursor-pointer ${
                  active
                    ? 'bg-zinc-900 text-white'
                    : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900'
                }`}
              >
                {tab}
              </button>
            );
          })}
        </div>

        {/* List */}
        <div className="space-y-3">
          {loading ? (
            <div className="rounded-xl border border-zinc-200 bg-white p-12 text-center text-sm text-zinc-500">
              Loading promotions...
            </div>
          ) : filtered.length === 0 ? (
            <div className="rounded-xl border border-dashed border-zinc-300 bg-white p-12 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600">
                <span className="material-symbols-outlined text-[24px]">local_offer</span>
              </div>
              <p className="text-sm font-bold text-zinc-900 mt-3">No promotions found</p>
              <p className="text-xs text-zinc-500 mt-1 max-w-sm mx-auto">
                Create a fixed ETB discount to display banners and apply automatic savings on the Website and Telegram Mini App.
              </p>
              <button
                type="button"
                onClick={openCreate}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 transition cursor-pointer"
              >
                <span className="material-symbols-outlined text-[16px]">add</span>
                Create First Promotion
              </button>
            </div>
          ) : (
            filtered.map((p) => {
              const statusStyle = STATUS_DOT[p.status];
              return (
                <div
                  key={p.id}
                  className="rounded-xl border border-zinc-200 bg-white p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center gap-4 hover:border-zinc-300 transition"
                >
                  {p.banner_image_url && (
                    <img
                      src={p.banner_image_url}
                      alt={p.title_en}
                      className="w-full lg:w-28 h-20 object-cover rounded-lg border border-zinc-200 shrink-0"
                    />
                  )}
                  <div className="flex-1 min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span
                        className={`inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider ${statusStyle.text}`}
                      >
                        <span className={`h-2 w-2 rounded-full ${statusStyle.dot}`} />
                        {p.status}
                      </span>
                      <span className="inline-flex items-center rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                        -{p.fixed_discount_amount.toLocaleString()} ETB
                      </span>
                      {p.min_order_amount > 0 && (
                        <span className="text-[11px] font-medium text-zinc-500">
                          Min order: {p.min_order_amount.toLocaleString()} ETB
                        </span>
                      )}
                      <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-400">
                        {p.placement.replace('_', ' ')}
                      </span>
                    </div>

                    <h2 className="text-sm sm:text-base font-bold text-zinc-900 truncate">
                      {p.title_en}
                    </h2>
                    {p.subtitle_en && (
                      <p className="text-xs text-zinc-500 line-clamp-1">{p.subtitle_en}</p>
                    )}

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-500 pt-0.5">
                      <span>
                        Channels:{' '}
                        <strong className="text-zinc-700 font-semibold">
                          {[p.applies_to_website && 'Website', p.applies_to_tma && 'Mini App']
                            .filter(Boolean)
                            .join(' + ')}
                        </strong>
                      </span>
                      <span>
                        Used:{' '}
                        <strong className="text-zinc-700 font-semibold font-mono">
                          {p.used_count}
                          {p.usage_limit ? ` / ${p.usage_limit}` : ''}
                        </strong>
                      </span>
                      <span>
                        Discounted:{' '}
                        <strong className="text-zinc-700 font-semibold font-mono">
                          {Number(p.metrics?.total_discounted ?? 0).toLocaleString()} ETB
                        </strong>
                      </span>
                      {p.end_at && <span>Ends: {new Date(p.end_at).toLocaleString()}</span>}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => openBroadcast(p)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 transition cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[15px]">campaign</span>
                      Notify / Post
                    </button>
                    <button
                      type="button"
                      onClick={() => openEdit(p)}
                      className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 transition cursor-pointer"
                    >
                      Edit
                    </button>
                    {p.status === 'active' ? (
                      <button
                        type="button"
                        onClick={() => handleToggleStatus(p, 'paused')}
                        className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100 transition cursor-pointer"
                      >
                        Pause
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleToggleStatus(p, 'active')}
                        className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 transition cursor-pointer"
                      >
                        Activate
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleDelete(p)}
                      className="rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-semibold text-rose-600 hover:bg-rose-50 transition cursor-pointer"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Create / Edit Modal (portalled to body to escape DashboardLayout stacking context) */}
      {editorOpen &&
        createPortal(
          <div className="fixed inset-0 z-[200] flex items-center justify-center p-4 sm:p-6">
            <div
              className="fixed inset-0 bg-black/50 backdrop-blur-[2px]"
              onClick={() => setEditorOpen(false)}
              aria-hidden="true"
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="promo-editor-title"
              className="relative z-10 flex flex-col w-full max-w-3xl max-h-[90vh] rounded-2xl bg-white border border-zinc-200 shadow-2xl overflow-hidden"
            >
              {/* Modal Header */}
              <div className="flex items-center justify-between px-5 sm:px-6 py-4 border-b border-zinc-200 bg-white shrink-0">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-600 text-white shrink-0">
                    <span className="material-symbols-outlined text-[18px]">local_offer</span>
                  </div>
                  <div className="min-w-0">
                    <h2 id="promo-editor-title" className="text-base font-bold text-zinc-900 truncate">
                      {form.id ? 'Edit Promotion' : 'New Fixed Discount Promotion'}
                    </h2>
                    <p className="text-xs text-zinc-500 truncate">
                      Configure discount rules, banner copy, and schedule.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setEditorOpen(false)}
                  aria-label="Close modal"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 transition cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
              </div>

              {/* Scrollable Form Body */}
              <form id="promotion-editor-form" onSubmit={handleSave} className="flex-1 overflow-y-auto px-5 sm:px-6 py-5 space-y-6">
                {/* Discount Rule */}
                <div className="space-y-3">
                  <SectionHeading icon="sell">Discount Rule</SectionHeading>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                    <div>
                      <label className={LABEL_CLS}>Fixed Discount (ETB) *</label>
                      <input
                        type="number"
                        min="1"
                        step="0.01"
                        required
                        value={form.fixed_discount_amount}
                        onChange={(e) => setForm({ ...form, fixed_discount_amount: e.target.value })}
                        className={`${INPUT_CLS} font-semibold`}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Min Order (ETB)</label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={form.min_order_amount}
                        onChange={(e) => setForm({ ...form, min_order_amount: e.target.value })}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Usage Limit (optional)</label>
                      <input
                        type="number"
                        min="1"
                        placeholder="Unlimited"
                        value={form.usage_limit}
                        onChange={(e) => setForm({ ...form, usage_limit: e.target.value })}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Status</label>
                      <select
                        value={form.status}
                        onChange={(e) => setForm({ ...form, status: e.target.value as PromoStatus })}
                        className={INPUT_CLS}
                      >
                        <option value="draft">Draft</option>
                        <option value="scheduled">Scheduled</option>
                        <option value="active">Active</option>
                        <option value="paused">Paused</option>
                        <option value="ended">Ended</option>
                      </select>
                    </div>
                  </div>
                </div>

                {/* Channels & Placement */}
                <div className="space-y-3">
                  <SectionHeading icon="devices">Channels &amp; Placement</SectionHeading>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={LABEL_CLS}>Apply On</label>
                      <div className="flex flex-col gap-2 pt-1 text-sm text-zinc-700">
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={form.applies_to_website}
                            onChange={(e) => setForm({ ...form, applies_to_website: e.target.checked })}
                            className="h-4 w-4 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                          />
                          Website Storefront
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={form.applies_to_tma}
                            onChange={(e) => setForm({ ...form, applies_to_tma: e.target.checked })}
                            className="h-4 w-4 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                          />
                          Telegram Mini App
                        </label>
                      </div>
                    </div>

                    <div>
                      <label className={LABEL_CLS}>Banner Placement</label>
                      <select
                        value={form.placement}
                        onChange={(e) => setForm({ ...form, placement: e.target.value as PromoPlacement })}
                        className={INPUT_CLS}
                      >
                        <option value="both">Top Bar + Hero Banner</option>
                        <option value="top_bar">Top Announcement Bar only</option>
                        <option value="hero_banner">Hero Banner only</option>
                      </select>
                      <label className="inline-flex items-center gap-2 text-xs text-zinc-600 mt-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={form.dismissible}
                          onChange={(e) => setForm({ ...form, dismissible: e.target.checked })}
                          className="h-4 w-4 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                        />
                        Allow customers to dismiss top bar
                      </label>
                    </div>

                    <div>
                      <label className={LABEL_CLS}>Theme Color</label>
                      <select
                        value={form.banner_theme}
                        onChange={(e) => setForm({ ...form, banner_theme: e.target.value as PromoTheme })}
                        className={INPUT_CLS}
                      >
                        <option value="forest">Forest Green (Brand)</option>
                        <option value="gold">Highland Gold</option>
                        <option value="emerald">Fresh Emerald</option>
                        <option value="amber">Warm Amber</option>
                      </select>
                    </div>
                  </div>
                </div>

                {/* Copy & Media */}
                <div className="space-y-3">
                  <SectionHeading icon="translate">Banner Copy (EN / AM / OR)</SectionHeading>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={LABEL_CLS}>Title (English) *</label>
                      <input
                        type="text"
                        required
                        value={form.title_en}
                        onChange={(e) => setForm({ ...form, title_en: e.target.value })}
                        placeholder="e.g. Holiday Organic Sale"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Title (አማርኛ)</label>
                      <input
                        type="text"
                        value={form.title_am}
                        onChange={(e) => setForm({ ...form, title_am: e.target.value })}
                        placeholder="የበዓል ቅናሽ"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Title (Afaan Oromoo)</label>
                      <input
                        type="text"
                        value={form.title_or}
                        onChange={(e) => setForm({ ...form, title_or: e.target.value })}
                        placeholder="Hir'ina Ayyaanaa"
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className={LABEL_CLS}>Subtitle (English)</label>
                      <input
                        type="text"
                        value={form.subtitle_en}
                        onChange={(e) => setForm({ ...form, subtitle_en: e.target.value })}
                        placeholder="Automatically deducted at checkout."
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Banner Image URL (Cloudinary / https)</label>
                      <input
                        type="text"
                        value={form.banner_image_url}
                        onChange={(e) => setForm({ ...form, banner_image_url: e.target.value })}
                        placeholder="https://res.cloudinary.com/..."
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className={LABEL_CLS}>CTA Button Label</label>
                      <input
                        type="text"
                        value={form.cta_label_en}
                        onChange={(e) => setForm({ ...form, cta_label_en: e.target.value })}
                        placeholder="Shop Now"
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>Start Date (Optional)</label>
                      <input
                        type="datetime-local"
                        value={form.start_at}
                        onChange={(e) => setForm({ ...form, start_at: e.target.value })}
                        className={INPUT_CLS}
                      />
                    </div>
                    <div>
                      <label className={LABEL_CLS}>End Date (Optional)</label>
                      <input
                        type="datetime-local"
                        value={form.end_at}
                        onChange={(e) => setForm({ ...form, end_at: e.target.value })}
                        className={INPUT_CLS}
                      />
                    </div>
                  </div>
                </div>

                {/* Live Preview */}
                <div className="space-y-3">
                  <SectionHeading icon="visibility">Live Preview</SectionHeading>
                  <div className="rounded-xl border border-zinc-200 overflow-hidden bg-zinc-50">
                    <PromoAnnouncementBar promotion={previewPromo} language="en" />
                    <div className="p-3 sm:p-4">
                      <PromoBanner promotion={previewPromo} language="en" compact />
                    </div>
                  </div>
                </div>
              </form>

              {/* Sticky Footer */}
              <div className="flex items-center justify-end gap-2.5 px-5 sm:px-6 py-3.5 border-t border-zinc-200 bg-zinc-50 shrink-0">
                <button
                  type="button"
                  onClick={() => setEditorOpen(false)}
                  className="rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-semibold text-zinc-700 hover:bg-zinc-50 transition cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  form="promotion-editor-form"
                  disabled={saving}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60 transition cursor-pointer"
                >
                  {saving && <ButtonSpinner />}
                  {form.id ? 'Save Changes' : 'Create Promotion'}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Notify & Post Modal (portalled to body) */}
      {broadcastPromo &&
        createPortal(
          <div className="fixed inset-0 z-[200] flex items-center justify-center p-4 sm:p-6">
            <div
              className="fixed inset-0 bg-black/50 backdrop-blur-[2px]"
              onClick={() => setBroadcastPromo(null)}
              aria-hidden="true"
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="promo-broadcast-title"
              className="relative z-10 flex flex-col w-full max-w-2xl max-h-[90vh] rounded-2xl bg-white border border-zinc-200 shadow-2xl overflow-hidden"
            >
              {/* Header */}
              <div className="flex items-center justify-between px-5 sm:px-6 py-4 border-b border-zinc-200 bg-white shrink-0">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-600 text-white shrink-0">
                    <span className="material-symbols-outlined text-[18px]">campaign</span>
                  </div>
                  <div className="min-w-0">
                    <h2 id="promo-broadcast-title" className="text-base font-bold text-zinc-900 truncate">
                      Notify &amp; Post Promotion
                    </h2>
                    <p className="text-xs text-zinc-500 truncate">
                      {broadcastPromo.title_en} (-{broadcastPromo.fixed_discount_amount.toLocaleString()} ETB)
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setBroadcastPromo(null)}
                  aria-label="Close modal"
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 transition cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[20px]">close</span>
                </button>
              </div>

              {/* Body */}
              <div className="flex-1 overflow-y-auto px-5 sm:px-6 py-5 space-y-5">
                <div className="space-y-2.5">
                  <SectionHeading icon="send">Select Channels</SectionHeading>

                  <label className="flex items-start gap-3 rounded-xl border border-zinc-200 p-3.5 cursor-pointer hover:border-emerald-300 hover:bg-emerald-50/30 transition">
                    <input
                      type="checkbox"
                      checked={broadcastChannels.includes('tma_bell')}
                      onChange={() => toggleBroadcastChannel('tma_bell')}
                      className="mt-0.5 h-4 w-4 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                    />
                    <div>
                      <p className="text-sm font-semibold text-zinc-900">Mini App Bell Feed</p>
                      <p className="text-xs text-zinc-500 mt-0.5">
                        Sends an in-app notification to {meta.telegram_customers} linked Telegram customers.
                      </p>
                    </div>
                  </label>

                  <label className="flex items-start gap-3 rounded-xl border border-zinc-200 p-3.5 cursor-pointer hover:border-emerald-300 hover:bg-emerald-50/30 transition">
                    <input
                      type="checkbox"
                      checked={broadcastChannels.includes('telegram_channel')}
                      onChange={() => toggleBroadcastChannel('telegram_channel')}
                      className="mt-0.5 h-4 w-4 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                    />
                    <div>
                      <p className="text-sm font-semibold text-zinc-900 flex flex-wrap items-center gap-2">
                        Telegram Channel Post
                        {!meta.telegram_channel_configured && (
                          <span className="text-[10px] font-bold text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded">
                            Set TELEGRAM_PROMO_CHANNEL_ID
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-zinc-500 mt-0.5">
                        Posts the banner image, bilingual caption, and a Shop Now button.
                      </p>
                    </div>
                  </label>

                  <label className="flex items-start gap-3 rounded-xl border border-zinc-200 p-3.5 cursor-pointer hover:border-emerald-300 hover:bg-emerald-50/30 transition">
                    <input
                      type="checkbox"
                      checked={broadcastChannels.includes('telegram_dm')}
                      onChange={() => toggleBroadcastChannel('telegram_dm')}
                      className="mt-0.5 h-4 w-4 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                    />
                    <div>
                      <p className="text-sm font-semibold text-zinc-900">Telegram Bot Direct Message</p>
                      <p className="text-xs text-zinc-500 mt-0.5">
                        Throttled DM broadcast to {meta.telegram_customers} linked Telegram customers.
                      </p>
                    </div>
                  </label>

                  <label className="flex items-start gap-3 rounded-xl border border-zinc-200 p-3.5 cursor-pointer hover:border-emerald-300 hover:bg-emerald-50/30 transition">
                    <input
                      type="checkbox"
                      checked={broadcastChannels.includes('sms')}
                      onChange={() => toggleBroadcastChannel('sms')}
                      className="mt-0.5 h-4 w-4 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                    />
                    <div className="flex-1">
                      <p className="text-sm font-semibold text-zinc-900">SMS Broadcast</p>
                      <p className="text-xs text-zinc-500 mt-0.5">
                        Queues messages via the SMS dispatcher respecting customer opt-out rules.
                      </p>
                      {broadcastChannels.includes('sms') && (
                        <label className="inline-flex items-center gap-2 text-xs text-zinc-700 mt-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={onlyOptedInSms}
                            onChange={(e) => setOnlyOptedInSms(e.target.checked)}
                            className="h-3.5 w-3.5 rounded border-zinc-300 text-emerald-600 focus:ring-emerald-600"
                          />
                          Only send to opted-in customers (recommended)
                        </label>
                      )}
                    </div>
                  </label>
                </div>

                <div>
                  <label className={LABEL_CLS}>Custom Message Override (Optional)</label>
                  <textarea
                    rows={3}
                    maxLength={500}
                    value={customMessage}
                    onChange={(e) => setCustomMessage(e.target.value)}
                    placeholder="Leave blank to use the promotion subtitle and discount details automatically."
                    className={INPUT_CLS}
                  />
                </div>

                {broadcastHistory.length > 0 && (
                  <div className="space-y-2.5">
                    <SectionHeading icon="history">Broadcast History</SectionHeading>
                    <div className="space-y-2">
                      {broadcastHistory.map((row) => (
                        <div
                          key={row.id}
                          className="flex items-center justify-between text-xs bg-zinc-50 rounded-lg px-3 py-2 border border-zinc-200"
                        >
                          <div className="min-w-0">
                            <span className="font-semibold text-zinc-800 capitalize">
                              {row.channel.replace('_', ' ')}
                            </span>
                            <span className="text-zinc-500 ml-2">
                              ({row.recipient_count} recipients)
                            </span>
                            {row.error_message && (
                              <p className="text-rose-600 text-[11px] mt-0.5">{row.error_message}</p>
                            )}
                          </div>
                          <span
                            className={`font-bold uppercase text-[10px] shrink-0 ml-2 ${
                              row.status === 'sent'
                                ? 'text-emerald-700'
                                : row.status === 'failed'
                                  ? 'text-rose-700'
                                  : 'text-amber-700'
                            }`}
                          >
                            {row.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="flex items-center justify-end gap-2.5 px-5 sm:px-6 py-3.5 border-t border-zinc-200 bg-zinc-50 shrink-0">
                <button
                  type="button"
                  onClick={() => setBroadcastPromo(null)}
                  className="rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-semibold text-zinc-700 hover:bg-zinc-50 transition cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  disabled={broadcasting || broadcastChannels.length === 0}
                  onClick={handleSendBroadcast}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60 transition cursor-pointer"
                >
                  {broadcasting && <ButtonSpinner />}
                  Send Now
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </DashboardLayout>
  );
};

export default PromotionsPage;
