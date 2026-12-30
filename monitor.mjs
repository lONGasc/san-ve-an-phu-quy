#!/usr/bin/env node
/**
 * Tool tự động theo dõi vé xe trống nhà xe An Phú Quý (xekhachanphuquy.vn / VeXeRe)
 * và gửi thông báo ngay qua Telegram Bot.
 *
 * Tính năng:
 *   - Theo dõi 1 chiều hoặc 2 chiều (bật/tắt "enabled" từng tuyến trong config.json)
 *   - Lọc theo khung giờ khởi hành (departTimeFrom - departTimeTo)
 *   - Lọc theo loại xe ("VIP Cabin", "Giường nằm", hoặc để [] để nhận tất cả)
 *   - Tự động kiểm tra định kỳ (mặc định 5 phút/lần) và gửi thông báo qua Telegram Bot
 *
 * Cách chạy:
 *   node monitor.mjs                                 -> Chạy liên tục theo config.json
 *   node monitor.mjs --once                          -> Kiểm tra 1 lần rồi dừng
 *   node monitor.mjs --date=2026-12-31 --once        -> Test nhanh với 1 ngày cụ thể
 *   node monitor.mjs --from=17:00 --to=23:59 --once  -> Lọc nhanh theo khung giờ chạy
 *   node monitor.mjs --type="VIP Cabin" --once       -> Lọc nhanh theo loại xe
 *   node monitor.mjs --get-chat-id                   -> Tự động lấy Chat ID từ Telegram
 *   node monitor.mjs --test-telegram                 -> Gửi tin nhắn test tới Telegram
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, 'config.json');
const LOCAL_CONFIG_PATH = path.join(__dirname, 'config.local.json');
const STATE_PATH = path.join(__dirname, 'state.json');

// Thông tin công khai của widget đặt vé chính thức trên xekhachanphuquy.vn
const VEXERE_COMPANY_ID = '19360';
const VEXERE_CLIENT_ID = 'b3a3dd9a-db2c-4aaf-9256-0d5a3b2ff10a';
const VEXERE_CLIENT_SECRET = 'bce0a622-db61-47ad-b666-86bb94915e18';
const TOKEN_URL = 'https://account-service.vexere.com/v1/oauth/token';
const ROUTE_URL = 'https://vroute.vexere.com/v2/route';

let cachedToken = null;
let tokenExpiresAt = 0;

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Không tìm thấy file cấu hình: ${CONFIG_PATH}`);
  }
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

  // Gộp thêm config.local.json (dùng chạy trên máy cá nhân, không đẩy lên GitHub)
  if (fs.existsSync(LOCAL_CONFIG_PATH)) {
    const local = JSON.parse(fs.readFileSync(LOCAL_CONFIG_PATH, 'utf8'));
    if (local.telegram) {
      config.telegram = { ...(config.telegram || {}), ...local.telegram };
    }
    if (local.filters) {
      config.filters = { ...(config.filters || {}), ...local.filters };
    }
  }

  // Ưu tiên biến môi trường (GitHub Actions Secrets)
  if (process.env.TELEGRAM_BOT_TOKEN) {
    config.telegram = { ...(config.telegram || {}), botToken: process.env.TELEGRAM_BOT_TOKEN.trim() };
  }
  if (process.env.TELEGRAM_CHAT_ID) {
    config.telegram = { ...(config.telegram || {}), chatId: process.env.TELEGRAM_CHAT_ID.trim() };
  }

  return config;
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    }
  } catch {
    // ignore corrupt state
  }
  return { notified: {} };
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function nowStr() {
  return new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}

function getVietnamDateTimeParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    dateKey: `${map.year}-${map.month}-${map.day}`,
    hour: Number(map.hour),
    minute: Number(map.minute),
  };
}

function formatDateVN(isoDate) {
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}

function formatDateDashVN(isoDate) {
  const [y, m, d] = isoDate.split('-');
  return `${d}-${m}-${y}`;
}

function formatPrice(vnd) {
  if (!vnd || Number.isNaN(Number(vnd))) return 'Chưa rõ giá';
  return `${Number(vnd).toLocaleString('vi-VN')} đ`;
}

function formatTime(isoDateTime) {
  if (!isoDateTime) return '--:--';
  const match = String(isoDateTime).match(/T(\d{2}:\d{2})/);
  return match ? match[1] : isoDateTime;
}

function toMinutes(hhmm) {
  if (!hhmm || !/^\d{1,2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function normalizeText(str) {
  return String(str ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .trim();
}

function classifyBusType(vehicleType, seatGroups) {
  const combined = normalizeText(`${vehicleType} ${Object.keys(seatGroups || {}).join(' ')}`);
  if (combined.includes('cabin') || combined.includes('limousine') || combined.includes('vip') || combined.includes('giuong phong')) {
    return 'VIP Cabin';
  }
  if (combined.includes('giuong nam') || combined.includes('sleeping')) {
    return 'Giường nằm';
  }
  return vehicleType || 'Xe khách';
}

function matchesTimeFilter(departTime, filters) {
  const fromMin = toMinutes(filters?.departTimeFrom);
  const toMin = toMinutes(filters?.departTimeTo);
  const curMin = toMinutes(departTime);
  if (curMin === null) return true;
  if (fromMin !== null && toMin !== null) {
    if (fromMin <= toMin) {
      return curMin >= fromMin && curMin <= toMin;
    }
    // Hỗ trợ khung giờ qua nửa đêm, ví dụ 22:00 -> 04:00
    return curMin >= fromMin || curMin <= toMin;
  }
  if (fromMin !== null && curMin < fromMin) return false;
  if (toMin !== null && curMin > toMin) return false;
  return true;
}

function matchesBusTypeFilter(busCategory, rawVehicle, filters) {
  const wanted = Array.isArray(filters?.busTypes) ? filters.busTypes.filter(Boolean) : [];
  if (wanted.length === 0) return true;

  const normCategory = normalizeText(busCategory);
  const normRaw = normalizeText(rawVehicle);

  return wanted.some((w) => {
    const nw = normalizeText(w);
    if (nw === 'vip cabin' || nw === 'cabin' || nw === 'vip' || nw === 'limousine') {
      return normCategory === 'vip cabin';
    }
    if (nw === 'giuong nam' || nw === 'thuong' || nw === 'standard') {
      return normCategory === 'giuong nam';
    }
    return normCategory.includes(nw) || normRaw.includes(nw);
  });
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildBookingLink(route, isoDate) {
  const params = new URLSearchParams({
    from: String(route.from),
    to: String(route.to),
    departDate: formatDateDashVN(isoDate),
    fromLabel: route.fromLabel,
    toLabel: route.toLabel,
  });
  return `https://xekhachanphuquy.vn/dat-ve-truc-tuyen?${params.toString()}`;
}

async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt - 60_000) {
    return cachedToken;
  }
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: VEXERE_CLIENT_ID,
      client_secret: VEXERE_CLIENT_SECRET,
    }),
  });
  if (!res.ok) {
    throw new Error(`Lỗi lấy OAuth token (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (!data.access_token) {
    throw new Error(`Không nhận được access_token: ${JSON.stringify(data)}`);
  }
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
  return cachedToken;
}

async function fetchTripsForDate(route, isoDate) {
  const token = await getAccessToken();
  const allTrips = [];
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    const params = new URLSearchParams({
      'filter[from]': String(route.from),
      'filter[to]': String(route.to),
      'filter[date]': isoDate,
      'filter[companies][0]': VEXERE_COMPANY_ID,
      page: String(page),
      pagesize: '50',
    });

    const res = await fetch(`${ROUTE_URL}?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

    if (res.status === 401) {
      cachedToken = null;
      return fetchTripsForDate(route, isoDate);
    }
    if (!res.ok) {
      throw new Error(`Lỗi API tuyến ${route.name} ngày ${isoDate} (HTTP ${res.status})`);
    }

    const json = await res.json();
    if (Array.isArray(json.data)) {
      allTrips.push(...json.data);
    }
    totalPages = Number(json.total_pages) || 1;
    page += 1;
  }

  return allTrips;
}

function parseAvailableTrips(rawTrips, config, activeFilters) {
  const seen = new Set();
  const available = [];
  let notOpenCount = 0;
  let soldOutCount = 0;
  let filteredOutCount = 0;

  for (const item of rawTrips) {
    const s = item.route?.schedules?.[0];
    if (!s) continue;

    const isNotOpen =
      Number(s.is_updating_fare) === 1 ||
      s.config !== 'ONLINE' ||
      !item.available_seat_info;

    if (isNotOpen) {
      notOpenCount += 1;
      if (config.onlyOnlineOpen !== false) continue;
    }

    const seats = Number(s.total_available_seats) || 0;
    if (seats < (Number(config.minAvailableSeats) || 1)) {
      soldOutCount += 1;
      continue;
    }

    const departTime = formatTime(s.pickup_date);
    const arrivalTime = formatTime(s.arrival_time);
    const fromPoint = item.route?.from?.name || '';
    const toPoint = item.route?.to?.name || '';
    const rawVehicle = s.vehicle_type || item.route?.name || 'Xe khách';
    const busCategory = classifyBusType(rawVehicle, item.available_seat_info?.seat_group);
    const price = s.fare?.original || s.fare?.max || 0;
    const tripKey = s.trip_code || `${s.pickup_date}|${fromPoint}|${toPoint}|${rawVehicle}`;

    if (seen.has(tripKey)) continue;
    seen.add(tripKey);

    if (!matchesTimeFilter(departTime, activeFilters) || !matchesBusTypeFilter(busCategory, rawVehicle, activeFilters)) {
      filteredOutCount += 1;
      continue;
    }

    available.push({
      key: tripKey,
      departTime,
      arrivalTime,
      fromPoint,
      toPoint,
      busCategory,
      vehicle: rawVehicle,
      price,
      seats,
      isOpenOnline: !isNotOpen,
    });
  }

  available.sort((a, b) => a.departTime.localeCompare(b.departTime));
  return {
    total: rawTrips.length,
    notOpenCount,
    soldOutCount,
    filteredOutCount,
    available,
  };
}

function isTelegramConfigured(config) {
  const token = config.telegram?.botToken || '';
  const chatId = String(config.telegram?.chatId || '');
  return (
    token.length > 10 &&
    !token.includes('DIEN_') &&
    chatId.length > 0 &&
    !chatId.includes('DIEN_')
  );
}

async function sendTelegramMessage(config, htmlText) {
  if (!isTelegramConfigured(config)) {
    console.log('⚠️  Chưa cấu hình Telegram (botToken / chatId trong config.json) — bỏ qua gửi tin nhắn.');
    return false;
  }

  const url = `https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`;
  const chunks = [];
  let remaining = htmlText;
  while (remaining.length > 3900) {
    let splitAt = remaining.lastIndexOf('\n', 3900);
    if (splitAt < 500) splitAt = 3900;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);

  for (const chunk of chunks) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: config.telegram.chatId,
        text: chunk,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    const data = await res.json();
    if (!data.ok) {
      throw new Error(`Telegram API báo lỗi: ${data.description || JSON.stringify(data)}`);
    }
  }
  return true;
}

async function helperGetChatId(config) {
  const token = config.telegram?.botToken || '';
  if (!token || token.includes('DIEN_')) {
    console.error('❌ Bạn cần điền botToken vào file config.json trước!');
    process.exit(1);
  }
  const url = `https://api.telegram.org/bot${token}/getUpdates`;
  const res = await fetch(url);
  const data = await res.json();
  if (!data.ok) {
    console.error('❌ Không gọi được Telegram API:', data.description || data);
    process.exit(1);
  }
  const chats = new Map();
  for (const upd of data.result || []) {
    const msg = upd.message || upd.channel_post || upd.my_chat_member;
    if (msg?.chat) {
      chats.set(msg.chat.id, {
        id: msg.chat.id,
        type: msg.chat.type,
        name: msg.chat.title || [msg.chat.first_name, msg.chat.last_name].filter(Boolean).join(' ') || msg.chat.username,
      });
    }
  }
  if (chats.size === 0) {
    console.log('ℹ️  Chưa thấy tin nhắn nào gửi tới Bot.');
    console.log('👉 Hãy mở Telegram, nhắn "/start" cho Bot của bạn rồi chạy lại lệnh này!');
    return;
  }
  console.log('✅ Tìm thấy các Chat ID sau (copy số ID dán vào "chatId" trong config.json):');
  for (const c of chats.values()) {
    console.log(`   • Chat ID: ${c.id}  (${c.type} - ${c.name})`);
  }
}

function describeFilters(filters) {
  const parts = [];
  if (filters?.departTimeFrom || filters?.departTimeTo) {
    const f = filters.departTimeFrom || '00:00';
    const t = filters.departTimeTo || '23:59';
    if (f !== '00:00' || t !== '23:59') {
      parts.push(`Giờ chạy: ${f}–${t}`);
    }
  }
  if (Array.isArray(filters?.busTypes) && filters.busTypes.length > 0) {
    parts.push(`Loại xe: ${filters.busTypes.join(', ')}`);
  }
  return parts.length > 0 ? parts.join(' | ') : 'Không lọc (tất cả giờ & loại xe)';
}

async function runCheck(config, cliOverrides = {}) {
  const dates = cliOverrides.dates || config.dates || [];
  const routes = (config.routes || []).filter((r) => r.enabled !== false);
  const activeFilters = {
    ...(config.filters || {}),
    ...(cliOverrides.departTimeFrom ? { departTimeFrom: cliOverrides.departTimeFrom } : {}),
    ...(cliOverrides.departTimeTo ? { departTimeTo: cliOverrides.departTimeTo } : {}),
    ...(cliOverrides.busTypes ? { busTypes: cliOverrides.busTypes } : {}),
  };

  if (routes.length === 0) {
    console.log('⚠️  Không có tuyến nào đang bật ("enabled": true) trong config.json!');
    return;
  }

  const state = loadState();
  const resendMs = (Number(config.resendIfStillAvailableMinutes) || 60) * 60_000;
  const now = Date.now();

  console.log(`\n============================================================`);
  console.log(`🔍 [${nowStr()}] Kiểm tra ${routes.length} tuyến × ${dates.length} ngày`);
  console.log(`   Bộ lọc: ${describeFilters(activeFilters)}`);

  const notifications = [];

  for (const route of routes) {
    for (const isoDate of dates) {
      try {
        const rawTrips = await fetchTripsForDate(route, isoDate);
        const result = parseAvailableTrips(rawTrips, config, activeFilters);
        const totalSeats = result.available.reduce((sum, t) => sum + t.seats, 0);

        const filterNote = result.filteredOutCount > 0 ? ` (đã lọc bỏ ${result.filteredOutCount} chuyến không khớp bộ lọc)` : '';
        const statusLabel =
          result.available.length > 0
            ? `✅ CÓ ${result.available.length} CHUYẾN (${totalSeats} ghế trống)${filterNote}`
            : result.notOpenCount === result.total && result.total > 0
              ? `⏳ Chưa mở bán (${result.total} chuyến chưa có giá)`
              : `❌ Không có vé khớp${filterNote}`;

        console.log(`   [${route.name}] ${formatDateVN(isoDate)} -> ${statusLabel}`);

        const bucketKey = `${route.from}_${route.to}_${isoDate}`;
        if (result.available.length > 0) {
          const signature = result.available.map((t) => `${t.key}:${t.seats}`).join(',');
          const prev = state.notified[bucketKey];
          const changed = !prev || prev.signature !== signature;
          const expired = !prev || now - prev.ts >= resendMs;

          if (!config.notifyOnlyOnChange || changed || expired) {
            notifications.push({ route, isoDate, trips: result.available, totalSeats });
            state.notified[bucketKey] = { signature, ts: now };
          }
        } else if (state.notified[bucketKey]) {
          delete state.notified[bucketKey];
        }
      } catch (err) {
        console.error(`   ⚠️  Lỗi kiểm tra [${route.name}] ${formatDateVN(isoDate)}: ${err.message}`);
      }
    }
  }

  saveState(state);

  if (notifications.length > 0) {
    const lines = [
      `🚌 <b>PHÁT HIỆN VÉ TRỐNG - XE AN PHÚ QUÝ</b>`,
      `🕒 Lúc: ${escapeHtml(nowStr())}`,
      `🎯 Bộ lọc: ${escapeHtml(describeFilters(activeFilters))}`,
      '',
    ];

    for (const n of notifications) {
      const link = buildBookingLink(n.route, n.isoDate);
      lines.push(
        `📍 <b>${escapeHtml(n.route.name)}</b> — Ngày <b>${formatDateVN(n.isoDate)}</b> (${n.trips.length} chuyến, ${n.totalSeats} ghế trống)`
      );
      for (const t of n.trips) {
        lines.push(
          `  • <b>${t.departTime}</b> [${escapeHtml(t.busCategory)}] (${escapeHtml(t.fromPoint)} → ${escapeHtml(t.toPoint)}) | ${formatPrice(t.price)} | <b>Còn ${t.seats} ghế</b>`
        );
      }
      lines.push(`  👉 <a href="${link}">Đặt vé ngay trên xekhachanphuquy.vn</a>`);
      lines.push('');
    }

    const message = lines.join('\n');
    console.log('\n📣 Phát hiện vé trống! Đang gửi thông báo Telegram...');
    try {
      const sent = await sendTelegramMessage(config, message);
      if (sent) {
        console.log('✅ Đã gửi thông báo Telegram thành công!');
      }
    } catch (err) {
      console.error(`❌ Gửi Telegram thất bại: ${err.message}`);
    }
  } else {
    console.log('💤 Chưa có vé trống mới cần thông báo.');

    const reportHour = Number(config.dailyReportHourVN);
    if (!cliOverrides.dates && Number.isFinite(reportHour) && reportHour >= 0 && reportHour <= 23) {
      const vnNow = getVietnamDateTimeParts();
      if (vnNow.hour >= reportHour && state.lastDailyReportDate !== vnNow.dateKey) {
        const routeNames = routes.map((r) => r.name).join(', ');
        const dateRange =
          dates.length > 1
            ? `${formatDateVN(dates[0])} – ${formatDateVN(dates[dates.length - 1])} (${dates.length} ngày)`
            : dates.length === 1
              ? formatDateVN(dates[0])
              : 'Chưa cấu hình';
        const dailyMsg = [
          `🕕 <b>BÁO CÁO ĐỊNH KỲ ${String(reportHour).padStart(2, '0')}:00 — SĂN VÉ AN PHÚ QUÝ</b>`,
          `🕒 Lúc: ${escapeHtml(nowStr())} (giờ VN)`,
          `✅ Tool vẫn đang chạy tự động 24/24 (${config.checkIntervalMinutes || 2.5} phút/lần).`,
          `📍 Tuyến: ${escapeHtml(routeNames)}`,
          `📅 Khoảng ngày: ${escapeHtml(dateRange)}`,
          `⏳ Trạng thái: Hiện vẫn chưa có vé trống mở bán mới.`,
        ].join('\n');

        console.log(`\n🕕 Đã đến ${reportHour}:00 giờ VN và chưa có vé — gửi báo cáo định kỳ hằng ngày...`);
        try {
          const sent = await sendTelegramMessage(config, dailyMsg);
          if (sent) {
            state.lastDailyReportDate = vnNow.dateKey;
            saveState(state);
            console.log('✅ Đã gửi báo cáo định kỳ 18:00 thành công!');
          }
        } catch (err) {
          console.error(`❌ Gửi báo cáo định kỳ thất bại: ${err.message}`);
        }
      }
    }
  }
}

function getArgValue(args, prefix) {
  const found = args.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

async function main() {
  const args = process.argv.slice(2);
  const config = loadConfig();

  if (args.includes('--get-chat-id')) {
    await helperGetChatId(config);
    return;
  }

  if (args.includes('--test-telegram')) {
    console.log('📨 Đang gửi tin nhắn thử nghiệm tới Telegram...');
    const ok = await sendTelegramMessage(
      config,
      `✅ <b>Kết nối thành công!</b>\nTool theo dõi vé xe <b>An Phú Quý</b> đã sẵn sàng gửi thông báo cho bạn mỗi ${config.checkIntervalMinutes} phút.\n🎯 Bộ lọc hiện tại: ${escapeHtml(describeFilters(config.filters))}\n🕒 ${escapeHtml(nowStr())}`
    );
    if (ok) console.log('✅ Đã gửi tin nhắn test! Kiểm tra Telegram trên điện thoại của bạn nhé.');
    return;
  }

  const dateArg = getArgValue(args, '--date=');
  const fromArg = getArgValue(args, '--from=');
  const toArg = getArgValue(args, '--to=');
  const typeArg = getArgValue(args, '--type=');

  const cliOverrides = {
    dates: dateArg ? dateArg.split(',') : null,
    departTimeFrom: fromArg || null,
    departTimeTo: toArg || null,
    busTypes: typeArg ? typeArg.split(',').map((s) => s.trim()).filter(Boolean) : null,
  };
  const once = args.includes('--once');

  await runCheck(config, cliOverrides);

  if (once) return;

  const intervalMinutes = Math.max(1, Number(config.checkIntervalMinutes) || 5);
  console.log(`\n⏰ Tool đang chạy ngầm. Sẽ tự động kiểm tra lại sau mỗi ${intervalMinutes} phút... (Nhấn Ctrl+C để dừng)`);

  setInterval(async () => {
    try {
      const freshConfig = loadConfig();
      await runCheck(freshConfig, cliOverrides);
    } catch (err) {
      console.error(`❌ Lỗi vòng kiểm tra: ${err.message}`);
    }
  }, intervalMinutes * 60_000);
}

main().catch((err) => {
  console.error('❌ Lỗi nghiêm trọng:', err.message);
  process.exit(1);
});
