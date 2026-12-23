/**
 * frontend/src/components/storefront/PromoAnnouncementBar.tsx
 * Dismissible top announcement bar shared by Website & Telegram Mini App.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  getCountdownLabel,
  getLocalizedPromoText,
  type ActivePromotion,
  type PromoLanguage,
} from '../../hooks/useActivePromotion';

const THEME_CLASSES: Record<string, string> = {
  forest: 'bg-[#0b3d20] text-[#f2f7f3]',
  gold: 'bg-[#8a6510] text-white',
  emerald: 'bg-[#065f46] text-white',
  amber: 'bg-[#9a3412] text-white',
};

export interface PromoAnnouncementBarProps {
  promotion: ActivePromotion | null;
  language: PromoLanguage;
  compact?: boolean;
  onAction?: (promotion: ActivePromotion) => void;
}

export const PromoAnnouncementBar: React.FC<PromoAnnouncementBarProps> = ({
  promotion,
  language,
  compact = false,
  onAction,
}) => {
  const storageKey = promotion ? `promo_dismissed_${promotion.id}_${promotion.updated_at}` : '';
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!storageKey) {
      setDismissed(false);
      return;
    }
    try {
      setDismissed(localStorage.getItem(storageKey) === '1');
    } catch {
      setDismissed(false);
    }
  }, [storageKey]);

  const countdown = useMemo(
    () => (promotion ? getCountdownLabel(promotion.end_at) : null),
    [promotion]
  );

  if (!promotion || dismissed) return null;
  if (promotion.placement !== 'top_bar' && promotion.placement !== 'both') return null;

  const title = getLocalizedPromoText(promotion, 'title', language);
  const ctaLabel = getLocalizedPromoText(promotion, 'cta_label', language);
  const themeClass = THEME_CLASSES[promotion.banner_theme] ?? THEME_CLASSES.forest;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      if (storageKey) localStorage.setItem(storageKey, '1');
    } catch {
      // ignore storage errors
    }
  };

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

  return (
    <div
      role="region"
      aria-label="Active promotion"
      className={`w-full ${themeClass} ${compact ? 'px-3 py-1.5 text-[11px]' : 'px-4 py-2 text-xs sm:text-sm'}`}
    >
      <div className={`mx-auto flex items-center justify-center gap-2 ${compact ? 'max-w-md' : 'max-w-[1400px]'} relative`}>
        <button
          type="button"
          onClick={handleClick}
          className="flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-center font-semibold hover:opacity-90 transition cursor-pointer pr-6"
        >
          <span className="inline-flex items-center rounded-full bg-white/20 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide">
            -ETB {promotion.fixed_discount_amount.toLocaleString()}
          </span>
          <span className="truncate max-w-[260px] sm:max-w-none">{title}</span>
          {promotion.min_order_amount > 0 && !compact && (
            <span className="opacity-85 font-normal">
              (orders ETB {promotion.min_order_amount.toLocaleString()}+)
            </span>
          )}
          {countdown && (
            <span className="inline-flex items-center rounded bg-black/25 px-1.5 py-0.5 font-mono text-[10px]">
              {countdown}
            </span>
          )}
          {ctaLabel && (
            <span className="underline underline-offset-2 font-bold">
              {ctaLabel} →
            </span>
          )}
        </button>

        {promotion.dismissible && (
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss promotion"
            className="absolute right-0 top-1/2 -translate-y-1/2 rounded p-1 text-white/80 hover:text-white hover:bg-white/10 transition"
          >
            <span className="text-sm leading-none" aria-hidden="true">×</span>
          </button>
        )}
      </div>
    </div>
  );
};

export default PromoAnnouncementBar;
