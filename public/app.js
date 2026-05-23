/* ── State ─────────────────────────────────────────────────────────────────── */
let watchedRefs = new Set();
let pushSubscription = null;
let swRegistration = null;

/* ── DOM refs ──────────────────────────────────────────────────────────────── */
const searchInput  = document.getElementById('search-input');
const btnSearch    = document.getElementById('btn-search');
const resultsArea  = document.getElementById('results-area');
const watchlistArea = document.getElementById('watchlist-area');
const notifBanner  = document.getElementById('notif-banner');
const btnEnableNotif = document.getElementById('btn-enable-notif');

/* ── Utilities ─────────────────────────────────────────────────────────────── */
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

function courseDetailUrl(ref) {
  return `https://www.myskillsfuture.gov.sg/content/portal/en/training-exchange/course-detail.html?courseReferenceNumber=${encodeURIComponent(ref)}`;
}

function formatDate(iso) {
  return new Date(iso).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric' });
}

/* ── Service Worker & Push ─────────────────────────────────────────────────── */
async function initServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    swRegistration = await navigator.serviceWorker.register('/sw.js');
    console.log('SW registered');

    // Show banner if notifications not yet granted
    if ('Notification' in window && Notification.permission === 'default') {
      notifBanner.classList.remove('hidden');
    }

    // Re-attach existing subscription if any
    const existing = await swRegistration.pushManager.getSubscription();
    if (existing) {
      pushSubscription = existing;
    }
  } catch (err) {
    console.warn('SW registration failed:', err);
  }
}

async function requestNotificationPermission() {
  if (!('Notification' in window) || !swRegistration) {
    alert('Push notifications are not supported in this browser.');
    return false;
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    notifBanner.classList.add('hidden');
    return false;
  }

  notifBanner.classList.add('hidden');

  try {
    const res = await fetch('/api/vapidPublicKey');
    const { publicKey } = await res.json();

    pushSubscription = await swRegistration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });

    await fetch('/api/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pushSubscription),
    });

    console.log('Push subscription saved');
    return true;
  } catch (err) {
    console.error('Push subscribe failed:', err);
    return false;
  }
}

btnEnableNotif.addEventListener('click', requestNotificationPermission);

/* ── Search ────────────────────────────────────────────────────────────────── */
async function doSearch() {
  const keyword = searchInput.value.trim();
  if (!keyword) {
    searchInput.focus();
    return;
  }

  resultsArea.innerHTML = '<div class="spinner-wrap"><div class="spinner"></div></div>';
  btnSearch.disabled = true;

  try {
    const res = await fetch(`/api/search?keyword=${encodeURIComponent(keyword)}`);
    const data = await res.json();

    if (!res.ok) throw new Error(data.error || 'Search failed');

    renderResults(data.courses || [], keyword, data.total);
  } catch (err) {
    resultsArea.innerHTML = `
      <div class="state-msg error">
        <div class="icon">⚠️</div>
        <h3>Search failed</h3>
        <p>${escHtml(err.message)}</p>
      </div>`;
  } finally {
    btnSearch.disabled = false;
  }
}

btnSearch.addEventListener('click', doSearch);
searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });

/* ── Render results ────────────────────────────────────────────────────────── */
function renderResults(courses, keyword, total) {
  if (!courses.length) {
    resultsArea.innerHTML = `
      <div class="state-msg">
        <div class="icon">🔍</div>
        <h3>No courses found</h3>
        <p>Try a different keyword.</p>
      </div>`;
    return;
  }

  const showing = courses.length;
  const meta = `<div class="results-meta">Showing ${showing}${total > showing ? ' of ' + total : ''} result${showing !== 1 ? 's' : ''} for "<strong>${escHtml(keyword)}</strong>"</div>`;

  const cards = courses.map(c => buildCard(c)).join('');
  resultsArea.innerHTML = meta + cards;

  // Attach button handlers
  resultsArea.querySelectorAll('.btn-notify').forEach(btn => {
    const ref = btn.dataset.ref;
    if (watchedRefs.has(ref)) markWatching(btn);
    btn.addEventListener('click', () => handleNotify(btn));
  });
}

