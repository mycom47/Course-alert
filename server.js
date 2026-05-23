const express = require('express');
const webpush = require('web-push');
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const WATCHLIST_FILE = path.join(__dirname, 'watchlist.json');
const SUBSCRIPTIONS_FILE = path.join(__dirname, 'subscriptions.json');
const VAPID_FILE = path.join(__dirname, 'vapid.json');

const SEARCH_BASE = 'https://courses.myskillsfuture.gov.sg/search';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

// ── VAPID keys ──────────────────────────────────────────────────────────────
// Prefer environment variables (for cloud deployments), fall back to file.
let vapidKeys;
if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  vapidKeys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  console.log('Using VAPID keys from environment variables');
} else if (fs.existsSync(VAPID_FILE)) {
  vapidKeys = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
} else {
  vapidKeys = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(vapidKeys, null, 2));
  console.log('Generated new VAPID keys — copy these into Railway env vars to persist them:');
  console.log('  VAPID_PUBLIC_KEY =', vapidKeys.publicKey);
  console.log('  VAPID_PRIVATE_KEY =', vapidKeys.privateKey);
}

webpush.setVapidDetails(
  'mailto:kk.lee800@gmail.com',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);

// ── JSON file helpers ───────────────────────────────────────────────────────
function readJSON(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {}
  return fallback;
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ── Scraper: parse courses.myskillsfuture.gov.sg HTML ──────────────────────
// The Next.js SSR page embeds course data as escaped JSON in the RSC payload.
// We extract each field by matching the escaped key-value patterns in order.
function parseCoursesFromHtml(html) {
  function extractAll(pattern) {
    return [...html.matchAll(pattern)].map(m => m[1]);
  }

  const refs        = extractAll(/\\"Course_Ref_No\\":\\"(TGS-[^"\\]+)\\"/g);
  const titles      = extractAll(/\\"Course_Title\\":\\"([^"\\]+)\\"/g);
  const providers   = extractAll(/\\"Organisation_Name\\":\\"([^"\\]+)\\"/g);
  const hasRunFlags = extractAll(/\\"HasCourseRun\\":(true|false)/g).map(v => v === 'true');
  const nearDates   = extractAll(/\\"Course_Start_Date_Nearest\\":\\"([^"\\]*)\\"/g);
  const courseUrls  = extractAll(/\\"Course_URL\\":\\"([^"\\]+)\\"/g);

  return refs.map((ref, i) => ({
    courseReferenceNumber: ref,
    title: titles[i] || ref,
    provider: providers[i] || 'Unknown Provider',
    hasRun: hasRunFlags[i] ?? false,
    nearestRunDate: nearDates[i] || null,
    courseUrl: courseUrls[i] || null,
  }));
}

