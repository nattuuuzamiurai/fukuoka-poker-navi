#!/usr/bin/env node
/**
 * gen-area-pages.js
 *
 * 検索流入用に、エリアごとのクローラブルな静的ページ(/areas/<slug>/)を生成する。
 * 狙いは「天神 ポーカー」「小倉 ポーカー」「久留米 ポーカー」のような【地名だけで探す】検索。
 * 店名を知らない人の入口で、店舗ページ(/venues/<slug>/)では取りにいけない層にあたる。
 *
 * 【どのエリアにページを作るか / sitemap に載せるか】
 *   判定はどちらも tools/area-schedule.js が所有する(ページ生成と sitemap で基準を分けない)。
 *     - ページを作る … そのエリアに2店舗以上ある(1店だとその店の店舗ページとほぼ同じ内容になる)
 *     - sitemap     … さらに掲載中の日程が1件以上ある(店舗ページと同じ扱い)
 *
 * 【日程はハイブリッド】
 *   gen-venue-pages.js と同じ。静的HTMLに焼き込む + 閲覧時に /data.js を読み直して描き直す。
 *   静的だけだと再生成を忘れた月に古い内容が残り、JSだけだとクローラに日程が1件も見えない。
 *   表を組み立てるコードは area-schedule.js の AREA_SCHEDULE_JS 1本で、
 *   生成時(Node・vm)と閲覧時(ブラウザ)で共有する。
 *
 * 【焼き込む内容を「今日以降」にしない理由】
 *   実行した日から先を焼くと、data.js を1文字も触っていないのに翌日には --check が落ちる。
 *   静的側は area-schedule.js の areaRange() が返す固定の期間をそのまま焼く
 *   (gen-venue-pages.js と同じ考え方)。
 *
 * 【エリアから消えた/2店舗を割ったエリアのページ(孤児)は消す】
 *   店が閉店して1店だけになったエリアのページは、条件を満たさなくなった時点で削除する。
 *   放っておくと更新されないページが公開・インデックスされ続ける(gen-venue-pages.js と同じ理由)。
 *
 * 生成物:
 *   - areas/<slug>/index.html
 *   - index.html の【エリアリンク行(#areaLinks・フッター)だけ】を上書き同期する
 *   - index.html の【エリアから探すナビ(#areaNav-list・ヒーロー直下)だけ】を上書き同期する
 *       … 狙いは同じ(/areas/<slug>/ へのクローラブルな内部リンク)だが、置き場所が違う2箇所。
 *         なぜ2箇所あるか・なぜ手で二重管理しないかは index.html の該当コメントを参照。
 *   - sitemap.xml … 中身は tools/gen-sitemap.js が決める。ここでは組み立てず、そのまま書くだけ。
 *
 * 使い方:
 *   node gen-area-pages.js <リポジトリのパス>            … 生成/同期する
 *   node gen-area-pages.js <リポジトリのパス> --check     … 書き込まず、ディスクの内容と一致するかだけ見る
 */

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const REPO_ARG = args.filter(a => !a.startsWith('--'))[0];
if (!REPO_ARG) { console.error('リポジトリのパスを指定してください'); process.exit(1); }
const REPO = path.resolve(REPO_ARG);

const shell = require('./site-shell.js');
const { SITE, POSITIONING, esc, pageHead, pageFoot, adCard, ADCARD_CSS, BANNER_CSS, siteBannerSection } = shell;
const { sitemapFile } = require('./gen-sitemap.js');
const { SCHEDULE_JS, venueHasCurrentFstSatellite } = require('./venue-schedule.js');
const {
  AREA_SLUGS, AREA_SCHEDULE_JS, AREA_SCHED,
  areaVenues, areaList, validateAreaSlugs, areaRange, footerAreaLinksHtml
} = require('./area-schedule.js');

// ---- データ読み込み ----
const DATA = require(path.join(REPO, 'data.js'));
const BIG = require(path.join(REPO, 'big-events.js'));
// サイト全体のバナー(トップページ最上部と同じ内容)をエリアページ上部にも出す(2026-09-26)。
const SITE_BANNER = require(path.join(REPO, 'site-banner.js'));
const { VENUES, TOURNAMENTS, RECURRING, AREAS } = DATA;

// slug の欠け・重複は生成前に止める(公開後に気づくとURLの付け替え=被リンクの喪失になる)。
shell.validateVenueSlugs(VENUES);
validateAreaSlugs(VENUES, AREAS);

const PAGE_AREAS = areaList(VENUES, AREAS);
// フッターの「エリアから探す」リンク行。全エリアページで内容は共通なので1回だけ組み立てる。
const FOOTER_AREA_LINKS = footerAreaLinksHtml(VENUES, AREAS);
// サイト全体のバナー。全エリアページで内容は共通なので1回だけ組み立てる。
const SITE_BANNER_SECTION = siteBannerSection(SITE_BANNER);
// FST 5.0 サテライトを現在開催中の店舗があるかの判定に使うレジストリ。
// 2026-11-09: 固定の 'fst'(FST 5.0)ではなく、FSTシリーズのうち会期が終わっていない最も早い大会を対象にする
// (big-events.js の currentFstEvent()。FST 5.0 終了後も次のFSTのサテライト告知が出るように)。
const FST_REG = BIG.currentFstEvent();
// FST 5.0の会期最終日を過ぎたら、サテライトの「現在開催中」主張を止める(isEventArchivedで判定)。
// 会期中かどうかは data.js の実データとは無関係(FST自体の既知の固定日程)なので、
// 他の「今日に依存しない」生成ロジックとは別枠として扱ってよい。
const fstSatelliteWindowOpen = !!(FST_REG && !BIG.isEventArchived(FST_REG.days));

