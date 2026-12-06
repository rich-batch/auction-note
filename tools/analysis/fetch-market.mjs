#!/usr/bin/env node
// 실거래가로 market.trades[] 후보를 보여준다(자동으로 쓰지 않는다 — 사람이 비교 가능한 사례만
// 골라 data/cases/<id>.json에 직접 넣는다. CLAUDE.md 원칙: 시세는 사람이 확인한 것만).
//   node tools/analysis/fetch-market.mjs <id> [--months N] [--name <단지명 일부>] [--write]
//   --write: 같은 단지(단지명 또는 법정동+지번 일치)이면서 전용면적이 ±5% 안인 거래만 market.trades(source molit)로 넣는다.
//            case.area_m2가 없으면 면적을 고를 수 없어 쓰지 않는다. 기존 molit 항목은 교체, 다른 출처는 그대로.
//
// 경로 둘:
//   1) k-skill-proxy(https://github.com/NomaDamas/k-skill, docs/features/real-estate-search.md)
//      — apartment/villa/commercial 다 됨, API 키 불필요. 먼저 시도한다.
//   2) 국토교통부 실거래가공개시스템(rt.molit.go.kr) "자료제공" 페이지를 Playwright로 직접
//      조작해 엑셀을 내려받아 읽는다 — k-skill-proxy가 실패했을 때 apartment만 이걸로
//      대체한다(이 페이지 자체가 아파트(매매) 전용이라 villa·commercial은 못 쓴다).
//      왜 필요한가: k-skill-proxy 자신의 이슈 트래커(NomaDamas/k-skill#569)에 이 라우트
//      (/v1/real-estate/:assetType/:dealType)가 48일간 502를 16,861건 반환했다고 기록돼
//      있다 — 업스트림(MOLIT) 일시 장애를 프록시가 재시도 없이 그대로 넘겨서 생기는
//      상시적인 간헐적 실패다. 이 세션에서도 재시도(백오프 포함)까지 붙여 여러 차례
//      확인했지만 계속 실패해서, 완전히 별도 경로(정부 사이트 직접)를 만들었다.
//
// 지원 분류: apartment(아파트, 경로 1·2 다 됨) · villa(연립다세대, 경로 1만) ·
// commercial(상업업무용, 경로 1만). land·car는 실거래가 신고 체계가 다르다.
import fs from 'node:fs';
import { loadCase } from '../lib/cases.mjs';
import { todayKST, casePath } from '../lib/paths.mjs';
import { regionParts, matchSigungu, addressKeys, complexMatch } from '../lib/parse.mjs';

const PROXY = 'https://k-skill-proxy.nomadamas.org/v1/real-estate';
const CATEGORY_TO_ASSET = { apartment: 'apartment', villa: 'villa', commercial: 'commercial' };

const [id, ...rest] = process.argv.slice(2);
if (!id) { console.error('사용법: fetch-market.mjs <id> [--months N]'); process.exit(2); }
const monthsArg = rest.find(a => a.startsWith('--months='))?.slice('--months='.length)
  ?? (rest.includes('--months') ? rest[rest.indexOf('--months') + 1] : null);
const months = Number(monthsArg ?? 3);
const write = rest.includes('--write');
// --until <YYYY-MM-DD>: 이 날짜까지의 거래만(이미 공개된 글에 시세를 넣을 때 글 쓴 날 이후 거래가 섞이지 않게)
const until = rest.find(a => a.startsWith('--until='))?.slice('--until='.length) ?? (rest.includes('--until') ? rest[rest.indexOf('--until') + 1] : null);
// --name <단지명 일부>: 실거래 자료의 단지명 표기가 소재지와 많이 다를 때 직접 지정(예: --name 어반브릿지)
const nameArg = rest.find(a => a.startsWith('--name='))?.slice('--name='.length) ?? (rest.includes('--name') ? rest[rest.indexOf('--name') + 1] : null);

let c;
try { c = loadCase(id); } catch (e) { console.error(e.message); process.exit(1); }

const asset = CATEGORY_TO_ASSET[c.case?.category];
if (!asset) {
  console.error(`분류 "${c.case?.category}"는 이 실거래가 조회 대상이 아니다(apartment/villa/commercial만 지원 — land·car는 실거래가 신고 체계가 다르다).`);
  process.exit(1);
}

