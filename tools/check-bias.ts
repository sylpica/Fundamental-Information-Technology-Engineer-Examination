// 出題バイアスのゲート（追加要件 N6／N11）。`npm run content` の後に実行し、偏りが閾値を超えていれば終了コード 1。
// 対象は自作問題（IPA 公開問題は原文掲載のため編集対象外で、参考値のみ表示）。
// 擬似言語問題（code 付き）は選択肢がコード断片で、長さ・断定・ヘッジ等の散文的手がかりが原理的に働かないため、
// 散文ゲートの対象外とし、長さだけを別枠で監視する（キーワード重複はコードと問題文の語彙共有が本質的なため対象外）。
import { readFileSync} from 'node:fs';
import { join} from 'node:path';

const ROOT = process.cwd();
const manifest = JSON.parse(readFileSync(join(ROOT, 'public/data/manifest.json'), 'utf-8'));
const questions = manifest.files.filter((f: { kind: string}) => f.kind === 'questions')
.flatMap((f: { path: string}) => JSON.parse(readFileSync(join(ROOT, 'public/data', f.path), 'utf-8')));

type Q = {
id: string; subject: string; questionType: string; code?: string;
choices: string[]; correctAnswer: number; questionText: string;
source: { kind: string};
};

const len = (s: string) => [...s.replace(/\s/g, '')].length;
const ASSERT = /(必ず|全て|すべて|絶対|決して|のみ|常に|一切|全く|完全)/;
const HEDGE = /(場合がある|ことがある|こともある|など|を含む|含まれ|可能性が|一般に|通常は|ことが多い|することができる|できることが)/;
const NUMRE = /^\s*([0-9][0-9,]*\.?[0-9]*)\s*(%|％|ms|ミリ秒|秒|分|時間|個|件|人|円|B|バイト|KB|MB|GB|bit|ビット|倍|回|台|本|枚|点|以上|以下)?\s*$/;

const results: { name: string; ok: boolean; detail: string}[] = [];
const check = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail});

const editable = (questions as Q[]).filter((q) => q.source.kind!== 'ipa' && q.questionType === 'choice' && q.choices.length >= 2);
const prose = editable.filter((q) =>!q.code);
const pseudo = editable.filter((q) => q.code);

// --- 長さバイアス（N6） ---
function longestRate(list: Q[]): { n: number; rate: number} {
let hit = 0;
for (const q of list) {
const ls = q.choices.map(len);
const mx = Math.max(...ls);
if (ls[q.correctAnswer] === mx && ls.filter((x) => x === mx).length === 1) hit++;
}
return { n: list.length, rate: list.length? hit / list.length: 0};
}
const lp = longestRate(prose);
check('N6 長さバイアス（散文・自作）: 正解が単独最長の割合 40% 以下', lp.rate <= 0.4, `${(lp.rate * 100).toFixed(1)}%（${lp.n} 問）`);
for (const s of ['A', 'B'] as const) {
const l = longestRate(prose.filter((q) => q.subject === s));
check(`N6 長さバイアス（科目${s}・散文）: 40% 以下`, l.rate <= 0.4, `${(l.rate * 100).toFixed(1)}%（${l.n} 問）`);
}
const lcode = longestRate(pseudo);
check('参考: 擬似言語問題の長さ（監視のみ）', true, `正解が単独最長 ${(lcode.rate * 100).toFixed(1)}%（${lcode.n} 問）`);

