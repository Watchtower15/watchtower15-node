/** What a failed assertion of the fakes throws: named `AssertionError`, which Vitest, Jest and `node:test` all report as an assertion. */
export class AssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssertionError';
  }
}
