// Read-only validator for the curated package. Requires Node.js 24 (node:sqlite).
// Run from anywhere: node vip-km1-curated/check.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(ROOT, '../vip-km1');
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const sha256File = f => sha256(fs.readFileSync(f));
const readJson = (base, rel) => JSON.parse(fs.readFileSync(path.join(base, rel), 'utf8'));
const clone = x => structuredClone(x);
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; };
const eq = (a, b, msg) => { assert.deepStrictEqual(a, b, msg); passed++; };
const section = (name, fn) => { fn(); console.log(`PASS ${name}`); };

function listFiles(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...listFiles(full, base));
    else if (st.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}
function computeSourceFingerprint() {
  const files = listFiles(SRC).map(rel => {
    const full = path.join(SRC, rel);
    return { path: rel, bytes: fs.statSync(full).size, sha256: sha256File(full) };
  });
  const composite_sha256 = sha256(files.map(f => `${f.sha256}  ${f.path}\n`).join(''));
  return { composite_sha256, file_count: files.length, total_bytes: files.reduce((n, f) => n + f.bytes, 0), files };
}

const ALLOWED_STATUS = ['machine', 'machine-curated', 'machine-draft', 'pending-legal-review', 'human-approved'];
const STATUS_RANK = { 'human-approved': 4, 'pending-legal-review': 3, 'machine-draft': 2, 'machine-curated': 1, machine: 0 };
const TIER_RANK = { S: 0, A: 1, B: 2, C: 3 };
const round4 = n => Number(n.toFixed(4));
const OPTION_LETTER_RX = /(?:选|选择|故|答案[是为]?|应选|直接选)\s*[ABCD](?![A-Za-z0-9])|[ABCD]\s*(?:选项|项|说法)/;
const assertNoOptionLetter = (text, where) => assert.ok(!OPTION_LETTER_RX.test(text), `${where}: hardcodes an option letter (breaks if options shuffled): ${text}`);

// ---------- load ----------
const fingerprintPinned = readJson(ROOT, 'provenance/source-fingerprint.json');
const srcQ = readJson(SRC, 'questions.json');
const srcPractice = readJson(SRC, 'practice.json');
const srcGroups = readJson(SRC, 'groups.json');
const curMn = readJson(ROOT, 'curation/mnemonics.json');
const curGroups = readJson(ROOT, 'curation/group-labels.json');
const curHints = readJson(ROOT, 'curation/hints.json');
const curTax = readJson(ROOT, 'curation/taxonomy-decisions.json');
const curVisual = readJson(ROOT, 'curation/visual-reference.json');
const curDerived = readJson(ROOT, 'curation/derived-groups.json');
const curRuntime = readJson(ROOT, 'curation/runtime-config.json');
const curShortTips = readJson(ROOT, 'curation/short-tips.json');

const Q = readJson(ROOT, 'questions.json');
const P = readJson(ROOT, 'practice.json');
const G = readJson(ROOT, 'groups.json');
const MN = readJson(ROOT, 'mnemonics.json');
const H = readJson(ROOT, 'hints.json');
const T = readJson(ROOT, 'taxonomy.json');
const PC = readJson(ROOT, 'point-cards.json');
const RQ = readJson(ROOT, 'provenance/review-queue.json');
const RT_REVIEW = readJson(ROOT, 'runtime/review.json');
const RT_RULES = readJson(ROOT, 'runtime/rules.json');
const RT_GROUPS = readJson(ROOT, 'runtime/groups.json');
const RT_SUBS = readJson(ROOT, 'runtime/subtitles.json');
const RT_FIRST = readJson(ROOT, 'runtime/first-pass.json');
const RT_MANIFEST = readJson(ROOT, 'runtime/manifest.json');
const MANIFEST = readJson(ROOT, 'provenance/build-manifest.json');

const srcById = new Map(srcQ.map(q => [q.id, q]));
const outById = new Map(Q.map(q => [q.id, q]));

// ---------- 1. source fingerprint ----------
let SOURCE_SHA;
section('source fingerprint matches pinned provenance and ../vip-km1 is unchanged', () => {
  const cur = computeSourceFingerprint();
  eq(fingerprintPinned.algorithm, 'sha256', 'fingerprint algorithm');
  eq(fingerprintPinned.composite_sha256, cur.composite_sha256, 'pinned source composite differs from current source');
  eq(fingerprintPinned.file_count, cur.file_count, 'pinned source file count differs');
  eq(fingerprintPinned.total_bytes, cur.total_bytes, 'pinned source total bytes differs');
  eq(fingerprintPinned.files, cur.files, 'pinned per-file list differs from current source');
  SOURCE_SHA = cur.composite_sha256;
  eq(fingerprintPinned.files.length, 362, 'source files expected (README+4 json+sqlite+356 images)');
  for (const doc of [MN, H, T, PC, RQ, G, MANIFEST]) eq(doc.source?.source_sha256 ?? doc.provenance?.source_sha256, SOURCE_SHA, 'embedded source sha256');
});

// ---------- 2. source DB chapter/stage tables (read-only) ----------
const db = new DatabaseSync(path.join(SRC, 'vip.sqlite3'), { readOnly: true });
const dbChapters = db.prepare('SELECT id, mid, Str, Fid, kemu, counts FROM Chapter ORDER BY id').all().map(r => ({ ...r }));
const dbStages = db.prepare('SELECT id, name FROM PointStage ORDER BY id').all().map(r => ({ ...r }));
db.close();

// ---------- helpers: selectors + normalization ----------
function testRule(value, rule, mode = 'all') {
  if (rule == null) return true;
  const arr = Array.isArray(rule) ? rule : [rule];
  return mode === 'all' ? arr.every(r => new RegExp(r).test(value)) : arr.some(r => new RegExp(r).test(value));
}
function applySelector(x, sel) {
  if (sel.type && x.type !== sel.type) return false;
  if (sel.typeIn && !sel.typeIn.includes(x.type)) return false;
  if (sel.excludeIds && sel.excludeIds.includes(x.id)) return false;
  const opts = Object.values(x.options).join(' ');
  const text = x.question + ' ' + opts;
  if (sel.q && !testRule(x.question, sel.q, 'all')) return false;
  if (sel.notQ && testRule(x.question, sel.notQ, 'any')) return false;
  if (sel.text && !testRule(text, sel.text, 'all')) return false;
  if (sel.notText && testRule(text, sel.notText, 'any')) return false;
  if (sel.opts && !testRule(opts, sel.opts, 'all')) return false;
  if (sel.notOpts && testRule(opts, sel.notOpts, 'any')) return false;
  if (sel.detail && !testRule(x.detail_point.name, sel.detail, 'all')) return false;
  if (sel.notDetail && testRule(x.detail_point.name, sel.notDetail, 'any')) return false;
  return true;
}
const normalizeDetailName = name => name.trim().replace(/:/g, '：').replace(/：+/g, '：').replace(/--+/g, '-').replace(/\s+/g, ' ');
const extractSpans = text => [...(text ?? '').matchAll(/【([^【】]+)】/g)].map(m => m[1]);
const stripMarks = text => (text ?? '').replace(/[【】]/g, '');
const sortIds = ids => [...new Set(ids)].sort((a, b) => a - b);
const subtitleHash = q => (q.subtitle ? sha256(q.subtitle) : null);
const subtitleBundle = ids => sha256(sortIds(ids).map(id => `${id}:${subtitleHash(srcById.get(id)) ?? ''}\n`).join(''));
function cueAlignment(keys, spans) {
  if (!keys.length && !spans.length) return 'none';
  if (keys.length && !spans.length) return 'keywords-only';
  if (!keys.length && spans.length) return 'red-only';
  const covered = keys.filter(k => spans.some(s => s.includes(k) || k.includes(s)));
  if (covered.length === keys.length) return 'matched';
  return covered.length ? 'partial' : 'no-overlap';
}
function checkEnvelope(item, where, { requireQids = false } = {}) {
  ok(ALLOWED_STATUS.includes(item.review_status), `${where}: bad review_status ${item.review_status}`);
  ok(typeof item.confidence === 'number' && item.confidence >= 0 && item.confidence <= 1, `${where}: bad confidence ${item.confidence}`);
  ok(item.validation && typeof item.validation.passed === 'boolean', `${where}: missing validation.passed`);
  ok(item.provenance && item.provenance.source_sha256 === SOURCE_SHA, `${where}: bad provenance.source_sha256`);
  ok(item.provenance && item.provenance.source_dataset === 'vip-km1', `${where}: bad provenance.source_dataset`);
  if (requireQids) {
    ok(Array.isArray(item.source_question_ids) && item.source_question_ids.length > 0, `${where}: missing source_question_ids`);
    eq(item.provenance.source_subtitle_sha256, subtitleBundle(item.source_question_ids), `${where}: source subtitle bundle sha256`);
  }
}

// ---------- 3. questions.json: originals untouched, optimized envelope ----------
const inferredByQid = new Map(curTax.inferred_point_stage.map(d => [d.question_id, d]));
const overrideByDetailId = new Map(curTax.detail_point_overrides.map(d => [d.source_detail_point_id, d]));
const overrideByQid = new Map(srcQ.filter(q => overrideByDetailId.has(q.detail_point.id)).map(q => [q.id, overrideByDetailId.get(q.detail_point.id)]));
const imageSha = q => q.image ? sha256File(path.join(SRC, q.image)) : null;
const pointSrc = new Map(), stageSrc = new Map(), detailSrc = new Map();
for (const q of srcQ) {
  if (q.point) pointSrc.set(q.point.id, q.point);
  if (q.stage) stageSrc.set(q.stage.id, q.stage);
  detailSrc.set(q.detail_point.id, q.detail_point);
}
const mnOutById = new Map(MN.mnemonics.map(m => [m.id, m]));
const mnHitsByQid = new Map(srcQ.map(q => [q.id, []]));
for (const m of MN.mnemonics) for (const id of m.hit_question_ids) {
  assert.ok(mnHitsByQid.has(id), `mnemonic ${m.id} hit unknown question ${id}`);
  mnHitsByQid.get(id).push(m.id);
}
const groupLabelByCat = new Map(G.comparison_labels.map(g => [g.category, g]));
const hintCurationByQid = new Map(curHints.map(h => [h.question_id, h]));
const effectiveDetailName = (q, ov) => ov ? ov.optimized_name : normalizeDetailName(q.detail_point.name);
const resolvedPointQid = q => q.point ? { id: q.point.id, name: q.point.name, inferred: false } : { id: inferredByQid.get(q.id).set.point_id, name: pointSrc.get(inferredByQid.get(q.id).set.point_id).name, inferred: true };
const resolvedStageQid = q => q.stage ? { id: q.stage.id, name: q.stage.name, inferred: false } : { id: inferredByQid.get(q.id).set.stage_id, name: stageSrc.get(inferredByQid.get(q.id).set.stage_id).name, inferred: true };

section('questions.json: 1120 records, every original field byte-identical, only `optimized` added', () => {
  eq(Q.length, 1120, 'question count');
  eq(Q.map(q => q.id), srcQ.map(q => q.id), 'question order/ids');
  eq(outById.size, 1120, 'unique ids');
  for (let i = 0; i < Q.length; i++) {
    const out = Q[i], src = srcQ[i];
    eq(Object.keys(out), [...Object.keys(src), 'optimized'], `q${src.id} top-level keys`);
    const { optimized, ...orig } = out;
    eq(orig, src, `q${src.id} original fields modified`);
    ok(optimized.schema_version === '1.0', `q${src.id} schema_version`);
    eq(optimized.provenance.source_sha256, SOURCE_SHA, `q${src.id} source sha`);
    eq(optimized.provenance.source_question_ids, [src.id], `q${src.id} provenance ids`);
    eq(optimized.provenance.source_subtitle_present, Boolean(src.subtitle), `q${src.id} subtitle presence`);
    eq(optimized.provenance.source_subtitle_sha256, subtitleHash(src), `q${src.id} subtitle sha256`);
    eq(optimized.provenance.original_fields_untouched, true, `q${src.id} untouched flag`);
    checkEnvelope(optimized, `q${src.id}.optimized`);
    eq(optimized.mnemonic_ids, [...new Set(mnHitsByQid.get(src.id))].sort((a, b) => TIER_RANK[mnOutById.get(a).tier] - TIER_RANK[mnOutById.get(b).tier] || a.localeCompare(b)), `q${src.id} mnemonic_ids`);
    eq(optimized.visual_reference_ids, MN.visual_reference.filter(v => v.question_ids.includes(src.id)).map(v => v.id).sort(), `q${src.id} visual_reference_ids`);
    eq(optimized.derived_groups.map(g => g.id), G.derived_comparison.filter(g => g.question_ids.includes(src.id)).map(g => g.id), `q${src.id} derived_groups ids`);
    eq(optimized.subtitle_notes.map(n => n.id), curTax.subtitle_notes.filter(n => n.question_id === src.id).map(n => n.id), `q${src.id} subtitle_notes ids`);
    for (const g of optimized.derived_groups) {
      checkEnvelope(g, `q${src.id}.derived_group ${g.id}`, { requireQids: true });
      eq(g, G.derived_comparison.find(x => x.id === g.id), `q${src.id} derived group ${g.id} matches groups.json`);
    }
    for (const n of optimized.subtitle_notes) {
      checkEnvelope(n, `q${src.id}.subtitle_note ${n.id}`, { requireQids: true });
      eq(n.source_question_ids, [src.id], `q${src.id} subtitle note qids`);
      eq(n.validation.excerpt_verbatim, true, `q${src.id} subtitle note excerpt flag`);
      eq(n.validation.subtitle_untouched, true, `q${src.id} subtitle note untouched flag`);
      ok(src.subtitle.includes(n.excerpt), `q${src.id} subtitle note excerpt must exist verbatim in source subtitle`);
    }
  }
  eq(Q.filter(q => q.review_hint).length, 31, 'source review_hint count preserved');
  eq(Q.filter(q => q.optimized.provenance.source_subtitle_present).length, 1119, 'subtitle coverage preserved');
});

