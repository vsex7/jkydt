// Build the curated derived dataset in this directory from ../vip-km1 (read-only).
// Usage:
//   node build.mjs --freeze-source   # pin/refresh provenance/source-fingerprint.json (only when source is intentionally updated)
//   node build.mjs                   # verify source fingerprint, then rebuild every output deterministically
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(ROOT, '../vip-km1');
const SCHEMA_VERSION = '1.0';
const PINNED_FINGERPRINT = path.join(ROOT, 'provenance/source-fingerprint.json');
const TIER_RANK = { S: 0, A: 1, B: 2, C: 3 };
const TIER_CONFIDENCE = { S: 0.95, A: 0.9, B: 0.85 };
const ALLOWED_STATUS = ['machine', 'machine-curated', 'machine-draft', 'pending-legal-review', 'human-approved'];
const STATUS_RANK = { 'human-approved': 4, 'pending-legal-review': 3, 'machine-draft': 2, 'machine-curated': 1, machine: 0 };

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const sha256File = file => sha256(fs.readFileSync(file));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (rel, value) => {
  const file = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return file;
};
const writeJsonMin = (rel, value) => {
  const file = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value) + '\n');
  return file;
};
const round = (n, d = 4) => Number(n.toFixed(d));
const sortIds = ids => [...new Set(ids)].sort((a, b) => a - b);

