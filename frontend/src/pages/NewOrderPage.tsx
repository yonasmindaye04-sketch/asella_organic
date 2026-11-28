/**
 * frontend/src/pages/NewOrderPage.tsx
 */

import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useGroupedProducts } from '../hooks/useProducts';
import { api } from '../services/api';
import { isInStock, stockLevel } from '../utils/stock';
import { COUNTRY_CODES as _CC } from '../constants/countries';
import DashboardLayout from '../layouts/DashboardLayout';

interface OrderItem {
  product_id:   string;
  name:         string;
  package_size: string;
  quantity:     number;
  unit_price:   number;
}

interface OrderForm {
  customer_name: string;
  phone:         string;
  city:          string;
  location:      string;
  source:        string;
  order_type:    string;
  referral_code: string;
  gender:        string;
  age_group:     string;
  notes:         string;
  items:         OrderItem[];
}

const EMPTY_ITEM: OrderItem = {
  product_id:   '',
  name:         '',
  package_size: '',
  quantity:     1,
  unit_price:   0,
};

const SOURCES = ['walk-in', 'phone', 'website'];
const AGE_GROUPS = ['under-18', '18-24', '25-34', '35-44', '45-54', '55+'];
const CITIES = ['Addis Ababa', 'Other Regions', 'Abroad'];

