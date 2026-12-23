/**
 * backend/tests/unit/promotions.test.ts
 * Asella Organic — Unit tests for fixed discount rules & Zod validation
 */

import { describe, it, expect } from "@jest/globals";
import {
  computeFixedDiscount,
  toPublicPromotion,
  type PromotionRecord,
} from "../../src/lib/promotions.js";
import { CreatePromotionSchema } from "../../src/schemas/promotions.js";

function makePromo(overrides: Partial<PromotionRecord> = {}): PromotionRecord {
  return {
    id: "promo-1",
    title_en: "Weekend Sale",
    title_am: "የሳምንት መጨረሻ ቅናሽ",
    title_or: "Hir'ina Dilbataa",
    subtitle_en: "Save automatically at checkout",
    subtitle_am: null,
    subtitle_or: null,
    cta_label_en: "Shop Now",
    cta_label_am: null,
    cta_label_or: null,
    cta_url: "#products",
    fixed_discount_amount: 150,
    min_order_amount: 500,
    applies_to_website: true,
    applies_to_tma: true,
    placement: "both",
    banner_image_url: null,
    banner_theme: "forest",
    dismissible: true,
    priority: 10,
    usage_limit: 50,
    used_count: 5,
    status: "active",
    start_at: null,
    end_at: null,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-01T00:00:00.000Z",
    targets: [],
    ...overrides,
  };
}

describe("computeFixedDiscount", () => {
  it("returns zero discount when no promotion is active", () => {
    const result = computeFixedDiscount(null, [{ quantity: 2, unit_price: 400 }]);
    expect(result.subtotal).toBe(800);
    expect(result.discountAmount).toBe(0);
    expect(result.netTotal).toBe(800);
    expect(result.minOrderShortfall).toBe(0);
  });

  it("applies fixed ETB discount when subtotal meets min_order_amount", () => {
    const result = computeFixedDiscount(makePromo(), [{ quantity: 2, unit_price: 300 }]);
    expect(result.subtotal).toBe(600);
    expect(result.discountAmount).toBe(150);
    expect(result.netTotal).toBe(450);
    expect(result.minOrderShortfall).toBe(0);
  });

  it("withholds discount and returns shortfall when below min_order_amount", () => {
    const result = computeFixedDiscount(makePromo({ min_order_amount: 500 }), [
      { quantity: 1, unit_price: 350 },
    ]);
    expect(result.subtotal).toBe(350);
    expect(result.discountAmount).toBe(0);
    expect(result.netTotal).toBe(350);
    expect(result.minOrderShortfall).toBe(150);
  });

  it("caps discount at eligible subtotal so order total never goes negative", () => {
    const result = computeFixedDiscount(
      makePromo({ fixed_discount_amount: 500, min_order_amount: 0 }),
      [{ quantity: 1, unit_price: 200 }]
    );
    expect(result.discountAmount).toBe(200);
    expect(result.netTotal).toBe(0);
  });

  it("only counts targeted product_id / product_group_id items when targets are set", () => {
    const promo = makePromo({
      fixed_discount_amount: 100,
      min_order_amount: 400,
      targets: [{ target_type: "product", target_id: "p-eligible" }],
    });

    const ineligible = computeFixedDiscount(promo, [
      { product_id: "p-other", quantity: 2, unit_price: 500 },
    ]);
    expect(ineligible.eligibleSubtotal).toBe(0);
    expect(ineligible.discountAmount).toBe(0);
    expect(ineligible.netTotal).toBe(1000);

    const eligible = computeFixedDiscount(promo, [
      { product_id: "p-other", quantity: 1, unit_price: 300 },
      { product_id: "p-eligible", quantity: 2, unit_price: 250 },
    ]);
    expect(eligible.subtotal).toBe(800);
    expect(eligible.eligibleSubtotal).toBe(500);
    expect(eligible.discountAmount).toBe(100);
    expect(eligible.netTotal).toBe(700);
  });

  it("strips admin-only fields in toPublicPromotion", () => {
    const pub = toPublicPromotion(makePromo()) as Record<string, unknown>;
    expect(pub.title_en).toBe("Weekend Sale");
    expect(pub.fixed_discount_amount).toBe(150);
    expect("used_count" in pub).toBe(false);
    expect("usage_limit" in pub).toBe(false);
    expect("status" in pub).toBe(false);
    expect("priority" in pub).toBe(false);
  });
});

describe("CreatePromotionSchema", () => {
  it("accepts a valid fixed-discount promotion", () => {
    const parsed = CreatePromotionSchema.safeParse({
      title_en: "New Year Offer",
      fixed_discount_amount: 200,
      min_order_amount: 1000,
      applies_to_website: true,
      applies_to_tma: true,
      placement: "both",
      cta_url: "#products",
      banner_image_url: "https://res.cloudinary.com/demo/image/upload/sample.jpg",
      status: "active",
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects zero/negative discounts, missing channels, unsafe URLs, and reversed dates", () => {
    const badDiscount = CreatePromotionSchema.safeParse({
      title_en: "Bad",
      fixed_discount_amount: 0,
    });
    expect(badDiscount.success).toBe(false);

    const noChannels = CreatePromotionSchema.safeParse({
      title_en: "No Channels",
      fixed_discount_amount: 50,
      applies_to_website: false,
      applies_to_tma: false,
    });
    expect(noChannels.success).toBe(false);

    const xssUrl = CreatePromotionSchema.safeParse({
      title_en: "XSS Test",
      fixed_discount_amount: 50,
      cta_url: "javascript:alert(1)",
    });
    expect(xssUrl.success).toBe(false);

    const reversedDates = CreatePromotionSchema.safeParse({
      title_en: "Bad Dates",
      fixed_discount_amount: 50,
      start_at: "2026-12-30T10:00:00Z",
      end_at: "2026-12-20T10:00:00Z",
    });
    expect(reversedDates.success).toBe(false);
  });
});
