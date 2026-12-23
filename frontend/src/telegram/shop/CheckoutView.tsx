/**
 * frontend/src/telegram/shop/CheckoutView.tsx
 * Full-screen checkout overlay bound to the Telegram MainButton.
 */

import { formatEtb } from './types';
import { useMiniAppI18n } from './MiniAppI18n';

export interface CheckoutFormState {
  customerName: string;
  phone: string;
  city: string;
  orderType: 'delivery' | 'pickup';
  location: string;
  notes: string;
}

export interface CheckoutViewProps {
  form: CheckoutFormState;
  onChange: (form: CheckoutFormState) => void;
  total: number;
  discountAmount?: number;
  discountLabel?: string;
  submitting: boolean;
  error: string | null;
  onSubmit: () => void;
}

/** City <option> labels are translated, but the persisted/submitted value stays
 * the plain English string so stored profiles keep matching the backend. */
const CITY_OPTIONS = [
  { key: 'city.addisAbaba', value: 'Addis Ababa' },
  { key: 'city.otherRegions', value: 'Other Regions' },
  { key: 'city.abroad', value: 'Abroad' },
] as const;

export function CheckoutView({
  form,
  onChange,
  total,
  discountAmount = 0,
  discountLabel,
  submitting,
  error,
  onSubmit,
}: CheckoutViewProps) {
  const { t } = useMiniAppI18n();
  const isPickup = form.orderType === 'pickup';
  const netTotal = Math.max(0, total - discountAmount);
  return (
    <div className="rounded-xl border border-line bg-panel p-4 shadow-sm">
      <h1 className="mb-1 font-heading text-base font-bold text-ink">
        {isPickup ? t('checkout.title.pickup') : t('checkout.title')}
      </h1>
      <p className="mb-4 text-xs text-muted">
        {isPickup ? t('checkout.subtitle.pickup') : t('checkout.subtitle')}
      </p>

      {error && (
        <div className="mb-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-700">
          {error}
        </div>
      )}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
        className="space-y-3"
      >
        <div>
          <label htmlFor="tma-name" className="mb-1 block text-xs font-semibold text-ink2">
            Full Name *
          </label>
          <input
            id="tma-name"
            type="text"
            required
            minLength={2}
            value={form.customerName}
            onChange={(event) => onChange({ ...form, customerName: event.target.value })}
            placeholder={t('checkout.namePlaceholder')}
            className="w-full rounded-lg border border-line bg-cream px-3 py-2 text-xs focus:border-brand-700 focus:outline-none focus:ring-1 focus:ring-brand-700"
          />
        </div>

        <div>
          <label htmlFor="tma-checkout-phone" className="mb-1 block text-xs font-semibold text-ink2">
            Phone Number *
          </label>
          <input
            id="tma-checkout-phone"
            type="tel"
            required
            value={form.phone}
            onChange={(event) => onChange({ ...form, phone: event.target.value })}
            placeholder={t('checkout.phonePlaceholder')}
            className="w-full rounded-lg border border-line bg-cream px-3 py-2 font-mono text-xs focus:border-brand-700 focus:outline-none focus:ring-1 focus:ring-brand-700"
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label htmlFor="tma-checkout-city" className="mb-1 block text-xs font-semibold text-ink2">
              City *
            </label>
            <select
              id="tma-checkout-city"
              value={isPickup ? 'Addis Ababa' : form.city}
              disabled={isPickup}
              onChange={(event) => onChange({ ...form, city: event.target.value })}
              className="w-full rounded-lg border border-line bg-cream px-2.5 py-2 text-xs focus:border-brand-700 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
            >
              {CITY_OPTIONS.map((city) => (
                <option key={city.key} value={city.value}>
                  {t(city.key)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="tma-checkout-order-type" className="mb-1 block text-xs font-semibold text-ink2">
              {t('checkout.orderType')}
            </label>
            <select
              id="tma-checkout-order-type"
              value={form.orderType}
              onChange={(event) => {
                const orderType = event.target.value as 'delivery' | 'pickup';
                onChange({
                  ...form,
                  orderType,
                  ...(orderType === 'pickup' ? { city: 'Addis Ababa' } : {}),
                });
              }}
              className="w-full rounded-lg border border-line bg-cream px-2.5 py-2 text-xs focus:border-brand-700 focus:outline-none"
            >
              <option value="delivery">{t('checkout.orderType.delivery')}</option>
              <option value="pickup">{t('checkout.orderType.pickup')}</option>
            </select>
          </div>
        </div>

        {isPickup ? (
          <div className="rounded-lg border border-line bg-cream p-3 text-xs text-ink2">
            <p className="mb-0.5 font-semibold text-ink">{t('checkout.orderType.pickup')}</p>
            <p className="leading-relaxed text-muted">{t('checkout.pickupInfo')}</p>
          </div>
        ) : (
          <div>
            <label htmlFor="tma-location" className="mb-1 block text-xs font-semibold text-ink2">
              Specific Delivery Area / Landmark *
            </label>
            <input
              id="tma-location"
              type="text"
              required
              minLength={2}
              value={form.location}
              onChange={(event) => onChange({ ...form, location: event.target.value })}
              placeholder={t('checkout.locationPlaceholder')}
              className="w-full rounded-lg border border-line bg-cream px-3 py-2 text-xs focus:border-brand-700 focus:outline-none focus:ring-1 focus:ring-brand-700"
            />
          </div>
        )}

        <div>
          <label htmlFor="tma-notes" className="mb-1 block text-xs font-semibold text-ink2">
            Order Notes (Optional)
          </label>
          <textarea
            id="tma-notes"
            rows={2}
            maxLength={500}
            value={form.notes}
            onChange={(event) => onChange({ ...form, notes: event.target.value })}
            placeholder={isPickup ? t('checkout.notesPlaceholder.pickup') : t('checkout.notesPlaceholder')}
            className="w-full rounded-lg border border-line bg-cream px-3 py-1.5 text-xs focus:border-brand-700 focus:outline-none focus:ring-1 focus:ring-brand-700"
          />
        </div>

        <div className="space-y-1 rounded-lg border border-line bg-cream p-3 text-xs">
          {discountAmount > 0 && (
            <>
              <div className="flex justify-between text-ink2">
                <span>{t('cart.subtotal')}</span>
                <span className="font-mono">{formatEtb(total)}</span>
              </div>
              <div className="flex justify-between font-semibold text-emerald-700">
                <span>
                  {t('cart.discount')}
                  {discountLabel ? ` (${discountLabel})` : ''}
                </span>
                <span className="font-mono">-{formatEtb(discountAmount)}</span>
              </div>
            </>
          )}
          <div className="flex justify-between font-semibold text-ink">
            <span>{t('checkout.total')}</span>
            <span className="font-mono text-brand-900">{formatEtb(netTotal)}</span>
          </div>
          <p className="text-xs text-muted">
            Receipt will be sent directly to your Telegram chat.
          </p>
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-lg bg-brand-solid py-2.5 text-xs font-semibold text-white shadow-sm hover:brightness-95 disabled:opacity-50"
        >
          {submitting ? t('checkout.submitting') : t('checkout.submit', { total: formatEtb(netTotal) })}
        </button>
      </form>
    </div>
  );
}