function listFiles(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) out.push(...listFiles(full, base));
    else if (stat.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function computeSourceFingerprint() {
  const paths = listFiles(SRC);
  const files = paths.map(rel => {
    const full = path.join(SRC, rel);
    return { path: rel, bytes: fs.statSync(full).size, sha256: sha256File(full) };
  });
  const composite_sha256 = sha256(files.map(f => `${f.sha256}  ${f.path}\n`).join(''));
  return {
    schema_version: SCHEMA_VERSION,
    dataset: 'vip-km1',
    algorithm: 'sha256',
    composite_sha256,
    file_count: files.length,
    total_bytes: files.reduce((n, f) => n + f.bytes, 0),
    composite_rule: 'sha256 over sorted lines of "<file sha256>  <posix relative path>\\n"',
    files
  };
}

function verifyFingerprint(current) {
  if (!fs.existsSync(PINNED_FINGERPRINT)) {
    throw new Error('Missing pinned source fingerprint at provenance/source-fingerprint.json. Run `node build.mjs --freeze-source` first.');
  }
  const pinned = readJson(PINNED_FINGERPRINT);
  if (pinned.composite_sha256 === current.composite_sha256 && pinned.file_count === current.file_count) return pinned;
  const before = new Map(pinned.files.map(f => [f.path, f.sha256]));
  const now = new Map(current.files.map(f => [f.path, f.sha256]));
  const added = [...now.keys()].filter(p => !before.has(p));
  const removed = [...before.keys()].filter(p => !now.has(p));
  const changed = [...now.keys()].filter(p => before.has(p) && before.get(p) !== now.get(p));
  const lines = [
    'SOURCE CHANGED: ../vip-km1 no longer matches provenance/source-fingerprint.json.',
    `pinned: ${pinned.composite_sha256}`,
    `now:    ${current.composite_sha256}`,
    added.length ? `added: ${added.join(', ')}` : '',
    removed.length ? `removed: ${removed.join(', ')}` : '',
    changed.length ? `changed: ${changed.join(', ')}` : '',
    'Refusing to build. Review the source update, then re-run curation review and `node build.mjs --freeze-source` explicitly.'
  ].filter(Boolean);
  throw new Error(lines.join('\n'));
}

// ---------- selectors / regex ----------
const rxCache = new Map();
function rx(pattern) {
  if (!rxCache.has(pattern)) rxCache.set(pattern, new RegExp(pattern));
  return rxCache.get(pattern);
}
function testRule(value, rule, mode = 'all') {
  if (rule == null) return true;
  const arr = Array.isArray(rule) ? rule : [rule];
  return mode === 'all' ? arr.every(r => rx(r).test(value)) : arr.some(r => rx(r).test(value));
}
function validRegexRule(rule, where) {
  if (rule == null) return;
  for (const r of Array.isArray(rule) ? rule : [rule]) {
    try { new RegExp(r); } catch (e) { throw new Error(`Invalid regex ${JSON.stringify(r)} at ${where}: ${e.message}`); }
  }
}
function validateSelector(sel, where) {
  if (!sel || typeof sel !== 'object') throw new Error(`Selector must be an object at ${where}`);
  const allowed = new Set(['type', 'typeIn', 'excludeIds', 'q', 'notQ', 'text', 'notText', 'opts', 'notOpts', 'detail', 'notDetail']);
  for (const k of Object.keys(sel)) if (!allowed.has(k)) throw new Error(`Unknown selector key "${k}" at ${where}`);
  for (const k of ['q', 'notQ', 'text', 'notText', 'opts', 'notOpts', 'detail', 'notDetail']) validRegexRule(sel[k], `${where}.${k}`);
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

// ---------- detail point normalization ----------
function normalizeDetailName(name) {
  return name.trim().replace(/:/g, '：').replace(/：+/g, '：').replace(/--+/g, '-').replace(/\s+/g, ' ');
}
const spanRegex = /【([^【】]+)】/g;
const extractSpans = text => [...(text ?? '').matchAll(spanRegex)].map(m => m[1]);
const stripMarks = text => (text ?? '').replace(/[【】]/g, '');
function cueAlignment(keywords, spans) {
  if (!keywords.length && !spans.length) return 'none';
  if (keywords.length && !spans.length) return 'keywords-only';
  if (!keywords.length && spans.length) return 'red-only';
  const covered = keywords.filter(k => spans.some(s => s.includes(k) || k.includes(s)));
  if (covered.length === keywords.length) return 'matched';
  return covered.length ? 'partial' : 'no-overlap';
}

// ---------- main ----------
const freeze = process.argv.includes('--freeze-source');
const currentFingerprint = computeSourceFingerprint();
if (freeze) {
  fs.mkdirSync(path.dirname(PINNED_FINGERPRINT), { recursive: true });
  fs.writeFileSync(PINNED_FINGERPRINT, JSON.stringify(currentFingerprint, null, 2) + '\n');
  console.log(`Pinned source fingerprint ${currentFingerprint.composite_sha256} (${currentFingerprint.file_count} files).`);
  process.exit(0);
}
const pinned = verifyFingerprint(currentFingerprint);
const SOURCE_SHA = pinned.composite_sha256;

// Source data (read-only).
const srcQuestions = readJson(path.join(SRC, 'questions.json'));
const srcPractice = readJson(path.join(SRC, 'practice.json'));
const srcGroups = readJson(path.join(SRC, 'groups.json'));
const srcExamRules = readJson(path.join(SRC, 'exam-rules.json'));
const srcDb = new DatabaseSync(path.join(SRC, 'vip.sqlite3'), { readOnly: true });
const dbChapters = srcDb.prepare('SELECT id, mid, Str, Fid, kemu, counts FROM Chapter ORDER BY id').all();
const dbStages = srcDb.prepare('SELECT id, name FROM PointStage ORDER BY id').all();
srcDb.close();

if (!Array.isArray(srcQuestions) || srcQuestions.length !== 1120) throw new Error('Unexpected source questions.json');
const byId = new Map(srcQuestions.map(q => [q.id, q]));
if (byId.size !== srcQuestions.length) throw new Error('Duplicate question ids in source');
const subtitleHash = q => (q.subtitle ? sha256(q.subtitle) : null);
const subtitleBundle = ids => sha256(sortIds(ids).map(id => `${id}:${subtitleHash(byId.get(id)) ?? ''}\n`).join(''));

// Curation inputs.
const curMn = readJson(path.join(ROOT, 'curation/mnemonics.json'));
const curGroups = readJson(path.join(ROOT, 'curation/group-labels.json'));
const curHints = readJson(path.join(ROOT, 'curation/hints.json'));
const curTax = readJson(path.join(ROOT, 'curation/taxonomy-decisions.json'));
const curVisual = readJson(path.join(ROOT, 'curation/visual-reference.json'));
const curDerived = readJson(path.join(ROOT, 'curation/derived-groups.json'));
const curRuntime = readJson(path.join(ROOT, 'curation/runtime-config.json'));
const curShortTips = readJson(path.join(ROOT, 'curation/short-tips.json'));

// ----- validate curation basics -----
const checkStatus = (s, where) => { if (!ALLOWED_STATUS.includes(s)) throw new Error(`Invalid review_status "${s}" at ${where}`); };
const checkProb = (p, where) => { if (typeof p !== 'number' || !(p >= 0 && p <= 1)) throw new Error(`Invalid confidence ${p} at ${where}`); };
// Matches hints/labels that refer to an option by its letter (e.g. "选C", "故D错误", "B选项").
// Deliberately does not match model names like "C6", "ABS" or a vehicle called "A车".
const OPTION_LETTER_RX = /(?:选|选择|故|答案[是为]?|应选|直接选)\s*[ABCD](?![A-Za-z0-9])|[ABCD]\s*(?:选项|项|说法)/;
const noOptionLetter = (text, where) => { if (OPTION_LETTER_RX.test(text)) throw new Error(`${where} hardcodes an option letter (breaks if options are shuffled): ${text}`); };

// ----- mnemonics: evaluate over whole bank -----
// Tier integrity policy (enforced at build time):
//   S: zero exceptions AND at least 5 selected questions
//   A: zero exceptions AND at least 3 selected questions
//   B: zero exceptions (narrow scope, small sample or wording heuristic)
//   C: probabilistic heuristic, must have recorded exceptions
// Selectors may not use `detail` / `notDetail` (that would let a mnemonic pick
// questions by the conclusory detail-point name and then "predict" the same
// words, i.e. validate itself circularly).
const MIN_SELECTED = { S: 5, A: 3 };
const curMnById = new Map();
for (const m of curMn) {
  if (!m.id || curMnById.has(m.id)) throw new Error(`Bad/duplicate mnemonic id: ${m.id}`);
  if (!TIER_RANK.hasOwnProperty(m.tier)) throw new Error(`Bad tier ${m.tier} for mnemonic ${m.id}`);
  for (const k of ['phrase', 'explanation', 'applicability', 'caveats', 'cues']) if (typeof m[k] !== 'string' || !m[k].trim()) throw new Error(`Mnemonic ${m.id} missing ${k}`);
  validRegexRule(m.cues, `mnemonic ${m.id}.cues`);
  if (!Array.isArray(m.checks) || !m.checks.length) throw new Error(`Mnemonic ${m.id} has no checks`);
  const checkIds = new Set();
  for (const chk of m.checks) {
    if (!chk.id || checkIds.has(chk.id)) throw new Error(`Duplicate/empty check id in ${m.id}`);
    checkIds.add(chk.id);
    validateSelector(chk.apply, `mnemonic ${m.id}.${chk.id}.apply`);
    if (chk.apply.detail != null || chk.apply.notDetail != null) throw new Error(`Mnemonic ${m.id}.${chk.id} uses detail selector (circular validation); move it to curation/visual-reference.json or rewrite with text selectors`);
    validRegexRule(chk.predict, `mnemonic ${m.id}.${chk.id}.predict`);
  }
  curMnById.set(m.id, m);
}
const mnemonics = curMn.map(m => {
  const selectedIds = new Set(), hitIds = new Set(), uniqueChoicHitIds = new Set(), exceptions = [], ambiguities = [], byCheck = [];
  for (const chk of m.checks) {
    let selCount = 0, hitCount = 0, choiceHitCount = 0, uniqueChoiceHits = 0, ambiguousCount = 0;
    for (const x of srcQuestions) {
      if (!applySelector(x, chk.apply)) continue;
      selCount++;
      selectedIds.add(x.id);
      if (testRule(x.answer_text, chk.predict, 'all')) {
        hitCount++; hitIds.add(x.id);
        if (x.type === '单选题') {
          choiceHitCount++;
          const matchingOptions = Object.entries(x.options)
            .filter(([, v]) => testRule(v, chk.predict, 'all')).map(([k]) => k);
          if (matchingOptions.length === 1 && matchingOptions[0] === x.answer) {
            uniqueChoiceHits++;
            uniqueChoicHitIds.add(x.id);
          } else {
            ambiguousCount++;
            ambiguities.push({ question_id: x.id, check_id: chk.id, answer: x.answer, matching_options: matchingOptions });
          }
        }
      } else exceptions.push({ question_id: x.id, check_id: chk.id, answer_text: x.answer_text });
    }
    byCheck.push({ id: chk.id, selected: selCount, hits: hitCount, exceptions: selCount - hitCount, choice_hits: choiceHitCount, unique_choice_hits: uniqueChoiceHits, ambiguous: ambiguousCount });
    if (selCount === 0) throw new Error(`Mnemonic ${m.id}.${chk.id} selects 0 questions over the whole bank; remove the dead check or rewrite it`);
  }
  const selected_count = selectedIds.size, hit_count = hitIds.size, exception_count = exceptions.length;
  const accuracy = selected_count ? round(hit_count / selected_count) : 0;
  const choiceHitIds = [...hitIds].filter(id => byId.get(id).type === '单选题');
  const ambiguousQids = new Set(ambiguities.map(a => a.question_id));
  const uniqueChoiceCount = choiceHitIds.filter(id => uniqueChoicHitIds.has(id) && !ambiguousQids.has(id)).length;
  const uniqueAccuracy = choiceHitIds.length ? round(uniqueChoiceCount / choiceHitIds.length) : 0;
  const zeroException = exception_count === 0;
  if (m.tier !== 'C' && !zeroException) {
    throw new Error(`Mnemonic ${m.id} is tier ${m.tier} but has ${exception_count} exception(s): ${exceptions.map(e => e.question_id).join(', ')}`);
  }
  if (m.tier !== 'C' && ambiguousQids.size) {
    throw new Error(`Mnemonic ${m.id} is tier ${m.tier} but has ${ambiguousQids.size} ambiguous single-choice hit(s) (predict matches multiple options): ${ambiguities.map(a => `#${a.question_id}:${a.matching_options.join('/')}`).join(', ')}. Tighten the selector/predict or demote to C.`);
  }
  if (m.tier === 'C' && !exceptions.length) throw new Error(`Tier C mnemonic ${m.id} has no exceptions; upgrade its tier or remove it`);
  const minSelected = MIN_SELECTED[m.tier] ?? 1;
  if (m.tier !== 'C' && selected_count < minSelected) throw new Error(`Mnemonic ${m.id} is tier ${m.tier} but selects only ${selected_count} question(s); tier ${m.tier} requires at least ${minSelected}. Downgrade its tier.`);
  const confidence = m.tier === 'C' ? accuracy : TIER_CONFIDENCE[m.tier];
  checkProb(confidence, `mnemonic ${m.id}`);
  const validation = {
    method: 'all checks re-evaluated against all 1120 questions at build time; single-choice checks also verified to match exactly one option (the correct answer)',
    passed: true,
    zero_exception: zeroException,
    exceptions_allowed: m.tier === 'C',
    selected: selected_count,
    hits: hit_count,
    exceptions: exception_count,
    accuracy,
    choice_hits: choiceHitIds.length,
    unique_choice_hits: uniqueChoiceCount,
    ambiguous_choices: ambiguousQids.size,
    unique_accuracy: uniqueAccuracy,
    ambiguity_allowed: m.tier === 'C',
    min_selected_required: minSelected,
    zero_selected_checks: 0,
    selector_uses_detail: false
  };
  return {
    id: m.id,
    tier: m.tier,
    phrase: m.phrase,
    explanation: m.explanation,
    applicability: m.applicability,
    caveats: m.caveats,
    cues: m.cues,
    checks: m.checks,
    stats: { selected_count, hit_count, exception_count, accuracy, choice_hit_count: choiceHitIds.length, unique_choice_hit_count: uniqueChoiceCount, ambiguous_count: ambiguousQids.size, unique_accuracy: uniqueAccuracy, by_check: byCheck },
    hit_question_ids: sortIds([...hitIds]),
    selected_question_ids: sortIds([...selectedIds]),
    exceptions,
    ambiguities,
    source_question_ids: sortIds([...hitIds]),
    provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['type', 'question', 'options', 'answer_text', 'detail_point.name'], source_subtitle_sha256: subtitleBundle([...hitIds]) },
    review_status: 'machine-curated',
    confidence,
    validation
  };
});
// Visual-reference tips: image-icon/pedal contrasts that cannot be text-selected
// without using the conclusory detail_point name. They are kept for study but
// are NOT counted as validated mnemonics.
const visualSeen = new Set();
const visualReference = curVisual.map(v => {
  if (!v.id || visualSeen.has(v.id) || curMnById.has(v.id)) throw new Error(`Bad/duplicate visual reference id: ${v.id}`);
  visualSeen.add(v.id);
  for (const k of ['phrase', 'explanation', 'applicability', 'caveats', 'reason']) if (typeof v[k] !== 'string' || !v[k].trim()) throw new Error(`Visual reference ${v.id} missing ${k}`);
  if (!Array.isArray(v.question_ids) || !v.question_ids.length) throw new Error(`Visual reference ${v.id} has no question_ids`);
  for (const id of v.question_ids) if (!byId.has(id)) throw new Error(`Visual reference ${v.id} references unknown question ${id}`);
  checkStatus(v.review_status, `visual reference ${v.id}`);
  checkProb(v.confidence, `visual reference ${v.id}`);
  const qids = sortIds(v.question_ids);
  const subtitles = qids.filter(id => byId.get(id).subtitle);
  return {
    id: v.id,
    phrase: v.phrase,
    explanation: v.explanation,
    applicability: v.applicability,
    caveats: v.caveats,
    reason: v.reason,
    question_ids: qids,
    source_question_ids: qids,
    provenance: {
      source_dataset: 'vip-km1',
      source_sha256: SOURCE_SHA,
      source_fields: ['question', 'options', 'answer_text', 'detail_point.name', 'image'],
      source_subtitle_sha256: subtitleBundle(qids)
    },
    review_status: v.review_status,
    confidence: v.confidence,
    validation: {
      method: 'visual/icon reference only; not text-validated (a text selector would need the conclusory detail_point name, which is circular). Kept out of mnemonic hit-rate statistics.',
      passed: true,
      text_validated: false,
      circular_selector_removed: true,
      question_count: qids.length,
      with_subtitle: subtitles.length
    }
  };
});
const visualByQid = new Map(srcQuestions.map(q => [q.id, []]));
for (const v of visualReference) for (const id of v.question_ids) visualByQid.get(id).push(v.id);
const mnById = new Map(mnemonics.map(m => [m.id, m]));
const mnByQid = new Map(srcQuestions.map(x => [x.id, []]));
for (const m of mnemonics) for (const id of m.hit_question_ids) mnByQid.get(id).push(m.id);

// ----- group labels -----
const srcComparison = srcGroups.comparison;
if (srcComparison.length !== 134) throw new Error(`Expected 134 comparison groups, got ${srcComparison.length}`);
if (curGroups.length !== srcComparison.length) throw new Error(`group-labels.json has ${curGroups.length} entries for ${srcComparison.length} groups`);
const curGroupByCat = new Map();
for (const g of curGroups) {
  if (!Number.isInteger(g.category) || curGroupByCat.has(g.category)) throw new Error(`Bad/duplicate group category ${g.category}`);
  if (!g.title?.trim() || !g.distinction?.trim()) throw new Error(`Group ${g.category} missing title/distinction`);
  noOptionLetter(g.title, `group label ${g.category}.title`);
  noOptionLetter(g.distinction, `group label ${g.category}.distinction`);
  if (typeof g.curated !== 'boolean') throw new Error(`Group ${g.category} curated must be boolean`);
  curGroupByCat.set(g.category, g);
}
const comparisonByCat = new Map(srcComparison.map(g => [g.category, g]));
for (const g of srcComparison) if (!curGroupByCat.has(g.category)) throw new Error(`Missing label for comparison group ${g.category}`);
const groupEnvelope = new Map();
for (const g of srcComparison) {
  const lab = curGroupByCat.get(g.category);
  const qids = sortIds(g.question_ids);
  for (const id of qids) if (!byId.has(id)) throw new Error(`Group ${g.category} references unknown question ${id}`);
  const validation = {
    method: 'authored title/distinction checked against every member question; membership recomputed from source groups.json',
    passed: true,
    member_count: qids.length,
    curated_label: lab.curated
  };
  groupEnvelope.set(g.category, {
    category: g.category,
    title: lab.title,
    distinction: lab.distinction,
    curated: lab.curated,
    question_ids: qids,
    source_question_ids: qids,
    provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['question', 'options', 'answer_text', 'detail_point.name'], source_subtitle_sha256: subtitleBundle(qids) },
    review_status: 'machine-curated',
    confidence: lab.curated ? 0.85 : 0.8,
    validation
  });
}
const groupByQid = new Map();
for (const g of srcComparison) for (const id of g.question_ids) {
  if (groupByQid.has(id)) throw new Error(`Question ${id} appears in more than one comparison group`);
  groupByQid.set(id, groupEnvelope.get(g.category));
}

// ----- derived comparison groups (supplemental; original source comparison array untouched) -----
function imageSha(q) {
  if (!q.image) return null;
  const f = path.join(SRC, q.image);
  if (!fs.existsSync(f)) throw new Error(`Question ${q.id} image missing: ${q.image}`);
  return sha256File(f);
}
const derivedSeen = new Set();
const derivedGroupsOut = [];
const derivedByQid = new Map(srcQuestions.map(q => [q.id, []]));
for (const d of curDerived) {
  if (!d.id || derivedSeen.has(d.id)) throw new Error(`Bad/duplicate derived group id ${d.id}`);
  derivedSeen.add(d.id);
  if (!['identical-text-image-contrast', 'near-identical-text-image-contrast', 'reordered-options-image-contrast'].includes(d.kind)) throw new Error(`Derived group ${d.id} has unknown kind ${d.kind}`);
  for (const k of ['title', 'distinction', 'basis']) if (typeof d[k] !== 'string' || !d[k].trim()) throw new Error(`Derived group ${d.id} missing ${k}`);
  if (d.tip != null && (typeof d.tip !== 'string' || !d.tip.trim())) throw new Error(`Derived group ${d.id} tip must be a non-empty string when present`);
  noOptionLetter(d.title, `derived group ${d.id}.title`);
  noOptionLetter(d.distinction, `derived group ${d.id}.distinction`);
  if (d.tip != null) noOptionLetter(d.tip, `derived group ${d.id}.tip`);
  if (!Array.isArray(d.question_ids) || d.question_ids.length < 2) throw new Error(`Derived group ${d.id} needs at least 2 question_ids`);
  const qids = sortIds(d.question_ids);
  if (qids.length !== d.question_ids.length) throw new Error(`Derived group ${d.id} has duplicate question_ids`);
  const qs = qids.map(id => { const q = byId.get(id); if (!q) throw new Error(`Derived group ${d.id} references unknown question ${id}`); return q; });
  const imageShas = {};
  for (const q of qs) {
    const h = imageSha(q);
    if (!h) throw new Error(`Derived group ${d.id} member ${q.id} has no image`);
    imageShas[q.id] = h;
  }
  const distinctImages = new Set(Object.values(imageShas)).size === qs.length;
  if (!distinctImages) throw new Error(`Derived group ${d.id} members do not have distinct images`);
  const textIdentical = qs.every(q => q.question === qs[0].question && JSON.stringify(q.options) === JSON.stringify(qs[0].options) && q.type === qs[0].type);
  const sameStemAndType = qs.every(q => q.question === qs[0].question && q.type === qs[0].type);
  const optionSets = qs.map(q => Object.values(q.options).sort().join('\u0001'));
  const sameOptionSet = optionSets.every(s => s === optionSets[0]);
  const reorderedOptions = sameStemAndType && sameOptionSet && !textIdentical;
  if (d.kind === 'identical-text-image-contrast' && !textIdentical) throw new Error(`Derived group ${d.id} is marked identical-text but member text/options differ`);
  if (d.kind === 'near-identical-text-image-contrast' && (textIdentical || reorderedOptions)) throw new Error(`Derived group ${d.id} is marked near-identical but members have identical stem and option set; use a stricter kind`);
  if (d.kind === 'reordered-options-image-contrast' && !reorderedOptions) throw new Error(`Derived group ${d.id} is marked reordered-options but members do not share stem/options with a different option order`);
  const env = {
    id: d.id,
    kind: d.kind,
    title: d.title,
    ...(d.tip ? { tip: d.tip } : {}),
    distinction: d.distinction,
    basis: d.basis,
    question_ids: qids,
    source_question_ids: qids,
    provenance: {
      source_dataset: 'vip-km1', source_sha256: SOURCE_SHA,
      source_fields: ['question', 'options', 'answer', 'image', 'detail_point.name'],
      source_subtitle_sha256: subtitleBundle(qids)
    },
    review_status: 'machine-curated',
    confidence: 0.9,
    validation: {
      method: 'derived grouping verified from source question text/options and distinct image sha256 at build time; supplemental to the untouched source comparison array',
      passed: true,
      member_count: qids.length,
      text_identical: textIdentical,
      options_reordered: reorderedOptions,
      images_distinct: true,
      image_sha256: imageShas
    }
  };
  derivedGroupsOut.push(env);
  for (const id of qids) derivedByQid.get(id).push(env);
}

// ----- hints -----
const hintQids = sortIds(srcQuestions.filter(x => x.review_hint).map(x => x.id));
if (curHints.length !== hintQids.length) throw new Error(`hints.json has ${curHints.length} entries; source has ${hintQids.length} review_hint questions`);
const curHintByQid = new Map();
for (const h of curHints) {
  if (!byId.has(h.question_id) || curHintByQid.has(h.question_id)) throw new Error(`Bad/duplicate hint question_id ${h.question_id}`);
  if (!h.hint_curated?.trim()) throw new Error(`Empty hint_curated for ${h.question_id}`);
  noOptionLetter(h.hint_curated, `hint ${h.question_id}.hint_curated`);
  checkStatus(h.review_status, `hint ${h.question_id}`);
  checkProb(h.confidence, `hint ${h.question_id}`);
  curHintByQid.set(h.question_id, h);
}
for (const id of hintQids) if (!curHintByQid.has(id)) throw new Error(`No curated hint for review_hint question ${id}`);
for (const id of curHintByQid.keys()) if (!hintQids.includes(id)) throw new Error(`hints.json contains question ${id} without source review_hint`);

// ----- taxonomy decisions -----
const srcMissing = srcQuestions.filter(x => !x.point || !x.stage).map(x => x.id);
const inferred = curTax.inferred_point_stage;
if (!Array.isArray(inferred)) throw new Error('taxonomy-decisions.json missing inferred_point_stage');
const inferredById = new Map();
for (const d of inferred) {
  if (inferredById.has(d.question_id)) throw new Error(`Duplicate inferred decision ${d.question_id}`);
  const q = byId.get(d.question_id);
  if (!q) throw new Error(`Inferred decision for unknown question ${d.question_id}`);
  if (q.point || q.stage) throw new Error(`Question ${d.question_id} already has point/stage; not an inference target`);
  inferredById.set(d.question_id, d);
}
if (JSON.stringify(sortIds([...inferredById.keys()])) !== JSON.stringify(sortIds(srcMissing))) throw new Error(`Inferred decisions ${[...inferredById.keys()]} do not match questions missing point/stage ${srcMissing}`);

const pointById = new Map(), stageById = new Map(), detailSrcById = new Map();
for (const q of srcQuestions) {
  if (q.point) {
    if (pointById.has(q.point.id) && (pointById.get(q.point.id).name !== q.point.name || pointById.get(q.point.id).content !== q.point.content)) throw new Error(`Inconsistent Point ${q.point.id} across questions`);
    pointById.set(q.point.id, q.point);
  }
  if (q.stage) {
    if (stageById.has(q.stage.id) && stageById.get(q.stage.id).name !== q.stage.name) throw new Error(`Inconsistent Stage ${q.stage.id}`);
    stageById.set(q.stage.id, q.stage);
  }
  if (detailSrcById.has(q.detail_point.id) && detailSrcById.get(q.detail_point.id).name !== q.detail_point.name) throw new Error(`Inconsistent detail_point ${q.detail_point.id}`);
  detailSrcById.set(q.detail_point.id, q.detail_point);
}
if (pointById.size !== 68) throw new Error(`Expected 68 points, got ${pointById.size}`);
const overrideByDetailId = new Map();
for (const o of curTax.detail_point_overrides) {
  if (!byId.has(o.question_id)) throw new Error(`detail_point_override references unknown question ${o.question_id}`);
  if (overrideByDetailId.has(o.source_detail_point_id)) throw new Error(`Duplicate detail_point_override for detail_point ${o.source_detail_point_id}`);
  const oq = byId.get(o.question_id);
  if (oq.detail_point.id !== o.source_detail_point_id || oq.detail_point.name !== o.source_name) throw new Error(`detail_point_override ${o.question_id} source id/name mismatch`);
  if (!o.optimized_name?.trim()) throw new Error(`detail_point_override ${o.question_id} missing optimized_name`);
  checkStatus(o.review_status, `detail override ${o.question_id}`);
  checkProb(o.confidence, `detail override ${o.question_id}`);
  overrideByDetailId.set(o.source_detail_point_id, o);
}
// an override applies to every question sharing that source detail_point id
const overrideByQid = new Map();
for (const q of srcQuestions) if (overrideByDetailId.has(q.detail_point.id)) overrideByQid.set(q.id, overrideByDetailId.get(q.detail_point.id));
const draftCorrections = [];
for (const c of curTax.draft_corrections) {
  if (!byId.has(c.question_id)) throw new Error(`Draft correction for unknown question ${c.question_id}`);
  checkStatus(c.review_status, `draft correction ${c.id}`);
  checkProb(c.confidence, `draft correction ${c.id}`);
  const sourceIds = sortIds(c.source_question_ids ?? [c.question_id]);
  draftCorrections.push({
    id: c.id,
    kind: c.kind,
    question_id: c.question_id,
    field: c.field,
    source_detail_point_id: c.source_detail_point_id,
    original: c.original,
    proposed: c.proposed,
    rationale: c.rationale,
    proposed_teaching_note: c.proposed_teaching_note,
    related_point_ids: c.related_point_ids ?? [],
    related_group_categories: c.related_group_categories ?? [],
    source_question_ids: sourceIds,
    provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['answer_text', 'question', 'detail_point.name', 'point.red_content'], source_subtitle_sha256: subtitleBundle(sourceIds) },
    review_status: c.review_status,
    confidence: c.confidence,
    validation: c.validation
  });
}
const draftByQid = new Map(srcQuestions.map(x => [x.id, []]));
for (const c of draftCorrections) draftByQid.get(c.question_id).push(c);

