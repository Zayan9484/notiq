// Loads the category rules: activity/rules/categories.json (bundled), replaced by a file of the same name in
// <data>\rules\ if there is one (so an organisation can edit its own categories without changing the app).
// (The threat, lookalike-brand and program-review lists were part of Activity Recorder's security findings; removed in
// NOTIQ 0.13.0.)
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config.mjs';

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));

export function loadRules(dataDir) {
  const problems = [];
  const own = dataDir ? join(dataDir, 'rules', 'categories.json') : null;
  let categories = null;
  if (own && existsSync(own)) {
    try { categories = { ...readJson(own), custom: true }; } catch (err) { problems.push(`categories.json in the data folder could not be read (${err.message}); the bundled one is used`); }
  }
  categories ??= { ...readJson(join(ROOT, 'rules', 'categories.json')), custom: false };

  // Longest entry first, so the most specific wins.
  const domainCats = [];
  for (const [cat, list] of Object.entries(categories.domains ?? {})) for (const d of list) domainCats.push([d.toLowerCase(), cat]);
  domainCats.sort((a, b) => b[0].length - a[0].length);
  const appCats = new Map();
  for (const [cat, list] of Object.entries(categories.apps ?? {})) for (const exe of list) appCats.set(exe.toLowerCase(), cat);

  return { domainCats, appCats, version: categories.version, custom: categories.custom, problems };
}
