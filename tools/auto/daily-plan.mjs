#!/usr/bin/env node
// 하루 1회 클라우드 예약 작업("경매 노트 매일 분석 글 공개")이 오늘 무엇을 할지 정한다.
// 대상은 **서울·경기 아파트 + 권리관계가 깔끔 + 같은 단지·같은 평형 실거래가 최근 3년 안에 1건 이상**인 사건만이다
// (2026-11-20 서울 아파트·권리 깔끔, 2026-11-22 경기 추가·실거래 조건 추가 — 글 맨 위에 예상 손익을 근거 있게 내기 위해).
// 실거래는 --check가 없을 때 직접 조회해 넣는다(fetch-market.mjs <id> --months 36 --write → compute.mjs).
// 예약 작업이 사건 데이터·스캔 출력·스킬 문서를 통째로 읽지 않도록, 판단에 필요한 것만
// 몇 줄로 출력한다(토큰 절약). 사건을 등록하거나 파일을 바꾸지는 않는다.
//
//   node tools/auto/daily-plan.mjs [--skip id1,id2]   오늘 할 일 한 줄
//   node tools/auto/daily-plan.mjs --all              조건에 맞는 것 전부(WRITE·REGISTER 줄을 모두 출력, 마지막 줄 DONE)
//   node tools/auto/daily-plan.mjs --budget <5시간>,<7일> <이번 실행에서 쓴 편수>
//       사용량(0~1, 세션의 rate_limit_event utilization)과 data/auto-limits.json을 비교해 CONTINUE / STOP <이유>
//   node tools/auto/daily-plan.mjs --log <시작|끝> <5시간>,<7일> [사건ID ...]
//       logs/auto/<날짜>.json에 실행별 사용량과 쓴 글을 남긴다(사용량 추적용, 배포와 무관)
//   node tools/auto/daily-plan.mjs --check <사건ID>    등록·compute 뒤 "깔끔한가" 판정(CLEAN / NOT_CLEAN <이유>)
//     --skip  이미 열린 PR이 다루는 사건 ID(쉼표). 예약 작업이 GitHub에서 열린 PR을 보고 넘긴다.
//
// 첫 줄이 결론:
//   WRITE <사건ID> <매각기일>                         이미 등록·계산됐고 깔끔한데 글만 없는 사건 — 바로 analyze-case
//   REGISTER court <법원코드> <사건번호> <매각기일>    법원경매 새 후보 — fetch-court.mjs … → compute → --check
//   REGISTER onbid <물건관리번호> <개찰일>            온비드 새 후보 — fetch-onbid.mjs → compute → --check
//   STOP <이유>                                      오늘은 쓸 글이 없다 — 그대로 끝낸다
// 둘째 줄부터는 참고(대안 후보 등). REGISTER 후보가 --check에서 NOT_CLEAN이면 --skip에 그 사건을 더해 다시 돌린다.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listCaseIds, loadCase, caseStage, isComputedFresh } from '../lib/cases.mjs';
import { todayKST } from '../lib/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const get = flag => args.find(a => a.startsWith(`--${flag}=`))?.slice(flag.length + 3)
  ?? (args.includes(`--${flag}`) ? args[args.indexOf(`--${flag}`) + 1] : null);
const out = (head, notes = []) => { console.log(head); for (const n of notes) console.log(`  ${n}`); process.exit(0); };

const today = todayKST();
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const isWeekday = d => { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); return w >= 1 && w <= 5; };