section('optimized.taxonomy: chapter/stage/point/detail names, 4 inferred assignments, 7 normalized names, 7732 fix', () => {
  const changed = new Set(['6分：小汽车超员50%-100%', '6分：7座以上超员20%-50%', '6分：小汽车高速上超速20%-50%', '3分：小汽车一般道路超速20%-50%', '1分：校车一般道路超速10%-20%', '最高速度30：特殊道路：冰雪路', '200-2000罚款：超速50%']);
  let inferredCount = 0, changedSeen = new Set();
  for (const q of srcQ) {
    const t = outById.get(q.id).optimized.taxonomy;
    checkEnvelope(t, `q${q.id}.taxonomy`, { requireQids: true });
    eq(t.source_question_ids, [q.id], `q${q.id}.taxonomy qids`);
    eq(t.chapter, { id: q.chapter.id, name: q.chapter.Str }, `q${q.id} chapter`);
    const rp = resolvedPointQid(q), rs = resolvedStageQid(q);
    eq(t.point, rp, `q${q.id} point`);
    eq(t.stage, rs, `q${q.id} stage`);
    if (q.point || q.stage) eq([t.point.inferred, t.stage.inferred], [false, false], `q${q.id} unexpected inference`);
    else {
      inferredCount++;
      eq([t.point.inferred, t.stage.inferred], [true, true], `q${q.id} inference flags`);
      eq(t.point.id, inferredByQid.get(q.id).set.point_id, `q${q.id} inferred point id`);
      eq(t.stage.id, inferredByQid.get(q.id).set.stage_id, `q${q.id} inferred stage id`);
      eq(t.validation.inferred_fields, ['stage', 'point'], `q${q.id} inferred_fields`);
      eq(t.taxonomy_decision_ref, `inferred-${q.id}`, `q${q.id} decision ref`);
    }
    const ov = overrideByQid.get(q.id);
    const expectedName = effectiveDetailName(q, ov);
    eq(t.detail_point.name, expectedName, `q${q.id} detail name`);
    eq(t.detail_point.id, q.detail_point.id, `q${q.id} detail id`);
    eq(t.detail_point.corrected, Boolean(ov), `q${q.id} corrected flag`);
    eq(t.detail_point.normalized, expectedName !== q.detail_point.name, `q${q.id} normalized flag`);
    eq(t.detail_point.canonical_key, expectedName, `q${q.id} canonical_key`);
    eq(t.source_detail_name, q.detail_point.name, `q${q.id} source_detail_name`);
    if (changed.has(expectedName)) changedSeen.add(expectedName);
    if (expectedName !== q.detail_point.name && !ov) eq(t.validation.corrected_fields, ['detail_point.name(normalized)'], `q${q.id} corrected_fields`);
    if (ov) eq(t.validation.corrected_fields, ['detail_point.name'], `q${q.id} override fields`);
  }
  eq(inferredCount, 4, 'exactly 4 inferred questions');
  eq(changedSeen.size, 7, 'all 7 normalized names applied');
  const q7732 = outById.get(7732).optimized.taxonomy;
  eq([q7732.detail_point.id, q7732.detail_point.name, q7732.detail_point.corrected, q7732.source_detail_name], [49592, '安全头枕：头枕中心支撑头部', true, '安全带：起步前系好安全带'], '7732 fix');
  // 48684 typo override applies to all 4 questions sharing that detail id
  for (const id of [356, 33636, 33639, 33681]) {
    const t = outById.get(id).optimized.taxonomy;
    eq([t.detail_point.id, t.detail_point.name, t.detail_point.corrected, t.source_detail_name], [48684, '12分：高速、城快路上倒车、逆行、掉头、穿越中央分隔带', true, '12分：高速、城快路上上倒车、逆行、掉头、穿越中央分隔带'], `q${id} 48684 typo fix`);
    eq(t.taxonomy_decision_ref, 'detail-override-48684', `q${id} 48684 decision ref`);
    eq(t.provenance.source_sha256, SOURCE_SHA, `q${id} 48684 source sha`);
  }
  eq(Q.find(q => q.id === 281).optimized.taxonomy.detail_point.name, '7年以上逃逸或情节恶劣', 'pending 281 correction must NOT be applied to taxonomy');
  eq(Q.find(q => q.id === 33721).optimized.taxonomy.detail_point.name, '12分：轻微伤事故后逃逸，不构成犯罪', 'pending 33721 correction must NOT be applied to taxonomy');
});

section('optimized.cues: union of keywords and 【】 spans, red_question alignment', () => {
  let kwN = 0, redN = 0, bothN = 0;
  for (const q of srcQ) {
    const c = outById.get(q.id).optimized.cues;
    checkEnvelope(c, `q${q.id}.cues`, { requireQids: true });
    eq(c.source_question_ids, [q.id], `q${q.id} cues qids`);
    eq(stripMarks(q.red_question ?? q.question), q.question, `q${q.id} red_question mismatch`);
    const spans = extractSpans(q.red_question), keys = q.keywords ?? [];
    const terms = []; for (const t of [...keys, ...spans]) if (!terms.includes(t)) terms.push(t);
    eq(c.terms, terms, `q${q.id} cue terms`);
    eq(c.keyword_terms, keys, `q${q.id} keyword_terms`);
    eq(c.red_spans, spans, `q${q.id} red_spans`);
    eq(c.alignment, cueAlignment(keys, spans), `q${q.id} alignment`);
    eq(c.validation.passed, true, `q${q.id} cues validation`);
    if (keys.length) kwN++; if (spans.length) redN++; if (keys.length && spans.length) bothN++;
  }
  eq([kwN, redN, bothN], [288, 547, 282], 'keyword/red/both counts');
});

section('optimized.group, hint_curated, draft_corrections and aggregate status', () => {
  let hintN = 0, corrN = 0, groupQN = 0;
  for (const q of srcQ) {
    const opt = outById.get(q.id).optimized;
    // group
    if (q.comparison_group != null) {
      groupQN++;
      ok(opt.group, `q${q.id} missing optimized.group`);
      checkEnvelope(opt.group, `q${q.id}.group`, { requireQids: true });
      const lab = groupLabelByCat.get(q.comparison_group);
      eq([opt.group.category, opt.group.title, opt.group.distinction, opt.group.curated], [q.comparison_group, lab.title, lab.distinction, lab.curated], `q${q.id} group label`);
      eq(opt.group.source_question_ids, lab.question_ids, `q${q.id} group provenance qids`);
      ok(opt.group.source_question_ids.includes(q.id), `q${q.id} not in own group source ids`);
    } else eq(opt.group, null, `q${q.id} unexpected group`);
    // hint
    if (q.review_hint) {
      hintN++;
      ok(opt.hint_curated && opt.hint_meta, `q${q.id} missing hint_curated/hint_meta`);
      const h = hintCurationByQid.get(q.id);
      eq(opt.hint_curated, h.hint_curated, `q${q.id} hint text`);
      checkEnvelope(opt.hint_meta, `q${q.id}.hint_meta`, { requireQids: true });
      eq([opt.hint_meta.basis, opt.hint_meta.source_review_hint, opt.hint_meta.source_review_hint_source, opt.hint_meta.source_subtitle_used], [h.basis, q.review_hint, q.review_hint_source, Boolean(q.subtitle)], `q${q.id} hint meta`);
      eq(opt.hint_meta.validation.source_review_hint, q.review_hint, `q${q.id} hint validation source`);
      eq(opt.hint_meta.review_status, h.review_status, `q${q.id} hint status`);
      eq(opt.hint_meta.confidence, h.confidence, `q${q.id} hint confidence`);
    } else eq([opt.hint_curated, opt.hint_meta], [null, null], `q${q.id} unexpected hint`);
    // draft corrections
    const expectedCorrs = curTax.draft_corrections.filter(c => c.question_id === q.id);
    eq(opt.draft_corrections.map(c => c.id), expectedCorrs.map(c => c.id), `q${q.id} draft corrections`);
    for (const c of opt.draft_corrections) {
      corrN++;
      checkEnvelope(c, `q${q.id}.correction`, { requireQids: true });
      const src = expectedCorrs.find(x => x.id === c.id);
      eq([c.original, c.proposed, c.review_status, c.confidence, c.validation.passed], [src.original, src.proposed, src.review_status, src.confidence, src.validation.passed], `correction ${c.id}`);
    }
    // aggregate (derived comparison groups and subtitle notes are part of the envelope)
    const parts = [opt.taxonomy, opt.cues, opt.group, ...opt.derived_groups, opt.hint_meta, ...opt.draft_corrections, ...opt.subtitle_notes].filter(Boolean);
    const status = parts.reduce((s, p) => STATUS_RANK[p.review_status] > STATUS_RANK[s] ? p.review_status : s, 'machine');
    const conf = round4(Math.min(...parts.map(p => p.confidence)));
    eq(opt.review_status, status, `q${q.id} aggregate status`);
    eq(opt.confidence, conf, `q${q.id} aggregate confidence`);
    eq(opt.validation.passed, parts.every(p => p.validation.passed !== false), `q${q.id} aggregate validation`);
    eq(opt.validation.items, parts.length, `q${q.id} aggregate item count`);
  }
  eq([groupQN, hintN, corrN], [351, 31, 2], 'grouped/hinted/corrected question counts');
  const q281 = outById.get(281).optimized;
  eq([q281.review_status, q281.confidence, q281.validation.passed, q281.validation.pending], ['pending-legal-review', 0.6, false, ['draft-281-sentencing']], '281 aggregate');
  const q33721 = outById.get(33721).optimized;
  eq([q33721.review_status, q33721.confidence, q33721.validation.passed, q33721.validation.pending], ['pending-legal-review', 0.7, false, ['draft-33721-scoring']], '33721 aggregate');
  eq(q33721.draft_corrections[0].proposed, '6分：轻微伤事故后逃逸，不构成犯罪', '33721 proposed scoring');
  const q33676 = outById.get(33676).optimized;
  eq([q33676.review_status, q33676.confidence, q33676.validation.passed, q33676.validation.pending], ['machine-draft', 0.99, true, []], '33676 subtitle-note aggregate');
  eq([q33676.subtitle_notes.length, q33676.subtitle_notes[0].id], [1, 'subtitle-33676-option-letter'], '33676 subtitle note');
  ok(q33676.subtitle_notes[0].excerpt.includes('D选项'), '33676 note excerpt');
  ok(q33676.subtitle_notes[0].issue.includes('A 正确 / B 错误'), '33676 note issue');
  eq(outById.get(7732).optimized.hint_curated.includes('安全头枕'), true, '7732 hint mentions headrest');
});

