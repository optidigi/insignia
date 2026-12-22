import { type PublishedConfig, validatePublishedConfig } from '../config/model.js';
import { type PricingInput, priceProposal } from './evaluate.js';

/** Authoring targets only. Draft validation and pricing each check the amounts against the currency's decimals. */
export function validateLeanConfig(input: PublishedConfig): PublishedConfig {
  const config = validatePublishedConfig(input);
  for (const rule of config.pricingRules) {
    if (
      rule.role !== 'unit' ||
      rule.scope.kind !== 'step' ||
      !rule.scope.methodId ||
      rule.rate.kind !== 'fixed' ||
      rule.rate.amount.presentmentOverrides.length !== 0 ||
      rule.rate.amount.shopDecimal.startsWith('-') ||
      rule.methodUnitMultiplicity !== undefined
    )
      throw new Error('Lean prices require one final nonnegative method/placement/size surcharge');
  }
  return config;
}

/** Constrain new inputs, then reuse the retained exact-money engine and original protocol economics. */
export function priceLeanProposal(input: PricingInput) {
  const configs = input.configs.map(validateLeanConfig);
  // One rate prices everything, and only when the shopper's currency is not the store's.
  const { fx, currency } = input;
  if (
    configs.some(({ shopCurrency }) =>
      shopCurrency === currency.presentmentCurrency ? fx : fx?.fromCurrency !== shopCurrency,
    )
  )
    throw new Error('Lean customization requires one conversion from the shop currency, or none within it');
  for (const group of input.groups) {
    const config = configs.find(
      (config) =>
        config.shopId === group.shopId &&
        config.productId === group.productId &&
        config.revisionId === group.configRevisionId,
    );
    if (!config) throw new Error('Lean configuration unavailable');
    for (const choice of group.design.placements) {
      if (
        !config.pricingRules.some(
          (rule) =>
            rule.scope.kind === 'step' &&
            rule.scope.methodId === choice.methodId &&
            rule.scope.placementId === choice.placementId &&
            rule.scope.stepId === choice.stepId,
        )
      )
        throw new Error('Unavailable decoration price for the selected method, placement and size');
    }
  }
  return priceProposal(input);
}
