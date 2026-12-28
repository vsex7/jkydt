// 只读检查数据库、三份 JSON、分类索引、组卷规则与独立图片。需要 Node.js 24。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = new URL('../vip-km1/', import.meta.url);
const read = file => readFileSync(new URL(file, root));
const load = file => JSON.parse(read(file));
const questions = load('questions.json');
const practice = load('practice.json');
const groups = load('groups.json');
const examRules = load('exam-rules.json');
const db = new DatabaseSync(fileURLToPath(new URL('vip.sqlite3', root)), { readOnly: true });
const ids = rows => rows.map(r => r.id);
const byId = new Map(questions.map(q => [q.id, q]));
const rows = sql => db.prepare(sql).all();

assert.equal(rows('PRAGMA integrity_check')[0].integrity_check, 'ok');
assert.deepEqual(rows('PRAGMA foreign_key_check'), []);
assert.equal(questions.length, 1120);
assert.equal(byId.size, 1120);
assert.deepEqual(practice, questions.map(({ id, type, question, options, image }) =>
  ({ id, type, question, options, image })));
assert.deepEqual(rows('PRAGMA table_info(practice)').map(c => c.name),
  ['id', 'type', 'question', 'a', 'b', 'c', 'd', 'image']);
const prompts = rows('SELECT * FROM practice ORDER BY id');
assert.deepEqual(ids(prompts), ids(questions).sort((a, b) => a - b));
for (const p of prompts) {
  const q = byId.get(p.id);
  assert.deepEqual([p.type,p.question,p.a,p.b,p.c,p.d,p.image],
    [q.type,q.question,q.options.A,q.options.B,q.options.C ?? null,q.options.D ?? null,q.image]);
}

const all = rows('SELECT * FROM questions ORDER BY id');
assert.deepEqual(ids(all), ids(questions).sort((a, b) => a - b));
const source = new Map(rows('SELECT * FROM web_note').map(r => [r.ID, r]));
const checksums = new Set();
for (const r of all) {
  const q = byId.get(r.id);
  const w = source.get(r.id);
  for (const key of ['type','question','answer','answer_text','image','red_question','subtitle',
    'subtitle_version','detail_point_version','comparison_group','review_hint','review_hint_source']) {
    assert.equal(q[key], r[key], r.id + ' ' + key);
  }
  assert.equal(q.question, w.Question.trim());
  assert.deepEqual(q.options, w.Type === 1 ? {A:w.An1, B:w.An2} : {A:w.An1, B:w.An2, C:w.An3, D:w.An4});
  assert.equal(q.answer_index, Number(w.AnswerTrue));
  assert.equal(q.answer, 'ABCD'[q.answer_index - 1]);
  assert.equal(q.options[q.answer], q.answer_text);
  assert.equal(q.red_question?.replace(/[【】]/g, '') ?? q.question, q.question);
  const spans = text => [...(text ?? '').matchAll(/【([^【】]+)】/g)].map(m => m[1]);
  assert.deepEqual(spans(q.red_question), spans(w.red_question));
  assert.equal(q.red_question !== null, spans(w.red_question).length > 0);
  assert.deepEqual(q.keywords, w.keyword ? w.keyword.split('|') : []);
  assert.equal(q.point?.name ?? null, r.point);
  assert.equal(q.detail_point.name, r.detail_point);
  assert.equal(q.detail_point_map.pid, q.detail_point.id);
  assert.equal(q.detail_point_map.qid, q.id);
  assert.equal(q.featured?.sort_order ?? null, r.sort_order);
  assert.equal(q.special?.pid ?? null, r.vip_pid);
  assert.equal(q.special?.topic_hint ?? null, r.topic_hint);
  assert.equal(q.featured?.paper_no ?? null, r.paper_no);
  assert.equal(q.featured?.position ?? null, r.position);
  assert.equal(q.featured?.title ?? null, r.paper_title);
  assert.equal(q.secret_paper?.paper_no ?? null, r.secret_paper_no);
  assert.equal(q.secret_paper?.title ?? null, r.secret_paper_title);
  assert.equal(q.secret_paper?.subtitle ?? null, r.secret_paper_subtitle);
  assert.equal(q.secret_paper?.position ?? null, r.secret_position);
  assert.ok(q.featured || q.special || q.secret_paper);
  assert.equal(q.board?.zip_url ?? null, r.board_zip_url);
  assert.equal(q.video_explanation?.video_url ?? null, r.explanation_video_url);
  assert.equal(Boolean(q.review_hint), !q.subtitle || !q.video_explanation || !q.point);
  if (q.review_hint) {
    assert.equal(q.review_hint_source, q.subtitle ? 'detail_point.name' : 'point.content');
    assert.equal(q.review_hint, q.subtitle ? q.detail_point.name : q.point.content);
  }
  assert.equal(q.image_info?.media_name ?? '', w.sinaimg);
  assert.equal(q.image_info?.sha256 ?? null, r.image_sha256);
  if (q.image && !checksums.has(q.image_info.sha256)) {
    const bytes = read(q.image);
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash, q.image_info.sha256);
    assert.deepEqual(Buffer.from(db.prepare('SELECT media_content FROM image_files WHERE sha256=?').get(hash).media_content), bytes);
    checksums.add(hash);
  }
}
assert.equal(checksums.size, 356);
assert.deepEqual(questions.filter(q => !q.subtitle).map(q => q.id), [7732]);
assert.equal(questions.filter(q => q.type === '判断题').length, 580);
assert.equal(questions.filter(q => q.type === '单选题').length, 540);
assert.equal(questions.filter(q => q.image).length, 377);
assert.equal(questions.filter(q => q.red_question).length, 547);
assert.equal(questions.filter(q => q.subtitle_version === 20261227104008).length, 104);
assert.equal(questions.filter(q => q.detail_point_version === 20261227104008).length, 14);
assert.equal(questions.filter(q => !q.video_explanation).length, 30);
assert.equal(questions.filter(q => !q.point).length, 4);
assert.equal(questions.filter(q => !q.categories.length && q.special).length, 30);
assert.equal(questions.filter(q => q.review_hint).length, 31);
assert.equal(questions.filter(q => q.featured && q.special).length, 374);
assert.equal(questions.filter(q => q.secret_paper).length, 200);
assert.deepEqual(groups.featured.map(p => p.question_ids.length), [100,100,100,100,100]);
assert.deepEqual(groups.featured.flatMap(p => p.question_ids), ids(rows('SELECT id FROM questions WHERE paper_no IS NOT NULL ORDER BY sort_order')));
assert.deepEqual(groups.special.map(g => [g.pid, g.topic_hint]),
  rows('SELECT pid, topic_hint FROM vip_topics ORDER BY pid').map(g => [g.pid, g.topic_hint]));