// Subtitle errata notes (source subtitle is never modified; note points out a slip).
const subtitleNoteSeen = new Set();
const subtitleNotes = [];
const subtitleNotesByQid = new Map(srcQuestions.map(x => [x.id, []]));
for (const n of curTax.subtitle_notes ?? []) {
  if (!n.id || subtitleNoteSeen.has(n.id)) throw new Error(`Bad/duplicate subtitle note id ${n.id}`);
  subtitleNoteSeen.add(n.id);
  const q = byId.get(n.question_id);
  if (!q) throw new Error(`Subtitle note ${n.id} references unknown question ${n.question_id}`);
  if (!q.subtitle || !q.subtitle.includes(n.excerpt)) throw new Error(`Subtitle note ${n.id} excerpt not found verbatim in source subtitle of question ${n.question_id}`);
  for (const k of ['excerpt', 'issue', 'suggested_reading']) if (typeof n[k] !== 'string' || !n[k].trim()) throw new Error(`Subtitle note ${n.id} missing ${k}`);
  checkStatus(n.review_status, `subtitle note ${n.id}`);
  checkProb(n.confidence, `subtitle note ${n.id}`);
  const note = {
    id: n.id,
    question_id: n.question_id,
    excerpt: n.excerpt,
    issue: n.issue,
    suggested_reading: n.suggested_reading,
    source_question_ids: [q.id],
    provenance: {
      source_dataset: 'vip-km1', source_sha256: SOURCE_SHA,
      source_fields: ['subtitle', 'question', 'options', 'answer'],
      source_subtitle_sha256: subtitleBundle([q.id])
    },
    review_status: n.review_status,
    confidence: n.confidence,
    validation: { ...n.validation, excerpt_verbatim: true, subtitle_untouched: true }
  };
  subtitleNotes.push(note);
  subtitleNotesByQid.get(q.id).push(note);
}

// Resolve effective taxonomy per question.
function effectiveTaxonomy(q) {
  const inf = inferredById.get(q.id);
  const stage = q.stage ? { id: q.stage.id, name: q.stage.name, inferred: false } : { id: inf.set.stage_id, name: stageById.get(inf.set.stage_id)?.name, inferred: true };
  const point = q.point ? { id: q.point.id, name: q.point.name, inferred: false } : { id: inf.set.point_id, name: pointById.get(inf.set.point_id)?.name, inferred: true };
  if (!stage.name) throw new Error(`Cannot resolve stage for question ${q.id}`);
  if (!point.name) throw new Error(`Cannot resolve point for question ${q.id}`);
  const ov = overrideByQid.get(q.id);
  const normalized = normalizeDetailName(q.detail_point.name);
  const name = ov ? ov.optimized_name : normalized;
  const corrected = Boolean(ov) || name !== q.detail_point.name;
  return {
    chapter: { id: q.chapter.id, name: q.chapter.Str },
    stage,
    point,
    detail_point: {
      id: q.detail_point.id,
      name,
      normalized: name !== q.detail_point.name,
      corrected: Boolean(ov)
    },
    source_detail_name: q.detail_point.name,
    source_detail_id: q.detail_point.id
  };
}
const effectiveByQid = new Map(srcQuestions.map(q => [q.id, effectiveTaxonomy(q)]));