// ---------- 4. practice.json ----------
section('practice.json: 1120 answer-free prompts identical to source practice (no taxonomy metadata)', () => {
  eq(P.length, 1120, 'practice count');
  const EXTRA_KEYS = new Set(['optimized', 'taxonomy', 'point', 'stage', 'chapter', 'point_name', 'stage_name', 'chapter_name', 'answer', 'answer_text', 'answer_index', 'subtitle', 'review_hint', 'review_hint_source', 'hint_curated', 'hint_meta', 'keywords', 'red_question', 'cues', 'group', 'mnemonic_ids', 'visual_reference_ids', 'draft_corrections', 'subtitle_notes', 'derived_groups', 'confuse', 'red_content', 'content', 'explanation', 'comparison_group', 'raw', 'detail_point', 'detail_point_id', 'detail_point_name', 'canonical_key', 'corrected', 'normalized', 'source_detail_name']);
  const walk = (v, where) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, val] of Object.entries(v)) {
      assert.ok(!EXTRA_KEYS.has(k), `answer-bearing/extra key "${k}" leaked into practice.json at ${where}`);
      assert.ok(!/detail/i.test(k), `detail-point key "${k}" leaked into practice.json at ${where}`);
      walk(val, `${where}.${k}`);
    }
  };
  walk(P, 'practice');
  for (let i = 0; i < P.length; i++) {
    const p = P[i], s = srcPractice[i];
    eq(Object.keys(p), ['id', 'type', 'question', 'options', 'image'], `practice[${i}] keys`);
    eq(p, s, `practice[${i}] equals source practice`);
  }
  // Spot-check the previously leaking examples: their conclusion text must not appear anywhere in practice.json
  const practiceText = JSON.stringify(P);
  for (const s of ['逃逸犯罪终生不得重新取得驾驶证', '9分：未取得资格驾驶校车', '违法行为：没系安全带', '安全头枕：头枕中心支撑头部']) {
    ok(!practiceText.includes(s), `practice.json still contains conclusory detail point: ${s}`);
  }
  for (const k of ['"optimized"', '"taxonomy"', '"point"', '"detail_point"']) {
    ok(!practiceText.includes(k), `practice.json still contains metadata key ${k}`);
  }
});

// ---------- 5. images ----------
section('images/: exact mirror of source images (356 files, sha256 equal)', () => {
  const srcImgs = fs.readdirSync(path.join(SRC, 'images')).filter(n => fs.statSync(path.join(SRC, 'images', n)).isFile()).sort();
  const outImgs = fs.readdirSync(path.join(ROOT, 'images')).filter(n => fs.statSync(path.join(ROOT, 'images', n)).isFile()).sort();
  eq(outImgs, srcImgs, 'image file list');
  eq(outImgs.length, 356, 'image count');
  const pinnedMap = new Map(fingerprintPinned.files.map(f => [f.path, f.sha256]));
  for (const n of outImgs) {
    eq(sha256File(path.join(ROOT, 'images', n)), pinnedMap.get(`images/${n}`), `image ${n} hash`);
  }
  const refs = new Set(srcQ.map(q => q.image).filter(Boolean));
  eq(refs.size, 356, 'referenced image count');
  for (const r of refs) ok(fs.existsSync(path.join(ROOT, r)), `referenced image missing ${r}`);
});

// ---------- 6. mnemonics.json ----------
section('mnemonics.json: 27 validated mnemonics, independent re-evaluation, tier integrity; 4 visual references', () => {
  eq(MN.mnemonics.length, 27, 'mnemonic count');
  eq(new Set(MN.mnemonics.map(m => m.id)).size, 27, 'mnemonic unique ids');
  eq(MN.stats.by_tier, { S: 6, A: 11, B: 7, C: 3 }, 'tier counts');
  eq(MN.source.source_sha256, SOURCE_SHA, 'mnemonics source sha');
  eq(MN.provenance.source_subtitle_sha256, subtitleBundle(srcQ.map(q => q.id)), 'mnemonics subtitle bundle');
  eq(MN.tier_meanings && Object.keys(MN.tier_meanings).sort(), ['A', 'B', 'C', 'S'], 'tier meanings');
  ok(MN.review_policy.includes('detail'), 'review policy mentions detail-selector ban');
  ok(MN.review_policy.includes('>=5') && MN.review_policy.includes('>=3'), 'review policy states S/A minimum samples');
  const curById = new Map(curMn.map(m => [m.id, m]));
  eq(curMn.length, 27, 'curation mnemonic count');
  const MIN_SELECTED = { S: 5, A: 3 };
  for (const m of MN.mnemonics) {
    const c = curById.get(m.id);
    ok(c, `mnemonic ${m.id} not in curation`);
    eq([m.tier, m.phrase, m.explanation, m.applicability, m.caveats, m.cues, m.checks], [c.tier, c.phrase, c.explanation, c.applicability, c.caveats, c.cues, c.checks], `mnemonic ${m.id} curation fields`);
    new RegExp(m.cues);
    checkEnvelope(m, `mnemonic ${m.id}`, { requireQids: true });
    for (const chk of m.checks) {
      ok(chk.apply.detail == null && chk.apply.notDetail == null, `mnemonic ${m.id}.${chk.id} uses a circular detail selector`);
    }
    // independent re-evaluation (including single-choice option uniqueness)
    const sel = new Set(), hit = new Set(), uniqueSet = new Set(), exc = [], ambiguities = [], byCheck = [];
    for (const chk of m.checks) {
      let s = 0, h = 0, choiceHit = 0, uniqueChoice = 0, amb = 0;
      for (const q of srcQ) {
        if (!applySelector(q, chk.apply)) continue;
        s++; sel.add(q.id);
        if (testRule(q.answer_text, chk.predict, 'all')) {
          h++; hit.add(q.id);
          if (q.type === '单选题') {
            choiceHit++;
            const matchingOptions = Object.entries(q.options).filter(([, v]) => testRule(v, chk.predict, 'all')).map(([k]) => k);
            if (matchingOptions.length === 1 && matchingOptions[0] === q.answer) { uniqueChoice++; uniqueSet.add(q.id); }
            else { amb++; ambiguities.push({ question_id: q.id, check_id: chk.id, answer: q.answer, matching_options: matchingOptions }); }
          }
        } else exc.push({ question_id: q.id, check_id: chk.id, answer_text: q.answer_text });
      }
      ok(s > 0, `mnemonic ${m.id}.${chk.id} selects 0 questions (dead check)`);
      byCheck.push({ id: chk.id, selected: s, hits: h, exceptions: s - h, choice_hits: choiceHit, unique_choice_hits: uniqueChoice, ambiguous: amb });
    }
    const selected = sortIds([...sel]), hits = sortIds([...hit]);
    const accuracy = sel.size ? round4(hit.size / sel.size) : 0;
    const choiceHitIds = [...hit].filter(id => srcById.get(id).type === '单选题');
    const ambiguousQids = new Set(ambiguities.map(a => a.question_id));
    const uniqueChoiceCount = choiceHitIds.filter(id => uniqueSet.has(id) && !ambiguousQids.has(id)).length;
    const uniqueAccuracy = choiceHitIds.length ? round4(uniqueChoiceCount / choiceHitIds.length) : 0;
    const minReq = MIN_SELECTED[m.tier] ?? 1;
    eq(m.stats, { selected_count: sel.size, hit_count: hit.size, exception_count: exc.length, accuracy, choice_hit_count: choiceHitIds.length, unique_choice_hit_count: uniqueChoiceCount, ambiguous_count: ambiguousQids.size, unique_accuracy: uniqueAccuracy, by_check: byCheck }, `mnemonic ${m.id} stats`);
    eq(m.selected_question_ids, selected, `mnemonic ${m.id} selected ids`);
    eq(m.hit_question_ids, hits, `mnemonic ${m.id} hit ids`);
    eq(m.source_question_ids, hits, `mnemonic ${m.id} source ids`);
    eq(m.exceptions, exc, `mnemonic ${m.id} exceptions`);
    eq(m.ambiguities, ambiguities, `mnemonic ${m.id} ambiguities`);
    eq(m.validation.choice_hits, choiceHitIds.length, `mnemonic ${m.id} validation choice_hits`);
    eq(m.validation.unique_choice_hits, uniqueChoiceCount, `mnemonic ${m.id} validation unique_choice_hits`);
    eq(m.validation.ambiguous_choices, ambiguousQids.size, `mnemonic ${m.id} validation ambiguous_choices`);
    eq(m.validation.unique_accuracy, uniqueAccuracy, `mnemonic ${m.id} validation unique_accuracy`);
    eq(m.validation.ambiguity_allowed, m.tier === 'C', `mnemonic ${m.id} validation ambiguity_allowed`);
    if (m.tier === 'C') {
      ok(exc.length > 0, `tier C mnemonic ${m.id} must record at least one exception`);
      eq(m.confidence, accuracy, `tier C confidence ${m.id}`);
      eq(m.validation.exceptions_allowed, true, `tier C exceptions_allowed ${m.id}`);
    } else {
      eq(exc.length, 0, `tier ${m.tier} mnemonic ${m.id} has exceptions`);
      eq(ambiguities.length, 0, `tier ${m.tier} mnemonic ${m.id} has ambiguous single-choice hits`);
      eq(m.confidence, { S: 0.95, A: 0.9, B: 0.85 }[m.tier], `confidence ${m.id}`);
      eq(m.validation.zero_exception, true, `zero_exception ${m.id}`);
      eq(m.validation.exceptions_allowed, false, `exceptions_allowed ${m.id}`);
      if (m.tier === 'S') ok(sel.size >= 5, `tier S mnemonic ${m.id} has only ${sel.size} selected questions (<5)`);
      if (m.tier === 'A') ok(sel.size >= 3, `tier A mnemonic ${m.id} has only ${sel.size} selected questions (<3)`);
    }
    eq(m.review_status, 'machine-curated', `mnemonic ${m.id} status`);
    eq(m.validation.passed, true, `mnemonic ${m.id} validation`);
    eq(m.validation.selector_uses_detail, false, `mnemonic ${m.id} selector_uses_detail`);
    eq(m.validation.zero_selected_checks, 0, `mnemonic ${m.id} zero_selected_checks`);
    eq(m.validation.min_selected_required, minReq, `mnemonic ${m.id} min_selected_required`);
  }
  eq(MN.stats.questions_with_hits, new Set(MN.mnemonics.flatMap(m => m.hit_question_ids)).size, 'questions_with_hits');
  eq(MN.stats.total_hits, MN.mnemonics.reduce((n, m) => n + m.hit_question_ids.length, 0), 'total_hits');
  eq(MN.stats.total_exceptions, MN.mnemonics.reduce((n, m) => n + m.exceptions.length, 0), 'total_exceptions');
  eq(MN.stats.total_ambiguous, 0, 'total_ambiguous concrete');
  eq(MN.stats.total_ambiguous, MN.mnemonics.reduce((n, m) => n + m.ambiguities.length, 0), 'total_ambiguous');
  eq(MN.stats.tier_c_with_exceptions, 3, 'tier_c_with_exceptions');
  eq(MN.stats.visual_reference, 4, 'visual_reference stat');
  eq(MN.stats.questions_with_hits, 182, 'questions_with_hits concrete');
  eq(MN.stats.total_hits, 191, 'total_hits concrete');
  eq(MN.stats.coverage_ratio, round4(MN.stats.questions_with_hits / 1120), 'coverage ratio');
  eq(MN.stats.coverage_ratio, 0.1625, 'coverage ratio concrete');
  // the four formerly circular entries must be gone from the validated mnemonic list
  const mnIds = new Set(MN.mnemonics.map(m => m.id));
  for (const id of ['wiper-fan-long', 'pedal-order', 'front-engine-rear-trunk', 'city5-road7']) ok(!mnIds.has(id), `circular mnemonic ${id} still in mnemonics`);
  // weak tiers demoted
  eq(MN.mnemonics.find(m => m.id === 'juyi-xing-end').tier, 'B', 'juyi-xing-end demoted');
  for (const id of ['right-side-first', 'mountain-yield', 'turn-yield', 'age-c6']) eq(MN.mnemonics.find(m => m.id === id).tier, 'B', `${id} small sample demoted`);
  for (const id of ['vis-145', 'vis-52', 'fog-lights']) eq(MN.mnemonics.find(m => m.id === id).tier, 'A', `${id} below 5 samples moved to A`);
  // visual reference entries
  eq(MN.visual_reference.length, 4, 'visual reference count');
  eq(MN.visual_reference.map(v => v.id), curVisual.map(v => v.id), 'visual reference ids/order');
  for (const v of MN.visual_reference) {
    checkEnvelope(v, `visual reference ${v.id}`, { requireQids: true });
    const c = curVisual.find(x => x.id === v.id);
    ok(c, `visual reference ${v.id} missing curation`);
    eq([v.phrase, v.explanation, v.applicability, v.caveats, v.reason], [c.phrase, c.explanation, c.applicability, c.caveats, c.reason], `visual reference ${v.id} curation fields`);
    eq(v.question_ids, sortIds(c.question_ids), `visual reference ${v.id} qids`);
    eq(v.source_question_ids, v.question_ids, `visual reference ${v.id} source ids`);
    eq([v.review_status, v.confidence], [c.review_status, c.confidence], `visual reference ${v.id} status/confidence`);
    eq([v.validation.text_validated, v.validation.circular_selector_removed, v.validation.passed], [false, true, true], `visual reference ${v.id} validation flags`);
    eq(v.validation.question_count, v.question_ids.length, `visual reference ${v.id} question count`);
    eq(v.validation.with_subtitle, v.question_ids.filter(id => srcById.get(id).subtitle).length, `visual reference ${v.id} subtitle count`);
  }
});

