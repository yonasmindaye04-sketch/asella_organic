/**
 * lib/orderRouting.ts
 * Asella Organic — where an order goes, and who is told about it.
 *
 * One decision, three callers.
 *
 * The storefront/dashboard API, the Telegram bot's /order command and the
 * Telegram Mini App each decided this for themselves, and they disagreed:
 *
 *   • the API posted a regional order to the delivery group AND sent the
 *     admin an alert that read "This order requires manual processing —
 *     not routed to delivery group";
 *   • the bot and the Mini App posted every delivery order to the group,
 *     whatever the region, and told nobody else.
 *
 * So the message and the behaviour contradicted each other, and the
 * behaviour was the one that was wrong: a delivery group can deliver in
 * Addis Ababa. An order for another region, or abroad, or a franchise
 * order needs a person to arrange it, and that is what the admin chat is
 * for.
 *
 * The rule:
 *
 *   • an order for Addis Ababa is something the delivery team can do —
 *     it goes to the group;
 *   • an order for another region, or abroad, or a franchise/bulk order
 *     is not — it goes to the admin chat and stops there;
 *   • a pickup in Addis Ababa needs no delivery at all and is not
 *     announced to anybody.
 *
 * Two things made this hard to get right by editing one place: the three
 * paths did not share a rule, and the city names arrive in many shapes
 * ("Addis Ababa", "addis abeba", "Bole"). Both live here now, so the next
 * path that creates an order has to use this.
 */

import {
  sendAdminOrderAlert,
  sendOrderToAdmin,
  sendToDeliveryGroupWithResult,
} from "./telegram.js";

/**
 * The places that count as "inside Addis Ababa" — the city itself, the
 * sub-cities, and the neighbourhoods customers actually write in the
 * address ("Kality", "Ayat", "Megenagna"). Kept for display and for
 * "is this Addis?" questions.
 */
export const ADDIS_ABABA_MATCHERS = [
  "addis ababa",
  "addis abeba",
  "finfinne",
  "sheger",
  "bole",
  "yeka",
  "arada",
  "kirkos",
  "nifas silk",
  "gullele",
  "kolfe",
  "akaki",
  "kality",
  "lideta",
  "lemi kura",
  "ayat",
  "gerji",
  "megenagna",
  "megnanaga",
  "merkato",
  "mexico",
  "piassa",
  "sarbet",
  "cmc",
  "jemo",
  "semit",
  "lafto",
  "figa",
  "betel",
  "saris",
  "kazanchis",
  "lebu",
  "shiro meda",
  "gurd shola",
  "bisrate gabriel",
  "wello sefer",
  "old airport",
  "22 mazoria",
] as const;

/**
 * The city values that mean "not Addis": the storefront's explicit
 * "Other Regions" choice, and the regional towns customers typed before
 * the dropdown existed.
 *
 * This used to be the other way round — an allow-list of Addis
 * neighbourhoods — and every neighbourhood nobody had listed ("Kality",
 * "Ayat", "22", "Megnanaga") was routed to the admin chat instead of the
 * delivery group, so those orders were never announced to the drivers.
 * Now the *regional* spellings are the list: an unrecognised city stays
 * with delivery, who can reject it, rather than disappearing.
 */
export const REGIONAL_CITY_MARKERS = [
  "other region",
  "other regions",
  "other city",
  "other cities",
  "regional",
  "outside addis",
  "abroad",
] as const;

/** Regional towns the delivery group does not cover. */
export const REGIONAL_TOWNS = [
  "asella",
  "hawassa",
  "awassa",
  "adama",
  "nazret",
  "bishoftu",
  "debre zeit",
  "jimma",
  "jima",
  "bahir dar",
  "gondar",
  "mekele",
  "dire dawa",
  "harar",
  "dessie",
  "kombolcha",
  "shashemene",
  "arba minch",
  "dilla",
  "wolkite",
  "woliso",
  "ambo",
  "jijiga",
  "axum",
  "debre markos",
  "debre birhan",
  "moyale",
] as const;

/** What the order router decided to do with an order. */
export type OrderDestination =
  /** The delivery team can take this one. */
  | { kind: "delivery_group" }
  /** Needs a person: tell the admin, with this label on the message. */
  | { kind: "admin_alert"; label: string }
  /** A franchise/bulk order — the admin handles it end to end. */
  | { kind: "admin_franchise" }
  /** Nothing to announce (a pickup in Addis Ababa). */
  | { kind: "none" };