const AREA_CSS = `  .vp-sub{font-size:.9em;color:var(--mut);margin-bottom:14px}
  h2.vp-sec{font-size:1.05em;font-weight:800;color:var(--txt);margin:26px 0 10px;padding-bottom:6px;border-bottom:2px solid var(--gold)}
  h3.vp-day{font-size:.95em;font-weight:800;color:var(--txt);margin:16px 0 7px}
  .vp-empty{background:var(--sur);border:1px solid var(--bor);border-radius:var(--r);box-shadow:var(--sha);padding:18px 15px;font-size:.88em;color:var(--mut);text-align:center;line-height:1.9}
  .vp-tags{color:var(--mut);font-size:.9em}
  .vp-warn{color:var(--red);font-size:.9em;font-weight:700}
  .vp-recur{display:inline-block;background:#eef3f1;border:1px solid var(--bor);color:var(--txt);font-size:.8em;font-weight:700;padding:1px 6px;border-radius:10px;margin-left:5px}
  /* 閉店の可能性がある店のバッジ(2026-09-13新設)。.vp-recur(オープン予定等・中立トーン)と
     同じ大きさ・出し方だが、注意を引くよう赤系にしている(preopenの逆方向)。 */
  .vp-closed-badge{display:inline-block;background:#fdecea;border:1px solid var(--red);color:var(--red);font-size:.8em;font-weight:700;padding:1px 6px;border-radius:10px;margin-left:5px}
  .ap-venue a{color:#0e6a72;font-weight:700;text-decoration:none}
  .ap-cards{display:grid;gap:10px;margin:4px 0 6px}
  .ap-card{background:var(--sur);border:1px solid var(--bor);border-radius:var(--r);box-shadow:var(--sha);padding:12px 14px}
  .ap-card .nm{font-weight:800;font-size:.98em}
  .ap-card .nm a{color:var(--txt);text-decoration:none}
  .ap-card .mt{font-size:.84em;color:var(--mut);line-height:1.8;margin-top:3px}
  ul.vp-list{list-style:none;display:flex;flex-wrap:wrap;gap:8px;margin:2px 0 6px}
  ul.vp-list a{display:inline-block;background:var(--sur);border:1px solid var(--bor);border-radius:20px;padding:6px 13px;font-size:.85em;font-weight:700;color:var(--txt);text-decoration:none;box-shadow:var(--sha)}
`;

/**
 * パンくずリスト(2026-08-28追加): トップ > エリアから探す > エリア名。
 * 表示用HTML・JSON-LD(BreadcrumbList)とも tools/site-shell.js の pageHead({ breadcrumb }) に
 * items 配列を渡すだけで両方組み立たる(2箇所を別々に書かない)。
 * 「エリアから探す」はトップページのヒーロー直下のナビ(index.html #areaNav)へのアンカー
 * (専用ページを持たないため)。
 * 【LocalBusiness を出さない理由(従来通り)】このページは特定の事業所ではなく複数店の集約で、
 *   当サイトは各店の運営者ではないため、店の情報の断定は店舗ページ(1店1ページ)側に集約しておく。
 */
function areaBreadcrumb(area, canonical) {
  return [
    { name: 'ふくおかポーカーナビ', url: `${SITE}/` },
    { name: 'エリアから探す', url: `${SITE}/#areaNav` },
    { name: area, url: canonical }
  ];
}

/**
 * エリア内の店舗一覧の ItemList 構造化データ(2026-09-03追加)。
 * このページが「そのエリアの店舗一覧」であることを機械にも伝える。
 * 表示用の店舗カード(venueCards)がすでに持っている店舗配列(venues)をそのままJSON-LD化するだけで、
 * 新規のデータ収集・推測は行わない(name・url とも data.js 由来の実在情報)。
 * BreadcrumbList(pageHead の breadcrumb オプション)とは役割が別物なので、
 * jsonld と統合せず別スクリプトタグにする(tools/site-shell.js の pageHead コメントと同じ考え方)。
 */
function areaItemListJsonLd(venues) {
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    itemListElement: venues.map((v, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: v.name,
      url: `${SITE}/venues/${v.slug}/`
    }))
  };
}

function venueCards(venues) {
  return venues.map(v => {
    const meta = [];
    if (v.access) meta.push(esc(v.access));
    if (v.address) meta.push(esc(v.address));
    // 未開店の店は一覧に出しつつ、営業中と読めないように印を付ける(店舗ページ側と同じ扱い)。
    // 閉店した可能性がある店(2026-09-13新設)も同様に一覧から消さずバッジで残す
    // (読者が「あの店はどうなった?」と検索してきたときに正しい情報を出すため)。
    const tag = v.preopen ? '<span class="vp-recur">オープン予定</span>'
      : v.closed ? '<span class="vp-closed-badge">閉店の可能性あり</span>' : '';
    return `  <div class="ap-card">
    <div class="nm"><a href="/venues/${v.slug}/">${esc(v.name)}</a>${tag}</div>
    ${meta.length ? `<div class="mt">${meta.join('<br>')}</div>` : ''}
  </div>`;
  }).join('\n');
}

// ---- title/description 差別化(エリアページ・2026-08-28追加) ----
// 【背景】全エリアページ(7件)のtitle/descriptionがエリア名以外まったく同じ文言で、
//   特に「北九州」のように1エリアが複数の町(小倉・黒崎・折尾…)にまたがる場合、
//   検索意図(「小倉 ポーカー」等)との一致が見えにくくCTR0%になりやすい(実測)。
//   店舗ページ(gen-venue-pages.js)と同じ考え方で、data.js の access(最寄駅)から
//   実際にそのエリアに含まれる町(駅)の名前を集めてtitle/descriptionの前寄りに反映する。
//   店舗を追加・削除してもエリア内の駅の集合が自動で変わるので、手作業で書き直さない。
// 【1駅しか無い街(天神・大橋等)では無意味な重複を出さない】拾えた駅名がエリア名と同じ場合
//   (例:「大橋（大橋）」)は情報として意味が無いため除外する。全店除外された結果0件になった
//   エリアでは、この差別化を出さず従来通りの文面にフォールバックする。

