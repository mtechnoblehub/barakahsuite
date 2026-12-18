// The offline page: a way back in. Lists the pages offline mode kept on this device (see sw.js), with the
// pages that make records without internet first. Built with textContent only, never as HTML.
(function () {
  document.getElementById('retry').addEventListener('click', function () {
    location.reload();
  });

  var PAGES = 'pages-v1'; // as in sw.js
  var RECORD = {
    '/accounting/quick-sale': 'Quick sale',
    '/accounting/receipts/new': 'New receipt',
    '/accounting/expenses/new': 'New expense',
    '/inventory/entries/new': 'New stock movement',
    '/offline': 'Saved on this device',
  };
  var UPPER = {
    hr: 'HR',
    crm: 'CRM',
    qhse: 'QHSE',
    kyc: 'KYC',
    pos: 'POS',
    vat: 'VAT',
    wht: 'WHT',
  };
  function words(seg) {
    if (UPPER[seg]) return UPPER[seg];
    var w = seg.replace(/-/g, ' ');
    return w.charAt(0).toUpperCase() + w.slice(1);
  }
  function link(path, label) {
    var li = document.createElement('li');
    var a = document.createElement('a');
    a.href = path;
    a.textContent = label;
    li.appendChild(a);
    return li;
  }
  function group(title, items) {
    var h = document.createElement('h2');
    h.textContent = title;
    var ul = document.createElement('ul');
    items.forEach(function (i) {
      ul.appendChild(link(i[0], i[1]));
    });
    return [h, ul];
  }

  if (!('caches' in window)) return;
  caches
    .open(PAGES)
    .then(function (c) {
      return c.keys();
    })
    .then(function (reqs) {
      var here = location.pathname;
      var paths = reqs
        .map(function (r) {
          return new URL(r.url);
        })
        .filter(function (u) {
          // full pages only: the data kept for in-app moves carries __rsc
          return u.origin === location.origin && !u.searchParams.has('__rsc') && !u.search;
        })
        .map(function (u) {
          return u.pathname;
        })
        .filter(function (p, i, all) {
          return p !== here && all.indexOf(p) === i;
        })
        .sort();
      if (paths.length === 0) return;

      var section = document.getElementById('pages');
      var nodes = [];
      var forms = paths.filter(function (p) {
        return RECORD[p];
      });
      if (forms.length)
        nodes = nodes.concat(
          group(
            'Record without internet',
            forms.map(function (p) {
              return [p, RECORD[p]];
            }),
          ),
        );
      var byModule = {};
      paths.forEach(function (p) {
        if (RECORD[p]) return;
        var segs = p.split('/').filter(Boolean);
        var mod = words(segs[0] || 'dashboard');
        var label = segs.length > 1 ? segs.slice(1).map(words).join(' › ') : 'Overview';
        (byModule[mod] = byModule[mod] || []).push([p, label]);
      });
      Object.keys(byModule)
        .sort()
        .forEach(function (mod) {
          nodes = nodes.concat(group(mod, byModule[mod]));
        });
      nodes.forEach(function (n) {
        section.appendChild(n);
      });
      section.hidden = false;
    })
    .catch(function () {
      // the cache could not be read: the page still offers Try again
    });
})();