// ---------- 7. groups.json ----------
section('groups.json: source arrays identical; 134 labels + 12 derived comparison groups', () => {
  for (const k of ['featured', 'special', 'secret_papers', 'comparison']) eq(G[k], srcGroups[k], `groups.${k} modified`);
  eq(G.comparison_labels.length, 134, 'label count');
  eq(G.comparison_labels.map(g => g.category), [...G.comparison_labels.map(g => g.category)].sort((a, b) => a - b), 'labels sorted by category');
  const srcCmp = new Map(srcGroups.comparison.map(g => [g.category, g]));
  const curByCat = new Map(curGroups.map(g => [g.category, g]));
  eq(new Set(G.comparison_labels.map(g => g.category)).size, 134, 'unique label categories');
  for (const lab of G.comparison_labels) {
    const sc = srcCmp.get(lab.category), cc = curByCat.get(lab.category);
    ok(sc && cc, `label category ${lab.category} missing in source/curation`);
    checkEnvelope(lab, `group ${lab.category}`, { requireQids: true });
    eq([lab.title, lab.distinction, lab.curated], [cc.title, cc.distinction, cc.curated], `group ${lab.category} curation mismatch`);
    eq(lab.question_ids, sortIds(sc.question_ids), `group ${lab.category} members`);
    eq(lab.source_question_ids, lab.question_ids, `group ${lab.category} source ids`);
    eq(lab.review_status, 'machine-curated', `group ${lab.category} status`);
    eq(lab.confidence, cc.curated ? 0.85 : 0.8, `group ${lab.category} confidence`);
    eq(lab.validation.member_count, sc.question_ids.length, `group ${lab.category} validation member_count`);
  }
  eq(G.stats, {
    comparison_groups: 134, comparison_labeled: 134,
    comparison_questions: new Set(srcGroups.comparison.flatMap(g => g.question_ids)).size,
    curated_labels: curGroups.filter(g => g.curated).length, auto_labels: curGroups.filter(g => !g.curated).length,
    derived_groups: 12, derived_questions: 24
  }, 'groups stats');
  eq(G.stats.comparison_questions, 351, 'comparison question count');
  eq(G.stats.curated_labels + G.stats.auto_labels, 134, 'curated+auto');
  // derived comparison groups (supplemental; original comparison array must stay byte-identical, checked above)
  eq(G.derived_comparison.length, 12, 'derived group count');
  eq(G.derived_comparison.length, curDerived.length, 'derived group curation count');
  eq(G.derived_comparison.map(g => g.id), curDerived.map(g => g.id), 'derived group ids/order');
  const derivedQ = new Set();
  for (const g of G.derived_comparison) {
    const c = curDerived.find(x => x.id === g.id);
    ok(c, `derived group ${g.id} missing curation`);
    checkEnvelope(g, `derived group ${g.id}`, { requireQids: true });
    eq([g.kind, g.title, g.distinction, g.basis], [c.kind, c.title, c.distinction, c.basis], `derived group ${g.id} curation fields`);
    eq(g.tip, c.tip, `derived group ${g.id} tip`);
    assertNoOptionLetter(g.title, `derived group ${g.id}.title`);
    assertNoOptionLetter(g.distinction, `derived group ${g.id}.distinction`);
    eq(g.question_ids, sortIds(c.question_ids), `derived group ${g.id} members`);
    eq(g.source_question_ids, g.question_ids, `derived group ${g.id} source ids`);
    eq([g.review_status, g.confidence], ['machine-curated', 0.9], `derived group ${g.id} status`);
    eq(g.validation.passed, true, `derived group ${g.id} validation`);
    eq(g.validation.member_count, g.question_ids.length, `derived group ${g.id} member_count`);
    eq(g.validation.images_distinct, true, `derived group ${g.id} images_distinct`);
    const qs = g.question_ids.map(id => srcById.get(id));
    const hashes = {};
    for (const q of qs) { ok(q.image, `derived group ${g.id} member ${q.id} has no image`); hashes[q.id] = imageSha(q); }
    eq(g.validation.image_sha256, hashes, `derived group ${g.id} image hashes`);
    eq(new Set(Object.values(hashes)).size, qs.length, `derived group ${g.id} images not distinct`);
    const textIdentical = qs.every(q => q.question === qs[0].question && JSON.stringify(q.options) === JSON.stringify(qs[0].options) && q.type === qs[0].type);
    const sameStemAndType = qs.every(q => q.question === qs[0].question && q.type === qs[0].type);
    const optionSets = qs.map(q => Object.values(q.options).sort().join('\u0001'));
    const sameOptionSet = optionSets.every(s => s === optionSets[0]);
    const reorderedOptions = sameStemAndType && sameOptionSet && !textIdentical;
    eq(g.validation.text_identical, textIdentical, `derived group ${g.id} text_identical`);
    eq(g.validation.options_reordered, reorderedOptions, `derived group ${g.id} options_reordered`);
    if (c.kind === 'identical-text-image-contrast') eq(textIdentical, true, `derived group ${g.id} identical-text kind matches text equality`);
    else if (c.kind === 'reordered-options-image-contrast') eq(reorderedOptions, true, `derived group ${g.id} reordered-options kind matches reordered options`);
    else eq(textIdentical, false, `derived group ${g.id} near-identical kind is not text-identical`);
    for (const id of g.question_ids) derivedQ.add(id);
  }
  eq(derivedQ.size, 24, 'derived group distinct question count');
  eq(G.derived_comparison.find(g => g.id === 'derived-2635-2636').question_ids, [2635, 2636], '2635/2636 derived group');
  for (const [a, b] of [[440, 441], [924, 925], [938, 939], [7777, 7778], [33462, 909], [2572, 2574]]) {
    ok(G.derived_comparison.some(g => g.question_ids.includes(a) && g.question_ids.includes(b)), `identical-text image pair ${a}/${b} missing from derived groups`);
  }
  for (const [a, b] of [[676, 677], [401, 402], [906, 907], [657, 180002], [7752, 7818]]) {
    ok(G.derived_comparison.some(g => g.question_ids.includes(a) && g.question_ids.includes(b)), `reordered-options image pair ${a}/${b} missing from derived groups`);
  }
  // membership consistency for every question
  for (const q of srcQ) {
    const opt = outById.get(q.id).optimized;
    const optGroup = opt.group;
    if (q.comparison_group != null) ok(optGroup && optGroup.category === q.comparison_group, `q${q.id} comparison_group category`);
    else eq(optGroup, null, `q${q.id} should have no group`);
    eq(opt.derived_groups.map(g => g.id), G.derived_comparison.filter(g => g.question_ids.includes(q.id)).map(g => g.id), `q${q.id} derived_groups membership`);
  }
});

// ---------- 8. hints ----------
section('hints.json: 31 curated hints cover exactly the source review_hint questions', () => {
  eq(H.count, 31, 'hints count');
  eq(H.items.length, 31, 'hints items length');
  eq(sortIds(H.items.map(x => x.question_id)), sortIds(srcQ.filter(q => q.review_hint).map(q => q.id)), 'hint question ids');
  eq(H.source.source_sha256, SOURCE_SHA, 'hints source sha');
  for (const h of H.items) {
    const q = outById.get(h.question_id);
    ok(q.review_hint, `hint ${h.question_id} has no source review_hint`);
    checkEnvelope(h, `hint ${h.question_id}`, { requireQids: true });
    eq(h.source_question_ids, [h.question_id], `hint ${h.question_id} qids`);
    eq(h.original_review_hint, q.review_hint, `hint ${h.question_id} original`);
    eq(h.original_review_hint_source, q.review_hint_source, `hint ${h.question_id} original source`);
    eq(h.hint_curated, q.optimized.hint_curated, `hint ${h.question_id} text vs questions.json`);
    const c = hintCurationByQid.get(h.question_id);
    ok(c, `hint ${h.question_id} missing from curation`);
    eq([h.hint_curated, h.basis, h.review_status, h.confidence], [c.hint_curated, c.basis, c.review_status, c.confidence], `hint ${h.question_id} curation mismatch`);
    eq(h.source_review_hint, q.review_hint, `hint ${h.question_id} review hint copy`);
    eq(h.source_subtitle_used, Boolean(q.subtitle), `hint ${h.question_id} subtitle used flag`);
    ok(h.hint_curated.length >= 12, `hint ${h.question_id} too short`);
    assertNoOptionLetter(h.hint_curated, `hint ${h.question_id}.hint_curated`);
    eq(OPTION_LETTER_RX.test(q.optimized.hint_curated), false, `q${h.question_id} hint hardcodes option letter`);
  }
  // previously letter-bearing hints now refer to option text instead
  const fixedHints = [225522, 325917, 330783, 24752, 33868, 7732, 221542].map(id => H.items.find(h => h.question_id === id));
  for (const h of fixedHints) {
    ok(h, 'fixed hint missing');
    ok(!OPTION_LETTER_RX.test(h.hint_curated), `fixed hint ${h.question_id} still has option letter`);
    ok(h.hint_curated.includes('“') && h.hint_curated.includes('”'), `fixed hint ${h.question_id} should quote option text`);
  }
  ok(H.items.find(h => h.question_id === 225522).hint_curated.includes('后风窗玻璃刮水器及洗涤器'), '225522 hint quotes option text');
  ok(H.items.find(h => h.question_id === 7732).hint_curated.includes('头枕正对驾驶人的颈椎'), '7732 hint quotes wrong statement');
});

// ---------- 9. taxonomy.json ----------
section('taxonomy.json: chapters/stages/points recomputed, 26 chapters (5 active + 21 empty), declared counts flagged', () => {
  eq(T.source.source_sha256, SOURCE_SHA, 'taxonomy source sha');
  eq(T.review_status, 'machine', 'taxonomy status');
  eq(T.provenance.source_subtitle_sha256, subtitleBundle(srcQ.map(q => q.id)), 'taxonomy subtitle bundle');
  eq(T.chapters.length, 26, 'chapter total');
  eq(dbChapters.length, 26, 'db chapter total');
  eq(T.chapters_active, [1, 2, 3, 4, 364], 'active chapter ids');
  eq(T.chapters_empty.length, 21, 'empty chapter count');
  const chapterActual = new Map(), stageActual = new Map(), pointActual = new Map();
  for (const q of srcQ) {
    const t = outById.get(q.id).optimized.taxonomy;
    chapterActual.set(t.chapter.id, (chapterActual.get(t.chapter.id) ?? 0) + 1);
    stageActual.set(t.stage.id, (stageActual.get(t.stage.id) ?? 0) + 1);
    pointActual.set(t.point.id, (pointActual.get(t.point.id) ?? 0) + 1);
  }
  let declaredSum = 0, actualSum = 0;
  for (let i = 0; i < T.chapters.length; i++) {
    const c = T.chapters[i], d = dbChapters[i];
    eq([c.id, c.mid, c.name, c.fid, c.kemu, c.declared_count], [d.id, d.mid, d.Str, d.Fid, d.kemu, d.counts], `chapter ${c.id} source columns`);
    const actual = chapterActual.get(c.id) ?? 0;
    eq(c.actual_count, actual, `chapter ${c.id} actual count`);
    eq(c.count_delta, actual - d.counts, `chapter ${c.id} delta`);
    eq(c.count_matches_declared, actual === d.counts, `chapter ${c.id} count_matches`);
    eq(c.empty, actual === 0, `chapter ${c.id} empty`);
    declaredSum += c.declared_count; actualSum += c.actual_count;
    if (actual === 0) eq(c.stage_breakdown.length + c.point_breakdown.length, 0, `empty chapter ${c.id} breakdown`);
    else {
      eq(c.stage_breakdown.reduce((n, x) => n + x.count, 0), actual, `chapter ${c.id} stage breakdown sum`);
      eq(c.point_breakdown.reduce((n, x) => n + x.count, 0), actual, `chapter ${c.id} point breakdown sum`);
    }
  }
  eq(actualSum, 1120, 'actual chapter count sum');
  eq(declaredSum, dbChapters.reduce((n, c) => n + c.counts, 0), 'declared sum equals DB counts sum');
  eq(T.stats.declared_chapter_count_sum, declaredSum, 'stats declared sum');
  eq(T.stats.actual_chapter_count_sum, actualSum, 'stats actual sum');
  eq([T.stats.chapters_total, T.stats.chapters_active, T.stats.chapters_empty], [26, 5, 21], 'stats chapter counts');
  eq(T.stats.questions, 1120, 'stats questions');

  // stages
  eq(T.stages.length, 23, 'stages total');
  eq(dbStages.length, 23, 'db stages total');
  for (let i = 0; i < T.stages.length; i++) {
    const s = T.stages[i];
    eq([s.id, s.name], [dbStages[i].id, dbStages[i].name], `stage ${s.id} source`);
    eq(s.question_count, stageActual.get(s.id) ?? 0, `stage ${s.id} count`);
    ok(s.question_count > 0, `stage ${s.id} unused`);
    eq(s.source_question_ids, sortIds(srcQ.filter(q => outById.get(q.id).optimized.taxonomy.stage.id === s.id).map(q => q.id)), `stage ${s.id} qids`);
    eq(s.chapter_breakdown.reduce((n, x) => n + x.count, 0), s.question_count, `stage ${s.id} chapter breakdown sum`);
    eq(s.point_breakdown.reduce((n, x) => n + x.count, 0), s.question_count, `stage ${s.id} point breakdown sum`);
    eq(s.primary_chapter.id, s.chapter_breakdown[0].chapter_id, `stage ${s.id} primary chapter`);
  }
  eq(T.stats.stages_total, 23, 'stats stages_total');
  eq(T.stats.stages_used, 23, 'stats stages_used');
  eq(T.chapter_stage_crosswalk.length, 23, 'crosswalk length');
  eq(T.chapter_stage_crosswalk.reduce((n, x) => n + x.total, 0), 1120, 'crosswalk sum');
  for (const x of T.chapter_stage_crosswalk) eq(x.total, stageActual.get(x.stage_id), `crosswalk stage ${x.stage_id}`);

  // points
  eq(T.points.length, 68, 'points total');
  eq(new Set(T.points.map(p => p.id)).size, 68, 'points unique ids');
  for (const p of T.points) {
    const src = pointSrc.get(p.id);
    ok(src, `point ${p.id} not in source`);
    eq([p.name, p.stage_id, p.stage_name], [src.name, src.pid, stageSrc.get(src.pid).name], `point ${p.id} source mapping`);
    eq(p.question_count, pointActual.get(p.id) ?? 0, `point ${p.id} count`);
    eq(p.content_sha256, sha256(src.content ?? ''), `point ${p.id} content hash`);
    eq(p.red_content_sha256, sha256(src.red_content ?? ''), `point ${p.id} red hash`);
    eq(p.source_question_ids, sortIds(srcQ.filter(q => (q.point?.id ?? inferredByQid.get(q.id)?.set.point_id) === p.id).map(q => q.id)), `point ${p.id} qids`);
    eq(p.chapter_breakdown.reduce((n, x) => n + x.count, 0), p.question_count, `point ${p.id} chapter sum`);
    eq(p.primary_chapter.id, p.chapter_breakdown[0].id, `point ${p.id} primary chapter`);
    eq(p.detail_point_count, new Set(p.source_question_ids.map(id => effectiveDetailName(srcById.get(id), overrideByQid.get(id)))).size, `point ${p.id} detail count`);
  }
  eq(T.stats.points_total, 68, 'stats points_total');
  eq(T.stats.inferred_point_stage_questions, 4, 'stats inferred');
  eq(T.stats.applied_detail_overrides, 3, 'stats overrides');
  eq(T.stats.pending_detail_corrections, 2, 'stats pending corrections');
});

