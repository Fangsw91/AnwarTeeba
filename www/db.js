/* مخزن البيانات المحلي (IndexedDB) + منطق الجرد. كل شي محفوظ على الجهاز نفسه. */
(function (root) {
  const Inv = (root.Inv = root.Inv || {});
  const { parse, stringify, parseNumber, safeText, cleanBarcode } = Inv.csv;

  const r3 = x => Math.round(x * 1000) / 1000;
  const r6 = x => Math.round(x * 1e6) / 1e6;
  /** مفتاح الباركود: بدون أصفار بادئة (UPC-A و EAN-13 لنفس الصنف يتطابقوا) */
  const TAX_RATES = [0, 1, 2, 4, 5, 10, 16];
  const bkey = b => String(b == null ? '' : b).replace(/^0+(?=\d)/, '');

  /** تطبيع للبحث: يشيل التشكيل ويوحّد الألف والياء والتاء المربوطة والأرقام العربية */
  function norm(s) {
    return String(s == null ? '' : s).toLowerCase()
      .replace(/[ً-ٰٟـ]/g, '')
      .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
      .replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x0660))
      .replace(/\s+/g, ' ').trim();
  }

  /* كلمات عناوين الأعمدة المعروفة (بعد التطبيع: ة→ه، أ→ا). الترتيب = الأولوية. */
  const HEADER_WORDS = {
    barcode: ['رقم الماده', 'رقم الصنف', 'الباركود', 'باركود', 'كود', 'رمز', 'barcode', 'code', 'sku'],
    name: ['اسم الماده', 'اسم الصنف', 'الاسم', 'الصنف', 'البيان', 'name', 'description', 'الماده'],
    unit: ['الوحده', 'وحده', 'unit'],
    system: ['الكميه الدفتريه', 'الكميه', 'الرصيد', 'رصيد', 'المخزون', 'qty', 'quantity', 'stock', 'balance'],
    tax: ['نسبه الضريبه', 'الضريبه', 'ضريبه', 'tax', 'vat'],
    cost: ['اخر سعر شراء', 'سعر الشراء', 'سعر شراء', 'سعر التكلفه', 'التكلفه', 'تكلفه', 'الكلفه', 'كلفه', 'cost', 'price'],
  };

  function detectColumns(row) {
    const heads = row.map(c => norm(c));
    const used = new Set();
    const col = {};
    for (const key of ['barcode', 'name', 'unit', 'system', 'tax', 'cost']) {
      col[key] = -1;
      outer:
      for (const kw of HEADER_WORDS[key]) {
        for (let i = 0; i < heads.length; i++) {
          if (!used.has(i) && heads[i] && heads[i].includes(kw)) { col[key] = i; used.add(i); break outer; }
        }
      }
    }
    const found = Object.values(col).some(i => i >= 0);
    const isHeader = found && !(col.barcode >= 0 && /^\d+$/.test(heads[col.barcode]));
    return { col, isHeader };
  }

  /** باركود من خلية: أرقام Excel أو نص. يشيل الفراغات والرموز الزايدة بالأطراف */
  function cleanCode(v) {
    if (v == null) return '';
    let s = typeof v === 'number' ? String(v) : cleanBarcode(String(v));
    s = s.replace(/\s+/g, '').replace(/^[\/\\.,;:*#\-_]+|[\/\\.,;:*#\-_]+$/g, '');
    return /^0+$/.test(s) ? '' : s;
  }
  function parseTax(v) {
    if (v == null || String(v).trim() === '') return undefined;
    let n = typeof v === 'number' ? v : parseNumber(String(v).replace('%', ''));
    if (n > 0 && n < 1) n = n * 100;           // 0.16 → 16
    n = Math.round(n * 100) / 100;
    return TAX_RATES.includes(n) ? n : undefined;
  }
  const cellNum = v => (v === '' || v == null || String(v).trim() === '') ? null : (typeof v === 'number' ? v : parseNumber(v));

  const SAMPLE_ROWS = [
    ['6281000000011', 'حليب نادك طويل الأجل 1 لتر', 'حبة', '48', '0.85'],
    ['6281000000028', 'أرز بسمتي 5 كغم', 'كيس', '20', '6.40'],
    ['6281000000035', 'زيت دوار الشمس 1.8 لتر', 'حبة', '36', '3.10'],
    ['6281000000042', 'سكر ناعم 1 كغم', 'كيس', '60', '0.75'],
    ['6281000000059', 'شاي ليبتون 100 كيس', 'علبة', '24', '2.20'],
    ['6281000000066', 'معكرونة سباغيتي 400 غم', 'كيس', '90', '0.45'],
    ['6281000000073', 'تونة 185 غم', 'علبة', '72', '0.95'],
    ['6281000000080', 'مياه معدنية 1.5 لتر', 'حبة', '120', '0.18'],
    ['', 'بندورة', 'كغم', '35.5', '0.60'],
    ['', 'خيار', 'كغم', '22', '0.55'],
  ];

  function createStore() {
    let db = null;
    let S = null;
    let changeCb = null, dbNameUsed;

    function resetState() {
      S = {
        products: new Map(),      // id → منتج
        byBarcode: new Map(),     // مفتاح الباركود → منتج
        noCode: new Map(),        // اسم مطبّع → منتج بدون باركود
        totals: new Map(),        // id → مجموع المعدود
        counts: [],               // سجل العدّ بالترتيب
        meta: {},
        nextProductId: 1,
        nextCountId: 1,
      };
    }

    /* ---------- IndexedDB ---------- */
    function openDb(name) {
      return new Promise((res, rej) => {
        const r = indexedDB.open(name, 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          d.createObjectStore('products', { keyPath: 'id' });
          d.createObjectStore('counts', { keyPath: 'id' });
          d.createObjectStore('meta', { keyPath: 'key' });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    function getAll(store) {
      return new Promise((res, rej) => {
        const r = db.transaction(store, 'readonly').objectStore(store).getAll();
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    /** ينفّذ عدة عمليات بعملية واحدة (كلها تنجح أو كلها تفشل) */
    function write(stores, fn) {
      return new Promise((res, rej) => {
        const t = db.transaction(stores, 'readwrite');
        t.oncomplete = () => { res(); if (changeCb) try { changeCb(); } catch (e) {} };
        t.onerror = () => rej(t.error);
        t.onabort = () => rej(t.error || new Error('فشل الحفظ'));
        fn(t);
      });
    }
    const plain = p => ({ id: p.id, barcode: p.barcode, name: p.name, unit: p.unit, system: p.system, cost: p.cost, source: p.source, tax: p.tax == null ? null : p.tax, pm: !!p.pm, tm: !!p.tm, um: !!p.um });

    function indexProduct(p) {
      p._n = norm(p.name);
      p._k = p.barcode ? bkey(p.barcode) : '';
      S.products.set(p.id, p);
      if (p._k) S.byBarcode.set(p._k, p);
      else S.noCode.set(p._n, p);
      if (p.id >= S.nextProductId) S.nextProductId = p.id + 1;
    }

    async function init(dbName) {
      resetState();
      dbNameUsed = dbName;
      db = await openDb(dbName || 'inventory-offline');
      const [prods, counts, metas] = await Promise.all([getAll('products'), getAll('counts'), getAll('meta')]);
      prods.forEach(p => { if (p.system === undefined) p.system = null; if (p.tax === undefined) p.tax = null; indexProduct(p); });
      counts.sort((a, b) => a.id - b.id);
      for (const c of counts) {
        S.counts.push(c);
        S.totals.set(c.productId, r3((S.totals.get(c.productId) || 0) + c.qty));
        if (c.id >= S.nextCountId) S.nextCountId = c.id + 1;
      }
      metas.forEach(m => { S.meta[m.key] = m.value; });
    }

    /* ---------- الإعدادات ---------- */
    const getMeta = (k, def) => (k in S.meta ? S.meta[k] : def);
    async function setMeta(k, v) {
      await write('meta', t => t.objectStore('meta').put({ key: k, value: v }));
      S.meta[k] = v;
    }

    /* ---------- الأصناف ---------- */
    function parseProductRows(rows) {
      const items = [], errors = [];
      let skipped = 0;
      if (!rows.length) return { items, errors, skipped, columns: null };

      let { col, isHeader } = detectColumns(rows[0]);
      let start = 0;
      if (isHeader) start = 1;
      else col = { barcode: 0, name: 1, unit: 2, system: 3, cost: 4, tax: 5 };   // بدون عناوين: الترتيب القديم
      if (col.name < 0) throw new Error('لا يوجد عمود اسم الصنف في الملف');
      const get = (row, i) => (i >= 0 ? row[i] : undefined);

      for (let i = start; i < rows.length; i++) {
        const row = rows[i], line = i + 1;
        if (!row || !row.some(x => String(x == null ? '' : x).trim() !== '')) continue;
        const rawBarcode = get(row, col.barcode);
        if (typeof rawBarcode === 'string' && /^\d+(\.\d+)?E\+\d+$/i.test(rawBarcode.trim())) {
          skipped++;
          if (errors.length < 5) errors.push(`سطر ${line}: الباركود بصيغة علمية (E+)، ويجب أن يكون عمود الباركود نصاً`);
          continue;
        }
        const name = String(get(row, col.name) == null ? '' : get(row, col.name)).replace(/\s+/g, ' ').trim();
        if (!name) { skipped++; if (errors.length < 5) errors.push(`سطر ${line}: الاسم فارغ`); continue; }
        const unit = String(get(row, col.unit) == null ? '' : get(row, col.unit)).trim();
        const sys = col.system >= 0 ? cellNum(get(row, col.system)) : undefined;
        const cost = col.cost >= 0 ? cellNum(get(row, col.cost)) : undefined;
        const tax = col.tax >= 0 ? parseTax(get(row, col.tax)) : undefined;
        items.push({
          barcode: cleanCode(rawBarcode).slice(0, 64),
          name: name.slice(0, 190),
          unit: unit ? unit.slice(0, 20) : undefined,
          system: sys === undefined ? undefined : (sys === null ? null : r3(sys)),
          cost: cost == null ? undefined : r6(Math.max(0, cost)),
          tax,
        });
      }
      return { items, errors, skipped, columns: col };
    }

    function findExisting(barcode, name) {
      return barcode ? S.byBarcode.get(bkey(barcode)) : S.noCode.get(norm(name));
    }

    async function importProducts(rows) {
      const { items, errors, skipped } = parseProductRows(rows);
      let inserted = 0, updated = 0, duplicates = 0;
      const changed = [];
      const seen = new Map();   // باركود → اسم، لاكتشاف تكرار الباركود داخل نفس الملف
      for (const it of items) {
        let barcode = it.barcode;
        if (barcode) {
          const k = bkey(barcode);
          if (seen.has(k) && seen.get(k) !== norm(it.name)) {
            // نفس الباركود لصنفين مختلفين: الثاني يُضاف بدون باركود (يُلقى بالاسم) بدل ما نخسره
            duplicates++;
            if (errors.length < 5) errors.push(`باركود مكرر ${barcode}: «${it.name}» أُضيف بدون باركود`);
            barcode = '';
          } else seen.set(k, norm(it.name));
        }
        const ex = findExisting(barcode, it.name);
        if (ex) {
          ex.name = it.name; ex._n = norm(ex.name);
          if (it.unit !== undefined && !ex.um) ex.unit = it.unit;
          if (it.system !== undefined) ex.system = it.system;
          if (it.cost !== undefined && !ex.pm) ex.cost = it.cost;          // السعر المعدّل يدوياً ما بينمسح
          if (it.tax !== undefined && !ex.tm) ex.tax = it.tax;
          ex.source = 'import';
          if (!ex.barcode) S.noCode.set(ex._n, ex);
          if (!changed.includes(ex)) changed.push(ex);
          updated++;
        } else {
          const p = {
            id: S.nextProductId, barcode: barcode || undefined, name: it.name,
            unit: it.unit || 'حبة', system: it.system === undefined ? null : it.system,
            cost: it.cost === undefined ? 0 : it.cost, source: 'import', tax: it.tax === undefined ? null : it.tax,
          };
          indexProduct(p);
          changed.push(p);
          inserted++;
        }
      }
      if (changed.length) {
        await write('products', t => { const st = t.objectStore('products'); changed.forEach(p => st.put(plain(p))); });
      }
      return { inserted, updated, skipped, duplicates, errors };
    }

    async function addProduct({ barcode, name, unit }) {
      barcode = cleanCode(barcode);
      name = String(name || '').trim();
      if (!name) throw new Error('اكتب اسم الصنف');
      if (barcode.length > 64) throw new Error('الباركود طويل');
      const ex = barcode ? S.byBarcode.get(bkey(barcode)) : null;
      if (ex) return ex;
      const p = { id: S.nextProductId, barcode: barcode || undefined, name: name.slice(0, 190), unit: (String(unit || '').trim() || 'حبة').slice(0, 20), system: null, cost: 0, source: 'staff', tax: null };
      indexProduct(p);
      try {
        await write('products', t => t.objectStore('products').put(plain(p)));
      } catch (e) {
        S.products.delete(p.id);
        if (p._k) S.byBarcode.delete(p._k); else S.noCode.delete(p._n);
        throw e;
      }
      return p;
    }

    const latinDigits = t => String(t || '').replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x06F0));
    function makeMatcher(text) {
      text = latinDigits(text).trim();
      if (!text) return null;
      const tk = bkey(text);
      // "المراعي" تطابق "مراعي" و "المراعي" (نشيل ال التعريف من الكلمات الطويلة)
      const words = norm(text).split(' ').filter(Boolean).slice(0, 4)
        .map(w => (w.length > 3 && w.startsWith('ال') ? w.slice(2) : w));
      const digits = /^\d{4,}$/.test(text), short = /^\d{1,3}$/.test(text);
      return p => (p._k && p._k === tk)
        || (digits && p.barcode && p.barcode.includes(text))
        || (short && p.barcode && p.barcode.startsWith(text))
        || (words.length > 0 && words.every(w => p._n.includes(w)));
    }
    const counted = id => S.totals.get(id) || 0;
    const view = p => ({
      id: p.id, barcode: p.barcode || null, name: p.name, unit: p.unit, counted: counted(p.id),
      cost: p.cost, system: p.system == null ? null : p.system, tax: p.tax == null ? null : p.tax, priceBase: r6(money(p).base), priceGross: r6(money(p).gross),
    });

    /** كل الأصناف المطابقة (الأقرب أولاً): الاسم يبدأ بالكلمة قبل اللي بيحتويها بالنص */
    function lookupAll(text, limit) {
      const m = makeMatcher(text);
      if (!m) return { items: [], total: 0 };
      text = latinDigits(text);
      const exact = S.byBarcode.get(bkey(String(text).trim()));
      const first = norm(text).split(' ')[0] || '';
      const numeric = /^\d+$/.test(text.trim());
      const rest = [];
      for (const p of S.products.values()) if (p !== exact && m(p)) rest.push(p);
      const rank = p => numeric ? (p.barcode && p.barcode.startsWith(text.trim()) ? 0 : p.barcode && p.barcode.includes(text.trim()) ? 1 : 2)
        : (p._n.startsWith(first) ? 0 : 1);
      rest.sort((a, b) => {
        const sa = rank(a), sb = rank(b);
        return sa - sb || (a._n < b._n ? -1 : a._n > b._n ? 1 : 0);
      });
      const all = exact ? [exact, ...rest] : rest;
      return { items: all.slice(0, limit || 200).map(view), total: all.length };
    }
    const lookup = (text, limit) => lookupAll(text, limit || 20).items;

    /* ---------- السعر والضريبة ---------- */
    const priceIncludesTax = () => !!getMeta('priceIncludesTax', true);
    /** سعر الوحدة: قبل الضريبة (base) وبعدها (gross). tax = مبلغ الضريبة للوحدة */
    function money(p) {
      const t = (p.tax || 0) / 100;
      const base = priceIncludesTax() ? p.cost / (1 + t) : p.cost;
      return { base, tax: base * t, gross: base * (1 + t) };
    }

    async function updateProduct(id, { cost, tax, unit }) {
      const p = S.products.get(id);
      if (!p) throw new Error('الصنف غير موجود');
      const next = { cost: p.cost, tax: p.tax == null ? null : p.tax, pm: p.pm, tm: p.tm, unit: p.unit, um: p.um };
      if (cost !== undefined) {
        const c = Number(cost);
        if (!isFinite(c) || c < 0 || c > 1e7) throw new Error('السعر غير صحيح');
        next.cost = r6(c); next.pm = true;
      }
      if (tax !== undefined) {
        if (tax !== null && !TAX_RATES.includes(Number(tax))) throw new Error('نسبة الضريبة غير مدعومة');
        next.tax = tax === null ? null : Number(tax); next.tm = true;
      }
      if (unit !== undefined) {
        const u = String(unit || '').trim().slice(0, 20);
        if (!u) throw new Error('الوحدة غير صحيحة');
        if (u !== p.unit) { next.unit = u; next.um = true; }
      }
      const old = { cost: p.cost, tax: p.tax, pm: p.pm, tm: p.tm, unit: p.unit, um: p.um };
      Object.assign(p, next);
      try { await write('products', t => t.objectStore('products').put(plain(p))); }
      catch (e) { Object.assign(p, old); throw e; }
      return view(p);
    }

    /** يطبّق نسبة ضريبة على كل الأصناف المطابقة للبحث (النص الفاضي ممنوع) */
    function matchingProducts(text) {
      const m = makeMatcher(text);
      const out = [];
      for (const p of S.products.values()) if (!m || m(p)) out.push(p);
      return out;
    }
    const countMatching = text => matchingProducts(text).length;
    async function bulkSetTax(text, tax) {
      if (!String(text || '').trim()) throw new Error('اكتب كلمة بحث أولاً: لا يمكن تحديد الضريبة لكل الأصناف دفعة واحدة');
      if (tax !== null && !TAX_RATES.includes(Number(tax))) throw new Error('نسبة الضريبة غير مدعومة');
      const list = matchingProducts(text);
      const old = list.map(p => [p, p.tax, p.tm]);
      list.forEach(p => { p.tax = tax === null ? null : Number(tax); p.tm = true; });
      try {
        await write('products', t => { const st = t.objectStore('products'); list.forEach(p => st.put(plain(p))); });
      } catch (e) { old.forEach(([p, a, b]) => { p.tax = a; p.tm = b; }); throw e; }
      return list.length;
    }

    /* ---------- العدّ ---------- */
    async function addCount(productId, qty, counter) {
      const p = S.products.get(productId);
      if (!p) throw new Error('الصنف غير موجود');
      qty = Number(qty);
      if (!isFinite(qty) || qty <= 0 || qty > 100000) throw new Error('الكمية غير صحيحة');
      const entry = { id: S.nextCountId, productId, qty: r3(qty), counter: counter || 'هذا الجهاز', ts: Date.now() };
      await write('counts', t => t.objectStore('counts').put(entry));
      S.nextCountId++;
      S.counts.push(entry);
      S.totals.set(productId, r3(counted(productId) + entry.qty));
      return { id: entry.id, name: p.name, unit: p.unit, counted: counted(productId) };
    }

    /** بحث في الأصناف المجرودة على هذا الجهاز فقط (للإرجاع) */
    function searchCounted(text, limit) {
      const m = makeMatcher(text);
      if (!m) return [];
      const out = [];
      for (const p of S.products.values()) {
        const own = ownCount(p.id);
        if (own > 0 && m(p)) out.push({ id: p.id, name: p.name, unit: p.unit, barcode: p.barcode || '', counted: own, price: r3(money(p).gross) });
        if (out.length >= (limit || 20)) break;
      }
      return out;
    }

    /** إرجاع: ينقص من المعدود ويخصم قيمته من الإجمالي (سطر بكمية سالبة) */
    async function addReturn(productId, qty, counter) {
      const p = S.products.get(productId);
      if (!p) throw new Error('الصنف غير موجود');
      qty = r3(Number(qty));
      if (!isFinite(qty) || qty <= 0) throw new Error('الكمية غير صحيحة');
      const own = ownCount(productId);
      if (qty > own) throw new Error('الكمية أكبر من المعدود (' + own + ')');
      const entry = { id: S.nextCountId, productId, qty: -qty, ret: true, counter: counter || 'هذا الجهاز', ts: Date.now() };
      await write('counts', t => t.objectStore('counts').put(entry));
      S.nextCountId++;
      S.counts.push(entry);
      const left = r3(counted(productId) - qty);
      if (left > 0) S.totals.set(productId, left); else S.totals.delete(productId);
      return { name: p.name, unit: p.unit, qty, value: r3(qty * money(p).gross), counted: left };
    }

    async function undoCount(id) {
      let i = -1;
      for (let k = S.counts.length - 1; k >= 0; k--) if (S.counts[k].id === id) { i = k; break; }
      if (i < 0) throw new Error('تعذّر إلغاء هذا السطر');
      const c = S.counts[i];
      await write('counts', t => t.objectStore('counts').delete(id));
      S.counts.splice(i, 1);
      const left = r3(counted(c.productId) - c.qty);
      if (left > 0) S.totals.set(c.productId, left); else S.totals.delete(c.productId);
    }

    const isMerged = c => String(c.counter).startsWith('دمج:');
    /** كمية العدّ على هذا الجهاز فقط (بدون ما دُمج من أجهزة أخرى) */
    function ownCount(productId) {
      return r3(S.counts.filter(c => c.productId === productId && !isMerged(c)).reduce((a, c) => a + c.qty, 0));
    }
    /** يضبط كمية هذا الجهاز لصنف: يستبدل أسطره بسطر واحد (أو يحذفها إذا الكمية صفر) */
    async function setOwnCount(productId, qty, counter) {
      if (!S.products.has(productId)) throw new Error('الصنف غير موجود');
      qty = r3(Number(qty));
      if (!isFinite(qty) || qty < 0) throw new Error('الكمية غير صحيحة');
      const old = S.counts.filter(c => c.productId === productId && !isMerged(c));
      const row = qty > 0 ? { id: S.nextCountId, productId, qty, counter: counter || 'تعديل', ts: Date.now() } : null;
      await write('counts', t => {
        old.forEach(c => t.objectStore('counts').delete(c.id));
        if (row) t.objectStore('counts').put(row);
      });
      const oldQty = r3(old.reduce((a, c) => a + c.qty, 0));
      S.counts = S.counts.filter(c => !old.includes(c));
      if (row) { S.counts.push(row); S.nextCountId++; }
      const total = r3(counted(productId) - oldQty + qty);
      if (total > 0) S.totals.set(productId, total); else S.totals.delete(productId);
      return total;
    }

    /** الأصناف الأكثر عدّاً على هذا الجهاز (حسب عدد مرّات التسجيل) */
    function topCounted(n, min) {
      const m = new Map();
      for (const c of S.counts) {
        if (isMerged(c)) continue;
        const e = m.get(c.productId) || { n: 0, ts: 0 };
        e.n++; e.ts = Math.max(e.ts, c.ts); m.set(c.productId, e);
      }
      return [...m.entries()].filter(([id, e]) => S.products.has(id) && e.n >= (min || 1))
        .sort((a, b) => b[1].n - a[1].n || b[1].ts - a[1].ts).slice(0, n || 6)
        .map(([id, e]) => ({ id, name: S.products.get(id).name, times: e.n }));
    }

    function recent(limit) {
      const out = [];
      for (let i = S.counts.length - 1; i >= 0 && out.length < (limit || 12); i--) {
        const c = S.counts[i];
        if (String(c.counter).startsWith('دمج:')) continue; // أسطر الدمج لا تُلغى سطراً سطراً
        const p = S.products.get(c.productId);
        out.push({ id: c.id, qty: c.qty, ret: !!c.ret, name: p ? p.name : '؟', unit: p ? p.unit : '', ts: c.ts });
      }
      return out;
    }

    /* ---------- الإحصائيات والتقرير ---------- */
    const hasDiff = (p, t) => p.system != null && Math.abs(t - p.system) > 0.0005;

    function stats() {
      let items = 0, value = 0, valueG = 0, diffs = 0, short = 0, shortG = 0, surplus = 0, surplusG = 0, newItems = 0, withBook = 0;
      for (const p of S.products.values()) {
        if (p.source !== 'import') newItems++;
        if (p.system != null) withBook++;
        if (!S.totals.has(p.id)) continue;
        const t = S.totals.get(p.id), m = money(p);
        items++;
        value += t * m.base; valueG += t * m.gross;
        if (hasDiff(p, t)) {
          diffs++;
          const qd = t - p.system;
          if (qd < 0) { short += qd * m.base; shortG += qd * m.gross; } else { surplus += qd * m.base; surplusG += qd * m.gross; }
        }
      }
      return {
        products: S.products.size, items, entries: S.counts.length, diffs, newItems, withBook,
        value: r3(value), valueG: r3(valueG), tax: r3(valueG - value),
        short: r3(short), shortG: r3(shortG), surplus: r3(surplus), surplusG: r3(surplusG),
      };
    }

    function rowOf(p) {
      const has = S.totals.has(p.id);
      const c = has ? S.totals.get(p.id) : 0;
      const book = p.system != null;
      const m = money(p);
      return {
        id: p.id, barcode: p.barcode || null, name: p.name, unit: p.unit,
        tax: p.tax == null ? null : p.tax,
        system: book ? p.system : null, counted: c, uncounted: !has,
        diff: book ? r3(c - p.system) : null,
        value: book ? r3((c - p.system) * m.base) : null,
        valueG: book ? r3((c - p.system) * m.gross) : null,
        amount: r3(c * m.base), amountG: r3(c * m.gross),
      };
    }

    function report(filter, text, offset, limit, taxFilter) {
      const m = makeMatcher(text);
      const rows = [];
      for (const p of S.products.values()) {
        if (m && !m(p)) continue;
        if (taxFilter !== undefined && taxFilter !== '' && taxFilter !== 'all') {
          if (taxFilter === 'none' ? p.tax != null : p.tax !== Number(taxFilter)) continue;
        }
        const has = S.totals.has(p.id);
        if (filter === 'uncounted' && has) continue;
        if (filter === 'counted' && !has) continue;
        if (filter === 'diff' && !(has && hasDiff(p, S.totals.get(p.id)))) continue;
        rows.push(p);
      }
      if (filter === 'diff') {
        const v = new Map(rows.map(p => [p.id, Math.abs(rowOf(p).value)]));
        rows.sort((a, b) => v.get(b.id) - v.get(a.id) || (a._n < b._n ? -1 : 1));
      } else if (filter === 'counted') {
        const v = new Map(rows.map(p => [p.id, rowOf(p).amount]));
        rows.sort((a, b) => v.get(b.id) - v.get(a.id) || (a._n < b._n ? -1 : 1));   // الأعلى قيمة أولاً
      } else {
        rows.sort((a, b) => (a._n < b._n ? -1 : a._n > b._n ? 1 : 0));
      }
      const total = rows.length;
      offset = offset || 0; limit = limit || 100;
      return { rows: rows.slice(offset, offset + limit).map(rowOf), total, hasMore: offset + limit < total };
    }

    /** تقرير حسب فئة الضريبة (للأصناف المعدودة). الفئات: 0,1,2,4,5,10,16 + "غير محدد" */
    function taxReport() {
      const cats = [...TAX_RATES, null].map(rate => ({ tax: rate, products: 0, items: 0, qty: 0, base: 0, taxAmount: 0, gross: 0 }));
      const at = rate => cats[rate === null ? cats.length - 1 : TAX_RATES.indexOf(rate)];
      for (const p of S.products.values()) {
        const c = at(p.tax == null ? null : p.tax);
        c.products++;
        if (!S.totals.has(p.id)) continue;
        const t = S.totals.get(p.id), m = money(p);
        c.items++; c.qty += t; c.base += t * m.base; c.taxAmount += t * m.tax; c.gross += t * m.gross;
      }
      const total = { products: 0, items: 0, qty: 0, base: 0, taxAmount: 0, gross: 0 };
      for (const c of cats) {
        for (const k of ['qty', 'base', 'taxAmount', 'gross']) c[k] = r3(c[k]);
        for (const k of Object.keys(total)) total[k] += c[k];
      }
      for (const k of ['qty', 'base', 'taxAmount', 'gross']) total[k] = r3(total[k]);
      return { cats, total, includesTax: priceIncludesTax() };
    }

    /* ---------- التصدير والدمج ---------- */
    const HEADER = ['الباركود', 'الصنف', 'الوحدة', 'الكمية الدفترية', 'الكمية المعدودة', 'الفرق', 'التكلفة', 'قيمة الفرق', 'الحالة', 'الجهاز', 'قيمة المعدود', 'الضريبة %', 'السعر قبل الضريبة', 'السعر بعد الضريبة', 'المعدود قبل الضريبة', 'مبلغ الضريبة', 'المعدود بعد الضريبة'];

    function exportCsv() {
      const list = [...S.products.values()].sort((a, b) => (a._n < b._n ? -1 : a._n > b._n ? 1 : 0));
      const rows = [HEADER];
      const device = getMeta('deviceName', '') || 'جهاز';
      for (const p of list) {
        const r = rowOf(p);
        const status = r.uncounted ? 'لم يُعدّ'
          : r.diff === null ? 'معدود'
          : (r.diff === 0 ? 'مطابق' : (r.diff > 0 ? 'زيادة' : 'نقص'));
        rows.push([
          p.barcode ? '="' + p.barcode + '"' : '',
          safeText(p.name), safeText(p.unit),
          r.system === null ? '' : r.system, r.counted, r.diff === null ? '' : r.diff,
          p.cost, r.value === null ? '' : r.value, status, device, r.amount,
          p.tax == null ? '' : p.tax, r6(money(p).base), r6(money(p).gross),
          r.amount, r3(r.amountG - r.amount), r.amountG,
        ]);
      }
      return stringify(rows);
    }

    /* ---------- بيانات التقارير (إكسل / PDF) ---------- */
    const REPORT_TITLES = {
      full: 'تقرير الجرد الشامل',
      tax: 'تقرير فئات الضريبة',
      diff: 'تقرير الفروقات',
      uncounted: 'تقرير الأصناف غير المعدودة',
      income: 'تقرير ضريبة الدخل',
    };
    /** فئات الضريبة للتقارير: غير المحدد يُحتسب ضمن 0% */
    function reportCats(tr) {
      const m = tr.cats.slice(0, -1).map(c => ({ ...c }));
      const z = m.find(c => c.tax === 0), u = tr.cats[tr.cats.length - 1];
      for (const k of ['products', 'items', 'qty', 'base', 'taxAmount', 'gross']) z[k] = r3(z[k] + u[k]);
      return m;
    }
    function pad2(n) { return String(n).padStart(2, '0'); }
    const DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
    function nowParts() {
      const d = new Date();
      return { day: DAYS[d.getDay()], date: `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`, time: `${pad2(d.getHours() % 12 || 12)}:${pad2(d.getMinutes())} ${d.getHours() < 12 ? 'ص' : 'م'}` };
    }
    const byName = (a, b) => (a._n < b._n ? -1 : a._n > b._n ? 1 : 0);

    function reportPack(type, opts) {
      opts = opts || {};
      if (!REPORT_TITLES[type]) throw new Error('نوع التقرير غير معروف');
      const st = stats();
      const tr = taxReport();
      const hasBook = st.withBook > 0;
      if (type === 'diff' && !hasBook) throw new Error('لا توجد كميات دفترية لحساب الفروقات');
      const mk = p => {
        const has = S.totals.has(p.id), q = has ? S.totals.get(p.id) : 0, m = money(p);
        return {
          name: p.name, barcode: p.barcode || '', unit: p.unit, tax: p.tax == null ? 0 : p.tax,
          counted: has, qty: q, system: p.system == null ? null : p.system,
          diff: p.system == null ? null : r3(q - p.system),
          price: r6(m.base), priceGross: r6(m.gross),
          base: r3(q * m.base), taxAmount: r3(q * m.tax), gross: r3(q * m.gross),
          diffValue: p.system == null ? null : r3((q - p.system) * m.base),
          diffValueGross: p.system == null ? null : r3((q - p.system) * m.gross),
          _n: p._n,
        };
      };
      const all = [...S.products.values()].map(p => ({ p, it: mk(p) }));
      let items;
      if (type === 'uncounted') items = all.filter(x => !x.it.counted).sort((a, b) => byName(a.p, b.p));
      else if (type === 'diff') items = all.filter(x => x.it.counted && hasDiff(x.p, x.it.qty)).sort((a, b) => Math.abs(b.it.diffValue) - Math.abs(a.it.diffValue) || byName(a.p, b.p));
      else items = all.filter(x => x.it.counted).sort((a, b) => byName(a.p, b.p));
      items = items.map(x => x.it);
      const groups = type === 'tax'
        ? TAX_RATES.map(rate => ({ tax: rate, items: items.filter(i => i.tax === rate) })).filter(g => g.items.length)
        : null;
      let title = REPORT_TITLES[type], taxCats = reportCats(tr), taxTotal = tr.total, sel = null, rate = 'all';
      if (type === 'tax' && opts.rate !== undefined && opts.rate !== 'all') {
        rate = Number(opts.rate);
        items = items.filter(i => i.tax === rate);
        groups.splice(0, groups.length, ...groups.filter(g => g.tax === rate));
        taxCats = taxCats.filter(c => c.tax === rate);
        const sm = k => r3(taxCats.reduce((a, c) => a + (c[k] || 0), 0));
        taxTotal = { items: sm('items'), products: sm('products'), base: sm('base'), taxAmount: sm('taxAmount'), gross: sm('gross') };
        sel = { items: items.length, base: taxTotal.base, taxAmount: taxTotal.taxAmount, gross: taxTotal.gross };
        title = 'تقرير فئة الضريبة ' + rate + ' بالمئة';
      }
      const dp = nowParts();
      return {
        type, rate, sel, title, company: getMeta('companyName', 'أنوار طيبة للتموين'),
        day: dp.day, date: dp.date, time: dp.time,
        includesTax: priceIncludesTax(), hasBook, stats: st, taxCats, taxTotal, items, groups,
      };
    }

    function exportTaxCsv() {
      const rep = taxReport();
      const rows = [['فئة الضريبة', 'عدد الأصناف', 'أصناف معدودة', 'الكمية المعدودة', 'القيمة قبل الضريبة', 'مبلغ الضريبة', 'القيمة بعد الضريبة']];
      for (const c of reportCats(rep)) {
        rows.push([c.tax + '%', c.products, c.items, c.qty, c.base, c.taxAmount, c.gross]);
      }
      const t = rep.total;
      rows.push(['المجموع', t.products, t.items, t.qty, t.base, t.taxAmount, t.gross]);
      return stringify(rows);
    }


    /* ---------- ملف تعريف الضرائب (يُصدَّر من جهاز ويُستورد في أجهزة أخرى) ---------- */
    const TAXDEF_HEAD = ['كود الصنف', 'اسم الصنف', 'السعر شامل الضريبة', 'نسبة الضريبة'];
    function exportTaxDefsCsv() {
      const list = [...S.products.values()].filter(p => p.tax != null).sort((a, b) => (a._n < b._n ? -1 : a._n > b._n ? 1 : 0));
      const rows = [TAXDEF_HEAD];
      for (const p of list) rows.push([p.barcode ? '="' + p.barcode + '"' : '', safeText(p.name), r6(money(p).gross), p.tax]);
      return { text: stringify(rows), count: list.length };
    }
    async function importTaxDefs(text) {
      const rows = parse(text);
      const head = (rows[0] || []).map(h => String(h).trim());
      const ic = head.indexOf('كود الصنف'), inm = head.indexOf('اسم الصنف'), ip = head.indexOf('السعر شامل الضريبة'), it = head.indexOf('نسبة الضريبة');
      if (ic < 0 || it < 0 || inm < 0) throw new Error('هذا الملف ليس ملف تعريف ضرائب مُصدَّر من التطبيق');
      const touched = new Set(), res = { taxes: 0, prices: 0, missing: 0, invalid: 0 };
      const olds = [];
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i]; if (!r || !r.length) continue;
        const code = cleanBarcode(r[ic]), name = String(r[inm] || '').trim();
        const rawRate = String(r[it] == null ? '' : r[it]).trim();
        const rate = rawRate === '' ? null : parseNumber(rawRate);
        if (rate === null || !TAX_RATES.includes(rate)) { res.invalid++; continue; }
        const p = code ? S.byBarcode.get(bkey(code)) : S.noCode.get(norm(name));
        if (!p) { res.missing++; continue; }
        if (!touched.has(p)) { olds.push([p, p.tax, p.tm, p.cost, p.pm]); touched.add(p); }
        if (p.tax !== rate) res.taxes++;
        p.tax = rate; p.tm = true;
        const price = ip >= 0 ? parseNumber(r[ip]) : 0;
        if (price > 0 && !(p.cost > 0)) { p.cost = r6(price); p.pm = true; res.prices++; }
      }
      try {
        await write('products', t => { const st = t.objectStore('products'); touched.forEach(p => st.put(plain(p))); });
      } catch (e) { olds.forEach(([p, a, b, c, d]) => { p.tax = a; p.tm = b; p.cost = c; p.pm = d; }); throw e; }
      res.total = touched.size;
      return res;
    }

    /** يدمج ملف جرد مُصدَّر من جهاز ثاني. دمج ملف جديد من نفس الجهاز يستبدل الدمج السابق (ما بيتضاعف العدّ). */
    async function mergeCsv(text, fallbackLabel) {
      const rows = parse(text);
      const head = (rows[0] || []).map(h => String(h).trim());
      if (!head.some(h => /الكمية المعدودة|counted/i.test(h))) {
        throw new Error('هذا الملف ليس ملف جرد مُصدَّر من التطبيق');
      }
      const srcIdx = head.indexOf('الجهاز');
      const fromFile = srcIdx >= 0 && rows[1] ? String(rows[1][srcIdx] || '').trim() : '';
      const label = fromFile || fallbackLabel || 'جهاز آخر';
      if (label === getMeta('deviceName', '')) {
        throw new Error('هذا الملف من هذا الجهاز نفسه (' + label + ')');
      }
      const taxIdx = head.indexOf('الضريبة %');
      const counter = 'دمج: ' + label;
      const old = S.counts.filter(c => c.counter === counter);

      const newProducts = [], newCounts = [];
      const pending = new Map();   // أصناف جديدة داخل نفس الملف
      let skipped = 0;
      const taxed = new Map();   // أصناف عندنا ضريبتها غير محددة وجاءت محددة من الملف
      for (const row of rows.slice(1)) {
        const barcode = cleanCode(cleanBarcode(row[0]));
        const name = String(row[1] == null ? '' : row[1]).trim();
        const qty = r3(parseNumber(row[4]));
        if (name && taxIdx >= 0) {
          const ex = findExisting(barcode, name), ft = parseTax(row[taxIdx]);
          if (ex && (ex.tax === null || ex.tax === undefined) && ft !== undefined) { ex.tax = ft; ex.tm = true; taxed.set(ex.id, ex); }
        }
        if (!name || qty <= 0) { skipped++; continue; }
        const key = barcode ? bkey(barcode) : 'n:' + norm(name);
        let p = findExisting(barcode, name) || pending.get(key);
        if (!p) {
          const sys = cellNum(row[3]);
          p = {
            id: S.nextProductId + newProducts.length, barcode: barcode || undefined, name: name.slice(0, 190),
            unit: (String(row[2] || '').trim() || 'حبة').slice(0, 20),
            system: sys === null ? null : r3(sys), cost: r6(Math.max(0, parseNumber(row[6]))), source: 'merged',
            tax: taxIdx >= 0 ? (parseTax(row[taxIdx]) === undefined ? null : parseTax(row[taxIdx])) : null,
          };
          pending.set(key, p);
          newProducts.push(p);
        }
        newCounts.push({ id: S.nextCountId + newCounts.length, productId: p.id, qty, counter, ts: Date.now() });
      }
      await write(['products', 'counts'], t => {
        old.forEach(c => t.objectStore('counts').delete(c.id));
        newProducts.forEach(p => t.objectStore('products').put(plain(p)));
        taxed.forEach(p => t.objectStore('products').put(plain(p)));
        newCounts.forEach(c => t.objectStore('counts').put(c));
      });
      // نحدّث الذاكرة بعد نجاح الحفظ
      for (const c of old) {
        const left = r3(counted(c.productId) - c.qty);
        if (left > 0) S.totals.set(c.productId, left); else S.totals.delete(c.productId);
      }
      S.counts = S.counts.filter(c => c.counter !== counter);
      newProducts.forEach(indexProduct);
      for (const c of newCounts) {
        S.counts.push(c);
        S.totals.set(c.productId, r3(counted(c.productId) + c.qty));
      }
      S.nextCountId += newCounts.length;
      return { merged: newCounts.length, created: newProducts.length, skipped, label, replaced: old.length, taxes: taxed.size };
    }

    /* ---------- التصفير ---------- */
    async function resetCounts() {
      await write('counts', t => t.objectStore('counts').clear());
      S.counts = []; S.totals = new Map(); S.nextCountId = 1;
    }
    async function wipeAll() {
      await write(['products', 'counts'], t => { ['products', 'counts'].forEach(n => t.objectStore(n).clear()); });
      const meta = S.meta;
      resetState();
      S.meta = meta;
    }

    /* ---------- النسخة الاحتياطية الكاملة (الأصناف + العدّ + الإعدادات) ---------- */
    function snapshot() {
      return JSON.stringify({
        app: 'jard26', v: 1, at: new Date().toISOString(),
        products: [...S.products.values()].map(plain),
        counts: S.counts,
        meta: S.meta,
      });
    }
    async function restoreSnapshot(text) {
      let o;
      try { o = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) { throw new Error('الملف ليس نسخة احتياطية صالحة'); }
      if (!o || o.app !== 'jard26' || !Array.isArray(o.products) || !Array.isArray(o.counts)) throw new Error('الملف ليس نسخة احتياطية من هذا التطبيق');
      await write(['products', 'counts', 'meta'], t => {
        ['products', 'counts', 'meta'].forEach(n => t.objectStore(n).clear());
        o.products.forEach(p => t.objectStore('products').put(p));
        o.counts.forEach(c => t.objectStore('counts').put(c));
        Object.entries(o.meta || {}).forEach(([k, v]) => t.objectStore('meta').put({ key: k, value: v }));
      });
      await init(dbNameUsed);
      return { products: o.products.length, counts: o.counts.length };
    }

    return {
      searchCounted, addReturn, snapshot, restoreSnapshot, onChange: f => { changeCb = f; },
      init, getMeta, setMeta, importProducts, addProduct, lookup, lookupAll, addCount, undoCount, recent,
      getProduct: id => { const x = S.products.get(id); return x ? view(x) : null; },
      updateProduct, topCounted, ownCount, setOwnCount, bulkSetTax, countMatching, taxReport, exportTaxCsv, exportTaxDefsCsv, importTaxDefs, reportPack, TAX_RATES,
      stats, report, exportCsv, mergeCsv, resetCounts, wipeAll,
      get productCount() { return S.products.size; },
    };
  }

  Inv.createStore = createStore;
  Inv.norm = norm;
  Inv.sampleRows = SAMPLE_ROWS;
})(typeof window !== 'undefined' ? window : globalThis);
