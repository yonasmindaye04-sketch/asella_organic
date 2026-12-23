/**
 * frontend/src/hooks/useActivePromotion.ts
 * Shared hook & helpers for active fixed-discount promotions on Website & Mini App.
 */

import { useEffect, useState } from 'react';
import { api } from '../services/api';

export type PromoLanguage = 'en' | 'am' | 'or';
export type PromoChannel = 'website' | 'tma';
export type PromoPlacement = 'top_bar' | 'hero_banner' | 'both';
export type PromoTheme = 'forest' | 'gold' | 'emerald' | 'amber';

export interface PromotionTarget {
  target_type: 'product_group' | 'product';
  target_id: string;
}

export interface ActivePromotion {
  id: string;
  title_en: string;
  title_am: string | null;
  title_or: string | null;
  subtitle_en: string | null;
  subtitle_am: string | null;
  subtitle_or: string | null;
  cta_label_en: string | null;
  cta_label_am: string | null;
  cta_label_or: string | null;
  cta_url: string | null;
  fixed_discount_amount: number;
  min_order_amount: number;
  placement: PromoPlacement;
  banner_image_url: string | null;
  banner_theme: string;
  dismissible: boolean;
  end_at: string | null;
  updated_at: string;
  targets: PromotionTarget[];
}

export function getLocalizedPromoText(
  promo: ActivePromotion,
  field: 'title' | 'subtitle' | 'cta_label',
  language: PromoLanguage
): string {
  if (language === 'am') {
    return promo[`${field}_am`] || promo[`${field}_en`] || '';
  }
  if (language === 'or') {
    return promo[`${field}_or`] || promo[`${field}_en`] || '';
  }
  return promo[`${field}_en`] || '';
}

export interface DiscountEstimateItem {
  productId?: string | null;
  productGroupId?: string | null;
  quantity: number;
  unitPrice: number;
}

export interface DiscountEstimate {
  subtotal: number;
  eligibleSubtotal: number;
  discountAmount: number;
  netTotal: number;
  minOrderShortfall: number;
  isEligible: boolean;
}

/**
 * Mirrors backend `computeFixedDiscount()` for instant UI feedback.
 * The server remains authoritative when the order is submitted.
 */
export function estimateFixedDiscount(
  promo: ActivePromotion | null,
  items: DiscountEstimateItem[]
): DiscountEstimate {
  const subtotal = Math.round(
    items.reduce((sum, i) => sum + Math.max(0, Number(i.quantity) || 0) * Math.max(0, Number(i.unitPrice) || 0), 0) * 100
  ) / 100;

  if (!promo || subtotal <= 0) {
    return {
      subtotal,
      eligibleSubtotal: 0,
      discountAmount: 0,
      netTotal: subtotal,
      minOrderShortfall: promo ? Math.max(0, promo.min_order_amount - subtotal) : 0,
      isEligible: false,
    };
  }

  let eligibleSubtotal = subtotal;
  if (promo.targets && promo.targets.length > 0) {
    const productIds = new Set(promo.targets.filter((t) => t.target_type === 'product').map((t) => t.target_id));
    const groupIds = new Set(promo.targets.filter((t) => t.target_type === 'product_group').map((t) => t.target_id));
    eligibleSubtotal = Math.round(
      items.reduce((sum, item) => {
        const matchesProduct = Boolean(item.productId && productIds.has(item.productId));
        const matchesGroup = Boolean(item.productGroupId && groupIds.has(item.productGroupId));
        if (!matchesProduct && !matchesGroup) return sum;
        return sum + Math.max(0, Number(item.quantity) || 0) * Math.max(0, Number(item.unitPrice) || 0);
      }, 0) * 100
    ) / 100;
  }

  if (eligibleSubtotal <= 0 || eligibleSubtotal < promo.min_order_amount) {
    return {
      subtotal,
      eligibleSubtotal,
      discountAmount: 0,
      netTotal: subtotal,
      minOrderShortfall: Math.max(0, Math.round((promo.min_order_amount - eligibleSubtotal) * 100) / 100),
      isEligible: false,
    };
  }

  const discountAmount = Math.round(Math.min(promo.fixed_discount_amount, eligibleSubtotal) * 100) / 100;
  const netTotal = Math.max(0, Math.round((subtotal - discountAmount) * 100) / 100);
  return {
    subtotal,
    eligibleSubtotal,
    discountAmount,
    netTotal,
    minOrderShortfall: 0,
    isEligible: discountAmount > 0,
  };
}

export function getCountdownLabel(endAt: string | null): string | null {
  if (!endAt) return null;
  const diffMs = new Date(endAt).getTime() - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return null;
  // Only show countdown for genuine urgency (< 48 hours remaining)
  if (diffMs > 48 * 3600 * 1000) return null;
  const hours = Math.floor(diffMs / 3600000);
  const minutes = Math.floor((diffMs % 3600000) / 60000);
  return `${hours}h ${minutes}m left`;
}

export function useActivePromotion(channel: PromoChannel) {
  const [promotion, setPromotion] = useState<ActivePromotion | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get<ActivePromotion | null>(`/api/promotions/active?channel=${channel}`);
        if (!cancelled) {
          setPromotion(res.success && res.data ? res.data : null);
        }
      } catch {
        if (!cancelled) setPromotion(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [channel]);

  return { promotion, loading };
}