export interface OrderRoutingInput {
  city?: unknown;
  source?: unknown;
  order_type?: unknown;
  franchise_type?: unknown;
  notes?: unknown;
}

/** Lower-case, whitespace-collapsed city name. */
export function normalizeCityName(city: unknown): string {
  return typeof city === "string" ? city.replace(/\s+/g, " ").trim().toLowerCase() : "";
}

/** True when the city is inside Addis Ababa (or one of its sub-cities). */
export function isAddisAbabaCity(city: unknown): boolean {
  const clean = normalizeCityName(city);
  if (!clean) return false;
  return ADDIS_ABABA_MATCHERS.some((matcher) => clean.includes(matcher));
}

/** True when the order is for somewhere outside the country. */
export function isAbroadCity(city: unknown): boolean {
  const clean = normalizeCityName(city);
  return clean === "abroad" || clean.includes("abroad");
}

/**
 * True when the city names a place the Addis delivery team does not
 * cover: the explicit "Other Regions" choice, a regional town, or abroad.
 * Everything else is treated as Addis — including a neighbourhood nobody
 * has listed yet, which is the point (see REGIONAL_CITY_MARKERS).
 */
export function isRegionalCity(city: unknown): boolean {
  const clean = normalizeCityName(city);
  if (!clean) return false;
  if (REGIONAL_CITY_MARKERS.some((marker) => clean.includes(marker))) return true;
  return REGIONAL_TOWNS.some((town) => clean.includes(town));
}

/**
 * The order type, lower-cased. The forms send "delivery"/"pickup", but
 * the API also receives "Delivery", "DELIVERY" and "Store Pickup" from
 * older clients and imports.
 */
function normalizeOrderType(orderType: unknown): string {
  return typeof orderType === "string" ? orderType.trim().toLowerCase() : "";
}

/** True when the order's notes carry a "Franchise Type:" marker. */
export function isFranchiseOrder(notes: unknown): boolean {
  return typeof notes === "string" && notes.includes("Franchise Type:");
}

/**
 * The franchise type recorded in an order's notes, if there is one.
 *
 * "Franchise Type: Distributor" on its own line was how the first bulk
 * orders carried this value. Migration 073 copies it into its own column
 * so a later edit to the notes cannot take it away.
 */
export function franchiseTypeFromNotes(notes: unknown): string | null {
  if (typeof notes !== "string") return null;
  // Horizontal whitespace only: \s* would cross the newline and take the
  // next line as the value when the marker is left empty.
  const match = notes.match(/Franchise Type:[ \t]*([^\r\n]*)/i);
  const value = match?.[1]?.trim();
  return value ? value : null;
}

/**
 * Remove the legacy "Franchise Type:" line from notes, keeping everything
 * else the customer or staff wrote.
 *
 * Clearing the classification column is not enough on its own: the notes
 * marker is the historical fallback, so a cleared order would still count
 * as a franchise order and the negotiated-price panel would stay open.
 * The two copies have to be cleared together.
 */
export function removeFranchiseTypeFromNotes(notes: unknown): string | null {
  if (typeof notes !== "string") return null;
  const remaining = notes
    .split(/\r?\n/)
    .filter((line) => !/^\s*franchise type\s*:/i.test(line))
    .join("\n")
    .trim();
  return remaining || null;
}

/**
 * True when the order is a bulk/franchise order - one of the orders an
 * administrator may give a negotiated price (ASE-2026-029).
 *
 * `franchise_type` is the marker that matters: it is a column, written
 * when the order is created, and no later edit can erase it. The other
 * shapes are historical, kept so rows placed before migration 073 keep
 * working. Reading only the notes marker was the bug: the first status
 * update replaced the notes, the order instantly became a retail order,
 * and its negotiated-price panel disappeared with the marker.
 */
export function isBulkOrFranchiseOrder(order: {
  source?: unknown;
  order_type?: unknown;
  franchise_type?: unknown;
  notes?: unknown;
}): boolean {
  if (typeof order.franchise_type === "string" && order.franchise_type.trim() !== "") {
    return true;
  }
  if (String(order.source ?? "") === "Franchise_DB") return true;
  const type = normalizeOrderType(order.order_type);
  if (type === "franchise" || type === "bulk") return true;
  return franchiseTypeFromNotes(order.notes) !== null;
}

