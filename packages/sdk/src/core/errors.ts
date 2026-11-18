// The SDK's errors (D10). Rows 3.3 and 3.4 write them: this file holds the base and the two that need no answer.

const BRAND = Symbol.for('watchtower15.error');
const KINDS = Symbol.for('watchtower15.error.kinds');

/** The class names of a constructor and each class it extends, up to `Error`. */
function chainOf(ctor: abstract new (...args: never[]) => unknown): string[] {
  const names: string[] = [];
  let current: unknown = ctor;
  while (typeof current === 'function' && current !== Error && current !== Function.prototype) {
    names.push((current as { name: string }).name);
    current = Object.getPrototypeOf(current) as unknown;
  }
  return names;
}

/**
 * The base of everything the SDK throws. `instanceof` of this and of every subclass is decided by a `Symbol.for` brand and the class names an error carries,
 * not by the class object, so an error of the ESM build is an instance of the CommonJS build's class, and the other way round (D2, the dual-package hazard).
 */
export class WatchTower15Error extends Error {
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
      return false;
    }
    const carrier = value as Record<symbol, unknown>;
    const kinds = carrier[KINDS];
    return carrier[BRAND] === true && Array.isArray(kinds) && kinds.includes(this.name);
  }

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    Object.defineProperty(this, BRAND, { value: true });
    Object.defineProperty(this, KINDS, { value: chainOf(new.target) });
  }
}

/** A setting the SDK will not use: an option out of its bounds, a credential of the wrong shape or slot, a URL it refuses. Thrown before anything is sent. */
export class ConfigurationError extends WatchTower15Error {
  /** The option, argument or variable that is wrong, when one is named. */
  readonly option: string | null;

  constructor(message: string, option: string | null = null) {
    super(message);
    this.option = option;
  }
}

/** A payload the SDK refuses before sending it: a point or a line that breaks the API's rules. */
export class InvalidPayloadError extends WatchTower15Error {}