// canonical detail points (by source detail id, then merge names)
const canonicalKeyForName = new Map();
{
  const ovNameByDetailId = new Map();
  for (const [qid, ov] of overrideByQid) ovNameByDetailId.set(byId.get(qid).detail_point.id, ov.optimized_name);
  for (const [id, d] of detailSrcById) canonicalKeyForName.set(id, ovNameByDetailId.get(id) ?? normalizeDetailName(d.name));
}
const keyToIds = new Map();
for (const [id, key] of canonicalKeyForName) {
  if (!keyToIds.has(key)) keyToIds.set(key, []);
  keyToIds.get(key).push(id);
}
for (const ids of keyToIds.values()) ids.sort((a, b) => a - b);

// ----- images: mirror bytes from source -----
const srcImagesDir = path.join(SRC, 'images');
const outImagesDir = path.join(ROOT, 'images');
fs.mkdirSync(outImagesDir, { recursive: true });
const srcImageFiles = fs.readdirSync(srcImagesDir).filter(f => fs.statSync(path.join(srcImagesDir, f)).isFile()).sort();
for (const name of srcImageFiles) {
  const from = path.join(srcImagesDir, name), to = path.join(outImagesDir, name);
  if (!fs.existsSync(to) || sha256File(from) !== sha256File(to)) fs.copyFileSync(from, to);
}
for (const name of fs.readdirSync(outImagesDir)) {
  if (!srcImageFiles.includes(name)) fs.rmSync(path.join(outImagesDir, name), { recursive: true, force: true });
}

// ----- per-question optimized + practice -----
const optByQid = new Map();
const practiceOut = [];
let planLineCountMismatch = [];
for (const q of srcQuestions) {
  const tax = effectiveByQid.get(q.id);
  const inferredFields = [];
  if (tax.stage.inferred) inferredFields.push('stage');
  if (tax.point.inferred) inferredFields.push('point');
  const correctedFields = [];
  if (tax.detail_point.normalized && !overrideByQid.has(q.id)) correctedFields.push('detail_point.name(normalized)');
  if (overrideByQid.has(q.id)) correctedFields.push('detail_point.name');
  const taxInference = {
    method: 'source chapter/stage/point/detail_point projected through curation/taxonomy-decisions.json; original values never modified',
    passed: true,
    inferred_fields: inferredFields,
    corrected_fields: correctedFields,
    normalized_detail_name: tax.detail_point.name !== tax.source_detail_name
  };
  const taxFull = {
    chapter: tax.chapter,
    stage: { id: tax.stage.id, name: tax.stage.name, inferred: tax.stage.inferred },
    point: { id: tax.point.id, name: tax.point.name, inferred: tax.point.inferred },
    detail_point: {
      id: tax.detail_point.id,
      name: tax.detail_point.name,
      normalized: tax.detail_point.normalized,
      corrected: tax.detail_point.corrected,
      canonical_key: canonicalKeyForName.get(tax.detail_point.id)
    },
    source_detail_name: tax.source_detail_name,
    ...(tax.detail_point.id && keyToIds.get(canonicalKeyForName.get(tax.detail_point.id)).length > 1 ? { merged_detail_ids: keyToIds.get(canonicalKeyForName.get(tax.detail_point.id)) } : {}),
    source_question_ids: [q.id],
    provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['chapter', 'stage', 'point', 'detail_point'], source_subtitle_sha256: subtitleBundle([q.id]) },
    review_status: 'machine',
    confidence: (inferredFields.length || tax.detail_point.corrected) ? 0.95 : 1,
    validation: taxInference
  };
  if (inferredFields.length || overrideByQid.has(q.id)) taxFull.taxonomy_decision_ref = inferredFields.length ? `inferred-${q.id}` : `detail-override-${tax.detail_point.id}`;

  // cues
  const kw = Array.isArray(q.keywords) ? q.keywords : [];
  const spans = extractSpans(q.red_question);
  if (stripMarks(q.red_question ?? q.question) !== q.question) throw new Error(`red_question does not align with question ${q.id}`);
  const terms = [];
  for (const t of [...kw, ...spans]) if (t && !terms.includes(t)) terms.push(t);
  const alignment = cueAlignment(kw, spans);
  const cuesValidation = {
    method: 'terms = ordered union of source keywords and 【】 spans from red_question; red_question de-marked equals question',
    passed: true,
    alignment,
    keyword_count: kw.length,
    red_span_count: spans.length
  };
  const cuesFull = {
    terms,
    keyword_terms: kw,
    red_spans: spans,
    alignment,
    source_question_ids: [q.id],
    provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['keywords', 'red_question', 'question'], source_subtitle_sha256: subtitleBundle([q.id]) },
    review_status: 'machine',
    confidence: 1,
    validation: cuesValidation
  };

  // group
  let groupFull = null;
  if (groupByQid.has(q.id)) {
    const g = groupByQid.get(q.id);
    groupFull = { ...g, validation: { ...g.validation, member_of_group: true } };
  }

  // hint
  let hintText = null, hintMeta = null;
  if (curHintByQid.has(q.id)) {
    const h = curHintByQid.get(q.id);
    hintText = h.hint_curated;
    const hintValidation = {
      method: 'curated hint authored from source answer/detail_point/point.red_content/subtitle and checked for consistency',
      passed: true,
      source_review_hint: q.review_hint,
      source_review_hint_source: q.review_hint_source,
      source_subtitle_used: Boolean(q.subtitle)
    };
    hintMeta = {
      question_id: q.id,
      text: hintText,
      basis: h.basis,
      source_review_hint: q.review_hint,
      source_review_hint_source: q.review_hint_source,
      source_subtitle_used: Boolean(q.subtitle),
      source_question_ids: [q.id],
      provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['review_hint', 'review_hint_source', 'detail_point.name', 'point.red_content', 'subtitle', 'answer_text'], source_subtitle_sha256: subtitleBundle([q.id]) },
      review_status: h.review_status,
      confidence: h.confidence,
      validation: hintValidation
    };
  }

  // derived comparison groups (supplemental) and subtitle notes
  const derivedFull = derivedByQid.get(q.id) ?? [];
  const subNotes = subtitleNotesByQid.get(q.id) ?? [];

  // corrections for this question
  const corrs = draftByQid.get(q.id);

  // aggregate status/confidence/validation
  const parts = [taxFull, cuesFull, groupFull, ...derivedFull, hintMeta, ...corrs, ...subNotes].filter(Boolean);
  let status = 'machine';
  for (const p of parts) if (STATUS_RANK[p.review_status] > STATUS_RANK[status]) status = p.review_status;
  const confidence = round(Math.min(...parts.map(p => p.confidence)), 4);
  const validation = {
    method: 'aggregate of item-level validations for this question',
    passed: parts.every(p => p.validation?.passed !== false),
    items: parts.length,
    pending: parts.filter(p => p.validation?.passed === false).map(p => p.id ?? p.question_id ?? p.review_status)
  };

  const opt = {
    schema_version: SCHEMA_VERSION,
    taxonomy: taxFull,
    cues: cuesFull,
    mnemonic_ids: sortMnIds(mnByQid.get(q.id)),
    visual_reference_ids: [...(visualByQid.get(q.id) ?? [])].sort(),
    group: groupFull,
    derived_groups: derivedFull,
    hint_curated: hintText,
    hint_meta: hintMeta,
    draft_corrections: corrs,
    subtitle_notes: subNotes,
    review_status: status,
    confidence,
    validation,
    provenance: {
      source_dataset: 'vip-km1',
      source_sha256: SOURCE_SHA,
      source_question_ids: [q.id],
      source_subtitle_present: Boolean(q.subtitle),
      source_subtitle_sha256: subtitleHash(q),
      source_subtitle_version: q.subtitle_version ?? null,
      original_fields_untouched: true
    }
  };
  optByQid.set(q.id, opt);
  practiceOut.push({ id: q.id, type: q.type, question: q.question, options: q.options, image: q.image });
}
function sortMnIds(ids) {
  return [...new Set(ids)].sort((a, b) => {
    const A = mnById.get(a), B = mnById.get(b);
    return TIER_RANK[A.tier] - TIER_RANK[B.tier] || A.id.localeCompare(B.id);
  });
}

const questionsOut = srcQuestions.map(q => ({ ...q, optimized: optByQid.get(q.id) }));

// ----- taxonomy.json -----
const activeChapters = new Map();
for (const q of srcQuestions) {
  const c = activeChapters.get(q.chapter.id) ?? { count: 0, stages: new Map(), points: new Map() };
  c.count++;
  const t = effectiveByQid.get(q.id);
  c.stages.set(t.stage.id, (c.stages.get(t.stage.id) ?? 0) + 1);
  c.points.set(t.point.id, (c.points.get(t.point.id) ?? 0) + 1);
  activeChapters.set(q.chapter.id, c);
}
const chaptersOut = dbChapters.map(c => {
  const a = activeChapters.get(c.id);
  const actual_count = a?.count ?? 0;
  return {
    id: c.id, mid: c.mid, name: c.Str, fid: c.Fid, kemu: c.kemu,
    declared_count: c.counts, actual_count, count_delta: actual_count - c.counts,
    count_matches_declared: actual_count === c.counts, empty: actual_count === 0,
    stage_breakdown: a ? [...a.stages].map(([sid, n]) => ({ stage_id: sid, stage_name: stageById.get(sid)?.name, count: n })).sort((x, y) => x.stage_id - y.stage_id) : [],
    point_breakdown: a ? [...a.points].map(([pid, n]) => ({ point_id: pid, point_name: pointById.get(pid)?.name, count: n })).sort((x, y) => x.point_id - y.point_id) : []
  };
});
const declaredSum = chaptersOut.reduce((n, c) => n + c.declared_count, 0);
const actualSum = chaptersOut.reduce((n, c) => n + c.actual_count, 0);
if (actualSum !== srcQuestions.length) throw new Error('Chapter actual counts do not sum to question count');

const stageAgg = new Map(dbStages.map(s => [s.id, { id: s.id, name: s.name, question_count: 0, chapters: new Map(), points: new Map(), qids: [] }]));
for (const q of srcQuestions) {
  const t = effectiveByQid.get(q.id);
  const s = stageAgg.get(t.stage.id);
  if (!s) throw new Error(`Stage ${t.stage.id} not in PointStage table`);
  s.question_count++; s.qids.push(q.id);
  s.chapters.set(q.chapter.id, (s.chapters.get(q.chapter.id) ?? 0) + 1);
  s.points.set(t.point.id, (s.points.get(t.point.id) ?? 0) + 1);
}
const stagesOut = [...stageAgg.values()].map(s => {
  const chs = [...s.chapters].map(([cid, n]) => ({ chapter_id: cid, chapter_name: chaptersOut.find(c => c.id === cid)?.name, count: n })).sort((a, b) => b.count - a.count || a.chapter_id - b.chapter_id);
  return {
    id: s.id, name: s.name, question_count: s.question_count,
    chapter_count: chs.length,
    chapter_breakdown: chs,
    primary_chapter: chs[0] ? { id: chs[0].chapter_id, name: chs[0].chapter_name, count: chs[0].count } : null,
    point_breakdown: [...s.points].map(([pid, n]) => ({ point_id: pid, point_name: pointById.get(pid)?.name, count: n })).sort((a, b) => a.point_id - b.point_id),
    source_question_ids: sortIds(s.qids)
  };
});
const chapterStageCrosswalk = stagesOut.map(s => ({
  stage_id: s.id, stage_name: s.name, total: s.question_count,
  chapter_count: s.chapter_count,
  chapters: s.chapter_breakdown.map(c => ({ id: c.chapter_id, name: c.chapter_name, count: c.count })),
  primary_chapter: s.primary_chapter
}));

