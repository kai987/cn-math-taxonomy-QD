/* Shared by the catalogue and diagnosis pages. */
window.CnmData = (function () {
  'use strict';
  const version = document.querySelector('meta[name="app-version"]').content;
  const base = new URL(document.querySelector('meta[name="app-assets-base"]').content, document.baseURI);
  const versioned = /^[a-f0-9]{40}$/.test(version) && base.pathname.endsWith('/assets/' + version + '/');
  const searchText = new WeakMap();

  async function fetchData(path, retry = false) {
    const url = new URL(path, base);
    url.searchParams.set('v', version);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const cache = retry ? 'reload' : versioned ? 'default' : 'no-cache';
      const response = await fetch(url, { signal: controller.signal, cache });
      if (!response.ok) throw new Error(path + ' → HTTP ' + response.status);
      return await response.json();
    } catch (error) {
      if (controller.signal.aborted) throw new Error('请求超时，请重新加载。');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function validateGraph(topics, dependencies, aliases) {
    if (!Array.isArray(topics) || !topics.length || !Array.isArray(dependencies) ||
        !aliases || typeof aliases !== 'object' || Array.isArray(aliases)) {
      throw new Error('知识点数据格式有误。');
    }
    const parents = new Map();
    for (const topic of topics) {
      if (!topic || typeof topic.id !== 'string' || !topic.id || parents.has(topic.id) ||
          typeof topic.name !== 'string' || typeof topic.chapter !== 'string' ||
          !Array.isArray(topic.mastery_criteria)) throw new Error('知识点信息缺失或重复。');
      parents.set(topic.id, new Set());
    }
    for (const edge of dependencies) {
      const links = edge && parents.get(edge.topicId);
      if (!links || !parents.has(edge.prerequisiteId) || links.has(edge.prerequisiteId) ||
          !['hard', 'soft'].includes(edge.strength)) throw new Error('先修关系缺失或无效。');
      links.add(edge.prerequisiteId);
    }
    const visiting = new Set(), checked = new Set();
    function visit(id) {
      if (checked.has(id)) return;
      if (visiting.has(id)) throw new Error('先修关系存在循环。');
      visiting.add(id);
      parents.get(id).forEach(visit);
      visiting.delete(id);
      checked.add(id);
    }
    parents.forEach((_, id) => visit(id));
    for (const value of Object.values(aliases)) {
      if (!value || !Array.isArray(value.targets) || !value.targets.length ||
          value.targets.some(id => !parents.has(id))) throw new Error('知识点旧编号映射无效。');
    }
  }

  function matches(topic, query) {
    if (!query) return true;
    if (!searchText.has(topic)) {
      searchText.set(topic, [topic.name, topic.description, topic.chapter, topic.id].join(' ').toLowerCase());
    }
    return searchText.get(topic).includes(query);
  }

  return { fetchData, validateGraph, matches };
})();
