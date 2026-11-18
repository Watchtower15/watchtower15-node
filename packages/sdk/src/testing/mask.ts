/** `Bearer wt15ak_…abcd`: the scheme, the prefix, an ellipsis and the last four, so a recorded request never holds a credential. */
export function maskedAuthorization(value: string): string {
  const match = /^(Bearer )(wt15[a-z]{2}_)(.*)$/.exec(value);
  if (match === null) return 'Bearer …';
  return `${match[1] ?? ''}${match[2] ?? ''}…${(match[3] ?? '').slice(-4)}`;
}