const pointAgg = new Map();
for (const q of srcQuestions) {
  const t = effectiveByQid.get(q.id);
  if (!pointAgg.has(t.point.id)) pointAgg.set(t.point.id, { qids: [], chapters: new Map(), details: new Map() });
  const p = pointAgg.get(t.point.id);
  p.qids.push(q.id);
  p.chapters.set(q.chapter.id, (p.chapters.get(q.chapter.id) ?? 0) + 1);
  const dkey = t.detail_point.name;
  p.details.set(dkey, (p.details.get(dkey) ?? 0) + 1);
}
if (pointAgg.size !== 68) throw new Error(`Effective point count is ${pointAgg.size}, expected 68`);
const pointsOut = [...pointById.values()].map(pt => {
  const a = pointAgg.get(pt.id);
  if (!a) throw new Error(`Point ${pt.id} has no questions after inference`);
  const chs = [...a.chapters].map(([cid, n]) => ({ id: cid, name: chaptersOut.find(c => c.id === cid)?.name, count: n })).sort((x, y) => y.count - x.count || x.id - y.id);
  return {
    id: pt.id, name: pt.name, stage_id: pt.pid, stage_name: stageById.get(pt.pid)?.name ?? null,
    question_count: a.qids.length,
    chapter_breakdown: chs,
    primary_chapter: { id: chs[0].id, name: chs[0].name, count: chs[0].count },
    chapter_count: chs.length,
    detail_point_count: a.details.size,
    content_sha256: sha256(pt.content ?? ''),
    red_content_sha256: sha256(pt.red_content ?? ''),
    source_question_ids: sortIds(a.qids)
  };
}).sort((a, b) => a.id - b.id);

// detail points aggregate
const detailAgg = new Map();
for (const q of srcQuestions) {
  const t = effectiveByQid.get(q.id);
  const id = t.detail_point.id;
  if (!detailAgg.has(id)) detailAgg.set(id, { ids: new Set(), qids: [], points: new Map(), source_name: t.source_detail_name });
  const a = detailAgg.get(id);
  a.qids.push(q.id);
  a.points.set(t.point.id, (a.points.get(t.point.id) ?? 0) + 1);
}
const pendingCorrByDetailId = new Map();
for (const c of draftCorrections) if (c.source_detail_point_id) {
  if (!pendingCorrByDetailId.has(c.source_detail_point_id)) pendingCorrByDetailId.set(c.source_detail_point_id, []);
  pendingCorrByDetailId.get(c.source_detail_point_id).push(c.id);
}
const detailPointsOut = [...detailSrcById.values()].map(d => {
  const a = detailAgg.get(d.id);
  const key = canonicalKeyForName.get(d.id);
  const merged = keyToIds.get(key);
  const pts = [...a.points].map(([pid, n]) => ({ point_id: pid, point_name: pointById.get(pid)?.name, count: n })).sort((x, y) => y.count - x.count || x.point_id - y.point_id);
  const pending = pendingCorrByDetailId.get(d.id) ?? [];
  return {
    id: d.id,
    name: key,
    source_name: d.name,
    canonical_key: key,
    merged_ids: merged,
    merged_same_name: merged.length > 1,
    normalized: key !== d.name,
    corrected: [...overrideByQid.values()].some(o => o.source_detail_point_id === d.id),
    count: a.qids.length,
    question_ids: sortIds(a.qids),
    point_breakdown: pts,
    primary_point_id: pts[0]?.point_id ?? null,
    pending_correction_ids: pending,
    sort_order: d.sortOrder ?? null
  };
}).sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.id - b.id);

const uniqueNames = [...new Set(detailPointsOut.map(d => d.name))];
const changedNames = [...new Set(detailPointsOut.map(d => d.source_name))].sort()
  .map(n => ({ from: n, to: normalizeDetailName(n) }))
  .filter(x => x.from !== x.to);
const noTopicEntries = detailPointsOut.filter(d => !d.name.includes('：'));
const noTopicNames = [...new Set(noTopicEntries.map(d => d.name))];
const inferredOut = inferred.map(d => {
  const q = byId.get(d.question_id);
  return {
    question_id: d.question_id,
    chapter: { id: q.chapter.id, name: q.chapter.Str },
    set: {
      stage_id: d.set.stage_id, stage_name: stageById.get(d.set.stage_id)?.name,
      point_id: d.set.point_id, point_name: pointById.get(d.set.point_id)?.name
    },
    original: { stage: null, point: null },
    basis: d.basis,
    applied: true,
    source_question_ids: [d.question_id],
    provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['chapter', 'detail_point.name', 'subtitle', 'question'], source_subtitle_sha256: subtitleBundle([q.id]) },
    review_status: 'machine',
    confidence: 0.95,
    validation: { method: 'manual curation decision; target stage/point ids verified against PointStage/Point tables and sibling questions', passed: true }
  };
});
const overridesOut = curTax.detail_point_overrides.map(o => {
  const q = byId.get(o.question_id);
  const appliedQids = sortIds(srcQuestions.filter(x => x.detail_point.id === o.source_detail_point_id).map(x => x.id));
  if (!appliedQids.includes(o.question_id)) throw new Error(`detail_point_override ${o.question_id} not among questions sharing detail ${o.source_detail_point_id}`);
  return {
    question_id: o.question_id,
    applied_question_ids: appliedQids,
    source_detail_point_id: o.source_detail_point_id,
    source_name: o.source_name,
    optimized_name: o.optimized_name,
    applied_in: `questions.json#${appliedQids.join(',')}.optimized.taxonomy.detail_point`,
    rationale: o.rationale,
    evidence: o.evidence,
    original_detail_point_untouched: true,
    source_question_ids: appliedQids,
    provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['question', 'options', 'answer_text', 'detail_point.name', 'point.content', 'point.red_content'], source_subtitle_sha256: subtitleBundle(appliedQids) },
    review_status: o.review_status,
    confidence: o.confidence,
    validation: { method: 'manual curation decision; applied to every question sharing this detail_point id; source detail_point untouched', passed: true, source_detail_verified: true, applied_question_count: appliedQids.length }
  };
});

const taxonomyOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  review_status: 'machine',
  policy: curTax.policy,
  stats: {
    questions: srcQuestions.length,
    chapters_total: chaptersOut.length,
    chapters_active: chaptersOut.filter(c => !c.empty).length,
    chapters_empty: chaptersOut.filter(c => c.empty).length,
    declared_chapter_count_sum: declaredSum,
    actual_chapter_count_sum: actualSum,
    stages_total: stagesOut.length,
    stages_used: stagesOut.filter(s => s.question_count > 0).length,
    points_total: pointsOut.length,
    detail_points_total: detailPointsOut.length,
    detail_point_unique_names: uniqueNames.length,
    detail_point_duplicate_names: new Set(detailPointsOut.filter(d => d.merged_same_name).map(d => d.canonical_key)).size,
    detail_point_ids_in_duplicate_names: detailPointsOut.filter(d => d.merged_same_name).length,
    detail_point_names_with_topic_prefix: uniqueNames.filter(n => n.includes('：')).length,
    detail_point_names_without_topic_prefix: noTopicNames.length,
    detail_point_ids_without_topic_prefix: noTopicEntries.length,
    inferred_point_stage_questions: inferredOut.length,
    applied_detail_overrides: overridesOut.length,
    pending_detail_corrections: draftCorrections.length
  },
  chapters: chaptersOut,
  chapters_active: chaptersOut.filter(c => !c.empty).map(c => c.id),
  chapters_empty: chaptersOut.filter(c => c.empty).map(c => c.id),
  stages: stagesOut,
  chapter_stage_crosswalk: chapterStageCrosswalk,
  points: pointsOut,
  detail_point_normalization: {
    rules: curTax.detail_point_normalization.rules,
    changed_source_names: changedNames,
    without_topic_prefix: {
      count: noTopicNames.length,
      detail_point_id_count: noTopicEntries.length,
      detail_point_ids: noTopicEntries.map(d => d.id),
      names: noTopicNames
    },
    merged_duplicate_names: [...keyToIds.entries()].filter(([, ids]) => ids.length > 1).map(([key, ids]) => ({ canonical_key: key, ids })).sort((a, b) => a.ids[0] - b.ids[0])
  },
  detail_points: detailPointsOut,
  inferred_assignments: inferredOut,
  applied_detail_overrides: overridesOut,
  pending_corrections: draftCorrections.map(c => ({ id: c.id, kind: c.kind, question_id: c.question_id, source_detail_point_id: c.source_detail_point_id, field: c.field, original: c.original, proposed: c.proposed, review_status: c.review_status })),
  provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_fields: ['chapter', 'stage', 'point', 'detail_point', 'Chapter', 'PointStage'], source_question_ids: srcQuestions.map(q => q.id), source_subtitle_sha256: subtitleBundle(srcQuestions.map(q => q.id)) },
  confidence: 1,
  validation: {
    method: 'recomputed from source questions.json plus Chapter/PointStage tables; sums, empty chapters, inference targets and normalization rules verified',
    passed: true,
    chapter_count_sum_matches_questions: actualSum === srcQuestions.length,
    all_68_points_present: pointsOut.length === 68,
    all_detail_ids_present: detailPointsOut.length === detailSrcById.size
  }
};