assert.equal(groups.special.length, 10);
assert.equal(groups.special.flatMap(g => g.question_ids).length, 951);
for (const g of groups.special) {
  assert.deepEqual(g.question_ids, ids(db.prepare('SELECT questionid AS id FROM t_vip_point_question WHERE pid=? ORDER BY rowid').all(g.pid)));
}
assert.equal(groups.secret_papers.length, 2);
assert.deepEqual(groups.secret_papers.map(p => p.question_ids.length), [100, 100]);
assert.equal(new Set(groups.secret_papers.flatMap(p => p.question_ids)).size, 200);
assert.equal(groups.secret_papers[0].question_ids[2], 167);
for (const p of groups.secret_papers) {
  assert.deepEqual(p.question_ids, ids(db.prepare('SELECT question_id AS id FROM secret WHERE paper_no=? ORDER BY position').all(p.paper_no)));
}
const comparison = new Map();
for (const q of questions.filter(q => q.confuse)) {
  const key = q.confuse.category;
  if (!comparison.has(key)) comparison.set(key, []);
  comparison.get(key).push(q.id);
}
const valid = [...comparison].filter(([,v]) => v.length > 1).sort(([a],[b]) => a-b);
assert.equal(valid.length, 134);
assert.deepEqual(groups.comparison, valid.map(([category, question_ids]) => ({category, question_ids})));
for (const q of questions) {
  const key = q.confuse?.category;
  assert.equal(q.comparison_group, comparison.get(key)?.length > 1 ? key : null);
}

// 直接读公开视图和组卷规则表，由 node:sqlite 的默认精度检查拦截超大整数。
for (const table of ['t_app_question_category','t_app_question_black_board','t_app_fixed_question',
  't_question_keyword','image_refs','t_app_question_media','vip_secret_papers','secret',
  't_app_exam_regular','t_app_exam_regular_newrule','t_app_exam_rule','t_app_exam_rule_newrule']) {
  const rowsAll = rows('SELECT * FROM ' + table);
  assert.ok(rowsAll.length > 0, table);
}
for (const table of ['t_app_question_category','t_app_question_black_board','t_app_fixed_question',
  't_question_keyword','image_refs','t_app_question_media']) {
  const result = ids(rows('SELECT id FROM ' + table + ' ORDER BY id'));
  assert.ok(result.length && result.every(id => typeof id === 'string' && /^\d+$/.test(id)));
  const raw = table === 't_app_question_media' ? 'image_refs' : table;
  const extra = raw === 't_app_question_black_board'
    ? ' UNION ALL SELECT CAST(id AS INTEGER) AS id FROM supplement_t_app_question_black_board' : '';
  const statement = db.prepare('SELECT id FROM raw_' + raw + extra + ' ORDER BY id');
  statement.setReadBigInts(true);
  assert.deepEqual(result, ids(statement.all()).map(String));
}
const categoryIds = rows('SELECT id FROM t_app_question_category').map(r => r.id);
assert.equal(categoryIds.length, 3450);
assert.deepEqual(categoryIds.sort(), questions.flatMap(q => q.categories.map(c => c.id)).sort());

