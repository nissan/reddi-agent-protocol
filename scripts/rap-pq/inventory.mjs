// Explicitly scoped npm lockfile v2/v3 inventory. No environment or source scanning.
export function inventory(release, components) {
  if (!release || !components.length) throw Error('missing release scope');
  const entries = new Map();
  for (const { component, owner, dependencies, lock } of components) {
    if (!component || !dependencies.length) throw Error('empty component');
    for (const dependency of dependencies) {
      const id = JSON.stringify([component, dependency]);
      if (entries.has(id)) throw Error('duplicate dependency');
      const version = lock?.packages?.['node_modules/' + dependency]?.version;
      entries.set(id, { component, dependency, owner: owner?.trim() || 'unknown',
        version: typeof version === 'string' && version.trim() ? version : 'unknown' });
    }
  }
  return { release, entries: [...entries].sort(([a], [b]) => a < b ? -1 : 1).map(([, v]) => v) };
}

export function changes(previous, current) {
  const index = report => new Map(report.entries.map(row => [JSON.stringify([row.component, row.dependency]), row]));
  const a = index(previous), b = index(current);
  const rows = [];
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const before = a.get(key), after = b.get(key);
    if (!before || !after || before.owner !== after.owner || before.version !== after.version ||
        after.owner === 'unknown' || after.version === 'unknown') rows.push({ before: before ?? null, after: after ?? null });
  }
  return { from: previous.release, to: current.release, rows };
}