/**
 * Decide where an order goes.
 *
 * The order of the questions matters: a franchise order is the admin's
 * whatever the city, and an abroad order is labelled as abroad even when
 * the customer collects it in store.
 */
export function classifyOrderDestination(input: OrderRoutingInput): OrderDestination {
  if (isBulkOrFranchiseOrder(input)) {
    return { kind: "admin_franchise" };
  }

  if (isAbroadCity(input.city)) {
    return { kind: "admin_alert", label: "Abroad Order" };
  }

  const type = normalizeOrderType(input.order_type);
  const regional = isRegionalCity(input.city);

  if (type.includes("delivery")) {
    if (regional) {
      return { kind: "admin_alert", label: "Other Region Delivery Order" };
    }
    return { kind: "delivery_group" };
  }

  // A pickup. A regional pickup still needs someone to bring it, so the
  // admin is told; a pickup in Addis Ababa needs nobody.
  if (type.includes("pickup")) {
    if (regional) {
      return { kind: "admin_alert", label: "Other Region Order" };
    }
    return { kind: "none" };
  }

  // A counter sale ("Online", "Phone", "Walk-in" were used as the order
  // type by the old POS). It is already being handled at the counter -
  // announcing it would send a driver to an order that is not there.
  return { kind: "none" };
}

/**
 * The channels the router can use. Injectable so the rule can be tested
 * without a Telegram connection.
 */
export interface OrderNotificationSenders {
  deliveryGroup(order: Record<string, unknown>): void;
  adminAlert(order: Record<string, unknown>, label: string): void;
  adminFranchise(order: Record<string, unknown>): void;
}

const defaultSenders: OrderNotificationSenders = {
  deliveryGroup(order) {
    void sendToDeliveryGroupWithResult(order).then((outcome) => {
      if (outcome.ok && outcome.messageId !== null) return;

      const parts: string[] = [];
      if (outcome.errorCode !== undefined) parts.push(`HTTP ${outcome.errorCode}`);
      if (outcome.description) parts.push(outcome.description);
      if (outcome.migrateToChatId !== undefined) {
        parts.push(`migrate_to_chat_id: ${outcome.migrateToChatId}`);
      }
      const failureReason = parts.join(" — ") || "Unknown Telegram error";

      // An order nobody announced is an order nobody delivers. The group
      // post can fail for reasons the caller cannot see (the bot was
      // removed from the group, Telegram rate-limited it, the network
      // blipped). The admin chat is the one channel that always exists,
      // so the order goes there with the exact reason instead of
      // disappearing silently.
      console.error("[orderRouting] could not post the order to the delivery group", {
        orderId: order.id,
        errorCode: outcome.errorCode,
        reason: outcome.description,
        migrateToChatId: outcome.migrateToChatId,
      });
      if (process.env.TELEGRAM_DELIVERY_GROUP_ID?.trim()) {
        void sendAdminOrderAlert(order, "Delivery Group Message Failed", {
          failureReason,
          footerNote: "Delivery group broadcast failed after retries — please assign manually.",
        });
      }
    }).catch((err) => {
      console.error("[orderRouting] deliveryGroup notification handler failed", {
        orderId: order.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  },
  adminAlert(order, label) {
    void sendAdminOrderAlert(order, label);
  },
  adminFranchise(order) {
    void sendOrderToAdmin({ ...order, message_type: "franchise" });
  },
};

/**
 * Announce an order on the channel the router chose.
 *
 * Exactly one channel is used. That is the whole point: the bug this
 * replaced sent a regional order to the delivery group and to the admin
 * at the same time, and told the admin it had not gone to the group.
 */
export function notifyOrderDestination(
  order: Record<string, unknown>,
  destination: OrderDestination,
  senders: OrderNotificationSenders = defaultSenders
): void {
  switch (destination.kind) {
    case "delivery_group":
      senders.deliveryGroup(order);
      return;
    case "admin_alert":
      senders.adminAlert(order, destination.label);
      return;
    case "admin_franchise":
      senders.adminFranchise(order);
      return;
    case "none":
      return;
  }
}

/**
 * Classify and announce in one call — the shape every order path uses.
 */
export function routeOrderNotifications(
  order: Record<string, unknown>,
  senders: OrderNotificationSenders = defaultSenders
): OrderDestination {
  const destination = classifyOrderDestination({
    city: order.city,
    order_type: order.order_type,
    notes: order.notes,
  });
  notifyOrderDestination(order, destination, senders);
  return destination;
}