// 校验 exam-rules.json 与 SQLite 组卷规则表一致
assert.deepEqual(examRules.standard.regular, {...rows("SELECT * FROM t_app_exam_regular WHERE gs='xc' AND kemu=1")[0]});
assert.deepEqual(examRules.new_rule.regular, {...rows("SELECT * FROM t_app_exam_regular_newrule WHERE gs='xc' AND kemu=1")[0]});
assert.equal(examRules.standard.national_chapter_rules.length, 6);
assert.equal(examRules.standard.regional_chapter_rules.length, 366);
assert.equal(examRules.new_rule.chapter_rules.length, 4);
const sum = (arr, k) => arr.reduce((acc, x) => acc + x[k], 0);
assert.equal(sum(examRules.standard.national_chapter_rules, 'judge_count'), 40);
assert.equal(sum(examRules.standard.national_chapter_rules, 'choice_count'), 60);
assert.equal(sum(examRules.new_rule.chapter_rules, 'judge_count'), 20);
assert.equal(sum(examRules.new_rule.chapter_rules, 'choice_count'), 30);

const recovered = load('../vip-km1-audit/recovered-751.json');
assert.equal(recovered.id, 751);
assert.equal(recovered.special.pid, 32);
assert.equal(recovered.raw_web_note.Question, recovered.question);
assert.equal(recovered.options[recovered.answer], recovered.answer_text);
// 保留原始核对文件，用它逐字段校验合入主库的题目。
const {raw_web_note, source: provenance, ...merged} = structuredClone(recovered);
const version = provenance.db_version;
assert.deepEqual({...rows('SELECT * FROM supplement_source')[0]}, provenance);
assert.deepEqual({...source.get(recovered.id)}, raw_web_note);
assert.deepEqual(rows('SELECT * FROM supplement_question').map(r => [r.question_id, r.db_version, r.vip_source_rowid]),
  [[751, version, 401]]);
for (const key of ['city','detail_point_map']) {
  merged[key].id = version + ':' + recovered[key].id;
}
merged.secret_paper = null;
assert.deepEqual(byId.get(751), merged);
assert.equal(merged.featured, null);
assert.deepEqual(merged.categories, []);
assert.deepEqual(merged.confuse, null);
assert.equal(merged.point.id, 11);
assert.equal(merged.detail_point.id, 60875);
const topic = groups.special.find(g => g.pid === 32);
assert.equal(topic.question_ids.length, 288);
assert.deepEqual(topic.question_ids.slice(86,89), [740,751,755]);
assert.equal(groups.special.filter(g => g.question_ids.includes(751)).length, 1);
assert.deepEqual(ids(rows('SELECT id FROM raw_questions ORDER BY id')), ids(all).filter(i => i !== 751));
assert.equal(all.filter(q => q.subtitle).length, 1119);
assert.equal(all.filter(q => q.point).length, 1116);
assert.equal(all.filter(q => q.explanation_video_url).length, 1090);
assert.equal(all.filter(q => q.keyword).length, 288);
assert.equal(questions.filter(q => q.red_question && q.id !== 751).length, 546);
assert.equal(questions.filter(q => q.subtitle_version === version && q.id !== 751).length, 103);
assert.equal(questions.filter(q => q.detail_point_version === version && q.id !== 751).length, 13);
assert.equal(new Set(groups.special.flatMap(g => g.question_ids)).size, 951);
assert.equal(new Set(groups.featured.flatMap(g => g.question_ids)).size, 500);

// CSV 的前两列是题号及当前 JSON 行号，独立核验定位，避免沿用合并前的行号。
const lines = read('questions.json').toString('utf8').split(/\r?\n/);
const auditRows = name => read('../vip-km1-audit/' + name + '.csv').toString('utf8')
  .trimEnd().split(/\r?\n/).slice(1);
const review = auditRows('review-items');
assert.equal(review.length, 231);
for (const row of review) {
  const [id, line] = row.split(',', 2).map(Number);
  assert.ok(byId.has(id));
  assert.equal(lines[line-1]?.match(/^\s*"id"\s*:\s*(\d+),\s*$/)?.[1], String(id));
}
const history = auditRows('unmatched-vip-ids');
const historicalIds = history.map(r => Number(r.split(',',2)[1]));
assert.equal(historicalIds.length, 293);
assert.equal(new Set(historicalIds).size, 293);
assert.deepEqual(historicalIds.filter(id => byId.has(id)), [751]);
db.close();
console.log('PASS 1120 VIP | 500 featured + 951 special + 200 secret_papers | 547 highlights | 134 comparison groups');
console.log('PASS 1119 subtitles | 1120 detail points | 31 review hints | 356 images | 3450 category IDs | exam-rules');