export default function NewOrderPage() {
  const navigate = useNavigate();
  const { groupedProducts, loading: productsLoading } = useGroupedProducts();

  const [form, setForm] = useState<OrderForm>({
    customer_name: '',
    phone:         '',
    city:          'Addis Ababa',
    location:      '',
    source:        'phone',
    order_type:    'delivery',
    referral_code: '',
    gender:        '',
    age_group:     '',
    notes:         '',
    items:         [{ ...EMPTY_ITEM }],
  });

  const [countryCode, setCountryCode] = useState('+251');
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError]           = useState<string | null>(null);

  function updateItem(index: number, field: keyof OrderItem, value: string | number) {
    setForm(f => {
      const items = [...f.items];
      items[index] = { ...items[index]!, [field]: value };
      return { ...f, items };
    });
  }



  function addItem() {
    setForm(f => ({ ...f, items: [...f.items, { ...EMPTY_ITEM }] }));
  }

  function removeItem(index: number) {
    setForm(f => ({ ...f, items: f.items.filter((_, i) => i !== index) }));
  }

  const regionalFees: Record<string, number> = {
    'Addis Ababa': 150,
    'Other Regions': 400,
    'Abroad': 0
  };

  const hasItems = form.items.some(i => i.product_id !== '');
  const deliveryFee = (form.order_type === 'delivery' && hasItems) ? regionalFees[form.city] || 200 : 0;

  const total = form.items.reduce(
    (sum, item) => sum + item.unit_price * item.quantity,
    0
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    // Out-of-stock check
    const outOfStockItems = form.items.filter(item => {
      if (!item.product_id) return false;
      const group = groupedProducts.find(g => g.name === item.name);
      if (!group) return false;
      const variant = group.variants.find(v => v.id === item.product_id);
      return variant && !isInStock(variant);
    });
    if (outOfStockItems.length > 0) {
      setError(
        `Out of stock: ${outOfStockItems.map(i => `${i.name} (${i.package_size})`).join(', ')}. ` +
        `Please remove these items or choose a different product.`
      );
      return;
    }

    const zeroPriceItems = form.items.filter(i => i.unit_price === 0);
    if (zeroPriceItems.length > 0) {
      setError(
        `No price for: ${zeroPriceItems.map(i => i.name || 'unnamed item').join(', ')}. ` +
        `Please select a product and its size — the price comes from the catalogue.`
      );
      return;
    }

    setSubmitting(true);
    try {
      let receiptUrl = '';

      if (receiptFile) {
        const fileData = new FormData();
        fileData.append('receipt', receiptFile);
        const uploadRes = await api.post<any>('/api/upload/receipt', fileData);
        if (uploadRes.success && uploadRes.data) {
          receiptUrl = uploadRes.data.url;
        }
      }

      let finalNotes = form.notes || '';
      if (receiptUrl) finalNotes = finalNotes + `\nReceipt: ${receiptUrl}`;

      const fullPhoneNumber = `${countryCode} ${form.phone.trim()}`;

      const payload = {
        customer_name: form.customer_name,
        phone:         fullPhoneNumber,
        city:          form.city,
        location:      form.location,
        source:        form.source,
        order_type:    form.order_type,
        referral_code: form.referral_code || undefined,
        gender:        form.gender        || undefined,
        age_group:     form.age_group     || undefined,
        notes:         finalNotes.trim()  || undefined,
        items: form.items.map(item => ({
          name:         item.name,
          package_size: item.package_size,
          quantity:     item.quantity,
          product_id:   item.product_id,
        })),
      };

      const res = await api.post<any>('/api/orders', payload);
      if (res.success && res.data) {
        // The server prices the order from the catalogue, so its total is
        // the authoritative one.
        const serverTotal = Number(res.data.total ?? total);
        navigate(`/dashboard/tracking`, {
          state: { successMessage: `Order ${res.data.id} created — Total: ETB ${serverTotal.toLocaleString()}` }
        });
      } else {
        setError(
          res.details
            ? Object.values(res.details).flat().join(', ')
            : res.error ?? 'Failed to create order. Please try again.'
        );
      }
    } catch (err: any) {
      console.error(err);
      setError(err.message || 'An error occurred');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DashboardLayout>
    <div className="p-4 md:p-8 font-sans w-full max-w-5xl mx-auto">
      <div className="bg-[#FAF9F6] dark:bg-[#121212] border border-[#d4ecd4] dark:border-border rounded-3xl w-full shadow-lg overflow-hidden animate-in fade-in duration-300 flex flex-col">

        {/* Header */}
        <div className="px-8 pt-8 pb-4 bg-[#FAF9F6] dark:bg-[#121212]">
          <h3 className="font-sans font-black text-3xl text-obsidian dark:text-white mb-1 tracking-tight">New Sales Order</h3>
          <p className="text-sm font-sans text-slate-500 dark:text-slate-300">Stock deduction happens automatically when order status reaches Delivered.</p>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="px-8 pb-8 flex-1 min-h-0 overflow-y-auto">

          {/* ── Step 1: Customer Info ── */}
          <div className="mb-8">
            <div className="flex items-center gap-3 mb-5">
              <div className="w-8 h-8 rounded-full bg-highland-gold text-obsidian flex items-center justify-center text-sm font-black font-mono shadow-md">1</div>
              <h4 className="text-base font-bold text-obsidian dark:text-white tracking-tight">Customer Information</h4>
              <div className="flex-1 h-px bg-highland-gold/20"></div>
            </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">

            <div className="col-span-1 md:col-span-1">
              <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Customer Name *</label>
              <input required type="text" value={form.customer_name} onChange={e => setForm({...form, customer_name: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white" placeholder="Full name" />
            </div>

            <div className="col-span-1 md:col-span-1">
              <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Phone Number *</label>
              <div className="flex w-full">
                <select
                  value={countryCode}
                  onChange={e => setCountryCode(e.target.value)}
                  className="flex-shrink-0 px-3 py-3 bg-parchment-mid dark:bg-[#1A301D] border border-[#d4ecd4] dark:border-border border-r-0 rounded-l-xl text-obsidian dark:text-white text-sm font-bold font-mono outline-none cursor-pointer max-w-[150px] transition-all focus:border-highland-gold"
                >
                  {_CC.map((country) => (
                    <option key={`${country.c}-${country.n}`} value={country.c}>
                      {country.f} {country.c}
                    </option>
                  ))}
                </select>
                <input required type="tel" value={form.phone} onChange={e => setForm({...form, phone: e.target.value})} className="w-full px-4 py-3 rounded-r-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white font-mono" placeholder="911 234 567" />
              </div>
            </div>

            <div className="col-span-1 md:col-span-1">
              <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">City *</label>
              <select required value={form.city} onChange={e => setForm({...form, city: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white">
                <option value="">— Select city —</option>
                {CITIES.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>

            <div className="col-span-1 md:col-span-1">
              <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Location / Address *</label>
              <input required type="text" value={form.location} onChange={e => setForm({...form, location: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white" placeholder="e.g. Bole, near airport..." />
            </div>

            <div className="col-span-1 md:col-span-1">
              <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Source</label>
              <select value={form.source} onChange={e => setForm({...form, source: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white">
                {SOURCES.map(s => <option key={s} value={s}>{s === 'walk-in' ? 'Walk-in' : s === 'phone' ? 'Phone' : 'Website'}</option>)}
              </select>
            </div>

            <div className="grid grid-cols-2 gap-4 col-span-1 md:col-span-1">
              <div>
                <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Gender</label>
                <select value={form.gender} onChange={e => setForm({...form, gender: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white">
                  <option value="">—</option>
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Age Group</label>
                <select value={form.age_group} onChange={e => setForm({...form, age_group: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white">
                  <option value="">—</option>
                  {AGE_GROUPS.map(a => <option key={a} value={a}>{a}</option>)}
                </select>
              </div>
            </div>

            <div className="col-span-1 md:col-span-1">
              <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Order Type</label>
              <select value={form.order_type} onChange={e => setForm({...form, order_type: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white">
                <option value="delivery">Delivery</option>
                <option value="pickup">Pickup</option>
              </select>
            </div>

            <div className="col-span-1 md:col-span-1">
              <label className="block text-[10px] font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Referral Code</label>
              <input type="text" value={form.referral_code} onChange={e => setForm({...form, referral_code: e.target.value.toUpperCase()})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white" placeholder="e.g. BIRUK10" />
            </div>

          </div>
          </div>

          {/* ── Step 2: Order Items ── */}
          <div className="mb-8">
            <div className="flex items-center gap-3 mb-5">
              <div className="w-8 h-8 rounded-full bg-highland-gold text-obsidian flex items-center justify-center text-sm font-black font-mono shadow-md">2</div>
              <h4 className="text-base font-bold text-obsidian dark:text-white tracking-tight">Order Items</h4>
              <div className="flex-1 h-px bg-highland-gold/20"></div>
            </div>

            {productsLoading ? (
              <p className="text-sm text-slate-500 mb-4">Loading products...</p>
            ) : (
              <div className="bg-white dark:bg-[#1a2e1b] border border-highland-gold/15 rounded-2xl p-4 md:p-6 mb-4 space-y-4 shadow-sm">
                {form.items.map((item, index) => {
                  const selectedGroup = groupedProducts.find(p => p.name === item.name);
                  const availableVariants = selectedGroup ? selectedGroup.variants : [];
                  const selectedVariant = item.product_id ? availableVariants.find(v => v.id === item.product_id) : null;
                  const isOutOfStock = selectedVariant && !isInStock(selectedVariant);
                  const stockQty = selectedVariant ? stockLevel(selectedVariant) : null;

                  return (
                    <div key={index} className="border-b border-highland-gold/10 pb-4 last:border-b-0 last:pb-0">
                      <div className="grid grid-cols-12 gap-3 items-end relative">

                      {/* Item number badge */}
                      <div className="hidden md:flex md:col-span-1 items-center justify-center">
                        <span className="w-7 h-7 rounded-full bg-parchment-mid dark:bg-[#1A301D] border border-highland-gold/20 text-highland-gold text-xs font-bold flex items-center justify-center">{index + 1}</span>
                      </div>

                      <div className="col-span-12 md:col-span-3">
                        <label className="block text-[10px] font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">Item <span className="text-red-500">*</span></label>
                        <select required value={item.name} onChange={e => {
                          const newName = e.target.value;
                          updateItem(index, 'name', newName);
                          updateItem(index, 'package_size', '');
                          updateItem(index, 'product_id', '');
                          updateItem(index, 'unit_price', 0);
                        }} className="w-full px-3 py-2.5 rounded-lg bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:border-highland-gold focus:ring-1 focus:ring-highland-gold text-sm outline-none transition-all text-obsidian dark:text-white">
                          <option value="">— Select Item —</option>
                          {groupedProducts.map(group => (
                            <option key={group.name} value={group.name}>{group.name}</option>
                          ))}
                        </select>
                      </div>

                      <div className="col-span-12 md:col-span-2">
                        <label className="block text-[10px] font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">Size <span className="text-red-500">*</span></label>
                        <select required value={item.package_size} onChange={e => {
                          const size = e.target.value;
                          const variant = availableVariants.find(v => v.package_size === size);
                          updateItem(index, 'package_size', size);
                          if (variant) {
                            updateItem(index, 'product_id', variant.id);
                            updateItem(index, 'unit_price', Number(variant.price));
                          }
                        }} className={`w-full px-3 py-2.5 rounded-lg bg-white dark:bg-obsidian border focus:ring-1 focus:ring-highland-gold/30 text-sm outline-none transition-all text-obsidian dark:text-white ${
                          isOutOfStock ? 'border-red-400 focus:border-red-400' : 'border-[#d4ecd4] dark:border-border focus:border-highland-gold'
                        }`}>
                          <option value="">— Size —</option>
                          {availableVariants.map(variant => (
                            <option key={variant.id} value={variant.package_size}>{variant.package_size}</option>
                          ))}
                        </select>
                      </div>

                      <div className="col-span-6 md:col-span-2">
                        <label className="block text-[10px] font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">Qty <span className="text-red-500">*</span></label>
                        <input required type="number" min="1" value={item.quantity} onChange={e => updateItem(index, 'quantity', Number(e.target.value))} className="w-full px-3 py-2.5 rounded-lg bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:border-highland-gold focus:ring-1 focus:ring-highland-gold/30 text-sm outline-none font-mono transition-all text-obsidian dark:text-white" />
                      </div>

                      <div className="col-span-6 md:col-span-3">
                        <label className="block text-[10px] font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">Subtotal</label>
                        <div className={`w-full px-3 py-2.5 rounded-lg border text-sm font-mono flex items-center justify-between h-[42px] transition-all ${
                          item.unit_price > 0
                            ? 'bg-highland-gold/10 dark:bg-highland-gold/5 border-highland-gold/30 text-obsidian dark:text-highland-gold-light font-bold'
                            : 'bg-parchment-mid dark:bg-[#1A301D] border-[#d4ecd4] dark:border-border text-obsidian/40 dark:text-white/40'
                        }`}>
                          <span></span>
                          <span className="font-black">{item.unit_price > 0 ? `${(item.unit_price * item.quantity).toLocaleString()} ETB` : '—'}</span>
                        </div>
                      </div>

                      <div className="col-span-12 md:col-span-1 flex items-center justify-end gap-2 h-[42px]">
                        {form.items.length > 1 && (
                          <button type="button" onClick={() => removeItem(index)} className="w-10 h-10 bg-red-50 text-red-600 rounded-lg flex items-center justify-center hover:bg-red-100 transition-colors border border-red-200 shadow-sm" title="Remove Item">
                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" d="M6 18L18 6M6 6l12 12" />
                            </svg>
                          </button>
                        )}
                      </div>

                      </div>

                      {/* Out of stock warning banner */}
                      {isOutOfStock && (
                        <div className="mt-2 flex items-center gap-2 px-3 py-2 bg-red-50 border border-red-200 rounded-lg">
                          <span className="text-red-500 text-base"></span>
                          <span className="text-xs font-bold text-red-600">
                            Out of Stock — <span className="font-semibold">{item.name} ({item.package_size})</span> currently has no available stock. Please remove this item or choose a different product.
                          </span>
                        </div>
                      )}

                      {/* Low stock warning */}
                      {!isOutOfStock && stockQty !== null && stockQty > 0 && stockQty <= (selectedVariant?.low_stock_threshold ?? 5) && (
                        <div className="mt-2 flex items-center gap-2 px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg">
                          <span className="text-amber-500 text-base"></span>
                          <span className="text-xs font-bold text-amber-700">
                            Low Stock — Only <span className="font-semibold">{stockQty}</span> unit{stockQty !== 1 ? 's' : ''} remaining for {item.name} ({item.package_size}).
                          </span>
                        </div>
                      )}

                    </div>
                  );
                })}
              </div>
            )}

            <button type="button" onClick={addItem} className="w-full py-3 border-2 border-dashed border-highland-gold text-highland-gold rounded-2xl font-bold text-xs uppercase tracking-widest hover:bg-parchment-mid dark:hover:bg-[#1A301D] hover:border-highland-gold-light transition-all flex items-center justify-center gap-2">
              <span className="text-lg leading-none font-sans">+</span> Add Another Item
            </button>
          </div>

          {/* ── Step 3: Notes & Attachments ── */}
          <div className="mb-8">
            <div className="flex items-center gap-3 mb-5">
              <div className="w-8 h-8 rounded-full bg-highland-gold text-obsidian flex items-center justify-center text-sm font-black font-mono shadow-md">3</div>
              <h4 className="text-base font-bold text-obsidian dark:text-white tracking-tight">Notes & Attachments</h4>
              <div className="flex-1 h-px bg-highland-gold/20"></div>
            </div>
          <div className="grid grid-cols-1 gap-6 mb-4">
            <div>
              <label className="block text-[10px] font-mono font-bold text-obsidian uppercase tracking-widest mb-1.5 ml-1">Notes (Optional)</label>
              <textarea value={form.notes} onChange={e => setForm({...form, notes: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-[#d4ecd4] dark:border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-sm text-obsidian dark:text-white min-h-[80px]" placeholder="Any specific requirements for your order..." />
            </div>

            <div>
              <label className="block text-[10px] font-mono font-bold text-obsidian uppercase tracking-widest mb-1.5 ml-1">Attachment (Receipt / ID)</label>
              <input type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" onChange={e => setReceiptFile(e.target.files?.[0] || null)} className="w-full text-xs text-slate-500 dark:text-slate-300 file:mr-4 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-bold file:bg-parchment-mid dark:file:bg-[#1A301D] file:text-obsidian dark:file:text-white hover:file:bg-[#d4ecd4] dark:hover:file:bg-[#2e7d32] transition-all border border-dashed border-[#d4ecd4] dark:border-border p-4 rounded-xl cursor-pointer" />
            </div>
          </div>
          </div>

          {/* Error Message */}
          {error && (
            <div className="mb-4 bg-red-50 border border-red-200 text-red-800 rounded-xl px-4 py-3 text-sm font-medium flex items-start gap-2 shadow-sm">
              <span className="material-symbols-outlined text-lg">error</span>
              <div>{error}</div>
            </div>
          )}

        </form>

        {/* Footer Summary & Submit */}
        <div className="bg-obsidian border-t border-highland-gold/10 px-8 py-5 flex items-center justify-between mt-auto">
          <button disabled={submitting || productsLoading} onClick={handleSubmit} className="px-8 py-3.5 bg-highland-gold hover:bg-highland-gold-light text-obsidian dark:text-white rounded-xl font-mono text-xs font-bold uppercase tracking-widest shadow-lg hover:shadow-highland-gold/25 transition-all duration-300 disabled:opacity-70 disabled:cursor-not-allowed flex items-center gap-2">
            {submitting ? (
              <>Processing...</>
            ) : (
              <>
                <span className="material-symbols-outlined text-lg leading-none">check_circle</span>
                Create Order
              </>
            )}
          </button>

          <div className="text-right">
            {deliveryFee > 0 && (
              <div className="text-white/70 text-xs font-mono mb-1">
                Delivery Fee: <span className="text-highland-gold/80">{deliveryFee.toLocaleString()} ETB</span>
              </div>
            )}
            <div className="text-white text-lg md:text-xl font-mono font-bold leading-none">
              Total: <span className="text-highland-gold">{total.toLocaleString()} ETB</span>
            </div>
          </div>
        </div>

      </div>
    </div>
    </DashboardLayout>
  );
}