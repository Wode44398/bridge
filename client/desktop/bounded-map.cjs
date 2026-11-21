'use strict';

function getLru(map, key) {
  if (!map.has(key)) return undefined;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  return value;
}

function setLru(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  while (map.size > max) map.delete(map.keys().next().value);
  return value;
}

module.exports = { getLru, setLru };
