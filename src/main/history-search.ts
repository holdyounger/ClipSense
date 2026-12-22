import { semanticEngine } from './semantic-engine';

type History = Parameters<typeof semanticEngine.search>[1];

/** 渲染层只能缩小检索范围，正文与敏感标记以主进程当前记录为准。 */
export async function searchHistory(query: unknown, ids: unknown, getHistory: () => History) {
  const empty = { ids: [] as string[], covered: 0, total: 0 };
  if (typeof query !== 'string' || !Array.isArray(ids) || !semanticEngine.isEnabled()) return empty;
  const history = getHistory();
  if (ids.length > history.length || !ids.every(id => typeof id === 'string')) return empty;
  const requested = new Set(ids);
  const scope = history.filter(item => requested.has(item.id));
  const snapshot = new Map(scope.map(item => [item.id, item.text]));
  const result = await semanticEngine.search(query, scope);
  if (!result.ids.length) return result;
  const live = new Set(getHistory().filter(item =>
    snapshot.get(item.id) === item.text && item.origin !== 'manual' &&
    semanticEngine.shouldAnalyze(item.text, item.tags)).map(item => item.id));
  result.ids = result.ids.filter(id => live.has(id));
  return result;
}
