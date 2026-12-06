// Shop-wide notice banner, shown at the top of every customer page.
//
// To change the wording: edit the words between the two ` marks in MESSAGE below.
//                        Apostrophes and quote marks are fine; just keep it on one line.
// To turn it off now:    delete the words so it reads  var MESSAGE = ``;
// It turns itself off after LAST_DAY (Gibraltar time), so it never goes stale.
// Write LAST_DAY as year-month-day, and change it whenever you change MESSAGE.
// After any change, open the site and check the banner looks right.
//
// Each page loads this with <script src="/notice.js"></script> straight after <body>
// (on magnets.html it sits at the top of <main>, because that page's layout is different).
(function () {
  var MESSAGE = `Orders placed now will be ready to collect in the week beginning Monday 14 December.`;
  var LAST_DAY = "2026-12-13"; // Sunday 13 December
  var ICON = "🎄"; // set to "" for no icon

  var script = document.currentScript;
  var until = Date.parse(LAST_DAY + "T23:59:59+01:00");
  // A date that can't be read hides the banner rather than leaving an old message up.
  if (!MESSAGE.trim() || !script || isNaN(until) || Date.now() > until) return;
  if (document.querySelector('.mm-notice')) return; // never show two

  if (!document.getElementById('mm-notice-css')) {
    var css = document.createElement('style');
    css.id = 'mm-notice-css';
    css.textContent =
      '.mm-notice{display:block;box-sizing:border-box;width:100%;margin:0;padding:10px 16px;' +
      'background:#0f3b2c;color:#fff;text-align:center;font-family:inherit;font-size:0.875rem;' +
      'line-height:1.4;font-weight:500;letter-spacing:normal;text-transform:none}' +
      '.mm-notice p{margin:0 auto;max-width:640px;overflow-wrap:break-word;color:inherit;font:inherit}' +
      '.mm-notice-icon{margin-right:6px}' +
      // When placed inside a page's content column rather than straight in <body>
      '.mm-notice-inline{border-radius:12px;margin:0 0 16px}';
    document.head.appendChild(css);
  }

  var box = document.createElement('aside');
  box.className = 'mm-notice' + (script.parentNode === document.body ? '' : ' mm-notice-inline');
  box.setAttribute('aria-label', 'Shop notice');

  var p = document.createElement('p');
  if (ICON) {
    var icon = document.createElement('span');
    icon.className = 'mm-notice-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = ICON;
    p.appendChild(icon);
  }
  p.appendChild(document.createTextNode(MESSAGE.trim()));
  box.appendChild(p);

  script.parentNode.insertBefore(box, script);
})();
