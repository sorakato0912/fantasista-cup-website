#!/usr/bin/env node
// 管理画面の大会データから、公式HPの大会情報を自動で更新する。30分おきにGitHub上で動く。
// 使い方: node scripts/publish-entry-articles.mjs [--dry-run] [--status 募集前]
//
// 1. 「募集中」になった大会の参加チーム募集記事を作る（個人参加のみの大会は 2. の常設ページで扱う）
// 2. 個人参加の常設ページ（report-data で "individualPage": true の記事）の日程を、受付中の個人参加の大会で更新する
// 3. 大会一覧（tournaments.html）とトップ（index.html）に、募集中の大会をHTMLの文字として書き出す
//    （JavaScriptを実行しない検索エンジンにも読めるように。トップの構造化データもここで作る）
//
// ・ステータスが「募集中」で、まだ記事のない大会ごとに scripts/report-data/entry-XXXXXXXX.json を作り、
//   generate-report.mjs で記事ページ・BLOG一覧・sitemap.xml に反映する（公開にはこのあとデプロイが必要）
// ・記事がすでにあるかどうかは、report-data 内のJSONの "tournamentId" で判定する
// ・--dry-run は書き込まずに内容を表示する。--status は確認用（例: 募集前の大会の記事を試しに作る）
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'scripts', 'report-data');
const dryRun = process.argv.includes('--dry-run');
const statusArg = process.argv.indexOf('--status');
const targetStatus = statusArg === -1 ? '募集中' : process.argv[statusArg + 1];

// 公開用の接続情報は entry-tournaments.js と同じものを使う（二重管理しない）
const ldSource = readFileSync(path.join(ROOT, 'entry-tournaments.js'), 'utf8');
const SUPABASE_URL = ldSource.match(/SUPABASE_URL = "([^"]+)"/)[1];
const SUPABASE_ANON_KEY = ldSource.match(/SUPABASE_ANON_KEY = "([^"]+)"/)[1];

