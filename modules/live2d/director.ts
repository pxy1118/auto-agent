import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import { motionAxes, readMotion, type Direction } from '../../shared/acting.js';
import { lookFields, readLook } from '../../shared/appearance.js';
import actions from './upstream/contracts/action-catalog.json' with { type: 'json' };
import poses from './upstream/contracts/param-acts.json' with { type: 'json' };
import emotions from './upstream/contracts/emotion-config.json' with { type: 'json' };

// Public expression names accepted by the upstream PerformanceController.
const expressions = ['黑脸', '流泪', '圈圈眼', '爱心眼', '＞＜', '屑屑眼', '脸红', '加载', '兔牙', '流冷汗',
  'normal', 'squint', 'wink_left', 'wink_right', 'double_blink'];
const actionIds = actions.actions.map(action => action.id);
const poseIds = poses.acts.map(pose => pose.id);
export const wardrobe = '能在长裙和短裙间切换，戴黑框眼镜、单片眼镜或摘眼镜，切换身体服装预设、上身样式、鞋子、尾巴、钢盆和全身或半身镜头。没有换色、自定义服饰或添加新配件的接口。';
export const appearance: ToolSchema = {
  name: 'live2d_appearance',
  description: wardrobe + '只改用户要求的项目。skirt 长裙 long 短裙 short，glasses 黑框 black 单片 monocle 摘掉 none，' +
    'body 默认 default 或 preset1、preset2，chest 默认 default 或 alternate，shoes 鞋子、tail 尾巴、bowl 头顶钢盆用布尔值，framing 全身 full 半身 portrait。' +
    '换裙或鞋默认展示全身。一次提交所有变化。只询问、讨论、否定、引用、对象是别人或仅指定不支持的选项时不要调用。',
  parameters: {
    type:'object', additionalProperties:false, minProperties:1,
    properties:Object.fromEntries(Object.entries(lookFields).map(([name, values]) =>
      [name, typeof values[0] === 'boolean' ? {type:'boolean'} : {type:'string', enum:values}])),
  },
};

export function appearanceFrom(input: unknown) {
  const patch = readLook(input);
  if (patch.skirt || patch.shoes !== undefined) patch.framing ??= 'full';
  return patch;
}

export const director: ToolSchema = {
  name: 'live2d_direct',
  description: '执行用户明确要求大肥鱼展示的表情、动作或姿势。脸红、害羞脸用 expression「脸红」，黑脸用「黑脸」。' +
    '显式挥手或打招呼用 wave（张掌挥手），点头 nod，摇头 shake，讲解手势 explain，致谢 thanks。' +
    '指尖跟随鼠标、手指画圈用 trace，画爱心用 trace 变体1，画八字用 trace 变体2。' +
    '掩嘴笑 giggle，手放耳边听 listen，手指抵脸想事情 ponder，想到办法后举起食指 idea，摇食指 wag，害羞躲开再偷看 shy，受惊 startle，环顾四周 scan。' +
    '指定视线方向、先后顺序或没有对应预设时，优先用一次 motion 编排 1～5 步。可配合一个手势 action_id 或表情，不要分多次调用。' +
    '每步 ms 为过渡时间，总计不超过8000，省略的轴沿用上一步，0回正。范围-1到1，按画面方向。look_x眼睛向右、look_y向上、turn转脸向右、pitch抬头、tilt向右歪头、lean前倾、shift重心右移、shoulders耸肩、brow扬眉、smile微笑为正。' +
    '用户明确让收回表情或动作时用 release。讨论、引用、否定和泛指他人的动作无需执行。自动情感表演由本地模型负责。' +
    '动作目录：' + actions.actions.map(action => `${action.id}（${action.label}）`).join('、') +
    '。姿势目录：' + poses.acts.map(pose => `${pose.id}（${pose.label}）`).join('、') + '。',
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      motion: { type:'array', minItems:1, maxItems:5, items:{
        type:'object', additionalProperties:false, required:['ms'],
        properties:{ms:{type:'integer',minimum:240,maximum:2400},
          ...Object.fromEntries(motionAxes.map(axis=>[axis,{type:'number',minimum:-1,maximum:1}]))},
      }},
      expression: { type: 'string', enum: expressions },
      emotion: { type: 'string', enum: emotions.labels },
      action_id: { type: 'string', enum: actionIds },
      param_act: { type: 'string', enum: poseIds },
      intensity: { type: 'number', minimum: 0, maximum: 1 },
      hold_ms: { type: 'integer', minimum: 800, maximum: 6000 },
      variant: { type: 'integer', minimum: 0, maximum: 2 },
      action_strength: { type: 'number', minimum: 0, maximum: 1 },
      action_hold_ms: { type: 'integer', minimum: 0, maximum: 6000 },
      param_act_strength: { type: 'number', minimum: 0, maximum: 1 },
      release: { type: 'boolean' },
    },
  },
};

export function directionFrom(input: unknown): Direction {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('导演指令需要明确的动作。');
  const args = input as Record<string, unknown>;
  const selected = (key: string, values: readonly string[]) => {
    const value = args[key];
    if (value === undefined) return;
    if (typeof value !== 'string' || !values.includes(value)) throw Error('角色不支持所选的' + key + '。');
    return value;
  };
  const number = (key: string, min: number, max: number) => {
    const value = args[key];
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw Error('导演指令数值超出范围。');
    return value;
  };
  if (args.release === true) return { release: true };
  const expression = selected('expression', expressions);
  const emotion = selected('emotion', emotions.labels);
  const action_id = selected('action_id', actionIds);
  const param_act = selected('param_act', poseIds);
  const motion=readMotion(args.motion);
  if (!expression && !emotion && !action_id && !param_act && !motion) throw Error('请选择明确的表情、情绪、动作或姿势。');
  const variants = actions.actions.find(action => action.id === action_id)?.variants ?? 1;
  const variant = number('variant', 0, variants - 1);
  const hold_ms = number('hold_ms', 800, 6000);
  if ([variant, hold_ms].some(value => value !== undefined && !Number.isInteger(value))) throw Error('动作变体和表情时长须为整数。');
  return { motion, expression, emotion, action_id, param_act, intensity: number('intensity', 0, 1), hold_ms, variant,
    action_strength: number('action_strength', 0, 1), action_hold_ms: number('action_hold_ms', 0, 6000),
    param_act_strength: number('param_act_strength', 0, 1) };
}