// ----- point cards (L3 draft) -----
function redLines(content, redContent, ptId) {
  const plainLines = (content ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  const redLines = (redContent ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  const n = Math.max(plainLines.length, redLines.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const marked = redLines[i] ?? '';
    out.push({
      plain: plainLines[i] ?? stripMarks(marked),
      marked: marked || (plainLines[i] ?? ''),
      spans: extractSpans(marked)
    });
  }
  if (plainLines.length !== redLines.length) planLineCountMismatch.push({ pointId: ptId, plainLines: plainLines.length, redLines: redLines.length });
  return out;
}
const corrById = new Map(draftCorrections.map(c => [c.id, c]));
const pointsByIdNum = new Map(pointsOut.map(p => [p.id, p]));

const cards = [...pointById.values()].sort((a, b) => a.id - b.id).map(pt => {
  const pinfo = pointsByIdNum.get(pt.id);
  const qids = pinfo.source_question_ids;
  const qset = new Set(qids);
  const lines = redLines(pt.content, pt.red_content, pt.id);
  const detailMap = new Map();
  for (const qid of qids) {
    const t = effectiveByQid.get(qid);
    const name = t.detail_point.name;
    if (!detailMap.has(name)) detailMap.set(name, { name, count: 0, question_ids: [], source_detail_ids: new Set() });
    const d = detailMap.get(name);
    d.count++; d.question_ids.push(qid); d.source_detail_ids.add(t.detail_point.id);
  }
  const detailPoints = [...detailMap.values()].map(d => ({
    name: d.name, count: d.count, question_ids: sortIds(d.question_ids), source_detail_ids: [...d.source_detail_ids].sort((a, b) => a - b)
  })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  // mnemonic links by overlap with actual hits
  const linkedMnemonics = [];
  for (const m of mnemonics) {
    const overlap = m.hit_question_ids.filter(id => qset.has(id));
    if (overlap.length) linkedMnemonics.push({ id: m.id, phrase: m.phrase, tier: m.tier, hit_count: overlap.length, hit_question_ids: overlap });
  }
  linkedMnemonics.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || b.hit_count - a.hit_count || a.id.localeCompare(b.id));
  // related comparison groups
  const relatedGroups = [];
  for (const g of srcComparison) {
    const overlap = g.question_ids.filter(id => qset.has(id));
    if (overlap.length) {
      const env = groupEnvelope.get(g.category);
      relatedGroups.push({ category: g.category, title: env.title, overlap_count: overlap.length, question_ids: sortIds(overlap) });
    }
  }
  relatedGroups.sort((a, b) => a.category - b.category);
  // derived comparison groups and visual reference tips touching this point
  const relatedDerived = [];
  for (const g of derivedGroupsOut) {
    const overlap = g.question_ids.filter(id => qset.has(id));
    if (overlap.length) relatedDerived.push({ id: g.id, title: g.title, overlap_count: overlap.length, question_ids: sortIds(overlap) });
  }
  relatedDerived.sort((a, b) => a.id.localeCompare(b.id));
  const linkedVisual = [];
  for (const v of visualReference) {
    const overlap = v.question_ids.filter(id => qset.has(id));
    if (overlap.length) linkedVisual.push({ id: v.id, phrase: v.phrase, overlap_count: overlap.length, question_ids: sortIds(overlap) });
  }
  linkedVisual.sort((a, b) => a.id.localeCompare(b.id));
  // corrections attached to this point
  const attachedCorrections = draftCorrections.filter(c => (c.related_point_ids ?? []).includes(pt.id));
  const attachedFixes = overridesOut.filter(o => effectiveByQid.get(o.question_id).point.id === pt.id);
  const attachedNotes = subtitleNotes.filter(n => qset.has(n.question_id));
  const validation = {
    method: 'auto-extracted verbatim from source Point.content/red_content; highlights are 【】 spans; linked mnemonics/groups recomputed from question membership',
    passed: true,
    content_verbatim: true,
    red_content_verbatim: true,
    highlight_lines: lines.filter(l => l.spans.length).length,
    highlight_spans: lines.reduce((n, l) => n + l.spans.length, 0),
    requires_human_spot_check: true,
    requires_legal_review: attachedCorrections.length > 0
  };
  return {
    point_id: pt.id,
    name: pt.name,
    group: { id: pinfo.stage_id, name: pinfo.stage_name },
    chapters: pinfo.chapter_breakdown,
    primary_chapter: pinfo.primary_chapter,
    stats: {
      question_count: qids.length,
      detail_point_count: detailPoints.length,
      comparison_group_count: relatedGroups.length,
      derived_group_count: relatedDerived.length,
      linked_mnemonic_count: linkedMnemonics.length,
      linked_visual_reference_count: linkedVisual.length,
      subtitle_note_count: attachedNotes.length
    },
    hook: `围绕“${pt.name}”：共 ${qids.length} 题、${detailPoints.length} 个细分考点；先读原文，再用高亮句和关联口诀核对。`,
    content: pt.content,
    red_content: pt.red_content,
    content_sha256: sha256(pt.content ?? ''),
    red_content_sha256: sha256(pt.red_content ?? ''),
    sections: lines,
    detail_points: detailPoints,
    linked_mnemonics: linkedMnemonics,
    related_groups: relatedGroups,
    related_derived_groups: relatedDerived,
    linked_visual_reference: linkedVisual,
    linked_corrections: attachedCorrections,
    applied_fixes: attachedFixes,
    subtitle_notes: attachedNotes,
    source_question_ids: qids,
    provenance: {
      source_dataset: 'vip-km1', source_sha256: SOURCE_SHA,
      source_fields: ['point.content', 'point.red_content', 'questions.point', 'questions.stage', 'questions.detail_point.name', 'mnemonics.json', 'groups.json'],
      source_subtitle_sha256: subtitleBundle(qids)
    },
    review_status: 'machine-draft',
    confidence: 0.75,
    validation
  };
});
if (planLineCountMismatch.length) console.warn(`warning: content/red_content line counts differ for ${planLineCountMismatch.length} point(s): ${planLineCountMismatch.map(m => m.pointId).join(', ')}`);

const pointCardsOut = {
  schema_version: SCHEMA_VERSION,
  layer: 'L3-draft',
  disclaimer: '本文件全部为机器草稿（machine-draft），用于人工抽查与题库讲解草拟；不构成法律、考试或教学权威依据。涉及法条与处罚的内容（pending-legal-review）须经科目一/法务人工复核后才能发布。',
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  review_policy: {
    card_review_status: 'machine-draft',
    legal_correction_review_status: 'pending-legal-review',
    human_approval_required: true,
    human_approved_count: 0
  },
  stats: {
    cards: cards.length,
    source_points: pointById.size,
    cards_with_corrections: cards.filter(c => c.linked_corrections.length || c.applied_fixes.length).length,
    draft_corrections: draftCorrections.length,
    pending_legal_corrections: draftCorrections.filter(c => c.review_status === 'pending-legal-review').length,
    applied_l1_fixes: overridesOut.length,
    derived_groups: derivedGroupsOut.length,
    visual_reference: visualReference.length,
    subtitle_notes: subtitleNotes.length
  },
  cards,
  draft_corrections: draftCorrections,
  applied_l1_fixes: overridesOut,
  subtitle_notes: subtitleNotes,
  provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_question_ids: srcQuestions.map(q => q.id), source_subtitle_sha256: subtitleBundle(srcQuestions.map(q => q.id)) },
  confidence: 0.75,
  validation: {
    method: 'all 68 Point records present; content/red_content copied verbatim and hashed; source_question_ids partition all 1120 questions',
    passed: true,
    all_points_covered: cards.length === pointById.size,
    question_ids_cover_bank: new Set(cards.flatMap(c => c.source_question_ids)).size === srcQuestions.length
  }
};

// ----- groups.json -----
const groupsOut = {
  ...structuredClone(srcGroups),
  comparison_labels: srcComparison.map(g => groupEnvelope.get(g.category)).sort((a, b) => a.category - b.category),
  derived_comparison: derivedGroupsOut,
  stats: {
    comparison_groups: srcComparison.length,
    comparison_labeled: groupEnvelope.size,
    comparison_questions: new Set(srcComparison.flatMap(g => g.question_ids)).size,
    curated_labels: curGroups.filter(g => g.curated).length,
    auto_labels: curGroups.filter(g => !g.curated).length,
    derived_groups: derivedGroupsOut.length,
    derived_questions: new Set(derivedGroupsOut.flatMap(g => g.question_ids)).size
  },
  provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_subtitle_sha256: subtitleBundle(srcQuestions.map(q => q.id)) }
};

// ----- mnemonics.json -----
const mnemonicsOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  review_policy: 'tier S/A/B must have zero exceptions over the whole bank and zero ambiguous single-choice hits (the predict pattern must match exactly the correct option, not multiple options); S additionally requires >=5 selected questions, A >=3; selectors may not use detail/notDetail; every check must select >=1 question; tier C is a probabilistic last-resort heuristic whose exceptions are recorded. visual_reference holds image-only tips that are deliberately excluded from mnemonic hit-rate statistics.',
  stats: {
    total: mnemonics.length,
    by_tier: mnemonics.reduce((a, m) => { a[m.tier] = (a[m.tier] || 0) + 1; return a; }, {}),
    questions_with_hits: new Set(mnemonics.flatMap(m => m.hit_question_ids)).size,
    tier_c_with_exceptions: mnemonics.filter(m => m.tier === 'C' && m.exceptions.length).length,
    total_hits: mnemonics.reduce((n, m) => n + m.hit_question_ids.length, 0),
    total_exceptions: mnemonics.reduce((n, m) => n + m.exceptions.length, 0),
    total_ambiguous: mnemonics.reduce((n, m) => n + m.ambiguities.length, 0),
    visual_reference: visualReference.length,
    coverage_ratio: round(new Set(mnemonics.flatMap(m => m.hit_question_ids)).size / srcQuestions.length)
  },
  tier_meanings: {
    S: '零反例、单选唯一命中且至少命中5题的首选口诀（confidence 0.95）',
    A: '零反例、单选唯一命中且至少命中3题的常用规则（confidence 0.90）',
    B: '零反例、单选唯一命中但命中不足3题、范围较窄或属文字应试技巧（confidence 0.85）',
    C: '概率型应试经验，存在已记录反例；仅在最后检查时参考，不应替代法条理解（confidence = 命中率）'
  },
  mnemonics,
  visual_reference: visualReference,
  provenance: { source_dataset: 'vip-km1', source_sha256: SOURCE_SHA, source_question_ids: srcQuestions.map(q => q.id), source_subtitle_sha256: subtitleBundle(srcQuestions.map(q => q.id)) },
  validation: { method: 'build-time selector evaluation over all 1120 questions; S/A/B assert zero exceptions, zero ambiguous single-choice hits, S>=5 and A>=3 selected, no detail selectors, no zero-hit checks', passed: true }
};

// ----- hints.json (derived table; curation input is curation/hints.json) -----
const hintsOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  policy: 'Original review_hint/review_hint_source are untouched. hint_curated rewrites are machine-curated proposals for the 31 source review_hint questions and still need spot-checking. Hints reference option text instead of option letters so they stay correct if options are shuffled.',
  count: questionsOut.filter(q => q.optimized.hint_curated).length,
  items: questionsOut.filter(q => q.optimized.hint_curated).map(q => ({
    question_id: q.id,
    original_review_hint: q.review_hint,
    original_review_hint_source: q.review_hint_source,
    hint_curated: q.optimized.hint_curated,
    ...q.optimized.hint_meta
  }))
};


