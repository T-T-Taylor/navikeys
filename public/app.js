(function () {
  'use strict';

  var body = document.body;
  var invoiceId = body.getAttribute('data-invoice-id');
  var status = body.getAttribute('data-status');
  var pollTimer = null;
  var countdownTimer = null;
  var polling = false;

  var POLL_MS = 10000;
  var TERMINAL = {
    ready: true,
    revealed: true,
    unclaimed: true,
    expired: true,
    underpaid: true,
    failed: true,
    revoked: true,
    applied: true,
  };

  function formatNav(raw) {
    var sats;
    try {
      sats = BigInt(raw || '0');
    } catch (_error) {
      return '0';
    }
    var whole = sats / 100000000n;
    var fraction = (sats % 100000000n).toString().padStart(8, '0').replace(/0+$/, '');
    return fraction ? whole.toString() + '.' + fraction : whole.toString();
  }

  function parseSats(raw) {
    try {
      return BigInt(raw || '0');
    } catch (_error) {
      return 0n;
    }
  }

  function formatDuration(ms) {
    if (ms <= 0) return 'expired';
    var totalMinutes = Math.ceil(ms / 60000);
    if (totalMinutes < 60) return totalMinutes + ' min';
    var hours = Math.floor(totalMinutes / 60);
    var minutes = totalMinutes % 60;
    return minutes === 0 ? hours + ' h' : hours + ' h ' + minutes + ' min';
  }

  function setText(id, value) {
    var node = document.getElementById(id);
    if (node) node.textContent = value;
  }

  function updateProgress(requiredSats, receivedSats) {
    var required = parseSats(requiredSats);
    var received = parseSats(receivedSats);
    var percent = 0n;
    if (required > 0n && received > 0n) {
      percent = (received * 1000n) / required;
      if (percent > 1000n) percent = 1000n;
    }
    var bar = document.getElementById('progress-bar');
    if (bar) bar.style.width = (Number(percent) / 10).toFixed(1) + '%';
    setText('received', formatNav(received.toString()) + ' NAV');
  }

  function startCountdown() {
    var node = document.getElementById('countdown');
    if (!node) return;
    var deadline = Number(node.getAttribute('data-deadline'));
    if (!Number.isFinite(deadline)) return;

    function tick() {
      var remaining = deadline - Date.now();
      node.textContent = formatDuration(remaining) + ' left';
      if (remaining <= 0 && countdownTimer) {
        clearInterval(countdownTimer);
        countdownTimer = null;
      }
    }

    tick();
    countdownTimer = setInterval(tick, 30000);
  }

  function applyStatus(data) {
    if (!data) return;
    updateProgress(data.requiredSats, data.receivedSats);
    if (typeof data.confirmations === 'number' && data.confirmations > 0) {
      setText(
        'confirmation-text',
        data.confirmations + ' / ' + data.requiredConfirmations + ' confirmations'
      );
    }
    if (data.status !== status) {
      status = data.status;
      body.setAttribute('data-status', data.status);
      // Re-render on every server-side state change. This hides the payment
      // instructions as soon as a payment is seen and shows partial/confirming
      // copy that the static page cannot update by itself.
      window.location.reload();
    }
  }

  function poll() {
    if (polling || !invoiceId || document.hidden) return;
    polling = true;
    fetch('/i/' + encodeURIComponent(invoiceId) + '/status', {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
      .then(function (response) {
        if (!response.ok) throw new Error('status ' + response.status);
        return response.json();
      })
      .then(applyStatus)
      .catch(function () {
        /* transient Tor or server failure; try again next tick */
      })
      .then(function () {
        polling = false;
      });
  }

  function copyTarget(selector) {
    var node = document.querySelector(selector);
    if (!node) return Promise.reject(new Error('missing target'));
    var text = node.textContent ? node.textContent.trim() : '';
    if (!text) return Promise.reject(new Error('empty target'));

    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text);
    }

    return new Promise(function (resolve, reject) {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      area.setSelectionRange(0, area.value.length);
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (_error) {
        ok = false;
      }
      document.body.removeChild(area);
      ok ? resolve() : reject(new Error('copy failed'));
    });
  }

  document.addEventListener('click', function (event) {
    var button = event.target.closest('[data-copy]');
    if (!button) return;
    event.preventDefault();
    var selector = button.getAttribute('data-copy');
    if (!selector) return;
    var original = button.textContent;
    copyTarget(selector)
      .then(function () {
        button.textContent = 'Copied';
        button.classList.add('copied');
        setTimeout(function () {
          button.textContent = original;
          button.classList.remove('copied');
        }, 1800);
      })
      .catch(function () {
        button.textContent = 'Select and copy';
        setTimeout(function () {
          button.textContent = original;
        }, 2200);
      });
  });

  if (invoiceId) {
    updateProgress(
      body.getAttribute('data-required-sats') || '0',
      body.getAttribute('data-received-sats') || '0'
    );
    startCountdown();
    if (!TERMINAL[status]) {
      pollTimer = setInterval(poll, POLL_MS);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && !TERMINAL[status]) poll();
      });
      poll();
    }
  }

  window.addEventListener('pagehide', function () {
    if (pollTimer) clearInterval(pollTimer);
    if (countdownTimer) clearInterval(countdownTimer);
  });
})();