const region = c.case?.region ?? '';
// 구가 있는 시는 "수원시 권선구"처럼 시+구로 조회한다 — "수원시"만으로는 법정동코드·MOLIT 시군구가 하나로 정해지지 않는다
const parts = regionParts(region);
const sigungu = parts.sigungu;
if (!sigungu) { console.error(`case.region에서 시군구를 못 뽑음: "${region}"`); process.exit(1); }
const buildingHint = region.replace(/\s*외\s*\d+\s*건\s*$/, '');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── 경로 1: k-skill-proxy ──────────────────────────────────────────────
// FETCH_MARKET_CACHE=<폴더>: 같은 URL(지역코드·월) 응답을 그날 하루 파일로 재사용 — 여러 사건을 한 번에 돌릴 때
// 같은 구·월을 반복 조회하지 않게 한다. 지정하지 않으면 캐시 없이 매번 조회한다.
const CACHE_DIR = process.env.FETCH_MARKET_CACHE;
async function getJSON(url, opts) {
  if (!CACHE_DIR) return getJSONRaw(url, opts);
  const { createHash } = await import('node:crypto');
  const f = `${CACHE_DIR}/${todayKST()}-${createHash('sha1').update(url).digest('hex')}.json`;
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const data = await getJSONRaw(url, opts);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(f, JSON.stringify(data));
  return data;
}
async function getJSONRaw(url, { attempts = 3, baseDelayMs = 1500 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(baseDelayMs * i + Math.random() * 500);
    let res, text;
    try { res = await fetch(url); text = await res.text(); } catch (e) { lastErr = new Error(`네트워크 오류 — ${e.message}`); continue; }
    if (res.ok) { try { return JSON.parse(text); } catch { throw new Error(`JSON 파싱 실패 — 응답: ${text.slice(0, 200)}`); } }
    lastErr = new Error(`HTTP ${res.status} — ${text.slice(0, 150).replace(/\s+/g, ' ')}`);
    if (res.status < 500) throw lastErr;
  }
  throw lastErr;
}

