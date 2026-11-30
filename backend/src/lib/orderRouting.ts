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
  sendToDeliveryGroup,
} from "./telegram.js";

/**
 * The places that count as "inside Addis Ababa" — the city itself and
 * the sub-cities the storefront offers.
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
  "lideta",
  "lemi kura",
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
  order_type?: unknown;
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

/** True when the order is marked as a franchise/bulk order. */
export function isFranchiseOrder(notes: unknown): boolean {
  return typeof notes === "string" && notes.includes("Franchise Type:");
}

/**
 * Decide where an order goes.
 *
 * The order of the questions matters: a franchise order is the admin's
 * whatever the city, and an abroad order is labelled as abroad even when
 * the customer collects it in store.
 */
export function classifyOrderDestination(input: OrderRoutingInput): OrderDestination {
  if (isFranchiseOrder(input.notes)) {
    return { kind: "admin_franchise" };
  }

  if (isAbroadCity(input.city)) {
    return { kind: "admin_alert", label: "Abroad Order" };
  }

  if (String(input.order_type ?? "") === "delivery") {
    if (isAddisAbabaCity(input.city)) {
      return { kind: "delivery_group" };
    }
    return { kind: "admin_alert", label: "Other Region Delivery Order" };
  }

  // A pickup. A regional pickup still needs someone to bring it, so the
  // admin is told; a pickup in Addis Ababa needs nobody.
  if (!isAddisAbabaCity(input.city)) {
    return { kind: "admin_alert", label: "Other Region Order" };
  }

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
    void sendToDeliveryGroup(order);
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
