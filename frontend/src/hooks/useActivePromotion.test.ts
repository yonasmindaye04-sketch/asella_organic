import { describe, expect, it } from 'vitest';
import {
  estimateFixedDiscount,
  getCountdownLabel,
  getLocalizedPromoText,
  type ActivePromotion,
} from './useActivePromotion';

const SAMPLE_PROMO: ActivePromotion = {
  id: 'promo-1',
  title_en: 'Organic Holiday Sale',
  title_am: 'የበዓል ቅናሽ',
  title_or: null,
  subtitle_en: 'Auto applied at checkout',
  subtitle_am: null,
  subtitle_or: null,
  cta_label_en: 'Shop Now',
  cta_label_am: 'አሁን ይግዙ',
  cta_label_or: null,
  cta_url: '#products',
  fixed_discount_amount: 150,
  min_order_amount: 600,
  placement: 'both',
  banner_image_url: null,
  banner_theme: 'forest',
  dismissible: true,
  end_at: null,
  updated_at: '2026-12-23T08:00:00.000Z',
  targets: [],
};

describe('useActivePromotion helpers', () => {
  it('estimates discount and shortfall properly', () => {
    const below = estimateFixedDiscount(SAMPLE_PROMO, [{ quantity: 1, unitPrice: 400 }]);
    expect(below.discountAmount).toBe(0);
    expect(below.minOrderShortfall).toBe(200);
    expect(below.netTotal).toBe(400);

    const eligible = estimateFixedDiscount(SAMPLE_PROMO, [{ quantity: 2, unitPrice: 350 }]);
    expect(eligible.discountAmount).toBe(150);
    expect(eligible.minOrderShortfall).toBe(0);
    expect(eligible.netTotal).toBe(550);
    expect(eligible.isEligible).toBe(true);
  });

  it('localizes promo text with English fallback', () => {
    expect(getLocalizedPromoText(SAMPLE_PROMO, 'title', 'en')).toBe('Organic Holiday Sale');
    expect(getLocalizedPromoText(SAMPLE_PROMO, 'title', 'am')).toBe('የበዓል ቅናሽ');
    expect(getLocalizedPromoText(SAMPLE_PROMO, 'title', 'or')).toBe('Organic Holiday Sale');
  });

  it('only returns countdown label within 48 hours of expiry', () => {
    const soon = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
    expect(getCountdownLabel(soon)).toMatch(/^\d+h \d+m left$/);

    const far = new Date(Date.now() + 96 * 3600 * 1000).toISOString();
    expect(getCountdownLabel(far)).toBeNull();

    const past = new Date(Date.now() - 60 * 1000).toISOString();
    expect(getCountdownLabel(past)).toBeNull();
  });
});
