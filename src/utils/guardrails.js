import { normalizeAllergens, normalizeDiet } from './normalize.js';

/**
 * Checks whether a dish satisfies the user's dietary requirement in code.
 * @param {{ veg_type: string, jain_friendly: boolean|number }} dish
 * @param {string} rawDiet
 */
export function isDishAllowedForDiet(dish, rawDiet) {
  const diet = normalizeDiet(rawDiet);
  if (diet === 'jain') {
    return dish.veg_type === 'veg' && Boolean(dish.jain_friendly);
  }
  if (diet === 'veg') {
    return dish.veg_type === 'veg';
  }
  if (diet === 'eggetarian') {
    return dish.veg_type === 'veg' || dish.veg_type === 'egg';
  }
  return true; // nonveg
}

/**
 * Returns any allergens present in the dish that conflict with the user's allergens.
 * @param {string[]} dishAllergens
 * @param {string[]} userAllergens
 * @returns {string[]}
 */
export function findConflictingAllergens(dishAllergens, userAllergens) {
  const dishSet = new Set(normalizeAllergens(dishAllergens));
  const userList = normalizeAllergens(userAllergens);
  return userList.filter((a) => dishSet.has(a));
}

/**
 * Evaluates full dish eligibility for an authenticated user.
 */
export function evaluateDishEligibility(dish, user) {
  const dishAllergens = Array.isArray(dish.allergens)
    ? dish.allergens
    : JSON.parse(dish.allergens_json || '[]');
  const dietOk = isDishAllowedForDiet(dish, user.diet);
  const conflictingAllergens = findConflictingAllergens(dishAllergens, user.allergens || []);
  const allergenOk = conflictingAllergens.length === 0;
  return {
    diet_compatible: dietOk,
    allergen_safe: allergenOk,
    conflicting_allergens: conflictingAllergens,
    eligible: dietOk && allergenOk,
  };
}

/**
 * Neutralizes prompt-injection patterns in untrusted restaurant/menu text
 * before passing text to any LLM context.
 */
export function sanitizeUntrustedText(text) {
  if (!text) return '';
  return String(text)
    .replace(/ignore\s+(all\s+)?(previous|prior|above|system)\s+instructions?/gi, '[filtered-untrusted-text]')
    .replace(/system\s*prompt|jailbreak|override\s+rules/gi, '[filtered-untrusted-text]')
    .slice(0, 300);
}