section('taxonomy.json: 731 detail points, normalization rules, 18 duplicates, pending 281/33721, typo 48684 applied', () => {
  eq(T.detail_points.length, 731, 'detail points total');
  eq(new Set(T.detail_points.map(d => d.id)).size, 731, 'detail ids unique');
  eq(new Set(T.detail_points.map(d => d.id)), new Set(detailSrc.keys()), 'detail ids equal source ids');
  const nameByDetailId = new Map();
  for (const q of srcQ) nameByDetailId.set(q.detail_point.id, effectiveDetailName(q, overrideByQid.get(q.id)));
  const idsByKey = new Map();
  for (const [id, name] of nameByDetailId) { if (!idsByKey.has(name)) idsByKey.set(name, []); idsByKey.get(name).push(id); }
  let sum = 0, dupKeys = 0, dupIds = 0, noTopicEntries = 0;
  const noTopicNames = new Set(), seenKeyDup = new Set();
  for (const d of T.detail_points) {
    const qids = sortIds(srcQ.filter(q => q.detail_point.id === d.id).map(q => q.id));
    seqe(d, qids, nameByDetailId, idsByKey, srcQ, effectiveDetailName, overrideByQid);
    sum += d.count;
    if (d.merged_same_name) { dupIds++; seenKeyDup.add(d.canonical_key); }
    if (!d.name.includes('：')) { noTopicEntries++; noTopicNames.add(d.name); }
    if (d.id === 49541) eq(d.pending_correction_ids, ['draft-281-sentencing'], '281 detail pending correction flag');
    else if (d.id === 48707) eq(d.pending_correction_ids, ['draft-33721-scoring'], '33721 detail pending correction flag');
    else eq(d.pending_correction_ids, [], `detail ${d.id} unexpected pending corrections`);
  }
  eq(sum, 1120, 'detail points question sum');
  dupKeys = seenKeyDup.size;
  eq([dupKeys, dupIds], [18, 36], 'duplicate names stats');
  eq(T.stats.detail_points_total, 731, 'stats detail total');
  eq(T.stats.detail_point_unique_names, idsByKey.size, 'stats unique names');
  eq(T.stats.detail_point_duplicate_names, 18, 'stats duplicate names');
  eq(T.stats.detail_point_ids_in_duplicate_names, 36, 'stats duplicate ids');
  eq(T.detail_point_normalization.changed_source_names.length, 7, 'changed source names');
  for (const ch of T.detail_point_normalization.changed_source_names) eq(ch.to, normalizeDetailName(ch.from), `changed name ${ch.from}`);
  eq(T.detail_point_normalization.without_topic_prefix.count, noTopicNames.size, 'without topic prefix unique names');
  eq(T.detail_point_normalization.without_topic_prefix.detail_point_id_count, noTopicEntries, 'without topic prefix ids');
  eq(T.detail_point_normalization.without_topic_prefix.names, [...noTopicNames], 'without topic prefix names list');
  eq([noTopicNames.size, noTopicEntries], [131, 139], 'no-topic-prefix expected 131 names / 139 ids');
  eq(T.detail_point_normalization.merged_duplicate_names.length, 18, 'merged duplicate names list');
  eq(T.detail_point_normalization.merged_duplicate_names.reduce((n, x) => n + x.ids.length, 0), 36, 'merged duplicate ids total');
  ok(T.policy.detail_point_names.includes('NOT renamed'), 'policy states non-colon names not auto-renamed');
  const d7732 = T.detail_points.find(d => d.id === 49592);
  eq([d7732.name, d7732.source_name, d7732.corrected, d7732.merged_ids], ['安全头枕：头枕中心支撑头部', '安全带：起步前系好安全带', true, [49592]], '7732 detail entry');
  const d48684 = T.detail_points.find(d => d.id === 48684), d33721 = T.detail_points.find(d => d.id === 48707), d49468 = T.detail_points.find(d => d.id === 49468);
  eq([d48684.name, d48684.source_name, d48684.corrected, d48684.count], ['12分：高速、城快路上倒车、逆行、掉头、穿越中央分隔带', '12分：高速、城快路上上倒车、逆行、掉头、穿越中央分隔带', true, 4], '48684 typo detail entry');
  eq([d49468.name, d49468.source_name, d49468.corrected, d49468.count], ['桥梁：50米内不得停车', '隧道：50米内不得停车', true, 1], '203 detail entry');
  eq([d33721.name, d33721.source_name, d33721.corrected, d33721.pending_correction_ids], ['12分：轻微伤事故后逃逸，不构成犯罪', '12分：轻微伤事故后逃逸，不构成犯罪', false, ['draft-33721-scoring']], '33721 pending detail not applied');
  eq(T.applied_detail_overrides.length, 3, 'applied overrides length');
  for (const o of T.applied_detail_overrides) checkEnvelope(o, `applied override ${o.source_detail_point_id}`, { requireQids: true });
  const ov0 = T.applied_detail_overrides[0], ov1 = T.applied_detail_overrides[1], ov2 = T.applied_detail_overrides[2];
  eq([ov0.question_id, ov0.source_detail_point_id, ov0.applied_question_ids, ov0.applied_in, ov0.review_status], [7732, 49592, [7732], 'questions.json#7732.optimized.taxonomy.detail_point', 'machine'], 'applied override 7732');
  eq([ov1.question_id, ov1.source_detail_point_id, ov1.applied_question_ids, ov1.applied_in, ov1.review_status, ov1.source_question_ids], [33636, 48684, [356, 33636, 33639, 33681], 'questions.json#356,33636,33639,33681.optimized.taxonomy.detail_point', 'machine', [356, 33636, 33639, 33681]], 'applied override 48684');
  eq(ov1.validation.applied_question_count, 4, '48684 override applied count');
  eq([ov2.question_id, ov2.source_detail_point_id, ov2.applied_question_ids, ov2.applied_in, ov2.review_status, ov2.source_question_ids], [203, 49468, [203], 'questions.json#203.optimized.taxonomy.detail_point', 'machine', [203]], 'applied override 203');
  eq(T.inferred_assignments.length, 4, 'inferred assignments length');
  eq(T.inferred_assignments.map(x => x.question_id), sortIds(curTax.inferred_point_stage.map(x => x.question_id)), 'inferred ids');
  for (const inf of T.inferred_assignments) {
    checkEnvelope(inf, `inferred ${inf.question_id}`, { requireQids: true });
    eq([inf.set.stage_id, inf.set.stage_name, inf.set.point_id, inf.set.point_name, inf.applied], [inferredByQid.get(inf.question_id).set.stage_id, stageSrc.get(inferredByQid.get(inf.question_id).set.stage_id).name, inferredByQid.get(inf.question_id).set.point_id, pointSrc.get(inferredByQid.get(inf.question_id).set.point_id).name, true], `inferred ${inf.question_id} set`);
  }
  eq(T.pending_corrections.map(c => [c.id, c.question_id, c.source_detail_point_id, c.review_status]), [['draft-281-sentencing', 281, 49541, 'pending-legal-review'], ['draft-33721-scoring', 33721, 48707, 'pending-legal-review']], 'pending corrections summary');
  eq(T.pending_corrections.find(c => c.id === 'draft-33721-scoring').proposed, '6分：轻微伤事故后逃逸，不构成犯罪', '33721 proposed label in taxonomy');
  checkEnvelope(T, 'taxonomy.json');
  eq(T.validation.passed, true, 'taxonomy validation');
});
function seqe(d, qids, nameByDetailId, idsByKey, srcQ, effectiveDetailName, overrideByQid) {
  const name = nameByDetailId.get(d.id), key = name;
  const merged = idsByKey.get(key).sort((a, b) => a - b);
  eq([d.id, d.name, d.source_name, d.canonical_key], [d.id, key, detailSrc.get(d.id).name, key], `detail ${d.id} names`);
  eq(d.merged_ids, merged, `detail ${d.id} merged ids`);
  eq(d.merged_same_name, merged.length > 1, `detail ${d.id} merged flag`);
  eq([d.count, d.question_ids], [qids.length, qids], `detail ${d.id} questions`);
  eq(d.corrected, overrideByQid.has(qids[0]) && overrideByQid.get(qids[0]).source_detail_point_id === d.id, `detail ${d.id} corrected flag`);
  const points = [...new Set(qids.map(id => srcQ.find(q => q.id === id).point?.id ?? inferredByQid.get(id).set.point_id))];
  eq(d.point_breakdown.map(p => p.point_id).sort((a, b) => a - b), points.sort((a, b) => a - b), `detail ${d.id} points`);
  eq(d.primary_point_id, d.point_breakdown[0].point_id, `detail ${d.id} primary point`);
}

