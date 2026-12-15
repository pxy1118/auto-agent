export const appearanceFields = {
  glasses: ['none', 'black', 'monocle'], skirt: ['long', 'short'], body: ['default', 'preset1', 'preset2'],
  shoes: [true, false], tail: [true, false], chest: ['default', 'alternate'], bowl: [false, true],
} as const;
export const lookFields = { ...appearanceFields, framing: ['portrait', 'full'] } as const;
export type AvatarLook = { -readonly [K in keyof typeof lookFields]: typeof lookFields[K][number] };
export const defaultAppearance: Omit<AvatarLook, 'framing'> = {
  glasses: 'none', skirt: 'short', body: 'default', shoes: true, tail: true, chest: 'default', bowl: false,
};

export function readLook(input: unknown): Partial<AvatarLook> {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length)
    throw Error('需要指定外观或镜头。');
  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(lookFields, name) ||
        !(lookFields[name as keyof AvatarLook] as readonly unknown[]).includes(value))
      throw Error('不支持该外观或镜头选项。');
  }
  return { ...input };
}

export function readLookState(input: unknown): AvatarLook {
  const look = readLook(input);
  if (Object.keys(look).length !== Object.keys(lookFields).length) throw Error('外观状态不完整。');
  return look as AvatarLook;
}
