/**
 * frontend/src/components/storefront/PromoBanner.tsx
 * Hero / Store promo banner card shared by Website & Telegram Mini App.
 */

import React, { useMemo } from 'react';
import {
  getCountdownLabel,
  getLocalizedPromoText,
  type ActivePromotion,
  type PromoLanguage,
} from '../../hooks/useActivePromotion';

const THEME_GRADIENTS: Record<string, string> = {
  forest: 'from-[#0d3b1e] via-[#17552d] to-[#0a2d17] text-white',
  gold: 'from-[#6b4f0d] via-[#9b7416] to-[#5a420b] text-white',
  emerald: 'from-[#064e3b] via-[#047857] to-[#022c22] text-white',
  amber: 'from-[#7c2d12] via-[#b45309] to-[#451a03] text-white',
};

export interface PromoBannerProps {
  promotion: ActivePromotion | null;
  language: PromoLanguage;
  compact?: boolean;
  onAction?: (promotion: ActivePromotion) => void;
}

export const PromoBanner: React.FC<PromoBannerProps> = ({
  promotion,
  language,
  compact = false,
  onAction,
}) => {
  const countdown = useMemo(
    () => (promotion ? getCountdownLabel(promotion.end_at) : null),
    [promotion]
  );

  if (!promotion) return null;
  if (promotion.placement !== 'hero_banner' && promotion.placement !== 'both') return null;

  const title = getLocalizedPromoText(promotion, 'title', language);
  const subtitle = getLocalizedPromoText(promotion, 'subtitle', language);
  const ctaLabel = getLocalizedPromoText(promotion, 'cta_label', language) || 'Shop Now';
  const gradient = THEME_GRADIENTS[promotion.banner_theme] ?? THEME_GRADIENTS.forest;

  const handleClick = () => {
    if (onAction) {
      onAction(promotion);
      return;
    }
    if (promotion.cta_url) {
      if (promotion.cta_url.startsWith('#')) {
        const el = document.querySelector(promotion.cta_url);
        if (el) el.scrollIntoView({ behavior: 'smooth' });
      } else if (/^https?:\/\//i.test(promotion.cta_url)) {
        window.open(promotion.cta_url, '_blank', 'noopener,noreferrer');
      } else {
        window.location.href = promotion.cta_url;
      }
    }
  };

  if (compact) {
    return (
      <div
        className={`relative overflow-hidden rounded-xl bg-gradient-to-r ${gradient} p-3.5 shadow-sm mb-3`}
      >
        <div className="flex items-center gap-3">
          {promotion.banner_image_url && (
            <img
              src={promotion.banner_image_url}
              alt={title}
              className="h-14 w-14 shrink-0 rounded-lg object-cover border border-white/20"
            />
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 mb-0.5">
              <span className="inline-flex items-center rounded-full bg-white/20 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide">
                Save ETB {promotion.fixed_discount_amount.toLocaleString()}
              </span>
              {countdown && (
                <span className="rounded bg-black/25 px-1.5 py-0.5 font-mono text-[9px] text-white/95">
                  {countdown}
                </span>
              )}
            </div>
            <p className="truncate text-xs font-extrabold text-white">{title}</p>
            {subtitle && (
              <p className="line-clamp-1 text-[11px] text-white/85">{subtitle}</p>
            )}
            {promotion.min_order_amount > 0 && (
              <p className="mt-0.5 text-[10px] text-white/75">
                Min order: ETB {promotion.min_order_amount.toLocaleString()} • Auto-applied
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={handleClick}
            className="shrink-0 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-bold text-[#0b3d20] hover:bg-white/90 transition"
          >
            {ctaLabel}
          </button>
        </div>
      </div>
    );
  }

  return (
    <section className="px-4 sm:px-6 lg:px-10 py-6 max-w-[1400px] mx-auto">
      <div
        className={`relative overflow-hidden rounded-3xl bg-gradient-to-r ${gradient} shadow-xl`}
      >
        <div className="grid grid-cols-1 md:grid-cols-12 items-center gap-6 p-6 sm:p-8 lg:p-10">
          <div className={promotion.banner_image_url ? 'md:col-span-7 space-y-3' : 'md:col-span-12 space-y-3 text-center md:flex md:items-center md:justify-between md:space-y-0 md:text-left'}>
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-full bg-white/20 px-3 py-1 text-xs font-extrabold uppercase tracking-wider text-white">
                  Save ETB {promotion.fixed_discount_amount.toLocaleString()} Automatically
                </span>
                {countdown && (
                  <span className="inline-flex items-center rounded-full bg-black/30 px-2.5 py-1 font-mono text-xs text-white/95">
                    {countdown}
                  </span>
                )}
              </div>
              <h2 className="text-2xl sm:text-3xl font-black tracking-tight text-white">
                {title}
              </h2>
              {subtitle && (
                <p className="text-sm sm:text-base text-white/85 max-w-2xl">
                  {subtitle}
                </p>
              )}
              {promotion.min_order_amount > 0 && (
                <p className="text-xs sm:text-sm font-medium text-white/80">
                  Applies automatically to orders of ETB {promotion.min_order_amount.toLocaleString()} or more.
                </p>
              )}
            </div>

            <div className={promotion.banner_image_url ? 'pt-2' : 'pt-2 md:pt-0 shrink-0'}>
              <button
                type="button"
                onClick={handleClick}
                className="inline-flex items-center gap-2 rounded-full bg-white px-6 py-3 text-sm font-extrabold text-[#0b3d20] shadow-md hover:bg-white/90 hover:scale-[1.02] transition cursor-pointer"
              >
                {ctaLabel}
                <span aria-hidden="true">→</span>
              </button>
            </div>
          </div>

          {promotion.banner_image_url && (
            <div className="md:col-span-5">
              <div className="overflow-hidden rounded-2xl border border-white/20 shadow-lg max-h-64">
                <img
                  src={promotion.banner_image_url}
                  alt={title}
                  className="h-full w-full object-cover"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

export default PromoBanner;