const SEOUL_COURTS = ['B000210', 'B000211', 'B000212', 'B000213', 'B000215']; // 서울중앙·동부·남부·북부·서부
// 경기 관할: 의정부·고양·남양주·부천(인천지법 소속, 부천·김포 관할)·수원·성남·여주·평택·안산·안양
const GYEONGGI_COURTS = ['B000214', 'B214807', 'B214804', 'B000241', 'B000250', 'B000251', 'B000252', 'B000253', 'B250826', 'B000254'];
const COURTS = [...SEOUL_COURTS, ...GYEONGGI_COURTS];
const MARKET_YEARS = 3; // 실거래 조건: 같은 단지·같은 평형 거래가 이 기간 안에 1건 이상
const MIN_LEAD_WRITE = 2;  // 이미 등록된 사건: 오늘 PR → 내일 머지라 모레 이후 매각만
const MIN_LEAD_NEW = 4;    // 새 사건: 등록·작성·다음 날 머지까지 여유
const WINDOW_DAYS = 14;
const MIN_PRICE = 100_000_000; // 서울·경기 아파트 최저가 1억 미만은 지분·특수물건일 가능성이 커서 뺀다
// 공고 비고에 이런 말이 있으면 권리관계가 깔끔하지 않다고 보고 후보에서 뺀다.
const RISKY = /유치권|법정지상권|대항력|선순위|임차권|전세권|지분|위반건축|대지권\s*(미등기|없음)|토지별도등기|가처분|가등기|인수|특별매각조건|재매각|농지취득|분묘|맹지|제시외|소유권을?\s*상실|현금청산|정비사업|재건축|재개발/;

// ---- 깔끔한가: 계산 결과 기준 ----
function cleanReason(c) {
  if (c.case?.category !== 'apartment') return `분류가 아파트가 아님(${c.case?.category})`;
  if (!/^(서울|경기)/.test(c.case?.region ?? '')) return '서울·경기 소재가 아님';
  if (!isComputedFresh(c)) return 'compute.mjs 결과가 없거나 최신이 아님';
  const k = c.computed;
  if (k.ownership_risk) return '소유권 위험(선순위 가처분·가등기 등)';
  // 등록 때 공고 비고는 source.note에만 남는다 — 위험 문구가 있으면 special이 비어 있어도 뺀다
  const remark = /공고 비고: "([\s\S]*)"/.exec(c.source?.note ?? '')?.[1];
  if (remark && RISKY.test(remark)) return `공고 비고에 주의 문구(${remark.match(RISKY)[0]})`;
  if ((c.special ?? []).length) return `특수 사항 ${c.special.length}건(${c.special.map(s => s.kind).join(', ')})`;
  if ((c.tenants ?? []).length) return `임차인·점유자 ${c.tenants.length}명 — 보증금·대항력을 공개 자료로 다 알 수 없음`;
  if (k.assumed_total_max == null) return "인수 예상액 미상(보증금·금액 정보 없음)";
  if (k.assumed_total_max > 0) return `인수 예상액 최대 ${k.assumed_total_max.toLocaleString("ko-KR")}원`;
  if ((k.rights ?? []).some(r => r.effect !== '소멸')) return '소멸하지 않는 권리 있음';
  const stars = Object.fromEntries((k.score?.items ?? []).map(i => [i.key, i.stars]));
  if (stars.tenant_risk != null && stars.tenant_risk < 5) return '대항력 임차인 인수 부담 가능';
  const since = addDays(today, -365 * MARKET_YEARS);
  const trades = (c.market?.trades ?? []).filter(t => (t.source ?? 'molit') === 'molit' && t.price && String(t.date ?? '') >= since);
  if (!trades.length) return `같은 단지·같은 평형 실거래가 최근 ${MARKET_YEARS}년 안에 없음`;
  return null;
}

