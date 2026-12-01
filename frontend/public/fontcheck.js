(function () {
  'use strict';
  var rows = [];
  function add(k, v) { rows.push((k + '                    ').slice(0, 22) + ': ' + v); }
  function hex(b) { return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join(' '); }
  function ascii(b) { return Array.prototype.map.call(b, function (x) { return x >= 32 && x < 127 ? String.fromCharCode(x) : '.'; }).join(''); }

  var violations = [];
  document.addEventListener('securitypolicyviolation', function (e) {
    violations.push(e.violatedDirective + ' ' + (e.blockedURI || ''));
  });

  function fontFacesInCss() {
    var count = 0, blocked = 0, families = [];
    var sheets = document.styleSheets;
    for (var i = 0; i < sheets.length; i++) {
      var rules = null;
      try { rules = sheets[i].cssRules; } catch (err) { blocked++; continue; }
      if (!rules) continue;
      for (var j = 0; j < rules.length; j++) {
        var r = rules[j];
        if (r.type === 5) {
          count++;
          var fam = (r.style.getPropertyValue('font-family') || '').replace(/["']/g, '');
          if (families.indexOf(fam) === -1) families.push(fam);
        }
      }
    }
    return { count: count, blocked: blocked, families: families.join(' | ').slice(0, 90) };
  }

  function probe(url) {
    var started = performance.now();
    return fetch(url, { cache: 'no-store' }).then(function (r) {
      return r.arrayBuffer().then(function (buf) {
        var head = new Uint8Array(buf.slice(0, 4));
        return {
          status: r.status,
          type: r.headers.get('content-type') || '(none)',
          bytes: buf.byteLength,
          ms: Math.round(performance.now() - started),
          magic: hex(head) + ' "' + ascii(head) + '"',
          buffer: buf
        };
      });
    }, function (e) {
      return { status: 'FETCH FAILED', error: String(e && e.message || e) };
    });
  }

  function cacheInfo(url) {
    var list = performance.getEntriesByName(url);
    if (!list.length) return 'no timing entry';
    var e = list[list.length - 1];
    return 'transfer ' + e.transferSize + 'B / body ' + e.encodedBodySize + 'B / ' +
      Math.round(e.duration) + 'ms / ' + (e.nextHopProtocol || '?') +
      (e.transferSize === 0 && e.encodedBodySize > 0 ? ' (from cache)' : '');
  }

  function waitForGlyph(sample, verdictBox, out) {
    var started = Date.now();
    var tries = 0;
    function tick() {
      tries++;
      var width = sample.getBoundingClientRect().width;
      var loaded = document.fonts.check('24px "Material Symbols Outlined"');
      var glyph = width > 0 && width < 120;
      if (glyph && loaded) {
        verdictBox.textContent = 'FONT OK — icons render as glyphs on this device';
        verdictBox.style.background = '#166534';
        add('final sample width', Math.round(width) + 'px after ' + (Date.now() - started) + 'ms');
        out.textContent = rows.join('\n');
        return;
      }
      if (Date.now() - started > 8000) {
        verdictBox.textContent = 'FONT NOT APPLIED — sample is ' + Math.round(width) + 'px wide, check()=' + loaded;
        verdictBox.style.background = '#991b1b';
        add('final sample width', Math.round(width) + 'px after ' + (Date.now() - started) + 'ms (' + tries + ' polls)');
        out.textContent = rows.join('\n');
        return;
      }
      setTimeout(tick, 250);
    }
    tick();
  }

  function buildInfo() {
    var scripts = document.querySelectorAll('script[type="module"][src]');
    var main = scripts.length ? scripts[0].getAttribute('src') : '(none)';
    var controller = navigator.serviceWorker && navigator.serviceWorker.controller
      ? navigator.serviceWorker.controller.scriptURL.replace(location.origin, '')
      : '(no service worker)';
    var cachesInfo = (window.caches && caches.keys)
      ? caches.keys().then(function (k) { return k.join(', ') || '(empty)'; }, function () { return 'unavailable'; })
      : Promise.resolve('unavailable');
    return Promise.all([
      fetch('/sw.js', { cache: 'no-store' }).then(function (r) { return r.text(); }).then(function (t) {
        var m = t.match(/v-[a-z0-9]+/);
        return m ? m[0] : '(version not found)';
      }, function () { return 'fetch failed'; }),
      cachesInfo
    ]).then(function (r) {
      add('main script', main);
      add('service worker', controller + ' / sw.js=' + r[0]);
      add('caches', r[1]);
      out.textContent = rows.join('\n');
    });
  }

  function serverCheck() {
    return fetch('/?probe=' + Date.now(), { cache: 'no-store' }).then(function (r) {
      return r.text().then(function (body) {
        var main = (body.match(/assets\/main-[^"']+\.js/) || ['(none)'])[0];
        var fonts = body.indexOf('/fonts/text.css') !== -1 ? 'self-hosted /fonts'
          : (body.indexOf('fonts.googleapis.com') !== -1 ? 'GOOGLE fonts.googleapis.com' : 'neither');
        add('server html', r.status + ' / ' + (r.headers.get('server') || '?')
          + ' / cf-cache=' + (r.headers.get('cf-cache-status') || '-')
          + ' / ' + body.length + 'B');
        add('server build', main + ' / ' + fonts);
        out.textContent = rows.join('\n');
      });
    }, function (e) { add('server html', 'FETCH FAILED ' + (e && e.message)); out.textContent = rows.join('\n'); });
  }

  function main() {
    var sample = document.getElementById('sample');
    var out = document.getElementById('out');
    var verdictBox = document.getElementById('verdict');
    var ua = navigator.userAgent;

    buildInfo();
    serverCheck();
    add('url', location.href);
    add('when', new Date().toISOString());
    add('ua', ua);
    add('viewport', window.innerWidth + 'x' + window.innerHeight + ' dpr ' + (window.devicePixelRatio || 1));
    add('online', navigator.onLine);
    var c = navigator.connection;
    add('network', c ? (c.effectiveType + ' / ' + c.downlink + 'Mb / ' + (c.saveData ? 'SAVE-DATA ON' : 'no save-data')) : '(unsupported)');
    add('telegram', (window.Telegram && window.Telegram.WebApp) ? (window.Telegram.WebApp.platform + ' ' + window.Telegram.WebApp.version) : 'no');
    add('document.fonts', document.fonts ? (document.fonts.size + ' faces') : 'unsupported');
    add('check 24px MS', document.fonts && document.fonts.check ? document.fonts.check('24px "Material Symbols Outlined"') : 'n/a');

    var cs = window.getComputedStyle(sample);
    add('sample font-family', cs.fontFamily);
    add('sample font-size', cs.fontSize);
    add('sample width', Math.round(sample.getBoundingClientRect().width) + 'px (≈64 = glyph, ≈400 = the word)');
    add('font-features', cs.fontFeatureSettings + ' / ' + (cs.webkitFontFeatureSettings || '-'));
    add('text-transform', cs.textTransform);

    var faces = fontFacesInCss();
    add('css @font-face', faces.count + ' rules, families: ' + (faces.families || '(none)'));
    add('css sheets blocked', faces.blocked);

    var iconSheet = null;
    var links = document.querySelectorAll('link[rel="stylesheet"]');
    for (var i = 0; i < links.length; i++) if (links[i].href.indexOf('/fonts/icons.css') !== -1) iconSheet = links[i];
    add('icons.css <link>', iconSheet ? ('yes, integrity=' + (iconSheet.integrity ? iconSheet.integrity.slice(0, 22) + '…' : 'none') + ', crossorigin=' + (iconSheet.getAttribute('crossorigin') || 'none')) : 'MISSING');
    add('icons.css timing', cacheInfo('/fonts/icons.css'));

    var iconUrl = '/fonts/kJF1BvYX7BgnkSrUwT8OhrdQw4oELdPIeeII9v6oDMzByHX9rA6RzaxHMPdY43zj-jCxv3fzvRNU22ZXGJpEpjC_1v-p_4MrImHCIJIZrDCvHOej.woff2';

    out.textContent = rows.join('\n');

    probe('/fonts/icons.css').then(function (css) {
      add('fetch icons.css', css.status + ' ' + (css.type || '') + ' ' + (css.bytes || 0) + 'B ' + (css.ms || 0) + 'ms ' + (css.error || ''));
      out.textContent = rows.join('\n');
      return probe(iconUrl);
    }).then(function (font) {
      add('fetch icon font', font.status + ' ' + (font.type || '') + ' ' + (font.bytes || 0) + 'B ' + (font.ms || 0) + 'ms');
      add('font magic bytes', (font.magic || '(none)') + '  [wOF2 = good]');
      out.textContent = rows.join('\n');
      if (!font.buffer) return 'no buffer';
      var face = new FontFace('MSProbe', font.buffer);
      return face.load().then(function (f) { return 'loaded ' + f.status; }, function (e) { return 'LOAD FAILED ' + (e && e.message || e); });
    }).then(function (faceResult) {
      add('FontFace(bytes) load', faceResult);
      add('csp violations', violations.length ? violations.join(' ; ') : 'none');
      out.textContent = rows.join('\n');

      waitForGlyph(sample, verdictBox, out);
    }, function (e) {
      out.textContent = rows.join('\n') + '\nerror: ' + e;
      verdictBox.textContent = 'PROBE FAILED';
      verdictBox.style.background = '#991b1b';
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main);
  else main();
})();