function pick(r, ...keys) { for (const k of keys) if (r[k] != null) return r[k]; return undefined; }
function parsePrice(v) {
  if (v == null) return null;
  const n = Number(String(v).replace(/[,\s]/g, ''));
  if (Number.isNaN(n)) return null;
  return n < 100000 ? n * 10000 : n; // 만원 단위면 원 단위로 환산
}
const thisMonth = todayKST().slice(0, 7).replace('-', '');
function monthsBack(ym, n) {
  const y = Number(ym.slice(0, 4)); const m = Number(ym.slice(4, 6));
  const d = new Date(Date.UTC(y, m - 1 - n, 1));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function tryProxy(lawdCd) {
  const out = [];
  let anyOk = false;
  for (let i = 0; i < months; i++) {
    const ym = monthsBack(thisMonth, i);
    try {
      // num_of_rows를 안 주면 프록시가 월 100건에서 잘라 거래가 많은 구에서 같은 단지 거래가 빠진다
      const data = await getJSON(`${PROXY}/${asset}/trade?lawd_cd=${lawdCd}&deal_ymd=${ym}&num_of_rows=1000`);
      anyOk = true;
      const rows = data.results ?? data.items ?? data.data ?? (Array.isArray(data) ? data : []);
      if (data.total_count != null && rows.length < Number(data.filtered_count ?? data.total_count)) console.error(`  [프록시] ${ym}: ${data.filtered_count ?? data.total_count}건 중 ${rows.length}건만 받음(잘림)`);
      // 직거래는 증여성 저가 등 시세 왜곡 가능성이 커서 MOLIT 직접 경로와 똑같이 뺀다
      const direct = rows.filter(r => pick(r, 'deal_type', 'dealingGbn') === '직거래').length;
      console.log(`  [프록시] ${ym}: ${rows.length - direct}건${direct ? `(직거래 ${direct}건 제외)` : ''}`);
      for (const r of rows) {
        if (pick(r, 'deal_type', 'dealingGbn') === '직거래') continue;
        // 프록시 응답 칸 이름: 2026년 하반기부터 name·district·area_m2·price_10k·deal_date(만원 단위). 예전 MOLIT 원본 이름도 계속 읽는다
        const tenK = pick(r, 'price_10k');
        out.push({
          name: pick(r, 'name', 'aptNm', 'aptName', 'mhouseNm', 'buildingName', 'offiNm'),
          dong: pick(r, 'district', 'umdNm', 'dong'),
          jibun: pick(r, 'jibun'),
          road: pick(r, 'roadNm') && pick(r, 'roadNmBonbun') ? `${pick(r, 'roadNm')} ${Number(pick(r, 'roadNmBonbun'))}${Number(pick(r, 'roadNmBubun')) ? `-${Number(pick(r, 'roadNmBubun'))}` : ''}` : undefined,
          date: pick(r, 'deal_date') ?? (pick(r, 'dealYear') && pick(r, 'dealMonth') ? `${pick(r, 'dealYear')}-${String(pick(r, 'dealMonth')).padStart(2, '0')}-${String(pick(r, 'dealDay') ?? 1).padStart(2, '0')}` : ym.replace(/(\d{4})(\d{2})/, '$1-$2')),
          price: tenK != null ? Number(String(tenK).replace(/[,\s]/g, '')) * 10000 : parsePrice(pick(r, 'dealAmount', 'dealAmt', 'price')),
          area: pick(r, 'area_m2', 'excluUseAr', 'area', 'exclusiveArea'),
          floor: pick(r, 'floor'),
        });
      }
    } catch (e) {
      console.error(`  [프록시] ${ym} 실패: ${e.message}`);
    }
  }
  return anyOk ? out : null;
}

// ── 경로 2: 국토교통부 실거래가공개시스템 직접 다운로드(아파트만) ─────────────
async function tryMolitDirect() {
  if (asset !== 'apartment') return null;
  console.log('  [MOLIT 직접] Playwright로 rt.molit.go.kr "자료제공" 페이지에서 엑셀 내려받는 중...');
  const { chromium } = await import('playwright');
  const XLSX = (await import('xlsx')).default;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' });
    await page.goto('https://rt.molit.go.kr/pt/xls/xls.do?mobileAt=', { waitUntil: 'networkidle', timeout: 25000 });
    await page.waitForTimeout(800);
    const sidoName = parts.sido;
    await page.selectOption('#srhSidoCd', { label: sidoName });
    await page.waitForTimeout(800);
    const sggOptions = await page.$$eval('#srhSggCd option', els => els.map(e => ({ value: e.value, text: e.textContent.trim() })));
    // 구가 있는 시가 드롭다운에 시 단위로만 있으면 시 전체를 받아 아래 단지·지번 매칭으로 거른다
    const match = matchSigungu(sggOptions, parts) ?? (parts.city ? sggOptions.find(o => o.text.replace(/\s/g, '') === parts.city) : null);
    if (!match) { console.error(`  [MOLIT 직접] 시군구 "${sigungu}"를 드롭다운에서 못 찾음 (보기: ${sggOptions.map(o => o.text).filter(Boolean).join(', ').slice(0, 300)})`); return null; }
    await page.selectOption('#srhSggCd', match.value);
    await page.waitForTimeout(800);
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }).catch(() => null),
      page.evaluate(() => window.fnExcelDown && window.fnExcelDown()),
    ]);
    if (!download) { console.error('  [MOLIT 직접] 다운로드 실패(버튼이 없거나 페이지 구조가 바뀌었을 수 있음)'); return null; }
    const buf = fs.readFileSync(await download.path());
    const wb = XLSX.read(buf, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
    const headerIdx = rows.findIndex(r => r[0] === 'NO');
    if (headerIdx < 0) { console.error('  [MOLIT 직접] 예상한 표 헤더(NO로 시작)를 못 찾음 — 사이트 형식이 바뀌었을 수 있음'); return null; }
    const header = rows[headerIdx];
    const col = name => header.indexOf(name);
    const iDong = col('시군구'), iJibun = col('번지'), iName = col('단지명'), iArea = col('전용면적(㎡)'),
      iYm = col('계약년월'), iDay = col('계약일'), iPrice = col('거래금액(만원)'), iFloor = col('층'), iCancel = col('해제사유발생일'),
      iDealType = col('거래유형'), iRoad = col('도로명');
    const notCancelled = rows.slice(headerIdx + 1).filter(r => r[0] != null && r[iCancel] === '-'); // 해제(취소)된 거래는 뺀다
    const direct = iDealType >= 0 ? notCancelled.filter(r => r[iDealType] === '직거래') : [];
    const data = iDealType >= 0 ? notCancelled.filter(r => r[iDealType] !== '직거래') : notCancelled; // 직거래는 시세 왜곡(증여성 저가 등) 가능성이 커서 뺀다
    console.log(`  [MOLIT 직접] ${data.length}건(해제된 거래·직거래 ${direct.length}건 제외, ${sidoName} ${sigungu} 최근 1년)`);
    return data.map(r => ({
      name: r[iName],
      dong: r[iDong],
      jibun: r[iJibun],
      road: iRoad >= 0 ? r[iRoad] : undefined,
      date: `${String(r[iYm]).slice(0, 4)}-${String(r[iYm]).slice(4, 6)}-${String(r[iDay]).padStart(2, '0')}`,
      price: Number(String(r[iPrice]).replace(/,/g, '')) * 10000,
      area: Number(r[iArea]),
      floor: r[iFloor],
    }));
  } finally {
    await browser.close();
  }
}

