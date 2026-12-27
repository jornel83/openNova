export const boardStatuses = ['新建', '进行中', '完成', '暂停'];
export const boardPriorities = ['P0', 'P1', 'P2'];
export const planFields = {
  title: { name: '工作事项', type: 'text' },
  ownerId: { name: '负责人', type: 'choice' },
  projectId: { name: '所属项目', type: 'choice' },
  status: { name: '任务状态', type: 'choice', order: boardStatuses },
  priority: { name: '优先级', type: 'choice', order: boardPriorities },
  start: { name: '开始日期', type: 'date' },
  due: { name: '截止日期', type: 'date' },
};
export const planOperators = {
  text: ['等于', '不等于', '包含', '不包含'],
  choice: ['等于', '不等于'],
  date: ['等于', '不等于', '早于', '晚于', '不早于', '不晚于', '为空', '不为空'],
};

export function createBoardView() {
  return { filters: [], match: 'all', sorts: [], auto: true, frozen: null };
}

export function boardDay() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

export function planDate(date) {
  return date ? date.replaceAll('-', '/') : '未设置';
}

export const noValue = op => op === '为空' || op === '不为空';
export const hasBoardValue = rule => noValue(rule.op) || !!rule.value.trim();

export function matchesRule(item, { key, op, value }) {
  const text = key === 'title';
  const actual = text ? item.title.toLowerCase() : item[key];
  const expected = text ? value.trim().toLowerCase() : value;
  switch (op) {
    case '为空': return !actual;
    case '不为空': return !!actual;
    case '等于': return actual === expected;
    case '不等于': return actual !== expected;
    case '包含': return actual.includes(expected);
    case '不包含': return !actual.includes(expected);
    case '早于': return !!actual && actual < expected;
    case '晚于': return !!actual && actual > expected;
    case '不早于': return !!actual && actual >= expected;
    case '不晚于': return !!actual && actual <= expected;
    default: return false;
  }
}

export function matchesBoardFilters(item, view) {
  const active = view.filters.filter(hasBoardValue);
  if (!active.length) return true;
  const matches = rule => matchesRule(item, rule);
  return view.match === 'all' ? active.every(matches) : active.some(matches);
}

// Use local employee/project names and literal keywords only.
export function quickBoardFilters(text, choices) {
  let rest = text.trim();
  const filters = [];
  for (const [key, options] of Object.entries(choices)) {
    const lower = rest.toLowerCase();
    const match = options.filter(o => o.name && lower.includes(o.name.toLowerCase()))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (!match) continue;
    filters.push({ key, op: '等于', value: match.id });
    const index = lower.indexOf(match.name.toLowerCase());
    rest = rest.slice(0, index) + ' ' + rest.slice(index + match.name.length);
  }
  const keyword = filters.length ? rest.replace(/(工作事项|任务|事项|的|[，,])/g, ' ').trim() : rest;
  if (keyword) filters.push({ key: 'title', op: '包含', value: keyword });
  return filters;
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function boardOrder(view, items, members, projects) {
  const { sorts, auto, frozen } = view;
  if (!sorts.length) return { items, members };
  if (!auto && frozen) {
    // IDs survive refetches and edits. Newly added cards follow the last manual order.
    const rank = (positions, row) => positions.get(row.id) ?? positions.size;
    const byRank = positions => (a, b) => rank(positions, a) - rank(positions, b);
    return { items: [...items].sort(byRank(frozen.items)), members: [...members].sort(byRank(frozen.members)) };
  }
  const owner = sorts.find(sort => sort.key === 'ownerId');
  const columns = owner ? [...members].sort((a, b) => owner.dir * collator.compare(a.name, b.name)) : members;
  const keys = view.groupBy === 'due' ? sorts : sorts.filter(sort => sort.key !== 'ownerId');
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  const ownerNames = new Map(members.map(member => [member.id, member.name]));
  const value = (entry, key) => {
    if (key === 'ownerId') return ownerNames.get(entry.ownerId);
    return key === 'projectId' ? projectNames.get(entry.projectId) : entry[key];
  };
  const cards = [...items].sort((a, b) => {
    for (const { key, dir } of keys) {
      const { order } = planFields[key];
      const x = value(a, key), y = value(b, key);
      if (!x && !y) continue;
      if (!x || !y) return x ? -1 : 1;
      const diff = order ? order.indexOf(x) - order.indexOf(y) : collator.compare(x, y);
      if (diff) return dir * diff;
    }
    return 0;
  });
  return { items: cards, members: columns };
}

export function boardLanes(view, items, members, projects) {
  const sorted = boardOrder(view, items, members, projects);
  const visible = sorted.items.filter(item => matchesBoardFilters(item, view));
  const byDue = view.groupBy === 'due';
  // Stored dates are YYYY-MM-DD. Compare them directly, without timezone conversion.
  const keys = byDue
    ? [...new Set(visible.map(item => item.due || ''))].sort((a, b) => !a ? 1 : !b ? -1 : a.localeCompare(b))
    : sorted.members.map(member => member.id);
  const lanes = new Map(keys.map((key, index) => [key, {
    key, member: byDue ? null : sorted.members[index], cards: [],
  }]));
  for (const item of visible) lanes.get(byDue ? item.due || '' : item.ownerId).cards.push(item);
  return { lanes: [...lanes.values()], shownCount: visible.length };
}

export function freezeBoardOrder(view, items, members, projects) {
  const sorted = boardOrder({ ...view, frozen: null }, items, members, projects);
  const positions = list => new Map(list.map((entry, index) => [entry.id, index]));
  return { items: positions(sorted.items), members: positions(sorted.members) };
}

// Keep only explicit view settings, never the cards or their in-memory order.
export function boardPreset(name, { match, filters, sorts, auto }) {
  return {
    name, match, auto,
    filters: filters.filter(hasBoardValue).map(({ key, op, value }) => ({ key, op, value: noValue(op) ? '' : value })),
    sorts: sorts.map(({ key, dir }) => ({ key, dir })),
  };
}

export function parseBoardPresets(json) {
  let presets;
  try { presets = JSON.parse(json); } catch { return []; }
  if (!Array.isArray(presets)) return [];
  return presets.filter(p =>
    typeof p?.name === 'string' && p.name.trim() && p.name.length <= 40 &&
    ['all', 'any'].includes(p.match) && typeof p.auto === 'boolean' &&
    Array.isArray(p.filters) && p.filters.every(f =>
      typeof f?.key === 'string' && Object.hasOwn(planFields, f.key) && typeof f.value === 'string' &&
      planOperators[planFields[f.key].type].includes(f.op) &&
      (!planFields[f.key].order || planFields[f.key].order.includes(f.value))) &&
    Array.isArray(p.sorts) && p.sorts.length && p.sorts.every(s =>
      typeof s?.key === 'string' && Object.hasOwn(planFields, s.key) && [1, -1].includes(s.dir)) &&
    new Set(p.sorts.map(s => s.key)).size === p.sorts.length
  ).map(p => boardPreset(p.name, p));
}
