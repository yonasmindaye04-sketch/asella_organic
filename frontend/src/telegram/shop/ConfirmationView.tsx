/**
 * frontend/src/telegram/shop/ConfirmationView.tsx
 * Order confirmation and order-detail overlays.
 */

import type { CustomerOrder, OrderConfirmation } from './types';
import { useMiniAppI18n } from './MiniAppI18n';
import { formatEtb, formatOrderDate, orderStatusTone } from './types';

export interface ConfirmationViewProps {
  confirmation: OrderConfirmation;
  onTrackOrder: () => void;
  onContinueShopping: () => void;
}

export function ConfirmationView({
  confirmation,
  onTrackOrder,
  onContinueShopping,
}: ConfirmationViewProps) {
  const { t } = useMiniAppI18n();
  const isPickup = confirmation.orderType === 'pickup';
  return (
    <div className="rounded-xl border border-line bg-panel p-5 text-center shadow-sm">
      <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-brand-100 font-heading text-lg font-bold text-brand-800">
        OK
      </div>
      <h1 className="font-heading text-base font-bold text-ink">{t('confirm.title')}</h1>
      <p className="mb-4 mt-1 text-xs text-ink2">
        Thank you {confirmation.customerName}. Your order has been placed and registered.
      </p>

      <dl className="mb-4 space-y-1 rounded-lg border border-line bg-cream p-3 text-left text-xs">
        <div className="flex justify-between">
          <dt className="text-muted">{t('confirm.orderId')}</dt>
          <dd className="font-mono font-bold text-ink">{confirmation.orderId}</dd>
        </div>
        {Boolean(confirmation.discountTotal && confirmation.discountTotal > 0) && (
          <>
            {confirmation.subtotal ? (
              <div className="flex justify-between">
                <dt className="text-muted">{t('cart.subtotal')}</dt>
                <dd className="font-mono text-ink2">{formatEtb(confirmation.subtotal)}</dd>
              </div>
            ) : null}
            <div className="flex justify-between font-semibold text-emerald-700">
              <dt>
                {t('cart.discount')}
                {confirmation.promotionTitle ? ` (${confirmation.promotionTitle})` : ''}
              </dt>
              <dd className="font-mono">-{formatEtb(confirmation.discountTotal || 0)}</dd>
            </div>
          </>
        )}
        <div className="flex justify-between">
          <dt className="text-muted">{t('confirm.total')}</dt>
          <dd className="font-mono font-bold text-brand-900">{formatEtb(confirmation.total)}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted">
            {isPickup ? t('confirm.pickupLabel') : t('confirm.destination')}
          </dt>
          <dd className="text-ink">
            {isPickup
              ? t('confirm.pickupValue')
              : `${confirmation.location}, ${confirmation.city}`}
          </dd>
        </div>
      </dl>

      <p className="mb-4 text-xs leading-relaxed text-muted">
        {isPickup ? t('confirm.note.pickup') : t('confirm.note')}
      </p>

      <div className="space-y-2">
        <button
          type="button"
          onClick={onTrackOrder}
          className="w-full rounded-lg bg-ink py-2 text-xs font-semibold text-white hover:bg-ink"
        >
          {t('confirm.track')}
        </button>
        <button
          type="button"
          onClick={onContinueShopping}
          className="w-full rounded-lg border border-line py-2 text-xs font-semibold text-ink2 hover:bg-cream"
        >
          {t('confirm.continue')}
        </button>
      </div>
    </div>
  );
}

export interface OrderDetailViewProps {
  order: CustomerOrder;
  onBack: () => void;
}

export function OrderDetailView({ order, onBack }: OrderDetailViewProps) {
  const tone = orderStatusTone(order.status);
  const isPickup = (order.order_type || '').toLowerCase().includes('pickup');

  const { t } = useMiniAppI18n(); 
  return (
    <div className="rounded-xl border border-line bg-panel p-4 shadow-sm">
      <button
        type="button"
        onClick={onBack}
        className="mb-3 flex items-center gap-1 text-xs text-muted hover:text-ink"
      >
        Back to orders
      </button>

      <div className="mb-3 flex items-center justify-between gap-2">
        <h1 className="font-mono text-sm font-bold text-ink">{order.id}</h1>
        <span
          className={`rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ${tone.className}`}
        >
          {tone.label}
        </span>
      </div>

      <p className="mb-3 text-xs text-muted">{formatOrderDate(order.created_at)}</p>

      <ul className="space-y-1.5 border-y border-line py-3 text-xs">
        {order.items.map((item, index) => (
          <li key={`${item.item_name}-${index}`} className="flex justify-between gap-3 text-ink2">
            <span>
              {item.item_name} [{item.package_size}] x {item.quantity}
            </span>
            <span className="shrink-0 font-mono">
              {formatEtb(item.quantity * item.unit_price)}
            </span>
          </li>
        ))}
      </ul>

      <div className="mt-2 flex justify-between text-sm font-bold text-ink">
        <span>{t('confirm.total')}</span>
        <span className="font-mono text-brand-900">{formatEtb(order.total)}</span>
      </div>

      <dl className="mt-3 space-y-1 rounded-lg border border-line bg-cream p-3 text-xs">
        <div className="flex justify-between">
          <dt className="text-muted">{t('checkout.orderType')}</dt>
          <dd className="text-right text-ink">
            {isPickup ? t('checkout.orderType.pickup') : t('checkout.orderType.delivery')}
          </dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted">
            {isPickup ? t('confirm.pickupLabel') : t('confirm.destination')}
          </dt>
          <dd className="text-right text-ink">
            {isPickup ? t('confirm.pickupValue') : `${order.location}, ${order.city}`}
          </dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted">{t('confirm.payment')}</dt>
          <dd className="text-ink">{order.payment_status ?? 'Pending'}</dd>
        </div>
      </dl>
    </div>
  );
}