export async function fetchRows(query) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${query}`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
  });
  if (!res.ok) throw new Error(`大会データを取得できません（${res.status}）: ${query}`);
  return res.json();
}

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];
const APPLY_BASE = 'https://entry.fantasista-cup.com/apply/';
const OPEN_STATUSES = '(募集中,開催決定,残りわずか)';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dateTextOf = (date) => {
  const [y, m, d] = date.split('-').map(Number);
  return `${y}年${m}月${d}日（${WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]}）`;
};
const yen = (n) => `${Number(n).toLocaleString('ja-JP')}円`;
const hm = (time) => (time || '').slice(0, 5);

// 「〒639-2101　奈良県葛城市疋田301番～309番1」→ 都道府県・市区町村・それ以降
export function splitAddress(raw) {
  const address = (raw || '').replace(/〒\s*\d{3}-?\d{4}/, '').replace(/[\s　]+/g, '');
  const region = (address.match(/^(東京都|北海道|(?:京都|大阪)府|.{2,3}県)/) || [])[1] || '';
  const rest = address.slice(region.length);
  const locality = (rest.match(/^(.+?郡.+?[町村]|.+?[市区町村])/) || [])[1] || '';
  return { address, region, locality, street: rest.slice(locality.length) };
}

export function buildArticle(t, plans, today) {
  const [y, m, d] = t.event_date.split('-').map(Number);
  const weekday = WEEKDAYS[new Date(`${t.event_date}T00:00:00Z`).getUTCDay()];
  const dateText = `${y}年${m}月${d}日（${weekday}）`;
  const timeText = t.event_end_time ? `${hm(t.event_start_time)}〜${hm(t.event_end_time)}` : `${hm(t.event_start_time)}〜`;
  const { address, region, locality, street } = splitAddress(t.venue_address);
  const place = `${region}${locality}`;
  const basePrice = t.entry_fee_max || t.entry_fee_min;
  const sport = t.sport_category || 'サッカー';
  const sportLabel = sport.endsWith('大会') ? sport : `${sport}大会`;
  const priceItems = plans.length
    ? plans.map((p) => ({ text: `参加費（${p.plan_name}）：1チーム ${yen(p.price)}` }))
    : basePrice ? [{ text: `参加費：1チーム ${yen(basePrice)}` }] : [];

  const applyUrl = `${APPLY_BASE}${t.id}`;
  const blocks = [
    { type: 'p', text: `「${t.name}」の参加チーム募集を開始しました。${dateText}${hm(t.event_start_time)}〜、${place}の${t.venue}で開催します。本気で楽しめる舞台を用意して、みなさんのエントリーをお待ちしています。` },
    { type: 'apply', href: applyUrl, text: 'この大会に申し込む', note: '料金・キャンセル規定は申込ページでご確認ください。' },
    { type: 'h2', text: '大会概要' },
    { type: 'list', items: [
      { text: `日時：${dateText}${timeText}` },
      { text: `会場：${t.venue}（${place}）` },
      { text: `種目：${sport}` },
      ...(t.capacity ? [{ text: `定員：最大${t.capacity}チーム（先着順）` }] : []),
      ...priceItems,
    ] },
    ...(t.announcement_text ? [{ type: 'p', text: t.announcement_text }] : []),
    { type: 'h2', text: '会場・アクセス' },
    { type: 'list', items: [
      { text: `住所：${address}` },
      ...(t.venue_map_url ? [{ html: `地図：<a href="${t.venue_map_url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">Googleマップで見る</a>` }] : []),
    ] },
    { type: 'h2', text: 'Fantasista Cupについて' },
    { type: 'p', text: '「競技の質とエンジョイの精神が融合する、新たなサッカー大会」をコンセプトに、大人が本気で楽しめる舞台を奈良でつくっています。社会人チーム、草サッカーチーム、学生時代の仲間で組んだチームなど、本気で楽しみたいチームのご参加をお待ちしています。' },
    { type: 'h2', text: 'エントリー方法' },
    { type: 'p', text: `エントリーは申込ページからお申し込みください。${t.capacity ? `定員の${t.capacity}チームに達し次第、受付を締め切ります。` : ''}お振込先や集合時間など当日のご案内は、エントリーサイトのメッセージでお送りします。` },
    { type: 'apply', href: applyUrl, text: 'この大会に申し込む' },
    { type: 'cta', label: 'エントリー・お問い合わせ', applyHref: applyUrl, text: 'お問い合わせはこちら', href: 'index.html#contact' },
  ];

  const summary = `${dateText}${hm(t.event_start_time)}〜、${place}の${t.venue}で「${t.name}」を開催。${t.capacity ? `最大${t.capacity}チーム、` : ''}${basePrice ? `参加費${yen(basePrice)}。` : ''}エントリー受付中です。`;
  return {
    tournamentId: t.id,
    volume: t.name,
    slug: `blog-entry-${t.id.slice(0, 8)}`,
    dateISO: today,
    dateDisplay: today.replace(/-/g, '.'),
    pageTitle: `${t.name} 参加チーム募集｜${y}年${m}月${d}日・${place}の${sportLabel}`,
    metaDescription: summary,
    ogImage: 'recruit-cover.jpg',
    ogImageAlt: `${t.name} ${y}年${m}月${d}日 ${place}の${sportLabel} 参加チーム募集`,
    cardExcerpt: summary,
    event: {
      name: t.name,
      startDate: `${t.event_date}T${t.event_start_time || '00:00:00'}+09:00`,
      ...(t.event_end_time ? { endDate: `${t.event_date}T${t.event_end_time}+09:00` } : {}),
      venue: t.venue,
      region,
      locality,
      street,
      sport,
      url: applyUrl,
      offers: plans.length ? plans.map((p) => ({ name: p.plan_name, price: p.price })) : [{ price: basePrice }],
    },
    blocks,
  };
}

async function main() {
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const published = new Set(
    readdirSync(DATA_DIR)
      .filter((f) => f.endsWith('.json') && !f.startsWith('TEMPLATE'))
      .map((f) => JSON.parse(readFileSync(path.join(DATA_DIR, f), 'utf8')).tournamentId)
      .filter(Boolean)
  );
  const tournaments = await fetchRows(
    `tournaments?select=*&status=eq.${encodeURIComponent(targetStatus)}&event_date=gte.${today}&order=event_date.asc`
  );
  // 個人参加のみの大会は、個人参加の常設ページ（syncIndividualPage）に載せる
  const targets = tournaments.filter((t) => !published.has(t.id) && t.event_date && t.venue && t.entry_mode !== 'individual');
  console.log(`「${targetStatus}」の大会 ${tournaments.length}件 / うち記事がまだ無いもの ${targets.length}件`);

  for (const t of targets) {
    const plans = await fetchRows(`tournament_price_plans?select=plan_name,price&tournament_id=eq.${t.id}&order=sort_order.asc`);
    const article = buildArticle(t, plans, today);
    if (dryRun) {
      console.log(`\n[dry-run] ${article.slug}.html\n${JSON.stringify(article, null, 2)}`);
      continue;
    }
    const dataPath = path.join(DATA_DIR, `entry-${t.id.slice(0, 8)}.json`);
    writeFileSync(dataPath, `${JSON.stringify(article, null, 2)}\n`, 'utf8');
    generate(dataPath);
  }
  if (dryRun) return;
  await syncIndividualPage(today);
  await renderStaticLists(today);
}

function generate(dataPath, update = false) {
  const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'generate-report.mjs'), dataPath, ...(update ? ['--update'] : [])], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${path.basename(dataPath)} からの生成に失敗しました`);
}