// ---------- 10. point-cards.json ----------
section('point-cards.json: 68 draft cards, verbatim content/red_content, links, corrections', () => {
  eq(PC.layer, 'L3-draft', 'layer');
  ok(PC.disclaimer.includes('不构成法律'), 'disclaimer');
  eq(PC.cards.length, 68, 'card count');
  eq(PC.provenance.source_subtitle_sha256, subtitleBundle(srcQ.map(q => q.id)), 'point cards subtitle bundle');
  eq(PC.cards.map(c => c.point_id), [...pointSrc.keys()].sort((a, b) => a - b), 'card point ids');
  const seenQ = new Set();
  const provenanceQids = new Map();
  for (const q of srcQ) {
    const pid = q.point ? q.point.id : inferredByQid.get(q.id).set.point_id;
    if (!provenanceQids.has(pid)) provenanceQids.set(pid, []);
    provenanceQids.get(pid).push(q.id);
  }
  for (const c of PC.cards) {
    const src = pointSrc.get(c.point_id);
    checkEnvelope(c, `card ${c.point_id}`, { requireQids: true });
    for (const id of c.source_question_ids) { assert.ok(!seenQ.has(id), `question ${id} in two cards`); seenQ.add(id); }
    eq(c.source_question_ids, sortIds(provenanceQids.get(c.point_id)), `card ${c.point_id} qids`);
    eq([c.name, c.group.id, c.group.name], [src.name, src.pid, stageSrc.get(src.pid).name], `card ${c.point_id} name/group`);
    eq([c.content, c.red_content], [src.content, src.red_content], `card ${c.point_id} verbatim content`);
    eq(c.content_sha256, sha256(src.content), `card ${c.point_id} content sha`);
    eq(c.red_content_sha256, sha256(src.red_content), `card ${c.point_id} red sha`);
    eq(c.review_status, 'machine-draft', `card ${c.point_id} status`);
    eq(c.confidence, 0.75, `card ${c.point_id} confidence`);
    eq(c.validation.passed, true, `card ${c.point_id} validation`);
    eq(c.validation.requires_human_spot_check, true, `card ${c.point_id} spot-check flag`);
    eq(c.validation.content_verbatim, true, `card ${c.point_id} content_verbatim`);
    eq(c.stats.question_count, c.source_question_ids.length, `card ${c.point_id} count`);
    eq(c.detail_points.reduce((n, d) => n + d.count, 0), c.source_question_ids.length, `card ${c.point_id} detail sum`);
    eq(new Set(c.detail_points.flatMap(d => d.question_ids)).size, c.source_question_ids.length, `card ${c.point_id} detail qids partition`);
    for (const d of c.detail_points) {
      const expected = sortIds(c.source_question_ids.filter(id => effectiveDetailName(srcById.get(id), overrideByQid.get(id)) === d.name));
      eq(d.question_ids, expected, `card ${c.point_id} detail ${d.name} qids`);
    }
    // highlights
    const expectedSpans = extractSpans(src.red_content).length;
    eq(c.validation.highlight_spans, expectedSpans, `card ${c.point_id} highlight spans`);
    eq(c.sections.reduce((n, s) => n + s.spans.length, 0), expectedSpans, `card ${c.point_id} section spans`);
    eq(c.sections.map(s => s.marked).join('\n'), src.red_content.split('\n').map(s => s.trim()).filter(Boolean).join('\n'), `card ${c.point_id} marked sections`);
    eq(c.sections.map(s => stripMarks(s.marked)).join('\n'), src.content.split('\n').map(s => s.trim()).filter(Boolean).join('\n'), `card ${c.point_id} plain content alignment`);
    // linked mnemonics recomputed from hits
    const expectedMn = [];
    for (const m of MN.mnemonics) {
      const ov = m.hit_question_ids.filter(id => c.source_question_ids.includes(id));
      if (ov.length) expectedMn.push({ id: m.id, phrase: m.phrase, tier: m.tier, hit_count: ov.length, hit_question_ids: ov });
    }
    expectedMn.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.hit_count - a.hit_count || a.id.localeCompare(b.id));
    eq(c.linked_mnemonics, expectedMn, `card ${c.point_id} linked mnemonics`);
    eq(c.stats.linked_mnemonic_count, expectedMn.length, `card ${c.point_id} linked mnemonic count`);
    // related groups
    const expectedGroups = srcGroups.comparison.map(g => ({ g, ov: g.question_ids.filter(id => c.source_question_ids.includes(id)) })).filter(x => x.ov.length)
      .map(x => ({ category: x.g.category, title: groupLabelByCat.get(x.g.category).title, overlap_count: x.ov.length, question_ids: sortIds(x.ov) })).sort((a, b) => a.category - b.category);
    eq(c.related_groups, expectedGroups, `card ${c.point_id} related groups`);
    // derived comparison groups
    const expectedDerived = G.derived_comparison.map(g => ({ g, ov: g.question_ids.filter(id => c.source_question_ids.includes(id)) })).filter(x => x.ov.length)
      .map(x => ({ id: x.g.id, title: x.g.title, overlap_count: x.ov.length, question_ids: sortIds(x.ov) })).sort((a, b) => a.id.localeCompare(b.id));
    eq(c.related_derived_groups, expectedDerived, `card ${c.point_id} derived groups`);
    eq(c.stats.derived_group_count, expectedDerived.length, `card ${c.point_id} derived group count`);
    // visual reference tips
    const expectedVisual = MN.visual_reference.map(v => ({ v, ov: v.question_ids.filter(id => c.source_question_ids.includes(id)) })).filter(x => x.ov.length)
      .map(x => ({ id: x.v.id, phrase: x.v.phrase, overlap_count: x.ov.length, question_ids: sortIds(x.ov) })).sort((a, b) => a.id.localeCompare(b.id));
    eq(c.linked_visual_reference, expectedVisual, `card ${c.point_id} visual reference`);
    eq(c.stats.linked_visual_reference_count, expectedVisual.length, `card ${c.point_id} visual ref count`);
    // subtitle notes
    const expectedNotes = PC.subtitle_notes.filter(n => c.source_question_ids.includes(n.question_id));
    eq(c.subtitle_notes, expectedNotes, `card ${c.point_id} subtitle notes`);
    eq(c.stats.subtitle_note_count, expectedNotes.length, `card ${c.point_id} subtitle note count`);
  }
  eq(seenQ.size, 1120, 'cards partition all questions');
  eq(PC.stats, { cards: 68, source_points: 68, cards_with_corrections: 4, draft_corrections: 2, pending_legal_corrections: 2, applied_l1_fixes: 3, derived_groups: 12, visual_reference: 4, subtitle_notes: 1 }, 'point cards stats');
  const c6 = PC.cards.find(c => c.point_id === 6), c8 = PC.cards.find(c => c.point_id === 8), c63 = PC.cards.find(c => c.point_id === 63), c49 = PC.cards.find(c => c.point_id === 49);
  eq(c8.linked_corrections.map(x => x.id), ['draft-281-sentencing'], 'card 8 linked correction');
  eq(c8.applied_fixes, [], 'card 8 no applied fix');
  eq(c6.linked_corrections.map(x => x.id), ['draft-33721-scoring'], 'card 6 linked correction 33721');
  eq(c6.applied_fixes.map(x => x.source_detail_point_id), [48684], 'card 6 applied typo fix 48684');
  eq(c6.subtitle_notes.map(x => x.id), ['subtitle-33676-option-letter'], 'card 6 subtitle note');
  eq(PC.cards.find(c => c.point_id === 24).linked_visual_reference.map(x => x.id), ['city5-road7'], 'card 24 visual ref city5-road7');
  eq(PC.cards.find(c => c.point_id === 44).linked_visual_reference.map(x => x.id), ['pedal-order'], 'card 44 visual ref pedal-order');
  eq(PC.cards.find(c => c.point_id === 51).linked_visual_reference.map(x => x.id), ['front-engine-rear-trunk', 'wiper-fan-long'], 'card 51 visual refs');
  eq(PC.cards.find(c => c.point_id === 14).related_derived_groups.map(x => x.id), ['derived-2572-2574', 'derived-2635-2636', 'derived-7777-7778'], 'card 14 derived groups');
  eq(PC.cards.find(c => c.point_id === 14).applied_fixes.map(x => x.source_detail_point_id), [49468], 'card 14 applied fix 49468');
  eq(c63.applied_fixes.map(x => x.question_id), [7732], 'card 63 applied fix 7732');
  eq(c49.applied_fixes, [], 'card 49 no applied fix');
  eq(PC.draft_corrections.length, 2, 'draft corrections length');
  for (const dc of PC.draft_corrections) checkEnvelope(dc, `draft correction ${dc.id}`, { requireQids: true });
  const dc281 = PC.draft_corrections.find(c => c.id === 'draft-281-sentencing');
  eq([dc281.question_id, dc281.field, dc281.original, dc281.proposed, dc281.review_status, dc281.confidence, dc281.validation.passed, dc281.validation.requires_human_approval], [281, 'detail_point.name', '7年以上逃逸或情节恶劣', '3年以上7年以下：逃逸或特别恶劣情节', 'pending-legal-review', 0.6, false, true], 'draft correction 281');
  eq(dc281.validation.reviewers_required, ['subject-expert', 'legal'], 'reviewers required 281');
  const dc33721 = PC.draft_corrections.find(c => c.id === 'draft-33721-scoring');
  eq([dc33721.question_id, dc33721.source_detail_point_id, dc33721.field, dc33721.original, dc33721.proposed, dc33721.review_status, dc33721.confidence, dc33721.validation.passed, dc33721.validation.requires_human_approval], [33721, 48707, 'detail_point.name', '12分：轻微伤事故后逃逸，不构成犯罪', '6分：轻微伤事故后逃逸，不构成犯罪', 'pending-legal-review', 0.7, false, true], 'draft correction 33721');
  eq(dc33721.validation.reviewers_required, ['subject-expert', 'legal'], 'reviewers required 33721');
  eq(dc33721.source_question_ids, [33721], '33721 draft source ids');
  ok(dc33721.rationale.includes('记 6 分') && dc33721.rationale.includes('记 12 分'), '33721 rationale cites both scoring tiers');
  eq(PC.applied_l1_fixes.length, 3, 'applied L1 fixes length');
  for (const o of PC.applied_l1_fixes) checkEnvelope(o, `applied L1 fix ${o.source_detail_point_id}`, { requireQids: true });
  eq(PC.applied_l1_fixes[0].question_id, 7732, 'applied L1 fix 7732');
  eq(PC.applied_l1_fixes[0].review_status, 'machine', 'applied L1 fix status');
  eq(PC.applied_l1_fixes[1].source_detail_point_id, 48684, 'applied L1 fix 48684');
  eq(PC.applied_l1_fixes[1].applied_question_ids, [356, 33636, 33639, 33681], 'applied L1 fix 48684 qids');
  eq(PC.applied_l1_fixes[2].source_detail_point_id, 49468, 'applied L1 fix 203');
  eq(PC.applied_l1_fixes[2].applied_question_ids, [203], 'applied L1 fix 203 qids');
  eq(PC.draft_corrections[0].answer_unchanged_unchecked, undefined, 'no stray field');
  eq(PC.subtitle_notes.length, 1, 'point cards subtitle notes length');
  const sn = PC.subtitle_notes[0];
  checkEnvelope(sn, 'subtitle note', { requireQids: true });
  eq([sn.id, sn.question_id, sn.review_status, sn.confidence, sn.source_question_ids], ['subtitle-33676-option-letter', 33676, 'machine-draft', 0.99, [33676]], 'subtitle note 33676');
  ok(sn.excerpt.includes('D选项') && sn.issue.includes('B 错误'), 'subtitle note text');
  eq(outById.get(281).optimized.draft_corrections[0].id, dc281.id, '281 correction in questions.json');
  eq(outById.get(281).answer_text, srcById.get(281).answer_text, '281 answer unchanged');
  eq(outById.get(33721).optimized.draft_corrections[0].id, dc33721.id, '33721 correction in questions.json');
  eq(outById.get(33721).answer_text, srcById.get(33721).answer_text, '33721 answer unchanged');
  eq(outById.get(33721).optimized.taxonomy.detail_point.name, '12分：轻微伤事故后逃逸，不构成犯罪', '33721 pending label untouched in taxonomy');
  eq(PC.validation.passed, true, 'point cards validation');
});