// 「JR小倉駅 徒歩2分」のような access 文字列から、地名(駅名から「駅」を除いたもの)だけを取り出す。
// 【店舗ページのshortStationと役割が違うので共有しない】あちらは「駅 徒歩◯分」まで残して
//   1店の差別化に使うのに対し、こちらは複数店をまたいで駅名だけを集めてエリアの広さを示すのに使う。
//   出力の形が違う別物のため、無理に1つの関数にまとめない。
// 【安全側に倒す】接頭辞(JR/西鉄/地下鉄◯◯線/モノレール等)以外の位置に括弧が来る駅名
//   (例:「西鉄福岡（天神）駅」)は、機械的に短縮すると実際の駅名と違う文字列になるため
//   対象外にする(null を返す)。
function townHint(access) {
  if (!access) return null;
  const stripped = access.replace(/^(?:JR|西鉄|地下鉄(?:空港線)?|北九州モノレール|モノレール)\s*/, '');
  const m = stripped.match(/^([^\s（(]+)駅/);
  return m ? m[1] : null;
}

// そのエリアの店舗群から、重複・エリア名と同じものを除いた駅名を先頭4件まで返す
// (順序はVENUESの並び順=初出順。多すぎると読みにくいのでtitleの見やすさを優先して4件に絞る)。
function areaTownHints(venues, areaName) {
  const seen = new Set();
  const hints = [];
  venues.forEach(v => {
    const h = townHint(v.access);
    if (h && h !== areaName && !seen.has(h)) { seen.add(h); hints.push(h); }
  });
  return hints.slice(0, 4);
}

// ---- エリア紹介文(依頼: PV向上ロードマップ「エリア×ポーカー複合キーワード対策」・企画/コンテンツ制作) ----
// 【背景】店舗一覧+アクセス駅名の機械的な列挙だけで、エリアそのものを説明する文章が無かった。
//   狙いは「天神 ポーカー」「中洲 ポーカー」等の地名+ポーカー複合キーワードでの検索順位向上。
// 【原稿の出どころ】コンテンツ制作が area-content-brief.md(2026-09-08)で作成。地理・特徴の記述は
//   同ファイルに記載のWebSearch出典に基づく。店舗数・所在地・最寄駅は data.js の VENUES から集計済み。
//   ★地理的事実(エリアの特徴・最寄駅関係等)は品質チェックでの裏取り確認が前提。
// 【厳守事項(README「法務・信頼性メモ」章に基づき原稿側で担保済み)】「キャッシュゲーム」表記なし、
//   「県内初」「エリア初」等の当サイトによるNo.1断定なし、誇張した集客・利便性保証なし、
//   アミューズメントポーカー(賭博性のない娯楽)としての性質を踏まえた文言。
//   ROOTS FUKUOKA(大名、data.js で preopen:true)はまだ営業を開始していないことを明記。
// 【キー】data.js の area 名(= AREA_SLUGS のキー)と同じ日本語名。該当が無いエリアでは何も出さない
//   (新エリアが増えてもここに追記するまでは従来通りの構成のまま壊れない)。
// 【既存の駅名表示との重複を避ける】.vp-sub(escAreaLabel)が既に駅名を出しているため、
//   本文側は同じ駅名の列挙を繰り返さない書き方に原稿側で調整済み(北九州エリアの町の性格の記述を除く)。
const AREA_CONTENT = {
  '天神': '天神は福岡随一の繁華街で、百貨店や地下街、飲食店が集まる福岡市の中心地です。天神エリアでポーカー店を探す場合、天神駅・天神南駅の周辺に複数のアミューズメントポーカー店があり、いずれも駅から徒歩10分圏内にあります。買い物や食事のついでに立ち寄りやすい立地で、福岡で初めてポーカーを探す方にとってもアクセスしやすいエリアです。当サイトでは天神エリアの各店舗の営業日・トーナメント日程をまとめて確認できます。参加前には各店舗の最新情報も併せてご確認ください。',
  '大名': '大名は天神の西側に隣接するエリアで、アパレルショップやカフェ、飲食店の路面店が密集する、若者に人気の街として知られています。天神駅・赤坂駅から徒歩圏内にポーカー店があり、天神での買い物やカフェ巡りと合わせて訪れやすい立地です。掲載店舗のうちROOTS FUKUOKAは2026年秋オープン予定で、本記事作成時点（2026年9月）ではまだ営業を開始していません。来店前に必ず最新の営業状況をご確認ください。大名でポーカーを探す方は、店舗の所在地・アクセスを当サイトでまとめて確認できます。トーナメント日程は決まり次第このページに掲載します。',
  '今泉': '今泉は天神の南側に位置し、狭い路地に個性的なカフェや飲食店が点在する、落ち着いた雰囲気のエリアです。天神駅・西鉄福岡（天神）駅から徒歩圏内にポーカー店があり、天神での用事のついでに立ち寄りやすい距離感です。大きな看板が目立つ繁華街の中心部とは違い、隠れ家的な飲食店が多いこのエリアらしく、落ち着いて過ごせる立地の店舗もあります。今泉でポーカー店を探す方は、当サイトで各店舗のトーナメント日程・アクセスをまとめて確認できます。',
  '大橋': '大橋は福岡市南区の西鉄天神大牟田線・大橋駅周辺のエリアで、近隣に大学や専門学校が複数あり、学生街としての一面も持つ住宅地です。天神・博多方面からも電車でアクセスしやすく、駅周辺には飲食店やドラッグストアなど生活利便施設が揃っています。大橋でポーカー店を探す場合、掲載中の2店舗はいずれも大橋駅周辺にあり、天神・博多からの移動もしやすい立地です。トーナメント日程は当サイトでまとめて確認できます。',
  '北九州': '当サイトの「北九州」エリアは、北九州市小倉北区・小倉南区・八幡西区にまたがる複数の町（小倉・黒崎・折尾など）の店舗をまとめた括りです。小倉はJR小倉駅周辺に広がる北九州市の中心市街地・繁華街、黒崎は市西部の商業拠点、折尾は大学が集まる学生街として知られています。小倉・黒崎・折尾はいずれもJR鹿児島本線沿線にありますが、徒歩で行き来できる距離ではないため、「北九州 ポーカー」で探す際は各店舗のアクセス欄で最寄駅を確認し、目的の町に近い店舗を選ぶことをおすすめします。',
  '久留米': '久留米市は福岡県南部・筑後地方の中心都市で、とんこつラーメン発祥の地の一つともいわれる食文化で知られています。ポーカー店は西鉄久留米駅から近い東町エリアに集まっており、掲載店舗のうち2店は駅から徒歩1〜5分の近さ、残る1店も同じ東町エリアに位置しています。天神・博多といった福岡市中心部からは離れていますが、久留米市内・筑後地域にお住まいの方には身近なエリアです。久留米でポーカーを探す方は、当サイトで各店舗のトーナメント日程をまとめて確認できます。',
  '中洲': '中洲は那珂川沿いに広がる、九州有数の歓楽街として知られるエリアです。夜は屋台やネオンでにぎわい、飲食店が密集する街として紹介されることが多く、天神から徒歩圏内という立地もあり多くの人が行き交います。ポーカー店の多くは中洲川端駅から徒歩5分以内に集まっており（出口直結の店舗もあります）、天神南駅からも徒歩圏内にあります。中洲でポーカー店を探す方は、当サイトで各店舗のトーナメント日程・アクセスをまとめて確認できます。参加前には各店舗の最新情報もご確認ください。'
};

// ---- titleの駅名差別化を外すエリア(エリア別CTR改善・2026-09-04〜09-19) ----
// 【背景】2026-09-07に導入したtitle末尾の駅名差別化(下のtitleHint)は、北九州エリアの
//   検索結果でのCTR改善を狙ったものだった。この4エリアは検索での見え方の傾向が異なり、
//   同じ生成ロジックのまま駅名差別化を持たない久留米との比較で、titleの
//   「エリア名+の+ポーカートーナメント」の語順を久留米と同じ形(駅名の括弧を挟まない)に揃える。
//   description・本文側の駅名(areaLabel/escAreaLabel)はそのまま残す(情報は落とさない)。
const PLAIN_TITLE_AREAS = new Set(['天神', '今泉', '大名', '中洲']);

// ---- CTR改善用のtitle/description上書き(エリア別CTR改善・2026-09-04〜09-19) ----
// 【対象背景】テンプレート共通のtitle/descriptionでは検索意図(お店を
//   比較したい・今すぐ確認したい)に対する訴求が弱いと判断し、このエリアだけ個別の文言にする。
//   venues.length・areaLabel等の動的な値は他エリアと同じ材料から組み立て、固定の言い回し
//   だけを差し替える(店舗数が変わっても自動で追従する)。
const AREA_CTR_COPY = {
  '大橋': {
    title: (venues, titleHint) => `大橋のポーカー店を料金・日程で比較（${titleHint}${venues.length}店舗） | ふくおかポーカーナビ`,
    desc: (areaLabel, venues) => `${areaLabel}のアミューズメントポーカー${venues.length}店舗を、バイイン・開始時刻で比較できます。`
      + `今日以降のトーナメント日程を日付順にまとめて掲載中。参加前のお店選びにご活用ください。`
  }
};

// 周辺の飲食店情報への外部リンク(2026-10-08)。
// 久留米エリアに掲載中のポーカー店2店(KENポーカー・A&K)が、同じ久留米市内の飲食店
// 紹介サイト「久留米飲み屋ナビ」にも掲載されていると判明した。トーナメント参加前後の
// 食事・飲み会の店探しに実利があるため、久留米エリアページのみにリンクを追加する
// (他エリアには対応する姉妹サイトが無いため追加しない)。リンク先は久留米市内の飲み屋街を
// 4エリアまとめて紹介しているガイド記事(当サイトの久留米ページはエリアを分けていないため)。
const AREA_RESTAURANT_GUIDE_LINKS = {
  '久留米': 'https://nattuuuzamiurai.github.io/kurume-bar-navi/guides/',
};

// エリア紹介ブロック(該当が無いエリアでは何も出さない=構成が壊れない)。
// 【末尾のガイドページ導線(2026-09-13新設・内部リンク追加)】ガイドページ(/guide/beginner/)への
// リンクがこれまでトップページのCTA・フッターのみで、エリアページからの導線が無かった
// (マーケティングの分析で挙がっていた項目)。7エリア分の文章(AREA_CONTENT)をそれぞれ
// 手で直すのではなく、全エリア共通の1文をここで機械的に追記する(エリアが増えても
// AREA_CONTENT に本文さえ足せば自動でこの1文も付く)。
function areaContentBlock(area) {
  const text = AREA_CONTENT[area];
  if (!text) return '';
  const restaurantGuideUrl = AREA_RESTAURANT_GUIDE_LINKS[area];
  const restaurantGuideLine = restaurantGuideUrl
    ? `\n<p class="lead">トーナメント前後に立ち寄れる周辺の飲食店情報は<a href="${esc(restaurantGuideUrl)}" target="_blank" rel="noopener">久留米飲み屋ナビ</a>でも確認できます。</p>`
    : '';
  return `
<h2 class="vp-sec">${esc(area)}エリアについて</h2>
<p class="lead">${esc(text)}目的別の選び方は<a href="/guide/beginner/">福岡のポーカー店ガイド</a>もご覧ください。</p>${restaurantGuideLine}`;
}

function buildArea(area) {
  const slug = AREA_SLUGS[area];
  const canonical = `${SITE}/areas/${slug}/`;
  const venues = areaVenues(VENUES, area);

  const RANGE = areaRange(TOURNAMENTS, venues);
  const rows = RANGE ? AREA_SCHED.apRows(TOURNAMENTS, RECURRING, venues, RANGE.from, RANGE.to) : [];
  const schedHtml = AREA_SCHED.apScheduleHtml(rows);

  // title/descriptionの前寄りに出す差別化ラベル。駅が1つだけ拾えたときは「◯◯駅周辺」、
  // 複数拾えたときは列挙する。該当が無いエリア(天神・大橋・久留米など、店がすべて同じ場所に
  // ある)では area をそのまま使う(従来通りの文面にフォールバック)。
  const hints = areaTownHints(venues, area);
  const areaLabel = hints.length === 0 ? area
    : hints.length === 1 ? `${area}（${hints[0]}駅周辺）`
    : `${area}（${hints.join('・')}）`;
  // 上と同じ材料をエスケープ済みで持つ(body側の可視テキストに使うため)。
  // 【なぜ必要か・2026-08-29】これまで hints は title/description(pageHead側でesc済み)にしか
  //   反映されておらず、本文側の見出し直下(.vp-sub、閲覧者に見える1行)は area だけを使う
  //   固定文言だった。北九州のように複数の町(小倉・黒崎・折尾…)にまたがる広域エリアの
  //   特徴が、検索結果のスニペットにしか出ず本文には出ていなかった(2026-08-29)。
  //   メタ情報と本文の記述を揃え、実データ(access由来の駅名)だけで差別化する。
  const escAreaLabel = hints.length === 0 ? esc(area)
    : hints.length === 1 ? `${esc(area)}（${esc(hints[0])}駅周辺）`
    : `${esc(area)}（${hints.map(esc).join('・')}）`;
  // 複数の駅から店舗にアクセスできるエリアであることを示す一言(2駅以上拾えたときだけ)。
  // 1駅しか拾えない/拾えないエリア(天神・大橋・久留米など)では出さない(冗長になるため)。
  // 【「広域エリア」と言い切らない理由】拾えるのはあくまで「複数の異なる最寄り駅」であって、
  //   面積や行政区の広さそのものは data.js から分からない。北九州(市境をまたぐ距離)も
  //   大名(徒歩圏の2駅)も同じ条件(hints.length>=2)で拾ってしまうため、どちらにも
  //   当てはまる「アクセスできる駅が複数ある」という事実だけを述べ、規模の大小は主張しない。
  // ★ 見出し直下の1行(vp-sub)が既に escAreaLabel で駅名を列挙しているため、
  //   ここで同じ駅名を繰り返さない(読んで二度同じ固有名詞が並ぶと冗長なため)。
  const multiStationNote = hints.length >= 2
    ? `<p class="lead">${esc(area)}は複数の駅からアクセスできる範囲に店舗が分かれています。下記の店舗カードの「アクセス」欄で、店舗ごとの最寄り駅をご確認ください。</p>`
    : '';

  // ★ title / description は「掲載日程があるか」で切り替える(店舗ページと同じ理由)。
  //   0件のエリアで「日程を日付順に掲載」と書くと、検索結果に出る文が中身と一致しない。
  //   判定に「今日」を使わないのも同じ理由(実行日で分岐すると翌日に --check が落ちる)。
  // title だけ、駅名の内訳(hints)を末尾の括弧に回す(desc/subはareaLabelのまま=先頭)。
  // 【なぜtitleだけ動かすか・2026-09-07】北九州のように拾える駅名が多い(4件)エリアでは
  // areaLabel(=「北九州（小倉・黒崎・平和通・折尾）」)が既に長く、直後に続けていた
  // 「のポーカートーナメント日程」がtitleの切れる位置(目安30〜35文字。Googleはピクセル幅で
  // 切るため文字数は目安)より後ろに来てしまう(2026-09-07)。検索意図に直接効く語(エリア名+
  // 「日程」)を先に出し、駅名の内訳は差別化情報として末尾に回す。desc/subは文章として area 主語のままの方が自然なため
  // 従来通り(areaLabel/escAreaLabelが先頭)。
  // PLAIN_TITLE_AREAS(上記コメント参照)ではtitleの駅名括弧を出さない。desc/subの
  // areaLabel/escAreaLabelは従来通り(情報は落とさない)。
  const titleHint = PLAIN_TITLE_AREAS.has(area) ? ''
    : hints.length === 1 ? `${hints[0]}駅周辺／` : hints.length >= 2 ? `${hints.join('・')}／` : '';
  let title, desc, sub;
  if (rows.length) {
    const ctrCopy = AREA_CTR_COPY[area];
    if (ctrCopy) {
      title = ctrCopy.title(venues, titleHint);
      desc = ctrCopy.desc(areaLabel, venues);
    } else {
      title = `${area}のポーカートーナメント日程・店舗一覧（${titleHint}${venues.length}店舗） | ふくおかポーカーナビ`;
      desc = `${areaLabel}のアミューズメントポーカー${venues.length}店舗のトーナメント日程を、店舗をまたいで日付順にまとめています。`
        + `開始時刻・バイイン・各店のアクセスをまとめて確認できます。`;
    }
    sub = `${escAreaLabel}のポーカー店${venues.length}店舗 — トーナメント日程・バイイン・アクセス`;
  } else {
    title = `${area}のポーカー店一覧（${titleHint}${venues.length}店舗） | ふくおかポーカーナビ`;
    desc = `${areaLabel}のアミューズメントポーカー${venues.length}店舗の所在地・アクセス・公式SNSをまとめています。`
      + `トーナメント日程は決まり次第このページに掲載します。最新の開催情報は各店舗の公式情報・SNSをご確認ください。`;
    sub = `${escAreaLabel}のポーカー店${venues.length}店舗 — 所在地・アクセス・開催情報`;
  }

  // 他のエリアへの内部リンク。エリア間を横に繋いで、どのエリアページからも全エリアに辿れるようにする。
  const others = PAGE_AREAS.filter(a => a !== area);
  const otherBlock = others.length ? `
<h2 class="vp-sec">ほかのエリアのポーカー店</h2>
<ul class="vp-list">
${others.map(a => `  <li><a href="/areas/${AREA_SLUGS[a]}/">${esc(a)}（${areaVenues(VENUES, a).length}店舗）</a></li>`).join('\n')}
</ul>` : '';

  // 「掲載中の大会」バナー(2026-08-28追加)。エリア内のいずれかの店舗が現在FST 5.0の
  // サテライトを開催中なら告知を出す。判定は venueHasCurrentFstSatellite(店舗ページと同じ
  // 判定関数。2026-08-28に venue-schedule.js へ移設して共有)をエリア内の各店舗に対して都度行う。
  // 【FST専用】終了済み大会(WJPT/JOPT)は「現在開催中」という現在形の告知にはしない
  // (big-events.js の pastSatelliteVenueIds を使った店舗ページ側の過去形表示で別途対応)。
  const fstAreaBlock = (fstSatelliteWindowOpen && venues.some(v => venueHasCurrentFstSatellite(TOURNAMENTS, RECURRING, v.id, FST_REG && FST_REG.satelliteFrom))) ? `
<div class="vp-fst"><b>${esc(area)}エリアで現在${esc(FST_REG.shortLabel)}のサテライトが開催されています。</b>FSTチケット（獲得すると本大会にエントリーできます）を賭けたトーナメントを開催している店舗があります。詳細は<a href="${esc(FST_REG.featureUrl)}">${esc(FST_REG.shortLabel)} 大会ページ</a>をご確認ください。</div>` : '';

  // 日程表の見出しと但し書き。静的HTMLは再生成しない限り残るので、時間が経っても嘘にならない文にする
  // (gen-venue-pages.js の同じ箇所の原則にそろえてある)。
  const NOTE_JS_TAIL = 'JavaScriptが有効な環境では、読み込み時に最新の掲載データから<b>今日以降</b>の日程に差し替わります。';
  const schedTitle = RANGE ? `トーナメント日程（${esc(RANGE.label)}の掲載分）` : 'トーナメント日程';
  const schedNote = RANGE
    ? `※ この一覧は${esc(RANGE.label)}の掲載分です。${NOTE_JS_TAIL}`
    : `※ ${NOTE_JS_TAIL}`;

  const areaContent = areaContentBlock(area);

  // H1もtitle/descと同じく「掲載日程があるか」で切り替える(2026-09導入)。
  // 【背景】以前はrows.length(掲載日程の有無)に関わらずH1が常に「〜のポーカートーナメント日程」
  // 固定だったため、日程0件のエリア(掲載0件時のtitle/descは既に「〜のポーカー店一覧」)では
  // H1だけページの実際の中身(日程なし)と一致しない文言になっていた。
  const h1 = rows.length ? `${esc(area)}のポーカートーナメント日程` : `${esc(area)}のポーカー店一覧`;

  const body = `
${SITE_BANNER_SECTION.html}<h1>${h1}</h1>
<p class="vp-sub">${sub}</p>${multiStationNote}${fstAreaBlock}
<h2 class="vp-sec">${esc(area)}のポーカー店（${venues.length}店舗）</h2>
<div class="ap-cards">
${venueCards(venues)}
</div>
${adCard()}
<h2 class="vp-sec" id="ap-sched-title">${schedTitle}</h2>
<p class="lead" id="ap-sched-note">${schedNote}</p>
<div id="ap-sched">${schedHtml}</div>${otherBlock}
${areaContent}
<div class="disclaimer">当サイトは店舗が公開している情報を集約している媒体で、掲載店舗の運営者ではありません。日程・料金・営業状況は変更されることがあるため、参加前に必ず各店舗の公式情報・SNSをご確認ください。<br>${POSITIONING}</div>

<div class="links">
  ▶ <a href="/">福岡のポーカートーナメント日程を日付順に見る（全${VENUES.length}店舗）</a>
</div>`;

  // 閲覧時の描き直し。/data.js を読み直して「今日以降」に差し替える(店舗ページと同じ作り)。
  const venueRefs = JSON.stringify(venues.map(v => ({ id: v.id, name: v.name, slug: v.slug })));
  const scripts = `<script src="/recurring-dedupe.js"></script>
<script src="/data.js"></script>
<script>
${SCHEDULE_JS}${AREA_SCHEDULE_JS}
/* 生成時に焼き込んだ日程を、いま読み込んだ data.js の内容で描き直す。
   月次の日程入力のあとにエリアページを再生成し忘れても閲覧者には最新が出る。
   ただしクローラが見るのは静的HTMLなので、再生成は必要。 */
(function(){
  if (typeof TOURNAMENTS === 'undefined' || typeof RECURRING === 'undefined') return;
  /* recurring-dedupe.js が読めていないときは描き直さない(店舗ページと同じ。描き直すと
     生成時に間引いた「自動取込と重複する定期開催」が閲覧時だけ復活する)。 */
  if (typeof RecurringDedupe === 'undefined') return;
  var el = document.getElementById('ap-sched');
  if (!el) return;
  var n = new Date();
  var pad = function(x){ return String(x).padStart(2, '0'); };
  var today = n.getFullYear() + '-' + pad(n.getMonth() + 1) + '-' + pad(n.getDate());
  var last = today;
  for (var i = 0; i < TOURNAMENTS.length; i++) {
    if (TOURNAMENTS[i].date > last) last = TOURNAMENTS[i].date;
  }
  var plus60 = vpToIso(vpParse(today) + 60 * 86400000);
  var rows = apRows(TOURNAMENTS, RECURRING, ${venueRefs}, today, last > plus60 ? last : plus60);
  el.innerHTML = apScheduleHtml(rows);
  var t = document.getElementById('ap-sched-title');
  if (t) t.textContent = '今後のトーナメント日程（' + rows.length + '件）';
  var note = document.getElementById('ap-sched-note');
  if (note && note.parentNode) note.parentNode.removeChild(note);
})();
</script>
${SITE_BANNER_SECTION.scripts}`;

  return pageHead({
    title, desc, canonical,
    jsonld: areaItemListJsonLd(venues),
    breadcrumb: areaBreadcrumb(area, canonical),
    // OGP画像(2026-08-28追加)。エリアごとの専用画像は持たないため、image を省略して
    // pageHead の既定値(サイト共通OGP・img/ogp/common-og.jpg)に任せる。
    ogType: 'website',
    twitterCard: 'summary_large_image',
    extraCss: AREA_CSS + ADCARD_CSS + BANNER_CSS
  }) + body + pageFoot(BIG, null, scripts, FOOTER_AREA_LINKS);
}

// ---- トップページ(index.html)のエリアリンク行(#areaLinks・フッター)を同期する ----
// 【なぜ必要か】店舗リンク行(#venueLinks)と同じ理由。JSを実行しないクローラに
//   /areas/<slug>/ へのリンクが見えないと、クロール経路が sitemap だけになる。
//   ★ 中身は自動生成。エリアが2店舗に達すれば自動で増える。
const INDEX_LINKS_PREFIX = 'エリア別: ';
// 置換対象は「行頭にある <div id="areaLinks" …>…</div> の1行」だけ。
// 行頭アンカー(^ + m)は必須(#venueLinks の同じ箇所のコメントを参照。
// これが無いと説明用にコメント内へ書いた同じ文字列にまで当たって壊す)。
const INDEX_LINKS_RE = /^(\s*<div id="areaLinks"[^>]*>)([^\n]*?)(<\/div>)$/m;
const INDEX_LINKS_RE_G = new RegExp(INDEX_LINKS_RE.source, 'gm');

function areaLinksRow() {
  return PAGE_AREAS
    .map(a => `<a href="/areas/${AREA_SLUGS[a]}/">${esc(a)}</a>`)
    .join('・');
}

// ---- トップページ(index.html)の「エリアから探す」ナビ(#areaNav-list・ヒーロー直下)を同期する ----
// 【なぜ #areaLinks と別にあるか】#areaLinks はフッターの小さな1行(クローラ向けの保険)。
//   こちらは閲覧者にも見える目立つ位置(ヒーロー直下)に置いた導線で、
//   静的ページ(events/<slug>/・areas/<slug>/)の ul.evt-areas / ul.vp-list と同じ
//   「チップ+店舗数」の見た目にしてある。データの出どころ(PAGE_AREAS/AREA_SLUGS/areaVenues)は
//   #areaLinks と同じにして、値のズレが起きないようにする。
// 対象は「<ul id="areaNav-list" …> … </ul>」(複数行)。行頭アンカーではなく非貪欲マッチで囲む。
const NAV_LIST_RE = /(<ul id="areaNav-list"[^>]*>)([\s\S]*?)(\n\s*<\/ul>)/;
const NAV_LIST_RE_G = new RegExp(NAV_LIST_RE.source, 'g');

function areaNavItems() {
  return PAGE_AREAS
    .map(a => `      <li><a href="/areas/${AREA_SLUGS[a]}/">${esc(a)}（${areaVenues(VENUES, a).length}店舗）</a></li>`)
    .join('\n');
}

function buildIndexHtml() {
  const src = fs.readFileSync(path.join(REPO, 'index.html'), 'utf8');
  const hits = src.match(INDEX_LINKS_RE_G) || [];
  if (hits.length !== 1) {
    throw new Error(`index.html のエリアリンク行(<div id="areaLinks">…</div>)が ${hits.length} 件見つかりました。`
      + '1件だけ、独立した1行として置いてください（トップのエリアリンク行を同期できません）。');
  }
  let out = src.replace(INDEX_LINKS_RE, (_m, open, _inner, close) =>
    open + INDEX_LINKS_PREFIX + areaLinksRow() + close);

  const navHits = out.match(NAV_LIST_RE_G) || [];
  if (navHits.length !== 1) {
    throw new Error(`index.html の「エリアから探す」ナビ(<ul id="areaNav-list">…</ul>)が ${navHits.length} 件見つかりました。`
      + '1件だけ置いてください（トップのエリアナビを同期できません）。');
  }
  out = out.replace(NAV_LIST_RE, (_m, open, _inner, close) => `${open}\n${areaNavItems()}${close}`);
  return out;
}

// ---- 検査 ----
function verify(files) {
  const problems = [];
  PAGE_AREAS.forEach(a => {
    const rel = `areas/${AREA_SLUGS[a]}/index.html`;
    if (!files[rel]) problems.push(`${a}: ${rel} が生成物に含まれていない`);
  });
  const im = files['index.html'].match(INDEX_LINKS_RE);
  if (!im) problems.push('index.html: #areaLinks が見つからない');
  else {
    const inner = im[2];
    if (inner.indexOf(INDEX_LINKS_PREFIX) !== 0) problems.push('index.html: #areaLinks の見出し文字列が想定と違う');
    const linked = (inner.match(/href="\/areas\/[^"]+\/"/g) || []).length;
    if (linked !== PAGE_AREAS.length) {
      problems.push(`index.html #areaLinks のリンク数が ${linked} 件（対象エリアは ${PAGE_AREAS.length} 件）`);
    }
  }
  const nm = files['index.html'].match(NAV_LIST_RE);
  if (!nm) problems.push('index.html: #areaNav-list が見つからない');
  else {
    const linked = (nm[2].match(/href="\/areas\/[^"]+\/"/g) || []).length;
    if (linked !== PAGE_AREAS.length) {
      problems.push(`index.html #areaNav-list のリンク数が ${linked} 件（対象エリアは ${PAGE_AREAS.length} 件）`);
    }
  }
  // ガイドページ(/guide/beginner/)への導線(2026-09-13新設)。AREA_CONTENT が本文を持つ
  // エリアのページ全てに1本ずつ出ているはずで、それ以外の本数は想定していない。
  {
    const areasWithContent = PAGE_AREAS.filter(a => AREA_CONTENT[a]);
    const guideLinked = areasWithContent.reduce((sum, a) => {
      const html = files[`areas/${AREA_SLUGS[a]}/index.html`] || '';
      return sum + (html.match(/href="\/guide\/beginner\/"/g) || []).length;
    }, 0);
    if (guideLinked !== areasWithContent.length) {
      problems.push(`エリアページの「福岡のポーカー店ガイド」へのリンク数が ${guideLinked} 件`
        + `(期待値: AREA_CONTENT を持つエリア ${areasWithContent.length} 件)`);
    }
  }
  if (problems.length) {
    console.error('\n✗ エリアページの生成物が data.js と一致しません:\n  - ' + problems.join('\n  - '));
    process.exit(1);
  }
  console.log('検査: エリアページ' + PAGE_AREAS.length + '件・トップのエリアリンク行は data.js と一致');
}

// ---- 条件を満たさなくなったエリアのページ(孤児) ----
const AREAS_DIR = 'areas';

function findOrphanAreaDirs() {
  let entries;
  try {
    entries = fs.readdirSync(path.join(REPO, AREAS_DIR), { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return [];   // まだ1件も生成していない
    throw e;
  }
  const known = new Set(PAGE_AREAS.map(a => AREA_SLUGS[a]));
  return entries
    .filter(e => e.isDirectory() && !known.has(e.name))
    .map(e => e.name)
    .sort();
}

// 中身が index.html だけのディレクトリは生成物とみなして削除してよい(店舗ページと同じ扱い)。
function orphanExtraFiles(name) {
  return fs.readdirSync(path.join(REPO, AREAS_DIR, name))
    .filter(f => f !== 'index.html' && f !== '.DS_Store');
}

// ---- 書き出し / 検査 ----
const files = {};
PAGE_AREAS.forEach(a => { files[`areas/${AREA_SLUGS[a]}/index.html`] = buildArea(a); });
files['index.html'] = buildIndexHtml();   // エリアリンク行(#areaLinks)だけを差し替えたもの
Object.assign(files, sitemapFile(REPO));

verify(files);

const orphans = findOrphanAreaDirs();
if (orphans.length) {
  console.log(`エリアページの条件を満たさないディレクトリ ${orphans.length} 件:`);
  orphans.forEach(name => {
    const extra = orphanExtraFiles(name);
    console.log(`  - ${AREAS_DIR}/${name}/`
      + (extra.length ? `（index.html 以外のファイルあり: ${extra.join(', ')}）` : ''));
  });
}

if (CHECK) {
  const stale = Object.keys(files).filter(rel => {
    let cur = null;
    try { cur = fs.readFileSync(path.join(REPO, rel), 'utf8'); } catch (e) { /* 未生成 */ }
    return cur !== files[rel];
  });
  let ng = false;
  if (stale.length) {
    console.error('\n✗ 生成物が data.js と一致しません（node tools/gen-area-pages.js <repo> を実行してください）:\n  - ' + stale.join('\n  - '));
    ng = true;
  }
  if (orphans.length) {
    console.error('\n✗ 条件を満たさないエリアページが残っています（node tools/gen-area-pages.js <repo> を実行すると削除されます）:\n  - '
      + orphans.map(name => `${AREAS_DIR}/${name}/`).join('\n  - '));
    ng = true;
  }
  if (ng) process.exit(1);
  console.log('検査: 生成物はすべて最新（' + Object.keys(files).length + 'ファイル）／ 余分なエリアディレクトリなし');
} else {
  const kept = [];
  let removed = 0;
  orphans.forEach(name => {
    if (orphanExtraFiles(name).length) { kept.push(name); return; }
    fs.rmSync(path.join(REPO, AREAS_DIR, name), { recursive: true });
    removed++;
  });

  let wrote = 0;
  Object.keys(files).forEach(rel => {
    const p = path.join(REPO, rel);
    let cur = null;
    try { cur = fs.readFileSync(p, 'utf8'); } catch (e) { /* 未生成 */ }
    if (cur === files[rel]) return;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, files[rel], 'utf8');
    wrote++;
  });
  console.log(`完了。エリアページ ${PAGE_AREAS.length} 件／ 書き換えたファイル ${wrote} 件`
    + (removed ? `／ 削除したエリアディレクトリ ${removed} 件` : ''));

  if (kept.length) {
    console.error('\n✗ 次のディレクトリは index.html 以外のファイルを含むため削除していません。'
      + '中身を確認して手で削除してください（残っている間 --check は落ちます）:\n  - '
      + kept.map(name => `${AREAS_DIR}/${name}/`).join('\n  - '));
    process.exit(1);
  }
}
