import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CheckoutView, type CheckoutFormState } from '../../src/telegram/shop/CheckoutView';
import { ConfirmationView, OrderDetailView } from '../../src/telegram/shop/ConfirmationView';
import { MiniAppI18nProvider } from '../../src/telegram/shop/MiniAppI18n';

function renderWithI18n(ui: React.ReactElement) {
  return render(<MiniAppI18nProvider>{ui}</MiniAppI18nProvider>);
}

const baseForm: CheckoutFormState = {
  customerName: 'Abebe Balcha',
  phone: '+251911223344',
  city: 'Addis Ababa',
  orderType: 'delivery',
  location: 'Bole Medhanialem',
  notes: '',
};

describe('Telegram Mini App pickup checkout', () => {
  it('shows Order Type selector with Direct Delivery and Store Pickup options', () => {
    renderWithI18n(
      <CheckoutView
        form={baseForm}
        onChange={vi.fn()}
        total={1600}
        submitting={false}
        error={null}
        onSubmit={vi.fn()}
      />
    );

    const select = screen.getByLabelText('Order Type') as HTMLSelectElement;
    expect(select.value).toBe('delivery');
    expect(screen.getByRole('option', { name: 'Direct Delivery' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Store Pickup' })).toBeInTheDocument();
    expect(screen.getByLabelText('Specific Delivery Area / Landmark *')).toBeInTheDocument();
  });

  it('resets city to Addis Ababa when switching from Other Regions to Store Pickup', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    renderWithI18n(
      <CheckoutView
        form={{ ...baseForm, city: 'Other Regions' }}
        onChange={onChange}
        total={1600}
        submitting={false}
        error={null}
        onSubmit={vi.fn()}
      />
    );

    await user.selectOptions(screen.getByLabelText('Order Type'), 'pickup');
    expect(onChange).toHaveBeenCalledWith({
      ...baseForm,
      city: 'Addis Ababa',
      orderType: 'pickup',
    });
  });

  it('hides delivery landmark input, disables city, and shows pickup info in pickup mode', () => {
    renderWithI18n(
      <CheckoutView
        form={{ ...baseForm, orderType: 'pickup' }}
        onChange={vi.fn()}
        total={1600}
        submitting={false}
        error={null}
        onSubmit={vi.fn()}
      />
    );

    expect(screen.getByText('Pickup Details')).toBeInTheDocument();
    expect(screen.queryByLabelText('Specific Delivery Area / Landmark *')).not.toBeInTheDocument();
    expect(screen.getByLabelText('City *')).toBeDisabled();
    expect(screen.getByText(/Piasa Store/i)).toBeInTheDocument();
  });

  it('renders pickup confirmation copy without delivery team messaging', () => {
    renderWithI18n(
      <ConfirmationView
        confirmation={{
          orderId: 'ORD-123',
          total: 1600,
          customerName: 'Abebe Balcha',
          phone: '+251911223344',
          city: 'Addis Ababa',
          location: 'Store Pickup',
          orderType: 'pickup',
          items: [],
        }}
        onTrackOrder={vi.fn()}
        onContinueShopping={vi.fn()}
      />
    );

    expect(screen.getByText('Pickup:')).toBeInTheDocument();
    expect(screen.getByText('Store Pickup (collect anytime)')).toBeInTheDocument();
    expect(screen.getByText(/Visit our store anytime to collect it/i)).toBeInTheDocument();
  });

  it('shows order type on OrderDetailView for pickup orders', () => {
    renderWithI18n(
      <OrderDetailView
        order={{
          id: 'ORD-123',
          status: 'Pending',
          total: 1600,
          order_type: 'pickup',
          city: 'Addis Ababa',
          location: 'Store Pickup',
          created_at: '2026-12-22T12:00:00Z',
          items: [],
        }}
        onBack={vi.fn()}
      />
    );

    expect(screen.getByText('Order Type')).toBeInTheDocument();
    expect(screen.getByText('Store Pickup')).toBeInTheDocument();
    expect(screen.getByText('Store Pickup (collect anytime)')).toBeInTheDocument();
  });
});