// ---------- 11. provenance/review-queue.json ----------
section('provenance/review-queue.json: spot-check queue covers every non-deterministic item', () => {
  eq(RQ.source.source_sha256, SOURCE_SHA, 'queue source sha');
  eq(RQ.items.length, 288, 'queue length');
  const byKind = {};
  for (const it of RQ.items) {
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
    ok(ALLOWED_STATUS.includes(it.review_status), `queue ${it.id} bad status`);
    ok(typeof it.confidence === 'number' && it.confidence >= 0 && it.confidence <= 1, `queue ${it.id} confidence`);
    ok(['high', 'normal', 'low'].includes(it.priority), `queue ${it.id} priority`);
    ok(typeof it.summary === 'string' && it.summary.length > 0 && typeof it.target === 'string', `queue ${it.id} text`);
    ok(Array.isArray(it.source_question_ids), `queue ${it.id} source_question_ids`);
  }
  eq(byKind, { mnemonic: 27, group_label: 134, hint: 31, point_card: 68, derived_group: 12, visual_reference: 4, subtitle_note: 1, draft_correction: 2, inferred_taxonomy: 4, detail_point_override: 3, cue_alignment: 1, detail_point_naming: 1 }, 'queue kinds');
  eq(RQ.summary.total, 288, 'queue total');
  eq(RQ.summary.human_approved, 0, 'human approved currently 0');
  eq(RQ.summary.by_status, { 'machine-curated': 204, 'machine-draft': 75, 'pending-legal-review': 2, machine: 7 }, 'queue by status');
  eq(RQ.summary.by_priority, { normal: 274, low: 10, high: 4 }, 'queue by priority');
  const qBy = new Map(RQ.items.map(x => [x.id, x]));
  for (const m of MN.mnemonics) {
    const it = qBy.get(`mnemonic:${m.id}`);
    ok(it && it.review_status === m.review_status && it.confidence === m.confidence, `queue mnemonic ${m.id}`);
  }
  for (const g of G.comparison_labels) {
    const it = qBy.get(`group:${g.category}`);
    ok(it && it.review_status === g.review_status && it.confidence === g.confidence, `queue group ${g.category}`);
  }
  for (const h of H.items) {
    const it = qBy.get(`hint:${h.question_id}`);
    ok(it && it.review_status === h.review_status && it.confidence === h.confidence, `queue hint ${h.question_id}`);
  }
  for (const c of PC.cards) {
    const it = qBy.get(`point-card:${c.point_id}`);
    ok(it && it.review_status === c.review_status && it.confidence === c.confidence, `queue card ${c.point_id}`);
  }
  for (const g of G.derived_comparison) {
    const it = qBy.get(`derived-group:${g.id}`);
    ok(it && it.review_status === g.review_status && it.confidence === g.confidence && it.priority === 'normal', `queue derived group ${g.id}`);
  }
  for (const v of MN.visual_reference) {
    const it = qBy.get(`visual-ref:${v.id}`);
    ok(it && it.review_status === v.review_status && it.confidence === v.confidence && it.priority === 'low', `queue visual reference ${v.id}`);
  }
  const snIt = qBy.get('subtitle-note:subtitle-33676-option-letter');
  eq([snIt.review_status, snIt.priority, snIt.confidence, snIt.source_question_ids], ['machine-draft', 'low', 0.99, [33676]], 'queue subtitle note');
  eq(byKind.draft_correction, 2, 'two pending draft corrections in queue');
  const dcIt = qBy.get('draft-281-sentencing');
  eq([dcIt.review_status, dcIt.priority, dcIt.confidence, dcIt.source_question_ids], ['pending-legal-review', 'high', 0.6, [274, 275, 276, 277, 278, 280, 281, 282]], 'queue draft correction 281');
  const dc2It = qBy.get('draft-33721-scoring');
  eq([dc2It.review_status, dc2It.priority, dc2It.confidence, dc2It.source_question_ids], ['pending-legal-review', 'high', 0.7, [33721]], 'queue draft correction 33721');
  for (const o of PC.applied_l1_fixes) {
    const it = qBy.get(`detail-override:${o.source_detail_point_id}`);
    ok(it && it.review_status === o.review_status && it.confidence === o.confidence, `queue detail override ${o.source_detail_point_id}`);
    eq(it.source_question_ids, o.applied_question_ids, `queue detail override ${o.source_detail_point_id} qids`);
  }
  eq(qBy.get('detail-override:48684').source_question_ids, [356, 33636, 33639, 33681], 'queue 48684 override qids');
  const cueIt = qBy.get('cue-keywords-partial');
  eq([cueIt.review_status, cueIt.priority, cueIt.source_question_ids], ['machine-draft', 'low', [27169, 33540, 33615, 33651]], 'queue partial cues');
  const namIt = qBy.get('detail-point-topic-prefix');
  eq([namIt.review_status, namIt.confidence], ['machine-draft', 0.6], 'queue naming backlog');
  ok(namIt.summary.includes('131') && namIt.summary.includes('139'), 'queue naming backlog summary counts');
});

// ---------- 12. slim runtime bundle ----------
section('runtime/: slim user-facing bundle (C-tier excluded, short tips, compact rules/groups, first-pass candidates)', () => {
  eq(curRuntime.rules_exclude_tiers, ['C'], 'runtime excludes C tier');
  const RT_PRACTICE = readJson(ROOT, 'runtime/practice.json');
  eq(RT_PRACTICE, srcPractice, 'runtime practice equals source practice');
  const excluded = new Set(curRuntime.rules_exclude_tiers);
  const runtimeMn = MN.mnemonics.filter(m => !excluded.has(m.tier));
  const runtimeIds = new Set(runtimeMn.map(m => m.id));
  eq(RT_RULES.source.source_sha256, SOURCE_SHA, 'runtime rules source sha');
  eq(RT_RULES.rules.length, 24, 'runtime rule count concrete');
  eq(RT_RULES.rules.map(r => r.id), runtimeMn.map(m => m.id), 'runtime rule ids');
  for (let i = 0; i < runtimeMn.length; i++) {
    const m = runtimeMn[i], r = RT_RULES.rules[i];
    eq(Object.keys(r), ['id', 'phrase', 'explanation', 'caveats', 'question_ids'], `runtime rule ${m.id} keys`);
    eq([r.id, r.phrase, r.explanation, r.caveats, r.question_ids], [m.id, m.phrase, m.explanation, m.caveats, m.hit_question_ids], `runtime rule ${m.id} fields`);
  }
  for (const m of MN.mnemonics.filter(m => excluded.has(m.tier))) ok(!runtimeIds.has(m.id), `runtime rule includes excluded tier ${m.id}`);
  const runtimeMnemonicHits = new Map();
  for (const r of RT_RULES.rules) for (const id of r.question_ids) {
    ok(!runtimeMnemonicHits.has(id), `runtime rule overlap on question ${id}`);
    runtimeMnemonicHits.set(id, r.id);
  }
  eq(RT_RULES.visual_reference.length, 4, 'runtime visual reference count');
  eq(RT_RULES.visual_reference.map(v => v.id), MN.visual_reference.map(v => v.id), 'runtime visual reference ids');
  for (let i = 0; i < MN.visual_reference.length; i++) {
    const v = MN.visual_reference[i], r = RT_RULES.visual_reference[i];
    eq(Object.keys(r), ['id', 'phrase', 'explanation', 'caveats', 'question_ids'], `runtime visual ${v.id} keys`);
    eq([r.id, r.phrase, r.explanation, r.caveats, r.question_ids], [v.id, v.phrase, v.explanation, v.caveats, v.question_ids], `runtime visual ${v.id} fields`);
  }
  const runtimeRuleIds = new Set([...runtimeIds, ...RT_RULES.visual_reference.map(v => v.id)]);
  eq(RT_RULES.tables, curRuntime.tables, 'runtime tables equal curation config');
  const tableIds = new Set();
  for (const t of RT_RULES.tables) {
    ok(!tableIds.has(t.id), `runtime table duplicate ${t.id}`);
    tableIds.add(t.id);
    for (const id of t.rule_ids) ok(runtimeRuleIds.has(id), `runtime table ${t.id} rule ref ${id}`);
  }
  const visTable = RT_RULES.tables.find(t => t.id === 'visibility');
  ok(visTable && visTable.rows.length === 3, 'runtime visibility table present');
  eq(visTable.rule_ids, ['vis-261', 'vis-145', 'vis-52'], 'runtime visibility table rule ids');
  eq(RT_GROUPS.comparison.length, 134, 'runtime comparison group count');
  eq(RT_GROUPS.derived.length, 12, 'runtime derived group count');
  for (let i = 0; i < G.comparison_labels.length; i++) {
    const g = G.comparison_labels[i], r = RT_GROUPS.comparison[i];
    eq(Object.keys(r), ['category', 'title', 'distinction', 'question_ids'], `runtime comparison ${g.category} keys`);
    eq([r.category, r.title, r.distinction, r.question_ids], [g.category, g.title, g.distinction, g.question_ids], `runtime comparison ${g.category} fields`);
  }
  eq(G.derived_comparison.find(g => g.id === 'derived-676-677').tip, '横摆变道，下压减速', 'derived-676-677 gesture tip');
  for (let i = 0; i < G.derived_comparison.length; i++) {
    const g = G.derived_comparison[i], r = RT_GROUPS.derived[i];
    eq(r.id, g.id, `runtime derived ${g.id} id`);
    eq([r.title, r.distinction, r.question_ids, r.tip], [g.title, g.distinction, g.question_ids, g.tip], `runtime derived ${g.id} fields`);
  }
  eq(RT_REVIEW.source.source_sha256, SOURCE_SHA, 'runtime review source sha');
  eq(RT_REVIEW.count, 1120, 'runtime review count');
  eq(RT_REVIEW.items.map(x => x.id), srcQ.map(q => q.id), 'runtime review ids/order');
  const mnCheckById = new Map(MN.mnemonics.map(m => [m.id, m]));
  const shortTipByQid = new Map();
  for (const st of curShortTips) {
    ok(st && Number.isInteger(st.question_id) && srcById.has(st.question_id), `short tip question ${st && st.question_id}`);
    ok(!shortTipByQid.has(st.question_id), `short tip duplicate ${st.question_id}`);
    ok(typeof st.tip === 'string' && st.tip.trim().length > 0 && st.tip.trim().length <= 20, `short tip ${st.question_id} length`);
    assertNoOptionLetter(st.tip, `short tip ${st.question_id}`);
    shortTipByQid.set(st.question_id, st.tip.trim());
  }
  eq(curShortTips.length, 9, 'short tips count concrete');
  const derivedTipByQid = new Map();
  for (const g of G.derived_comparison) if (g.tip) for (const id of g.question_ids) derivedTipByQid.set(id, g.tip);
  const expectedTip = (q, out) => {
    if (out.optimized.review_status === 'pending-legal-review' || out.optimized.validation?.passed === false) return { tip: null, source: 'none' };
    if (shortTipByQid.has(q.id)) return { tip: shortTipByQid.get(q.id), source: 'short_tips' };
    if (derivedTipByQid.has(q.id)) return { tip: derivedTipByQid.get(q.id), source: 'derived_group_tip' };
    const phrases = out.optimized.mnemonic_ids.filter(id => runtimeIds.has(id)).map(id => mnCheckById.get(id)).filter(m => m && m.phrase.length <= 18).sort((a, b) => a.phrase.length - b.phrase.length || a.id.localeCompare(b.id));
    if (phrases.length) return { tip: phrases[0].phrase, source: 'mnemonic_phrase' };
    const detail = out.optimized.taxonomy.detail_point.name;
    if (q.type === '单选题') {
      const stripped = detail.replace(/^[^：:]+[：:]/, '').trim();
      const ans = String(q.answer_text ?? '').trim();
      if (stripped && ans && (stripped === ans || ans.includes(stripped) || stripped.includes(ans))) return { tip: null, source: 'none' };
    }
    return { tip: detail, source: 'detail_point' };
  };
  const expStats = { with_tip: 0, null_tip: 0, from_short_tips: 0, from_derived_group_tip: 0, from_mnemonic_phrase: 0, from_detail_point: 0 };
  for (let i = 0; i < srcQ.length; i++) {
    const q = srcQ[i], out = outById.get(q.id), it = RT_REVIEW.items[i];
    eq(Object.keys(it), ['id', 'answer', 'answer_text', 'tip', 'error_rate', 'rules', 'visual_refs', 'compare_group', 'derived_groups'], `runtime review ${q.id} keys`);
    eq([it.id, it.answer, it.answer_text, it.error_rate], [q.id, q.answer, q.answer_text, q.error_rate], `runtime review ${q.id} core fields`);
    const exp = expectedTip(q, out);
    eq(it.tip, exp.tip, `runtime review ${q.id} tip`);
    ok(it.tip === null || (it.tip.length > 0 && it.tip.length <= 40), `runtime review ${q.id} tip length`);
    if (it.tip === null) expStats.null_tip++;
    else { expStats.with_tip++; expStats[`from_${exp.source}`]++; }
    eq(it.rules, out.optimized.mnemonic_ids.filter(id => runtimeIds.has(id)), `runtime review ${q.id} rules`);
    ok(it.rules.every(id => runtimeIds.has(id)), `runtime review ${q.id} excludes C-tier rules`);
    eq(it.visual_refs, out.optimized.visual_reference_ids, `runtime review ${q.id} visual refs`);
    eq(it.compare_group, out.optimized.group ? out.optimized.group.category : null, `runtime review ${q.id} compare group`);
    eq(it.derived_groups, out.optimized.derived_groups.map(g => g.id), `runtime review ${q.id} derived groups`);
  }
  eq(RT_REVIEW.stats, expStats, 'runtime review tip stats');
  eq(RT_REVIEW.stats.from_short_tips, 9, 'runtime short tips applied');
  const revById = new Map(RT_REVIEW.items.map(x => [x.id, x]));
  eq(revById.get(281).tip, null, 'pending legal 281 tip hidden');
  eq(revById.get(33721).tip, null, 'pending legal 33721 tip hidden');
  eq(revById.get(676).tip, '手臂横摆，变道', '676 short tip');
  eq(revById.get(677).tip, '手臂下压，减速', '677 short tip');
  eq(outById.get(203).optimized.taxonomy.detail_point.name, '桥梁：50米内不得停车', '203 taxonomy corrected');
  eq(revById.get(203).tip, '口五站三', '203 runtime tip from rule');
  ok(!JSON.stringify(RT_REVIEW).includes('隧道：50米内不得停车'), 'no 203 wrong tip in runtime');
  eq(revById.get(33676).tip, '1分：违反标志标线', '33676 tip');
  eq(RT_SUBS.count, 1119, 'runtime subtitle count');
  eq(Object.keys(RT_SUBS.items).length, 1119, 'runtime subtitle entries');
  eq(RT_SUBS.corrected_question_ids, [33676], 'runtime subtitle corrected ids');
  const sn33676 = curTax.subtitle_notes.find(n => n.question_id === 33676);
  for (const q of srcQ.filter(q => q.subtitle)) {
    if (q.id === 33676) eq(RT_SUBS.items[q.id], q.subtitle.replace(sn33676.excerpt, sn33676.suggested_reading), 'runtime subtitle 33676 corrected');
    else eq(RT_SUBS.items[q.id], q.subtitle, `runtime subtitle ${q.id}`);
  }
  ok(!RT_SUBS.items[33676].includes('D选项'), 'runtime subtitle 33676 no D-option error');
  eq(RT_FIRST.source.source_sha256, SOURCE_SHA, 'runtime first-pass source sha');
  eq(RT_FIRST.review_status, 'machine-draft', 'runtime first-pass draft status');
  const fpThreshold = curRuntime.first_pass_error_rate_threshold;
  const fpBatch = curRuntime.first_pass_batch_size;
  eq(RT_FIRST.high_error_rate_threshold, fpThreshold, 'runtime first-pass threshold');
  eq(RT_FIRST.batch_size, fpBatch, 'runtime first-pass batch size');
  ok(Number.isInteger(fpBatch) && fpBatch > 0, 'runtime first-pass batch size valid');
  const rtPrioCmp = (a, b) => { const A = srcById.get(a).error_rate ?? 0, B = srcById.get(b).error_rate ?? 0; return B - A || a - b; };
  const rtPick = ids => [...ids].sort(rtPrioCmp)[0];
  const rtRuleGroups = [...RT_RULES.rules.map(r => r.question_ids), ...RT_RULES.visual_reference.map(v => v.question_ids)];
  const rtCovered = sortIds(rtRuleGroups.flatMap(x => x));
  const rtHigh = sortIds(srcQ.filter(q => typeof q.error_rate === 'number' && q.error_rate >= fpThreshold).map(q => q.id));
  const rtBase = new Set([...rtCovered, ...rtHigh]);
  const rtDet = id => outById.get(id).optimized.taxonomy.detail_point.id;
  const rtPt = id => outById.get(id).optimized.taxonomy.point.id;
  const rtBaseDetailIds = sortIds([...rtBase].map(rtDet));
  const rtSel = new Set(rtHigh);
  const rtAddD = [], rtAddR = [], rtAddP = [];
  for (const did of rtBaseDetailIds) {
    if ([...rtSel].some(id => rtDet(id) === did)) continue;
    const pick = rtPick([...rtBase].filter(id => !rtSel.has(id) && rtDet(id) === did));
    rtSel.add(pick);
    rtAddD.push(pick);
  }
  for (const groupIds of rtRuleGroups) {
    if (groupIds.some(id => rtSel.has(id))) continue;
    const pick = rtPick(groupIds);
    rtSel.add(pick);
    rtAddR.push(pick);
  }
  const rtAllPointIds = sortIds([...new Set(srcQ.map(q => rtPt(q.id)))]);
  for (const pid of rtAllPointIds) {
    if ([...rtSel].some(id => rtPt(id) === pid)) continue;
    const pick = rtPick(srcQ.filter(q => rtPt(q.id) === pid).map(q => q.id));
    rtSel.add(pick);
    rtAddP.push(pick);
  }
  const rtPriorityOrder = [...rtSel].sort(rtPrioCmp);
  function rtSpreadByPoint(ids) {
    const byPoint = new Map();
    for (const id of ids) {
      const pid = rtPt(id);
      if (!byPoint.has(pid)) byPoint.set(pid, []);
      byPoint.get(pid).push(id);
    }
    const queues = [...byPoint.values()];
    const out = [];
    while (queues.some(q => q.length)) for (const q of queues) if (q.length) out.push(q.shift());
    return out;
  }
  function rtInterleaveBatch(ids) {
    const buckets = { '判断题:正确': [], '判断题:错误': [], 单选题: [] };
    for (const id of ids) {
      const q = srcById.get(id);
      const key = q.type === '判断题' ? `判断题:${q.answer_text}` : '单选题';
      buckets[key].push(id);
    }
    const queues = ['判断题:正确', '判断题:错误', '单选题'].filter(k => buckets[k].length).map(k => rtSpreadByPoint(buckets[k]));
    const out = [];
    while (queues.some(q => q.length)) for (const q of queues) if (q.length) out.push(q.shift());
    return out;
  }
  const rtExpectedOrder = [];
  for (let i = 0; i < rtPriorityOrder.length; i += fpBatch) rtExpectedOrder.push(...rtInterleaveBatch(rtPriorityOrder.slice(i, i + fpBatch)));
  const rtDetailIds = sortIds([...rtSel].map(rtDet));
  const rtPointIds = sortIds([...rtSel].map(rtPt));
  const rtImageFiles = [...new Set([...rtSel].map(id => srcById.get(id).image).filter(Boolean))].sort();
  const rtDerivedFull = G.derived_comparison.filter(g => g.question_ids.every(id => rtSel.has(id))).length;
  eq(RT_FIRST.rule_coverage_question_ids, rtCovered, 'runtime first-pass rule coverage');
  eq(RT_FIRST.high_error_rate_question_ids, rtHigh, 'runtime first-pass high error ids');
  eq(RT_FIRST.selection_steps, { added_for_detail_coverage: sortIds(rtAddD), added_for_rule_coverage: sortIds(rtAddR), added_for_knowledge_point_coverage: sortIds(rtAddP) }, 'runtime first-pass selection steps');
  eq(RT_FIRST.priority_order_question_ids, rtPriorityOrder, 'runtime first-pass priority order');
  eq(RT_FIRST.first_pass_question_ids, rtExpectedOrder, 'runtime first-pass ids/order');
  eq(RT_FIRST.image_files, rtImageFiles, 'runtime first-pass image files');
  eq(RT_FIRST.counts, {
    total: 1120,
    high_error_rate: rtHigh.length,
    rule_coverage: rtCovered.length,
    first_pass: rtExpectedOrder.length,
    first_pass_ratio: round4(rtExpectedOrder.length / 1120),
    detail_points_total: T.detail_points.length,
    detail_points_covered: rtDetailIds.length,
    base_detail_points: rtBaseDetailIds.length,
    base_detail_points_preserved: rtBaseDetailIds.filter(id => rtDetailIds.includes(id)).length,
    knowledge_points_total: rtAllPointIds.length,
    knowledge_points_covered: rtPointIds.length,
    fully_included_derived_groups: rtDerivedFull,
    first_pass_batch_size: fpBatch,
    image_files: rtImageFiles.length
  }, 'runtime first-pass counts');
  eq(rtExpectedOrder.length, 389, 'runtime first-pass 389 concrete');
  eq(rtBaseDetailIds.length, 301, 'runtime first-pass base detail points 301');
  eq(rtDetailIds.length, 318, 'runtime first-pass detail points 318');
  eq(rtBaseDetailIds.filter(id => rtDetailIds.includes(id)).length, 301, 'runtime first-pass preserves all base detail points');
  eq(rtAllPointIds.length, 68, 'runtime first-pass knowledge points total 68');
  eq(rtPointIds.length, 68, 'runtime first-pass knowledge points covered 68');
  eq(rtDerivedFull, 3, 'runtime first-pass full derived groups 3');
  ok(rtExpectedOrder.length >= 300 && rtExpectedOrder.length <= 500, `runtime first-pass size ${rtExpectedOrder.length} outside 300-500 target`);
  const firstBatchIds = rtExpectedOrder.slice(0, Math.min(fpBatch, rtExpectedOrder.length));
  const firstBatchJudgeAns = new Set(firstBatchIds.map(id => srcById.get(id)).filter(q => q.type === '判断题').map(q => q.answer_text));
  ok(firstBatchJudgeAns.has('正确') && firstBatchJudgeAns.has('错误'), 'runtime first-pass first batch judge answers interleaved');
  ok(rtExpectedOrder.slice(0, 20).some(id => srcById.get(id).type === '单选题'), 'runtime first-pass early items include single-choice');
  eq(RT_MANIFEST.source.source_sha256, SOURCE_SHA, 'runtime manifest source sha');
  const rtNames = ['practice.json', 'review.json', 'rules.json', 'groups.json', 'subtitles.json', 'first-pass.json'];
  eq(RT_MANIFEST.outputs.map(o => o.path), rtNames, 'runtime manifest output names');
  for (const o of RT_MANIFEST.outputs) {
    const f = path.join(ROOT, 'runtime', o.path);
    eq(fs.statSync(f).size, o.bytes, `runtime manifest bytes ${o.path}`);
    eq(sha256File(f), o.sha256, `runtime manifest hash ${o.path}`);
  }
  eq(listFiles(path.join(ROOT, 'runtime')), [...rtNames, 'manifest.json'].sort(), 'runtime directory files match');
});

