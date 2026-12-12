/* 诊断引擎：纯函数、无 DOM、无依赖。浏览器中暴露为 window.DiagEngine，Node 中 require() 即可。
 *
 * 数据流：buildGraph(topics, deps, questions?) -> graph      （questions 缺失时用 topics 的 diagnostic_question）
 *         createSession(graph, targets, {limit, seed, avoid}) -> session   （会话是可 JSON 序列化的纯数据）
 *         nextQuestion(graph, session) -> topicId | null     （下一个要考的知识点）
 *         nextItem(graph, session) -> {topicId, question, attempt} | null   （要出的具体题目；attempt 为 1 或 2）
 *         applyAnswer(graph, session, id, 'correct'|'wrong'|'skip', {text, assessment?}) -> 新 session（不修改入参）
 *         summarize(graph, session) -> 结果（根因、学习路径、掌握/不稳/薄弱/未测）
 *         layout(graph, session, summary) -> 路径图的分层布局
 *         judgeQuestion(question, userText) -> {verdict:'correct'|'wrong'|'manual', reason}
 *         judgeAnswer(user, reference) -> 同上（只按参考答案文本判，旧接口）
 *
 * 每个知识点最多 2 题：第一题对 -> 掌握（并推断祖先掌握）；第一题错 / 不会 -> 再出一道同级或更容易的题：
 *   第二题对 -> 不稳（shaky，不向先修回溯）；第二题也错 -> 薄弱（weak，向先修回溯，hard 先于 soft）。
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.DiagEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ 图 */

  const DIFF_RANK = { basic: 0, standard: 1, advanced: 2 };

  function qNum(q) { const m = /_q(\d+)$/.exec(q.id); return m ? parseInt(m[1], 10) : 0; }

  function buildGraph(topics, deps, questions) {
    const byId = Object.create(null);
    const index = Object.create(null);
    topics.forEach(function (t, i) { byId[t.id] = t; index[t.id] = i; });
    const prereqs = Object.create(null);
    const dependents = Object.create(null);
    topics.forEach(function (t) { prereqs[t.id] = []; dependents[t.id] = []; });
    const seen = Object.create(null);
    deps.forEach(function (d) {
      if (!byId[d.topicId] || !byId[d.prerequisiteId]) return;
      const k = d.topicId + '<' + d.prerequisiteId;
      if (seen[k]) return;
      seen[k] = true;
      const strength = d.strength === 'soft' ? 'soft' : 'hard';
      prereqs[d.topicId].push({ id: d.prerequisiteId, strength: strength, reason: d.reason });
      dependents[d.prerequisiteId].push({ id: d.topicId, strength: strength });
    });
    // 先修按 hard 优先、再 soft，同级按 topics 文件顺序，保证出题次序确定
    const rank = function (e) { return (e.strength === 'hard' ? 0 : 1) * 1e6 + index[e.id]; };
    Object.keys(prereqs).forEach(function (id) {
      prereqs[id].sort(function (a, b) { return rank(a) - rank(b); });
      dependents[id].sort(function (a, b) { return index[a.id] - index[b.id]; });
    });
    // 题库：每个知识点的题目，按题号排序；没有题库（或某知识点没有题）时回退到 diagnostic_question
    const bank = Object.create(null);
    topics.forEach(function (t) { bank[t.id] = []; });
    let fromFile = 0;
    (Array.isArray(questions) ? questions : []).forEach(function (q) {
      if (q && bank[q.topicId] && !byId[q.topicId].external) { bank[q.topicId].push(q); fromFile++; }
    });
    topics.forEach(function (t) {
      const dq = t.diagnostic_question;
      if (!t.external && !bank[t.id].length && dq && dq.question) {
        bank[t.id].push({ id: t.id + '_q1', topicId: t.id, difficulty: 'standard', type: 'legacy', prompt: dq.question, answer: dq.answer, explanation: '' });
      }
    });
    Object.keys(bank).forEach(function (id) { bank[id].sort(function (a, b) { return qNum(a) - qNum(b); }); });
    return {
      topics: topics, byId: byId, index: index, prereqs: prereqs, dependents: dependents, bank: bank,
      hasBank: fromFile > 0, _anc: Object.create(null)
    };
  }

  /** 严格祖先集合（不含自身），带缓存。 */
  function ancestorSet(graph, id) {
    const memo = graph._anc;
    if (memo[id]) return memo[id];
    const visiting = graph._visiting || (graph._visiting = Object.create(null));
    if (visiting[id]) throw new Error('先修图存在环：' + id);
    visiting[id] = true;
    const out = new Set();
    graph.prereqs[id].forEach(function (p) {
      out.add(p.id);
      ancestorSet(graph, p.id).forEach(function (a) { out.add(a); });
    });
    visiting[id] = false;
    memo[id] = out;
    return out;
  }

  function ancestors(graph, ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    const out = new Set();
    list.forEach(function (id) { ancestorSet(graph, id).forEach(function (a) { out.add(a); }); });
    return out;
  }

  /** 对节点子集做拓扑排序（先修在前）；同层按 topics 文件顺序，确定性。 */
  function topoSort(graph, ids) {
    const set = new Set(ids);
    const indeg = Object.create(null);
    set.forEach(function (id) {
      indeg[id] = graph.prereqs[id].filter(function (p) { return set.has(p.id); }).length;
    });
    const ready = [];
    set.forEach(function (id) { if (indeg[id] === 0) ready.push(id); });
    const byIndex = function (a, b) { return graph.index[a] - graph.index[b]; };
    const order = [];
    while (ready.length) {
      ready.sort(byIndex);
      const id = ready.shift();
      order.push(id);
      graph.dependents[id].forEach(function (d) {
        if (!set.has(d.id)) return;
        indeg[d.id] -= 1;
        if (indeg[d.id] === 0) ready.push(d.id);
      });
    }
    if (order.length !== set.size) throw new Error('拓扑排序失败：子图存在环');
    return order;
  }

  /** 目标集合的先修子图：目标 + 所有祖先（含小学外部节点），拓扑序。 */
  function subgraph(graph, targets) {
    const set = new Set(targets);
    ancestors(graph, targets).forEach(function (a) { set.add(a); });
    return { nodes: topoSort(graph, set), set: set };
  }

  function isTestable(graph, id) {
    const t = graph.byId[id];
    return !!(t && !t.external && graph.bank[id] && graph.bank[id].length);
  }

  function questionById(graph, qid) {
    const m = /^(.*)_q\d+$/.exec(qid || '');
    const list = m ? graph.bank[m[1]] : null;
    return (list || []).find(function (q) { return q.id === qid; }) || null;
  }

  // 只接受题库显式启用的选择题策略；不从 verify 是否存在推断学生评分方式。
  function assessmentRule(question) {
    if (!question || typeof question !== 'object' || !('self_assess' in question)) return '';
    return Object.prototype.hasOwnProperty.call(question, 'self_assess') &&
      question.type === 'choice' && question.self_assess === true ? 'self' : 'invalid';
  }

  function assessmentPresent(record) {
    return !!record && typeof record === 'object' && 'assessment' in record;
  }

  function validAssessment(record) {
    return !assessmentPresent(record) ||
      (Object.prototype.hasOwnProperty.call(record, 'assessment') &&
        (record.assessment === 'self' || record.assessment === 'automatic'));
  }

  /* ------------------------------------------------------------------ 会话 */

  const RESULTS = { correct: 1, wrong: 1, skip: 1 };
  const DEFAULT_LIMIT = 16;

  function createSession(graph, targets, opts) {
    opts = opts || {};
    const ts = Array.from(new Set(targets));
    if (!ts.length) throw new Error('至少需要一个目标知识点');
    ts.forEach(function (id) { if (!graph.byId[id]) throw new Error('未知知识点：' + id); });
    const limit = Math.max(1, Math.floor(opts.limit == null ? DEFAULT_LIMIT : opts.limit));
    const sub = subgraph(graph, ts);
    const pos = Object.create(null);
    sub.nodes.forEach(function (id, i) { pos[id] = i; });
    // 离目标最近（拓扑序最靠后）的目标先问；其余目标作为后备留在栈里
    const stack = ts.filter(function (id) { return isTestable(graph, id); })
      .sort(function (a, b) { return pos[b] - pos[a]; });
    return {
      targets: ts, limit: limit, order: sub.nodes, status: {}, stack: stack, answers: [], attempts: {},
      seed: opts.seed == null ? 'default' : String(opts.seed),
      avoid: Array.from(new Set(opts.avoid || []))
    };
  }

  function cloneSession(s) {
    const attempts = {};
    Object.keys(s.attempts).forEach(function (k) { attempts[k] = s.attempts[k].slice(); });
    return {
      targets: s.targets.slice(), limit: s.limit, order: s.order, stack: s.stack.slice(),
      status: Object.assign({}, s.status), answers: s.answers.slice(), attempts: attempts,
      seed: s.seed, avoid: s.avoid
    };
  }

  /* ---- 可种子化的伪随机：同一 (seed, 知识点, 第几题) 永远得到同一个数，所以会话可以重放 ---- */
  function hashStr(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  }

  function mulberry32(a) {
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function rand01(seed, key) {
    const f = mulberry32(hashStr(String(seed) + '|' + key));
    f();
    return f();
  }

  const rankOf = function (q) { return DIFF_RANK[q.difficulty] == null ? 1 : DIFF_RANK[q.difficulty]; };

  /**
   * 给知识点 id 选第 attempt 题（1 或 2）。
   *  - 已在本次会话里出过的题不再出；
   *  - 第一题：优先没出过（session.avoid 之外）的题，并尽量避开 advanced；
   *  - 第二题：同级或更容易——优先 basic，其次与第一题同难度，再其次其它更容易的，最后才是更难的（取最容易的）；
   *    难度优先于“没出过”，同档里仍优先没出过的；
   *  - 档内用 seed 决定的伪随机数选一道。
   */
  function pickQuestion(graph, session, id, attempt) {
    const all = graph.bank[id] || [];
    const tried = (session.attempts[id] || []).map(function (a) { return a.qid; });
    const pool = all.filter(function (q) { return tried.indexOf(q.id) < 0; });
    if (!pool.length) return null;
    const avoid = new Set(session.avoid || []);
    const freshFirst = function (list) {
      const f = list.filter(function (q) { return !avoid.has(q.id); });
      return f.length ? f : list;
    };
    let cand;
    if (attempt <= 1) {
      cand = freshFirst(pool);
      const nonAdv = cand.filter(function (q) { return rankOf(q) < 2; });
      if (nonAdv.length) cand = nonAdv;
    } else {
      const first = all.find(function (q) { return q.id === tried[0]; });
      const r0 = first ? rankOf(first) : 1;
      const tiers = [
        pool.filter(function (q) { return rankOf(q) === 0; }),
        pool.filter(function (q) { return rankOf(q) === r0; }),
        pool.filter(function (q) { return rankOf(q) < r0; })
      ];
      const hit = tiers.find(function (t) { return t.length; });
      if (hit) cand = freshFirst(hit);
      else {
        const lo = Math.min.apply(null, pool.map(rankOf));
        cand = freshFirst(pool.filter(function (q) { return rankOf(q) === lo; }));
      }
    }
    const idx = Math.min(cand.length - 1, Math.floor(rand01(session.seed, id + '|' + attempt) * cand.length));
    return cand[idx];
  }

  /**
   * 记录一次作答（针对 nextItem 给出的那道题）。
   *  - 第一题 correct：该点及其所有尚未判定的祖先记为掌握（祖先为 inferred）；
   *  - 第一题 wrong/skip：还没有结论，该点仍排在最前面，下一题给它出第二题（没有第二题可出就直接判薄弱）；
   *  - 第二题 correct：不稳（shaky），不向先修回溯；
   *  - 第二题 wrong/skip：薄弱，并把其先修（hard 先、soft 后）压到出题栈顶。
   * 直接作答（direct）的判定不会被推断（inferred）覆盖。extra.text 是用户输入的答案；
   * extra.qid 用于重放实际答过的题目，不能把旧作答重新分配给另一道题。
   * extra.assessment 显式记录 self / automatic；需自评选择题的对错只能来自 self。
   */
  function applyAnswer(graph, session, id, result, extra) {
    if (!Object.prototype.hasOwnProperty.call(RESULTS, result)) throw new Error('作答结果必须是 correct / wrong / skip');
    if (!graph.byId[id]) throw new Error('未知知识点：' + id);
    if (!validAssessment(extra)) throw new Error('评分来源必须是 self / automatic');
    const s = cloneSession(session);
    if (s.status[id]) { delete s.status[id]; s.attempts[id] = []; } // 对已有结论的点重新作答 = 重新开始
    const prev = s.attempts[id] || [];
    const q = extra && extra.qid ? questionById(graph, extra.qid) : pickQuestion(graph, s, id, prev.length + 1);
    if (extra && extra.qid && (!q || q.topicId !== id || prev.some(function (a) { return a.qid === q.id; }))) {
      throw new Error('无法记录该题的作答：' + extra.qid);
    }
    const rule = assessmentRule(q);
    if (result !== 'skip' && rule === 'invalid') throw new Error('题目的自评规则无效');
    if (result !== 'skip' && rule === 'self' && (!assessmentPresent(extra) || extra.assessment !== 'self')) {
      throw new Error('该题必须由用户自评后记录对错');
    }
    const rec = { id: id, qid: q ? q.id : null, result: result };
    if (extra && extra.text != null && extra.text !== '') rec.text = String(extra.text);
    if (assessmentPresent(extra)) rec.assessment = extra.assessment;
    s.answers.push(rec);
    s.attempts[id] = prev.concat([{ qid: rec.qid, result: result }]);
    const nth = s.attempts[id].length;
    if (result === 'correct') {
      if (nth === 1) {
        s.status[id] = { s: 'mastered', src: 'direct' };
        ancestorSet(graph, id).forEach(function (a) {
          if (!s.status[a]) s.status[a] = { s: 'mastered', src: 'inferred' };
        });
      } else {
        s.status[id] = { s: 'shaky', src: 'direct' };
      }
    } else if (nth === 1 && pickQuestion(graph, s, id, 2)) {
      // 第一题没过：等第二题再下结论
    } else {
      s.status[id] = { s: 'weak', src: 'direct' };
      const push = graph.prereqs[id]
        .map(function (p) { return p.id; })
        .filter(function (p) { return isTestable(graph, p) && !s.status[p]; });
      const pushed = new Set(push);
      s.stack = push.concat(s.stack.filter(function (x) { return !pushed.has(x); }));
    }
    return s;
  }

  function nextQuestion(graph, session) {
    if (session.answers.length >= session.limit) return null;
    for (let i = 0; i < session.stack.length; i++) {
      const id = session.stack[i];
      if (!session.status[id] && isTestable(graph, id)) return id;
    }
    return null;
  }

  function nextItem(graph, session) {
    const id = nextQuestion(graph, session);
    if (!id) return null;
    const attempt = (session.attempts[id] || []).length + 1;
    const q = pickQuestion(graph, session, id, attempt);
    return q ? { topicId: id, question: q, attempt: attempt } : null;
  }

  /**
   * 由作答记录重建会话。更正答案后只保留仍符合新诊断流程的记录，并保留原题号。
   * 旧存档没有 qid 时按种子补齐；题目已删除或记录损坏时停止沿用后续作答。
   * dropped 中的 index 对应传入 answers 的下标，供界面说明移除了多少条记录。
   */
  function replayWithReport(graph, targets, answers, opts) {
    let s = createSession(graph, targets, opts);
    const dropped = [];
    let broken = false;
    answers.forEach(function (a, index) {
      let reason = '';
      const item = nextItem(graph, s);
      // 已保存题号优先于新随机题。即使其后路径已变化，也不能把旧的机器
      // 对错静默当作当前自评；缺题号时只能对当前题应用兼容的种子回放。
      const question = a && a.qid ? questionById(graph, a.qid) :
        (item && a && a.id === item.topicId ? item.question : null);
      const rule = question && a && question.topicId === a.id ? assessmentRule(question) : '';
      if (broken) reason = 'after-invalid-record';
      else if (!a || !Object.prototype.hasOwnProperty.call(RESULTS, a.result) || !graph.byId[a.id]) { reason = 'invalid-record'; broken = true; }
      else if (!validAssessment(a)) { reason = 'invalid-record'; broken = true; }
      else if (a.result !== 'skip' && rule === 'invalid') { reason = 'invalid-assessment-rule'; broken = true; }
      else if (a.result !== 'skip' && rule === 'self' && a.assessment !== 'self') {
        reason = 'assessment-review-required'; broken = true;
      }
      else if (!item) reason = 'complete-or-limit';
      else if (a.id !== item.topicId) reason = 'out-of-path';
      else if (a.qid) {
        if (!question || question.topicId !== a.id) { reason = 'missing-question'; broken = true; }
        else if ((s.attempts[a.id] || []).some(function (old) { return old.qid === a.qid; })) {
          reason = 'duplicate-question'; broken = true;
        }
      }
      if (reason) dropped.push({ index: index, reason: reason });
      else {
        const extra = { text: a.text, qid: a.qid };
        if (assessmentPresent(a)) extra.assessment = a.assessment;
        s = applyAnswer(graph, s, a.id, a.result, extra);
      }
    });
    return { session: s, dropped: dropped };
  }

  function replay(graph, targets, answers, opts) {
    return replayWithReport(graph, targets, answers, opts).session;
  }

  /** 状态：mastered / shaky / weak / unknown。只答错一题就遇到题量上限的点按 weak 算（见 isUnconfirmed）。 */
  function statusOf(session, id) {
    const st = session.status[id];
    if (st) return st.s;
    return isUnconfirmed(session, id) ? 'weak' : 'unknown';
  }

  /** 第一题答错、但没来得及出第二题（题量用完）的点。 */
  function isUnconfirmed(session, id) {
    const a = session.attempts[id];
    return !session.status[id] && !!a && a.length === 1 && a[0].result !== 'correct';
  }

  /* ------------------------------------------------------------------ 结果 */

  function summarize(graph, session) {
    const nodes = session.order;
    const st = function (id) { return statusOf(session, id); };
    const mastered = nodes.filter(function (id) { return st(id) === 'mastered'; });
    const shaky = nodes.filter(function (id) { return st(id) === 'shaky'; });
    const weak = nodes.filter(function (id) { return st(id) === 'weak'; });
    const unconfirmed = weak.filter(function (id) { return isUnconfirmed(session, id); });
    const untested = nodes.filter(function (id) { return st(id) === 'unknown'; });

    const roots = weak.filter(function (id) {
      return !graph.prereqs[id].some(function (p) { return st(p.id) === 'weak'; });
    }).map(function (id) {
      const unk = graph.prereqs[id].filter(function (p) { return st(p.id) === 'unknown'; });
      return {
        id: id,
        // 先修里还没测到的（题量用完）——此时它未必是真正的根因
        pendingPrereqs: unk.filter(function (p) { return isTestable(graph, p.id); }).map(function (p) { return p.id; }),
        // 小学外部节点（无诊断题，不测）
        externalPrereqs: unk.filter(function (p) { return !isTestable(graph, p.id); }).map(function (p) { return p.id; })
      };
    });

    // 学习路径：（根因 ∪ 不稳的点）的所有后代（子图内）∪ 它们自己，去掉已掌握，按拓扑序
    const inSub = new Set(nodes);
    const reach = new Set();
    const queue = roots.map(function (r) { return r.id; }).concat(shaky);
    queue.forEach(function (id) { reach.add(id); });
    while (queue.length) {
      const id = queue.shift();
      graph.dependents[id].forEach(function (d) {
        if (inSub.has(d.id) && !reach.has(d.id)) { reach.add(d.id); queue.push(d.id); }
      });
    }
    const rootSet = new Set(roots.map(function (r) { return r.id; }));
    const targetSet = new Set(session.targets);
    const topoPos = Object.create(null);
    nodes.forEach(function (id, i) { topoPos[id] = i; });
    const path = nodes.filter(function (id) { return reach.has(id) && st(id) !== 'mastered'; })
      .map(function (id) {
        return { id: id, status: st(id), isRoot: rootSet.has(id), isTarget: targetSet.has(id) };
      });
    // 学习路径按年级从低到高；同一年级内保持拓扑序（先修在前）。没有 grade 的手造图保持原顺序。
    path.sort(function (a, b) {
      return gradeRank(graph, a.id) - gradeRank(graph, b.id) || topoPos[a.id] - topoPos[b.id];
    });

    const pending = session.stack.filter(function (id) { return !session.status[id] && isTestable(graph, id); });
    const next = nextQuestion(graph, session);
    return {
      targets: session.targets.slice(),
      asked: session.answers.length,
      limit: session.limit,
      finished: next === null,
      limitReached: session.answers.length >= session.limit && pending.length > 0,
      mastered: mastered, shaky: shaky, weak: weak, unconfirmed: unconfirmed, untested: untested,
      roots: roots, path: path
    };
  }

  /* ------------------------------------------------------------------ 路径图布局 */

  /**
   * 选出要画的节点：学习路径 ∪ 目标 ∪ 根因 ∪ 实际问过的点；
   * 边取这些节点上的“可达关系的传递约简”，非直接先修的边标 direct:false（画虚线）。
   * 分层：纵向，先修在上、目标在下。
   */
  function layout(graph, session, summary) {
    const S = new Set();
    summary.path.forEach(function (p) { S.add(p.id); });
    session.targets.forEach(function (id) { S.add(id); });
    summary.roots.forEach(function (r) { S.add(r.id); });
    session.answers.forEach(function (a) { S.add(a.id); });
    if (S.size < 3) {
      session.targets.forEach(function (id) {
        graph.prereqs[id].slice(0, 6).forEach(function (p) { S.add(p.id); });
      });
    }
    const ids = topoSort(graph, S);
    const edges = [];
    ids.forEach(function (b) {
      const anc = ancestorSet(graph, b);
      ids.forEach(function (a) {
        if (a === b || !anc.has(a)) return;
        const between = ids.some(function (c) {
          return c !== a && c !== b && anc.has(c) && ancestorSet(graph, c).has(a);
        });
        if (between) return;
        const direct = graph.prereqs[b].find(function (p) { return p.id === a; });
        edges.push({ from: a, to: b, direct: !!direct, strength: direct ? direct.strength : 'hard' });
      });
    });
    const layer = Object.create(null);
    ids.forEach(function (id) {
      let l = 0;
      edges.forEach(function (e) { if (e.to === id) l = Math.max(l, layer[e.from] + 1); });
      layer[id] = l;
    });
    const nLayers = ids.reduce(function (m, id) { return Math.max(m, layer[id] + 1); }, 1);
    const rows = [];
    for (let i = 0; i < nLayers; i++) rows.push([]);
    ids.forEach(function (id) { rows[layer[id]].push(id); });
    // 重心法减少交叉
    const slot = Object.create(null);
    rows.forEach(function (r) { r.forEach(function (id, i) { slot[id] = i; }); });
    const bary = function (id, nbrs) {
      if (!nbrs.length) return slot[id];
      return nbrs.reduce(function (s, n) { return s + slot[n]; }, 0) / nbrs.length;
    };
    for (let it = 0; it < 4; it++) {
      for (let l = 1; l < nLayers; l++) {
        rows[l].sort(function (a, b) {
          return bary(a, edges.filter(function (e) { return e.to === a; }).map(function (e) { return e.from; })) -
                 bary(b, edges.filter(function (e) { return e.to === b; }).map(function (e) { return e.from; }));
        });
        rows[l].forEach(function (id, i) { slot[id] = i; });
      }
      for (let l = nLayers - 2; l >= 0; l--) {
        rows[l].sort(function (a, b) {
          return bary(a, edges.filter(function (e) { return e.from === a; }).map(function (e) { return e.to; })) -
                 bary(b, edges.filter(function (e) { return e.from === b; }).map(function (e) { return e.to; }));
        });
        rows[l].forEach(function (id, i) { slot[id] = i; });
      }
    }
    const rootSet = new Set(summary.roots.map(function (r) { return r.id; }));
    const targetSet = new Set(session.targets);
    const nodes = [];
    rows.forEach(function (r, l) {
      r.forEach(function (id, i) {
        nodes.push({
          id: id, layer: l, col: i, cols: r.length,
          status: statusOf(session, id), isTarget: targetSet.has(id), isRoot: rootSet.has(id)
        });
      });
    });
    return { nodes: nodes, edges: edges, layers: nLayers, maxCols: rows.reduce(function (m, r) { return Math.max(m, r.length); }, 1) };
  }

  /* ------------------------------------------------------------------ 章节解析 */

  /** 年级数字 ×2 + 学期，用于学习路径排序。没有 grade 时返回 0。 */
  function gradeRank(graph, id) {
    const t = graph.byId[id];
    if (!t || typeof t.grade !== 'number') return 0;
    return t.grade * 2 + (t.semester === '下' ? 1 : 0);
  }

  /**
   * 初中："七上 第一章 有理数 1.1" -> {volume:'七上', chapterNo:'第一章', chapterName:'有理数', section:'1.1'}
   * 小学："一年级上册 第1单元 单元名" 或 "一年级上册 综合与实践 活动名"
   */
  function parseChapter(chapter) {
    const s = chapter || '';
    const pm = /^([一二三四五六])年级([上下])册 (第\d+单元) (.+)$/.exec(s);
    if (pm) return { volume: pm[1] + pm[2], chapterNo: pm[3], chapterName: pm[4], section: '' };
    const pi = /^([一二三四五六])年级([上下])册 (综合与实践) (.+)$/.exec(s);
    if (pi) return { volume: pi[1] + pi[2], chapterNo: pi[3], chapterName: pi[4], section: '' };
    const m = /^(\S+) (第\S+章) (\S+?)(?: (\S+))?$/.exec(s);
    if (!m) return { volume: '', chapterNo: '', chapterName: s, section: '' };
    return { volume: m[1], chapterNo: m[2], chapterName: m[3], section: m[4] || '' };
  }

  /**
   * 把 URL / 选择器里的 id 展开成图中的知识点。
   * aliases 形如 { "cnm_ext_002": { targets: ["cnm_p010", ...] } } 或 { id: ["cnm_p010"] }。
   * 未知 id 原样保留，交给 createSession 报错。
   */
  function resolveTargets(rawIds, aliases) {
    const map = aliases || {};
    const out = [];
    const seen = Object.create(null);
    (Array.isArray(rawIds) ? rawIds : [rawIds]).forEach(function (id) {
      if (!id) return;
      let targets = null;
      const spec = map[id];
      if (spec && Array.isArray(spec.targets)) targets = spec.targets;
      else if (Array.isArray(spec)) targets = spec;
      const list = targets && targets.length ? targets : [id];
      list.forEach(function (tid) {
        if (!seen[tid]) { seen[tid] = true; out.push(tid); }
      });
    });
    return out;
  }

  /* ------------------------------------------------------------------ 判题 */

  function normalizeText(input) {
    let s = String(input == null ? '' : input);
    // Preserve the whole exponent before NFKC folds superscripts into digits.
    // In particular x¹² is x^12, and x⁷ must never become the plain text x7.
    const superscripts = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻';
    const exponents = '0123456789+-';
    s = s.replace(/[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, function (power) {
      return '^' + Array.from(power, function (ch) { return exponents[superscripts.indexOf(ch)]; }).join('');
    }).replace(/[º˚∘゜]/g, '°');
    s = s.normalize('NFKC'); // 全角 -> 半角（数字、字母、，；：（）＝－ 等）
    s = s.replace(/[−‐-―﹣]/g, '-')
      .replace(/[、]/g, ',')
      .replace(/[。]/g, '.')
      .replace(/[“”‘’]/g, '"')
      .replace(/[×·⋅∙]/g, '*')
      .replace(/÷/g, '/')
      .replace(/[≦⩽]/g, '≤').replace(/[≧⩾]/g, '≥')
      .replace(/<=/g, '≤').replace(/>=/g, '≥');
    s = s.replace(/(\d)\s*度/g, '$1°');
    s = s.replace(/(\d)\s+(\d+\s*\/\s*\d+)/g, '$1又$2'); // 带分数 "1 1/2"
    s = s.replace(/\s+/g, function (space, index) {
      return /\d/.test(s[index - 1] || '') && /\d/.test(s[index + space.length] || '') ? ' ' : '';
    }).toLowerCase();
    s = s.replace(/^(答案|答)[:=]/, '').replace(/或者/g, '或');
    // One sentence-final dot is harmless; factorials and repeated dots are not punctuation to discard.
    if (s.endsWith('.') && !s.endsWith('..')) s = s.slice(0, -1);
    return s;
  }

  function splitTop(s, seps) {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '(') depth++;
      else if (c === ')') depth = Math.max(0, depth - 1);
      if (depth === 0 && seps.indexOf(c) >= 0) { parts.push(cur); cur = ''; } else cur += c;
    }
    parts.push(cur);
    return parts;
  }

  function gcd(a, b) { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) { const t = a % b; a = b; b = t; } return a; }

  function ratio(n, d) {
    if (d === 0n) return null;
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d) || 1n;
    return [n / g, d / g];
  }

  function decToRatio(str) {
    const i = str.indexOf('.');
    if (i < 0) return ratio(BigInt(str), 1n);
    const frac = str.slice(i + 1);
    const whole = str.slice(0, i) || '0';
    return ratio(BigInt(whole + frac), 10n ** BigInt(frac.length));
  }

  function isWrapped(t) {
    if (t[0] !== '(' || t[t.length - 1] !== ')') return false;
    let depth = 0;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '(') depth++;
      else if (t[i] === ')') { depth--; if (depth === 0 && i < t.length - 1) return false; }
    }
    return depth === 0;
  }

  const UNIT_ALIASES = {
    '米': 'm', 'm': 'm', '厘米': 'cm', 'cm': 'cm', '毫米': 'mm', 'mm': 'mm', '千米': 'km', '公里': 'km', 'km': 'km',
    '千克': 'kg', '公斤': 'kg', 'kg': 'kg', '克': 'g', 'g': 'g', '秒': 's', 's': 's', '分钟': 'min', 'min': 'min',
    '小时': 'h', 'h': 'h', '平方米': 'm^2', 'm^2': 'm^2', '平方厘米': 'cm^2', 'cm^2': 'cm^2',
    '立方米': 'm^3', 'm^3': 'm^3', '立方厘米': 'cm^3', 'cm^3': 'cm^3', '元': '元', '角': '角', '度': '°', '°': '°'
  };

  function canonUnit(u) {
    if (!u) return { name: '', known: true };
    if (Object.prototype.hasOwnProperty.call(UNIT_ALIASES, u)) return { name: UNIT_ALIASES[u], known: true };
    if (/^[一-龥]{1,4}$/.test(u)) return { name: u, known: false };
    return null; // 不像单位，说明这不是“数+单位”
  }

  /** 解析数值：整数、小数、分数 a/b、带分数、百分数、带符号/括号；末尾可带单位。失败返回 null。 */
  function parseNumeric(str) {
    if (str.length > 512) return null;
    let t = str;
    let neg = false;
    for (let guard = 0; guard < 4; guard++) {
      if (isWrapped(t)) { t = t.slice(1, -1); continue; }
      if ((t[0] === '-' || t[0] === '+') && isWrapped(t.slice(1))) { if (t[0] === '-') neg = !neg; t = t.slice(2, -1); continue; }
      break;
    }
    const m = /^([+-]?)(?:(\d+)又)?(\d+(?:\.\d+)?|\.\d+)(?:\/(\d+(?:\.\d+)?|\.\d+))?(%|°)?(.*)$/.exec(t);
    if (!m) return null;
    const whole = m[2], numS = m[3], denS = m[4], mark = m[5];
    let rest = m[6];
    if (whole && !denS) return null;
    let val;
    if (whole) {
      const n = decToRatio(numS), d = decToRatio(denS);
      if (!n || !d || d[0] === 0n) return null;
      const f = ratio(n[0] * d[1], n[1] * d[0]);
      const w = ratio(BigInt(whole), 1n);
      val = ratio(w[0] * f[1] + f[0], f[1]);
    } else if (denS) {
      const n = decToRatio(numS), d = decToRatio(denS);
      if (!n || !d || d[0] === 0n) return null;
      val = ratio(n[0] * d[1], n[1] * d[0]);
    } else {
      val = decToRatio(numS);
    }
    if (!val) return null;
    if (m[1] === '-') neg = !neg;
    let n = neg ? -val[0] : val[0];
    let d = val[1];
    let unit = { name: '', known: true };
    if (mark === '%') {
      const r = ratio(n, d * 100n);
      n = r[0]; d = r[1];
      if (rest) return null;
    } else if (mark === '°') {
      unit = { name: '°', known: true };
      if (rest) return null;
    } else if (rest) {
      unit = canonUnit(rest);
      if (!unit) return null;
    }
    return { key: n + '/' + d, unit: unit };
  }

  function analyzePart(p) {
    let variable = '';
    let body = p;
    const m = /^([a-z](?:\([a-z]\))?)=(.+)$/.exec(p);
    if (m) { variable = m[1]; body = m[2]; }
    const num = parseNumeric(body);
    if (num) return { raw: p, variable: variable, kind: 'num', key: num.key, unit: num.unit };
    const tm = /^\((.+)\)$/.exec(body);
    if (tm) {
      const items = splitTop(tm[1], ',');
      const nums = items.map(parseNumeric);
      if (items.length > 1 && nums.every(Boolean)) {
        return { raw: p, variable: variable, kind: 'tuple', key: 't:' + nums.map(function (x) { return x.key; }).join(','), items: nums, unit: { name: '', known: true } };
      }
    }
    return { raw: p, variable: variable, kind: 'text', key: body, unit: { name: '', known: true } };
  }

  function parseAnswer(input, allowThousands) {
    if (String(input == null ? '' : input).length > 4096) return { norm: '', parts: [], invalid: true };
    const norm = normalizeText(input);
    if (!norm) return { norm: norm, parts: [], invalid: false };
    let body = norm;
    if (allowThousands) {
      const grouped = /^([a-z](?:\([a-z]\))?=)?([+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?)(.*)$/.exec(body);
      if (grouped && parseNumeric(grouped[2].replace(/,/g, '') + grouped[3])) {
        body = (grouped[1] || '') + grouped[2].replace(/,/g, '') + grouped[3];
      }
    }
    const explicit = splitTop(body, ',;');
    const values = splitTop(body.replace(/[和或与及]/g, ','), ',;');
    const invalid = values.length > 64 || explicit.some(function (value) { return value === ''; });
    return { norm: norm, parts: invalid ? [] : values.map(analyzePart), invalid: invalid };
  }

  // 'eq' | 'ne' | 'unsure'
  function partCompare(a, b) {
    if (a.kind !== b.kind) return 'ne';
    if (a.kind === 'tuple') {
      if (a.items.length !== b.items.length) return 'ne';
      let result = 'eq';
      for (let i = 0; i < a.items.length; i++) {
        const compared = numericPartCompare(a.items[i], b.items[i]);
        if (compared === 'ne') return 'ne';
        if (compared === 'unsure') result = 'unsure';
      }
      return result;
    }
    if (a.kind === 'num') return numericPartCompare(a, b);
    return a.key === b.key ? 'eq' : 'ne';
  }

  function numericPartCompare(a, b) {
    const units = unitCompare(a.unit, b.unit);
    if (units === 'unsure') return 'unsure';
    return a.key === b.key ? units : 'ne';
  }

  function unitCompare(ua, ub) {
    // Bare user numbers remain convenient when the expected unit is explicit.
    // A unit supplied only by the user cannot establish the expected dimension.
    if (!ua.name || ua.name === ub.name) return 'eq';
    if (!ub.name) return 'unsure';
    return ua.known && ub.known ? 'ne' : 'unsure';
  }

  function sameMultiset(as, bs, ignoreVar) {
    if (as.length !== bs.length) return null;
    const comparisons = as.map(function (a) {
      return bs.map(function (b) { return !ignoreVar && a.variable !== b.variable ? 'ne' : partCompare(a, b); });
    });
    // Prefer a complete certain matching. Greedy matching can consume the only compatible unit/variable.
    function canMatch(allowUnsure) {
      const matched = [];
      function visit(i, seen) {
        for (let j = 0; j < bs.length; j++) {
          if (seen.has(j) || comparisons[i][j] === 'ne' || (!allowUnsure && comparisons[i][j] !== 'eq')) continue;
          seen.add(j);
          if (matched[j] == null || visit(matched[j], seen)) { matched[j] = i; return true; }
        }
        return false;
      }
      return as.every(function (_, i) { return visit(i, new Set()); });
    }
    return canMatch(false) ? 'eq' : canMatch(true) ? 'unsure' : null;
  }

  function allNumeric(parts) { return parts.length > 0 && parts.every(function (p) { return p.kind === 'num' || p.kind === 'tuple'; }); }

  function compareSequence(as, bs, compareVariables) {
    let result = 'eq';
    for (let i = 0; i < as.length; i++) {
      if (compareVariables && as[i].variable !== bs[i].variable) return null;
      const compared = partCompare(as[i], bs[i]);
      if (compared === 'ne') return null;
      if (compared === 'unsure') result = 'unsure';
    }
    return result;
  }

  function compareParsed(u, r, ordered) {
    if (u.parts.some(function (part) { return part.kind === 'tuple'; }) !== r.parts.some(function (part) { return part.kind === 'tuple'; })) {
      return { relation: 'unsure' };
    }
    if (u.parts.length > 1 && !(allNumeric(u.parts) && allNumeric(r.parts))) return { relation: 'unsure' };
    let res = null;
    if (u.parts.length === r.parts.length) {
      const refVars = r.parts.map(function (p) { return p.variable; });
      const userVars = u.parts.map(function (p) { return p.variable; });
      const refVarsDistinct = r.parts.length > 1 && refVars.every(Boolean) && new Set(refVars).size === refVars.length;
      if (userVars.some(Boolean)) {
        if (!userVars.every(Boolean) || !refVars.every(Boolean)) return { relation: 'unsure' };
        res = ordered && !refVarsDistinct ? compareSequence(u.parts, r.parts, true) : sameMultiset(u.parts, r.parts, false);
      } else {
        if (refVars.some(Boolean) && !refVars.every(Boolean)) return { relation: 'unsure' };
        res = ordered || refVarsDistinct ? compareSequence(u.parts, r.parts, false) : sameMultiset(u.parts, r.parts, true);
      }
    }
    if (res === 'eq') return { relation: 'equal' };
    if (res === 'unsure') return { relation: 'unsure' };
    return { relation: allNumeric(u.parts) && allNumeric(r.parts) ? 'different' : 'unsure' };
  }

  /**
   * 判题：只在“可靠”时给 correct/wrong，其余返回 manual（让用户对照参考答案自评）。
   *  - 规范化后完全相同、或数值/多答案集合等价 -> correct
   *  - 双方都能解析为数值（含坐标）但不等价 -> wrong
   *  - 其余（代数式、文字、多种写法）-> manual
   */
  function judgeAnswer(user, reference) {
    const r = parseAnswer(reference);
    const u = parseAnswer(user, r.parts.length === 1 && r.parts[0].kind === 'num');
    return judgeParsed(u, r);
  }

  function judgeParsed(u, r, ordered) {
    if (u.invalid || r.invalid) return { verdict: 'manual', reason: 'invalid-format' };
    if (!u.norm) return { verdict: 'manual', reason: 'empty' };
    if (u.norm === r.norm) return { verdict: 'correct', reason: 'identical' };
    if (!r.parts.length) return { verdict: 'manual', reason: 'no-reference' };
    const c = compareParsed(u, r, ordered);
    if (c.relation === 'equal') return { verdict: 'correct', reason: 'equivalent' };
    if (c.relation === 'different') return { verdict: 'wrong', reason: 'numeric-mismatch' };
    return { verdict: 'manual', reason: 'unsure' };
  }

  /* ------------------------------------------------------------------ 按题型判题 */

  const MANUAL_EMPTY = { verdict: 'manual', reason: 'empty' };

  function judgeChoice(user, q) {
    const raw = normalizeText(user);
    if (!raw) return MANUAL_EMPTY;
    if (raw.length > 4096) return { verdict: 'manual', reason: 'invalid-format' };
    const choices = q.choices || [];
    const keys = choices.map(function (c) { return c.key; });
    let letter = null;
    const m = /^[(（]?([A-Za-z])[)）.．、:：]?$/.exec(raw);
    if (m && keys.indexOf(m[1].toUpperCase()) >= 0) letter = m[1].toUpperCase();
    else {
      const hits = choices.filter(function (c) { return normalizeText(c.text) === raw; });
      if (hits.length === 1) letter = hits[0].key;
    }
    if (!letter || keys.indexOf(letter) < 0) return { verdict: 'manual', reason: 'unrecognized' };
    return letter === q.answer ? { verdict: 'correct', reason: 'choice' } : { verdict: 'wrong', reason: 'choice' };
  }

  function requiresDecimal(q) {
    // Only explicit, terminal instructions in the reviewed bank. 可写成小数 is optional.
    return q.type === 'numeric' && /[（，](?:用小数作答|用小数表示|(?:结果)?写成小数)）[。]?$/u.test(q.prompt || '');
  }

  function judgeNumeric(user, q) {
    const refs = [q.answer].concat(q.accept || []);
    const parsedRefs = refs.map(function (reference) {
      const parsed = parseAnswer(reference);
      const expected = q.unit && canonUnit(normalizeText(q.unit));
      if (expected) parsed.parts.forEach(function (part) {
        if (part.kind === 'num' && !part.unit.name) part.unit = expected;
        if (part.kind === 'tuple') part.items.forEach(function (item) { if (!item.unit.name) item.unit = expected; });
      });
      return parsed;
    });
    const main = parsedRefs[0];
    if (Object.prototype.hasOwnProperty.call(q, 'variables')) {
      if (!Array.isArray(q.variables) || !q.variables.length || q.unordered || q.variables.length !== main.parts.length ||
          new Set(q.variables.map(function (name) { return normalizeText(name); })).size !== q.variables.length || !q.variables.every(function (name) {
        return typeof name === 'string' && /^[a-z](?:\([a-z]\))?$/.test(normalizeText(name));
      })) return { verdict: 'manual', reason: 'invalid-variables' };
      parsedRefs.forEach(function (parsed) {
        if (parsed.parts.length !== q.variables.length) { parsed.invalid = true; return; }
        parsed.parts.forEach(function (part, index) { part.variable = normalizeText(q.variables[index]); });
      });
    }
    const u = parseAnswer(user, main.parts.length === 1 && main.parts[0].kind === 'num');
    if (u.invalid) return { verdict: 'manual', reason: 'invalid-format' };
    if (!u.norm) return MANUAL_EMPTY;
    for (let i = 0; i < refs.length; i++) {
      const result = judgeParsed(u, parsedRefs[i], !q.unordered);
      if (result.verdict === 'correct') {
        if (requiresDecimal(q) && /[/%]/.test(u.norm)) {
          return { verdict: 'manual', reason: 'decimal-required' };
        }
        return { verdict: 'correct', reason: i ? 'accept' : result.reason };
      }
    }
    return judgeParsed(u, main, !q.unordered);
  }

  function judgeShort(user, q) {
    if (String(user == null ? '' : user).length > 4096) return { verdict: 'manual', reason: 'invalid-format' };
    const u = normalizeText(user);
    if (!u) return MANUAL_EMPTY;
    const refs = [q.answer].concat(q.accept || []);
    for (let i = 0; i < refs.length; i++) {
      if (normalizeText(refs[i]) === u) return { verdict: 'correct', reason: i ? 'accept' : 'identical' };
    }
    for (let i = 0; i < refs.length; i++) {
      const reference = parseAnswer(refs[i]);
      const parsed = parseAnswer(user, reference.parts.length === 1 && reference.parts[0].kind === 'num');
      if (allNumeric(parsed.parts) && allNumeric(reference.parts) && judgeParsed(parsed, reference, true).verdict === 'correct') {
        return { verdict: 'correct', reason: 'equivalent' };
      }
    }
    return { verdict: 'manual', reason: 'unsure' }; // 文字 / 代数式写法太多，不可靠时让用户对照参考答案自评
  }

  /** 按题型判题：choice 比字母（或选项文字）；numeric 数值等价；short 规范化精确匹配 + accept；self 永远自评。 */
  function judgeQuestion(q, user) {
    const rule = assessmentRule(q);
    if (rule === 'invalid') return { verdict: 'manual', reason: 'invalid-assessment-rule' };
    if (rule === 'self') return { verdict: 'manual', reason: 'self-assessment-required' };
    switch (q.type) {
      case 'choice': return judgeChoice(user, q);
      case 'numeric': return judgeNumeric(user, q);
      case 'short': return judgeShort(user, q);
      case 'self': return { verdict: 'manual', reason: 'self' };
      default: return judgeAnswer(user, q.answer); // legacy：来自 diagnostic_question
    }
  }

  return {
    DEFAULT_LIMIT: DEFAULT_LIMIT,
    buildGraph: buildGraph,
    questionById: questionById,
    pickQuestion: pickQuestion,
    nextItem: nextItem,
    isUnconfirmed: isUnconfirmed,
    mulberry32: mulberry32,
    judgeQuestion: judgeQuestion,
    ancestors: ancestors,
    topoSort: topoSort,
    subgraph: subgraph,
    isTestable: isTestable,
    createSession: createSession,
    applyAnswer: applyAnswer,
    nextQuestion: nextQuestion,
    replay: replay,
    replayWithReport: replayWithReport,
    statusOf: statusOf,
    summarize: summarize,
    layout: layout,
    parseChapter: parseChapter,
    gradeRank: gradeRank,
    resolveTargets: resolveTargets,
    normalizeText: normalizeText,
    judgeAnswer: judgeAnswer
  };
});
