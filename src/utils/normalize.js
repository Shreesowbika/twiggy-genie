/**
 * Canonical allergen and diet normalization helpers.
 * Ensures user profile constraints (e.g. "peanuts") match dataset tags (e.g. "peanut").
 */

const ALLERGEN_ALIASES = {
  peanut: ['peanut', 'peanuts', 'groundnut', 'groundnuts'],
  tree_nut: ['tree_nut', 'tree_nuts', 'treenut', 'treenuts', 'almond', 'almonds', 'cashew', 'cashews', 'walnut', 'walnuts', 'pistachio', 'pistachios', 'hazelnut', 'pecan'],
  dairy: ['dairy', 'milk', 'lactose', 'cheese', 'butter', 'ghee', 'cream', 'paneer'],
  gluten: ['gluten', 'wheat', 'barley', 'rye'],
  soy: ['soy', 'soya', 'soybean', 'soybeans', 'tofu'],
  egg: ['egg', 'eggs'],
  shellfish: ['shellfish', 'prawn', 'prawns', 'shrimp', 'crab', 'lobster'],
  fish: ['fish', 'seafood'],
  sesame: ['sesame', 'til'],
};

const REVERSE_ALLERGEN_MAP = new Map();
for (const [canonical, aliases] of Object.entries(ALLERGEN_ALIASES)) {
  for (const alias of aliases) {
    REVERSE_ALLERGEN_MAP.set(alias, canonical);
  }
}

/**
 * Normalizes a list of allergen strings to canonical keys.
 * Special case: "nut" / "nuts" expands to both "peanut" and "tree_nut".
 * @param {string[]|string} raw
 * @returns {string[]}
 */
export function normalizeAllergens(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[;,]+/).map((s) => s.trim()).filter(Boolean)
      : [];

  const out = new Set();
  for (const item of list) {
    const key = String(item).trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!key) continue;
    if (key === 'nut' || key === 'nuts') {
      out.add('peanut');
      out.add('tree_nut');
      continue;
    }
    out.add(REVERSE_ALLERGEN_MAP.get(key) || key);
  }
  return [...out];
}

const DIET_ALIASES = {
  veg: ['veg', 'vegetarian', 'pure_veg', 'pureveg'],
  jain: ['jain', 'jain_friendly'],
  eggetarian: ['eggetarian', 'egg', 'ovo_vegetarian', 'ovo-vegetarian'],
  nonveg: ['nonveg', 'non_veg', 'non-veg', 'non_vegetarian', 'non-vegetarian', 'all'],
};

const REVERSE_DIET_MAP = new Map();
for (const [canonical, aliases] of Object.entries(DIET_ALIASES)) {
  for (const alias of aliases) {
    REVERSE_DIET_MAP.set(alias, canonical);
  }
}

/**
 * Normalizes a user diet string to one of: veg, jain, eggetarian, nonveg.
 * @param {string} raw
 * @returns {'veg'|'jain'|'eggetarian'|'nonveg'}
 */
export function normalizeDiet(raw) {
  const key = String(raw || 'veg').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return REVERSE_DIET_MAP.get(key) || 'veg';
}