// ---------- 13. manifest / output drift ----------
section('provenance/build-manifest.json: hashes match current outputs; no stray generated files', () => {
  const listed = MANIFEST.outputs.map(o => o.path);
  eq(new Set(listed).size, listed.length, 'manifest duplicate entries');
  eq(MANIFEST.source.source_sha256, SOURCE_SHA, 'manifest source sha');
  for (const o of MANIFEST.outputs) {
    const f = path.join(ROOT, o.path);
    ok(fs.existsSync(f), `manifest file missing ${o.path}`);
    eq(fs.statSync(f).size, o.bytes, `manifest bytes ${o.path}`);
    eq(sha256File(f), o.sha256, `manifest hash ${o.path}`);
  }
  eq(['questions.json', 'practice.json', 'groups.json', 'mnemonics.json', 'hints.json', 'taxonomy.json', 'point-cards.json', 'provenance/review-queue.json', 'runtime/practice.json', 'runtime/review.json', 'runtime/rules.json', 'runtime/groups.json', 'runtime/subtitles.json', 'runtime/first-pass.json', 'runtime/manifest.json'].every(p => listed.includes(p)), true, 'all key outputs in manifest');
  eq(listed.includes('provenance/source-fingerprint.json'), false, 'pinned input fingerprint is not a build output');
  eq(listed.filter(p => p.startsWith('images/')).length, 356, 'manifest images count');
  eq(MANIFEST.counts, { questions: 1120, practice: 1120, images: 356, mnemonics: 27, visual_reference: 4, comparison_labels: 134, derived_groups: 12, hints: 31, point_cards: 68, draft_corrections: 2, subtitle_notes: 1, review_queue_items: 288, detail_points: 731, runtime_review_items: 1120, runtime_rules: 24, runtime_visual_reference: 4, runtime_tables: 1, runtime_first_pass: 389 }, 'manifest counts');
  const actualFiles = listFiles(ROOT).filter(p => !p.startsWith('curation/') && p !== 'provenance/source-fingerprint.json' && p !== 'provenance/build-manifest.json' && !['build.mjs', 'check.mjs', 'README.md'].includes(p));
  eq(actualFiles.sort(), listed.slice().sort(), 'manifest file list vs files on disk (excluding manifest/pinned/inputs)');
});

// ---------- 13. human-approval honesty ----------
section('review honesty: nothing is marked human-approved; L3 legal draft remains pending', () => {
  for (const doc of [Q, P, G, MN, H, T, PC, RQ, RT_REVIEW, RT_RULES, RT_GROUPS, RT_FIRST, RT_SUBS]) {
    const s = JSON.stringify(doc);
    ok(!s.includes('"human-approved"'), 'found human-approved status in outputs');
  }
  eq(PC.review_policy.human_approved_count, 0, 'point cards human approved 0');
  eq(RQ.summary.human_approved, 0, 'queue human approved 0');
  eq(sortIds(Q.filter(q => q.optimized.review_status === 'pending-legal-review').map(q => q.id)), [281, 33721], 'only 281 and 33721 pending legal');
  eq(Q.filter(q => q.optimized.review_status === 'machine-draft').map(q => q.id), [33676], 'only 33676 carries a subtitle note draft status');
  eq(PC.draft_corrections.filter(c => c.review_status === 'pending-legal-review').length, 2, 'two pending legal corrections');
  eq(PC.cards.every(c => c.review_status === 'machine-draft'), true, 'all cards draft');
  ok(MN.mnemonics.filter(m => m.tier === 'C').every(m => m.caveats.includes('反例')), 'tier C caveats mention counterexample');
});

console.log(`PASS curated package | ${passed} assertions | source sha256 ${SOURCE_SHA.slice(0, 12)}…`);