// ── 실행 ─────────────────────────────────────────────────────────────
console.log(`시군구 "${sigungu}"로 지역코드 조회 중...`);
let lawdCd = null;
// 시+구는 검색어로 안 잡힐 수 있어 구 이름만으로 한 번 더 찾는다
for (const q of [sigungu, parts.gu].filter(Boolean)) {
  try {
    const regionData = await getJSON(`${PROXY}/region-code?q=${encodeURIComponent(q)}`);
    // 첫 결과를 그냥 쓰면 "강서구"(서울·부산)·"수원시"(구 4개)에서 엉뚱한 곳을 고를 수 있어 소재지와 맞춰 고른다.
    // 구 없는 시군구는 예전처럼 맞는 게 없으면 첫 결과를 쓴다
    const results = regionData.results ?? [];
    const hit = matchSigungu(results, parts, r => r.name) ?? (parts.gu ? null : results[0]);
    lawdCd = hit?.lawd_cd;
    if (lawdCd) { console.log(`지역코드: ${lawdCd} (${hit.name})`); break; }
    console.error(`지역코드 검색 "${q}" 결과에서 "${sigungu}"를 고르지 못함: ${results.map(r => r.name).join(', ') || '(없음)'}`);
  } catch (e) {
    console.error(`지역코드 조회 실패(프록시 문제일 수 있음, 계속 진행): ${e.message}`);
    break;
  }
}

let trades = lawdCd ? await tryProxy(lawdCd) : null;
let source = 'k-skill-proxy';
if (!trades) {
  console.log('프록시 경로 실패 — MOLIT 직접 다운로드로 전환');
  trades = await tryMolitDirect();
  source = 'rt.molit.go.kr 직접 다운로드';
}

