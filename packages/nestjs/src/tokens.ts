/** The client under a token that survives two builds of the package (D2, D22): Nest resolves a class only from its own copy. */
export const WATCHTOWER15: unique symbol = Symbol.for('watchtower15.nestjs.client');

/** The metrics aggregator under a token that survives two builds of the package. */
export const WATCHTOWER15_AGGREGATOR: unique symbol = Symbol.for('watchtower15.nestjs.aggregator');

/** The options the module was given. */
export const WATCHTOWER15_OPTIONS: unique symbol = Symbol.for('watchtower15.nestjs.options');
