export const faceTintFadeMs = { enter: 180, exit: 240 } as const;

export function isFaceTint(name: string): name is '黑脸' | '脸红' {
  return name === '黑脸' || name === '脸红';
}