// ---- 사용량 제한 ----
const parseUsage = s => { const [h, w] = String(s ?? '').split(',').map(Number); return { h, w }; };
if (args.includes('--budget')) {
  const lim = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'auto-limits.json'), 'utf8'));
  const i = args.indexOf('--budget');
  const { h, w } = parseUsage(args[i + 1]);
  const written = Number(args[i + 2] ?? 0);
  if (written >= lim.max_articles_per_run) out(`STOP 이번 실행 상한 ${lim.max_articles_per_run}편에 도달`);
  if (!(h >= 0) || !(w >= 0)) out('STOP 사용량을 읽지 못함 — 안전하게 멈춘다');
  if (h >= lim.stop_if_five_hour_at) out(`STOP 5시간 사용량 ${Math.round(h * 100)}% ≥ ${Math.round(lim.stop_if_five_hour_at * 100)}%`);
  if (w >= lim.stop_if_seven_day_at) out(`STOP 7일 사용량 ${Math.round(w * 100)}% ≥ ${Math.round(lim.stop_if_seven_day_at * 100)}%`);
  out(`CONTINUE 5시간 ${Math.round(h * 100)}%, 7일 ${Math.round(w * 100)}%, 이번 실행 ${written}편`);
}
if (args.includes('--log')) {
  const i = args.indexOf('--log');
  const phase = args[i + 1];
  const { h, w } = parseUsage(args[i + 2]);
  const ids = args.slice(i + 3).filter(a => !a.startsWith('--'));
  const dir = path.join(ROOT, 'logs', 'auto');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${todayKST()}.json`);
  const log = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { date: todayKST(), runs: [] };
  if (phase === '시작' || !log.runs.length) log.runs.push({ started_at: new Date().toISOString(), start: { five_hour: h, seven_day: w } });
  if (phase === '끝') {
    const r = log.runs[log.runs.length - 1];
    Object.assign(r, { finished_at: new Date().toISOString(), end: { five_hour: h, seven_day: w }, articles: ids });
    r.used = { five_hour: +(h - r.start.five_hour).toFixed(3), seven_day: +(w - r.start.seven_day).toFixed(3) };
    if (ids.length) r.per_article = { five_hour: +(r.used.five_hour / ids.length).toFixed(3), seven_day: +(r.used.seven_day / ids.length).toFixed(3) };
  }
  fs.writeFileSync(file, JSON.stringify(log, null, 2) + '\n');
  const r = log.runs[log.runs.length - 1];
  out(phase === '끝' ? `LOGGED 글 ${ids.length}편, 사용 5시간 +${Math.round((r.used?.five_hour ?? 0) * 100)}%p, 7일 +${Math.round((r.used?.seven_day ?? 0) * 100)}%p` : 'LOGGED 시작');
}

const checkId = get('check');
if (checkId) {
  let why = cleanReason(loadCase(checkId));
  // 실거래 조건만 걸리면 여기서 시세를 조회해 넣고(fetch-market --months 36 --write → compute) 다시 판정한다.
  // 예약 작업 지시문이 이 단계를 따로 부르지 않아도 되게 --check 안에서 한다.
  // 조회 자체가 실패하면 NOT_CLEAN(영구 제외)이 아니라 INVALID — 예약 작업은 INVALID를 커밋하지 않고 지워 다음 날 다시 본다.
  if (why?.startsWith('같은 단지·같은 평형 실거래가')) {
    const tools = path.join(ROOT, 'tools', 'analysis');
    const env = { ...process.env, FETCH_MARKET_CACHE: process.env.FETCH_MARKET_CACHE ?? path.join(ROOT, '.cache', 'market') };
    const fm = spawnSync('node', [path.join(tools, 'fetch-market.mjs'), checkId, '--months', '36', '--write'], { encoding: 'utf8', env, timeout: 8 * 60_000 });
    if (fm.status !== 0) out(`INVALID 실거래 조회 실패 — 다음 실행에서 다시 본다: ${((fm.stderr ?? '').trim().split('\n').pop() ?? '').slice(0, 120)}`);
    spawnSync('node', [path.join(tools, 'compute.mjs'), checkId], { encoding: 'utf8', timeout: 2 * 60_000 });
    why = cleanReason(loadCase(checkId));
  }
  out(why ? `NOT_CLEAN ${why}` : 'CLEAN');
}

const ALL = args.includes('--all');
const LIMIT = ALL ? 40 : 3;
const allLines = [];
const skip = new Set((get('skip') ?? '').split(',').map(s => s.trim()).filter(Boolean));
const registered = listCaseIds().map(loadCase);

// 1) 이미 등록·계산됐고 깔끔한데 글이 없는 사건(가장 싸다 — 스캔·조회가 필요 없다)
const pending = registered
  .filter(c => !skip.has(c.id) && caseStage(c, today) === '글 작성 대기' && c.sale.sale_date >= addDays(today, MIN_LEAD_WRITE) && !cleanReason(c))
  .sort((a, b) => a.sale.sale_date.localeCompare(b.sale.sale_date));
if (ALL) for (const c of pending) allLines.push(`WRITE ${c.id} ${c.sale.sale_date}`);
else if (pending.length) out(`WRITE ${pending[0].id} ${pending[0].sale.sale_date}`, pending.slice(1, 4).map(c => `다른 대기 사건: ${c.id} ${c.sale.sale_date}`));

// 매번 새 세션이라 의존성이 없을 수 있다 — 조용히 설치
if (!fs.existsSync(path.join(ROOT, 'node_modules', 'court-auction-notice-search'))) {
  spawnSync('npm', ['ci', '--no-audit', '--no-fund', '--silent'], { cwd: ROOT, stdio: 'ignore', timeout: 5 * 60_000 });
}

const from = addDays(today, MIN_LEAD_NEW);
const to = addDays(today, WINDOW_DAYS);
const registeredNumbers = new Set(registered.map(c => c.case?.number).filter(Boolean));
const buildingKey = a => { const s = (typeof a === 'string' ? a : JSON.stringify(a ?? '')).replace(/\s+/g, ' '); const m = /^(.*?)(\s제?\d+동)?\s*제?\d+층/.exec(s); return m ? m[1].trim() : null; };
const registeredBuildings = new Set(registered.filter(c => c.sale?.sale_date >= today).map(c => buildingKey(c.case?.region)).filter(Boolean));
const notes = [];

// 2) 법원경매: 서울 5개·경기 10개 법원, 매각공고 목록(월 단위) → 기간 안 공고 상세 → 아파트·비고 깨끗·미등록
const { searchSaleNotices, getSaleNoticeDetail, CourtAuctionHttpClient } = await import('court-auction-notice-search');
const months = [...new Set([from.slice(0, 7), to.slice(0, 7)])];
const dayNo = Math.floor(Date.parse(`${today}T00:00:00Z`) / 86_400_000);
// 법원 전환마다 1분을 쉬어서 15곳을 다 돌면 예약 작업의 명령 제한(10분)을 넘는다 — 하루 6곳씩 돌아가며 본다
// (15곳이 2~3일에 한 번씩 돌고, 조회 기간이 14일이라 빠지는 공고는 없다)
const COURTS_PER_RUN = 6;
const courts = COURTS.map((_, i) => COURTS[(dayNo * COURTS_PER_RUN + i) % COURTS.length]).slice(0, COURTS_PER_RUN); // 날마다 다음 6곳
const found = [];
let blocked = false;
for (const [ci, code] of courts.entries()) {
  if (blocked || found.length >= LIMIT) break;
  if (ci > 0) await new Promise(r => setTimeout(r, 60_000)); // 법원 전환 1분 — 차단 예방(scan-court.mjs와 같은 기준)
  const client = new CourtAuctionHttpClient({});
  try {
    const notices = [];
    for (const m of months) notices.push(...(await searchSaleNotices({ date: m, courtCode: code, bidType: 'date', client })).items);
    const targets = notices.filter(n => n.saleDate >= from && n.saleDate <= to && isWeekday(n.saleDate)).sort((a, b) => a.saleDate.localeCompare(b.saleDate));
    let hits = 0;
    for (const n of targets) {
      const detail = await getSaleNoticeDetail(n, { client });
      for (const it of detail.items) {
        const caseNumber = String(it.caseNumber ?? '').split(/\s+/)[0]; // "2025타경13101 2026타경11233 (중복)" → 앞 번호
        if (registeredNumbers.has(caseNumber) || skip.has(caseNumber)) continue;
        if (!/아파트/.test(it.usage ?? '')) continue;
        if (RISKY.test(`${it.usage ?? ''} ${it.remarks ?? ''}`)) continue;
        if ((it.minimumSalePrice ?? 0) < MIN_PRICE) continue;
        if (found.some(f => f.caseNumber === caseNumber)) continue;
        // 같은 건물 호실이 수십 건씩 한꺼번에 나오면(도시형생활주택 등) 한 실행에 건물당 1건만,
        // 그 건물 호실이 이미 등록돼 있으면(앞서 판정함) 건너뛴다.
        const bldg = buildingKey(it.address);
        if (bldg && (registeredBuildings.has(bldg) || found.some(f => f.bldg === bldg))) continue;
        found.push({ code, caseNumber, bldg, date: n.saleDate, min: it.minimumSalePrice, addr: it.address });
        hits++;
      }
      if (found.length >= LIMIT) break;
    }
    if (!hits) notes.push(`법원 ${code}: ${from}~${to} 깔끔한 아파트 후보 없음(공고 ${targets.length}건)`);
  } catch (e) {
    if (e.code === 'BLOCKED') { blocked = true; notes.push(`법원경매정보 차단(${code}) — 오늘은 중단, 자동 재시도 금지`); }
    else if (e.code === 'BUDGET_EXCEEDED') notes.push(`법원 ${code}: 세션 호출 한도 — 남은 공고는 내일`);
    else notes.push(`법원 ${code} 조회 실패: ${String(e.message).slice(0, 120)}`);
  }
}
if (ALL) for (const f of found.sort((a, b) => a.date.localeCompare(b.date))) allLines.push(`REGISTER court ${f.code} ${f.caseNumber} ${f.date}`);
else if (found.length) {
  found.sort((a, b) => a.date.localeCompare(b.date));
  const [f, ...rest] = found;
  const addr = a => (typeof a === 'string' ? a : JSON.stringify(a ?? '')).slice(0, 60);
  out(`REGISTER court ${f.code} ${f.caseNumber} ${f.date}`, [
    `최저가 ${(f.min ?? 0).toLocaleString('ko-KR')}원 | ${addr(f.addr)}`,
    ...rest.map(x => `대안: court ${x.code} ${x.caseNumber} ${x.date}`), ...notes]);
}

// 3) 온비드: 서울·경기 아파트(압류재산 등) — scan-onbid.mjs 출력에서 고른다
const r = spawnSync('node', [path.join(ROOT, 'tools', 'analysis', 'scan-onbid.mjs'), '--days', String(WINDOW_DAYS), '--min-price', String(MIN_PRICE)], { encoding: 'utf8', timeout: 6 * 60_000 });
if (r.status !== 0) notes.push(`온비드 스캔 오류: ${((r.stderr ?? '').split('\n').find(l => /Error|실패/.test(l)) ?? `exit ${r.status}`).trim().slice(0, 120)}`);
const rows = [...(r.stdout ?? '').matchAll(/^(\d{4}-\d+-\d+) \| (\d{4}-\d{2}-\d{2}) \| [^|]+\| ([^|]+)\| (.+)$/gm)]
  .map(m => ({ no: m[1], date: m[2], ctgr: m[3].trim(), name: m[4].trim() }))
  .filter(x => x.date >= from && isWeekday(x.date) && /아파트/.test(x.ctgr) && /서울|경기/.test(x.name) && !RISKY.test(x.name) && !skip.has(x.no));
if (ALL) { for (const x of rows) allLines.push(`REGISTER onbid ${x.no} ${x.date}`); out([...allLines, 'DONE'].join('\n'), notes); }
if (rows.length) out(`REGISTER onbid ${rows[0].no} ${rows[0].date}`, [rows[0].name.slice(0, 80), ...rows.slice(1, 3).map(x => `대안: onbid ${x.no} ${x.date}`), ...notes]);
notes.push(`온비드: ${from}~${to} 서울·경기 아파트 후보 없음`);

out('STOP 오늘 쓸 깔끔한 서울·경기 아파트 후보 없음', notes);