async function fetchCourses(keyword, timeoutMs = 15000) {
  const url = `${SEARCH_BASE}?q=${encodeURIComponent(keyword)}`;
  const res = await fetch(url, {
    timeout: timeoutMs,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': 'en-SG,en;q=0.9' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  return parseCoursesFromHtml(html);
}

// ── Routes ──────────────────────────────────────────────────────────────────

app.get('/api/vapidPublicKey', (req, res) => {
  res.json({ publicKey: vapidKeys.publicKey });
});

app.get('/api/search', async (req, res) => {
  const { keyword } = req.query;
  if (!keyword || !keyword.trim()) {
    return res.status(400).json({ error: 'keyword is required' });
  }

  try {
    let courses = await fetchCourses(keyword.trim());

    // Sort: courses with runs first, then without
    courses.sort((a, b) => {
      if (a.hasRun && !b.hasRun) return -1;
      if (!a.hasRun && b.hasRun) return 1;
      // Secondary sort: earlier start date first
      if (a.nearestRunDate && b.nearestRunDate) return a.nearestRunDate.localeCompare(b.nearestRunDate);
      return 0;
    });

    res.json({ courses, total: courses.length });
  } catch (err) {
    console.error('Search error:', err.message);
    const msg = err.name === 'AbortError'
      ? 'Request timed out. Please try again.'
      : 'Search failed. Please try again.';
    res.status(500).json({ error: msg });
  }
});

app.get('/api/watchlist', (req, res) => {
  res.json(readJSON(WATCHLIST_FILE, []));
});

app.post('/api/watch', (req, res) => {
  const { courseReferenceNumber, title, provider } = req.body;
  if (!courseReferenceNumber) {
    return res.status(400).json({ error: 'courseReferenceNumber required' });
  }

  const watchlist = readJSON(WATCHLIST_FILE, []);
  if (watchlist.find(c => c.courseReferenceNumber === courseReferenceNumber)) {
    return res.json({ message: 'already watching' });
  }

  watchlist.push({
    courseReferenceNumber,
    title,
    provider,
    addedAt: new Date().toISOString(),
    lastHasRun: false,
  });
  writeJSON(WATCHLIST_FILE, watchlist);
  res.json({ message: 'added' });
});

app.delete('/api/watch/:ref', (req, res) => {
  let watchlist = readJSON(WATCHLIST_FILE, []);
  watchlist = watchlist.filter(c => c.courseReferenceNumber !== req.params.ref);
  writeJSON(WATCHLIST_FILE, watchlist);
  res.json({ message: 'removed' });
});

app.post('/api/subscribe', (req, res) => {
  const subscription = req.body;
  if (!subscription?.endpoint) {
    return res.status(400).json({ error: 'invalid subscription' });
  }
  const subs = readJSON(SUBSCRIPTIONS_FILE, []);
  if (!subs.find(s => s.endpoint === subscription.endpoint)) {
    subs.push(subscription);
    writeJSON(SUBSCRIPTIONS_FILE, subs);
  }
  res.json({ message: 'subscribed' });
});

app.delete('/api/subscribe', (req, res) => {
  const { endpoint } = req.body;
  let subs = readJSON(SUBSCRIPTIONS_FILE, []);
  subs = subs.filter(s => s.endpoint !== endpoint);
  writeJSON(SUBSCRIPTIONS_FILE, subs);
  res.json({ message: 'unsubscribed' });
});

// ── Background watcher ──────────────────────────────────────────────────────
async function checkWatchedCourses() {
  const watchlist = readJSON(WATCHLIST_FILE, []);
  const subs = readJSON(SUBSCRIPTIONS_FILE, []);
  if (!watchlist.length) return;

  console.log(`[${new Date().toLocaleTimeString()}] Checking ${watchlist.length} watched course(s)…`);

  let changed = false;
  const deadSubs = new Set();

  for (const item of watchlist) {
    try {
      // Search by course reference number to find this specific course
      const courses = await fetchCourses(item.courseReferenceNumber);
      const found = courses.find(c => c.courseReferenceNumber === item.courseReferenceNumber);
      const nowHasRun = found?.hasRun ?? false;

      if (nowHasRun && !item.lastHasRun) {
        const nearestDate = found?.nearestRunDate
          ? ` — next run: ${new Date(found.nearestRunDate).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', year: 'numeric' })}`
          : '';

        console.log(`  🎉 New run for: ${item.title}${nearestDate}`);

        const courseUrl = found?.courseUrl ||
          `https://www.myskillsfuture.gov.sg/content/portal/en/training-exchange/course-directory/course-detail.html?courseReferenceNumber=${item.courseReferenceNumber}`;

        const payload = JSON.stringify({
          title: 'Course Alert',
          body: `"${item.title}" now has upcoming runs!${nearestDate}`,
          url: courseUrl,
          icon: '/icon-192.svg',
        });

        for (const sub of subs) {
          try {
            await webpush.sendNotification(sub, payload);
          } catch (e) {
            if (e.statusCode === 410 || e.statusCode === 404) deadSubs.add(sub.endpoint);
            else console.error('  Push error:', e.message);
          }
        }
      }

      item.lastHasRun = nowHasRun;
      changed = true;
    } catch (e) {
      console.error(`  Error checking ${item.courseReferenceNumber}:`, e.message);
    }
  }

  if (changed) writeJSON(WATCHLIST_FILE, watchlist);

  if (deadSubs.size > 0) {
    const liveSubs = readJSON(SUBSCRIPTIONS_FILE, []).filter(s => !deadSubs.has(s.endpoint));
    writeJSON(SUBSCRIPTIONS_FILE, liveSubs);
    console.log(`  Removed ${deadSubs.size} expired subscription(s)`);
  }
}

// Run once after boot, then every 30 min
setTimeout(checkWatchedCourses, 5000);
setInterval(checkWatchedCourses, 30 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Course Alert running at http://localhost:${PORT}`);
});
