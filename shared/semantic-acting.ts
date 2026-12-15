// The only values allowed across the semantic planning boundary. The model
// cannot write Cubism parameters, submit tools or specify playback times.
export const intents = [
  '平静','转述','关注','安慰','低落','开心','逗趣','惊讶','害羞','偷看','犹豫','领悟','歉意','坚定','释然','亲近',
  '倾听','赞同','否认','劝阻','告别','招呼','偷笑','思考','主意','致谢','受惊','说明','寻找','得意','强调','好奇',
] as const;
export type Intent = typeof intents[number];
export type SemanticBeat = { anchor:string; at:number; intent:Intent };
export type SemanticInput = { user:string; text:string; previous?:string; context?:string };
export type SemanticPlanner = (input:SemanticInput,signal:AbortSignal)=>Promise<unknown>;

// Resolve literal anchors in speech order, including repeated words and
// supplementary code points. Never evaluate model-provided expressions.
export function readScore(raw:unknown, text:string):SemanticBeat[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) throw Error('编排需要一至四个语义阶段');
  let cursor = 0;
  const length = [...text].length;
  return raw.map(row=>{
    if (!Array.isArray(row) || row.length !== 2) throw Error('编排格式无效');
    const [anchor,intent] = row;
    if (typeof anchor !== 'string' || !/[\p{L}\p{N}]/u.test(anchor) || [...anchor].length>12 ||
      !intents.includes(intent)) throw Error('编排内容无效');
    const pos = text.indexOf(anchor,cursor);
    if (pos<0) throw Error('编排与台词不匹配');
    cursor = pos+anchor.length;
    return {anchor,intent,at:[...text.slice(0,pos)].length/length};
  });
}