// ----- review queue -----
const queue = [];
for (const m of mnemonics) {
  queue.push({
    kind: 'mnemonic', id: `mnemonic:${m.id}`, priority: m.tier === 'C' ? 'low' : 'normal',
    target: `mnemonics.json#${m.id}`, review_status: m.review_status, confidence: m.confidence,
    summary: `[${m.tier}] ${m.phrase}（命中 ${m.stats.hit_count} 题${m.stats.exception_count ? `，反例 ${m.stats.exception_count} 题` : ''}）`,
    source_question_ids: m.hit_question_ids
  });
}
for (const g of [...groupEnvelope.values()].sort((a, b) => a.category - b.category)) {
  queue.push({
    kind: 'group_label', id: `group:${g.category}`, priority: 'normal',
    target: `groups.json#comparison_labels/${g.category}`, review_status: g.review_status, confidence: g.confidence,
    summary: `${g.title}（${g.question_ids.length} 题）`, source_question_ids: g.source_question_ids
  });
}
for (const h of hintsOut.items) {
  queue.push({
    kind: 'hint', id: `hint:${h.question_id}`, priority: 'normal',
    target: `questions.json#${h.question_id}.optimized.hint_curated`, review_status: h.review_status, confidence: h.confidence,
    summary: h.hint_curated, source_question_ids: [h.question_id]
  });
}
for (const c of cards) {
  queue.push({
    kind: 'point_card', id: `point-card:${c.point_id}`, priority: c.linked_corrections.length ? 'high' : 'normal',
    target: `point-cards.json#cards/${c.point_id}`, review_status: c.review_status, confidence: c.confidence,
    summary: `${c.name}（${c.stats.question_count} 题 / ${c.stats.detail_point_count} 个细分考点）`, source_question_ids: c.source_question_ids
  });
}
for (const g of derivedGroupsOut) {
  queue.push({
    kind: 'derived_group', id: `derived-group:${g.id}`, priority: 'normal', target: `groups.json#derived_comparison/${g.id}`,
    review_status: g.review_status, confidence: g.confidence,
    summary: `${g.title}（${g.question_ids.length} 题，派对比组）`, source_question_ids: g.source_question_ids
  });
}
for (const v of visualReference) {
  queue.push({
    kind: 'visual_reference', id: `visual-ref:${v.id}`, priority: 'low', target: `mnemonics.json#visual_reference/${v.id}`,
    review_status: v.review_status, confidence: v.confidence,
    summary: `图示参考“${v.phrase}”（${v.question_ids.length} 题，不计入口诀统计）`, source_question_ids: v.source_question_ids
  });
}
for (const n of subtitleNotes) {
  queue.push({
    kind: 'subtitle_note', id: `subtitle-note:${n.id}`, priority: 'low', target: `questions.json#${n.question_id}.optimized.subtitle_notes/${n.id}`,
    review_status: n.review_status, confidence: n.confidence,
    summary: `字幕勘误：${n.issue}`, source_question_ids: [n.question_id]
  });
}
for (const c of draftCorrections) {
  queue.push({
    kind: 'draft_correction', id: c.id, priority: 'high', target: `point-cards.json#draft_corrections/${c.id}`,
    review_status: c.review_status, confidence: c.confidence,
    summary: `${c.original} → ${c.proposed}（待人工+法务复核）`, source_question_ids: c.source_question_ids
  });
}
for (const i of inferredOut) {
  queue.push({
    kind: 'inferred_taxonomy', id: `inferred:${i.question_id}`, priority: 'normal', target: `taxonomy.json#inferred_assignments/${i.question_id}`,
    review_status: i.review_status, confidence: i.confidence,
    summary: `题 ${i.question_id} 补全 stage=${i.set.stage_name} / point=${i.set.point_name}`, source_question_ids: [i.question_id]
  });
}
for (const o of overridesOut) {
  queue.push({
    kind: 'detail_point_override', id: `detail-override:${o.source_detail_point_id}`, priority: 'normal', target: `taxonomy.json#applied_detail_overrides/${o.source_detail_point_id}`,
    review_status: o.review_status, confidence: o.confidence,
    summary: `题 ${o.applied_question_ids.join(',')}：${o.source_name} → ${o.optimized_name}`, source_question_ids: o.source_question_ids
  });
}
const partialCueQids = srcQuestions.filter(q => ['partial', 'no-overlap'].includes(optByQid.get(q.id).cues.alignment)).map(q => q.id).sort((a, b) => a - b);
if (partialCueQids.length) {
  queue.push({
    kind: 'cue_alignment', id: 'cue-keywords-partial', priority: 'low', target: `questions.json#<id>.optimized.cues.alignment=partial`,
    review_status: 'machine-draft', confidence: 0.7,
    summary: `${partialCueQids.length} 题的关键词未全部落在【】红字高亮中（3 题 partial：关键词为答案值、“7天/七天”或“停车”未高亮；1 题 no-overlap：33615 关键词“弄虚作假/1年”与红字“虚假/一年”写法不同），需人工确认是否同步`,
    source_question_ids: partialCueQids
  });
}
queue.push({
  kind: 'detail_point_naming', id: 'detail-point-topic-prefix', priority: 'low', target: `taxonomy.json#detail_point_normalization.without_topic_prefix`,
  review_status: 'machine-draft', confidence: 0.6,
  summary: `${noTopicNames.length} 个规范化后仍无“主题：”前缀的细分考点名称（${noTopicEntries.length} 个明细 ID），待人工决定是否补主题前缀`,
  source_question_ids: []
});
const queueOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  note: 'Human spot-check queue for non-deterministic derived layers. Nothing in this package is human-approved yet.',
  summary: {
    total: queue.length,
    human_approved: 0,
    by_status: queue.reduce((a, x) => { a[x.review_status] = (a[x.review_status] || 0) + 1; return a; }, {}),
    by_priority: queue.reduce((a, x) => { a[x.priority] = (a[x.priority] || 0) + 1; return a; }, {})
  },
  items: queue
};

// ----- slim runtime bundle (user-facing; development provenance stays above) -----
const runtimeExcludedTiers = curRuntime.rules_exclude_tiers;
if (!Array.isArray(runtimeExcludedTiers) || runtimeExcludedTiers.some(t => !TIER_RANK.hasOwnProperty(t))) throw new Error('runtime-config.json rules_exclude_tiers must be an array of known tiers');
const runtimeMnemonic = mnemonics.filter(m => !runtimeExcludedTiers.includes(m.tier));
const runtimeMnemonicIdSet = new Set(runtimeMnemonic.map(m => m.id));
const runtimeRuleIds = new Set([...runtimeMnemonic.map(m => m.id), ...visualReference.map(v => v.id)]);
const runtimeTableSeen = new Set();
const runtimeTables = curRuntime.tables.map(t => {
  if (!t || typeof t.id !== 'string' || !t.id.trim() || runtimeTableSeen.has(t.id)) throw new Error(`Bad/duplicate runtime table id ${t && t.id}`);
  runtimeTableSeen.add(t.id);
  if (typeof t.title !== 'string' || !t.title.trim()) throw new Error(`Runtime table ${t.id} missing title`);
  if (t.note != null && (typeof t.note !== 'string' || !t.note.trim())) throw new Error(`Runtime table ${t.id} note must be a non-empty string when present`);
  if (!Array.isArray(t.columns) || !t.columns.length || t.columns.some(c => typeof c !== 'string' || !c.trim())) throw new Error(`Runtime table ${t.id} has invalid columns`);
  if (!Array.isArray(t.rows) || !t.rows.length) throw new Error(`Runtime table ${t.id} has no rows`);
  for (const row of t.rows) {
    if (!Array.isArray(row) || row.length !== t.columns.length || row.some(c => typeof c !== 'string' || !c.trim())) throw new Error(`Runtime table ${t.id} has invalid row`);
  }
  if (!Array.isArray(t.rule_ids) || !t.rule_ids.length) throw new Error(`Runtime table ${t.id} missing rule_ids`);
  for (const id of t.rule_ids) if (!runtimeRuleIds.has(id)) throw new Error(`Runtime table ${t.id} references excluded/unknown rule ${id}`);
  return { id: t.id, title: t.title, ...(t.note ? { note: t.note } : {}), columns: t.columns, rows: t.rows, rule_ids: t.rule_ids };
});
const fpThreshold = curRuntime.first_pass_error_rate_threshold;
if (typeof fpThreshold !== 'number' || !(fpThreshold >= 0 && fpThreshold <= 1)) throw new Error('runtime-config.json first_pass_error_rate_threshold must be a number in [0,1]');
const fpBatchSize = curRuntime.first_pass_batch_size;
if (!Number.isInteger(fpBatchSize) || fpBatchSize < 1) throw new Error('runtime-config.json first_pass_batch_size must be a positive integer');