function buildCard(course) {
  const { courseReferenceNumber: ref, title, provider, hasRun, nearestRunDate, courseUrl } = course;
  const isWatching = watchedRefs.has(ref);

  const nearestLabel = nearestRunDate
    ? new Date(nearestRunDate).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric' })
    : null;

  const badge = `
    <div class="run-badge ${hasRun ? 'has-runs' : 'no-runs'}">
      <span class="run-num">${hasRun ? '✓' : '—'}</span>
      <span class="run-label">${hasRun ? 'has runs' : 'no runs'}</span>
    </div>`;

  const detailUrl = courseUrl || courseDetailUrl(ref);
  const viewBtn = `<a href="${escAttr(detailUrl)}" target="_blank" rel="noopener" class="btn-view">
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
    View
  </a>`;

  const notifyBtn = hasRun ? '' : `
    <button class="btn-notify ${isWatching ? 'watching' : ''}"
      data-ref="${escAttr(ref)}"
      data-title="${escAttr(title)}"
      data-provider="${escAttr(provider)}"
      ${isWatching ? 'disabled' : ''}>
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
      ${isWatching ? 'Watching' : 'Notify Me'}
    </button>`;

  return `
    <div class="course-card">
      ${badge}
      <div class="course-info">
        <div class="course-title">${escHtml(title)}</div>
        <div class="course-provider">${escHtml(provider)}</div>
        ${hasRun && nearestLabel ? `<div class="course-next-run">Next run: ${escHtml(nearestLabel)}</div>` : ''}
      </div>
      <div class="card-actions">
        ${viewBtn}
        ${notifyBtn}
      </div>
    </div>`;
}

/* ── Notify Me handler ─────────────────────────────────────────────────────── */
async function handleNotify(btn) {
  const { ref, title, provider } = btn.dataset;

  // Request notification permission first if needed
  if ('Notification' in window && Notification.permission !== 'granted') {
    const granted = await requestNotificationPermission();
    if (!granted) return;
  }

  btn.disabled = true;
  btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" class="spinner" style="animation:spin .7s linear infinite"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Saving…`;

  try {
    const res = await fetch('/api/watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ courseReferenceNumber: ref, title, provider }),
    });
    if (!res.ok) throw new Error('Failed to add to watchlist');

    watchedRefs.add(ref);
    markWatching(btn);
    await loadWatchlist();
  } catch (err) {
    btn.disabled = false;
    btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg> Notify Me`;
    alert('Could not save. Please try again.');
  }
}

function markWatching(btn) {
  btn.classList.add('watching');
  btn.disabled = true;
  btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg> Watching`;
}

/* ── Watchlist ─────────────────────────────────────────────────────────────── */
async function loadWatchlist() {
  try {
    const res = await fetch('/api/watchlist');
    const items = await res.json();

    watchedRefs = new Set(items.map(i => i.courseReferenceNumber));

    if (!items.length) {
      watchlistArea.innerHTML = `<div class="watchlist-empty">No courses in your watchlist yet.<br>Click "Notify Me" on a course with no available runs to watch it.</div>`;
      return;
    }

    watchlistArea.innerHTML = items.map(item => `
      <div class="watch-item" id="watch-${escAttr(item.courseReferenceNumber)}">
        <div class="watch-dot"></div>
        <div class="watch-info">
          <div class="watch-title">${escHtml(item.title)}</div>
          <div class="watch-meta">${escHtml(item.provider)} · Added ${formatDate(item.addedAt)}</div>
        </div>
        <button class="btn-remove" data-ref="${escAttr(item.courseReferenceNumber)}">Remove</button>
      </div>`).join('');

    watchlistArea.querySelectorAll('.btn-remove').forEach(btn => {
      btn.addEventListener('click', () => removeWatch(btn.dataset.ref));
    });
  } catch (err) {
    console.error('Failed to load watchlist:', err);
  }
}

async function removeWatch(ref) {
  try {
    await fetch(`/api/watch/${encodeURIComponent(ref)}`, { method: 'DELETE' });
    watchedRefs.delete(ref);

    // Update any rendered card buttons
    const cardBtn = resultsArea.querySelector(`.btn-notify[data-ref="${CSS.escape(ref)}"]`);
    if (cardBtn) {
      cardBtn.classList.remove('watching');
      cardBtn.disabled = false;
      cardBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg> Notify Me`;
      cardBtn.addEventListener('click', () => handleNotify(cardBtn));
    }

    await loadWatchlist();
  } catch (err) {
    alert('Could not remove. Please try again.');
  }
}

/* ── XSS helpers ───────────────────────────────────────────────────────────── */
function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function escAttr(str) { return escHtml(str); }

/* ── Init ──────────────────────────────────────────────────────────────────── */
(async () => {
  await initServiceWorker();
  await loadWatchlist();
})();
