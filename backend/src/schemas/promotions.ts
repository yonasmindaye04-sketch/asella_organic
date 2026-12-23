/**
 * src/schemas/promotions.ts
 * Asella Organic — Zod validation schemas for fixed discount promotions
 */

import { z } from "zod";

const SafeUrlSchema = z
  .string()
  .trim()
  .max(255)
  .refine(
    (value) => {
      if (!value) return true;
      if (value.startsWith("/") || value.startsWith("#")) return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
      } catch {
        return false;
      }
    },
    { message: "URL must be a relative path (/ or #) or an http(s) URL" }
  );

const SafeImageUrlSchema = z
  .string()
  .trim()
  .max(1000)
  .refine(
    (value) => {
      if (!value) return true;
      if (value.startsWith("/")) return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
      } catch {
        return false;
      }
    },
    { message: "Banner image URL must be a relative path or an http(s) URL" }
  );

const NullableTrimmed = (max: number) =>
  z.string().trim().max(max).nullable().optional().transform((v) => (v === "" ? null : v ?? null));

const PromotionTargetSchema = z.object({
  target_type: z.enum(["product_group", "product"]),
  target_id: z.string().uuid(),
});

const DateStringSchema = z
  .string()
  .trim()
  .nullable()
  .optional()
  .transform((v) => (v === "" ? null : v ?? null))
  .refine(
    (v) => v === null || !Number.isNaN(new Date(v).getTime()),
    { message: "Invalid date/time value" }
  );

export const PromotionBaseSchema = z.object({
  title_en: z.string().trim().min(2, "English title is required").max(120),
  title_am: NullableTrimmed(120),
  title_or: NullableTrimmed(120),
  subtitle_en: NullableTrimmed(255),
  subtitle_am: NullableTrimmed(255),
  subtitle_or: NullableTrimmed(255),
  cta_label_en: NullableTrimmed(60),
  cta_label_am: NullableTrimmed(60),
  cta_label_or: NullableTrimmed(60),
  cta_url: SafeUrlSchema.nullable().optional().transform((v) => (v === "" ? null : v ?? null)),
  fixed_discount_amount: z.coerce
    .number()
    .finite()
    .positive("Fixed discount must be greater than 0")
    .max(100000, "Fixed discount exceeds maximum limit"),
  min_order_amount: z.coerce
    .number()
    .finite()
    .min(0, "Minimum order amount cannot be negative")
    .max(1000000)
    .default(0),
  applies_to_website: z.boolean().default(true),
  applies_to_tma: z.boolean().default(true),
  placement: z.enum(["top_bar", "hero_banner", "both"]).default("both"),
  banner_image_url: SafeImageUrlSchema.nullable().optional().transform((v) => (v === "" ? null : v ?? null)),
  banner_theme: z.enum(["forest", "gold", "emerald", "amber"]).default("forest"),
  dismissible: z.boolean().default(true),
  priority: z.coerce.number().int().min(0).max(1000).default(0),
  usage_limit: z
    .union([z.coerce.number().int().min(1).max(1000000), z.null()])
    .optional()
    .default(null),
  status: z.enum(["draft", "scheduled", "active", "paused", "ended"]).default("draft"),
  start_at: DateStringSchema,
  end_at: DateStringSchema,
  targets: z.array(PromotionTargetSchema).max(100).optional().default([]),
});

export const CreatePromotionSchema = PromotionBaseSchema.superRefine((data, ctx) => {
  if (!data.applies_to_website && !data.applies_to_tma) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["applies_to_website"],
      message: "Enable at least one channel (Website or Telegram Mini App)",
    });
  }
  if (data.start_at && data.end_at) {
    if (new Date(data.end_at).getTime() <= new Date(data.start_at).getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["end_at"],
        message: "End date must be after start date",
      });
    }
  }
});

export const UpdatePromotionSchema = PromotionBaseSchema.partial().superRefine((data, ctx) => {
  if (data.start_at && data.end_at) {
    if (new Date(data.end_at).getTime() <= new Date(data.start_at).getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["end_at"],
        message: "End date must be after start date",
      });
    }
  }
});

export const UpdatePromotionStatusSchema = z.object({
  status: z.enum(["draft", "scheduled", "active", "paused", "ended"]),
});

export const PromotionPreviewSchema = z.object({
  channel: z.enum(["website", "tma"]).default("website"),
  items: z
    .array(
      z.object({
        product_id: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
        package_size: z.string().optional(),
        quantity: z.coerce.number().int().min(1).max(500),
      })
    )
    .max(100)
    .default([]),
});

export const PromotionBroadcastSchema = z.object({
  channels: z
    .array(z.enum(["tma_bell", "telegram_channel", "telegram_dm", "sms"]))
    .min(1, "Select at least one notification channel"),
  custom_message: z.string().trim().max(500).optional(),
  only_opted_in_sms: z.boolean().optional().default(true),
});