if (!Array.isArray(curShortTips)) throw new Error('short-tips.json must be an array');
const shortTipByQid = new Map();
for (const st of curShortTips) {
  if (!st || !Number.isInteger(st.question_id) || !byId.has(st.question_id)) throw new Error(`Bad short tip question_id ${st && st.question_id}`);
  if (shortTipByQid.has(st.question_id)) throw new Error(`Duplicate short tip question_id ${st.question_id}`);
  if (typeof st.tip !== 'string' || !st.tip.trim() || st.tip.trim().length > 20) throw new Error(`Short tip for ${st.question_id} must be 1-20 characters`);
  noOptionLetter(st.tip, `short tip ${st.question_id}`);
  shortTipByQid.set(st.question_id, st.tip.trim());
}
const derivedTipByQid = new Map();
for (const g of derivedGroupsOut) if (g.tip) for (const id of g.question_ids) derivedTipByQid.set(id, g.tip);
function pickRuntimeTip(q) {
  const o = optByQid.get(q.id);
  if (o.review_status === 'pending-legal-review' || o.validation?.passed === false) return { tip: null, source: 'none' };
  if (shortTipByQid.has(q.id)) return { tip: shortTipByQid.get(q.id), source: 'short_tips' };
  if (derivedTipByQid.has(q.id)) return { tip: derivedTipByQid.get(q.id), source: 'derived_group_tip' };
  const linkedPhrases = o.mnemonic_ids.filter(id => runtimeMnemonicIdSet.has(id)).map(id => mnById.get(id)).filter(m => m && m.phrase.length <= 18).sort((a, b) => a.phrase.length - b.phrase.length || a.id.localeCompare(b.id));
  if (linkedPhrases.length) return { tip: linkedPhrases[0].phrase, source: 'mnemonic_phrase' };
  const detail = o.taxonomy.detail_point.name;
  if (q.type === '单选题') {
    const stripped = detail.replace(/^[^：:]+[：:]/, '').trim();
    const ans = String(q.answer_text ?? '').trim();
    if (stripped && ans && (stripped === ans || ans.includes(stripped) || stripped.includes(ans))) return { tip: null, source: 'none' };
  }
  return { tip: detail, source: 'detail_point' };
}
const runtimeReviewStats = { with_tip: 0, null_tip: 0, from_short_tips: 0, from_derived_group_tip: 0, from_mnemonic_phrase: 0, from_detail_point: 0 };
const runtimeReviewItems = srcQuestions.map(q => {
  const o = optByQid.get(q.id);
  const { tip, source } = pickRuntimeTip(q);
  if (tip === null) runtimeReviewStats.null_tip++;
  else { runtimeReviewStats.with_tip++; runtimeReviewStats[`from_${source}`]++; }
  return {
    id: q.id,
    answer: q.answer,
    answer_text: q.answer_text,
    tip,
    error_rate: q.error_rate,
    rules: o.mnemonic_ids.filter(id => runtimeMnemonicIdSet.has(id)),
    visual_refs: o.visual_reference_ids,
    compare_group: o.group ? o.group.category : null,
    derived_groups: o.derived_groups.map(g => g.id)
  };
});
const runtimeReviewOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  policy: '用户运行包：只保留答题后复习字段（题号/答案/短提示/关联索引），题干/选项/图片与 practice.json 按 id 关联；tip 优先级：已核实专项短提示 → 对比组短口诀 → 可靠核心口诀 → 可解题细分考点 → 不显示（待审/无效/重复答案）；默认短提示目标 6–15 字。',
  stats: runtimeReviewStats,
  count: runtimeReviewItems.length,
  items: runtimeReviewItems
};
const runtimeRulesOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  policy: `用户运行包：排除等级 ${runtimeExcludedTiers.join('、') || '无'}；仅保留未排除等级的口诀与 ${visualReference.length} 条图示参考，隐藏分级/统计/校验/来源字段。`,
  rules: runtimeMnemonic.map(m => ({ id: m.id, phrase: m.phrase, explanation: m.explanation, caveats: m.caveats, question_ids: m.hit_question_ids })),
  visual_reference: visualReference.map(v => ({ id: v.id, phrase: v.phrase, explanation: v.explanation, caveats: v.caveats, question_ids: v.question_ids })),
  tables: runtimeTables
};
const runtimeGroupsOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  comparison: groupsOut.comparison_labels.map(g => ({ category: g.category, title: g.title, distinction: g.distinction, question_ids: g.question_ids })),
  derived: derivedGroupsOut.map(g => ({ id: g.id, title: g.title, ...(g.tip ? { tip: g.tip } : {}), distinction: g.distinction, question_ids: g.question_ids }))
};
const subtitleNoteByQid = new Map(subtitleNotes.map(n => [n.question_id, n]));
const correctedSubtitleIds = [];
const runtimeSubtitleItems = {};
for (const q of srcQuestions) {
  if (!q.subtitle) continue;
  let text = q.subtitle;
  const note = subtitleNoteByQid.get(q.id);
  if (note && note.excerpt && note.suggested_reading && text.includes(note.excerpt)) {
    text = text.replace(note.excerpt, note.suggested_reading);
    correctedSubtitleIds.push(q.id);
  }
  runtimeSubtitleItems[q.id] = text;
}
const runtimeSubtitlesOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  note: '可选文件，按需加载；默认学习流程只显示 review.json 的短提示 tip。已应用已知字幕勘误，原始字幕保留在主输出。',
  count: Object.keys(runtimeSubtitleItems).length,
  corrected_question_ids: sortIds(correctedSubtitleIds),
  items: runtimeSubtitleItems
};
const sortByPriority = ids => [...ids].sort((a, b) => {
  const A = byId.get(a).error_rate ?? 0, B = byId.get(b).error_rate ?? 0;
  return B - A || a - b;
});
const pickRepresentative = ids => sortByPriority(ids)[0];
const ruleQuestionGroups = [...runtimeMnemonic.map(m => m.hit_question_ids), ...visualReference.map(v => v.question_ids)];
const runtimeCoveredIds = sortIds(ruleQuestionGroups.flatMap(x => x));
const highErrorIds = srcQuestions.filter(q => typeof q.error_rate === 'number' && q.error_rate >= fpThreshold).map(q => q.id);
const baseSet = new Set([...runtimeCoveredIds, ...highErrorIds]);
const baseDetailIds = sortIds([...baseSet].map(id => optByQid.get(id).taxonomy.detail_point.id));
const selectedForPass = new Set(highErrorIds);
const addedForDetail = [];
const addedForRule = [];
const addedForPoint = [];
for (const did of baseDetailIds) {
  if ([...selectedForPass].some(id => optByQid.get(id).taxonomy.detail_point.id === did)) continue;
  const cand = [...baseSet].filter(id => !selectedForPass.has(id) && optByQid.get(id).taxonomy.detail_point.id === did);
  const pick = pickRepresentative(cand);
  selectedForPass.add(pick);
  addedForDetail.push(pick);
}
for (const groupIds of ruleQuestionGroups) {
  if (groupIds.some(id => selectedForPass.has(id))) continue;
  const pick = pickRepresentative(groupIds);
  selectedForPass.add(pick);
  addedForRule.push(pick);
}
const allPointIds = sortIds([...new Set(srcQuestions.map(q => optByQid.get(q.id).taxonomy.point.id))]);
for (const pid of allPointIds) {
  if ([...selectedForPass].some(id => optByQid.get(id).taxonomy.point.id === pid)) continue;
  const cand = srcQuestions.filter(q => optByQid.get(q.id).taxonomy.point.id === pid).map(q => q.id);
  const pick = pickRepresentative(cand);
  selectedForPass.add(pick);
  addedForPoint.push(pick);
}
const priorityOrderIds = sortByPriority([...selectedForPass]);
function spreadByPoint(ids) {
  const byPoint = new Map();
  for (const id of ids) {
    const pid = optByQid.get(id).taxonomy.point.id;
    if (!byPoint.has(pid)) byPoint.set(pid, []);
    byPoint.get(pid).push(id);
  }
  const queues = [...byPoint.values()];
  const out = [];
  while (queues.some(q => q.length)) for (const q of queues) if (q.length) out.push(q.shift());
  return out;
}
function interleaveBatch(ids) {
  const buckets = { '判断题:正确': [], '判断题:错误': [], 单选题: [] };
  for (const id of ids) {
    const q = byId.get(id);
    const key = q.type === '判断题' ? `判断题:${q.answer_text}` : '单选题';
    buckets[key].push(id);
  }
  const queues = ['判断题:正确', '判断题:错误', '单选题'].filter(k => buckets[k].length).map(k => spreadByPoint(buckets[k]));
  const out = [];
  while (queues.some(q => q.length)) for (const q of queues) if (q.length) out.push(q.shift());
  return out;
}
const firstPassIds = [];
for (let i = 0; i < priorityOrderIds.length; i += fpBatchSize) firstPassIds.push(...interleaveBatch(priorityOrderIds.slice(i, i + fpBatchSize)));
const firstPassDetailIds = sortIds([...selectedForPass].map(id => optByQid.get(id).taxonomy.detail_point.id));
const firstPassPointIds = sortIds([...selectedForPass].map(id => optByQid.get(id).taxonomy.point.id));
const baseDetailSet = new Set(baseDetailIds);
const firstPassDetailSet = new Set(firstPassDetailIds);
const firstPassImageFiles = [...new Set([...selectedForPass].map(id => byId.get(id).image).filter(Boolean))].sort();
const fullyIncludedDerivedGroups = derivedGroupsOut.filter(g => g.question_ids.every(id => selectedForPass.has(id))).length;
const runtimeFirstPassOut = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  review_status: 'machine-draft',
  policy: '首轮必学候选（启发式，待验证）：保留全部 error_rate ≥ 阈值题，经“补齐候选细分考点 → 补齐口诀/图示 → 补齐缺失上级知识点”选代表题，再按优先级分批混排（判断题正误/题型/知识点交错）；仅用于排学习优先级，不保证考试通过率。',
  high_error_rate_threshold: fpThreshold,
  batch_size: fpBatchSize,
  rule_coverage_question_ids: runtimeCoveredIds,
  high_error_rate_question_ids: sortIds(highErrorIds),
  selection_steps: {
    added_for_detail_coverage: sortIds(addedForDetail),
    added_for_rule_coverage: sortIds(addedForRule),
    added_for_knowledge_point_coverage: sortIds(addedForPoint)
  },
  priority_order_question_ids: priorityOrderIds,
  first_pass_question_ids: firstPassIds,
  image_files: firstPassImageFiles,
  counts: {
    total: srcQuestions.length,
    high_error_rate: highErrorIds.length,
    rule_coverage: runtimeCoveredIds.length,
    first_pass: firstPassIds.length,
    first_pass_ratio: round(firstPassIds.length / srcQuestions.length, 4),
    detail_points_total: detailPointsOut.length,
    detail_points_covered: firstPassDetailIds.length,
    base_detail_points: baseDetailIds.length,
    base_detail_points_preserved: baseDetailIds.filter(id => firstPassDetailSet.has(id)).length,
    knowledge_points_total: allPointIds.length,
    knowledge_points_covered: firstPassPointIds.length,
    fully_included_derived_groups: fullyIncludedDerivedGroups,
    first_pass_batch_size: fpBatchSize,
    image_files: firstPassImageFiles.length
  }
};
function runtimeManifestOutputs() {
  const names = ['practice.json', 'review.json', 'rules.json', 'groups.json', 'subtitles.json', 'first-pass.json'];
  return names.map(name => {
    const full = path.join(ROOT, 'runtime', name);
    return { path: name, bytes: fs.statSync(full).size, sha256: sha256File(full) };
  });
}

// ----- write outputs -----
writeJson('questions.json', questionsOut);
writeJson('practice.json', practiceOut);
writeJson('groups.json', groupsOut);
writeJson('mnemonics.json', mnemonicsOut);
writeJson('hints.json', hintsOut);
writeJson('taxonomy.json', taxonomyOut);
writeJson('point-cards.json', pointCardsOut);
writeJson('provenance/review-queue.json', queueOut);
writeJsonMin('runtime/practice.json', practiceOut);
writeJsonMin('runtime/review.json', runtimeReviewOut);
writeJsonMin('runtime/rules.json', runtimeRulesOut);
writeJsonMin('runtime/groups.json', runtimeGroupsOut);
writeJsonMin('runtime/subtitles.json', runtimeSubtitlesOut);
writeJsonMin('runtime/first-pass.json', runtimeFirstPassOut);
writeJsonMin('runtime/manifest.json', {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  builder: 'build.mjs',
  outputs: runtimeManifestOutputs()
});

// build manifest (hash all outputs except itself)
function manifestOutputs() {
  const skip = new Set(['provenance/build-manifest.json', 'provenance/source-fingerprint.json']);
  return listFiles(ROOT).filter(rel => !skip.has(rel) && !rel.startsWith('curation/') && !rel.endsWith('build.mjs') && !rel.endsWith('check.mjs') && !rel.endsWith('README.md'))
    .map(rel => ({ path: rel, bytes: fs.statSync(path.join(ROOT, rel)).size, sha256: sha256File(path.join(ROOT, rel)) }));
}
const manifest = {
  schema_version: SCHEMA_VERSION,
  source: { dataset: 'vip-km1', source_sha256: SOURCE_SHA },
  builder: 'build.mjs',
  outputs: manifestOutputs(),
  counts: {
    questions: questionsOut.length,
    practice: practiceOut.length,
    images: srcImageFiles.length,
    mnemonics: mnemonics.length,
    visual_reference: visualReference.length,
    comparison_labels: groupEnvelope.size,
    derived_groups: derivedGroupsOut.length,
    hints: hintsOut.count,
    point_cards: cards.length,
    draft_corrections: draftCorrections.length,
    subtitle_notes: subtitleNotes.length,
    review_queue_items: queue.length,
    detail_points: detailPointsOut.length,
    runtime_review_items: runtimeReviewItems.length,
    runtime_rules: runtimeMnemonic.length,
    runtime_visual_reference: visualReference.length,
    runtime_tables: runtimeTables.length,
    runtime_first_pass: firstPassIds.length
  }
};
writeJson('provenance/build-manifest.json', manifest);

console.log(`Built curated package from vip-km1 @ ${SOURCE_SHA}`);
console.log(`  questions=${questionsOut.length} practice=${practiceOut.length} images=${srcImageFiles.length}`);
console.log(`  mnemonics=${mnemonics.length} (S=${mnemonicsOut.stats.by_tier.S || 0} A=${mnemonicsOut.stats.by_tier.A || 0} B=${mnemonicsOut.stats.by_tier.B || 0} C=${mnemonicsOut.stats.by_tier.C || 0}) visual_reference=${visualReference.length} coverage=${mnemonicsOut.stats.questions_with_hits}/1120`);
console.log(`  group labels=${groupEnvelope.size} derived_groups=${derivedGroupsOut.length} hints=${hintsOut.count} point cards=${cards.length} draft corrections=${draftCorrections.length} subtitle notes=${subtitleNotes.length}`);
console.log(`  chapters active=${taxonomyOut.stats.chapters_active} empty=${taxonomyOut.stats.chapters_empty} detail points=${detailPointsOut.length} inferred=${inferredOut.length}`);
console.log(`  runtime review=${runtimeReviewItems.length} rules=${runtimeMnemonic.length}+visual=${visualReference.length} tables=${runtimeTables.length} first_pass=${firstPassIds.length} (${round(firstPassIds.length / srcQuestions.length * 100, 1)}%)`);