if (!trades) {
  console.error(`\n${asset === 'apartment' ? '두 경로 다' : '프록시 경로가'} 실패했다.${asset !== 'apartment' ? ` villa·commercial은 현재 k-skill-proxy만 지원하는데 그게 안 됨(NomaDamas/k-skill#569 — 알려진 간헐적 502).` : ''} 사람이 https://rt.molit.go.kr 에서 직접 확인해서 market.trades에 넣어라.`);
  process.exit(1);
}

// 단지명 표기가 실거래 자료와 다를 수 있어(예: "이편한세상" vs "e편한세상") 법정동+지번이 같으면 같은 단지로 본다
// 도로명 주소(예: "고산로6번길 45, … (고색동,대원아파트)")는 지번이 없어 도로명+건물번호, 같은 법정동의 단지명으로도 맞춘다
const keys = addressKeys(region);
const sameLot = t => complexMatch(t, keys) === 'exact';
// 단지명이 차수만 다른 거래("동성아파트" ↔ "동성3"). 같은 단지로 보이는 거래가 하나도 없을 때만 쓴다
const sameSeries = t => complexMatch(t, keys) === 'series';
const nameHit = t => nameArg && t.name && String(t.name).replace(/\s/g, '').includes(nameArg.replace(/\s/g, ''));
// 단지명이 소재지 문자열에 들어 있으면 같은 단지로 보되, "관악"·"송파"처럼 시군구·동 이름과 겹치는 짧은 단지명은 빼야
// 주소의 구 이름에 걸려 엉뚱한 단지가 섞이지 않는다
const placeTokens = region.split(/\s+/).slice(0, 3).map(w => w.replace(/(특별시|광역시|특별자치시|특별자치도|도|시|군|구|동|읍|면|가)$/, ''));
const nameInRegion = t => {
  const n = String(t.name ?? '').replace(/\s/g, '');
  return n.length >= 3 && !placeTokens.includes(n) && buildingHint.replace(/\s/g, '').includes(n);
};
let parsed = trades.map(t => ({ ...t, looksLikeSameBuilding: Boolean(nameHit(t) || (!nameArg && nameInRegion(t)) || (!nameArg && sameLot(t))) }));
const seriesOnly = !nameArg && !parsed.some(p => p.looksLikeSameBuilding);
if (seriesOnly) parsed = parsed.map(t => ({ ...t, looksLikeSameBuilding: sameSeries(t) }));
if (seriesOnly && parsed.some(p => p.looksLikeSameBuilding)) console.log('\n같은 단지명 거래가 없어 차수·단지 번호만 다른 같은 동 거래("동성3" 등)를 씁니다 — 다른 차수 단지일 수 있으니 확인하세요.');

// 가격/면적(원/㎡)이 같은 단지 내 중앙값의 60% 미만인 거래는 증여성 저가 매매 등으로 보고 뺀다.
// 단지 전체(예: 관악구 전체)를 기준으로 중앙값을 내면 단지·평형이 섞여 의미가 없어지므로
// 반드시 "같은 단지로 보이는" 그룹 안에서만 비교한다. 표본이 너무 적으면 중앙값이 의미 없어 거르지 않는다.
function dropLowOutliersWithinGroup(list) {
  const withUnit = list.filter(t => t.price && t.area).map(t => ({ ...t, unitPrice: t.price / t.area }));
  if (withUnit.length < 5) return { kept: list, dropped: [] };
  const sorted = [...withUnit].map(t => t.unitPrice).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const threshold = median * 0.6;
  const dropped = list.filter(t => t.price && t.area && t.price / t.area < threshold);
  const kept = list.filter(t => !(t.price && t.area && t.price / t.area < threshold));
  return { kept, dropped };
}
const { kept: sameBuilding, dropped: lowOutliers } = dropLowOutliersWithinGroup(parsed.filter(p => p.looksLikeSameBuilding));
if (lowOutliers.length) {
  console.log(`\n같은 단지 내 시세 대비 지나치게 낮은 거래 ${lowOutliers.length}건 제외(같은 단지 원/㎡ 중앙값의 60% 미만 — 증여성 저가 거래 등으로 추정):`);
  for (const p of lowOutliers) console.log(`  ${p.date} | ${p.name ?? '?'} ${p.area ?? '?'}㎡ | ${p.price ? p.price.toLocaleString('ko-KR') + '원' : '?'}`);
}
// 참고 목록은 소재지 법정동 안의 거래만(시군구 전체가 섞이지 않게)
const others = parsed.filter(p => !p.looksLikeSameBuilding && (!keys.dong || String(p.dong ?? '').includes(keys.dong)));

console.log(`\n총 ${parsed.length}건 조회됨(${source}). 물건 소재지: "${region}"`);
console.log(`같은 단지 판단 기준: 법정동 ${keys.dong ?? '-'} · 지번 ${keys.lot ?? '-'} · 도로명 ${keys.road ?? '-'} · 단지명 ${keys.building ?? '-'}\n`);
if (sameBuilding.length) {
  console.log('■ 같은 단지/건물명으로 보이는 거래(우선 검토):');
  for (const p of sameBuilding) console.log(`  ${p.date} | ${p.name ?? '?'} ${p.area ?? '?'}㎡ ${p.floor ?? '?'}층 | ${p.price ? p.price.toLocaleString('ko-KR') + '원' : '가격 파싱 실패'}`);
} else {
  console.log('■ 같은 단지/건물명으로 보이는 거래: 없음(건물명이 case.region과 안 겹침 — 아래 전체 목록에서 직접 확인)');
}
if (others.length) {
  console.log(`\n■ 같은 법정동의 다른 거래(참고, ${others.length}건 중 최대 10건):`);
  for (const p of others.slice(0, 10)) console.log(`  ${p.date} | ${p.name ?? '?'} ${p.area ?? '?'}㎡ ${p.floor ?? '?'}층 | ${p.price ? p.price.toLocaleString('ko-KR') + '원' : '가격 파싱 실패'}`);
}

console.log(`\n사람이 확인 후, 비교 가능한 사례만 골라 data/cases/${id}.json의 market.trades[]에 { "date", "price", "area_m2", "floor" } 형태로 직접 넣어라. market.source_url은 "${source === 'k-skill-proxy' ? `${PROXY}/${asset}/trade` : 'https://rt.molit.go.kr/pt/xls/xls.do'}", market.checked_at은 오늘 날짜로.`);

if (write) {
  const area = c.case?.area_m2;
  if (area == null) { console.log('\n--write: case.area_m2가 없어 비교할 면적을 고를 수 없다 — 쓰지 않음'); process.exit(0); }
  let sameSize = sameBuilding.filter(t => t.price && t.area && Math.abs(t.area - area) / area <= 0.05 && (!until || String(t.date) <= until))
    .sort((x, y) => String(y.date).localeCompare(String(x.date)));
  // 한 지번에 차수가 다른 단지가 같이 있으면("삼익" 59.4㎡ ↔ "삼익3" 59.34㎡) ±5% 안에 둘 다 들어온다.
  // 실거래 단지명이 둘 이상이면 한 단지명만 남긴다
  const names = new Set(sameSize.map(t => t.name ?? ''));
  // 소재지 지번과 같은 지번의 거래가 있으면 그 단지명, 없으면 면적이 가장 가까운 거래의 단지명.
  // 가장 가까운 면적이 여러 단지명에 똑같이 있으면(1차·2차가 같은 평면) 어느 단지인지 알 수 없어 그대로 둔다
  const lotHit = names.size > 1 && keys.lot && sameSize.find(t => t.jibun != null && String(t.jibun).trim() === keys.lot);
  const minGap = Math.min(...sameSize.map(t => Math.abs(t.area - area)));
  const tied = new Set(sameSize.filter(t => Math.abs(t.area - area) === minGap).map(t => t.name ?? '')).size > 1;
  if (names.size > 1 && tied && !lotHit) console.log(`\n--write: 단지명이 여럿(${[...names].join(', ')})이고 같은 면적이 양쪽에 있어 모두 씀 — 다른 차수 단지일 수 있음`);
  if (names.size > 1 && (lotHit || !tied)) {
    const closest = lotHit || sameSize.reduce((a, t) => (Math.abs(t.area - area) < Math.abs(a.area - area) ? t : a));
    const dropped = sameSize.filter(t => (t.name ?? '') !== (closest.name ?? ''));
    sameSize = sameSize.filter(t => (t.name ?? '') === (closest.name ?? ''));
    console.log(`\n--write: 단지명이 여럿(${[...names].join(', ')}) — ${lotHit ? '지번이 같은' : '면적이 가장 가까운'} "${closest.name}"만 쓰고 ${dropped.length}건 제외`);
  }
  // 오래 조회해도(--months 36) 평균이 옛 시세로 끌리지 않게: 최근 1년 거래가 있으면 그것만, 없으면 가장 최근 3건만
  const ref = until ?? todayKST();
  const yearAgo = `${Number(ref.slice(0, 4)) - 1}${ref.slice(4)}`;
  const recent = sameSize.filter(t => String(t.date) >= yearAgo);
  const picked = recent.length ? recent : sameSize.slice(0, 3);
  if (!picked.length) { console.log(`\n--write: 같은 단지에서 전용 ${area}㎡ ±5% 거래가 없음 — 쓰지 않음`); process.exit(0); }
  const p = casePath(id);
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  const others = (data.market?.trades ?? []).filter(t => (t.source ?? 'molit') !== 'molit');
  const rows = picked.map(t => ({ source: 'molit', date: t.date, price: t.price, area_m2: Number(t.area), floor: t.floor != null ? Number(t.floor) : null }));
  data.market = { ...(data.market ?? {}), trades: [...others, ...rows], checked_at: until ?? todayKST(), source_url: source === 'k-skill-proxy' ? `${PROXY}/${asset}/trade` : 'https://rt.molit.go.kr/pt/xls/xls.do' };
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
  console.log(`\n--write: 같은 단지 전용 ${area}㎡ ±5% 거래 ${rows.length}건을 market.trades에 넣음 — 다음: node tools/analysis/compute.mjs ${id}`);
}