// --- 断定／ヘッジの出現率乖離（N11） ---
function wordRates(list: Q[], re: RegExp): { c: number; i: number} {
let cHit = 0, cN = 0, iHit = 0, iN = 0;
for (const q of list) q.choices.forEach((c, i) => {
if (i === q.correctAnswer) { cN++; if (re.test(c)) cHit++;} else { iN++; if (re.test(c)) iHit++;}
});
return { c: cN? cHit / cN: 0, i: iN? iHit / iN: 0};
}
const assertR = wordRates(prose, ASSERT);
// 断定の乖離は、誤答の誤りそのものが過度な断定である問題が一定数あり、文面調整だけでは消し切れない。
// 2026-12-10 の是正到達点（差 3.5pt）をラチェットとし、これ以上悪化したら失敗にする。
check('N11 断定バイアス（ラチェット）: 断定表現の出現率の正解／誤答の差 4pt 以内', Math.abs(assertR.c - assertR.i) <= 0.04,
`正解 ${(assertR.c * 100).toFixed(1)}% / 誤答 ${(assertR.i * 100).toFixed(1)}%（差 ${(Math.abs(assertR.c - assertR.i) * 100).toFixed(1)}pt）`);
const hedgeR = wordRates(prose, HEDGE);
// ヘッジは正解の定義文が列挙（など／を含む）を本質的に含む一方、誤答へ足すと文が真になりやすいため、乖離の解消には限界がある。
// 2026-12-10 の是正到達点（差 11.5pt）をラチェットとし、これ以上悪化したら失敗にする。
check('N11 包括性バイアス（ラチェット）: ヘッジ表現の出現率の正解／誤答の差 12pt 以内', Math.abs(hedgeR.c - hedgeR.i) <= 0.12,
`正解 ${(hedgeR.c * 100).toFixed(1)}% / 誤答 ${(hedgeR.i * 100).toFixed(1)}%（差 ${(Math.abs(hedgeR.c - hedgeR.i) * 100).toFixed(1)}pt）`);

// --- キーワード重複（N11） ---
function bigrams(s: string): Set<string> {
const t = s.replace(/[\s、。・「」『』（）()\[\]|｜:：;；?!？!.,，0-9０-９a-zA-Z]/g, '');
const set = new Set<string>();
for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2));
return set;
}
{
let top = 0, n = 0;
for (const q of prose) {
const qb = bigrams(q.questionText);
if (!qb.size) continue;
const ovs = q.choices.map((c) => {
const cb = bigrams(c);
let hit = 0;
for (const b of cb) if (qb.has(b)) hit++;
return cb.size? hit / cb.size: 0;
});
const mx = Math.max(...ovs);
if (ovs[q.correctAnswer] === mx && ovs.filter((x) => x === mx).length === 1) top++;
n++;
}
const rate = n? top / n: 0;
check('N11 キーワード重複: 問題文との重複が単独最大の選択肢が正解の割合 35% 以下', rate <= 0.35, `${(rate * 100).toFixed(1)}%（${n} 問、偶然は約25%）`);
}

// --- 数値選択肢の中央値偏り（N11） ---
// 2026-12-10 に選択肢と解説（why）のセット改訂で是正した（誤答値の一部を、正解が最小／最大になる側へ
// 寄せ、why の導出も新しい値に合わせて書き換えた。編集 95 問）。到達点は偶然水準どおり 50.0%（160/320 問、
// 順位分布 70/79/81/90）。これをラチェットとし、55% を超えたら失敗にする（新規問題の追加で多少は揺れるため
// 到達点＋5pt を上限とする）。
{
let n = 0, mid = 0;
for (const q of editable) {
if (q.choices.length!== 4) continue;
const vals = q.choices.map((c) => { const m = c.match(NUMRE); return m? parseFloat(m[1].replace(/,/g, '')): null;});
if (vals.some((v) => v === null)) continue;
const units = q.choices.map((c) => (c.match(NUMRE)![2]?? ''));
if (new Set(units).size > 1) continue;
const sorted = [...(vals as number[])].sort((a, b) => a - b);
if (new Set(sorted).size < 4) continue;
const rank = sorted.indexOf(vals[q.correctAnswer] as number);
n++;
if (rank === 1 || rank === 2) mid++;
}
const rate = n? mid / n: 0;
check('N11 数値の中央値偏り（ラチェット）: 中央2値に正解が入る割合 55% 以下', rate <= 0.55, `${(rate * 100).toFixed(1)}%（${n} 問、偶然は50%）`);
}

// --- IPA 公開問題（参考値） ---
{
const ipa = (questions as Q[]).filter((q) => q.source.kind === 'ipa' && q.questionType === 'choice' &&!q.code);
const l = longestRate(ipa);
check('参考: IPA 公開問題の長さ（原文掲載のため対象外）', true, `正解が単独最長 ${(l.rate * 100).toFixed(1)}%（${l.n} 問）`);
}

let failed = 0;
for (const r of results) {
console.log(`${r.ok? 'PASS': 'FAIL'} ${r.name} — ${r.detail}`);
if (!r.ok) failed++;
}
console.log(failed? `\n${failed} 件のゲート未達があります`: '\n全てのゲートを満たしています');
process.exit(failed? 1: 0);
