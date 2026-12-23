import React, { useState, useEffect } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import type { RootState } from '../../store';
import { closeOrderModal } from '../../store/slices/uiSlice';
import { useToast } from '../ui/ToastProvider';
import { useProducts } from '../../hooks/useProducts';
import OrderReceipt from './OrderReceipt';
import type { ReceiptData } from './OrderReceipt';
import { api, type Order } from '../../services/api';
import { saveTrackingToken } from '../../utils/tracking';
import { useLanguage } from '../../LanguageContext';
import { estimateFixedDiscount, useActivePromotion } from '../../hooks/useActivePromotion';
import ButtonSpinner from '../ui/ButtonSpinner';

import { COUNTRY_CODES as _CC } from '../../constants/countries';

const OrderForm: React.FC = () => {
  const dispatch = useDispatch();
  const { toast } = useToast();
  const { orderModalOpen, orderFormMode, selectedProductId, selectedProductName } = useSelector(
    (state: RootState) => state.ui
  );
  const { products } = useProducts();
  const { t } = useLanguage();
  const { promotion } = useActivePromotion('website');

  const [formData, setFormData] = useState({
    name: '',
    phone: '',
    city: 'Addis Ababa',
    location: '',
    order_type: 'delivery',
    source: 'website',
    notes: '',
    franchiseType: 'Cosmetics Store',
    gender: 'other',
    ageGroup: '25-34',
    referral_code: localStorage.getItem('referral_code') || ''
  });
  
  const [countryCode, setCountryCode] = useState('+251');
  const [items, setItems] = useState([{ name: '', packageSize: '', qty: 1 }]);
  const [globalDeliveryDate, setGlobalDeliveryDate] = useState('');
  const [receiptFile, setReceiptFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [receiptData, setReceiptData] = useState<ReceiptData | null>(null);

  useEffect(() => {
    if (orderModalOpen) {
      setGlobalDeliveryDate('');
      if (orderFormMode === 'buy_now' && (selectedProductId || selectedProductName)) {
        // Prefer the exact variant id passed by the buy-now button. The name
        // fallback parses the legacy "Product (size)" label.
        const byId = selectedProductId
          ? products.find((p) => p.id === selectedProductId)
          : undefined;

        if (byId) {
          setItems([{ name: byId.name, packageSize: byId.package_size, qty: 1 }]);
        } else if (selectedProductName) {
          const match = selectedProductName.match(/^(.*)\s+\(([^)]+)\)$/);
          setItems([{
            name: match ? match[1].trim() : selectedProductName,
            packageSize: match ? match[2].trim() : '',
            qty: 1,
          }]);
        }
      } else {
        setItems([{ name: '', packageSize: '', qty: 1 }]);
      }
    }
  }, [orderModalOpen, orderFormMode, selectedProductId, selectedProductName, products]);

  const regionalFees: Record<string, number> = {
    'Addis Ababa': 200,
    'Other Regions': 400,
    'Abroad': 0,
  };

  if (!orderModalOpen) return null;

  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      dispatch(closeOrderModal());
    }
  };

  const hasItems = items.some(i => i.name !== '');
  const deliveryFee = (formData.order_type === 'delivery' && hasItems) ? regionalFees[formData.city] || 200 : 0;
  
  const itemsTotal = items.reduce((sum, item) => {
    const product = products.find(p => p.name === item.name && p.package_size === item.packageSize);
    const price = product ? Number(product.price) : 0;
    const qty = Number(item.qty) || 1;
    return sum + (price * qty);
  }, 0);

  const discountEstimate = estimateFixedDiscount(
    formData.source === 'website' ? promotion : null,
    items
      .filter((item) => item.name !== '')
      .map((item) => {
        const product = products.find((p) => p.name === item.name && p.package_size === item.packageSize);
        return {
          productId: product?.id ?? null,
          productGroupId: (product as any)?.product_group_id ?? null,
          quantity: Number(item.qty) || 1,
          unitPrice: product ? Number(product.price) : 0,
        };
      })
  );

  const discountAmount = discountEstimate.discountAmount;
  const total = Math.max(0, itemsTotal - discountAmount) + deliveryFee;

  const addItemRow = () => {
    setItems([...items, { name: '', packageSize: '', qty: 1 }]);
  };

  const updateItem = (index: number, field: string, value: string | number) => {
    const newItems = [...items];
    newItems[index] = { ...newItems[index], [field]: value };
    setItems(newItems);
  };

  const removeItem = (index: number) => {
    if (items.length > 1) {
      const newItems = [...items];
      newItems.splice(index, 1);
      setItems(newItems);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (items.length === 0) return;

    // Every line must reference a real catalog variant. A blank row used to be
    // submitted as "Custom Item" / "Standard" with a 1 ETB price, which put
    // fake products into the orders and broke stock deduction.
    const incompleteRow = items.findIndex(item => !item.name || !item.packageSize);
    if (incompleteRow !== -1) {
      toast(t('orderForm.incompleteItemError'), 'error');
      return;
    }
    const unmatchedRow = items.findIndex(
      item => !products.some(p => p.name === item.name && p.package_size === item.packageSize)
    );
    if (unmatchedRow !== -1) {
      toast(t('orderForm.unmatchedItemError'), 'error');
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

      let finalNotes = formData.notes;
      if (orderFormMode === 'franchise') finalNotes = `Franchise Type: ${formData.franchiseType}\n` + finalNotes;
      if (orderFormMode === 'sales') finalNotes = `Gender: ${formData.gender}, Age: ${formData.ageGroup}\n` + finalNotes;
      if (receiptUrl) finalNotes += `\nReceipt: ${receiptUrl}`;

      const orderItems = items.map(item => {
        const product = products.find(p => p.name === item.name && p.package_size === item.packageSize);
        const qty = Number(item.qty);
        return { 
          product_id: product?.id,
          name: item.name, 
          package_size: item.packageSize, 
          quantity: isNaN(qty) || qty < 1 ? 1 : qty, 
          // The receipt below shows what the customer was charged, so it
          // needs the price. The REQUEST does not: the server resolves the
          // price from the catalogue (ASE-2026-001).
          unit_price: product ? Number(product.price) : 0,
        };
      });

      // delivery_date must be YYYY-MM-DD or omitted entirely — empty string fails Zod
      const topLevelDeliveryDate = globalDeliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(globalDeliveryDate) ? globalDeliveryDate : undefined;

      // Bundle chosen country code prefix with the customer's phone entry
      const fullPhoneNumber = `${countryCode} ${formData.phone.trim()}`;

      const orderData: Record<string, unknown> = {
        source: formData.source,
        customer_name: formData.name,
        phone: fullPhoneNumber,
        city: formData.city,
        location: formData.location,
        order_type: formData.order_type,
        referral_code: formData.referral_code || undefined,
        notes: finalNotes || undefined,
        // Keep the franchise identity on the order itself; the notes
        // marker above is for compatibility with older readers.
        ...(orderFormMode === 'franchise' ? { franchise_type: formData.franchiseType } : {}),
        items: orderItems.map(({ product_id, name, package_size, quantity }) => ({
          product_id, name, package_size, quantity,
        }))
      };
      
      if (topLevelDeliveryDate) {
        orderData.delivery_date = topLevelDeliveryDate;
      }

      const res = await api.post<any>('/api/orders', orderData);
      
      if (res.success && res.data) {
        // Fetch full order via public tracking endpoint to get receipt data without 401.
        // The endpoint needs the tracking token (ASE-2026-026): the order id
        // on its own is not a capability any more.
        const trackingToken = String(res.data.tracking_token ?? '');
        // Keep the token for this browser. Without this the customer who
        // orders here has no way back to the full tracking page: the
        // token was used once for the receipt and thrown away.
        if (trackingToken) saveTrackingToken(res.data.id, trackingToken);

        const backorderedItems: string[] = Array.isArray(res.data.backordered_items)
          ? res.data.backordered_items.map(
              (item: any) => `${item.name} (${item.package_size})`
            )
          : [];
        toast(
          backorderedItems.length > 0
            ? `${t('orderForm.backorderNotice')} ${backorderedItems.join(', ')}`
            : t('orderForm.successMessage'),
          'success'
        );
        const fullOrder = await api.get<Order>(
          `/api/orders/track/${res.data.id}${trackingToken ? `?token=${encodeURIComponent(trackingToken)}` : ''}`,
        );
        if (fullOrder.success && fullOrder.data) {
          const order = fullOrder.data;
          const serverDiscount = Number(res.data.discount_total ?? (order as any).discount_total ?? 0);
          const serverSubtotal = Number(res.data.subtotal ?? (order as any).subtotal ?? 0);
          setReceiptData({
            orderId: order.id,
            customerName: order.customer_name,
            phone: order.phone,
            city: order.city || '',
            location: order.location || '',
            orderType: order.source,
            subtotal: serverSubtotal > 0 ? serverSubtotal : undefined,
            discount: serverDiscount > 0 ? serverDiscount : undefined,
            promotionTitle: res.data.promotion_title ?? (order as any).promotion_title ?? undefined,
            total: Number(order.total || order.total_amount || 0),
            items: (order.items || []).map(item => ({
              name: item.item_name,
              package_size: item.package_size || '',
              quantity: item.quantity,
              unit_price: Number(item.unit_price)
            })),
            date: order.created_at,
            trackingToken,
          });
        } else {
          // Fallback to local data
          setReceiptData({
            orderId: res.data.id,
            customerName: formData.name,
            phone: fullPhoneNumber,
            city: formData.city,
            location: formData.location,
            orderType: formData.order_type,
            subtotal: Number(res.data.subtotal ?? itemsTotal),
            discount: Number(res.data.discount_total ?? 0) || undefined,
            promotionTitle: res.data.promotion_title ?? undefined,
            total: res.data.total,
            items: orderItems,
            date: new Date().toISOString(),
            trackingToken,
          });
        }
      } else {
        const details = res.details ? '\n' + JSON.stringify(res.details) : '';
        toast((res.error || t('orderForm.errorMessage')) + details, 'error');
      }
    } catch (err: any) {
      toast(err.message || t('orderForm.errorOccurred'), 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const getFormTitle = () => {
    if (orderFormMode === 'franchise') return t('orderForm.titleFranchise');
    if (orderFormMode === 'sales') return t('orderForm.titleSales');
    return t('orderForm.titleDefault');
  };

  const getFormSubTitle = () => {
    if (orderFormMode === 'franchise') return t('orderForm.subtitleFranchise');
    if (orderFormMode === 'sales') return t('orderForm.subtitleSales');
    return `${t('orderForm.ordering')}${selectedProductName}`;
  };

  return (
    <div className="fixed inset-0 z-[999] bg-black/70 backdrop-blur-sm flex items-center justify-center p-2 overflow-y-auto" onClick={handleOverlayClick}>
      <div className="bg-parchment dark:bg-[#121212] border border-highland-gold/20 rounded-3xl w-full max-w-5xl shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200 my-4 flex flex-col max-h-[90vh]">
        
        {/* Header */}
        <div className="px-4 sm:px-8 pt-5 sm:pt-8 pb-3 sm:pb-4 flex items-center justify-between bg-parchment dark:bg-[#121212]">
          <div>
            <h3 className="font-display-lg font-black text-3xl text-obsidian dark:text-white mb-1">{getFormTitle()}</h3>
            <p className="text-base font-sans text-slate-700 dark:text-slate-300">{getFormSubTitle()}</p>
          </div>
          <button onClick={() => dispatch(closeOrderModal())} className="w-10 h-10 rounded-full hover:bg-parchment-mid text-obsidian dark:text-white flex items-center justify-center transition-all duration-200 border border-border shadow-sm">
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="px-4 sm:px-8 pb-6 sm:pb-8 overflow-y-auto flex-1 min-h-0 font-sans">
          
          {/* ── Step 1: Customer Info ── */}
          <div className="mb-8">
            <div className="flex items-center gap-3 mb-5">
              <div className="w-8 h-8 rounded-full bg-highland-gold text-obsidian flex items-center justify-center text-sm font-black font-mono shadow-md">1</div>
              <h4 className="text-base font-bold text-obsidian dark:text-white tracking-tight">{t('orderForm.customerName')}</h4>
              <div className="flex-1 h-px bg-highland-gold/20"></div>
            </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            
            {/* Row 1, Col 1: Customer Name */}
            <div className="col-span-1 md:col-span-1">
              <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.customerName')}</label>
              <input required type="text" value={formData.name} onChange={e => setFormData({...formData, name: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white" placeholder={t('orderForm.customerNamePlaceholder')} />
            </div>

            {/* Row 1, Col 2: Franchise Type OR Gender & Age Group */}
            {orderFormMode === 'franchise' ? (
              <div className="col-span-1 md:col-span-1">
                <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.franchiseType')}</label>
                <select aria-label={t('orderForm.franchiseType')} value={formData.franchiseType} onChange={e => setFormData({...formData, franchiseType: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white">
                  <option>Cosmetics Store</option>
                  <option>Pharmacy</option>
                  <option>Retail Store</option>
                  <option>Distributor</option>
                </select>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-4 col-span-1 md:col-span-1">
                <div>
                  <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.gender')}</label>
                  <select value={formData.gender} onChange={e => setFormData({...formData, gender: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white">
                    <option value="">{t('orderForm.select')}</option>
                    <option>{t('orderForm.male')}</option>
                    <option>{t('orderForm.female')}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.ageGroup')}</label>
                  <select value={formData.ageGroup} onChange={e => setFormData({...formData, ageGroup: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white">
                    <option>Under 18</option><option>19-25</option><option>26-30</option>
                    <option>31-36</option><option>37-41</option><option>42-48</option>
                  </select>
                </div>
              </div>
            )}

            {/* Row 2, Col 1: Order Type (Delivery / Pickup) */}
            <div className="col-span-1 md:col-span-1">
              <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.orderType')}</label>
              <select value={formData.order_type} onChange={e => setFormData({...formData, order_type: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white">
                <option value="delivery">{t('orderForm.delivery')}</option>
                <option value="pickup">{t('orderForm.pickup')}</option>
              </select>
            </div>

            {/* Row 2, Col 2: City / Region */}
            <div className="col-span-1 md:col-span-1">
              <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.location')}</label>
              <select value={formData.city} onChange={e => setFormData({...formData, city: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white">
                <option value="Addis Ababa">{t('orderForm.locAddis') || 'Addis Ababa'}</option>
                <option value="Other Regions">{t('orderForm.locOther') || 'Other Regions'}</option>
                <option value="Abroad">{t('orderForm.locAbroad') || 'Abroad'}</option>
              </select>
            </div>

            {/* Row 3, Col 1: Specific Location / Address */}
            <div className="col-span-1 md:col-span-1">
              <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.city')}</label>
              <input required type="text" value={formData.location} onChange={e => setFormData({...formData, location: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white" placeholder="e.g. Bole, Lideta..." />
            </div>

            {/* Row 3, Col 2: Referral Code (Optional) */}
            <div className="col-span-1 md:col-span-1">
              <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.referralCode')}</label>
              <input type="text" value={formData.referral_code} onChange={e => setFormData({...formData, referral_code: e.target.value.toUpperCase()})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white" placeholder="e.g. BIRUK10" />
            </div>

            <div className="col-span-1 md:col-span-2">
              <label className="block text-xs font-mono font-bold text-obsidian/80 dark:text-white/80 uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.phone')} <span className="text-red-500">*</span></label>
              <div className="flex w-full">
                
                {/* Dynamic Country Code Dropdown Select Menu */}
                <select 
                  value={countryCode} 
                  onChange={e => setCountryCode(e.target.value)} 
                  className="flex-shrink-0 px-3 py-3 bg-parchment-mid dark:bg-[#1A301D] border border-border border-r-0 rounded-l-xl text-obsidian dark:text-white text-base font-bold font-mono outline-none cursor-pointer min-w-[110px] max-w-[130px] transition-all focus:border-highland-gold"
                >
                  {_CC.map((country) => (
                    <option key={`${country.c}-${country.n}`} value={country.c}>
                      {country.f} {country.c}
                    </option>
                  ))}
                </select>

                <input required type="tel" value={formData.phone} onChange={e => setFormData({...formData, phone: e.target.value})} className="w-full px-4 py-3 rounded-r-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base font-mono text-obsidian dark:text-white" placeholder="911 234 567" />
              </div>
            </div>

          </div>
          </div>

          {/* ── Step 2: Order Items ── */}
          <div className="mb-8">
            <div className="flex items-center gap-3 mb-5">
              <div className="w-8 h-8 rounded-full bg-highland-gold text-obsidian flex items-center justify-center text-sm font-black font-mono shadow-md">2</div>
              <h4 className="text-base font-bold text-obsidian dark:text-white tracking-tight">{t('orderForm.itemDetailsTitle')}</h4>
              <div className="flex-1 h-px bg-highland-gold/20"></div>
            </div>

              {/* Global Delivery Date */}
              <div className="mb-4">
                <label className="block text-xs font-mono font-bold text-obsidian dark:text-white uppercase tracking-widest mb-1.5 ml-1">Delivery Date (Optional)</label>
                <input type="date" value={globalDeliveryDate} onChange={e => setGlobalDeliveryDate(e.target.value)} className="w-full max-w-xs px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-1 focus:ring-highland-gold transition-all text-base text-obsidian dark:text-white" />
              </div>

              <div className="bg-white dark:bg-[#1a2e1b] border border-highland-gold/15 rounded-2xl p-4 md:p-6 mb-4 space-y-4 shadow-sm">
                {items.map((item, index) => {
                  const selectedProductVariants = products.filter(p => p.name === item.name);
                  const availableSizes = [...new Set(selectedProductVariants.map(p => p.package_size))];
                  const selectedProduct = products.find(p => p.name === item.name && p.package_size === item.packageSize);
                  const unitPrice = selectedProduct ? Number(selectedProduct.price) : 0;
                  const lineSubtotal = unitPrice * (Number(item.qty) || 1);
                  
                  return (
                    <div key={index} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end relative border-b border-highland-gold/10 pb-4 last:border-b-0 last:pb-0">
                      {/* Item number badge */}
                      <div className="hidden md:flex md:col-span-1 items-center justify-center">
                        <span className="w-7 h-7 rounded-full bg-parchment-mid dark:bg-[#1A301D] border border-highland-gold/20 text-highland-gold text-xs font-bold flex items-center justify-center">{index + 1}</span>
                      </div>
                      <div className="col-span-12 md:col-span-3">
                        <label className="block text-xs font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">{t('orderForm.itemLabel')} <span className="text-red-500">*</span></label>
                        <select required aria-label={t('orderForm.itemLabel')} value={item.name} onChange={e => updateItem(index, 'name', e.target.value)} className="w-full px-3 py-2.5 rounded-lg bg-white dark:bg-obsidian border border-obsidian/20 dark:border-white/20 focus:border-highland-gold focus:ring-1 focus:ring-highland-gold/30 text-sm outline-none text-obsidian dark:text-white transition-all">
                          <option value="">{t('orderForm.itemPlaceholder')}</option>
                          {Array.from(new Set(products.map(p => p.name))).map(name => (
                            <option key={name} value={name}>{name}</option>
                          ))}
                        </select>
                      </div>
                      <div className="col-span-12 md:col-span-2">
                        <label className="block text-xs font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">{t('orderForm.packageSize')} <span className="text-red-500">*</span></label>
                        <select required aria-label={t('orderForm.packageSize')} value={item.packageSize} onChange={e => updateItem(index, 'packageSize', e.target.value)} className="w-full px-3 py-2.5 rounded-lg bg-white dark:bg-obsidian border border-obsidian/20 dark:border-white/20 focus:border-highland-gold focus:ring-1 focus:ring-highland-gold/30 text-sm outline-none text-obsidian dark:text-white transition-all">
                          <option value="">{t('orderForm.select')}...</option>
                          {availableSizes.length > 0 ? (
                            availableSizes.map(size => (
                              <option key={size} value={size}>{size}</option>
                            ))
                          ) : (
                            <option disabled>{t('orderForm.chooseItemFirst')}</option>
                          )}
                        </select>
                      </div>
                      <div className="col-span-6 md:col-span-2">
                        <label htmlFor={`qty-${index}`} className="block text-xs font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">{t('orderForm.qty')} <span className="text-red-500">*</span></label>
                        <input id={`qty-${index}`} required type="number" min="1" value={item.qty} onChange={e => { const v = parseInt(e.target.value); updateItem(index, 'qty', isNaN(v) ? 1 : v); }} className="w-full px-3 py-2.5 rounded-lg bg-white dark:bg-obsidian border border-obsidian/20 dark:border-white/20 focus:border-highland-gold focus:ring-1 focus:ring-highland-gold/30 text-sm outline-none text-obsidian dark:text-white font-mono transition-all" />
                      </div>
                      <div className="col-span-6 md:col-span-3">
                        <label className="block text-xs font-mono font-bold text-obsidian/70 dark:text-white/70 uppercase tracking-widest mb-1">{t('orderForm.total')}</label>
                        <div className={`w-full px-3 py-2.5 rounded-lg border text-sm font-mono flex items-center justify-between h-[42px] transition-all ${
                          unitPrice > 0
                            ? 'bg-highland-gold/10 dark:bg-highland-gold/5 border-highland-gold/30 text-obsidian dark:text-highland-gold-light font-bold'
                            : 'bg-parchment-mid dark:bg-[#1A301D] border-border text-obsidian/40 dark:text-white/40'
                        }`}>
                          <span></span>
                          <span className="font-black">{unitPrice > 0 ? `${lineSubtotal.toLocaleString()} ETB` : '—'}</span>
                        </div>
                      </div>
                      <div className="col-span-12 md:col-span-1 flex items-end justify-end">
                        {items.length > 1 && (
                          <button type="button" onClick={() => removeItem(index)} className="w-10 h-10 bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 rounded-lg flex items-center justify-center hover:bg-red-100 dark:hover:bg-red-900/30 transition-colors border border-red-200 dark:border-red-800" title="Remove item">
                            <span className="material-symbols-outlined text-lg">close</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <button type="button" onClick={addItemRow} className="w-full py-3 border-2 border-dashed border-highland-gold text-highland-gold rounded-2xl font-bold text-sm uppercase tracking-widest hover:bg-parchment-mid dark:hover:bg-[#1A301D] hover:border-highland-gold-light transition-all flex items-center justify-center gap-2">
                <span className="text-lg leading-none font-sans">+</span> {t('orderForm.addAnotherItem')}
              </button>
            </div>

          {/* Delivery info callout */}
          <div className="bg-[#e8f5e9] dark:bg-[#1A301D] border border-[#d4ecd4] dark:border-[#3a5c3a] rounded-xl p-5 mb-8 flex items-start gap-3">
            <span className="material-symbols-outlined text-[#2e7d32] dark:text-[#81c784] text-xl mt-0.5">local_shipping</span>
            <p className="text-obsidian dark:text-white text-sm leading-relaxed">
              <strong className="text-[#2e7d32] dark:text-[#81c784]">{t('orderForm.deliveryFeeInfoTitle')}</strong><br />
              {t('orderForm.deliveryFeeInfoText')}
            </p>
          </div>

          {/* ── Step 3: Additional Info ── */}
          <div className="mb-8">
            <div className="flex items-center gap-3 mb-5">
              <div className="w-8 h-8 rounded-full bg-highland-gold text-obsidian flex items-center justify-center text-sm font-black font-mono shadow-md">3</div>
              <h4 className="text-base font-bold text-obsidian dark:text-white tracking-tight">{t('orderForm.notes')}</h4>
              <div className="flex-1 h-px bg-highland-gold/20"></div>
            </div>
          
          <div className="mb-6">
            <label className="block text-xs font-mono font-bold text-obsidian/80 dark:text-white/80 uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.notes')}</label>
            <textarea value={formData.notes} onChange={e => setFormData({...formData, notes: e.target.value})} className="w-full px-4 py-3 rounded-xl bg-white dark:bg-obsidian border border-border focus:outline-none focus:border-highland-gold focus:ring-2 focus:ring-highland-gold/30 transition-all text-base text-obsidian dark:text-white min-h-[80px]" placeholder={t('orderForm.notes')} />
          </div>
          
          <div className="mb-4">
            <label className="block text-xs font-mono font-bold text-obsidian/80 dark:text-white/80 uppercase tracking-widest mb-1.5 ml-1">{t('orderForm.attachment')}</label>
            <input type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" onChange={e => setReceiptFile(e.target.files?.[0] || null)} className="w-full text-sm text-slate-700 dark:text-slate-300 file:mr-4 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-sm file:font-bold file:bg-parchment-mid dark:file:bg-[#1A301D] file:text-obsidian hover:file:bg-[#d4ecd4] dark:hover:file:bg-[#2e7d32] transition-all border border-dashed border-border p-4 rounded-xl cursor-pointer" />
          </div>
          </div>

        </form>

        {/* Footer Summary & Submit */}
        <div className="bg-obsidian border-t border-highland-gold/10 px-4 sm:px-8 py-3.5 sm:py-5 flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-3 sm:gap-4 relative z-10">
          <button disabled={submitting} type="submit" onClick={handleSubmit} className="w-full sm:w-auto min-h-[48px] px-8 py-3.5 bg-highland-gold hover:bg-highland-gold-light text-obsidian dark:text-white rounded-xl font-mono text-sm font-bold uppercase tracking-widest shadow-lg hover:shadow-highland-gold/25 transition-all duration-300 disabled:opacity-70 flex items-center justify-center gap-2">
            {submitting ? (
              <>
                <ButtonSpinner className="w-4 h-4 text-obsidian dark:text-white" />
                {t('common.loading')}
              </>
            ) : (
              t('common.submit')
            )}
          </button>
          
          <div className="text-right">
            <div className="text-white/70 text-xs font-mono mb-1">
              Subtotal: <span className="text-white/90">{itemsTotal.toLocaleString()} {t('common.currency')}</span>
            </div>
            {discountAmount > 0 && promotion && (
              <div className="text-emerald-300 text-xs font-mono mb-1">
                Discount ({promotion.title_en}): <span className="font-bold">-{discountAmount.toLocaleString()} {t('common.currency')}</span>
              </div>
            )}
            {discountAmount === 0 && promotion && discountEstimate.minOrderShortfall > 0 && hasItems && formData.source === 'website' && (
              <div className="text-amber-300 text-[11px] font-mono mb-1">
                Add {discountEstimate.minOrderShortfall.toLocaleString()} {t('common.currency')} more to save {promotion.fixed_discount_amount.toLocaleString()} {t('common.currency')}
              </div>
            )}
            {deliveryFee > 0 && (
              <div className="text-white/70 text-xs font-mono mb-1">
                Delivery Fee: <span className="text-highland-gold/80">{deliveryFee.toLocaleString()} {t('common.currency')}</span>
              </div>
            )}
            <div className="text-white text-lg md:text-xl font-mono font-bold leading-none border-t border-white/20 pt-1">
              {t('orderForm.total')} <span className="text-highland-gold">{total.toLocaleString()} {t('common.currency')}</span>
            </div>
          </div>
        </div>

      </div>

      {/* Receipt modal */}
      {receiptData && (
        <OrderReceipt
          data={receiptData}
          onClose={() => {
            setReceiptData(null);
            dispatch(closeOrderModal());
          }}
        />
      )}
    </div>
  );
};

export default OrderForm;