function readArticles() {
  return readdirSync(DATA_DIR)
    .filter((f) => f.endsWith('.json') && !f.startsWith('TEMPLATE'))
    .map((f) => ({ file: path.join(DATA_DIR, f), data: JSON.parse(readFileSync(path.join(DATA_DIR, f), 'utf8')) }));
}

async function fetchUpcoming(today) {
  return fetchRows(
    `tournaments?select=*&status=in.${encodeURIComponent(OPEN_STATUSES)}&event_date=gte.${today}&order=event_date.asc,event_start_time.asc`
  );
}

const acceptsIndividual = (t) => t.entry_mode !== 'team' && t.individual_status !== '不成立';
const timeText = (t) => (t.event_end_time ? `${hm(t.event_start_time)}〜${hm(t.event_end_time)}` : `${hm(t.event_start_time)}〜`);

// 個人参加の常設ページの「次回日程」「チームで参加する方へ」と申込ボタン・構造化データを、受付中の大会で書き換える。
// 内容が変わったときだけ更新日を今日にして作り直す
async function syncIndividualPage(today) {
  const articles = readArticles();
  const page = articles.find((a) => a.data.individualPage);
  if (!page) return;
  const slugOf = new Map(articles.filter((a) => a.data.tournamentId).map((a) => [a.data.tournamentId, a.data.slug]));
  const upcoming = (await fetchUpcoming(today)).filter((t) => t.event_date && t.venue);
  const individual = upcoming.filter(acceptsIndividual);
  const teamFutsal = upcoming.filter((t) => t.entry_mode !== 'individual' && t.sport_category === 'フットサル');
  const next = individual[0];
  const md = (t) => { const [, m, d] = t.event_date.split('-').map(Number); return `${m}月${d}日`; };

  const data = structuredClone(page.data);
  for (const block of data.blocks) {
    if (block.id === 'schedule') {
      block.items = individual.length
        ? individual.map((t) => ({ html: `${esc(dateTextOf(t.event_date))}${timeText(t)}／${esc(t.venue)}／参加費${t.individual_fee != null ? yen(t.individual_fee) : '申込ページでご確認ください'}${t.individual_capacity ? `／定員${t.individual_capacity}人` : ''}　<a href="${APPLY_BASE}${t.id}" target="_blank" rel="noopener noreferrer">申し込む</a>` }))
        : [{ text: '現在、受付中の個人参加の日程はありません。日程が決まり次第、このページでお知らせします。' }];
    } else if (block.id === 'schedule-note') {
      // 個人参加は親大会（parent_tournament_id）につながる別の大会として登録されることがある
      const teamOnly = teamFutsal.filter((t) => !acceptsIndividual(t) && !individual.some((i) => i.parent_tournament_id === t.id));
      block.text = teamOnly.length ? `${teamOnly.map(md).join('・')}のフットサル大会は、現在チームでの参加のみ受け付けています。` : '';
    } else if (block.id === 'team-dates') {
      block.items = teamFutsal.length
        ? teamFutsal.map((t) => ({ html: `<a href="${slugOf.has(t.id) ? `${slugOf.get(t.id)}.html` : `${APPLY_BASE}${t.id}`}">${esc(dateTextOf(t.event_date))}${timeText(t)}　${esc(t.venue)}のフットサル大会</a>` }))
        : [{ html: '<a href="tournaments.html">大会一覧</a>から、募集中の大会をご覧ください。' }];
    } else if (block.id === 'next-apply') {
      Object.assign(block, next
        ? { href: `${APPLY_BASE}${next.id}`, text: `${md(next)}の個人参加に申し込む`, note: '料金・キャンセル規定は申込ページでご確認ください。' }
        : { href: 'tournaments.html', text: '大会一覧を見る', note: '受付中の個人参加の日程はありません。' });
    } else if (block.id === 'next-cta') {
      if (next) Object.assign(block, { applyHref: `${APPLY_BASE}${next.id}`, applyText: '個人参加に申し込む' });
      else delete block.applyHref;
    }
  }
  if (next) {
    const { region, locality, street } = splitAddress(next.venue_address);
    data.event = {
      name: `Fantasista Futsal Cup 個人参加（${dateTextOf(next.event_date).replace(/（.）/, '')}）`,
      sport: next.sport_category || 'フットサル',
      startDate: `${next.event_date}T${next.event_start_time || '00:00:00'}+09:00`,
      ...(next.event_end_time ? { endDate: `${next.event_date}T${next.event_end_time}+09:00` } : {}),
      venue: next.venue, region, locality, street,
      url: `${APPLY_BASE}${next.id}`,
      offers: [{ name: '個人参加費', price: next.individual_fee }],
    };
  } else {
    data.event = null;
  }

  const withoutDate = (d) => JSON.stringify({ ...d, updatedISO: null });
  if (withoutDate(data) === withoutDate(page.data)) return;
  data.updatedISO = today;
  writeFileSync(page.file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  generate(page.file, true);
  console.log(`個人参加ページの日程を更新しました（受付中 ${individual.length}件）`);
}

// 募集中の大会を、大会一覧とトップにHTMLの文字として書き出す（JavaScriptが動いたあとは entry-tournaments.js が最新の表示に置き換える）
async function renderStaticLists(today) {
  const articles = readArticles();
  const slugOf = new Map(articles.filter((a) => a.data.tournamentId).map((a) => [a.data.tournamentId, a.data.slug]));
  const individualPage = articles.find((a) => a.data.individualPage)?.data.slug;
  const list = (await fetchUpcoming(today)).filter((t) => t.event_date);
  const plans = list.length
    ? await fetchRows(`tournament_price_plans?select=tournament_id,plan_name,price&tournament_id=in.(${list.map((t) => t.id).join(',')})&order=sort_order.asc`)
    : [];
  const feeText = (t) => {
    const parts = [];
    if (t.entry_mode !== 'individual' && (t.entry_fee_min || t.entry_fee_max)) {
      const [lo, hi] = [t.entry_fee_min || t.entry_fee_max, t.entry_fee_max || t.entry_fee_min];
      parts.push(`1チーム${lo === hi ? yen(lo) : `${yen(lo)}〜${yen(hi)}`}`);
    }
    if (acceptsIndividual(t) && t.individual_fee != null) parts.push(`個人参加 1人${yen(t.individual_fee)}`);
    return parts.length ? `参加費 ${parts.join('／')}` : '';
  };
  // 個人参加のみの大会の案内は、個人参加の常設ページ
  const guideOf = (t) => (t.entry_mode === 'individual' ? individualPage : slugOf.get(t.id));

  // カードの形は entry-tournaments.js の fillCard（エントリーサイトの大会カードと同じ）にそろえる
  const cardInfo = (t, extra = '') => {
    const tags = [];
    let title = t.name.trim();
    for (let m; (m = title.match(/^【([^】]*)】\s*/)); title = title.slice(m[0].length)) if (!m[1].includes('個人参加')) tags.push(m[1]);
    const [y, m, d] = t.event_date.split('-').map(Number);
    const time = t.event_start_time && t.event_end_time ? ` ${hm(t.event_start_time)}-${hm(t.event_end_time)}` : '';
    return `<div class="entry-card-info">
                                <p class="entry-card-badges">${t.entry_mode !== 'individual' ? '<span class="entry-badge is-team">チーム参加</span>' : ''}${t.entry_mode !== 'team' ? '<span class="entry-badge is-individual">個人参加</span>' : ''}<span class="entry-badge is-sport">${esc(t.sport_category || '')}</span></p>
                                <p class="entry-card-date">${y}/${m}/${d}（${WEEKDAYS[new Date(`${t.event_date}T00:00:00Z`).getUTCDay()]}）${time}</p>
                                <h3 class="entry-card-title">${esc(title || t.name)}</h3>
                                <p class="entry-card-tag">${esc(tags.join('／'))}</p>
                                ${extra}
                            </div>`;
  };
  const cards = list.map((t) => `                        <a class="entry-card" href="${APPLY_BASE}${t.id}" target="_blank" rel="noopener noreferrer">
                            ${cardInfo(t, `<p class="entry-card-venue">${esc(t.venue || '会場未定')}${t.venue_address ? `（${esc(splitAddress(t.venue_address).address)}）` : ''}</p>
                                <p class="entry-card-venue">${esc(feeText(t))}</p>`)}
                        </a>`).join('\n');
  const listHtml = list.length ? cards : '                        <p style="text-align:center; color:var(--text-faint);">現在募集中の大会はありません。</p>';

  const guides = list.filter(guideOf).map((t) => `                            <li><a class="entry-card" href="${guideOf(t)}.html" data-id="${t.id}">
                            ${cardInfo(t, `<p class="entry-card-venue">${esc(t.venue || '会場未定')}</p>`)}
                            <div class="entry-card-slots" data-nosnippet></div>
                            </a></li>`);
  if (individualPage && !list.some((t) => t.entry_mode === 'individual')) guides.push(`                            <li><a class="entry-card" href="${individualPage}.html"><span class="entry-card-title">フットサル大会に1人で参加する（個人参加）</span></a></li>`);
  const guideHtml = guides.length
    ? `                        <p class="tournament-guide-lead">各大会の詳しい案内（日程・参加費・賞品・よくある質問）</p>
                        <ul class="tournament-guide-list">
${[...new Set(guides)].join('\n')}
                        </ul>`
    : '';

  const replaceBetween = (html, name, body) => {
    const re = new RegExp(`(<!-- ${name} -->)[\\s\\S]*?(\\s*<!-- /${name} -->)`);
    if (!re.test(html)) throw new Error(`<!-- ${name} --> の目印が見つかりません`);
    return html.replace(re, (_, open, close) => `${open}\n${body}${close}`);
  };

  // トップの構造化データ：募集中・これから開催する大会だけ（過去大会は載せない）
  const ORGANIZER = { '@type': 'Organization', name: 'Fantasista Cup 運営事務局', email: 'fantasista.cup.soccer@gmail.com', url: 'https://fantasista-cup.com/' };
  const events = list.filter((t) => t.venue).map((t) => {
    const { region, locality, street } = splitAddress(t.venue_address);
    const tPlans = plans.filter((p) => p.tournament_id === t.id);
    const offers = [
      ...(t.entry_mode !== 'individual' ? (tPlans.length ? tPlans.map((p) => ({ name: p.plan_name, price: p.price })) : [{ price: t.entry_fee_max || t.entry_fee_min }]) : []),
      ...(acceptsIndividual(t) && t.individual_fee != null ? [{ name: '個人参加費', price: t.individual_fee }] : []),
    ].filter((o) => o.price);
    return {
      '@type': 'SportsEvent',
      name: t.name,
      sport: t.sport_category || 'サッカー',
      startDate: `${t.event_date}T${t.event_start_time || '00:00:00'}+09:00`,
      ...(t.event_end_time ? { endDate: `${t.event_date}T${t.event_end_time}+09:00` } : {}),
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      location: { '@type': 'Place', name: t.venue, address: { '@type': 'PostalAddress', addressRegion: region, addressLocality: locality, streetAddress: street, addressCountry: 'JP' } },
      organizer: ORGANIZER,
      url: `${APPLY_BASE}${t.id}`,
      ...(offers.length ? { offers: offers.map((o) => ({ '@type': 'Offer', ...(o.name ? { name: o.name } : {}), price: o.price, priceCurrency: 'JPY', availability: 'https://schema.org/InStock', url: `${APPLY_BASE}${t.id}` })) } : {}),
    };
  });
  const ld = { '@context': 'https://schema.org', '@graph': [ORGANIZER, ...events] };
  const ldHtml = `    <script type="application/ld+json">\n    ${JSON.stringify(ld, null, 2).replace(/\n/g, '\n    ')}\n    </script>`;

  for (const [file, edits] of [
    ['tournaments.html', [['static-list', listHtml], ['static-guide', guideHtml]]],
    ['index.html', [['static-guide', guideHtml], ['static-ld', ldHtml]]],
  ]) {
    const p = path.join(ROOT, file);
    const before = readFileSync(p, 'utf8');
    const after = edits.reduce((html, [name, body]) => replaceBetween(html, name, body), before);
    if (after !== before) {
      writeFileSync(p, after, 'utf8');
      console.log(`${file} の大会情報を更新しました`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
